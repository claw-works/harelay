import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { dshHistory, dshSummary } from "../src/adapters/dsh-history";

test("DSH replays a bounded text history from the matching workspace, in plaintext or Zstandard", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "harelay-dsh-")));
  const id = "session-123", cwd = join(home, "project");
  const dir = join(home, "sessions", "--" + cwd.slice(1).replaceAll("/", "-") + "--", id);
  try {
    await mkdir(cwd);
    await mkdir(dir, { recursive: true });
    const header = { type: "session", id, version: 4, cwd };
    const rows = Array.from({ length: 104 }, (_, n) => ({
      type: "user/message", data: { source: { kind: "user" }, content: [{ type: "text", text: String(n) }] },
    }));
    const jsonl = [header, ...rows, { type: "user/message", data: { source: { kind: "runtime-context" }, content: [{ type: "text", text: "hidden" }] } },
      { type: "request/context", data: "x".repeat(1050000) },
      { type: "assistant/message", data: { message: { content: [{ type: "reasoning", text: "private" }, { type: "text", text: "reply" }] } } },
    ].map(v => JSON.stringify(v)).join("\n") + "\n";
    const plain = join(dir, "session.v4.jsonl");
    await writeFile(plain + ".zstd", zstdCompressSync(Buffer.from(jsonl)));
    const history = await dshHistory(home, cwd, id);
    expect(history).toHaveLength(100);
    expect(history[0]).toEqual({ k: "user_text", text: "5" });
    expect(history.at(-1)).toEqual({ k: "text", text: "reply" });
    await writeFile(plain, jsonl);
    expect(await dshHistory(home, cwd, id)).toEqual(history);
    await writeFile(plain, jsonl.replace(JSON.stringify(cwd), '"/different-cwd"'));
    expect(await dshHistory(home, cwd, id)).toEqual([]);
    expect(await dshHistory(home, cwd, "../session-123")).toEqual([]);
    const cache = join(home, "storages/session_projcache/sessions");
    await mkdir(cache, { recursive: true });
    await writeFile(join(cache, id + ".json"), JSON.stringify({ record: { identity: { cwd }, rows: { title: { val: "External DSH session" } } } }));
    const summary = { id, title: id, cwd, updatedAt: 0 };
    expect((await dshSummary(home, summary)).title).toBe("External DSH session");
    expect((await dshSummary(home, { ...summary, cwd: home })).title).toBe(id);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
