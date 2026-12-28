import type { Decision, HarnessEvent, ChatImage, ModelInfo, SessionInfo } from "@harelay/protocol";
import { KiroEffort } from "./kiro-effort";
import { KiroUsage } from "./kiro-usage";
import { HarelayError } from "../errors";
import { AsyncQueue } from "../util/async-queue";
import { childEnv } from "../util/env";
import { RpcError, StdioRpc } from "../util/jsonrpc";
import { acpKind, acpModels, mapAcpUpdate, stopReasonToTurnEnd, str, type AcpModels } from "./acp-map";
import type { HarnessAdapter, HarnessSession, HarnessStart, SessionConfig } from "./types";

type Json = any;
type Conn = { rpc: StdioRpc; caps: Json };
const CANCELLED = { outcome: { outcome: "cancelled" } };
const INTERRUPTED: HarnessEvent = { k: "turn_end", status: "interrupted" };

export interface AcpOptions {
  command: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  /** A private ACP server (and its session-scoped MCP tools) exits with its only session. */
  dedicated?: boolean;
  strictModel?: boolean;
  /** DSH restores its provider default effort when the client reselects the current model. */
  resetEffortByModel?: boolean;
  onExit?: () => void;
  kiro?: boolean;
  /** ACP session/resume restores context without replaying messages to the client. */
  resumeHistory?: (cwd: string, id: string) => Promise<HarnessEvent[]>;
  /** How long a cancelled prompt may take to settle before the turn is ended anyway. */
  cancelGraceMs?: number;
  /** Backoff after a failed start/initialize before the agent is spawned again. */
  retryMs?: number;
}

/** Any agent speaking the Agent Client Protocol (v1) over stdio, e.g. `kiro-cli acp`. */
export class AcpAdapter implements HarnessAdapter {
  private rpc: StdioRpc | null = null;
  private ready: Promise<Conn> | null = null;
  private sessions = new Map<string, AcpSession>();
  private failed?: { at: number; error: unknown };
  /** From the latest session/new or session/load; ACP has no call that lists models without a session. */
  private modelList: ModelInfo[] = [];

  constructor(readonly name: string, private o: AcpOptions) {}

  async available(): Promise<boolean> {
    // Never waits for initialize (Kiro's cold start takes >5s); real errors surface from start()/listSessions().
    if (Bun.which(this.o.command) === null || this.backingOff()) return false;
    this.conn().catch(() => {}); // warm the connection; a failure enters the backoff
    return true;
  }

  async listSessions(cwd?: string): Promise<SessionInfo[]> {
    const { rpc, caps } = await this.conn();
    if (!caps.sessionCapabilities?.list) return [];
    // shortcut: first page only (ignores nextCursor); page through if users have more sessions than one page.
    const r = await rpc.request("session/list", cwd ? { cwd } : {});
    return (Array.isArray(r?.sessions) ? r.sessions : []).filter((s: Json) => str(s?.sessionId)).map((s: Json) => ({
      id: s.sessionId, title: str(s.title) ?? s.sessionId, cwd: str(s.cwd) ?? "", updatedAt: Date.parse(s.updatedAt) || 0,
    }));
  }

  async models(): Promise<ModelInfo[]> { return this.modelList; }

  sessionModels(resumeId: string) {
    return this.sessions.get(resumeId)?.modelChoices();
  }

  /** Run only on a short-lived Kiro connection in a temporary directory. */
  async probeKiroModels(cwd: string, removeV2: (id: string) => Promise<void>): Promise<ModelInfo[]> {
    const { rpc, caps } = await this.conn();
    const r = await rpc.request("session/new", { cwd, mcpServers: [] }, 10_000);
    const id = str(r?.sessionId) ?? str(r?._meta?.id);
    if (!id) throw Error("Kiro 未返回用于读取模型的会话 ID");
    try {
      const m = acpModels(r);
      if (!m) return [];
      await KiroEffort.read(rpc, id, r, m);
      return m.list.map(model => model.id === m.current ? { ...model, isDefault: true } : model);
    } finally {
      if (caps.sessionCapabilities?.delete) await rpc.request("session/delete", { sessionId: id }, 5_000);
      else {
        // V2 holds a process lock on the conversation until this temporary connection exits.
        await this.shutdown();
        await removeV2(id);
      }
    }
  }

  async start(opts: HarnessStart): Promise<HarnessSession> {
    const { rpc, caps } = await this.conn();
    const mcpServers = opts.automation ? [{ name: "harelay_automation", ...opts.automation, env: [] }] : [];
    if (opts.resumeId) {
      if (!caps.loadSession && !caps.sessionCapabilities?.resume) throw new HarelayError("resume_unsupported", `${this.name} cannot resume sessions`);
      if (!caps.loadSession && this.sessions.has(opts.resumeId)) throw new HarelayError("busy", "该会话已在运行");
      // Registered before the call so the history replayed as session/update lands in this session first.
      // Instructions too: a session created but never prompted has no persona in its history yet.
      const s = this.add(opts.resumeId, rpc, caps, opts.cwd, opts.instructions);
      try {
        const result = await rpc.request(caps.loadSession ? "session/load" : "session/resume", { sessionId: opts.resumeId, cwd: opts.cwd, mcpServers });
        if (!caps.loadSession && this.o.resumeHistory) {
          s.restore(await this.o.resumeHistory(opts.cwd, opts.resumeId));
        }
        return await this.withModels(s, result, opts);
      } catch (e) {
        if (this.sessions.get(opts.resumeId) === s) this.sessions.delete(opts.resumeId);
        if (!caps.loadSession && e instanceof RpcError && e.message === "Internal error")
          throw new HarelayError("resume_failed", `${this.name} 无法续接会话。请确认原终端已经退出，并从原项目目录重试。`);
        throw e;
      }
    }
    const r = await rpc.request("session/new", { cwd: opts.cwd, mcpServers });
    // ACP's field is sessionId; Kiro also echoes it as _meta.id, accepted in case an agent only sends that.
    const id = str(r?.sessionId) ?? str(r?._meta?.id);
    if (!id) throw new Error(`${this.name}: session/new returned no sessionId`);
    return this.withModels(this.add(id, rpc, caps, opts.cwd, opts.instructions), r, opts);
  }

  private async withModels(s: AcpSession, r: Json, opts: HarnessStart): Promise<AcpSession> {
    const m = acpModels(r);
    try {
      if (this.o.kiro && m) s.kiroEffort = await KiroEffort.read(s.rpc, s.id, r, m);
      s.initModels(m, opts.nativeDefaultModel);
      s.readThoughtLevel(r);
      if (m && (!this.o.kiro || !opts.resumeId)) this.modelList = s.modelChoices()!;
      await s.configure(opts);
    } catch (e) {
      if (opts.effort !== undefined || ((this.o.dedicated || this.o.strictModel) && opts.model)) { await s.close(); throw e; }
      s.events.push({ k: "error", message: `无法切换到模型 ${opts.model}：${e instanceof Error ? e.message : String(e)}` });
    }
    return s;
  }

  async shutdown() {
    const rpc = this.rpc;
    rpc?.close();
    await rpc?.exited;
  }

  private add(id: string, rpc: StdioRpc, caps: Json, cwd: string, instructions?: string): AcpSession {
    const s = new AcpSession(id, rpc, caps, this.o.cancelGraceMs ?? 10_000, () => this.sessions.get(id) === s && this.sessions.delete(id), cwd, instructions, this.o.dedicated, this.o.resetEffortByModel);
    if (this.o.kiro) s.kiroUsage = new KiroUsage(rpc, id, !!caps._meta?.kiro);
    this.sessions.set(id, s);
    return s;
  }

  private backingOff(): boolean {
    return !!this.failed && Date.now() - this.failed.at < (this.o.retryMs ?? 30_000);
  }

  private conn(): Promise<Conn> {
    if (this.ready && this.rpc?.alive) return this.ready;
    if (this.backingOff()) return Promise.reject(this.failed!.error);
    let rpc: StdioRpc;
    try {
      rpc = new StdioRpc({
        command: this.o.command, args: this.o.args, cwd: this.o.cwd, env: this.o.env ?? childEnv(), jsonrpc2: true,
        onNotification: (method, params) => {
          if (method === "session/update") this.sessions.get(params?.sessionId)?.update(params.update);
          else if (method === "_kiro.dev/metadata") this.sessions.get(params?.sessionId)?.kiroUsage?.updateTurn(params.meteringUsage);
        },
        onRequest: async (method, params, id) => {
          if (method !== "session/request_permission") throw new RpcError(-32601, "not supported by harelay");
          const s = this.sessions.get(params?.sessionId);
          return s ? s.askPermission(params, id) : CANCELLED;
        },
        onExit: () => {
          for (const [id, s] of this.sessions) {
            if (s.rpc !== rpc) continue;
            this.sessions.delete(id);
            s.events.fail(new Error(`${this.name} agent exited`));
          }
          if (this.rpc === rpc) { this.rpc = null; this.ready = null; }
          this.o.onExit?.();
        },
      });
    } catch (e) {
      this.failed = { at: Date.now(), error: e }; // command not found
      return Promise.reject(e);
    }
    this.rpc = rpc;
    const ready = rpc.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: "harelay", version: "0.1.0" },
    }, 15_000).then((r): Conn => {
      this.failed = undefined;
      return { rpc, caps: r?.agentCapabilities ?? {} };
    });
    ready.catch((e) => { this.failed = { at: Date.now(), error: e }; rpc.close(); });
    return (this.ready = ready);
  }
}

/** Owns one ACP process per live session, including processes still starting up. */
export class DedicatedAcpSessions {
  private engines = new Set<AcpAdapter>();

  async start(name: string, options: AcpOptions, session: HarnessStart, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const engine = new AcpAdapter(name, { ...options, cwd: session.cwd, dedicated: true,
      onExit: () => this.engines.delete(engine) });
    this.engines.add(engine);
    const abort = () => { void engine.shutdown(); };
    signal?.addEventListener("abort", abort, { once: true });
    try {
      return await engine.start(session);
    } catch (error) {
      this.engines.delete(engine);
      await engine.shutdown();
      throw error;
    } finally {
      signal?.removeEventListener("abort", abort);
    }
  }

  models(resumeId: string) {
    for (const engine of this.engines) {
      const models = engine.sessionModels(resumeId);
      if (models) return models;
    }
  }

  async shutdown() { await Promise.all([...this.engines].map(engine => engine.shutdown())); }
}

type Turn = { command: boolean; cancelled: boolean; timer?: ReturnType<typeof setTimeout>; end: (ev: HarnessEvent) => void };

class AcpSession implements HarnessSession {
  readonly events = new AsyncQueue<HarnessEvent>();
  readonly resumeId: Promise<string>;
  private approvals = new Map<string, { options: Json[]; resolve: (outcome: Json) => void }>();
  /** Last known title/kind/rawInput of in-flight tool calls; permission requests may carry only the id. */
  private tools = new Map<string, Json>();
  private turn: Turn | null = null;
  kiroUsage?: KiroUsage;
  private closed = false;
  models?: AcpModels;
  /** The agent's own pick when the session opened; what clearing the model goes back to. */
  defaultModel?: string;
  get nativeDefaultModel() { return this.defaultModel; }
  initModels(models?: AcpModels, initialModel?: string) {
    this.models = models;
    this.model = models?.current;
    this.defaultModel = initialModel ?? this.model;
  }

  private model?: string;
  private effort?: string;
  private thoughtLevel?: { id: string; values: string[]; current: string };
  readThoughtLevel(response: Json) {
    if (!Array.isArray(response?.configOptions)) return;
    const option = response.configOptions.find((o: Json) => o?.category === "thought_level" && o.type === "select"
      && str(o.id) && Array.isArray(o.options));
    this.thoughtLevel = option && { id: option.id, current: option.currentValue,
      values: option.options.map((o: Json) => o?.value).filter((v: unknown) => typeof v === "string") };
  }
  kiroEffort?: KiroEffort;
  modelChoices() {
    if (!this.kiroEffort && !this.thoughtLevel) return this.models?.list;
    if (!this.kiroEffort) return this.models?.list.map(m => ({ ...m, ...(m.id === this.defaultModel && { isDefault: true }),
      ...(m.id === this.model && { efforts: this.thoughtLevel!.values.filter(v => v && v !== "default") }) }));
    return this.models?.list.map(m => m.id === this.defaultModel ? { ...m, isDefault: true } : m);
  }

  constructor(readonly id: string, readonly rpc: StdioRpc, private caps: Json, private cancelGraceMs: number, private onClose: () => boolean, private cwd: string, private instructions?: string, private dedicated = false, private resetEffortByModel = false) {
    this.resumeId = Promise.resolve(id);
  }

  restore(events: HarnessEvent[]) {
    if (events.some(ev => ev.k === "user_text")) this.instructions = undefined;
    for (const ev of events) this.events.push(ev);
  }

  update(u: Json) {
    this.kiroUsage?.update(u);
    if (u?.sessionUpdate === "config_option_update") {
      this.kiroEffort?.update(u);
      this.readThoughtLevel(u);
    }
    if ((u?.sessionUpdate === "tool_call" || u?.sessionUpdate === "tool_call_update") && str(u.toolCallId)) {
      if (u.status === "completed" || u.status === "failed") this.tools.delete(u.toolCallId);
      else this.tools.set(u.toolCallId, { ...this.tools.get(u.toolCallId), ...Object.fromEntries(["title", "kind", "rawInput", "locations"].filter((k) => u[k] != null).map((k) => [k, u[k]])) });
    }
    for (const ev of mapAcpUpdate(u)) {
      if (ev.k === "user_text") this.instructions = undefined; // replayed history has a prompt, so the persona went with it
      this.events.push(ev);
    }
  }

  askPermission(params: Json, rpcId: number | string): Promise<Json> {
    if (this.closed || this.turn?.cancelled) return Promise.resolve(CANCELLED);
    const tc = params?.toolCall ?? {};
    const approvalId = String(tc.toolCallId ?? rpcId);
    const known = this.tools.get(approvalId) ?? {};
    const nativeKind = str(tc.kind) ?? str(known.kind);
    const toolName = str(tc._meta?.toolName) ?? str(tc.title) ?? str(known.title);
    this.approvals.get(approvalId)?.resolve(CANCELLED); // the agent asked again for the same tool call
    return new Promise((resolve) => {
      this.approvals.set(approvalId, { options: Array.isArray(params?.options) ? params.options : [], resolve });
      this.events.push({
        k: "approval_request", approvalId,
        // Qwen's permission title can be just "{}"; its metadata names the actual MCP tool.
        tool: toolName ?? nativeKind ?? "tool",
        input: tc.rawInput ?? known.rawInput ?? null, reason: str(params?.title),
        kind: acpKind(tc.kind ?? known.kind, tc.locations ?? known.locations, this.cwd), key: !nativeKind || nativeKind === "other" ? toolName ?? "" : nativeKind,
      });
    });
  }

  get supportsImages() { return this.caps.promptCapabilities?.image === true; }

  send(text: string, images: ChatImage[] = []): void {
    const usage = !images.length && text.trim() === "/usage" ? this.kiroUsage : undefined;
    const turn: Turn = {
      command: !!usage,
      cancelled: false,
      end: (ev) => { // first settlement wins; a reply after the cancel grace period is ignored
        if (this.turn !== turn) return;
        clearTimeout(turn.timer);
        this.turn = null;
        this.events.push(turn.cancelled ? INTERRUPTED : ev);
      },
    };
    this.turn = turn;
    const failed = (e: unknown) => turn.end({ k: "turn_end", status: "failed", error: e instanceof Error ? e.message : String(e) });
    if (usage) {
      usage.read().then(report => {
        if (this.closed || this.turn !== turn) return;
        this.events.push({ k: "text", text: report });
        turn.end({ k: "turn_end", status: "completed" });
      }, failed);
      return;
    }
    // ACP has no system-prompt field: the persona rides on the session's first successful prompt.
    if (this.instructions) text = `[角色设定]\n${this.instructions}\n[/角色设定]\n\n${text}`;
    const prompt = [
      ...(text || !images.length ? [{ type: "text", text }] : []),
      ...images.map(({ mimeType, data }) => ({ type: "image", mimeType, data })),
    ];
    this.rpc.request("session/prompt", { sessionId: this.id, prompt }, 0).then(
      (r) => { this.instructions = undefined; turn.end(stopReasonToTurnEnd(r?.stopReason)); },
      failed,
    );
  }

  async interrupt(): Promise<void> {
    if (this.turn?.command) return this.turn.end(INTERRUPTED);
    this.rpc.notify("session/cancel", { sessionId: this.id }); // harmless when idle
    this.cancelApprovals(); // ACP: the client must answer pending permission requests with cancelled
    const t = this.turn;
    if (!t) return this.events.push(INTERRUPTED);
    if (t.cancelled) return;
    t.cancelled = true;
    t.timer = setTimeout(() => t.end(INTERRUPTED), this.cancelGraceMs);
  }

  async configure(o: SessionConfig): Promise<void> {
    const want = o.model || this.defaultModel, previous = this.model ?? this.defaultModel;
    if (!this.models || !want) {
      if (o.effort) throw Error("当前 ACP 会话不支持思考强度");
      return;
    }
    if (o.effort) this.kiroEffort?.validate(want, o.effort);
    const changeModel = want !== previous;
    const switchModel = async (model: string) => {
      const r = await this.rpc.request(...this.models!.set(this.id, model), 15_000);
      if (this.kiroEffort && Array.isArray(r?.configOptions) && acpModels(r)?.current !== model)
        throw Error("Kiro 未确认模型切换");
      this.kiroEffort?.update(r);
      this.model = model;
      this.readThoughtLevel(r);
    };
    if (changeModel) await switchModel(want);
    const effort = o.effort ?? (this.effort && this.thoughtLevel && !this.kiroEffort && !changeModel ? "" : undefined);
    if (effort !== undefined && (effort !== this.effort || changeModel)) {
      try {
        await this.setEffort(want, effort);
      } catch (e) {
        if (changeModel && previous) {
          await switchModel(previous);
          if (this.effort) await this.setEffort(previous, this.effort);
        }
        throw e;
      }
    }
    this.effort = o.effort;
  }

  private async setEffort(model: string, effort: string) {
    if (this.kiroEffort) return this.kiroEffort.set(model, effort, this.models!);
    const control = this.thoughtLevel;
    if (!control && !effort) return;
    if (!effort && this.resetEffortByModel && !control?.values.includes("")) {
      this.readThoughtLevel(await this.rpc.request(...this.models!.set(this.id, model), 15_000));
      return;
    }
    const value = effort || (control?.values.includes("") ? "" : "default");
    if (!control?.values.includes(value)) throw Error("当前 ACP 模型不支持这个思考强度");
    if (control.current === value) return;
    this.readThoughtLevel(await this.rpc.request("session/set_config_option", { sessionId: this.id, configId: control.id, value }, 15_000));
    if (this.thoughtLevel?.current !== value) throw Error("ACP 未确认思考强度切换");
  }

  respondApproval(approvalId: string, decision: Decision): void {
    const a = this.approvals.get(approvalId);
    if (!a) return;
    this.approvals.delete(approvalId);
    // v1 only ever grants once: allow_always is never chosen (spec §5.4/§11).
    const pick = (...kinds: string[]) => kinds.map((k) => a.options.find((o) => o?.kind === k && str(o.optionId))).find(Boolean);
    const opt = decision === "allow" ? pick("allow_once") : pick("reject_once", "reject_always");
    a.resolve(opt ? { outcome: { outcome: "selected", optionId: opt.optionId } } : CANCELLED);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const registered = this.onClose(); // false: a late start whose id now belongs to another session; don't touch it
    if (this.turn && !this.turn.command && registered) this.rpc.notify("session/cancel", { sessionId: this.id });
    this.cancelApprovals();
    clearTimeout(this.turn?.timer);
    this.turn = null;
    if (registered && this.caps.sessionCapabilities?.close) await this.rpc.request("session/close", { sessionId: this.id }, 5_000).catch(() => {});
    this.events.end();
    if (registered && this.dedicated) { this.rpc.close(); await this.rpc.exited; }
  }

  private cancelApprovals() {
    for (const a of this.approvals.values()) a.resolve(CANCELLED);
    this.approvals.clear();
  }
}
