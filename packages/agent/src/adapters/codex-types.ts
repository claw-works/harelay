// Hand-written subset of the Codex app-server v2 protocol (field names from `codex app-server generate-ts`).

export interface CodexModel {
  model: string; displayName?: string; hidden?: boolean; isDefault?: boolean;
  supportedReasoningEfforts?: { reasoningEffort: string }[];
  defaultReasoningEffort?: string;
}

export type UserInput = { type: "text"; text: string } | { type: "image"; url: string } | { type: string };

export type ThreadItem =
  | { type: "agentMessage"; id: string; text: string }
  | { type: "userMessage"; id: string; content: UserInput[] }
  | {
    type: "commandExecution"; id: string; command: string; cwd: string;
    status: "inProgress" | "completed" | "failed" | "declined"; aggregatedOutput: string | null; exitCode: number | null;
  }
  | { type: "fileChange"; id: string; changes: { path: string; kind: unknown; diff: string }[]; status: "inProgress" | "completed" | "failed" | "declined" }
  | { type: string; id: string; status?: string };

export interface Turn {
  id: string;
  status: "completed" | "interrupted" | "failed" | "inProgress";
  error: { message: string } | null;
  items: ThreadItem[];
}

export interface Thread {
  id: string;
  /** Unset on some list entries; then environments[0].cwd has it. */
  cwd?: string | null;
  environments?: { cwd: string }[];
  name: string | null;
  preview: string;
  /** Unix seconds. */
  createdAt: number;
  /** Unix seconds. */
  updatedAt: number;
  turns: Turn[];
}

export interface CommandExecutionRequestApprovalParams {
  threadId: string; turnId: string; itemId: string;
  approvalId?: string | null; command?: string | null; cwd?: string | null; reason?: string | null;
  kind?: "command" | "humanCommand" | "writeStdin";
  networkApprovalContext?: { host: string; protocol: string } | null;
}

export interface FileChangeRequestApprovalParams {
  threadId: string; turnId: string; itemId: string; reason?: string | null; grantRoot?: string | null;
}
