import type { ApprovalLevel, ChatImage, ControlOwner, Decision, HarnessEvent, ModelInfo, SessionInfo } from "@harelay/protocol";

/** Model and approval level of a session; model undefined = the harness's own default. */
export interface SessionConfig { model?: string; effort?: string; approval?: ApprovalLevel }

export interface AutomationServer { command: string; args: string[] }
export type ModelContext = { cwd: string; resumeId?: string; nativeDefaultModel?: string };
export type HarnessStart = ModelContext & { instructions?: string; automation?: AutomationServer } & SessionConfig;

export interface HarnessAdapter {
  readonly name: string;
  available(): Promise<boolean>;
  listSessions(cwd?: string): Promise<SessionInfo[]>;
  readHistory?(cwd: string, resumeId: string): Promise<HarnessEvent[]>;
  start(opts: HarnessStart, startSignal?: AbortSignal): Promise<HarnessSession>;
  /** Models the user can pick; [] when unknown. */
  models?(context?: ModelContext): Promise<ModelInfo[]>;
  /** Releases child processes; called by Agent.stop() after sessions are closed. */
  shutdown?(): Promise<void> | void;
  /**
   * Another live process (not one this agent spawned) drives this native session and this agent does not hold its
   * control lease: harelay must not start or send, only read. undefined = harelay may drive it.
   */
  controlOwner?(resumeId: string): Promise<ControlOwner | undefined>;
  /** This agent holds the session's control lease. */
  holdsControl?(resumeId: string): Promise<boolean>;
  /**
   * Leases the session to this agent and sends `notice` to the other live process, which keeps running read-only.
   * Throws (and keeps the old lease) when the notice can't be delivered. false = already held, nothing sent.
   */
  takeControl?(resumeId: string, notice?: string): Promise<boolean>;
  /** Tells the other live process something without changing the lease (a queued web message). Throws when undelivered. */
  notifyControl?(resumeId: string, notice: string): Promise<void>;
  /**
   * What the other live process is doing: "turn" = its main turn runs; "subagent" = the main turn is idle but
   * subagents (Agent / Task) are still at work, or that can't be ruled out; false = quiet. Background tasks (background
   * Bash, Monitor, wakeups) never count.
   */
  controlBusy?(resumeId: string): Promise<TerminalActivity>;
  /** A human typed into the other process while this agent held the lease: hand it the lease, no notice. */
  yieldControl?(resumeId: string): Promise<boolean>;
  /**
   * Follows the native transcript: history (when asked) is what it holds now; afterwards onEvents gets each new
   * message's events and onHuman fires for each line a human typed into another process.
   */
  followTranscript?(cwd: string, resumeId: string, o: { history: boolean; onEvents: (evs: HarnessEvent[]) => void; onHuman: () => void; onError?: (e: unknown) => void }): Promise<TranscriptFollow>;
  /** Gives the lease back to the other live process and sends it `notice`. false = this agent did not hold it. */
  releaseControl?(resumeId: string, notice: string): Promise<boolean>;
}

/** See HarnessAdapter.controlBusy. */
export type TerminalActivity = "turn" | "subagent" | false;

export interface TranscriptFollow { history: HarnessEvent[]; close(): void }

/**
 * Adapters emit content events only (text, tools, approvals, turn_end, error).
 * SessionManager owns user_text echo, approval_resolved and session_state.
 */
export interface HarnessSession {
  /*
   * Contract:
   * - send() must not throw; failures should surface as turn_end{status:"failed"}.
   * - interrupt() must settle any outstanding harness-side approvals and be followed by a turn_end.
   * - close() must end `events`.
   * - SessionManager clears pending approvals on turn_end/dead without emitting approval_resolved;
   *   phones must treat turn_end/dead as "clear approval cards".
   */
  /** The harness's own session id; may resolve only after the first turn starts. */
  readonly resumeId: Promise<string>;
  readonly nativeDefaultModel?: string;
  readonly supportsImages?: boolean;
  /** The harness still has native work to run without another browser prompt. */
  readonly keepAliveWhileIdle?: boolean;
  send(text: string, images?: ChatImage[]): void;
  interrupt(): Promise<void>;
  respondApproval(approvalId: string, decision: Decision, message?: string): void;
  close(): Promise<void>;
  /** The session's whole new config (not a patch); applies from the next turn. */
  configure?(o: SessionConfig): Promise<void>;
  /** Ends when the session closes; throws if the harness process dies. */
  readonly events: AsyncIterable<HarnessEvent>;
}
