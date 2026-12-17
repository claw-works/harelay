import type { ApprovalLevel, ChatImage, ControlOwner, TerminalTarget, Decision, HarnessEvent, ModelInfo, SessionInfo } from "@harelay/protocol";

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
  /**
   * The harness was updated after its shared process started, so that process may be broken (an updater can delete
   * the files it still loads). SessionManager then closes the idle sessions so the adapter can replace the process.
   */
  outdated?(): Promise<boolean>;
  /** Releases child processes; called by Agent.stop() after sessions are closed. */
  shutdown?(): Promise<void> | void;
  /** A foreign writer, with a pinned peer address when browser input is supported. */
  controlOwner?(resumeId: string): Promise<ControlOwner | undefined>;
  sendTerminal?(resumeId: string, target: TerminalTarget, text: string, messageId: string, signal?: AbortSignal): Promise<void>;
  /**
   * Follows the native transcript: history (when asked) is what it holds now; afterwards onEvents gets each new
   * message's events and onHuman fires for each line a human typed into another process.
   */
  followTranscript?(cwd: string, resumeId: string, o: { history: boolean; onEvents: (evs: HarnessEvent[]) => void; onHuman: () => void; pendingReceipts?: string[]; onReceipt?: (id: string) => void; onError?: (e: unknown) => void }): Promise<TranscriptFollow>;
}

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
