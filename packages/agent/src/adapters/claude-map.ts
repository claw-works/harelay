import type { SDKMessage, SessionMessage } from "@anthropic-ai/claude-agent-sdk";
import type { ApprovalKind, HarnessEvent } from "@harelay/protocol";
import { editsInside } from "../paths";

// SDK payloads are untrusted at runtime, so blocks are read loosely and every string goes through String().
type Block = { type?: unknown; text?: unknown; id?: unknown; name?: unknown; input?: unknown; tool_use_id?: unknown; is_error?: unknown; content?: unknown };
type Loose = { type?: unknown; parent_tool_use_id?: unknown; subtype?: unknown; is_error?: unknown; result?: unknown; errors?: unknown; event?: any; message?: any };

const blocks = (message: unknown): Block[] => {
  const c = (message as { content?: unknown } | null)?.content;
  return Array.isArray(c) ? c.filter((b) => b && typeof b === "object") : [];
};

function outputText(c: unknown): string {
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.map((b) => (b?.type === "text" ? String(b.text) : `[${String(b?.type)}]`)).join("");
  return c == null ? "" : String(c);
}

const toolResult = (b: Block): HarnessEvent => ({ k: "tool_result", callId: String(b.tool_use_id), ok: !b.is_error, output: outputText(b.content) });

// Subagent (Task tool) text stays inside the subagent; its tool calls are still shown.
function assistant(message: unknown, subagent = false): HarnessEvent[] {
  const out: HarnessEvent[] = [];
  for (const b of blocks(message)) {
    if (b.type === "text" && b.text && !subagent) out.push({ k: "text", text: String(b.text) });
    else if (b.type === "tool_use") out.push({ k: "tool_call", callId: String(b.id), tool: String(b.name), input: b.input });
  }
  return out;
}

const toolResults = (message: unknown) => blocks(message).filter((b) => b.type === "tool_result").map(toolResult);

/** Live SDK message -> events. User-typed text is not mapped: SessionManager echoes it itself. */
export function mapSdkMessage(msg: SDKMessage, opts: { interrupted?: boolean } = {}): HarnessEvent[] {
  const m = msg as Loose;
  switch (m.type) {
    case "stream_event": {
      const e = m.event;
      return !m.parent_tool_use_id && e?.type === "content_block_delta" && e.delta?.type === "text_delta" ? [{ k: "text_delta", text: String(e.delta.text) }] : [];
    }
    case "assistant": return assistant(m.message, !!m.parent_tool_use_id);
    case "user": return toolResults(m.message);
    case "result": {
      if (opts.interrupted) return [{ k: "turn_end", status: "interrupted" }];
      if (m.subtype === "success" && !m.is_error) return [{ k: "turn_end", status: "completed" }];
      const errors = Array.isArray(m.errors) && m.errors.length ? m.errors.map(String).join("; ") : "";
      return [{ k: "turn_end", status: "failed", error: errors || (m.subtype === "success" ? (typeof m.result === "string" && m.result) || "Claude reported an error" : String(m.subtype)) }];
    }
    default: return [];
  }
}

/** Stored transcript message (getSessionMessages) -> events, including the user's own text. */
export function mapHistoryMessage(sm: SessionMessage): HarnessEvent[] {
  if (sm.type === "assistant") return assistant(sm.message);
  if (sm.type !== "user") return [];
  const content = (sm.message as { content?: unknown } | null)?.content;
  if (typeof content === "string") return [{ k: "user_text", text: content }];
  const text = blocks(sm.message).filter((b) => b.type === "text").map((b) => String(b.text)).join("\n");
  return [...(text ? [{ k: "user_text", text } as const] : []), ...toolResults(sm.message)];
}

const READ_TOOLS = new Set(["Read", "Glob", "Grep", "LS", "NotebookRead", "WebSearch", "WebFetch"]);
const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

/** Approval kind of a Claude tool call; an edit counts as "edit" only when its file is inside cwd. */
export function claudeKind(tool: string, input: unknown, cwd: string): ApprovalKind {
  if (READ_TOOLS.has(tool)) return "read";
  if (tool === "Bash") return "exec";
  if (!EDIT_TOOLS.has(tool)) return "other";
  const i = (input ?? {}) as { file_path?: unknown; notebook_path?: unknown };
  return editsInside(cwd, [i.file_path ?? i.notebook_path]) ? "edit" : "other";
}
