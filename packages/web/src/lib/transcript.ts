import type { Decision, FileRef, ImagePreview, SeqEvent } from "@harelay/protocol";
import { autoLabel, scopeLabel } from "./approval";

export type ApprovalStatus = "pending" | Decision | "expired";

export type Item =
  | { kind: "user"; key: string; text: string; files?: FileRef[]; images?: ImagePreview[] }
  | { kind: "assistant"; key: string; text: string }
  | { kind: "output"; key: string; file?: FileRef }
  | { kind: "tool"; key: string; callId: string; tool: string; input: unknown; result?: { ok: boolean; output: string }; stopped?: true }
  /** `scope`: names what "allow for this session" would cover; missing from older agents, which cannot do it. */
  | { kind: "approval"; key: string; approvalId: string; tool: string; input: unknown; reason?: string; scope?: string; status: ApprovalStatus }
  /** A request the agent allowed by itself (level or session allow-list), shown as one muted line. */
  | { kind: "auto"; key: string; text: string }
  | { kind: "notice"; key: string; tone: "info" | "error"; text: string };

type Assistant = Extract<Item, { kind: "assistant" }>;
type Tool = Extract<Item, { kind: "tool" }>;
type Approval = Extract<Item, { kind: "approval" }>;

function isPublishCall(call: Tool) {
  if (["publish_file", "mcp__harelay_automation__publish_file", "harelay_automation/publish_file"].includes(call.tool)) return true;
  // Codex exposes the server and tool inside its generic MCP item.
  const input = call.input as { server?: string; tool?: string } | null;
  return call.tool === "mcpToolCall" && input?.server === "harelay_automation" && input.tool === "publish_file";
}

function publishedFile(output: string, sid: string): FileRef | undefined {
  try {
    const file = JSON.parse(output);
    if (file?.kind === "output" && file.sid === sid && typeof file.id === "string" && /^[a-f0-9-]{36}$/.test(file.id)
      && typeof file.hash === "string" && /^[0-9a-f]{64}$/.test(file.hash)
      && typeof file.name === "string" && file.name.length > 0 && file.name.length <= 240
      && Number.isSafeInteger(file.size) && file.size >= 0) {
      return { id: file.id, name: file.name, hash: file.hash, size: file.size };
    }
  } catch { /* Some harnesses omit the file metadata from their tool result. */ }
}

export interface ToolGroup {
  kind: "tools";
  key: string;
  entries: Item[];
}

/** Keep the conversation in order and leave actionable approvals outside the disclosures. */
export function groupToolActivity(items: Item[], pendingIds: Set<string>): (Item | ToolGroup)[] {
  const rows: (Item | ToolGroup)[] = [];
  for (const item of items) {
    const activity = item.kind === "tool" || item.kind === "auto" ||
      (item.kind === "approval" && (item.status !== "pending" || !pendingIds.has(item.approvalId)));
    if (!activity) {
      rows.push(item);
      continue;
    }
    const previous = rows.at(-1);
    if (previous?.kind === "tools") previous.entries.push(item);
    else rows.push({ kind: "tools", key: `tools-${item.key}`, entries: [item] });
  }
  return rows;
}

/** Folds the raw event stream into display items. Pure; call it again whenever events change. */
export function buildTranscript(events: SeqEvent[], sid?: string): Item[] {
  const items: Item[] = [];
  const tools = new Map<string, Tool>();
  const approvals = new Map<string, Approval>();
  let streaming: Assistant | null = null; // assistant block being built from deltas
  const expirePending = () => {
    for (const a of approvals.values()) if (a.status === "pending") a.status = "expired";
    for (const t of tools.values()) if (!t.result) t.stopped = true; // the turn or session ended without a result
  };

  for (const { seq, ev } of events) {
    const key = String(seq);
    switch (ev.k) {
      case "user_text":
        streaming = null;
        items.push({ kind: "user", key, text: ev.text, ...(ev.files?.length && {files:ev.files}), images: ev.images ?? (ev.image ? [ev.image] : undefined) });
        break;
      case "text_delta":
        if (!streaming) {
          streaming = { kind: "assistant", key, text: "" };
          items.push(streaming);
        }
        streaming.text += ev.text;
        break;
      case "text":
        // a full block after streamed deltas replaces them; otherwise it is a new block
        if (streaming) streaming.text = ev.text;
        else items.push({ kind: "assistant", key, text: ev.text });
        streaming = null;
        break;
      case "tool_call": {
        streaming = null;
        const t: Tool = { kind: "tool", key, callId: ev.callId, tool: ev.tool, input: ev.input };
        tools.set(ev.callId, t);
        items.push(t);
        break;
      }
      case "tool_result": {
        const t = tools.get(ev.callId);
        const publish = t && isPublishCall(t);
        const wasPublished = publish && t.result?.ok;
        const result = { ok: ev.ok, output: ev.output };
        if (t) t.result = result;
        else items.push({ kind: "tool", key, callId: ev.callId, tool: "工具", input: undefined, result });
        // A history page can begin at the result, with its call on the preceding page.
        if (sid && ev.ok && !wasPublished && (publish || !t)) {
          const file = publishedFile(ev.output, sid);
          if (file || publish) items.push({ kind: "output", key: "output-" + key, file });
        }
        break;
      }
      case "approval_request": {
        streaming = null;
        const older = approvals.get(ev.approvalId);
        if (older?.status === "pending") older.status = "expired"; // a re-ask supersedes the old card
        const a: Approval = { kind: "approval", key, approvalId: ev.approvalId, tool: ev.tool, input: ev.input, reason: ev.reason, scope: scopeLabel(ev.tool, ev.kind, ev.key), status: "pending" };
        approvals.set(ev.approvalId, a);
        items.push(a);
        break;
      }
      case "approval_auto":
        streaming = null;
        items.push({ kind: "auto", key, text: `${autoLabel(ev.why)}· ${ev.tool} ${toolPreview(ev.input)}`.trim() });
        break;
      case "approval_resolved": {
        const a = approvals.get(ev.approvalId);
        if (a) a.status = ev.decision;
        break;
      }
      case "turn_end":
        streaming = null;
        expirePending();
        if (ev.status === "interrupted") items.push({ kind: "notice", key, tone: "info", text: "已中断" });
        else if (ev.status === "failed") items.push({ kind: "notice", key, tone: "error", text: `本轮失败：${ev.error ?? "未知错误"}` });
        break;
      case "session_state":
        if (ev.state === "dead") {
          streaming = null;
          expirePending();
          items.push({ kind: "notice", key, tone: "error", text: "会话已结束，可以续接" });
        }
        break;
      case "error":
        streaming = null;
        items.push({ kind: "notice", key, tone: "error", text: ev.message });
        break;
    }
  }
  return items;
}

/** The agent replaces oversized inputs with {truncated, preview}; the UI must say so before approval. */
export function isTruncatedInput(input: unknown): input is { truncated: true; preview: string } {
  return !!input && typeof input === "object" && (input as { truncated?: unknown }).truncated === true;
}

export function formatInput(input: unknown): string {
  if (input === undefined) return "";
  if (isTruncatedInput(input)) return `${input.preview}…`;
  try { return JSON.stringify(input, null, 2); } catch { return String(input); }
}

/** One-line summary of a tool input for the collapsed row. */
export function toolPreview(input: unknown): string {
  if (input === undefined || input === null) return "";
  if (isTruncatedInput(input)) return input.preview.slice(0, 80);
  if (typeof input === "object") {
    const o = input as Record<string, unknown>;
    for (const k of ["command", "description", "file_path", "path", "title"]) if (typeof o[k] === "string" && o[k]) return o[k] as string;
  }
  try { return (JSON.stringify(input) ?? "").slice(0, 80); } catch { return ""; }
}
