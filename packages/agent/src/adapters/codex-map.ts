import { replayPicture } from "../chat-pictures";
import { imagePreviews } from "@harelay/protocol";
import type { HarnessEvent } from "@harelay/protocol";
import type { Thread, ThreadItem } from "./codex-types";

type Cmd = Extract<ThreadItem, { type: "commandExecution" }>;
type File = Extract<ThreadItem, { type: "fileChange" }>;

const IGNORED = new Set(["agentMessage", "reasoning", "plan", "userMessage", "contextCompaction", "hookPrompt", "sleep", "subAgentActivity"]);

function toolCall(item: ThreadItem): HarnessEvent[] {
  if (item.type === "commandExecution") { const c = item as Cmd; return [{ k: "tool_call", callId: c.id, tool: "Bash", input: { command: c.command, cwd: c.cwd } }]; }
  if (item.type === "fileChange") return [{ k: "tool_call", callId: item.id, tool: "Edit", input: (item as File).changes }];
  return IGNORED.has(item.type) ? [] : [{ k: "tool_call", callId: item.id, tool: item.type, input: item }];
}

function toolResult(item: ThreadItem): HarnessEvent[] {
  if (item.type === "commandExecution") {
    const c = item as Cmd;
    const output = c.aggregatedOutput ?? (c.exitCode != null ? `exit code ${c.exitCode}` : c.status);
    return [{ k: "tool_result", callId: c.id, ok: c.status === "completed" && (c.exitCode ?? 0) === 0, output }];
  }
  if (item.type === "fileChange") { const f = item as File; return [{ k: "tool_result", callId: f.id, ok: f.status === "completed", output: f.status === "completed" ? "" : f.status }]; }
  return IGNORED.has(item.type) ? [] : [{ k: "tool_result", callId: item.id, ok: (item as { status?: string }).status !== "failed", output: "" }];
}

/** One app-server notification → content events, plus the thread it belongs to and (on turn/started and turn/completed) the turn id. */
export function mapCodexNotification(method: string, params: any): { threadId?: string; turnId?: string; events: HarnessEvent[] } {
  const threadId: string | undefined = params?.threadId;
  const out = (events: HarnessEvent[], turnId?: string) => ({ threadId, turnId, events });
  switch (method) {
    case "turn/started": return out([], params.turn?.id);
    case "item/agentMessage/delta": return out([{ k: "text_delta", text: params.delta }]);
    case "item/started": return out(toolCall(params.item));
    case "item/completed":
      return out(params.item.type === "agentMessage" ? [{ k: "text", text: params.item.text }] : toolResult(params.item));
    case "turn/completed": {
      const t = params.turn;
      const status = t.status === "completed" || t.status === "interrupted" ? t.status : "failed";
      return out([t.error?.message ? { k: "turn_end", status, error: t.error.message } : { k: "turn_end", status }], t.id);
    }
    case "error": return out(params.willRetry ? [] : [{ k: "error", message: params.error?.message ?? "codex error" }]);
    default: return out([]);
  }
}

/** Thread turns (thread/turns/list pages or thread/read) → replayable history. */
export function mapCodexHistory(thread: Pick<Thread, "turns">): HarnessEvent[] {
  const evs: HarnessEvent[] = [];
  for (const turn of thread.turns ?? []) {
    for (const item of turn.items) {
      if (item.type === "userMessage") {
        const { content } = item as Extract<ThreadItem, { type: "userMessage" }>;
        const text = content.map((c) => ("text" in c ? c.text : "")).filter(Boolean).join("\n");
        const images = content.filter((c) => c.type === "image" || c.type === "localImage").map(c => {
          const url = "url" in c && typeof c.url === "string" ? c.url : "";
          const prefix = /^data:image\/(?:png|jpeg|webp);base64,/.exec(url);
          return prefix ? replayPicture(url.slice(prefix[0].length)) : {};
        });
        evs.push({ k: "user_text", text, ...imagePreviews(images) });
      } else if (item.type === "agentMessage") evs.push({ k: "text", text: (item as Extract<ThreadItem, { type: "agentMessage" }>).text });
      else if (item.type === "commandExecution" || item.type === "fileChange") evs.push(...toolCall(item), ...toolResult(item));
    }
  }
  return evs;
}
