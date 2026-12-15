import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { StringDecoder } from "node:string_decoder";
import { open, readdir, stat } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Claude Code's transcript of one conversation: <config>/projects/<encoded cwd>/<sessionId>.jsonl, one JSON entry per
 * line, appended by every process that runs the conversation (a terminal CLI and harelay's SDK child alike).
 */
export const claudeProjectsDir = (env: Record<string, string | undefined> = process.env) =>
  join(env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "projects");

/** The SDK's project directory name: every non-alphanumeric char becomes "-"; past 200 chars, cut and suffixed with a hash. */
export function encodeProjectDir(path: string): string {
  const s = path.replace(/[^a-zA-Z0-9]/g, "-");
  if (s.length <= 200) return s;
  let h = 0;
  for (let i = 0; i < path.length; i++) h = (h << 5) - h + path.charCodeAt(i) | 0;
  return `${s.slice(0, 200)}-${Math.abs(h).toString(36)}`;
}

const isFile = async (p: string) => stat(p).then((s) => s.isFile(), () => false);

/** The transcript file of sessionId: under the encoded cwd (or its realpath) first, else any project directory. */
export async function findTranscript(sessionId: string, cwd: string | undefined, projectsDir = claudeProjectsDir()): Promise<string | undefined> {
  const name = `${sessionId}.jsonl`, dirs = new Set<string>();
  if (cwd) {
    dirs.add(encodeProjectDir(cwd));
    try { dirs.add(encodeProjectDir(realpathSync(cwd))); } catch { /* gone */ }
  }
  for (const d of dirs) if (await isFile(join(projectsDir, d, name))) return join(projectsDir, d, name);
  let all: string[] = [];
  try { all = await readdir(projectsDir); } catch { return undefined; }
  for (const d of all) if (!dirs.has(d) && await isFile(join(projectsDir, d, name))) return join(projectsDir, d, name);
  return undefined;
}

/** Wrappers Claude Code puts around turns nobody typed: peer messages, background task results, reminders. */
const INJECTED = /^\s*<(cross-session-message|task-notification|system-reminder|local-command-stdout|local-command-caveat)\b/;

function text(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((b) => (b && typeof b === "object" && (b as { type?: unknown }).type === "text" ? String((b as { text?: unknown }).text ?? "") : "")).join("");
}

/**
 * A line a human typed into a terminal Claude, as opposed to everything else a user-role entry can be. Derived from
 * Claude Code 2.1.329-2.1.346 transcripts: typed (and queued-while-busy) prompts carry origin {kind:"human"} with
 * promptSource "typed" / "queued". Everything else is excluded:
 * - peer messages (takeover / handback notices): origin.kind "peer", isMeta;
 * - background task results: origin.kind "task-notification", promptSource "system";
 * - /loop and ScheduleWakeup re-fires: no origin, wakeupSource "loop_wakeup" / "schedule_wakeup", or isMeta;
 * - skill bodies, reminders and other harness rows: isMeta, no origin;
 * - tool results: toolUseResult / tool_result blocks, no origin;
 * - compaction summaries: isCompactSummary / isVisibleInTranscriptOnly;
 * - prompts harelay's own SDK child sends: entrypoint "sdk-ts", promptSource "sdk", no origin.
 */
export function isHumanTurn(e: unknown, sessionId: string): boolean {
  if (!e || typeof e !== "object") return false;
  const r = e as Record<string, unknown>;
  if (r.type !== "user" || r.sessionId !== sessionId) return false;
  if (r.isMeta || r.isCompactSummary || r.isVisibleInTranscriptOnly || r.isSidechain || r.toolUseResult !== undefined) return false;
  if ((r.origin as { kind?: unknown } | undefined)?.kind !== "human") return false;
  if (typeof r.entrypoint === "string" && /^sdk-(ts|py)$/.test(r.entrypoint)) return false;
  const content = (r.message as { content?: unknown } | undefined)?.content;
  if (Array.isArray(content) && content.some((b) => b && typeof b === "object" && (b as { type?: unknown }).type === "tool_result")) return false;
  return !INJECTED.test(text(content));
}

export interface TranscriptWatch { close(): void }

/**
 * Calls onEntry with each JSON entry appended to the transcript after `from` (a byte offset; default: its size when
 * first found). Polls the file size: Claude only appends; a shrunk file is followed from its new end. A file that only
 * appears after the watch started is read from its start.
 */
export function watchTranscript(o: { locate: () => Promise<string | undefined>; from?: number; onEntry: (entry: Record<string, unknown>) => void; pollMs?: number; onError?: (e: unknown) => void }): TranscriptWatch {
  let path: string | undefined, offset = o.from ?? -1, partial = "", closed = false, busy = false;
  let decoder = new StringDecoder("utf8");
  const tick = async () => {
    if (busy || closed) return;
    busy = true;
    try {
      if (!path) {
        path = await o.locate();
        if (!path) { if (offset < 0) offset = 0; return; }
        if (offset < 0) offset = (await stat(path)).size;
      }
      const size = await stat(path).then((s) => s.size, () => -1);
      if (size < 0) { path = undefined; return; }
      if (size < offset) { offset = size; partial = ""; decoder = new StringDecoder("utf8"); return; }
      if (size === offset) return;
      const fh = await open(path, "r");
      let chunk: string;
      try {
        const buf = Buffer.alloc(Math.min(size - offset, 512 * 1024));
        const { bytesRead } = await fh.read(buf, 0, buf.length, offset);
        offset += bytesRead;
        chunk = decoder.write(buf.subarray(0, bytesRead));
      } finally { await fh.close(); }
      const lines = (partial + chunk).split("\n");
      partial = lines.pop() ?? "";
      for (const line of lines) {
        if (closed) return;
        let e: unknown;
        try { e = JSON.parse(line); } catch { continue; }
        if (e && typeof e === "object") o.onEntry(e as Record<string, unknown>);
      }
    } catch (e) { o.onError?.(e); } finally { busy = false; }
  };
  void tick();
  const timer = setInterval(tick, o.pollMs ?? 1000);
  (timer as { unref?: () => void }).unref?.();
  return { close() { closed = true; clearInterval(timer); } };
}

/** An entry the history view shows (what getSessionMessages returns): a main-chain user or assistant message. */
export function isChatEntry(e: Record<string, unknown>): boolean {
  return (e.type === "user" || e.type === "assistant") && !e.isMeta && !e.isSidechain && typeof e.uuid === "string";
}

// The CLI wraps peer text in its own explanatory prompt. A one-line JSON string
// keeps multiline text and delimiter-like user content intact in live and cold history.
const WEB_PREFIX = "harelay browser message: ";
export const webPeerMessage = (body: string) => WEB_PREFIX + JSON.stringify(body);

export function webMessageText(content: unknown): string | undefined {
  const value = text(content);
  const prefix = "Another Claude session sent a message:\n" + WEB_PREFIX;
  if (!value.startsWith(prefix)) return;
  try {
    const body = JSON.parse(value.slice(prefix.length).split("\n", 1)[0]);
    if (typeof body === "string") return body;
  } catch { /* display unfamiliar native formats verbatim */ }
}

export function webReceipt(e: Record<string, unknown>): string | undefined {
  const origin = e.origin as { kind?: string; from?: string; verifiedLocal?: boolean; msg_id?: string } | undefined;
  if (e.type === "user" && !e.isSidechain && origin?.kind === "peer" && origin.from === "harelay" &&
      origin.verifiedLocal === true && typeof origin.msg_id === "string") return origin.msg_id;
}

/** Recover only outstanding receipt IDs from the snapshot preceding the live tail. */
export async function recoverReceipts(path: string, end: number, sessionId: string, ids: string[], received: (id: string) => void) {
  if (!ids.length || !end) return;
  const pending = new Set(ids);
  const stream = createReadStream(path, {encoding:"utf8", end:end - 1});
  const lines = createInterface({input:stream, crlfDelay:Infinity});
  try {
    for await (const line of lines) {
      if (!line.includes('"msg_id"')) continue;
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      if (row?.sessionId !== sessionId) continue;
      const id = webReceipt(row);
      if (id && pending.delete(id)) received(id);
      if (!pending.size) break;
    }
  } finally { lines.close(); stream.destroy(); }
}
