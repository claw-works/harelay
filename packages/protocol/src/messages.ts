import type { ChatImage, ImagePreview, InboxImage } from "./image";
import type { DeviceId } from "./identity";

// ---- relay framing (visible to relay) ----
export interface RelayAdmission {
  code?: string;
  workerName?: string;
  peers?: DeviceId[];
  groupPeers?: DeviceId[];
  pairWindow?: { route: string; exp: number };
  pairWith?: { worker: DeviceId; route: string };
}

export type ClientToRelay =
  | { t: "auth"; deviceId: DeviceId; sig: string; admission?: RelayAdmission }
  | { t: "env" | "group_env"; to: DeviceId; box: string }
  | { t: "ping" };

export type RelayToClient =
  | { t: "challenge"; nonce: string; private?: true }
  | { t: "auth_ok"; private?: true; groupRouting?: true }
  | { t: "auth_denied" }
  | { t: "env" | "group_env"; from: DeviceId; box: string }
  | { t: "peer_offline"; to: DeviceId }
  | { t: "pong" }
  | { t: "error"; message: string };

// ---- end-to-end application messages (inside box) ----
export type Decision = "allow" | "deny";
/** How much a session auto-approves, strictest first. Missing means "normal". */
export type ApprovalLevel = "normal" | "read" | "trust" | "yolo";
export const APPROVAL_LEVELS: readonly ApprovalLevel[] = ["normal", "read", "trust", "yolo"];
/** What an approval request would do; "edit" is only used for files inside the session's directory. */
export type ApprovalKind = "read" | "edit" | "exec" | "other";
export interface HarnessStartResult { at: number; result: "started" | "unavailable" | "timeout" | "failed"; code?: ErrorCode }
export interface WorkerDiagnostics {
  version: string;
  connectedAt: number;
  harnesses: { name: string; available: boolean; lastStart?: HarnessStartResult }[];
}
export interface ModelInfo {
  id: string; name: string;
  efforts?: string[];
  isDefault?: boolean;
}
export function selectedModel(models: ModelInfo[], id?: string) {
  return id ? models.find((m) => m.id === id) : models.find((m) => m.isDefault);
}
export type SessionState = "idle" | "running" | "waiting_approval" | "dead" | "dormant";

export type HarnessEvent =
  | { k: "user_text"; text: string; files?: import("./library").FileRef[]; image?: ImagePreview; images?: ImagePreview[] }
  | { k: "text_delta"; text: string }
  | { k: "text"; text: string }
  | { k: "tool_call"; callId: string; tool: string; input: unknown }
  | { k: "tool_result"; callId: string; ok: boolean; output: string }
  | { k: "approval_request"; approvalId: string; tool: string; input: unknown; reason?: string; kind: ApprovalKind; key: string } // key: what "allow for this session" remembers
  | { k: "approval_auto"; approvalId: string; tool: string; input: unknown; why: "read" | "trust" | "session" | "yolo" } // allowed by the agent, never shown as a card
  | { k: "approval_resolved"; approvalId: string; decision: Decision }
  | { k: "turn_end"; status: "completed" | "interrupted" | "failed"; error?: string }
  | { k: "session_state"; state: SessionState }
  | { k: "error"; message: string };

export interface Project { id: string; name: string; path: string; color: string; createdAt: number }
export interface Bot { id: string; name: string; avatar: string; color: string; harness: string; instructions: string; mainSessionId?: string; createdAt: number; model?: string; effort?: string; approval?: ApprovalLevel }
export interface SessionRecord { nativeDefaultModel?: string; groupMember?: string; automation?: true; id: string; harness: string; cwd: string; projectId?: string; botId?: string; title: string; titleLocked?: boolean; lastFailure?: string; handoffId?: string; resumeId?: string; createdAt: number; updatedAt: number; archived?: boolean; model?: string; effort?: string; approval?: ApprovalLevel }
/** On the wire a session is always identified by `sid`. */
/** `epoch` names the agent's event ring for the session: fixed for the agent process, new after an agent restart (seqs restart too). */
export interface HistoryHit { sid: string; id: number; title: string; role: "user" | "assistant"; snippet: string }
export interface QueueEntry { terminal?: boolean; id: string; text: string; imageCount: number; state: "waiting" | "sending" | "failed"; error: string }
export type IndexSession = Omit<SessionRecord, "id"> & { sid: string; queue?: QueueEntry[]; approvals?: { id: string; tool: string; summary: string }[]; state: SessionState; lastSeq: number; epoch: string };
export interface Index { groups?: {id:string;name:string;pending:number;revision:number}[]; tasks?: TaskSummary[]; results?: TaskReceipt[]; projects: (Project & { branch?: string })[]; bots: Bot[]; sessions: IndexSession[] }

export interface BrowserPushSubscription { endpoint: string; keys: { p256dh: string; auth: string } }
export interface PushSettings { publicKey: string; enabled: boolean; binding?: string }
export type AttentionNotice = { kind: "approval"; sid: string; approvalId: string } | { kind: "failure"; sid: string } | { kind: "automation" | "images"; sid: string };

export interface SessionInfo { id: string; title: string; cwd: string; updatedAt: number }
export type LiveSession = IndexSession;
export interface PendingApproval { approvalId: string; tool: string; input: unknown; reason?: string; kind?: ApprovalKind; key?: string }
export interface SeqEvent { seq: number; ev: HarnessEvent }
/** Identity of a particular terminal incarnation (also works on macOS without /proc). */
export interface TerminalTarget { pid: number; startedAt: number }
export interface ControlOwner { terminal?: TerminalTarget; reason?: string; pid: number; by: string; since?: number; entrypoint?: string }
/** A web message waits for the terminal's running turn to end before harelay takes over; stillBusy: past the cap. */
export interface TerminalWait { since: number; stillBusy?: boolean }

export type WsRoot = { project: string } | { bot: string };
export const MAX_FILE_PREVIEW_BYTES = 2 * 1024 * 1024;
export const MAX_FILE_EDIT_BYTES = 512 * 1024;
// Whole base64 triplets, with room for encryption and the relay envelope.
export const FILE_PREVIEW_CHUNK_BYTES = 384 * 1024;
export interface PreviewRange { offset: number; version?: string }
export interface FsEntry { name: string; kind: "file" | "dir" | "link"; size?: number }
export interface GitEntry { path: string; status: string } // "M" "A" "D" "R" "??" etc., path relative to root

export interface AutomationTask {
  name: string;
  prompt: string;
  startAt: number | null;
  everyMinutes: number | null;
  nextAt: number | null;
  queued: number;
  /** Absent on workers predating pause/resume. */
  paused?: number;
  status: "ready" | "running" | "completed" | "interrupted" | "failed";
  lastAt: number | null;
  detail: string;
}

export type TaskSummary = Pick<AutomationTask, "name" | "status" | "nextAt" | "queued" | "paused"> & { id: string };
export type TaskAction = "run" | "delete" | "pause" | "resume";
export type TaskReceipt = { id: number; taskId: string; name: string; at: number; status: "completed" | "interrupted" | "failed"; preview: string; imageCount?: number; kind?: "task" | "images" };

export interface TransferDraft {
  id: string; target: string; project: string; title: string; text: string; commit?: string;
}
export interface Transfer {
  id: string; sourceAgent: DeviceId; sourceSid: string;
  targetAgent: DeviceId; project: string; harness: string; existingSid?: string;
  title: string; text: string; commit?: string;
}
export interface TransferReceipt {
  state: "pending" | "queued" | "running" | "completed" | "failed" | "interrupted";
  sid?: string; result?: string;
}
export type TransferCard = Omit<Transfer, "text"> & TransferReceipt;

export type PhoneToAgent = import("./library").LibraryRequest | import("./groups").GroupRequest
  | { t: "transfer_template"; reqId: string; sid: string; id: string }
  | { t: "transfer_save" | "transfer_receive"; reqId: string; transfer: Transfer }
  | { t: "transfer_status" | "transfer_draft" | "transfer_new_session"; reqId: string; id: string }
  | { t: "transfer_note"; reqId: string; id: string; receipt: TransferReceipt }
  | { t: "transfer_list"; reqId: string; sid: string; offset?: number }
  | { t: "task_create"; reqId: string; creationId: string; projectId: string; harness: string; name: string; prompt: string; at?: string; everyMinutes?: number }
  | { t: "task_get"; reqId: string; id: string }
  | { t: "task_open"; reqId: string; id: string }
  | { t: "task_rename"; reqId: string; id: string; name: string }
  | { t: "task_action"; reqId: string; id: string; action: TaskAction }
  | { t: "task_result"; reqId: string; id: number }
  | { t: "chat_image"; reqId: string; sid: string; imageId: string }
  | { t: "inbox_image"; reqId: string; resultId: number; imageId: number; offset: number }
  | { t: "task_results"; reqId: string; before: number }
  | { t: "automation_list"; reqId: string; sid: string }
  | { t: "automation_action"; reqId: string; sid: string; name: string; action: "run" | "delete" }
  | { t: "pair_request"; token: string; name: string }
  | { t: "hello"; reqId: string; includeIndex?: boolean; knownIndex?: string }
  | { t: "set_push"; reqId: string; subscription: BrowserPushSubscription | null; renewIf?: string }
  | { t: "test_push"; reqId: string }
  | { t: "list_projects"; reqId: string }
  | { t: "list_sessions"; reqId: string; harness: string; cwd?: string }
  | { t: "start_session"; reqId: string; harness: string; cwd?: string; resumeId?: string; projectId?: string; botId?: string; model?: string; effort?: string; approval?: ApprovalLevel }
  | { t: "list_index"; reqId: string }
  | { t: "project_add"; reqId: string; path: string; name?: string; color?: string; create?: boolean } // create: make the dir if missing
  | { t: "project_update"; reqId: string; id: string; name?: string; color?: string }
  | { t: "project_remove"; reqId: string; id: string }
  | { t: "bot_add"; reqId: string; name: string; avatar: string; color: string; harness: string; instructions: string; model?: string; effort?: string; approval?: ApprovalLevel }
  | { t: "bot_update"; reqId: string; id: string; name?: string; avatar?: string; color?: string; harness?: string; instructions?: string; model?: string; effort?: string; approval?: ApprovalLevel } // model "" clears
  | { t: "bot_remove"; reqId: string; id: string }
  | { t: "bot_open"; reqId: string; id: string }
  | { t: "session_update"; reqId: string; sid: string; title?: string; archived?: boolean; model?: string; effort?: string; approval?: ApprovalLevel } // model "" = harness default
  | { t: "list_models"; reqId: string; harness: string; sid?: string }
  | { t: "search_history"; reqId: string; query: string; offset: number; before?: number }
  | { t: "history_open"; reqId: string; sid: string }
  | { t: "history_message"; reqId: string; sid: string; id: number; query: string }
  | { t: "handoff_preview"; reqId: string; sid: string }
  | { t: "handoff_start"; reqId: string; sid: string; id: string; harness: string; text: string }
  | { t: "enqueue"; terminal?: TerminalTarget; reqId: string; sid: string; id: string; text: string; files?: string[]; images?: ChatImage[] }
  | { t: "queue_edit"; terminal?: TerminalTarget; reqId: string; sid: string; id: string; retry: boolean }
  // force: take control from a busy terminal at once instead of waiting for its turn (it is not interrupted)
  | { t: "send"; reqId: string; sid: string; text: string; force?: boolean }
  | { t: "send_images"; reqId: string; sid: string; text: string; images: ChatImage[]; force?: boolean }
  | { t: "send_image"; reqId: string; sid: string; text: string; image: ChatImage; force?: boolean }
  | { t: "interrupt"; reqId: string; sid: string }
  | { t: "approval_response"; reqId: string; sid: string; approvalId: string; decision: Decision; message?: string; scope?: "session" } // scope: allow this request's key for the rest of the session
  | { t: "sync"; reqId: string; sid: string; lastSeq: number; limit?: number; before?: number }
  | { t: "close_session"; reqId: string; sid: string }
  | { t: "takeover"; reqId: string; sid: string }
  | { t: "handback"; reqId: string; sid: string }
  | { t: "fs_list"; reqId: string; root: WsRoot; path: string }
  | { t: "fs_read"; reqId: string; root: WsRoot; path: string; preview?: PreviewRange }
  | { t: "fs_write"; reqId: string; root: WsRoot; path: string; content: string; baseHash?: string }
  | { t: "git_status"; reqId: string; root: WsRoot }
  | { t: "git_diff"; reqId: string; root: WsRoot; path?: string };

export type ErrorCode =
  | "bad_request" | "bad_cwd" | "busy" | "harness_unavailable" | "no_session"
  | "session_dead" | "no_approval" | "resume_unsupported" | "resume_failed" | "not_found" | "pair_rejected" | "internal"
  | "forbidden" | "conflict" | "too_large" | "not_git" | "read_only";

export type AgentToPhone = import("./library").LibraryResponse | import("./groups").GroupResponse
  | { t: "transfer_template_details"; reqId: string; draft: TransferDraft }
  | { t: "transfer_cards"; reqId: string; cards: TransferCard[]; more: boolean }
  | { t: "transfer_details"; reqId: string; transfer: Transfer; receipt?: TransferReceipt }
  | { t: "transfer_receipt"; reqId: string; receipt: TransferReceipt }
  | { t: "task_detail"; reqId: string; task: AutomationTask; canRename?: boolean }
  | { t: "task_output"; reqId: string; body: string; images?: InboxImage[] }
  | { t: "chat_image_data"; reqId: string; mimeType: ChatImage["mimeType"]; data: string }
  | { t: "inbox_image_chunk"; reqId: string; data: string }
  | { t: "task_receipts"; reqId: string; results: TaskReceipt[] }
  | { t: "automations"; reqId: string; tasks: AutomationTask[] }
  | { t: "pair_ok"; agentName: string }
  | { t: "search_hits"; reqId: string; hits: HistoryHit[]; unavailable: number; next?: number; before?: number }
  | { t: "history_opened"; reqId: string; session: IndexSession }
  | { t: "message_text"; reqId: string; text: string; truncated: boolean }
  | { t: "handoff_text"; reqId: string; text: string; commit?: string; dirty?: boolean }
  | { t: "agent_info"; reqId: string; diagnostics?: WorkerDiagnostics; agentName: string; push?: PushSettings; automations?: boolean; workerQueue?: boolean; libraryLimit?: number; libraryFolders?: boolean; historySearch?: boolean; handoff?: boolean; groups?: boolean; transfers?: boolean; transferNewSession?: boolean; harnesses: string[]; liveSessions: LiveSession[]; indexTag?: string; index?: Index }
  | { t: "projects"; reqId: string; items: { path: string; lastUsed?: number }[] }
  | { t: "sessions"; reqId: string; harness: string; items: SessionInfo[] }
  | { t: "session_started"; reqId: string; sid: string; harness: string; cwd: string; resumeId?: string }
  | { t: "ok"; reqId: string }
  | { t: "models"; reqId: string; harness: string; items: ModelInfo[] }
  | { t: "index"; reqId: string; index: Index }
  | { t: "index_changed" }
  | { t: "event"; sid: string; seq: number; ev: HarnessEvent; epoch?: string }
  | { t: "sync_reply"; reqId: string; sid: string; events: SeqEvent[]; pendingApprovals: PendingApproval[]; truncated: boolean; epoch?: string; hasEarlier?: boolean; readOnly?: ControlOwner; leased?: boolean; interjecting?: boolean; waitingForTerminal?: TerminalWait }
  /**
   * Sent to every client when who drives a session changes: readOnly = another process does; leased = harelay holds the
   * lease; interjecting = only for web turns run while the terminal's subagents work (it goes back to the terminal after).
   */
  | { t: "control"; sid: string; readOnly?: ControlOwner; leased?: boolean; interjecting?: boolean; waitingForTerminal?: TerminalWait }
  | { t: "fs_entries"; reqId: string; entries: FsEntry[]; truncated: boolean }
  | { t: "fs_file"; reqId: string; content?: string; hash: string; size: number; binary: boolean }
  | { t: "fs_preview_chunk"; reqId: string; version: string; offset: number; size: number; data: string }
  | { t: "fs_written"; reqId: string; hash: string }
  | { t: "git_status"; reqId: string; branch?: string; entries: GitEntry[]; truncated: boolean }
  | { t: "git_diff"; reqId: string; diff: string; truncated: boolean }
  | { t: "error"; reqId?: string; code: ErrorCode; message: string };
