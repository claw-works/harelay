import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { SessionState } from "@harelay/protocol";
import { readInboxImages } from "../src/inbox-images";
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
    const [firstRun] = db.pending(1000);
    expect(db.claim(firstRun, 1000)?.prompt).toBe("Summarize");
    expect(db.list(key.sid)[0].nextAt).toBe(600_000);
    db.finish(firstRun, "completed", "");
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

test("rename keeps the schedule, queue and session, even while delivering a run", () => {
  const db = fixture();
  try {
    db.define("s", { name: "before", prompt: "report", everyMinutes: 5 }, 0);
    db.define("s", { name: "taken", prompt: "other" });
    db.define("other source", { name: "after", prompt: "independent" });
    db.action("s", "before", "run");
    const [queued] = db.pending(1);
    const original = db.get(queued.runSid);
    expect(() => db.rename(queued.runSid, "taken")).toThrow("同名");
    expect(() => db.rename(queued.runSid, " ")).toThrow();
    expect(db.rename(queued.runSid, " after ")).toBe("after");
    expect(db.get(queued.runSid)).toEqual({ ...original, name: "after" });
    const [run] = db.pending(1);
    expect(db.claim(run, 1)?.prompt).toBe("report");
    db.rename(run.runSid, "final");
    expect(db.finish(run, "completed", "result")).toBe(true);
    expect(db.receipts()[0]).toMatchObject({ taskId: run.runSid, name: "final", preview: "result" });
    db.rename(run.runSid, "another");
    expect(db.receipts()[0].name).toBe("final");
    expect(db.get(run.runSid)).toMatchObject({ status: "completed", nextAt: 300000 });
  } finally { db.close(); }
});

test("pause survives restart, cancels a queued run and resumes at the next aligned interval", () => {
  const first = fixture();
  first.define("s", { name: "repeat", prompt: "test", everyMinutes: 1 }, 0);
  first.action("s", "repeat", "run");
  const [key] = first.pending(1);
  first.setPaused(key.runSid, true, 2);
  expect(first.claim(key, 3)).toBeNull();
  first.close();
  const db = new Automations(homes[0]);
  try {
    expect(db.catalog()[0]).toMatchObject({ paused: 1, queued: 0, id: key.runSid });
    expect(db.pending(190000)).toEqual([]);
    expect(() => db.action("s", "repeat", "run")).toThrow(/暂停/);
    db.setPaused(key.runSid, false, 190000);
    db.setPaused(key.runSid, false, 250000); // retry must not skip another occurrence
    expect(db.get(key.runSid).nextAt).toBe(240000);
    expect(db.claim(key, 239999)).toBeNull();
    expect(db.claim(key, 240000)?.prompt).toBe("test");
    db.setPaused(key.runSid, true, 240001);
    expect(db.finish(key, "completed", "last result")).toBe(true);
    expect(db.receipts()[0].preview).toBe("last result");
    expect(db.pending(300000)).toEqual([]);
  } finally { db.close(); }
});

test("a paused one-shot runs once when enabled after the scheduled time", () => {
  const db = fixture();
  try {
    db.define("s", { name: "once", prompt: "go", at: "2020-01-01T00:00:00Z" });
    const now = Date.now();
    const [key] = db.pending(now);
    db.setPaused(key.runSid, true, now);
    expect(db.claim(key, now)).toBeNull();
    db.setPaused(key.runSid, false, now);
    expect(db.claim(key, now)?.prompt).toBe("go");
    db.finish(key, "completed", "done");
    expect(db.pending(now + 1)).toEqual([]);
  } finally { db.close(); }
});

test("MCP can pause its own run or a task defined here, keeping unrelated sessions separate", async () => {
  const db = fixture();
  const mcp = new Client({ name: "automation-test", version: "1" });
  try {
    db.define("source", { name: "daily", prompt: "test" });
    const current = db.catalog()[0].id;
    db.define(current, { name: "child", prompt: "test" });
    db.define("other", { name: "private", prompt: "test" });
    db.action("source", "daily", "run");
    expect(db.claim({ sid: "source", name: "daily" }, Date.now())).toBeTruthy();
    await mcp.connect(new StdioClientTransport({ command: process.execPath,
      args: [join(import.meta.dir, "../src/cli.ts"), "automation-mcp", homes.at(-1)!, current] }));
    const names = (await mcp.listTools()).tools.map(t => t.name);
    expect(names).toContain("pause_task");
    expect(names).toContain("resume_task");
    expect((await mcp.callTool({ name: "pause_task", arguments: { id: "other" } })).isError).toBe(true);
    expect(db.get(current).paused).toBe(0);
    expect((await mcp.callTool({ name: "pause_task", arguments: {} })).isError).not.toBe(true);
    expect(db.get(current)).toMatchObject({ paused: 1, status: "running" });
    expect(db.finish({ runSid: current }, "completed", "done")).toBe(true);
    expect((await mcp.callTool({ name: "pause_task", arguments: { name: "child" } })).isError).not.toBe(true);
    expect(db.list(current)[0].paused).toBe(1);
    expect((await mcp.callTool({ name: "pause_task", arguments: { name: "private" } })).isError).toBe(true);
    expect(db.list("other")[0].paused).toBe(0);
    expect((await mcp.callTool({ name: "resume_task", arguments: {} })).isError).not.toBe(true);
    expect(db.get(current).paused).toBe(0);
  } finally { await mcp.close(); db.close(); }
});

test("local CLI resolves unique names and requires an ID to disambiguate worker tasks", () => {
  const db = fixture();
  const home = homes.at(-1)!;
  const cli = (...args: string[]) => Bun.spawnSync([process.execPath, join(import.meta.dir, "../src/cli.ts"), "tasks", ...args],
    { env: { ...process.env, HARELAY_HOME: home } });
  try {
    db.define("alpha", { name: "daily", prompt: "test" });
    const id = db.catalog()[0].id;
    expect(cli("pause", "daily").exitCode).toBe(0);
    db.define("beta", { name: "daily", prompt: "other" });
    expect(cli("resume", "daily").exitCode).toBe(1);
    expect(JSON.parse(cli("list").stdout.toString())).toContainEqual(expect.objectContaining({ id, paused: true }));
    expect(cli("resume", "--id", id).exitCode).toBe(0);
    expect(db.get(id).paused).toBe(0);
    expect(cli("pause", "missing").exitCode).toBe(1);
    expect(db.list("beta")[0].paused).toBe(0);
  } finally { db.close(); }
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

test("scheduled images belong to one run, including recovery after an interruption", () => {
  const db = fixture();
  const file = {name:"one.gif", mimeType:"image/gif" as const, bytes:Buffer.from("GIF89a")};
  db.define("s",{name:"report",prompt:"pictures"});
  db.action("s","report","run");
  const [task] = db.pending(0);
  db.claim(task,0);
  expect(db.sendImages(task.runSid,[file],"chart")).toBeNull();
  expect(db.receipts()).toEqual([]);
  expect(db.takeImageNotices()).toEqual([]);
  expect(() => db.sendImages(task.runSid, Array(8).fill(file),"")).toThrow();
  db.close();
  const resumed = new Automations(homes[0]);
  try {
    resumed.recover();
    const [receipt] = resumed.receipts();
    expect(receipt).toMatchObject({kind:"task",imageCount:1,status:"interrupted"});
    expect(resumed.images(receipt.id)).toMatchObject([{name:"one.gif",caption:"chart",available:true}]);
    resumed.action("s","report","run");
    resumed.claim(task,1);
    resumed.finish(task,"completed","no image this time");
    expect(resumed.receipts()[0].imageCount).toBe(0);
    resumed.sendImages("chat",[file],"direct");
    expect(resumed.takeImageNotices()).toEqual(["chat"]);
    expect(resumed.takeImageNotices()).toEqual([]);
  } finally { resumed.close(); }
});

test("sending images accepts raster files inside the session directory", () => {
  const home=mkdtempSync(join(tmpdir(),"harelay-img-"));
  homes.push(home);
  const root=join(home,"project");
  mkdirSync(root);
  writeFileSync(join(home,"outside.gif"),"GIF89a");
  symlinkSync(join(home,"outside.gif"),join(root,"link.gif"));
  writeFileSync(join(root,"chart.png"),"<svg/>");
  expect(() => readInboxImages(root,["link.gif"])).toThrow();
  expect(() => readInboxImages(root,["../outside.gif"])).toThrow();
  expect(() => readInboxImages(root,["chart.png"])).toThrow();
});

test("reclaiming image storage keeps the old receipt and filename", () => {
  const db = fixture();
  const file = {name:"report.gif", mimeType:"image/gif" as const, bytes:Buffer.from("GIF89a")};
  try {
    const old = db.sendImages("s",[file],"old")!;
    // Model a full store without allocating hundreds of MiB for this regression.
    const storage = new Database(join(homes[0], "automations.sqlite"));
    try { storage.run("UPDATE inbox_images SET size=? WHERE resultId=?", [256 * 1024 * 1024, old]); }
    finally { storage.close(); }
    const fresh = db.sendImages("s",[file],"new")!;
    const [expired] = db.images(old);
    expect(expired).toMatchObject({name:"report.gif",available:false});
    expect(() => db.imageChunk(old, expired.id, 0)).toThrow();
    expect(db.output(old)).toBe("old");
    expect(db.images(fresh)[0].available).toBe(true);
  } finally { db.close(); }
});
