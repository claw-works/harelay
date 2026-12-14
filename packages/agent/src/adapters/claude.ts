import { stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import type {
  CanUseTool, EffortLevel, Options, PermissionMode, PermissionResult, Query, SDKUserMessage, getSessionMessages, listSessions, query,
} from "@anthropic-ai/claude-agent-sdk";
import type { ApprovalLevel, ChatImage, ControlOwner, Decision, HarnessEvent, ModelInfo, SessionInfo } from "@harelay/protocol";
import { holdsLease, leaseToHarelay, leaseToTerminal, leaseToTyper, liveLease, processGroupOf, procStartOf } from "../control-lease";
import { HarelayError, withTimeout } from "../errors";
import { AsyncQueue } from "../util/async-queue";
import { childEnv } from "../util/env";
import { assertClaudeSessionAvailable, claudeSessionsDir, liveClaudeSessions } from "./claude-live";
import { ClaudePeerNotifier, type ClaudeNotifier } from "./claude-peer";
import { ClaudeProcessGroup, ownsClaudeProcessGroup } from "./claude-process";
import { claudeKind, mapHistoryMessage, mapSdkMessage } from "./claude-map";
import { SubagentWatch } from "./claude-subagents";
import { claudeProjectsDir, findTranscript, isChatEntry, isHumanTurn, watchTranscript } from "./claude-transcript";
import type { HarnessAdapter, HarnessSession, HarnessStart, SessionConfig, TerminalActivity, TranscriptFollow } from "./types";

export interface ClaudeOptions {
  executable?: string; // config.claude.executable; default: the CLI bundled with the SDK
  /** HARELAY_HOME; control leases live in <leaseHome>/lease/. Without it harelay can't take over a live session. */
  leaseHome?: string;
  /** Claude Code's live-process records; default $CLAUDE_CONFIG_DIR/sessions or ~/.claude/sessions. */
  sessionsDir?: string;
  /** How takeover / handback reach the other live process; default its cross-session socket. */
  notifier?: ClaudeNotifier;
  /** Claude Code's transcripts; default $CLAUDE_CONFIG_DIR/projects or ~/.claude/projects. */
  projectsDir?: string;
  /** How often a followed transcript is polled for new lines. */
  transcriptPollMs?: number;
  /** Sidechain rows / subagent transcripts written this recently mean a subagent is still at work (default 20 s). */
  subagentQuietMs?: number;
}
export interface ClaudeDeps { query?: typeof query; listSessions?: typeof listSessions; getSessionMessages?: typeof getSessionMessages; modelsTimeoutMs?: number } // test injection

type Sdk = Required<Omit<ClaudeDeps, "modelsTimeoutMs">>;
const ASK_DENIED = "当前客户端不支持选项式提问，请直接在回复文字里提出问题，用户会在聊天里回答。";
const USER_DENIED = "用户拒绝了这个操作";
const INTERRUPTED = "已中断";
const SUPERSEDED = "同一个工具调用又请求了一次审批，旧的请求作废";
const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));
/** Claude's own mode for a level; read is handled by the agent (default mode asks for out-of-project reads). */
const mode = (a?: ApprovalLevel): PermissionMode => (a === "trust" ? "acceptEdits" : a === "yolo" ? "bypassPermissions" : "default");
/** How much a mode lets through without canUseTool; a mode we don't map (auto, dontAsk...) counts as the widest. */
const rank = (m: PermissionMode) => ({ default: 0, acceptEdits: 1, bypassPermissions: 2 } as Record<string, number>)[m] ?? 3;

function claudeEffort(value: string): EffortLevel {
  if (value === "low" || value === "medium" || value === "high" || value === "xhigh" || value === "max") return value;
  throw Error("Claude Code 不支持这个思考强度");
}

export class ClaudeAdapter implements HarnessAdapter {
  readonly name = "claude";
  private modelList?: Promise<ModelInfo[]>;
  private subagents: SubagentWatch;
  constructor(private opts: ClaudeOptions = {}, private deps: ClaudeDeps = {}) {
    this.subagents = new SubagentWatch(opts.subagentQuietMs);
  }

  /** Asked once from a query that never gets a prompt, then cached; a failure is retried next time. */
  models(): Promise<ModelInfo[]> {
    this.modelList ??= (async () => {
      const input = new AsyncQueue<SDKUserMessage>(), abort = new AbortController();
      const group = process.platform === "win32" ? undefined : new ClaudeProcessGroup();
      const q = (await this.sdk()).query({ prompt: input, options: { cwd: tmpdir(), env: childEnv(), spawnClaudeCodeProcess: group?.spawn, permissionMode: "default", pathToClaudeCodeExecutable: this.opts.executable, abortController: abort } });
      try {
        const list = await withTimeout(q.supportedModels(), this.deps.modelsTimeoutMs ?? 15_000, "harness_unavailable", "Claude did not list its models in time");
        return list.map((m) => ({ id: m.value, name: m.displayName || m.value,
          ...(m.value === "default" && { isDefault: true }),
          ...(m.supportsEffort !== false && m.supportedEffortLevels?.length && { efforts: m.supportedEffortLevels }) }));
      } finally {
        input.end();
        q.close();
        abort.abort();
        await group?.close();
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

  private get sessionsDir() { return this.opts.sessionsDir ?? claudeSessionsDir(); }
  private get notifier() { return this.opts.notifier ?? new ClaudePeerNotifier(this.sessionsDir); }

  /** Live CLIs of this conversation that this agent did not spawn (a reparented CLI in one of our groups is ours). */
  private async foreign(resumeId: string) {
    return (await liveClaudeSessions(resumeId, this.sessionsDir)).filter((r) => {
      const pgid = processGroupOf(r.pid);
      return pgid === undefined || !ownsClaudeProcessGroup(pgid);
    });
  }

  async holdsControl(resumeId: string) {
    return !!this.opts.leaseHome && await holdsLease(this.opts.leaseHome, resumeId);
  }

  async controlOwner(resumeId: string): Promise<ControlOwner | undefined> {
    const foreign = await this.foreign(resumeId);
    if (!foreign.length || await this.holdsControl(resumeId)) return undefined;
    const lease = this.opts.leaseHome ? await liveLease(this.opts.leaseHome, resumeId) : undefined;
    const r = foreign.find((f) => f.pid === lease?.owner_pid) ?? foreign[0];
    const leased = lease?.owner_pid === r.pid;
    return { pid: r.pid, by: leased ? lease.by : "terminal", ...(leased ? { since: lease.since } : {}),
      ...(typeof r.entrypoint === "string" ? { entrypoint: r.entrypoint.slice(0, 40) } : {}) };
  }

  private self() { return { pid: process.pid, procStart: procStartOf(process.pid) }; }

  /** Leases the conversation to this agent and tells the other live CLIs (fails closed); false = already held. */
  async takeControl(resumeId: string, notice?: string): Promise<boolean> {
    const home = this.opts.leaseHome;
    if (!home) throw new HarelayError("bad_request", "这台工作机未启用控制权租约");
    return leaseToHarelay({ home, resumeId, agent: this.self(), others: await this.foreign(resumeId), notifier: this.notifier, notice });
  }

  /** Hands the lease to the other live CLI (or frees it) and tells it so. false = this agent did not hold it. */
  async releaseControl(resumeId: string, notice: string): Promise<boolean> {
    const home = this.opts.leaseHome;
    if (!home) return false;
    return leaseToTerminal({ home, resumeId, agent: this.self(), others: await this.foreign(resumeId), notifier: this.notifier, notice });
  }

  async notifyControl(resumeId: string, notice: string): Promise<void> {
    for (const r of await this.foreign(resumeId)) await this.notifier.notify(r, notice);
  }

  /**
   * "turn": Claude Code marks its record "busy" while a turn runs (a CLI too old to say so counts as idle); "subagent":
   * the transcript shows a subagent still at work (see claude-subagents.ts).
   */
  async controlBusy(resumeId: string): Promise<TerminalActivity> {
    const others = await this.foreign(resumeId);
    if (!others.length) return false;
    if (others.some((r) => r.status === "busy")) return "turn";
    const path = await findTranscript(resumeId, others[0].cwd, this.opts.projectsDir ?? claudeProjectsDir());
    for (const r of others) {
      if ((await this.subagents.active(path, { since: r.startedAt, entrypoint: r.entrypoint })).length) return "subagent";
    }
    return false;
  }

  async yieldControl(resumeId: string): Promise<boolean> {
    const home = this.opts.leaseHome;
    if (!home) return false;
    return leaseToTyper({ home, resumeId, agent: this.self(), others: await this.foreign(resumeId) });
  }

  /**
   * History (getSessionMessages) as of now, then every later main-chain message from the transcript file, mapped the
   * same way; messages already in the history are skipped by uuid. Assistant text arrives per finished content block:
   * Claude Code writes no partial text to the transcript.
   */
  async followTranscript(cwd: string, resumeId: string, o: { history: boolean; onEvents: (evs: HarnessEvent[]) => void; onHuman: () => void; onError?: (e: unknown) => void }): Promise<TranscriptFollow> {
    const dir = this.opts.projectsDir ?? claudeProjectsDir();
    const locate = () => findTranscript(resumeId, cwd, dir);
    const path = await locate();
    const from = path ? await stat(path).then((st) => st.size, () => 0) : 0;
    const seen = new Set<string>(), history: HarnessEvent[] = [];
    if (o.history) {
      for (const m of await (await this.sdk()).getSessionMessages(resumeId, { dir: cwd })) {
        seen.add(m.uuid);
        history.push(...mapHistoryMessage(m));
      }
    }
    const watch = watchTranscript({
      locate, from, pollMs: this.opts.transcriptPollMs, onError: o.onError,
      onEntry: (e) => {
        if (e.sessionId !== resumeId || (typeof e.uuid === "string" && seen.has(e.uuid))) return;
        if (isHumanTurn(e, resumeId)) o.onHuman();
        if (!isChatEntry(e)) return;
        seen.add(e.uuid as string);
        const evs = mapHistoryMessage({ type: e.type, uuid: e.uuid, session_id: resumeId, message: e.message, parent_tool_use_id: null } as Parameters<typeof mapHistoryMessage>[0]);
        if (evs.length) o.onEvents(evs);
      },
    });
    return { history, close: () => watch.close() };
  }

  async readHistory(cwd: string, resumeId: string) {
    return (await (await this.sdk()).getSessionMessages(resumeId, {dir:cwd})).flatMap(mapHistoryMessage);
  }

  async start({ cwd, resumeId, instructions, model, effort, approval, automation }: HarnessStart, startSignal?: AbortSignal): Promise<HarnessSession> {
    const sdk = await this.sdk();
    const history: HarnessEvent[] = [];
    if (resumeId) {
      try {
        for (const ev of await this.readHistory(cwd, resumeId)) history.push(ev);
      } catch (e) {
        history.push({ k: "error", message: `could not load Claude history: ${msg(e)}` });
      }
      // After a takeover the terminal keeps running; it is the lease that makes it read-only.
      if (!(this.opts.leaseHome && await holdsLease(this.opts.leaseHome, resumeId))) await assertClaudeSessionAvailable(resumeId, this.sessionsDir);
    }
    startSignal?.throwIfAborted(); // history may finish after a timed-out resume was retried
    const session = new ClaudeSession(sdk.query, {
      ...(automation && { mcpServers: { harelay_automation: automation } }),
      cwd, resume: resumeId, env: childEnv(), includePartialMessages: true, permissionMode: mode(approval),
      // Only when asked for: it is what lets the session enter bypassPermissions at all.
      ...(approval === "yolo" ? { allowDangerouslySkipPermissions: true } : {}),
      ...(model ? { model } : {}), ...(effort ? { effort: claudeEffort(effort) } : {}),
      pathToClaudeCodeExecutable: this.opts.executable,
      ...(instructions ? { systemPrompt: { type: "preset", preset: "claude_code", append: instructions } as const } : {}),
    }, history, resumeId, { model, approval, effort: effort || undefined });
    try {
      if (effort === "") await session.configure({ model, approval, effort });
      return session;
    } catch (e) { await session.close(); throw e; }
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
  private scheduled = false;
  private background = false;
  private nativeBusy = false;
  get keepAliveWhileIdle() { return this.scheduled || this.background || this.nativeBusy; }
  private setId?: (id: string) => void;
  private group = process.platform === "win32" ? undefined : new ClaudeProcessGroup();
  private q: Query;
  private cwd: string;
  /** The permission mode Claude is (as far as we know) in. */
  private mode: PermissionMode;

  constructor(run: typeof query, options: Options, history: HarnessEvent[], resumeId: string | undefined, private config: SessionConfig) {
    this.cwd = options.cwd ?? "";
    this.mode = options.permissionMode ?? "default";
    // Stays pending if the process dies before reporting an id; SessionManager marks the session dead anyway.
    this.resumeId = resumeId ? Promise.resolve(resumeId) : new Promise((r) => (this.setId = r));
    for (const ev of history) this.events.push(ev);
    this.q = run({ prompt: this.input, options: {
      ...options, spawnClaudeCodeProcess: this.group?.spawn, canUseTool: this.canUseTool, abortController: this.abort,
      hooks: { Stop: [{ hooks: [async input => {
        if (input.hook_event_name === "Stop" && input.session_crons) this.scheduled = input.session_crons.length > 0;
        return {};
      }] }] },
    } });
    void this.pump();
  }

  private async pump() {
    try {
      for await (const m of this.q) {
        if ("session_id" in m && m.session_id) this.setId?.(m.session_id);
        if (m.type === "system" && m.subtype === "background_tasks_changed") this.background = m.tasks.some(task => !task.ambient);
        if (m.type === "system" && m.subtype === "session_state_changed") this.nativeBusy = m.state !== "idle";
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

  readonly supportsImages = true;

  send(text: string, images: ChatImage[] = []) {
    this.interrupted = false; // a late interrupt after the last result must not mislabel this turn
    const content = images.length ? [
      ...(text ? [{ type: "text" as const, text }] : []),
      ...images.map(({ mimeType, data }) => ({ type: "image" as const, source: { type: "base64" as const, media_type: mimeType, data } })),
    ] : text;
    this.input.push({ type: "user", message: { role: "user", content }, parent_tool_use_id: null } as SDKUserMessage);
  }

  async interrupt() {
    this.interrupted = true;
    for (const settle of [...this.pending.values()]) settle("deny", INTERRUPTED, true);
    // The SDK then emits a result (turn_end interrupted). If it can't, abort so events fail and the session goes dead rather than hanging.
    await this.q.interrupt().catch(() => this.abort.abort());
  }

  async configure(o: SessionConfig) {
    if (o.effort !== this.config.effort) {
      await this.q.applyFlagSettings({ effortLevel: o.effort ? claudeEffort(o.effort) : null,
        ...(o.model !== this.config.model && { model: o.model ?? null }) });
      this.config.effort = o.effort;
      this.config.model = o.model;
    } else if (o.model !== this.config.model) {
      await this.q.setModel(o.model);
      this.config.model = o.model;
    }
    const want = mode(o.approval);
    if (want === this.mode) return;
    if (rank(want) > rank(this.mode)) {
      // Widening may be refused (bypassPermissions needs allowDangerouslySkipPermissions at start): the agent-side policy
      // still auto-allows. Unconfirmed counts as done, so a later narrowing is never skipped as a no-op.
      const r = await this.q.setPermissionMode(want).catch(() => null);
      if (r !== null) this.mode = r?.mode ?? want;
      return;
    }
    // Narrowing must be confirmed, else the harness may keep skipping approvals; SessionManager restarts it on this error.
    const r = await this.q.setPermissionMode(want);
    if (r?.mode !== want) throw new Error(`Claude did not switch to permission mode ${want} (now ${r?.mode ?? "unknown"})`);
    this.mode = want;
  }

  respondApproval(approvalId: string, decision: Decision, message?: string) {
    this.pending.get(approvalId)?.(decision, message);
  }

  async close() {
    if (!this.closed) {
      this.closed = true;
      this.input.end();
      this.q.close();
      this.abort.abort();
      this.events.end();
    }
    await this.group?.close();
  }
}
