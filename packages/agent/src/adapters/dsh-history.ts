import { createReadStream } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { StringDecoder } from "node:string_decoder";
import { createZstdDecompress } from "node:zlib";
import type { HarnessEvent, SessionInfo } from "@harelay/protocol";

// DSH's default JSONL backend encodes UTF-16 code units and groups sessions by canonical workspace.
const segment = (value: string) => value.replace(/[^a-zA-Z0-9._-]/g,
  ch => "~" + ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0"));
const safeId = (id: string) => /^[\w.:-]{1,256}$/.test(id) && !id.includes("..") && id !== ".";

export async function dshSummary(home: string, session: SessionInfo): Promise<SessionInfo> {
  if (!safeId(session.id)) return session;
  try {
    const path = join(home, "storages", "session_projcache", "sessions", segment(session.id) + ".json");
    const info = await stat(path);
    if (!info.isFile() || info.size > 256 * 1024) return session;
    const { record } = await Bun.file(path).json();
    if (record?.identity?.cwd !== session.cwd) return session;
    const title = record.rows?.title?.val;
    return { ...session, title: typeof title === "string" && title ? title : session.title, updatedAt: Math.trunc(info.mtimeMs) };
  } catch { return session; } // Custom storage configurations may not have the default projection cache.
}

// Request metadata and tool payloads can span megabytes; discard an oversized row up to its newline.
async function* historyLines(stream: AsyncIterable<Buffer>) {
  const decoder = new StringDecoder("utf8");
  let tail = "", skip = false;
  for await (const chunk of stream) {
    const parts = decoder.write(chunk).split("\n");
    for (const [i, part] of parts.entries()) {
      if (!skip) tail += part;
      if (tail.length > 1024 * 1024) { tail = ""; skip = true; }
      if (i === parts.length - 1) break;
      yield tail;
      tail = "";
      skip = false;
    }
  }
}

function visibleText(row: string): HarnessEvent | undefined {
  const ev = JSON.parse(row);
  const user = ev.type === "user/message" && ev.data?.source?.kind === "user";
  const blocks = user ? ev.data.content : ev.type === "assistant/message" ? ev.data?.message?.content : undefined;
  if (!Array.isArray(blocks)) return;
  const text = blocks.filter(b => b?.type === "text" && typeof b.text === "string").map(b => b.text).join("");
  if (text) return { k: user ? "user_text" : "text", text: text.length <= 8192 ? text : text.slice(0, 8192) + "…" };
}

export async function dshHistory(home: string, cwd: string, id: string): Promise<HarnessEvent[]> {
  if (!safeId(id)) return [];
  const result: HarnessEvent[] = [];
  try {
    cwd = await realpath(cwd);
    const slug = segment(cwd.replace(/[\\/:]+/g, "-")).replace(/^-+/, "") || "root";
    const dir = join(home, "sessions", "--" + slug.slice(0, 251) + "--", segment(id));
    const plain = join(dir, "session.v4.jsonl");
    const compressed = !(await stat(plain).then(s => s.isFile(), () => false));
    const file = compressed ? plain + ".zstd" : plain;
    if (!(await stat(file)).isFile()) return [];
    const consume = async (stream: AsyncIterable<Buffer>) => {
      const lines = historyLines(stream);
      const header = JSON.parse((await lines.next()).value || "null");
      if (header?.type !== "session" || header.version !== 4 || header.id !== id || header.cwd !== cwd)
        throw Error("DSH history header mismatch");
      for await (const row of lines) {
        const ev = row && visibleText(row);
        if (ev) {
          result.push(ev);
          if (result.length > 100) result.shift();
        }
      }
    };
    const input = createReadStream(file);
    if (compressed) await pipeline(input, createZstdDecompress(), consume);
    else await pipeline(input, consume);
  } catch { /* Session context is restored by DSH even when local history is unavailable. */ }
  return result;
}
