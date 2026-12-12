import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deviceIdOf, generateIdentity, ready } from "@harelay/protocol";
import { GroupRoom } from "../src/groups";
import { GroupWorkerStore } from "../src/group-worker";

await ready;
const clean: (() => void)[] = [];
afterEach(() => {
  while (clean.length) clean.pop()!();
});
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "group-history-"));
  clean.push(() => rmSync(dir, { recursive: true, force: true }));
  const member = (name: string) => ({
    id: crypto.randomUUID(),
    worker: deviceIdOf(generateIdentity()),
    name,
    bot: crypto.randomUUID(),
    project: crypto.randomUUID(),
  });
  const a = member("Coordinator"),
    b = member("Builder");
  const room = new GroupRoom(dir);
  clean.push(() => room.close());
  const id = crypto.randomUUID();
  room.configure({ id, name: "Room", lead: a.id, members: [a, b] }, true);
  return { room, a, b, dir, id };
}

test("a delegated result returns to the requesting Bot exactly once and keeps its source after a member leaves", () => {
  const { room, a, b } = fixture(),
    job = crypto.randomUUID(),
    delegated = crypto.randomUUID();
  room.post("browser", "human", { id: job, kind: "message", text: "Review changes" });
  room.receipt(a, job, "running", "", crypto.randomUUID());
  room.post(a.worker, a.id, { id: delegated, kind: "task", target: b.id, parent: job, text: "Check arm64" });
  room.receipt(a, job, "completed", "Review delegated");
  expect(room.next(b.id)?.id).toBe(delegated);
  expect(room.receipt(b, delegated, "completed", "arm64 verified")).toBe(true);
  expect(room.receipt(b, delegated, "completed", "arm64 verified")).toBe(false);
  const result = room.next(a.id)!;
  expect(result.text).toContain("这是你委派任务的结果");
  room.receipt(a, result.id, "completed", "Verified");
  expect(room.next(a.id)).toBeUndefined();
  expect(room.next(b.id)).toBeUndefined();
  room.change(b, "remove");
  const receipt = room.page(undefined, "arm64 verified").entries[0];
  expect(receipt).toMatchObject({ authorName: b.name, sourceSeq: 2, seq: 4 });
});

test("a partial or unreferenced group attachment cannot be fetched, and a bad checksum can be retried", () => {
  const { room } = fixture(),
    bytes = Buffer.from("verified group file");
  const hash = createHash("sha256").update(bytes).digest("hex");
  expect(() => room.chunk(hash, 0, Buffer.alloc(bytes.length).toString("base64"), bytes.length)).toThrow();
  room.chunk(hash, 0, bytes.toString("base64"), bytes.length);
  expect(() => room.chunk(hash, 0)).toThrow("附件不存在");
  room.post("browser", "human", {
    id: crypto.randomUUID(),
    kind: "note",
    text: "report",
    file: { name: "report.txt", hash, size: bytes.length },
  });
  expect(room.chunk(hash, 0)).toBe(bytes.toString("base64"));
});

test("restarting a worker preserves completed receipts, interrupts uncertain jobs, and can renew stale enrollment", () => {
  const { dir, room, a, b, id } = fixture();
  const db = new GroupWorkerStore(dir);
  clean.push(() => db.db.close());
  db.bind(a.worker, id, b);
  const binding = db.binding(b.id)!,
    done = crypto.randomUUID(),
    pending = crypto.randomUUID();
  db.record(binding, done, "completed", "done");
  db.record(binding, pending, "running");
  db.recover();
  expect(db.latest(b.id)).toMatchObject({ id: done, state: "completed" });
  db.ack(b.id, done);
  expect(db.latest(b.id)).toMatchObject({ id: pending, state: "interrupted" });
  expect(db.seen(b.id, pending)).toBe(true);
  room.change(b, "remove");
  const next = { ...b, id: crypto.randomUUID() };
  room.change(next, "add");
  db.bind(a.worker, id, next);
  expect(db.forSession(binding.sid)).toBeNull();
  expect(db.binding(next.id)?.sid).not.toBe(binding.sid);
});
