import type { HarnessEvent } from "@harelay/protocol";

type Json = any;

/** The value if it is a non-empty string; agent data is untrusted and events need real strings. */
export const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

function toolResult(u: Json): HarnessEvent[] {
  if (u.status !== "completed" && u.status !== "failed") return [];
  const texts = (Array.isArray(u.content) ? u.content : [])
    .filter((c: Json) => c?.type === "content" && c.content?.type === "text" && typeof c.content.text === "string")
    .map((c: Json) => c.content.text as string);
  const output = texts.length ? texts.join("\n") : u.rawOutput === undefined ? "" : JSON.stringify(u.rawOutput) ?? "";
  return [{ k: "tool_result", callId: String(u.toolCallId), ok: u.status === "completed", output }];
}

/** One ACP session/update payload → harness events. */
export function mapAcpUpdate(u: Json): HarnessEvent[] {
  switch (u?.sessionUpdate) {
    case "agent_message_chunk":
      return u.content?.type === "text" && typeof u.content.text === "string" ? [{ k: "text_delta", text: u.content.text }] : [];
    case "user_message_chunk": // only seen while session/load replays history
      return u.content?.type === "text" && typeof u.content.text === "string" ? [{ k: "user_text", text: u.content.text }] : [];
    case "tool_call": // a replayed tool_call may already carry its final status
      return [{ k: "tool_call", callId: String(u.toolCallId), tool: str(u.title) ?? str(u.kind) ?? "tool", input: u.rawInput ?? null }, ...toolResult(u)];
    case "tool_call_update":
      return toolResult(u);
    default:
      return [];
  }
}

export function stopReasonToTurnEnd(stopReason: string): HarnessEvent {
  if (stopReason === "end_turn" || stopReason === "max_tokens" || stopReason === "max_turn_requests") return { k: "turn_end", status: "completed" };
  if (stopReason === "cancelled") return { k: "turn_end", status: "interrupted" };
  return { k: "turn_end", status: "failed", error: String(stopReason) };
}
