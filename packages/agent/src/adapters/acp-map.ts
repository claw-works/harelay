import { replayPicture } from "../chat-pictures";
import type { ApprovalKind, HarnessEvent, ModelInfo } from "@harelay/protocol";
import { insideProject } from "../paths";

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
      if (u.content?.type === "image") return [{ k: "user_text", text: "", image: replayPicture(u.content.data) }];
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

/** ACP ToolKind -> approval kind; reads and edits count only when every location is inside cwd, fetch is "other". */
export function acpKind(kind: unknown, locations: unknown, cwd: string): ApprovalKind {
  if (kind === "execute") return "exec";
  const inside = () => insideProject(cwd, Array.isArray(locations) ? locations.map((l: Json) => l?.path) : []);
  if (kind === "read" || kind === "search") return inside() ? "read" : "other";
  if (kind === "edit" || kind === "delete" || kind === "move") return inside() ? "edit" : "other";
  return "other";
}

/**
 * How a session/new or session/load result says which models there are and how to pick one: the ACP
 * `configOptions` entry of category "model" (set with session/set_config_option), or the older `models`
 * block (session/set_model; what kiro-cli 3.10 sends).
 */
export type AcpModels = { list: ModelInfo[]; current?: string; set: (sessionId: string, value: string) => [string, object] };
export function acpModels(r: Json): AcpModels | undefined {
  const opt = Array.isArray(r?.configOptions) ? r.configOptions.find((o: Json) => o?.category === "model" && str(o.id)) : undefined;
  if (opt) {
    // options may be grouped: [{ group, name, options: [...] }]
    const flat = (Array.isArray(opt.options) ? opt.options : []).flatMap((o: Json) => (Array.isArray(o?.options) ? o.options : [o]));
    return {
      list: flat.filter((o: Json) => str(o?.value)).map((o: Json) => ({ id: o.value, name: str(o.name) ?? o.value })),
      current: str(opt.currentValue),
      set: (sessionId, value) => ["session/set_config_option", { sessionId, configId: opt.id, value }],
    };
  }
  const m = r?.models;
  if (!Array.isArray(m?.availableModels)) return undefined;
  return {
    list: m.availableModels.filter((o: Json) => str(o?.modelId)).map((o: Json) => ({ id: o.modelId, name: str(o.name) ?? o.modelId })),
    current: str(m.currentModelId),
    set: (sessionId, modelId) => ["session/set_model", { sessionId, modelId }],
  };
}
