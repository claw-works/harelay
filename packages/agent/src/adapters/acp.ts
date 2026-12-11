import type { Decision, HarnessEvent, ChatImage, ModelInfo, SessionInfo } from "@harelay/protocol";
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

  async start(opts: HarnessStart): Promise<HarnessSession> {
    const { rpc, caps } = await this.conn();
    const mcpServers = opts.automation ? [{ name: "harelay_automation", ...opts.automation, env: [] }] : [];
    if (opts.resumeId) {
      if (!caps.loadSession) throw new HarelayError("resume_unsupported", `${this.name} cannot resume sessions`);
      // Registered before the call so the history replayed as session/update lands in this session first.
      // Instructions too: a session created but never prompted has no persona in its history yet.
      const s = this.add(opts.resumeId, rpc, caps, opts.cwd, opts.instructions);
      try {
        return await this.withModels(s, await rpc.request("session/load", { sessionId: opts.resumeId, cwd: opts.cwd, mcpServers }), opts.model);
      } catch (e) {
        if (this.sessions.get(opts.resumeId) === s) this.sessions.delete(opts.resumeId);
        throw e;
      }
    }
    const r = await rpc.request("session/new", { cwd: opts.cwd, mcpServers });
    // ACP's field is sessionId; Kiro also echoes it as _meta.id, accepted in case an agent only sends that.
    const id = str(r?.sessionId) ?? str(r?._meta?.id);
    if (!id) throw new Error(`${this.name}: session/new returned no sessionId`);
    return this.withModels(this.add(id, rpc, caps, opts.cwd, opts.instructions), r, opts.model);
  }

  private async withModels(s: AcpSession, r: Json, model?: string): Promise<AcpSession> {
    const m = acpModels(r);
    if (m) this.modelList = m.list;
    s.models = m;
    s.defaultModel = m?.current;
    // A model that can't be set is not worth failing the start over: say so and go on with the harness default.
    await s.configure({ model }).catch((e) => s.events.push({ k: "error", message: `无法切换到模型 ${model}：${e instanceof Error ? e.message : String(e)}` }));
    return s;
  }

  shutdown(): void {
    this.rpc?.close();
  }

  private add(id: string, rpc: StdioRpc, caps: Json, cwd: string, instructions?: string): AcpSession {
    const s = new AcpSession(id, rpc, caps, this.o.cancelGraceMs ?? 10_000, () => this.sessions.get(id) === s && this.sessions.delete(id), cwd, instructions);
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
        command: this.o.command, args: this.o.args, env: childEnv(), jsonrpc2: true,
        onNotification: (method, params) => {
          if (method === "session/update") this.sessions.get(params?.sessionId)?.update(params.update);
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

type Turn = { cancelled: boolean; timer?: ReturnType<typeof setTimeout>; end: (ev: HarnessEvent) => void };

class AcpSession implements HarnessSession {
  readonly events = new AsyncQueue<HarnessEvent>();
  readonly resumeId: Promise<string>;
  private approvals = new Map<string, { options: Json[]; resolve: (outcome: Json) => void }>();
  /** Last known title/kind/rawInput of in-flight tool calls; permission requests may carry only the id. */
  private tools = new Map<string, Json>();
  private turn: Turn | null = null;
  private closed = false;
  models?: AcpModels;
  /** The agent's own pick when the session opened; what clearing the model goes back to. */
  defaultModel?: string;
  private model?: string;

  constructor(readonly id: string, readonly rpc: StdioRpc, private caps: Json, private cancelGraceMs: number, private onClose: () => boolean, private cwd: string, private instructions?: string) {
    this.resumeId = Promise.resolve(id);
  }

  update(u: Json) {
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
    this.approvals.get(approvalId)?.resolve(CANCELLED); // the agent asked again for the same tool call
    return new Promise((resolve) => {
      this.approvals.set(approvalId, { options: Array.isArray(params?.options) ? params.options : [], resolve });
      this.events.push({
        k: "approval_request", approvalId,
        tool: str(tc.title) ?? str(known.title) ?? str(tc.kind) ?? str(known.kind) ?? "tool",
        input: tc.rawInput ?? known.rawInput ?? null, reason: str(params?.title),
        kind: acpKind(tc.kind ?? known.kind, tc.locations ?? known.locations, this.cwd), key: str(tc.kind) ?? str(known.kind) ?? "other",
      });
    });
  }

  get supportsImages() { return this.caps.promptCapabilities?.image === true; }

  send(text: string, images: ChatImage[] = []): void {
    // ACP has no system-prompt field: the persona rides on the session's first successful prompt.
    if (this.instructions) text = `[角色设定]\n${this.instructions}\n[/角色设定]\n\n${text}`;
    const turn: Turn = {
      cancelled: false,
      end: (ev) => { // first settlement wins; a reply after the cancel grace period is ignored
        if (this.turn !== turn) return;
        clearTimeout(turn.timer);
        this.turn = null;
        this.events.push(turn.cancelled ? INTERRUPTED : ev);
      },
    };
    this.turn = turn;
    const prompt = [
      ...(text || !images.length ? [{ type: "text", text }] : []),
      ...images.map(({ mimeType, data }) => ({ type: "image", mimeType, data })),
    ];
    this.rpc.request("session/prompt", { sessionId: this.id, prompt }, 0).then(
      (r) => { this.instructions = undefined; turn.end(stopReasonToTurnEnd(r?.stopReason)); },
      (e) => turn.end({ k: "turn_end", status: "failed", error: e instanceof Error ? e.message : String(e) }),
    );
  }

  async interrupt(): Promise<void> {
    this.rpc.notify("session/cancel", { sessionId: this.id }); // harmless when idle
    this.cancelApprovals(); // ACP: the client must answer pending permission requests with cancelled
    const t = this.turn;
    if (!t) return this.events.push(INTERRUPTED);
    if (t.cancelled) return;
    t.cancelled = true;
    t.timer = setTimeout(() => t.end(INTERRUPTED), this.cancelGraceMs);
  }

  /** Model only: ACP has no approval modes, the agent answers permission requests itself. */
  async configure(o: SessionConfig): Promise<void> {
    const want = o.model || this.defaultModel;
    if (!this.models || !want || want === (this.model ?? this.defaultModel)) return;
    await this.rpc.request(...this.models.set(this.id, want), 15_000);
    this.model = want;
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
    if (this.turn && registered) this.rpc.notify("session/cancel", { sessionId: this.id });
    this.cancelApprovals();
    clearTimeout(this.turn?.timer);
    this.turn = null;
    if (registered && this.caps.sessionCapabilities?.close) await this.rpc.request("session/close", { sessionId: this.id }, 5_000).catch(() => {});
    this.events.end();
  }

  private cancelApprovals() {
    for (const a of this.approvals.values()) a.resolve(CANCELLED);
    this.approvals.clear();
  }
}
