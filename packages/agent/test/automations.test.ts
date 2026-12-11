import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { SessionState } from "@harelay/protocol";
import { Automations, AutomationScheduler } from "../src/automations";

const homes: string[] = [];
function fixture() {
  const home = mkdtempSync(join(tmpdir(), "harelay-automation-"));
  homes.push(home);
  return new Automations(home);
}
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true });
});

test("per-session task names, idempotent definitions, aligned repeats and manual runs", () => {
  const db = fixture();
  const spec = { name: "weekly", prompt: "Summarize", everyMinutes: 10 };
  const key = { sid: "alpha", name: spec.name };
  try {
    db.define(key.sid, spec, 0);
    db.define("beta", { ...spec, prompt: "Other" }, 0);
    expect(db.claim(key, 123)).toBeNull();
    db.action(key.sid, key.name, "run");
    expect(db.claim(key, 1000)?.prompt).toBe("Summarize");
    expect(db.list(key.sid)[0].nextAt).toBe(600_000);
    db.finish(key, "completed", "");
    db.define(key.sid, spec, 123_000);
    expect(db.list(key.sid)[0].lastAt).toBe(1000);
    expect(db.claim(key, 1_900_000)?.prompt).toBe("Summarize");
    expect(db.list(key.sid)[0].nextAt).toBe(2_400_000);
    db.recover();
    expect(db.list(key.sid)[0].status).toBe("interrupted");
    expect(db.claim(key, 1_900_001)).toBeNull();
    db.removeSession(db.pending(2_400_000).find(t => t.sid === key.sid)!.runSid);
    expect(db.list("beta")[0].prompt).toBe("Other");
  } finally {
    db.close();
  }
});

test("one-shot task waits through approvals, consumes only once and keeps the real turn outcome", async () => {
  const db = fixture(),
    sent: string[] = [];
  let state: SessionState = "waiting_approval";
  let runSid = "";
  const scheduler = new AutomationScheduler(
    db,
    {
      prepare: (id) => { runSid = id; },
      state: () => state,
      wake: async () => {
        scheduler.record(runSid, { k: "turn_end", status: "completed" });
        state = "idle";
      },
      send: async (id, text) => {
        expect(id).toBe(runSid);
        expect(id).not.toBe("s");
        sent.push(text);
        state = "running";
      },
    },
    (m) => {
      throw Error(m);
    },
  );
  try {
    db.define("s", { name: "once", prompt: "hello", at: "2000-01-01T00:00:00Z" }, 0);
    scheduler.start();
    await Bun.sleep(1);
    expect(sent).toEqual([]);
    state = "dormant";
    scheduler.tick();
    await Bun.sleep(1);
    expect(sent).toEqual(["[自动化 · once]\nhello"]);
    expect(db.list("s")[0]).toMatchObject({ nextAt: null, status: "running" });
    expect(() => db.action("s", "once", "run")).toThrow();
    scheduler.record(runSid, { k: "turn_end", status: "failed", error: "model unavailable" });
    state = "idle";
    scheduler.tick();
    await Bun.sleep(1);
    expect(sent).toHaveLength(1);
    expect(db.list("s")[0]).toMatchObject({ status: "failed", detail: "model unavailable" });
    const result = db.receipts()[0];
    expect(db.output(result.id)).toBe("model unavailable");
    scheduler.archive("s");
    expect(db.list("s")).toHaveLength(1);
    scheduler.archive(runSid);
    expect(db.list("s")).toHaveLength(0);
  } finally {
    await scheduler.stop();
    db.close();
  }
});

test("reopening preserves a queued task; ambiguous delivery is visible without replay", () => {
  const first = fixture();
  first.define("s", { name: "manual", prompt: "one" });
  first.action("s", "manual", "run");
  first.close();
  const second = new Automations(homes[0]);
  try {
    const [key] = second.pending(10);
    expect(second.claim(key, 10)?.prompt).toBe("one");
    second.recover();
    expect(second.pending(20)).toEqual([]);
    expect(second.list("s")[0].status).toBe("interrupted");
    expect(() => second.define("s", { name: "x", prompt: "v", everyMinutes: 0 })).toThrow();
    expect(() => second.define("s", { name: "x", prompt: "v", at: "13:00" })).toThrow();
    expect(() => second.action("other", "manual", "delete")).toThrow();
  } finally {
    second.close();
  }
});

test("legacy schedules migrate once, retain distinct sessions and keep results after deletion", () => {
  const home = mkdtempSync(join(tmpdir(), "harelay-legacy-"));
  homes.push(home);
  const legacy = new Database(join(home, "automations.sqlite"), {create: true});
  legacy.exec(`CREATE TABLE tasks(sid TEXT,name TEXT,prompt TEXT,startAt INTEGER,everyMinutes INTEGER,
    nextAt INTEGER,queued INTEGER DEFAULT 0,status TEXT DEFAULT 'ready',lastAt INTEGER,detail TEXT DEFAULT '',PRIMARY KEY(sid,name));
    INSERT INTO tasks(sid,name,prompt,nextAt,everyMinutes) VALUES('origin','first','hello',123,10),('origin','second','again',123,10)`);
  legacy.close();
  const first = new Automations(home);
  const ids = first.catalog().map(t => t.id);
  expect(new Set(ids).size).toBe(2);
  first.close();
  const db = new Automations(home);
  try {
    expect(db.catalog().map(t => t.id)).toEqual(ids);
    const [key] = db.pending(123);
    expect(db.claim(key, 123)).toBeTruthy();
    db.finish(key, "completed", "actual answer");
    db.action(key.sid, key.name, "delete");
    db.define(key.sid, {name: key.name, prompt:"new task"});
    db.action(key.sid, key.name, "run");
    expect(db.claim(key, 124)).toBeNull();
    expect(db.receipts()[0].taskId).toBe(key.runSid);
    expect(db.output(db.receipts()[0].id)).toBe("actual answer");
  } finally { db.close(); }
});
