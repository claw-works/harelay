import type { Decision, HarnessEvent, ChatImage, ModelInfo, SessionInfo } from "@harelay/protocol";
import { insideProject } from "../paths";
import { AsyncQueue } from "../util/async-queue";
import { childEnv } from "../util/env";
import { RpcError, StdioRpc } from "../util/jsonrpc";
import { mapCodexHistory, mapCodexNotification } from "./codex-map";
import type { CodexModel, CommandExecutionRequestApprovalParams, FileChangeRequestApprovalParams, Thread, Turn } from "./codex-types";
import type { HarnessAdapter, HarnessSession, HarnessStart, SessionConfig } from "./types";

/** TurnStartParams overrides: yolo runs unsandboxed without asking. They stick to the thread, hence SAFE to undo one. */
const YOLO = { approvalPolicy: "never", sandboxPolicy: { type: "dangerFullAccess" } };
const SAFE = { approvalPolicy: "on-request", sandboxPolicy: { type: "workspaceWrite", writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false } };

const HARELAY_TOOL_READ = new Set(["list_tasks", "group_search", "project_search"]);
const HARELAY_TOOLS = new Set([...HARELAY_TOOL_READ, "define_task", "run_task", "delete_task", "send_images", "publish_file", "fetch_attachment", "prepare_transfer",
  "group_delegate", "group_note", "group_question", "group_share_file", "group_fetch_file", "project_note"]);

/** Turns per thread/turns/list page: one reply stays far below the app-server's 16 MiB message limit. */
const HISTORY_PAGE = 8;
const unknownMethod = (e: unknown) => e instanceof RpcError && (e.code === -32601 || (e.code === -32600 && /unknown variant/.test(e.message)));

const APPROVALS = new Set(["item/commandExecution/requestApproval", "item/fileChange/requestApproval"]);

/** Drives Codex through one shared `codex app-server` process; each harelay session is one Codex thread. */
export class CodexAdapter implements HarnessAdapter {
  readonly name = "codex";
  private command: string;
  private args: string[];
  private rpc: Promise<StdioRpc> | null = null;
  private sessions = new Map<string, CodexSession>();

  constructor(opts: { command?: string; args?: string[] } = {}) {
    this.command = opts.command ?? "codex";
    this.args = opts.args ?? ["app-server"];
  }

  async available() { return Bun.which(this.command) !== null; }

  async listSessions(cwd?: string): Promise<SessionInfo[]> {
    const rpc = await this.ensure();
    const r = await rpc.request("thread/list", cwd ? { cwd, limit: 50 } : { limit: 50 });
    return (r?.data ?? []).map((t: Thread) => ({
      id: t.id,
      title: t.name || t.preview || t.id,
      cwd: t.cwd ?? t.environments?.[0]?.cwd ?? "",
      updatedAt: t.updatedAt * 1000, // Thread timestamps are Unix seconds
    }));
  }

  private async catalog(): Promise<CodexModel[]> {
    const rpc = await this.ensure();
    const models: CodexModel[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await rpc.request("model/list", cursor ? { cursor } : {});
      if (!Array.isArray(page?.data)) break;
      for (const model of page.data) {
        if (!model?.hidden && typeof model?.model === "string") models.push(model);
      }
      cursor = typeof page.nextCursor === "string" ? page.nextCursor : undefined;
      if (!cursor || seen.has(cursor)) break;
      seen.add(cursor);
    } while (models.length < 512 && seen.size < 32);
    return models;
  }

  private async defaults(cwd?: string) {
    const r = await (await this.ensure()).request("config/read", cwd ? { cwd } : {}).catch(() => undefined);
    return { model: r?.config?.model as string | undefined, effort: r?.config?.model_reasoning_effort as string | undefined };
  }

  async models(): Promise<ModelInfo[]> {
    const catalog = await this.catalog();
    const configured = catalog.some((m) => m.supportedReasoningEfforts?.length) ? (await this.defaults()).model : undefined;
    return catalog.map((m) => ({
      id: m.model, name: m.displayName || m.model,
      ...((configured ? m.model === configured : m.isDefault) && { isDefault: true }),
      ...(Array.isArray(m.supportedReasoningEfforts) && { efforts: m.supportedReasoningEfforts.map((e) => e.reasoningEffort) }),
    }));
  }

  private async defaultEffort(cwd: string, model?: string) {
    const [config, catalog] = await Promise.all([this.defaults(cwd), this.catalog()]);
    const id = model || config.model;
    const entry = id ? catalog.find((m) => m.model === id) : catalog.find((m) => m.isDefault);
    if (config.effort && (!entry || entry.supportedReasoningEfforts?.some((e) => e.reasoningEffort === config.effort)))
      return config.effort;
    return entry?.defaultReasoningEffort;
  }

  /**
   * Pages the turns: the app-server silently drops a reply over 16 MiB, so the whole history of a long
   * thread in one thread/read never answers. thread/read is only the fallback for app-servers without the method.
   */
  async readHistory(_cwd: string, resumeId: string) {
    const rpc = await this.ensure();
    const turns: Turn[] = [];
    let cursor: string | undefined;
    const seen = new Set<string>();
    do {
      let page;
      try {
        page = await rpc.request("thread/turns/list", { threadId: resumeId, sortDirection: "asc", itemsView: "full", limit: HISTORY_PAGE, ...(cursor && { cursor }) });
      } catch (e) {
        if (turns.length || !unknownMethod(e)) throw e;
        return mapCodexHistory((await rpc.request("thread/read", { threadId: resumeId, includeTurns: true })).thread);
      }
      if (!Array.isArray(page?.data)) break;
      turns.push(...page.data);
      cursor = typeof page.nextCursor === "string" ? page.nextCursor : undefined;
      if (cursor && seen.has(cursor)) break;
      if (cursor) seen.add(cursor);
    } while (cursor);
    return mapCodexHistory({ turns });
  }

  async start(opts: HarnessStart): Promise<HarnessSession> {
    const config = { model: opts.model, approval: opts.approval, effort: opts.effort };
    const rpc = await this.ensure();
    // Also on resume: a thread created elsewhere may carry a looser policy or an automatic reviewer.
    const safety = { approvalPolicy: "on-request", sandbox: "workspace-write", approvalsReviewer: "user" };
    // developerInstructions is added to the developer message (baseInstructions would replace Codex's base prompt).
    const tools = opts.automation ? { config: { "mcp_servers.harelay_automation": {...opts.automation} } } : {};
    const dev = opts.instructions ? { developerInstructions: opts.instructions } : {};
    const r = await rpc.request(opts.resumeId ? "thread/resume" : "thread/start", {
      // excludeTurns: the full history can exceed what the app-server answers (see readHistory), which reads it in pages.
      ...(opts.resumeId && { threadId: opts.resumeId, excludeTurns: true }), cwd: opts.cwd, ...safety, ...tools, ...dev,
    });
    const s = new CodexSession(rpc, r.thread?.id ?? opts.resumeId, this.sessions, opts.cwd, config, !!opts.automation,
      r.model, (model) => this.defaultEffort(opts.cwd, model));
    if (opts.effort === "") await s.configure(config);
    if (!opts.resumeId) return this.register(s);
    try {
      for (const ev of await this.readHistory(opts.cwd, s.threadId)) s.events.push(ev);
    } catch (e) {
      s.events.push({ k: "error", message: `could not load Codex history: ${e instanceof Error ? e.message : String(e)}` });
    }
    return this.register(s); // after the history, so live events can't interleave with it
  }

  /** Stops the shared app-server (Agent.stop). */
  shutdown() {
    const p = this.rpc;
    this.rpc = null;
    void p?.then((r) => r.close(), () => {});
  }

  private register(s: CodexSession) {
    // A live session keeps its thread (e.g. against a timed-out resume finishing after its retry); the newcomer ends.
    if (this.sessions.has(s.threadId)) void s.close();
    else this.sessions.set(s.threadId, s);
    return s;
  }

  private ensure(): Promise<StdioRpc> {
    if (this.rpc) return this.rpc;
    const rpc = new StdioRpc({
      command: this.command, args: this.args, env: childEnv(), jsonrpc2: false,
      onNotification: (method, params) => {
        const r = mapCodexNotification(method, params);
        if (r.threadId) this.sessions.get(r.threadId)?.onNotification(method, r.events, r.turnId);
      },
      onRequest: (method, params) => this.onRequest(method, params),
      onExit: (code) => {
        if (this.rpc === p) this.rpc = null;
        for (const [id, s] of this.sessions) {
          if (s.rpc !== rpc) continue;
          s.events.fail(new Error(`codex app-server exited (${code})`));
          this.sessions.delete(id);
        }
      },
    });
    const p = (async () => {
      await rpc.request("initialize", { clientInfo: { name: "harelay", title: null, version: "0.1.0" }, capabilities: null });
      rpc.notify("initialized");
      return rpc;
    })();
    p.catch(() => { if (this.rpc === p) this.rpc = null; rpc.close(); });
    return (this.rpc = p);
  }

  private async onRequest(method: string, params: any): Promise<unknown> {
    const s = typeof params?.threadId === "string" ? this.sessions.get(params.threadId) : undefined;
    if (method === "mcpServer/elicitation/request" && s?.automation && params.serverName === "harelay_automation"
      && params.mode === "form" && params._meta?.codex_approval_kind === "mcp_tool_call"
      && params.requestedSchema?.type === "object" && !Object.keys(params.requestedSchema.properties ?? {}).length
      && HARELAY_TOOLS.has(params._meta.tool_name)) {
      const action = await s.askAutomation(params._meta.tool_name,params._meta.tool_params);
      return { action, content: action === "accept" ? {} : null, _meta: null };
    }
    if (!APPROVALS.has(method)) {
      s?.events.push({ k: "error", message: `Codex 请求了 harelay 不支持的操作：${method}，已拒绝` });
      throw new RpcError(-32601, "not supported by harelay");
    }
    if (!s) return { decision: "decline" };
    return { decision: await s.askApproval(method, params) };
  }
}

type Answer = "accept" | "decline" | "cancel";

/*
 * Approvals: deny → "decline" (Codex skips the command and the turn continues); approvals abandoned by
 * interrupt/close/turn_end → "cancel" (Codex interrupts the turn). Both verified against codex app-server.
 */
class CodexSession implements HarnessSession {
  readonly events = new AsyncQueue<HarnessEvent>();
  readonly resumeId: Promise<string>;
  private pending = new Map<string, (d: Answer) => void>();
  private turnOpen = false;
  private currentTurnId?: string;
  /** Turns already ended, so a late turn/completed (or turn/start reply) for one is ignored. One id per turn. */
  private ended = new Set<string>();
  private lastError?: string;
  private turnStart: Promise<void> = Promise.resolve();
  /** fileChange `changes` by item id, from item/started until item/completed: the approval request carries none. */
  private changes = new Map<string, unknown>();
  private wasYolo = false;
  /** The open turn was started with the yolo policy. */
  private turnYolo = false;

  private turnEffort?: string;
  private restoreModel = false;
  constructor(readonly rpc: StdioRpc, readonly threadId: string, private registry: Map<string, CodexSession>, private cwd: string, private config: SessionConfig, readonly automation: boolean,
    private initialModel: string | undefined, private defaultEffort: (model?: string) => Promise<string | undefined>) {
    this.turnEffort = config.effort || undefined;
    this.resumeId = Promise.resolve(threadId);
  }

  onNotification(method: string, events: HarnessEvent[], turnId?: string) {
    if (method === "turn/started" && turnId) { this.currentTurnId = turnId; this.turnOpen = true; }
    for (const ev of events) {
      if (ev.k === "turn_end") { if (!turnId || !this.ended.has(turnId)) this.endTurn(ev, turnId); continue; }
      if (ev.k === "error") this.lastError = ev.message;
      if (ev.k === "tool_call" && ev.tool === "Edit") this.changes.set(ev.callId, ev.input);
      else if (ev.k === "tool_result") this.changes.delete(ev.callId);
      this.events.push(ev);
    }
  }

  /** The only place a turn_end is pushed: at most one per turn. */
  private endTurn(ev: Extract<HarnessEvent, { k: "turn_end" }>, turnId = this.currentTurnId) {
    if (!this.turnOpen) return;
    this.turnOpen = false;
    if (turnId) this.ended.add(turnId);
    this.currentTurnId = undefined;
    this.settleAll("cancel");
    if (ev.error && ev.error === this.lastError) ev = { k: "turn_end", status: ev.status }; // already shown as an error event
    this.lastError = undefined;
    this.events.push(ev);
  }

  askAutomation(name: string, input: unknown): Promise<Answer> {
    const approvalId = crypto.randomUUID();
    const tool = `harelay_automation/${name}`;
    return new Promise(resolve => {
      this.pending.set(approvalId,resolve);
      this.events.push({k:"approval_request",approvalId,tool,input,kind:HARELAY_TOOL_READ.has(name) ? "read" : "other",key:tool});
    });
  }

  askApproval(method: string, params: any): Promise<Answer> {
    const isCmd = method === "item/commandExecution/requestApproval";
    const approvalId: string = params.approvalId ?? params.itemId;
    if (!isCmd && typeof params.grantRoot === "string" && params.grantRoot) {
      this.events.push({ k: "error", message: `Codex 请求了整个目录的会话级写入权限（${params.grantRoot}），harelay 不支持会话级授权，已拒绝` });
      return Promise.resolve("decline");
    }
    this.pending.get(approvalId)?.("decline"); // superseded by this request
    return new Promise((resolve) => {
      this.pending.set(approvalId, resolve);
      const p = params as CommandExecutionRequestApprovalParams & FileChangeRequestApprovalParams;
      const changes = isCmd ? undefined : this.changes.get(p.itemId);
      const input = isCmd
        ? { command: p.command, cwd: p.cwd, kind: p.kind, networkApprovalContext: p.networkApprovalContext ?? undefined }
        : { reason: p.reason ?? undefined, changes };
      // An update can also move the file (PatchChangeKind.move_path): the destination must be inside too.
      const paths = Array.isArray(changes) ? changes.flatMap((c) => [c?.path, ...[c?.kind?.move_path, c?.kind?.movePath].filter((m) => m != null)]) : [];
      const network = isCmd && p.networkApprovalContext != null;
      this.events.push({
        k: "approval_request", approvalId, tool: isCmd ? "Bash" : "Edit", input, ...(p.reason ? { reason: p.reason } : {}),
        kind: isCmd ? (network ? "other" : "exec") : insideProject(this.cwd, paths) ? "edit" : "other",
        key: network ? "network" : isCmd ? "command" : "file_change",
      });
    });
  }

  readonly supportsImages = true;

  send(text: string, images: ChatImage[] = []) {
    this.turnOpen = true;
    this.lastError = undefined;
    const model = this.config.model || (this.restoreModel ? this.initialModel : undefined);
    // Non-yolo turns send nothing until a yolo turn happened, so the thread keeps the sandbox its config gives it.
    const yolo = this.config.approval === "yolo", policy = yolo ? YOLO : this.wasYolo ? SAFE : {};
    this.wasYolo ||= yolo;
    this.turnYolo = yolo;
    const input = [
      ...(text || !images.length ? [{ type: "text", text, text_elements: [] }] : []),
      ...images.map(({ mimeType, data }) => ({ type: "image", url: `data:${mimeType};base64,${data}` })),
    ];
    this.turnStart = this.rpc.request("turn/start", { threadId: this.threadId, input, ...policy, ...(model && { model }), ...(this.turnEffort && { effort: this.turnEffort }) }).then(
      (r) => { const id = r?.turn?.id; if (id && !this.ended.has(id)) this.currentTurnId ??= id; },
      (e) => this.endTurn({ k: "turn_end", status: "failed", error: e instanceof Error ? e.message : String(e) }),
    );
  }

  async interrupt() {
    this.settleAll("cancel");
    await this.turnStart; // a just-sent turn may not have its id yet
    if (!this.turnOpen) return;
    const ended = () => this.endTurn({ k: "turn_end", status: "interrupted" });
    const turnId = this.currentTurnId;
    if (!turnId) return ended();
    // Codex answers with turn/completed (interrupted), which becomes the turn_end.
    await this.rpc.request("turn/interrupt", { threadId: this.threadId, turnId }).then(() => {}, ended);
  }

  async configure(o: SessionConfig) {
    // A running yolo turn keeps "never" + dangerFullAccess until it ends; lowering must not wait for that.
    // Throwing makes SessionManager close the session (close() interrupts the turn) and restart it with the new level.
    if (this.turnOpen && this.turnYolo && o.approval !== "yolo") throw new Error("Codex 正在以 yolo 运行这一回合，需要重启会话才能降级");
    // Omitting effort on turn/start keeps the previous override in the Codex thread.
    if (o.effort === "" && (this.config.effort !== "" || this.config.model !== o.model || !this.turnEffort))
      this.turnEffort = await this.defaultEffort(o.model || this.initialModel);
    else if (o.effort !== "") this.turnEffort = o.effort;
    if (this.config.model && !o.model) this.restoreModel = true;
    this.config = { ...o }; // sent with the next turn/start
  }

  respondApproval(approvalId: string, decision: Decision) {
    this.pending.get(approvalId)?.(decision === "allow" ? "accept" : "decline");
    this.pending.delete(approvalId);
  }

  async close() {
    this.settleAll("cancel");
    this.events.end();
    if (this.registry.get(this.threadId) !== this) return; // never registered: the thread belongs to another session
    this.registry.delete(this.threadId);
    if (this.turnOpen && this.currentTurnId) void this.rpc.request("turn/interrupt", { threadId: this.threadId, turnId: this.currentTurnId }).catch(() => {});
    void this.rpc.request("thread/unsubscribe", { threadId: this.threadId }).catch(() => {});
  }

  private settleAll(answer: Answer) {
    for (const r of this.pending.values()) r(answer);
    this.pending.clear();
  }
}
