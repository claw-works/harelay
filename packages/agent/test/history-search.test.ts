import { test, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { HistorySearch } from "../src/history-search";
import { FakeAdapter } from "../src/adapters/fake";
import type { HarnessEvent } from "@harelay/protocol";

test("worker searches existing transcripts, coalesces streamed replies and pages matches without replaying an agent", async () => {
  const dir = mkdtempSync(join(tmpdir(), "search-"));
  try {
    const index = new HistorySearch(dir);
    const s = { id: "s", title: "chat", harness: "fake", cwd: dir, resumeId: "old", createdAt: 0, updatedAt: 0 };
    let reads = 0;
    const a = Object.assign(new FakeAdapter(dir), {
      readHistory: async () => {
        reads++;
        return Array.from({ length: 24 }, (_, i): HarnessEvent => ({ k: "user_text", text: "历史记录 " + i }));
      },
    });
    index.record(s.id, { k: "text_delta", text: "测试" });
    index.record(s.id, { k: "text_delta", text: "分段" });
    index.record(s.id, { k: "turn_end", status: "completed" });
    const r = await index.search([s], [a], "记录", 0);
    expect(r.hits).toHaveLength(20);
    expect(r.next).toBe(0);
    expect((await index.search([s], [a], "记录", r.next!, r.before)).hits).toHaveLength(4);
    expect(reads).toBe(1);
    const hit = (await index.search([s], [a], "测试分段", 0)).hits[0];
    expect(index.message("s", hit.id, "测试").text).toBe("测试分段");
  } finally {
    rmSync(dir, { recursive: true });
  }
});
