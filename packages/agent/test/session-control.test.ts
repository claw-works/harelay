import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import type { AgentToPhone } from "@harelay/protocol";
import { FakeAdapter } from "../src/adapters/fake";
import { HarelayError, SessionManager } from "../src/session-manager";
import { ControlledFake } from "./controlled-fake";

const RID = "native-1";

function setup() {
  const out: AgentToPhone[] = [], fake = new ControlledFake();
  const sm = new SessionManager({ adapters: [fake], broadcast: (m) => out.push(m) });
  const controls = (sid: string) => out.filter((m) => m.t === "control" && m.sid === sid);
  return { sm, fake, out, controls };
}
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
  expect(r.epoch.endsWith("-ro")).toBe(true);
  // the same record on a second "续接"
  expect((await sm.start("fake", tmpdir(), { resumeId: RID })).sid).toBe(sid);
  expect(fake.started).toHaveLength(0);
});

test("send is refused with read_only while the terminal holds control", async () => {
  const { sm, fake } = setup();
  const { sid } = await sm.start("fake", tmpdir(), { resumeId: RID });
  const e = await sm.send(sid, "hi").catch((x) => x);
  expect(e).toBeInstanceOf(HarelayError);
  expect(e.code).toBe("read_only");
  expect(e.message).toBe("终端持有控制权；点“接管”后再发");
  expect(fake.started).toHaveLength(0);
  expect(await code(sm.wake(sid))).toBe("read_only");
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

test("when the terminal takes the lease back, harelay turns read-only on the next send and says so", async () => {
  const { sm, fake, controls } = setup();
  const { sid } = await sm.start("fake", tmpdir(), { resumeId: RID });
  await sm.takeover(sid);
  fake.held = false; // `harelay lease take` in the terminal
  expect(await code(sm.send(sid, "hi"))).toBe("read_only");
  expect(controls(sid).at(-1)).toEqual({ t: "control", sid, readOnly: { pid: 4242, by: "terminal", entrypoint: "cli" } });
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
