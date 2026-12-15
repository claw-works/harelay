import { replayPicture } from "../chat-pictures";
import { imagePreviews } from "@harelay/protocol";
import type { SDKMessage, SessionMessage } from "@anthropic-ai/claude-agent-sdk";
import type { ApprovalKind, HarnessEvent } from "@harelay/protocol";
import { webMessageText } from "./claude-transcript";
import { insideProject } from "../paths";

// SDK payloads are untrusted at runtime, so blocks are read loosely and every string goes through String().
type Block = { source?: { data?: unknown }; type?: unknown; text?: unknown; id?: unknown; name?: unknown; input?: unknown; tool_use_id?: unknown; is_error?: unknown; content?: unknown };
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
  const web = webMessageText(content);
  if (web !== undefined) return [{ k: "user_text", text: web }];
  if (typeof content === "string") return [{ k: "user_text", text: content }];
  const text = blocks(sm.message).filter((b) => b.type === "text").map((b) => String(b.text)).join("\n");
  const images = blocks(sm.message).filter((b) => b.type === "image").map(b => replayPicture(b.source?.data));
  return [...(text || images.length ? [{ k: "user_text", text, ...imagePreviews(images) } as const] : []), ...toolResults(sm.message)];
}

/** Where each file tool reads or writes; Grep/Glob default to cwd. */
const READS: Record<string, (i: Record<string, unknown>, cwd: string) => unknown> = {
  Read: (i) => i.file_path, NotebookRead: (i) => i.notebook_path, LS: (i) => i.path, Grep: (i, cwd) => i.path ?? cwd,
  // A Glob pattern is a path too: absolute, ~, .. or {a,b} (a brace can hide either) may search outside.
  Glob: (i, cwd) => (typeof i.pattern === "string" && /^[/~]|\.\.|\{/.test(i.pattern) ? undefined : i.path ?? cwd),
};
const EDITS: Record<string, (i: Record<string, unknown>) => unknown> = {
  Edit: (i) => i.file_path, Write: (i) => i.file_path, MultiEdit: (i) => i.file_path, NotebookEdit: (i) => i.notebook_path,
};

/**
 * Approval kind of a Claude tool call. Reads and edits count only inside cwd (insideProject), else "other";
 * so do network fetches (WebFetch/WebSearch): the read level is for the project, not the internet.
 */
export function claudeKind(tool: string, input: unknown, cwd: string): ApprovalKind {
  const i = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  if (tool === "Bash") return "exec";
  // hasOwn: a tool named "toString" must not find Object.prototype's
  if (Object.hasOwn(READS, tool)) return insideProject(cwd, [READS[tool](i, cwd)]) ? "read" : "other";
  if (Object.hasOwn(EDITS, tool)) return insideProject(cwd, [EDITS[tool](i)]) ? "edit" : "other";
  return "other";
}
