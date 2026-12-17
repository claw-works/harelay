import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentToPhone, HarnessEvent } from "@harelay/protocol";
import { FakeAdapter } from "../src/adapters/fake";
import { HarelayError, SessionManager } from "../src/session-manager";

const thrown = (f: () => unknown): unknown => {
  try { f(); } catch (e) { return e; }
  throw new Error("expected a throw");
};

function setup() {
  const out: AgentToPhone[] = [];
  const sm = new SessionManager({ adapters: [new FakeAdapter()], broadcast: (m) => out.push(m) });
  const evs = (sid: string): HarnessEvent[] =>
    out.flatMap((m) => (m.t === "event" && m.sid === sid ? [m.ev] : []));
  const until = async (sid: string, pred: (e: HarnessEvent) => boolean) => {
    for (let i = 0; i < 200 && !evs(sid).some(pred); i++) await Bun.sleep(5);
    expect(evs(sid).some(pred)).toBe(true);
  };
  return { sm, out, evs, until };
}

test("echo turn emits user_text, running, deltas, text, turn_end, idle in order", async () => {
  const { sm, evs, until } = setup();
  const { sid } = await sm.start("fake", tmpdir());
  await sm.send(sid, "hi there");
  await until(sid, (e) => e.k === "session_state" && e.state === "idle");
  expect(evs(sid)).toEqual([
    { k: "user_text", text: "hi there" },
    { k: "session_state", state: "running" },
    { k: "text_delta", text: "echo: hi there" },
    { k: "text", text: "echo: hi there" },
    { k: "turn_end", status: "completed" },
    { k: "session_state", state: "idle" },
  ]);
});

test("approval: pending is visible in sync, resolves, and unknown ids are rejected", async () => {
  const { sm, evs, until } = setup();
  const { sid } = await sm.start("fake", tmpdir());
  await sm.send(sid, "approve ls");
  await until(sid, (e) => e.k === "session_state" && e.state === "waiting_approval");
  const s = await sm.sync(sid, 0);
  expect(s.pendingApprovals).toEqual([{ approvalId: "ap-1", tool: "Bash", input: { command: "ls" }, reason: undefined, kind: "exec", key: "Bash" }]);
  expect(() => sm.approve(sid, "nope", "allow")).toThrow(HarelayError);
  sm.approve(sid, "ap-1", "allow");
  await until(sid, (e) => e.k === "turn_end");
  expect(evs(sid)).toContainEqual({ k: "approval_resolved", approvalId: "ap-1", decision: "allow" });
  expect(evs(sid)).toContainEqual({ k: "tool_result", callId: "call-1", ok: true, output: "ran ls" });
  expect((await sm.sync(sid, 0)).pendingApprovals).toEqual([]);
});

test("sync returns events after lastSeq", async () => {
  const { sm, until } = setup();
  const { sid } = await sm.start("fake", tmpdir());
  await sm.send(sid, "x");
  await until(sid, (e) => e.k === "turn_end");
  const all = (await sm.sync(sid, 0)).events;
  expect(all[0].seq).toBe(1);
  expect((await sm.sync(sid, 2)).events.map((e) => e.seq)).toEqual(all.slice(2).map((e) => e.seq));
});

test("crash marks the session dead and further sends fail", async () => {
  const { sm, evs, until } = setup();
  const { sid } = await sm.start("fake", tmpdir());
  await sm.send(sid, "crash");
  await until(sid, (e) => e.k === "session_state" && e.state === "dead");
  expect(evs(sid)).toContainEqual({ k: "error", message: "fake crash" });
  await expect(sm.send(sid, "again")).rejects.toMatchObject({ code: "session_dead" });
  expect(sm.live().find((l) => l.sid === sid)?.state).toBe("dead");
});

test("start validates harness and cwd", async () => {
  const { sm } = setup();
  await expect(sm.start("nope", tmpdir())).rejects.toMatchObject({ code: "harness_unavailable" });
  await expect(sm.start("fake", "relative/dir")).rejects.toMatchObject({ code: "bad_cwd" });
  await expect(sm.start("fake", "/definitely/not/here")).rejects.toMatchObject({ code: "bad_cwd" });
});

test("live lists sessions with their resumeId", async () => {
  const { sm } = setup();
  const { sid } = await sm.start("fake", tmpdir(), { resumeId: "fake-abc" });
  await Bun.sleep(1);
  expect(sm.live()).toEqual([{
    sid, harness: "fake", cwd: tmpdir(), state: "idle", resumeId: "fake-abc", lastSeq: expect.any(Number),
    title: "[history]", createdAt: expect.any(Number), updatedAt: expect.any(Number), epoch: expect.any(String),
  }]);
  const { sid: sid2 } = await sm.start("fake", tmpdir());
  await sm.send(sid2, "hi");
  await Bun.sleep(100);
  const l = sm.live().find((x) => x.sid === sid2)!;
  expect(l.lastSeq).toBe((await sm.sync(sid2, 0)).events.at(-1)!.seq);
  expect(l.lastSeq).toBeGreaterThan(0);
  expect(await sm.harnesses()).toEqual(["fake"]);
});

test("unknown sid is rejected", async () => {
  const { sm } = setup();
  await expect(sm.send("nope", "x")).rejects.toMatchObject({ code: "no_session" });
});

import type { HarnessAdapter, HarnessSession } from "../src/adapters/types";
import { AsyncQueue } from "../src/util/async-queue";

test("broadcast failure never kills the session", async () => {
  const out: AgentToPhone[] = [];
  let thrownOnce = false;
  const sm = new SessionManager({ adapters: [new FakeAdapter()], broadcast: (m) => {
    if (!thrownOnce && m.t === "event" && m.ev.k === "text_delta") { thrownOnce = true; throw new Error("ws down"); }
    out.push(m);
  } });
  const { sid } = await sm.start("fake", tmpdir());
  await sm.send(sid, "hi");
  for (let i = 0; i < 200 && sm.live()[0].state !== "idle"; i++) await Bun.sleep(5);
  expect(sm.live()[0].state).toBe("idle");
  const evs = (await sm.sync(sid, 0)).events.map((e) => e.ev);
  expect(evs).toContainEqual({ k: "text", text: "echo: hi" });
  expect(evs).not.toContainEqual({ k: "session_state", state: "dead" });
});

test("send while busy is rejected and approval survives", async () => {
  const { sm, until } = setup();
  const { sid } = await sm.start("fake", tmpdir());
  await sm.send(sid, "approve ls");
  await until(sid, (e) => e.k === "session_state" && e.state === "waiting_approval");
  await expect(sm.send(sid, "x")).rejects.toMatchObject({ code: "busy" });
  expect((await sm.sync(sid, 0)).pendingApprovals.length).toBe(1);
  sm.approve(sid, "ap-1", "allow");
  await until(sid, (e) => e.k === "turn_end");
});

test("adapter send throwing becomes a failed turn", async () => {
  const q = new AsyncQueue<HarnessEvent>();
  const bad: HarnessAdapter = {
    name: "bad", available: async () => true, listSessions: async () => [],
    start: async (): Promise<HarnessSession> => ({
      resumeId: Promise.resolve("r"), events: q,
      send() { throw new Error("pipe closed"); },
      interrupt: async () => {}, respondApproval() {}, close: async () => q.end(),
    }),
  };
  const out: AgentToPhone[] = [];
  const sm = new SessionManager({ adapters: [bad], broadcast: (m) => out.push(m) });
  const { sid } = await sm.start("bad", tmpdir());
  await sm.send(sid, "x");
  const evs = (await sm.sync(sid, 0)).events.map((e) => e.ev);
  expect(evs).toContainEqual({ k: "turn_end", status: "failed", error: "pipe closed" });
  expect(sm.live()[0].state).toBe("idle");
});

test("sync byte budget keeps newest contiguous events and flags truncation", async () => {
  const sm = new SessionManager({ adapters: [new FakeAdapter()], broadcast: () => {}, bufferSize: 10 });
  const { sid } = await sm.start("fake", tmpdir());
  await sm.send(sid, "x".repeat(60));
  for (let i = 0; i < 200 && sm.live()[0].state !== "idle"; i++) await Bun.sleep(5);
  const all = (await sm.sync(sid, 0)).events;
  const r = await sm.sync(sid, 0, 450);
  expect(r.truncated).toBe(true);
  expect(r.events.length).toBeGreaterThan(0);
  expect(r.events.length).toBeLessThan(all.length);
  expect(r.events.at(-1)!.seq).toBe(all.at(-1)!.seq);
  r.events.forEach((e, i) => i && expect(e.seq).toBe(r.events[i - 1].seq + 1));
});

test("input validation", async () => {
  const { sm, until } = setup();
  await expect(sm.start("fake", tmpdir(), { resumeId: "" })).rejects.toMatchObject({ code: "bad_request" });
  await expect(sm.start("fake", tmpdir(), { resumeId: "a".repeat(257) })).rejects.toMatchObject({ code: "bad_request" });
  await expect(sm.start("fake", tmpdir(), { resumeId: 5 as any })).rejects.toMatchObject({ code: "bad_request" });
  const { sid } = await sm.start("fake", tmpdir());
  await sm.send(sid, "approve ls");
  await until(sid, (e) => e.k === "approval_request");
  expect(thrown(() => sm.approve(sid, 1 as any, "allow"))).toMatchObject({ code: "bad_request" });
  expect(thrown(() => sm.approve(sid, "ap-1", "allow", 1 as any))).toMatchObject({ code: "bad_request" });
});

test("approve failure in adapter keeps approval pending", async () => {
  const q = new AsyncQueue<HarnessEvent>();
  const adapter: HarnessAdapter = {
    name: "t", available: async () => true, listSessions: async () => [],
    start: async (): Promise<HarnessSession> => ({
      resumeId: Promise.resolve("r"), events: q,
      send() { q.push({ k: "approval_request", approvalId: "a1", tool: "T", input: {}, kind: "other", key: "T" }); },
      interrupt: async () => {}, respondApproval() { throw new Error("gone"); }, close: async () => q.end(),
    }),
  };
  const sm = new SessionManager({ adapters: [adapter], broadcast: () => {} });
  const { sid } = await sm.start("t", tmpdir());
  await sm.send(sid, "go");
  await Bun.sleep(20);
  expect(() => sm.approve(sid, "a1", "allow")).toThrow("gone");
  expect((await sm.sync(sid, 0)).pendingApprovals.length).toBe(1);
});

test("resuming a dead session keeps its sid", async () => {
  const { sm, until } = setup();
  const { sid } = await sm.start("fake", tmpdir(), { resumeId: "fake-r1" });
  await sm.send(sid, "crash");
  await until(sid, (e) => e.k === "session_state" && e.state === "dead");
  const { sid: sid2 } = await sm.start("fake", tmpdir(), { resumeId: "fake-r1" });
  expect(sid2).toBe(sid);
  expect(sm.live().map((l) => [l.sid, l.state])).toEqual([[sid, "idle"]]);
});

test("deny path yields failed tool_result", async () => {
  const { sm, evs, until } = setup();
  const { sid } = await sm.start("fake", tmpdir());
  await sm.send(sid, "approve rm");
  await until(sid, (e) => e.k === "approval_request");
  sm.approve(sid, "ap-1", "deny");
  await until(sid, (e) => e.k === "turn_end");
  expect(evs(sid)).toContainEqual({ k: "tool_result", callId: "call-1", ok: false, output: "denied" });
});

test("interrupt while waiting approval", async () => {
  const { sm, evs, until } = setup();
  const { sid } = await sm.start("fake", tmpdir());
  await sm.send(sid, "approve ls");
  await until(sid, (e) => e.k === "session_state" && e.state === "waiting_approval");
  await sm.interrupt(sid);
  await until(sid, (e) => e.k === "turn_end");
  await until(sid, (e) => e.k === "session_state" && e.state === "idle");
  expect(evs(sid)).toContainEqual({ k: "turn_end", status: "interrupted" });
  expect(thrown(() => sm.approve(sid, "ap-1", "allow"))).toMatchObject({ code: "no_approval" });
});

test("close keeps the session as dormant; closing an unknown sid fails", async () => {
  const { sm } = setup();
  const { sid } = await sm.start("fake", tmpdir());
  await sm.close(sid);
  expect(sm.live().map((l) => [l.sid, l.state])).toEqual([[sid, "dormant"]]);
  await expect(sm.interrupt(sid)).rejects.toMatchObject({ code: "session_dead" });
  await expect(sm.close("nope")).rejects.toMatchObject({ code: "no_session" });
});

test("approve/send on dead session -> session_dead", async () => {
  const { sm, until } = setup();
  const { sid } = await sm.start("fake", tmpdir());
  await sm.send(sid, "crash");
  await until(sid, (e) => e.k === "session_state" && e.state === "dead");
  expect(thrown(() => sm.approve(sid, "x", "allow"))).toMatchObject({ code: "session_dead" });
  await expect(sm.send(sid, "x")).rejects.toMatchObject({ code: "session_dead" });
});

test("sync reports truncation with small bufferSize", async () => {
  const sm = new SessionManager({ adapters: [new FakeAdapter()], broadcast: () => {}, bufferSize: 3 });
  const { sid } = await sm.start("fake", tmpdir());
  await sm.send(sid, "a b c");
  for (let i = 0; i < 200 && sm.live()[0].state !== "idle"; i++) await Bun.sleep(5);
  const r = await sm.sync(sid, 0);
  expect(r.truncated).toBe(true);
  expect(r.events.length).toBe(3);
});

function scripted(events: (send: string) => HarnessEvent[]): HarnessAdapter {
  const q = new AsyncQueue<HarnessEvent>();
  return {
    name: "s", available: async () => true, listSessions: async () => [],
    start: async (): Promise<HarnessSession> => ({
      resumeId: Promise.resolve("r"), events: q,
      send(t) { for (const e of events(t)) q.push(e); },
      interrupt: async () => {}, respondApproval() {}, close: async () => q.end(),
    }),
  };
}

test("oversized approval_request is clamped in pending and broadcast", async () => {
  const out: AgentToPhone[] = [];
  const sm = new SessionManager({ adapters: [scripted(() => [
    { k: "approval_request", approvalId: "a", tool: "T", input: { c: "x".repeat(2_000_000) }, reason: "y".repeat(1_000_000), kind: "other", key: "T" },
  ])], broadcast: (m) => out.push(m) });
  const { sid } = await sm.start("s", tmpdir());
  await sm.send(sid, "go");
  await Bun.sleep(20);
  expect(JSON.stringify((await sm.sync(sid, 0)).pendingApprovals).length).toBeLessThan(32768);
  const ap = out.find((m) => m.t === "event" && m.ev.k === "approval_request")!;
  expect(JSON.stringify(ap).length).toBeLessThan(32768);
});

test("sync budget counts UTF-8 bytes including pending", async () => {
  const sm = new SessionManager({ adapters: [scripted(() => Array.from({ length: 80 }, () => ({ k: "text", text: "汉".repeat(3000) }) as HarnessEvent))], broadcast: () => {}, bufferSize: 100 });
  const { sid } = await sm.start("s", tmpdir());
  await sm.send(sid, "go");
  await Bun.sleep(30);
  const r = await sm.sync(sid, 0);
  const bytes = Buffer.byteLength(JSON.stringify(r.events)) + Buffer.byteLength(JSON.stringify(r.pendingApprovals));
  expect(bytes).toBeLessThanOrEqual(512 * 1024);
  expect(r.truncated).toBe(true);
});

test("unserializable input does not kill the session", async () => {
  const out: AgentToPhone[] = [];
  const sm = new SessionManager({ adapters: [scripted(() => [{ k: "tool_call", callId: "c", tool: "T", input: { n: 10n } }])], broadcast: (m) => out.push(m) });
  const { sid } = await sm.start("s", tmpdir());
  await sm.send(sid, "go");
  await Bun.sleep(20);
  expect(sm.live()[0].state).toBe("running");
  expect((await sm.sync(sid, 0)).events.map((e) => e.ev)).toContainEqual({ k: "tool_call", callId: "c", tool: "T", input: { truncated: true, preview: "[unserializable]" } });
});

test("text deltas are coalesced and flushed before the next non-delta event", async () => {
  const { sm, evs, until } = setup();
  const { sid } = await sm.start("fake", tmpdir());
  await sm.send(sid, Array.from({ length: 300 }, (_, i) => `w${i}`).join(" "));
  await until(sid, (e) => e.k === "turn_end");
  const deltas = evs(sid).filter((e) => e.k === "text_delta");
  expect(deltas.length).toBeLessThan(5);
  const full = evs(sid).find((e) => e.k === "text") as { text: string };
  expect(deltas.map((e) => (e as { text: string }).text).join("")).toBe(full.text);
  expect(evs(sid).findIndex((e) => e.k === "text")).toBeGreaterThan(evs(sid).findLastIndex((e) => e.k === "text_delta"));
});

test("a lone delta is flushed after coalesceMs", async () => {
  const out: AgentToPhone[] = [];
  const sm = new SessionManager({ adapters: [scripted(() => [{ k: "text_delta", text: "a" }])], broadcast: (m) => out.push(m), coalesceMs: 20 });
  const { sid } = await sm.start("s", tmpdir());
  await sm.send(sid, "go");
  await Bun.sleep(5);
  expect(out.some((m) => m.t === "event" && m.ev.k === "text_delta")).toBe(false);
  await Bun.sleep(60);
  expect(out.some((m) => m.t === "event" && m.ev.k === "text_delta")).toBe(true);
});

test("sync bounds pending approvals without mutating the stored ones", async () => {
  const sm = new SessionManager({ adapters: [scripted(() => Array.from({ length: 15 }, (_, i) => ({
    k: "approval_request", approvalId: `a${i}`, tool: "T", input: { c: '"'.repeat(20000) },
  }) as HarnessEvent))], broadcast: () => {} });
  const { sid } = await sm.start("s", tmpdir());
  await sm.send(sid, "go");
  await Bun.sleep(30);
  const r = await sm.sync(sid, 0);
  expect(Buffer.byteLength(JSON.stringify(r))).toBeLessThan(600 * 1024);
  expect(Buffer.byteLength(JSON.stringify(r.pendingApprovals))).toBeLessThanOrEqual(256 * 1024);
  expect(r.pendingApprovals.length).toBe(15);
  expect((r.pendingApprovals[0].input as any).truncated).toBe(true);
  expect((r.pendingApprovals[0].input as any).preview.length).toBeLessThanOrEqual(1024);
  expect((await sm.sync(sid, 0, 100 * 1024 * 1024)).pendingApprovals[0].input).toMatchObject({ truncated: true });
  expect((((await sm.sync(sid, 0, 100 * 1024 * 1024)).pendingApprovals[0].input) as any).preview.length).toBeGreaterThan(1024);
});

test("start with a resumeId already running returns the live sid", async () => {
  const { sm } = setup();
  const a = await sm.start("fake", tmpdir(), { resumeId: "fake-same" });
  const b = await sm.start("fake", tmpdir(), { resumeId: "fake-same" });
  expect(b.sid).toBe(a.sid);
  expect(sm.live().length).toBe(1);
});

test("interrupt on an idle session is a no-op", async () => {
  const { sm, evs } = setup();
  const { sid } = await sm.start("fake", tmpdir());
  await sm.interrupt(sid);
  await Bun.sleep(10);
  expect(evs(sid)).toEqual([]);
});

test("concurrent starts with the same resumeId start the harness once", async () => {
  const inner = new FakeAdapter();
  let calls = 0;
  const counting: HarnessAdapter = {
    name: "fake", available: () => inner.available(), listSessions: () => inner.listSessions(),
    start: async (o) => { calls++; await Bun.sleep(10); return inner.start(o); },
  };
  const sm = new SessionManager({ adapters: [counting], broadcast: () => {} });
  const [a, b] = await Promise.all([sm.start("fake", tmpdir(), { resumeId: "R" }), sm.start("fake", tmpdir(), { resumeId: "R" })]);
  expect(a.sid).toBe(b.sid);
  expect(calls).toBe(1);
});

test("buffered text is flushed before the error event when the harness fails", async () => {
  const q = new AsyncQueue<HarnessEvent>();
  const adapter: HarnessAdapter = {
    name: "f", available: async () => true, listSessions: async () => [],
    start: async (): Promise<HarnessSession> => ({
      resumeId: Promise.resolve("r"), events: q,
      send() { q.push({ k: "text_delta", text: "partial" }); q.fail(new Error("boom")); },
      interrupt: async () => {}, respondApproval() {}, close: async () => q.end(),
    }),
  };
  const sm = new SessionManager({ adapters: [adapter], broadcast: () => {} });
  const { sid } = await sm.start("f", tmpdir());
  await sm.send(sid, "go");
  await Bun.sleep(30);
  const kinds = (await sm.sync(sid, 0)).events.map((e) => e.ev).filter((e) => e.k !== "user_text" && !(e.k === "session_state" && e.state === "running"));
  expect(kinds).toEqual([
    { k: "text_delta", text: "partial" }, { k: "error", message: "boom" }, { k: "session_state", state: "dead" },
  ]);
});

test("a harness that never starts yields harness_unavailable and its late session is closed", async () => {
  let release!: (s: HarnessSession) => void;
  const late = new Promise<HarnessSession>((r) => (release = r));
  const hang: HarnessAdapter = { name: "h", available: async () => true, listSessions: async () => [], start: () => late };
  const sm = new SessionManager({ adapters: [hang], broadcast: () => {}, timeouts: { startMs: 30, listMs: 30 } });
  await expect(sm.start("h", tmpdir())).rejects.toMatchObject({ code: "harness_unavailable" });
  let closed = false;
  release({ resumeId: Promise.resolve("r"), events: new AsyncQueue<HarnessEvent>(), send() {}, interrupt: async () => {}, respondApproval() {}, close: async () => { closed = true; } });
  await Bun.sleep(10);
  expect(closed).toBe(true);
  expect(sm.live()).toEqual([]);
});

test("listSessions times out", async () => {
  const slow: HarnessAdapter = { name: "slow", available: async () => true, listSessions: () => new Promise(() => {}), start: async () => { throw new Error("x"); } };
  const sm = new SessionManager({ adapters: [slow], broadcast: () => {}, timeouts: { startMs: 30, listMs: 30 } });
  await expect(sm.listSessions("slow")).rejects.toMatchObject({ code: "harness_unavailable" });
});

test("an adapter whose available() never settles does not block the others", async () => {
  const hang: HarnessAdapter = { name: "hang", available: () => new Promise(() => {}), listSessions: async () => [], start: async () => { throw new Error("x"); } };
  const sm = new SessionManager({ adapters: [hang, new FakeAdapter()], broadcast: () => {}, timeouts: { startMs: 30, listMs: 30, availableMs: 30 } });
  const t0 = Date.now();
  expect(await sm.harnesses()).toEqual(["fake"]);
  expect(Date.now() - t0).toBeLessThan(500);
  await expect(sm.start("hang", tmpdir())).rejects.toMatchObject({ code: "harness_unavailable" });
});

test("cwd that contains or is the harelay home is rejected; a sibling is fine", async () => {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), "hl-")));
  const home = join(parent, "home"), sibling = join(parent, "proj");
  mkdirSync(home); mkdirSync(sibling);
  const sm = new SessionManager({ adapters: [new FakeAdapter()], broadcast: () => {}, forbiddenRoots: [home] });
  for (const cwd of [home, parent]) await expect(sm.start("fake", cwd)).rejects.toMatchObject({ code: "bad_cwd" });
  await sm.start("fake", sibling);
  await sm.closeAll();
});

test("resumeId must be a plain identifier", async () => {
  const { sm } = setup();
  for (const id of ["../x", "a/b", "a b", "x".repeat(257)]) await expect(sm.start("fake", tmpdir(), { resumeId: id })).rejects.toMatchObject({ code: "bad_request" });
});

test("per-model effort is validated and simultaneous client updates reach the same session", async () => {
  const fake = new FakeAdapter();
  fake.models = async () => [{ id: "a", name: "A", isDefault: true, efforts: ["low", "max"] }, { id: "b", name: "B" }];
  const sm = new SessionManager({ adapters: [fake], broadcast() {} });
  try {
    const { sid } = await sm.start("fake", tmpdir(), { effort: "low" });
    expect(fake.started.at(-1)?.effort).toBe("low");
    await Promise.all([sm.update(sid, { effort: "max" }), sm.update(sid, { approval: "read" })]);
    expect(fake.configured.at(-1)).toMatchObject({ effort: "max", approval: "read" });
    await expect(sm.update(sid, { model: "b", effort: "max" })).rejects.toMatchObject({ code: "bad_request" });
    expect(sm.index()[0].effort).toBe("max");
    await sm.send(sid, "ask exec Bash");
    for (let i = 0; i < 200 && sm.state(sid) !== "waiting_approval"; i++) await Bun.sleep(5);
    expect(sm.state(sid)).toBe("waiting_approval");
    await sm.update(sid, { effort: "low" });
    expect(sm.index()[0].effort).toBe("low");
    expect(fake.configured.at(-1)?.effort).toBe("max");
    sm.approve(sid, "ap-1", "deny");
    for (let i = 0; i < 200 && sm.state(sid) !== "idle"; i++) await Bun.sleep(5);
    await sm.send(sid, "next");
    expect(fake.configured.at(-1)?.effort).toBe("low");
    for (let i = 0; i < 200 && sm.state(sid) !== "idle"; i++) await Bun.sleep(5);
    await sm.update(sid, { model: "b" });
    expect(fake.configured.at(-1)).toMatchObject({ model: "b", effort: "" });
  } finally { await sm.closeAll(); }
});

test("an outdated harness: idle sessions go dormant and the sender restarts before its turn", async () => {
  class Updated extends FakeAdapter {
    stale = false;
    async outdated() { return this.stale; }
    override async start(opts: Parameters<FakeAdapter["start"]>[0]) { this.stale = false; return super.start(opts); }
  }
  const adapter = new Updated();
  const sm = new SessionManager({ adapters: [adapter], broadcast: () => {} });
  const idle = async () => { for (let i = 0; i < 200 && sm.live().some((l) => l.state === "running"); i++) await Bun.sleep(5); };
  const a = await sm.start("fake", tmpdir()), b = await sm.start("fake", tmpdir());
  await sm.send(a.sid, "one");
  await idle();
  adapter.stale = true;
  await sm.send(a.sid, "two");
  await idle();
  expect(adapter.started.map((o) => o.resumeId).slice(2)).toEqual([expect.stringMatching(/^fake-/)]); // a woke once more
  expect(sm.live().find((l) => l.sid === b.sid)?.state).toBe("dormant");
  const evs = (await sm.sync(a.sid, 0)).events.map((e) => e.ev);
  expect(evs.filter((e) => e.k === "turn_end")).toHaveLength(2);
  expect(evs).not.toContainEqual({ k: "user_text", text: "[history]" }); // the replay is already in the ring
  await sm.send(a.sid, "three"); // no longer outdated: no further restart
  await idle();
  expect(adapter.started).toHaveLength(3);
});
