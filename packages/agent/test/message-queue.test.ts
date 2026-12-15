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
  const host = {
    state: () => state,
    paired: () => true,
    changed: () => {},
    send: async (_sid: string, text: string) => {
      sent.push(text);
      state = "running";
    },
  };
  const ids = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
  const before = new MessageQueue(dir, host);
  before.start();
  for (const [i, id] of ids.entries()) before.add("s", "browser", id, String(i), []);
  before.edit("s", ids[1], false);
  await before.stop();
  const after = new MessageQueue(dir, host);
  try {
    after.add("s", "browser", ids[0], "0", []);
    expect(after.entries("s").map((q) => q.text)).toEqual(["0", "2"]);
    state = "idle";
    after.start();
    await Bun.sleep(5);
    expect(sent).toEqual(["0"]);
    state = "idle";
    after.schedule("s");
    await Bun.sleep(5);
    after.add("s", "browser", ids[0], "0", []);
    expect(sent).toEqual(["0", "2"]);
    expect(after.entries("s")).toEqual([]);
  } finally {
    await after.stop();
    rmSync(dir, { recursive: true });
  }
});

test("archiving during dispatch discards every pending item even if the harness later fails", async () => {
  const dir = mkdtempSync(join(tmpdir(), "worker-queue-"));
  let rejectSend!: (e: Error) => void;
  const dispatch = new Promise<void>((_, reject) => {
    rejectSend = reject;
  });
  const queue = new MessageQueue(dir, {
    state: () => "idle",
    paired: () => true,
    changed: () => {},
    send: () => dispatch,
  });
  try {
    queue.add("s", "browser", crypto.randomUUID(), "in flight", []);
    queue.add("s", "browser", crypto.randomUUID(), "waiting", []);
    queue.start();
    await Bun.sleep(1);
    expect(queue.entries("s").map((q) => q.state)).toEqual(["sending", "waiting"]);
    queue.discardSession("s");
    rejectSend(new Error("closed"));
    await queue.stop();
    expect(queue.pending().size).toBe(0);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test("a worker restart reconciles terminal receipts without replaying ambiguous deliveries", async () => {
  const {Database} = await import("bun:sqlite");
  const dir = mkdtempSync(join(tmpdir(), "worker-queue-"));
  const id = crypto.randomUUID(), delivery = crypto.randomUUID(), target = {pid:123, startedAt:42};
  const recovered: string[] = [], sends: string[] = [];
  const host = {
    state: () => "dormant" as const, paired: () => true, changed() {},
    send: async () => { sends.push("managed"); },
    sendTerminal: async () => { sends.push("terminal"); },
    recoverTerminal: (sid: string) => { recovered.push(sid); },
  };
  try {
    const before = new MessageQueue(dir,host);
    before.add("s","phone",id,"remember this",[],[],target);
    // The worker was lost after marking dispatch, before recording the native receipt.
    const db = new Database(join(dir,"queue.sqlite"));
    db.run("UPDATE messages SET state='sending',delivery=? WHERE id=?",[delivery,id]);
    db.close();
    const queue = new MessageQueue(dir,host);
    queue.start();
    await Bun.sleep(5);
    expect(recovered).toEqual(["s"]);
    expect(queue.entries("s")).toMatchObject([{state:"failed",terminal:true}]);
    expect(queue.pendingReceipts("s")).toEqual([delivery]);
    queue.confirmTerminal("different sid",delivery);
    queue.confirmTerminal("s",crypto.randomUUID());
    expect(queue.entries("s")).toHaveLength(1);
    queue.confirmTerminal("s",delivery);
    queue.add("s","phone",id,"remember this",[],[],target);
    await queue.stop();
    expect(queue.entries("s")).toEqual([]);
    expect(sends).toEqual([]);
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
