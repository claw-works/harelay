import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionState } from "@harelay/protocol";
import { MessageQueue } from "../src/message-queue";

test("accepted follow-ups survive restart, deduplicate, cancel, and drain in order without a client", async () => {
  const dir = mkdtempSync(join(tmpdir(), "worker-queue-"));
  let state: SessionState = "running";
  const sent: string[] = [];
  const host = { state: () => state, paired: () => true, changed: () => {}, send: async (_sid: string, text: string) => { sent.push(text); state = "running"; } };
  const ids = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
  const before = new MessageQueue(dir, host);
  before.start();
  for (const [i, id] of ids.entries()) before.add("s", "browser", id, String(i), []);
  before.edit("s", ids[1], false);
  await before.stop();
  const after = new MessageQueue(dir, host);
  try {
    after.add("s", "browser", ids[0], "0", []);
    expect(after.entries("s").map(q => q.text)).toEqual(["0","2"]);
    state = "idle"; after.start(); await Bun.sleep(5);
    expect(sent).toEqual(["0"]);
    state = "idle"; after.schedule("s"); await Bun.sleep(5);
    after.add("s", "browser", ids[0], "0", []);
    expect(sent).toEqual(["0","2"]);
    expect(after.entries("s")).toEqual([]);
  } finally { await after.stop(); rmSync(dir, { recursive: true }); }
});
