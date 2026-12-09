import type { Decision, HarnessEvent, SessionInfo } from "@harelay/protocol";

export interface HarnessAdapter {
  readonly name: string;
  available(): Promise<boolean>;
  listSessions(cwd?: string): Promise<SessionInfo[]>;
  start(opts: { cwd: string; resumeId?: string; instructions?: string }): Promise<HarnessSession>;
  /** Releases child processes; called by Agent.stop() after sessions are closed. */
  shutdown?(): Promise<void> | void;
}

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
  send(text: string): void;
  interrupt(): Promise<void>;
  respondApproval(approvalId: string, decision: Decision, message?: string): void;
  close(): Promise<void>;
  /** Ends when the session closes; throws if the harness process dies. */
  readonly events: AsyncIterable<HarnessEvent>;
}
