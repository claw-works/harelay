import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentToPhone, HarnessEvent } from "@harelay/protocol";
import { FakeAdapter } from "../src/adapters/fake";
import type { HarnessAdapter, HarnessSession } from "../src/adapters/types";
import { botHomeId } from "../src/paths";
import { AsyncQueue } from "../src/util/async-queue";
import { Registry } from "../src/registry";
import { SessionManager } from "../src/session-manager";

const CWD = realpathSync(tmpdir());
const newHome = () => mkdtempSync(join(tmpdir(), "sp-"));

/** FakeAdapter that records start() calls and can be made to fail. */
function counting(fail = false) {
  const inner = new FakeAdapter();
  const calls: { cwd: string; resumeId?: string; instructions?: string }[] = [];
  const adapter: HarnessAdapter = {
    name: "fake", available: () => inner.available(), listSessions: () => inner.listSessions(),
    start: async (o) => {
      calls.push(o);
      await Bun.sleep(10);
      if (fail) throw new Error("no such session");
      return inner.start(o);
    },
  };
  return { adapter, calls };
}

function boot(home: string, adapter: HarnessAdapter = new FakeAdapter(), extra: Partial<ConstructorParameters<typeof SessionManager>[0]> = {}) {
  const reg = new Registry({ home, debounceMs: 0 });
  const sm = new SessionManager({ adapters: [adapter], broadcast: () => {}, registry: reg, ...extra });
  return { reg, sm };
}

async function restart(old: { reg: Registry; sm: SessionManager }, home: string, adapter?: HarnessAdapter) {
  await old.sm.closeAll();
  old.reg.flush();
  return boot(home, adapter);
}

const evs = async (sm: SessionManager, sid: string): Promise<HarnessEvent[]> => (await sm.sync(sid, 0)).events.map((e) => e.ev);
async function turnDone(sm: SessionManager, sid: string, n = 1) {
  for (let i = 0; i < 200 && (await evs(sm, sid)).filter((e) => e.k === "turn_end").length < n; i++) await Bun.sleep(5);
  for (let i = 0; i < 200 && sm.index().find((s) => s.sid === sid)?.state !== "idle"; i++) await Bun.sleep(5);
}
const state = (sm: SessionManager, sid: string) => sm.index().find((s) => s.sid === sid)?.state;

test("a new session is recorded and titled by its first message", async () => {
  const { reg, sm } = boot(newHome());
  const { sid } = await sm.start("fake", CWD, { projectId: "p1" });
  expect(reg.session(sid)).toMatchObject({ id: sid, harness: "fake", cwd: CWD, projectId: "p1", title: "新会话" });
  const before = reg.session(sid)!.updatedAt;
  await Bun.sleep(2);
  await sm.send(sid, "fix the\nlogin bug please, it keeps failing on safari");
  await turnDone(sm, sid);
  const r = reg.session(sid)!;
  expect(r.title).toBe("fix the login bug please, it keeps faili");
  expect(r.resumeId).toMatch(/^fake-/);
  expect(r.updatedAt).toBeGreaterThan(before);
  await sm.send(sid, "second message");
  await turnDone(sm, sid, 2);
  expect(reg.session(sid)!.title).toBe("fix the login bug please, it keeps faili");
  expect(sm.index()).toEqual([expect.objectContaining({ sid, harness: "fake", cwd: CWD, state: "idle", lastSeq: expect.any(Number) })]);
});

test("after a restart the session is dormant with the same sid; send wakes it with the stored resumeId", async () => {
  const home = newHome();
  const first = boot(home);
  const { sid } = await first.sm.start("fake", CWD);
  await first.sm.send(sid, "hello");
  await turnDone(first.sm, sid);
  const resumeId = first.reg.session(sid)!.resumeId!;
  const { adapter, calls } = counting();
  const { sm } = await restart(first, home, adapter);
  expect(sm.index()).toEqual([expect.objectContaining({ sid, state: "dormant", title: "hello", resumeId, lastSeq: 0 })]);
  await sm.send(sid, "again");
  expect(calls.map((c) => c.resumeId)).toEqual([resumeId]);
  await turnDone(sm, sid);
  expect(await evs(sm, sid)).toContainEqual({ k: "text", text: "echo: again" });
  expect(sm.index().map((s) => s.sid)).toEqual([sid]);
});

test("sync wakes a dormant session and returns the replayed history", async () => {
  const home = newHome();
  const first = boot(home);
  const { sid } = await first.sm.start("fake", CWD);
  await first.sm.send(sid, "hello");
  await turnDone(first.sm, sid);
  const { sm } = await restart(first, home);
  const r = await sm.sync(sid, 0);
  expect(r.events.map((e) => e.ev)).toContainEqual({ k: "user_text", text: "[history]" });
  expect(state(sm, sid)).toBe("idle");
});

test("concurrent sync and send start the harness once", async () => {
  const home = newHome();
  const first = boot(home);
  const { sid } = await first.sm.start("fake", CWD);
  const { adapter, calls } = counting();
  const { sm } = await restart(first, home, adapter);
  await Promise.all([sm.sync(sid, 0), sm.send(sid, "hi"), sm.sync(sid, 0)]);
  expect(calls.length).toBe(1);
});

test("a dormant session with no resumeId wakes as a new harness session", async () => {
  const home = newHome();
  const reg = new Registry({ home, debounceMs: 0 });
  reg.upsertSession({ id: "s-1", harness: "fake", cwd: CWD, title: "新会话", createdAt: 1, updatedAt: 1 });
  const { adapter, calls } = counting();
  const sm = new SessionManager({ adapters: [adapter], broadcast: () => {}, registry: reg, resolveInstructions: () => "be nice" });
  await sm.send("s-1", "x");
  expect(calls).toEqual([{ cwd: CWD, resumeId: undefined, instructions: "be nice" }]);
});

test("a failed wake gives resume_failed and leaves the session dormant", async () => {
  const home = newHome();
  const first = boot(home);
  const { sid } = await first.sm.start("fake", CWD);
  const { sm } = await restart(first, home, counting(true).adapter);
  await expect(sm.send(sid, "x")).rejects.toMatchObject({ code: "resume_failed" });
  await expect(sm.sync(sid, 0)).rejects.toMatchObject({ code: "resume_failed" });
  expect(state(sm, sid)).toBe("dormant");
  await expect(sm.interrupt(sid)).rejects.toMatchObject({ code: "session_dead" });
  expect(() => sm.approve(sid, "a", "allow")).toThrow(expect.objectContaining({ code: "session_dead" }));
});

test("archive hides the session, also after restart; unarchive brings it back dormant", async () => {
  const home = newHome();
  const first = boot(home);
  const { sid } = await first.sm.start("fake", CWD);
  await first.sm.update(sid, { archived: true });
  expect(first.sm.index()).toEqual([]);
  expect(first.reg.session(sid)!.archived).toBe(true);
  await expect(first.sm.send(sid, "x")).rejects.toMatchObject({ code: "no_session" });
  const second = await restart(first, home);
  expect(second.sm.index()).toEqual([]);
  await second.sm.update(sid, { archived: false });
  expect(second.sm.index()).toEqual([expect.objectContaining({ sid, state: "dormant" })]);
});

test("renaming locks the title", async () => {
  const { reg, sm } = boot(newHome());
  const { sid } = await sm.start("fake", CWD);
  await sm.update(sid, { title: "  My chat  " });
  expect(reg.session(sid)).toMatchObject({ title: "My chat", titleLocked: true });
  await sm.send(sid, "first message");
  await turnDone(sm, sid);
  expect(reg.session(sid)!.title).toBe("My chat");
  await expect(sm.update(sid, { title: "" })).rejects.toMatchObject({ code: "bad_request" });
  await expect(sm.update(sid, { title: "x".repeat(81) })).rejects.toMatchObject({ code: "bad_request" });
  await expect(sm.update(sid, { archived: "yes" as any })).rejects.toMatchObject({ code: "bad_request" });
  await expect(sm.update("nope", { title: "x" })).rejects.toMatchObject({ code: "no_session" });
});

test("start with a known resumeId reuses the record, also after a crash", async () => {
  const home = newHome();
  const { reg, sm } = boot(home);
  const { sid } = await sm.start("fake", CWD);
  await sm.send(sid, "hello");
  await turnDone(sm, sid);
  const resumeId = reg.session(sid)!.resumeId!;
  expect((await sm.start("fake", CWD, { resumeId })).sid).toBe(sid);
  await sm.send(sid, "crash");
  for (let i = 0; i < 200 && state(sm, sid) !== "dead"; i++) await Bun.sleep(5);
  const before = (await sm.sync(sid, 0)).events;
  expect((await sm.start("fake", CWD, { resumeId })).sid).toBe(sid);
  expect(state(sm, sid)).toBe("idle");
  expect(reg.sessions().length).toBe(1);
  const after = (await sm.sync(sid, 0)).events;
  // old events kept, seqs continue, and the harness's replay is not appended a second time
  expect(after.slice(0, before.length)).toEqual(before);
  expect(after.slice(before.length).map((e) => e.ev)).toEqual([{ k: "session_state", state: "idle" }]);
  await sm.send(sid, "back");
  await turnDone(sm, sid, 2);
  expect(await evs(sm, sid)).toContainEqual({ k: "text", text: "echo: back" });
});

test("a resumeId unknown to harelay creates a record that keeps the harness history", async () => {
  const { reg, sm } = boot(newHome());
  const { sid } = await sm.start("fake", CWD, { resumeId: "fake-history-1" });
  expect(reg.session(sid)).toMatchObject({ resumeId: "fake-history-1", title: "[history]" });
  expect(await evs(sm, sid)).toEqual([{ k: "user_text", text: "[history]" }]);
});


test("cwd rule: /, home, its ancestors and anything inside home are rejected, except a registered bot's home", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cw-")));
  const home = join(root, "home"), bots = join(home, "bots");
  for (const d of [join(bots, "b1", "sub"), join(bots, "b2"), join(home, "other")]) mkdirSync(d, { recursive: true });
  const link = join(root, "link");
  symlinkSync(home, link);
  const known = new Set(["b1"]);
  const { sm } = boot(newHome(), new FakeAdapter(), { forbiddenRoots: [home], isAllowedInside: (p) => known.has(botHomeId(home, p) ?? "") });
  for (const cwd of ["/", root, home, bots, join(home, "other"), join(bots, "b2"), link]) {
    await expect(sm.start("fake", cwd)).rejects.toMatchObject({ code: "bad_cwd" });
  }
  await sm.start("fake", join(bots, "b1"));
  await sm.start("fake", join(bots, "b1", "sub"));
  const plain = boot(newHome(), new FakeAdapter(), { forbiddenRoots: [home] }).sm;
  await expect(plain.start("fake", join(bots, "b1"))).rejects.toMatchObject({ code: "bad_cwd" });
});

test("wake re-checks the stored cwd against its current realpath", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cw-")));
  const home = join(root, "home"), proj = join(root, "proj");
  mkdirSync(home); mkdirSync(proj);
  const { sm } = boot(newHome(), new FakeAdapter(), { forbiddenRoots: [home] });
  const { sid } = await sm.start("fake", proj);
  await sm.close(sid);
  rmSync(proj, { recursive: true });
  symlinkSync(home, proj);
  await expect(sm.send(sid, "x")).rejects.toMatchObject({ code: "bad_cwd" });
  expect(state(sm, sid)).toBe("dormant");
});

test("start with the resumeId of an archived session unarchives and wakes it", async () => {
  const { reg, sm } = boot(newHome());
  const { sid } = await sm.start("fake", CWD, { resumeId: "fake-arch" });
  await sm.update(sid, { archived: true });
  expect((await sm.start("fake", CWD, { resumeId: "fake-arch" })).sid).toBe(sid);
  expect(reg.session(sid)!.archived).toBe(false);
  expect(state(sm, sid)).toBe("idle");
  expect(reg.sessions().length).toBe(1);
});

test("epoch names the ring: fixed for the process across close/wake, new after a restart", async () => {
  const out: AgentToPhone[] = [];
  const home = newHome();
  const reg = new Registry({ home, debounceMs: 0 });
  const sm = new SessionManager({ adapters: [new FakeAdapter()], broadcast: (m) => out.push(m), registry: reg });
  const { sid } = await sm.start("fake", CWD);
  const e1 = sm.index()[0].epoch;
  expect(e1).toMatch(/^[0-9a-f]{8}$/);
  await sm.send(sid, "hi");
  await turnDone(sm, sid);
  expect((await sm.sync(sid, 0)).epoch).toBe(e1);
  const events = out.filter((m) => m.t === "event");
  expect(events.length).toBeGreaterThan(0);
  expect(events.every((m) => m.t === "event" && m.epoch === e1)).toBe(true);
  await sm.close(sid);
  expect(sm.index()[0]).toMatchObject({ state: "dormant", epoch: e1 });
  expect((await sm.sync(sid, 0)).epoch).toBe(e1); // the ring already has everything: reading does not respawn the harness
  expect(state(sm, sid)).toBe("dormant");
  await sm.send(sid, "again");
  expect(sm.index()[0].epoch).toBe(e1);
  const { sm: sm2 } = await restart({ reg, sm }, home);
  const e2 = sm2.index()[0].epoch;
  expect(e2).toMatch(/^[0-9a-f]{8}$/);
  expect(e2).not.toBe(e1);
  await sm2.send(sid, "after restart");
  expect(sm2.index()[0].epoch).toBe(e2);
});

test("the harness is launched in the realpath the cwd check resolved", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rc-")));
  mkdirSync(join(root, "real"));
  symlinkSync(join(root, "real"), join(root, "link"));
  const { adapter, calls } = counting();
  const { reg, sm } = boot(newHome(), adapter);
  const { sid } = await sm.start("fake", join(root, "link"));
  expect(calls[0].cwd).toBe(join(root, "real"));
  expect(reg.session(sid)!.cwd).toBe(join(root, "link"));
  await sm.close(sid);
  await sm.send(sid, "x");
  expect(calls[1].cwd).toBe(join(root, "real"));
});

test("close during an in-flight wake waits for it, then goes dormant", async () => {
  const home = newHome();
  const first = boot(home);
  const { sid } = await first.sm.start("fake", CWD);
  const { adapter, calls } = counting();
  const { sm } = await restart(first, home, adapter);
  const sending = sm.send(sid, "hi");
  await sm.close(sid);
  await sending;
  expect(calls.length).toBe(1);
  expect(state(sm, sid)).toBe("dormant");
});

test("close returns the session to dormant without a dead event; send wakes it again", async () => {
  const out: AgentToPhone[] = [];
  const sm = new SessionManager({ adapters: [new FakeAdapter()], broadcast: (m) => out.push(m) });
  const { sid } = await sm.start("fake", CWD);
  await sm.close(sid);
  await Bun.sleep(5);
  expect(state(sm, sid)).toBe("dormant");
  expect(out.some((m) => m.t === "event" && m.ev.k === "session_state" && m.ev.state === "dead")).toBe(false);
  await sm.close(sid); // already dormant: no-op
  await sm.send(sid, "again");
  await turnDone(sm, sid);
  expect(await evs(sm, sid)).toContainEqual({ k: "text", text: "echo: again" });
  await expect(sm.close("nope")).rejects.toMatchObject({ code: "no_session" });
});

test("idle sessions go back to dormant after idleMs; busy ones stay", async () => {
  // a harness whose turns never end: the session stays running
  const stuck: HarnessAdapter = {
    name: "stuck", available: async () => true, listSessions: async () => [],
    start: async (): Promise<HarnessSession> => {
      const q = new AsyncQueue<HarnessEvent>();
      return { resumeId: Promise.resolve("st"), events: q, send() {}, interrupt: async () => {}, respondApproval() {}, close: async () => q.end() };
    },
  };
  const reg = new Registry({ home: newHome(), debounceMs: 0 });
  const sm = new SessionManager({ adapters: [new FakeAdapter(), stuck], broadcast: () => {}, registry: reg, idleMs: 40 });
  const a = (await sm.start("fake", CWD)).sid;
  const b = (await sm.start("fake", CWD)).sid;
  const c = (await sm.start("stuck", CWD)).sid;
  await sm.send(b, "approve ls");
  await sm.send(c, "work forever");
  await Bun.sleep(200);
  expect(state(sm, a)).toBe("dormant");
  expect(state(sm, b)).toBe("waiting_approval");
  expect(state(sm, c)).toBe("running");
  await sm.closeAll();
});

test("the idle reaper leaves native scheduled work alone until the harness releases it", async () => {
  const adapter = new FakeAdapter(), start = adapter.start.bind(adapter);
  let hasWork = true;
  adapter.start = async opts => Object.defineProperty(await start(opts), "keepAliveWhileIdle", { get: () => hasWork });
  const { sm } = boot(newHome(), adapter, { idleMs: 20 });
  try {
    const { sid } = await sm.start("fake", CWD);
    await Bun.sleep(100);
    expect(state(sm, sid)).toBe("idle");
    hasWork = false;
    for (let i = 0; i < 50 && state(sm, sid) === "idle"; i++) await Bun.sleep(10);
    expect(state(sm, sid)).toBe("dormant");
  } finally { await sm.closeAll(); }
});

test("a cold paged sync keeps even multi-turn replay out of live broadcasts", async () => {
  const reg = new Registry({ home: newHome(), debounceMs: 0 });
  reg.upsertSession({ id: "s", harness: "h", cwd: CWD, title: "t", resumeId: "r", createdAt: 1, updatedAt: 1 });
  const q = new AsyncQueue<HarnessEvent>();
  for (let i = 0; i < 80; i++) {
    q.push({ k: "text", text: String(i) });
    q.push({ k: "turn_end", status: "completed" });
  }
  const adapter: HarnessAdapter = {
    name: "h", available: async () => true, listSessions: async () => [],
    start: async () => ({ resumeId: Promise.resolve("r"), events: q, send() {}, interrupt: async () => {}, respondApproval() {}, close: async () => q.end() }),
  };
  const broadcast: AgentToPhone[] = [];
  const sm = new SessionManager({ adapters: [adapter], broadcast: (m) => broadcast.push(m), registry: reg });
  try {
    const page = await sm.sync("s", 0, undefined, { limit: 10 });
    expect(page.events).toHaveLength(10);
    expect(page.hasEarlier).toBe(true);
    expect(broadcast.filter((m) => m.t === "event").map((m) => m.ev.k)).toEqual(["session_state"]);
    await sm.send("s", "live");
    expect(broadcast.some((m) => m.t === "event" && m.ev.k === "user_text" && m.ev.text === "live")).toBe(true);
  } finally { await sm.closeAll(); }
});

test("coalesced replay deltas are flushed before a wake reports idle", async () => {
  const reg = new Registry({ home: newHome(), debounceMs: 0 });
  reg.upsertSession({ id: "s-1", harness: "h", cwd: CWD, title: "t", resumeId: "r1", createdAt: 1, updatedAt: 1 });
  const adapter: HarnessAdapter = {
    name: "h", available: async () => true, listSessions: async () => [],
    start: async (): Promise<HarnessSession> => {
      const q = new AsyncQueue<HarnessEvent>();
      q.push({ k: "text_delta", text: "old reply" });
      return { resumeId: Promise.resolve("r1"), events: q, send() {}, interrupt: async () => {}, respondApproval() {}, close: async () => q.end() };
    },
  };
  const sm = new SessionManager({ adapters: [adapter], broadcast: () => {}, registry: reg, coalesceMs: 10_000 });
  expect((await sm.sync("s-1", 0)).events.map((e) => e.ev)).toEqual([
    { k: "text_delta", text: "old reply" }, { k: "session_state", state: "idle" },
  ]);
});

test("onStateChange fires only when a session's state value changes", async () => {
  let n = 0;
  const { sm } = boot(newHome(), new FakeAdapter(), { onStateChange: () => n++ });
  const { sid } = await sm.start("fake", CWD);
  expect(n).toBe(0);
  await sm.send(sid, "hi");
  await turnDone(sm, sid);
  expect(n).toBe(2); // running, idle
  await sm.close(sid);
  await sm.close(sid);
  expect(n).toBe(3); // dormant, once
});

test("model and approval level survive a restart and reach the harness on wake", async () => {
  const home = newHome();
  const first = boot(home);
  const { sid } = await first.sm.start("fake", CWD, { model: "fake-small" });
  await first.sm.update(sid, { approval: "trust" });
  const { adapter, calls } = counting();
  const { sm } = await restart(first, home, adapter);
  expect(sm.index().find((s) => s.sid === sid)).toMatchObject({ model: "fake-small", approval: "trust", state: "dormant" });
  await sm.send(sid, "hi");
  expect(calls[0]).toMatchObject({ model: "fake-small", approval: "trust" });
});

test("a send and an import during close share one wake after the old harness exits", async () => {
  const adapter = new FakeAdapter(), start = adapter.start.bind(adapter);
  let release!: () => void;
  const closing = new Promise<void>(resolve => { release = resolve; });
  adapter.start = async opts => {
    const s = await start(opts);
    const close = s.close.bind(s);
    s.close = async () => { await closing; await close(); };
    return s;
  };
  const { sm, reg } = boot(newHome(), adapter);
  try {
    const { sid } = await sm.start("fake", CWD);
    const old = sm.close(sid);
    await Bun.sleep(0);
    const send = sm.send(sid, "again"), resume = sm.start("fake", CWD, { resumeId: reg.session(sid)!.resumeId });
    await Bun.sleep(10);
    expect(adapter.started).toHaveLength(1);
    release();
    await Promise.all([old, send, resume]);
    expect(adapter.started).toHaveLength(2);
    await turnDone(sm, sid);
  } finally { release(); await sm.closeAll(); }
});
