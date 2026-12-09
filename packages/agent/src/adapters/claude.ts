import { tmpdir } from "node:os";
import type {
  CanUseTool, Options, PermissionMode, PermissionResult, Query, SDKUserMessage, getSessionMessages, listSessions, query,
} from "@anthropic-ai/claude-agent-sdk";
import type { ApprovalLevel, Decision, HarnessEvent, ModelInfo, SessionInfo } from "@harelay/protocol";
import { AsyncQueue } from "../util/async-queue";
import { childEnv } from "../util/env";
import { claudeKind, mapHistoryMessage, mapSdkMessage } from "./claude-map";
import type { HarnessAdapter, HarnessSession, SessionConfig } from "./types";

export interface ClaudeOptions { executable?: string } // config.claude.executable; default: the CLI bundled with the SDK
export interface ClaudeDeps { query?: typeof query; listSessions?: typeof listSessions; getSessionMessages?: typeof getSessionMessages } // test injection

type Sdk = Required<ClaudeDeps>;
const ASK_DENIED = "当前客户端不支持选项式提问，请直接在回复文字里提出问题，用户会在聊天里回答。";
const USER_DENIED = "用户在手机上拒绝了这个操作";
const INTERRUPTED = "已中断";
const SUPERSEDED = "同一个工具调用又请求了一次审批，旧的请求作废";
const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));
/** Claude's own mode for a level; read is handled by the agent (default mode asks for out-of-project reads). */
const mode = (a?: ApprovalLevel): PermissionMode => (a === "trust" ? "acceptEdits" : a === "yolo" ? "bypassPermissions" : "default");

export class ClaudeAdapter implements HarnessAdapter {
  readonly name = "claude";
  private modelList?: Promise<ModelInfo[]>;
  constructor(private opts: ClaudeOptions = {}, private deps: ClaudeDeps = {}) {}

  /** Asked once from a query that never gets a prompt, then cached; a failure is retried next time. */
  models(): Promise<ModelInfo[]> {
    this.modelList ??= (async () => {
      const input = new AsyncQueue<SDKUserMessage>(), abort = new AbortController();
      const q = (await this.sdk()).query({ prompt: input, options: { cwd: tmpdir(), env: childEnv(), permissionMode: "default", pathToClaudeCodeExecutable: this.opts.executable, abortController: abort } });
      try {
        return (await q.supportedModels()).map((m) => ({ id: m.value, name: m.displayName || m.value }));
      } finally {
        input.end();
        q.close();
        abort.abort();
      }
    })();
    this.modelList.catch(() => (this.modelList = undefined));
    return this.modelList;
  }

  // Loaded lazily so a missing SDK install only breaks Claude, not the agent.
  private async sdk(): Promise<Sdk> {
    const d = this.deps;
    if (d.query && d.listSessions && d.getSessionMessages) return d as Sdk;
    return { ...(await import("@anthropic-ai/claude-agent-sdk")), ...d } as Sdk;
  }

  async available() { return this.sdk().then(() => true, () => false); } // credential problems surface at start or on the first turn

  async listSessions(cwd?: string): Promise<SessionInfo[]> {
    const list = await (await this.sdk()).listSessions({ dir: cwd, limit: 50 });
    return list.map((s) => ({ id: s.sessionId, title: s.customTitle || s.summary || s.firstPrompt || s.sessionId, cwd: s.cwd ?? cwd ?? "", updatedAt: s.lastModified }));
  }

  async start({ cwd, resumeId, instructions, model, approval }: { cwd: string; resumeId?: string; instructions?: string } & SessionConfig): Promise<HarnessSession> {
    const sdk = await this.sdk();
    const history: HarnessEvent[] = [];
    if (resumeId) {
      try {
        for (const m of await sdk.getSessionMessages(resumeId, { dir: cwd })) history.push(...mapHistoryMessage(m));
      } catch (e) {
        history.push({ k: "error", message: `could not load Claude history: ${msg(e)}` });
      }
    }
    return new ClaudeSession(sdk.query, {
      cwd, resume: resumeId, env: childEnv(), includePartialMessages: true, permissionMode: mode(approval),
      // Only when asked for: it is what lets the session enter bypassPermissions at all.
      ...(approval === "yolo" ? { allowDangerouslySkipPermissions: true } : {}),
      ...(model ? { model } : {}),
      pathToClaudeCodeExecutable: this.opts.executable,
      ...(instructions ? { systemPrompt: { type: "preset", preset: "claude_code", append: instructions } as const } : {}),
    }, history, resumeId, { model, approval });
  }
}

class ClaudeSession implements HarnessSession {
  readonly events = new AsyncQueue<HarnessEvent>();
  readonly resumeId: Promise<string>;
  private input = new AsyncQueue<SDKUserMessage>();
  private abort = new AbortController();
  private pending = new Map<string, (d: Decision, message?: string, interrupt?: boolean) => void>();
  private interrupted = false;
  private closed = false;
  private setId?: (id: string) => void;
  private q: Query;
  private cwd: string;

  constructor(run: typeof query, options: Options, history: HarnessEvent[], resumeId: string | undefined, private config: SessionConfig) {
    this.cwd = options.cwd ?? "";
    // Stays pending if the process dies before reporting an id; SessionManager marks the session dead anyway.
    this.resumeId = resumeId ? Promise.resolve(resumeId) : new Promise((r) => (this.setId = r));
    for (const ev of history) this.events.push(ev);
    this.q = run({ prompt: this.input, options: { ...options, canUseTool: this.canUseTool, abortController: this.abort } });
    void this.pump();
  }

  private async pump() {
    try {
      for await (const m of this.q) {
        if ("session_id" in m && m.session_id) this.setId?.(m.session_id);
        for (const ev of mapSdkMessage(m, { interrupted: this.interrupted })) this.events.push(ev);
        if (m.type === "result") this.interrupted = false;
      }
      this.events.end();
    } catch (e) {
      if (!this.closed) this.events.fail(e);
    }
  }

  private canUseTool: CanUseTool = (toolName, input, opts) => {
    if (toolName === "AskUserQuestion") return Promise.resolve({ behavior: "deny", message: ASK_DENIED });
    const approvalId = opts.toolUseID;
    return new Promise<PermissionResult>((resolve) => {
      const settle = (d: Decision, message?: string, interrupt?: boolean) => {
        if (this.pending.get(approvalId) === settle) this.pending.delete(approvalId);
        opts.signal.removeEventListener("abort", onAbort);
        resolve(d === "allow" ? { behavior: "allow", updatedInput: input }
          : { behavior: "deny", message: message || USER_DENIED, ...(interrupt ? { interrupt: true } : {}) });
      };
      const onAbort = () => settle("deny", INTERRUPTED);
      if (opts.signal.aborted) return onAbort();
      opts.signal.addEventListener("abort", onAbort, { once: true });
      this.pending.get(approvalId)?.("deny", SUPERSEDED);
      this.pending.set(approvalId, settle);
      this.events.push({
        k: "approval_request", approvalId, tool: toolName, input, ...(opts.decisionReason ? { reason: opts.decisionReason } : {}),
        kind: claudeKind(toolName, input, this.cwd), key: toolName,
      });
    });
  };

  send(text: string) {
    this.interrupted = false; // a late interrupt after the last result must not mislabel this turn
    this.input.push({ type: "user", message: { role: "user", content: text }, parent_tool_use_id: null } as SDKUserMessage);
  }

  async interrupt() {
    this.interrupted = true;
    for (const settle of [...this.pending.values()]) settle("deny", INTERRUPTED, true);
    // The SDK then emits a result (turn_end interrupted). If it can't, abort so events fail and the session goes dead rather than hanging.
    await this.q.interrupt().catch(() => this.abort.abort());
  }

  async configure(o: SessionConfig) {
    if (o.model !== this.config.model) {
      await this.q.setModel(o.model);
      this.config.model = o.model;
    }
    if (mode(o.approval) !== mode(this.config.approval)) {
      // Refused (e.g. bypassPermissions without allowDangerouslySkipPermissions at start): the agent-side policy still auto-allows.
      await this.q.setPermissionMode(mode(o.approval)).catch(() => {});
      this.config.approval = o.approval;
    }
  }

  respondApproval(approvalId: string, decision: Decision, message?: string) {
    this.pending.get(approvalId)?.(decision, message);
  }

  async close() {
    this.closed = true;
    this.input.end();
    this.abort.abort();
    this.events.end();
  }
}
