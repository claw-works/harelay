import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import type { AgentToPhone } from "@harelay/protocol";
import { FakeAdapter } from "../src/adapters/fake";
import { HarelayError, SessionManager } from "../src/session-manager";
import { ControlledFake } from "./controlled-fake";

const RID = "native-1";

function setup(o: { timeoutMs?: number; graceMs?: number } = {}) {
  const out: AgentToPhone[] = [], fake = new ControlledFake();
  const sm = new SessionManager({ adapters: [fake], broadcast: (m) => out.push(m), terminalWait: { pollMs: 5, timeoutMs: o.timeoutMs ?? 60_000 }, interjectGraceMs: o.graceMs ?? 20 });
  const controls = (sid: string) => out.filter((m) => m.t === "control" && m.sid === sid);
  return { sm, fake, out, controls };
}
const until = async (ok: () => boolean, what = "condition") => {
  for (let i = 0; i < 400 && !ok(); i++) await Bun.sleep(5);
  if (!ok()) throw Error(`timed out waiting for ${what}`);
};
const texts = (r: { events: { ev: { k: string; text?: string } }[] }) => r.events.map((e) => e.ev).filter((e) => e.k === "user_text").map((e) => e.text);
const code = async (p: Promise<unknown>) => p.then(() => "ok", (e) => (e instanceof HarelayError ? e.code : String(e)));

test("a session a live terminal drives opens read-only: no harness start, history from the native transcript", async () => {
  const { sm, fake } = setup();
  const { sid } = await sm.start("fake", tmpdir(), { resumeId: RID });
  expect(fake.started).toHaveLength(0);
  expect(sm.state(sid)).toBe("dormant");
  const r = await sm.sync(sid, 0);
  expect(fake.started).toHaveLength(0); // sync must not wake it
  expect(r.readOnly).toEqual({ pid: 4242, by: "terminal", entrypoint: "cli" });
  expect(r.events.map((e) => e.ev)).toEqual(fake.history);
  // the epoch the index reports: older web clients reset a view whose epoch differs from the index's
  expect(r.epoch).toBe(sm.index().find((s) => s.sid === sid)!.epoch);
  expect(sm.index().find((s) => s.sid === sid)!.lastSeq).toBe(fake.history.length);
  expect((await sm.sync(sid, 0)).epoch).toBe(r.epoch);
  // the same record on a second "续接"
  expect((await sm.start("fake", tmpdir(), { resumeId: RID })).sid).toBe(sid);
  expect(fake.started).toHaveLength(0);
});

test("send to an idle terminal-driven session takes it over: one notice, the lease flips, the message is delivered", async () => {
  const { sm, fake, controls } = setup();
  const { sid } = await sm.start("fake", tmpdir(), { resumeId: RID });
  const ro = await sm.sync(sid, 0);
  await sm.send(sid, "hi");
  expect(fake.held).toBe(true);
  expect(fake.notices).toHaveLength(1);
  expect(fake.notices[0]).toContain("接管");
  expect(fake.started).toEqual([expect.objectContaining({ resumeId: RID })]);
  expect(controls(sid).at(-1)).toEqual({ t: "control", sid, leased: true });
  await until(() => sm.state(sid) === "idle", "turn end");
  const r = await sm.sync(sid, 0);
  expect(r.epoch).not.toBe(ro.epoch); // the source changed: every client reloads
  expect(r.leased).toBe(true);
  expect(texts(r)).toEqual(["[history]", "hi"]);
  await sm.send(sid, "again");
  expect(fake.notices).toHaveLength(1);
});

test("an undelivered takeover notice fails the send read_only and leaves the lease alone", async () => {
  const { sm, fake } = setup();
  const { sid } = await sm.start("fake", tmpdir(), { resumeId: RID });
  fake.noticeError = "socket gone";
  const e = await sm.send(sid, "hi").catch((x) => x);
  expect(e).toBeInstanceOf(HarelayError);
  expect(e.code).toBe("read_only");
  expect(e.message).toContain("socket gone");
  expect(fake.held).toBe(false);
  expect(fake.started).toHaveLength(0);
  expect((await sm.sync(sid, 0)).readOnly).toMatchObject({ pid: 4242 });
});

test("a send while the terminal is mid-turn waits (queued notice, broadcast) and runs once that turn ends", async () => {
  const { sm, fake, controls } = setup();
  const { sid } = await sm.start("fake", tmpdir(), { resumeId: RID });
  fake.busy = true;
  let done = false;
  const sent = sm.send(sid, "first").then(() => (done = true));
  await until(() => controls(sid).some((m) => m.t === "control" && !!m.waitingForTerminal), "queued broadcast");
  expect(controls(sid).at(-1)).toMatchObject({ readOnly: { pid: 4242 }, waitingForTerminal: { since: expect.any(Number) } });
  expect((await sm.sync(sid, 0)).waitingForTerminal).toBeDefined();
  await Bun.sleep(30);
  expect(done).toBe(false);
  expect(fake.held).toBe(false); // the lease waits for the turn too
  expect(fake.started).toHaveLength(0);
  expect(fake.notices).toHaveLength(1);
  expect(fake.notices[0]).toContain("排队");
  fake.busy = false;
  await sent;
  expect(fake.held).toBe(true);
  expect(fake.notices).toHaveLength(1); // warned once; taking over sends nothing more
  expect(controls(sid).at(-1)).toEqual({ t: "control", sid, leased: true });
  await until(() => sm.state(sid) === "idle", "turn end");
  expect(texts(await sm.sync(sid, 0))).toEqual(["[history]", "first"]);
});

test("queued sends keep their submit order behind the terminal's turn", async () => {
  const { sm, fake } = setup();
  const { sid } = await sm.start("fake", tmpdir(), { resumeId: RID });
  fake.busy = true;
  const first = sm.send(sid, "approve one"); // holds its turn open on an approval
  await Bun.sleep(10);
  const second = sm.send(sid, "two").catch((e) => e.code);
  await Bun.sleep(20);
  fake.busy = false;
  await first;
  expect(await second).toBe("busy"); // behind the first turn (the durable queue retries it then)
  expect(texts(await sm.sync(sid, 0))).toEqual(["[history]", "approve one"]);
  expect(fake.notices).toHaveLength(1);
});

test("a terminal still busy past the cap is announced; the message keeps waiting and runs later", async () => {
  const { sm, fake, controls } = setup({ timeoutMs: 20 });
  const { sid } = await sm.start("fake", tmpdir(), { resumeId: RID });
  fake.busy = true;
  const sent = sm.send(sid, "late");
  await until(() => controls(sid).some((m) => m.t === "control" && !!m.waitingForTerminal?.stillBusy), "still busy");
  expect(fake.held).toBe(false);
  expect(fake.started).toHaveLength(0);
  expect((await sm.sync(sid, 0)).waitingForTerminal).toMatchObject({ stillBusy: true });
  fake.busy = false;
  await sent;
  expect(fake.held).toBe(true);
});

test("force takes control from a busy terminal at once (it is not interrupted) and delivers", async () => {
  const { sm, fake } = setup();
  const { sid } = await sm.start("fake", tmpdir(), { resumeId: RID });
  fake.busy = true;
  await sm.send(sid, "now", [], undefined, { force: true });
  expect(fake.held).toBe(true);
  expect(fake.notices).toHaveLength(1);
  expect(fake.notices[0]).toContain("接管");
  expect(fake.started).toHaveLength(1);
});

test("强制接管 (takeover) while a send waits lets that send through; interrupt cancels a waiting send", async () => {
  const { sm, fake, controls } = setup();
  const { sid } = await sm.start("fake", tmpdir(), { resumeId: RID });
  fake.busy = true;
  const sent = sm.send(sid, "queued");
  await until(() => controls(sid).some((m) => m.t === "control" && !!m.waitingForTerminal), "queued");
  await sm.takeover(sid);
  await sent;
  expect(fake.held).toBe(true);
  await until(() => sm.state(sid) === "idle", "turn end");
  expect(texts(await sm.sync(sid, 0))).toContain("queued");

  const other = setup();
  const s2 = (await other.sm.start("fake", tmpdir(), { resumeId: RID })).sid;
  other.fake.busy = true;
  const waiting = other.sm.send(s2, "never").catch((e) => e.code);
  await until(() => other.controls(s2).some((m) => m.t === "control" && !!m.waitingForTerminal), "queued");
  await other.sm.interrupt(s2);
  expect(await waiting).toBe("bad_request");
  expect(other.fake.held).toBe(false);
  expect(other.fake.started).toHaveLength(0);
  await until(() => !(other.controls(s2).at(-1) as any).waitingForTerminal, "queue cleared broadcast");
  expect(other.controls(s2).at(-1)).toEqual({ t: "control", sid: s2, readOnly: { pid: 4242, by: "terminal", entrypoint: "cli" } });
});

test("while the terminal drives it, new transcript lines are pushed live to clients under the index epoch", async () => {
  const { sm, fake, out } = setup();
  const { sid } = await sm.start("fake", tmpdir(), { resumeId: RID });
  const r = await sm.sync(sid, 0);
  fake.write({ k: "user_text", text: "typed in terminal" }, { k: "text", text: "terminal answer" });
  const evs = out.filter((m) => m.t === "event" && m.sid === sid) as Extract<AgentToPhone, { t: "event" }>[];
  expect(evs.map((m) => [m.seq, m.ev, m.epoch])).toEqual([
    [3, { k: "user_text", text: "typed in terminal" }, r.epoch],
    [4, { k: "text", text: "terminal answer" }, r.epoch],
  ]);
  expect(sm.index().find((s) => s.sid === sid)!.lastSeq).toBe(4);
  const again = await sm.sync(sid, 2);
  expect(again.events.map((e) => e.seq)).toEqual([3, 4]);
  expect(fake.historyReads).toHaveLength(0); // the follower's history, not a re-read per sync
});

test("a human typing into the terminal while harelay is idle hands control back: dormant, read-only, broadcast", async () => {
  const { sm, fake, controls } = setup();
  const { sid } = await sm.start("fake", tmpdir(), { resumeId: RID });
  await sm.send(sid, "hi");
  await until(() => sm.state(sid) === "idle", "turn end");
  expect(fake.live().map((f) => f.history)).toEqual([false]); // watching for a human only
  fake.humanTypes("my turn");
  await until(() => sm.state(sid) === "dormant" && !fake.held, "takeback");
  await until(() => !!(controls(sid).at(-1) as any)?.readOnly, "read-only broadcast");
  expect(controls(sid).at(-1)).toEqual({ t: "control", sid, readOnly: { pid: 4242, by: "terminal", entrypoint: "cli" } });
  const r = await sm.sync(sid, 0);
  expect(r.readOnly).toBeDefined();
  expect(texts(r)).toContain("my turn");
  expect(fake.notices).toHaveLength(1); // no notice to the terminal: the human is there
});

test("a human typing into the terminal mid-way through harelay's turn: the turn finishes, then harelay goes dormant", async () => {
  const { sm, fake, controls } = setup();
  const { sid } = await sm.start("fake", tmpdir(), { resumeId: RID });
  await sm.send(sid, "approve ls");
  await until(() => sm.state(sid) === "waiting_approval", "approval");
  fake.humanTypes("stop, I'm here");
  await Bun.sleep(30);
  expect(sm.state(sid)).toBe("waiting_approval"); // never cut short
  expect(fake.held).toBe(true);
  const ap = (await sm.sync(sid, 0)).pendingApprovals[0];
  sm.approve(sid, ap.approvalId, "allow");
  await until(() => sm.state(sid) === "dormant" && !fake.held, "dormant after turn_end");
  await until(() => !!(controls(sid).at(-1) as any)?.readOnly, "read-only broadcast");
  // a web send now waits for (or takes over from) the terminal again: last one to type wins
  await sm.send(sid, "web again");
  expect(fake.held).toBe(true);
});

test("a dead terminal leaves the session free: it starts and syncs as usual", async () => {
  const { sm, fake } = setup();
  fake.foreign = undefined;
  const { sid } = await sm.start("fake", tmpdir(), { resumeId: RID });
  expect(fake.started).toHaveLength(1);
  expect((await sm.sync(sid, 0)).readOnly).toBeUndefined();
  await sm.send(sid, "hi");
});

test("takeover notifies the terminal once, wakes harelay's harness and tells clients; repeating it is a no-op", async () => {
  const { sm, fake, controls } = setup();
  const { sid } = await sm.start("fake", tmpdir(), { resumeId: RID });
  await sm.sync(sid, 0);
  await sm.takeover(sid);
  expect(fake.notices).toHaveLength(1);
  expect(fake.notices[0]).toContain(`会话 ${sid}`);
  expect(fake.notices[0]).toContain("只读");
  expect(fake.started).toEqual([expect.objectContaining({ resumeId: RID })]);
  expect(sm.state(sid)).toBe("idle");
  expect(controls(sid).at(-1)).toEqual({ t: "control", sid, leased: true });
  const r = await sm.sync(sid, 0);
  expect(r.readOnly).toBeUndefined();
  expect(r.leased).toBe(true);
  await sm.takeover(sid);
  expect(fake.notices).toHaveLength(1);
  expect(fake.started).toHaveLength(1);
  await sm.send(sid, "hi");
});

test("when the terminal takes the lease back from a shell, the next send says so and takes it over again", async () => {
  const { sm, fake, controls } = setup();
  const { sid } = await sm.start("fake", tmpdir(), { resumeId: RID });
  await sm.takeover(sid);
  fake.held = false; // `harelay lease take` in the terminal
  expect((await sm.sync(sid, 0)).readOnly).toMatchObject({ pid: 4242 });
  expect(controls(sid).at(-1)).toEqual({ t: "control", sid, readOnly: { pid: 4242, by: "terminal", entrypoint: "cli" } });
  await sm.send(sid, "hi");
  expect(fake.held).toBe(true);
  expect(fake.notices).toHaveLength(2);
});

test("handback tells the terminal, puts harelay's harness to sleep and the view back to read-only; twice is a no-op", async () => {
  const { sm, fake, controls } = setup();
  const { sid } = await sm.start("fake", tmpdir(), { resumeId: RID });
  await sm.takeover(sid);
  await sm.handback(sid);
  expect(sm.state(sid)).toBe("dormant");
  expect(fake.held).toBe(false);
  expect(fake.notices).toHaveLength(2);
  expect(fake.notices[1]).toContain("交还");
  expect(controls(sid).at(-1)).toMatchObject({ t: "control", sid, readOnly: { pid: 4242 } });
  expect((await sm.sync(sid, 0)).readOnly).toMatchObject({ pid: 4242 });
  await sm.handback(sid);
  expect(fake.notices).toHaveLength(2);
});

test("a harness without control leases can't be taken over and is never read-only", async () => {
  const plain = new SessionManager({ adapters: [new FakeAdapter()], broadcast: () => {} });
  const { sid } = await plain.start("fake", tmpdir(), { resumeId: RID });
  expect(await code(plain.takeover(sid))).toBe("bad_request");
  expect((await plain.sync(sid, 0)).readOnly).toBeUndefined();
});

test("a lease changed from a shell (harelay lease takeover / handback) is followed on the next send and sync", async () => {
  const { sm, fake, controls } = setup();
  const { sid } = await sm.start("fake", tmpdir(), { resumeId: RID });
  expect((await sm.sync(sid, 0)).readOnly).toBeDefined();
  fake.held = true; // `harelay lease takeover`
  await sm.send(sid, "hi");
  expect(fake.started).toHaveLength(1);
  expect(controls(sid).at(-1)).toEqual({ t: "control", sid, leased: true });
  for (let i = 0; i < 100 && sm.state(sid) !== "idle"; i++) await Bun.sleep(5);

  fake.held = false; // `harelay lease handback`
  const ro = await sm.sync(sid, 0);
  expect(ro.readOnly).toMatchObject({ pid: 4242 });
  expect(sm.state(sid)).toBe("dormant"); // our idle harness went to sleep

  fake.held = true; // taken over again: the ring that missed the terminal's turns is dropped
  const before = (await sm.sync(sid, 0)).epoch;
  await sm.send(sid, "again");
  expect(fake.started).toHaveLength(2);
  const r = await sm.sync(sid, 0);
  expect(r.epoch).toBe(before);
  expect(r.events.map((e) => e.ev)).toContainEqual({ k: "user_text", text: "[history]" }); // replayed from the transcript
  expect(r.events.map((e) => e.ev)).not.toContainEqual({ k: "user_text", text: "hi" });
});

// Background work in the terminal: background tasks never block; subagents make a web send interject.

test("background tasks only (no subagent): a web send takes over at once, as for an idle terminal, and keeps the lease", async () => {
  const { sm, fake } = setup();
  const { sid } = await sm.start("fake", tmpdir(), { resumeId: RID });
  // the adapter reports false for a terminal whose only background work is background Bash / Monitor
  await sm.send(sid, "hi");
  expect(fake.notices).toHaveLength(1);
  expect(fake.notices[0]).toContain("后台任务");
  expect(fake.notices[0]).toContain("只读汇报");
  await until(() => sm.state(sid) === "idle", "turn end");
  await Bun.sleep(60);
  expect(fake.held).toBe(true); // no handback
});

/** The web messages harelay ran, as pushed live to clients. */
const sent = (out: AgentToPhone[], sid: string) => out.flatMap((m) => (m.t === "event" && m.sid === sid && m.ev.k === "user_text" ? [m.ev.text] : []));

test("main turn idle, subagent running: the send interjects, runs, then hands back by itself with notices", async () => {
  const { sm, fake, controls, out } = setup();
  const { sid } = await sm.start("fake", tmpdir(), { resumeId: RID });
  fake.subagent = true;
  await sm.send(sid, "approve ls"); // no wait
  expect(fake.held).toBe(true);
  expect(fake.notices).toEqual([expect.stringContaining("插播")]);
  expect(fake.notices[0]).toContain("自动交还");
  expect(fake.notices[0]).not.toMatch(/不要|停止/); // informational only: the subagents are not restricted
  expect(controls(sid).at(-1)).toEqual({ t: "control", sid, leased: true, interjecting: true });
  expect((await sm.sync(sid, 0)).interjecting).toBe(true);
  await until(() => sm.state(sid) === "waiting_approval", "approval");
  await Bun.sleep(40);
  expect(fake.held).toBe(true); // the web turn is never cut short
  const ap = (await sm.sync(sid, 0)).pendingApprovals[0];
  sm.approve(sid, ap.approvalId, "allow");
  await until(() => !fake.held, "handback after the web turn");
  await until(() => sm.state(sid) === "dormant", "dormant");
  expect(fake.notices).toHaveLength(2);
  expect(fake.notices[1]).toContain("插播已结束");
  await until(() => !!(controls(sid).at(-1) as any)?.readOnly, "read-only broadcast");
  expect(controls(sid).at(-1)).toEqual({ t: "control", sid, readOnly: { pid: 4242, by: "terminal", entrypoint: "cli" } });
  expect(sent(out, sid)).toContain("approve ls");
});

test("web messages already queued behind an interjected turn run before the handback", async () => {
  const { sm, fake, out } = setup({ graceMs: 300 });
  const { sid } = await sm.start("fake", tmpdir(), { resumeId: RID });
  fake.subagent = true;
  await sm.send(sid, "approve one");
  await until(() => sm.state(sid) === "waiting_approval", "approval");
  const ap = (await sm.sync(sid, 0)).pendingApprovals[0];
  sm.approve(sid, ap.approvalId, "allow");
  // what the durable queue does: the next message right after the turn ends
  await until(() => sm.state(sid) === "idle", "first turn end");
  await sm.send(sid, "two");
  expect(fake.held).toBe(true);
  await until(() => !fake.held, "handback after both");
  expect(sent(out, sid).filter((t) => t !== "[history]")).toEqual(["approve one", "two"]);
  expect(fake.notices.filter((n) => n.includes("插播一轮"))).toHaveLength(1); // one interjection, one notice
  expect(fake.notices.filter((n) => n.includes("插播已结束"))).toHaveLength(1);
});

test("main turn running: the send still waits; when the turn ends with a subagent left running, it interjects", async () => {
  const { sm, fake } = setup();
  const { sid } = await sm.start("fake", tmpdir(), { resumeId: RID });
  fake.busy = true;
  fake.subagent = true;
  const sent = sm.send(sid, "queued");
  await Bun.sleep(30);
  expect(fake.held).toBe(false);
  expect(fake.notices).toEqual([expect.stringContaining("排队")]);
  fake.busy = false;
  await sent;
  expect(fake.notices[1]).toContain("插播");
  await until(() => !fake.held && sm.state(sid) === "dormant", "handback");
  expect(fake.notices.at(-1)).toContain("插播已结束");
});

test("force while a subagent runs: lease taken and kept (no handback); the notice asks to TaskStop the subagents", async () => {
  const { sm, fake, controls } = setup();
  const { sid } = await sm.start("fake", tmpdir(), { resumeId: RID });
  fake.subagent = true;
  await sm.send(sid, "now", [], undefined, { force: true });
  expect(fake.held).toBe(true);
  expect(fake.notices).toHaveLength(1);
  expect(fake.notices[0]).toContain("强制接管");
  expect(fake.notices[0]).toContain("TaskStop");
  expect(fake.notices[0]).toContain("后台任务（后台 Bash、Monitor 等）不用停");
  await until(() => sm.state(sid) === "idle", "turn end");
  await Bun.sleep(60);
  expect(fake.held).toBe(true);
  expect(controls(sid).at(-1)).toEqual({ t: "control", sid, leased: true });

  // 强制接管 (the button) the same way, also in the middle of an interjection
  const other = setup();
  const s2 = (await other.sm.start("fake", tmpdir(), { resumeId: RID })).sid;
  other.fake.subagent = true;
  await other.sm.send(s2, "approve x");
  await until(() => other.sm.state(s2) === "waiting_approval", "approval");
  await other.sm.takeover(s2).catch(() => {}); // busy (our own turn runs) is fine: what matters is below
  const ap = (await other.sm.sync(s2, 0)).pendingApprovals[0];
  other.sm.approve(s2, ap.approvalId, "allow");
  await until(() => other.sm.state(s2) === "idle", "turn end");
  await other.sm.takeover(s2);
  await Bun.sleep(60);
  expect(other.fake.held).toBe(true); // kept: no handback after a force
  expect(other.fake.notices.at(-1)).toContain("TaskStop");
  expect(other.fake.notices.some((n) => n.includes("插播已结束"))).toBe(false);
  expect(other.controls(s2).at(-1)).toEqual({ t: "control", sid: s2, leased: true });
});

test("a human typing into the terminal during an interjection: control goes back after the web turn, without the 插播 notice", async () => {
  const { sm, fake, controls } = setup();
  const { sid } = await sm.start("fake", tmpdir(), { resumeId: RID });
  fake.subagent = true;
  await sm.send(sid, "approve ls");
  await until(() => sm.state(sid) === "waiting_approval", "approval");
  fake.humanTypes("I'm back");
  await Bun.sleep(30);
  expect(fake.held).toBe(true); // our turn first
  const ap = (await sm.sync(sid, 0)).pendingApprovals[0];
  sm.approve(sid, ap.approvalId, "allow");
  await until(() => sm.state(sid) === "dormant" && !fake.held, "takeback after the turn");
  await Bun.sleep(60);
  expect(fake.notices).toEqual([expect.stringContaining("插播一轮")]); // the human is there: nothing more is sent
  expect(controls(sid).at(-1)).toMatchObject({ readOnly: { pid: 4242 } });
});

test("an activity check that fails counts as a running subagent: the send interjects (control comes back)", async () => {
  const { sm, fake } = setup();
  const { sid } = await sm.start("fake", tmpdir(), { resumeId: RID });
  fake.controlBusy = async () => { throw new Error("transcript unreadable"); };
  await sm.send(sid, "hi");
  expect(fake.notices).toEqual([expect.stringContaining("插播")]);
  await until(() => !fake.held && sm.state(sid) === "dormant", "handback");
});
