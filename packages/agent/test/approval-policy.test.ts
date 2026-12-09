import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import type { AgentToPhone, ApprovalKind, ApprovalLevel, HarnessEvent } from "@harelay/protocol";
import { FakeAdapter } from "../src/adapters/fake";
import { SessionManager } from "../src/session-manager";

function setup() {
  const out: AgentToPhone[] = [];
  const fake = new FakeAdapter();
  const sm = new SessionManager({ adapters: [fake], broadcast: (m) => out.push(m) });
  const evs = (sid: string): HarnessEvent[] => out.flatMap((m) => (m.t === "event" && m.sid === sid ? [m.ev] : []));
  const until = async (sid: string, pred: (e: HarnessEvent) => boolean) => {
    for (let i = 0; i < 200 && !evs(sid).some(pred); i++) await Bun.sleep(5);
    expect(evs(sid).some(pred)).toBe(true);
  };
  /** Sends one "ask" turn and returns how it was settled: the approval_auto event, or the forwarded approval_request. */
  const ask = async (sid: string, kind: string, key: string) => {
    const from = evs(sid).length;
    await sm.send(sid, `ask ${kind} ${key}`);
    await until(sid, (e) => e.k === "approval_auto" || e.k === "approval_request");
    return evs(sid).slice(from).find((e) => e.k === "approval_auto" || e.k === "approval_request")!;
  };
  const finish = async (sid: string, approvalId?: string) => {
    if (approvalId) sm.approve(sid, approvalId, "allow");
    for (let i = 0; i < 200 && sm.live().find((s) => s.sid === sid)?.state !== "idle"; i++) await Bun.sleep(5);
  };
  return { sm, fake, out, evs, until, ask, finish };
}

const MATRIX: Record<ApprovalLevel, ApprovalKind[]> = { normal: [], read: ["read"], trust: ["read", "edit"], yolo: ["read", "edit", "exec", "other"] };

for (const [level, allowed] of Object.entries(MATRIX) as [ApprovalLevel, ApprovalKind[]][]) {
  test(`level ${level} auto-allows ${allowed.join(", ") || "nothing"} and forwards the rest`, async () => {
    const { sm, ask, evs, finish } = setup();
    const { sid } = await sm.start("fake", tmpdir(), { approval: level });
    for (const kind of ["read", "edit", "exec", "other"] as const) {
      const from = evs(sid).length;
      const ev = await ask(sid, kind, `K-${kind}`);
      if (allowed.includes(kind)) {
        await finish(sid);
        const turn = evs(sid).slice(from);
        expect(ev).toEqual({ k: "approval_auto", approvalId: expect.any(String), tool: `K-${kind}`, input: { kind, key: `K-${kind}` }, why: level as "read" });
        expect(turn.some((e) => e.k === "approval_request")).toBe(false);
        expect(turn.some((e) => e.k === "session_state" && e.state === "waiting_approval")).toBe(false);
        expect(turn).toContainEqual({ k: "tool_result", callId: expect.any(String), ok: true, output: "ran" });
      } else {
        expect(ev).toMatchObject({ k: "approval_request", kind, key: `K-${kind}` });
        await finish(sid, (ev as { approvalId: string }).approvalId);
      }
    }
  });
}

test("normal: the request reaches the phone with kind and key, pending carries them too", async () => {
  const { sm, ask } = setup();
  const { sid } = await sm.start("fake", tmpdir());
  const ev = await ask(sid, "exec", "Bash");
  expect(ev).toEqual({ k: "approval_request", approvalId: "ap-1", tool: "Bash", input: { kind: "exec", key: "Bash" }, kind: "exec", key: "Bash" });
  expect((await sm.sync(sid, 0)).pendingApprovals).toEqual([{ approvalId: "ap-1", tool: "Bash", input: { kind: "exec", key: "Bash" }, reason: undefined, kind: "exec", key: "Bash" }]);
});

test('scope "session": same key auto-allowed afterwards, a different key still forwarded', async () => {
  const { sm, ask, finish } = setup();
  const { sid } = await sm.start("fake", tmpdir());
  const first = await ask(sid, "exec", "Bash");
  expect(() => sm.approve(sid, "ap-1", "deny", undefined, "session")).toThrow("scope");
  expect(() => sm.approve(sid, "ap-1", "allow", undefined, "forever" as never)).toThrow("scope");
  sm.approve(sid, (first as { approvalId: string }).approvalId, "allow", undefined, "session");
  await finish(sid);
  expect(await ask(sid, "exec", "Bash")).toMatchObject({ k: "approval_auto", tool: "Bash", why: "session" });
  await finish(sid);
  expect(await ask(sid, "exec", "Other")).toMatchObject({ k: "approval_request", key: "Other" });
});

test("a level change mid-session applies to the next request and reaches the harness via configure", async () => {
  const { sm, fake, ask, finish } = setup();
  const { sid } = await sm.start("fake", tmpdir());
  const r = await ask(sid, "read", "Read");
  expect(r.k).toBe("approval_request");
  await finish(sid, (r as { approvalId: string }).approvalId);
  await sm.update(sid, { approval: "read" });
  expect(await ask(sid, "read", "Read")).toMatchObject({ k: "approval_auto", why: "read" });
  await finish(sid);
  await sm.update(sid, { model: "fake-large" });
  await sm.update(sid, { title: "renamed" }); // not a config change: no configure
  await sm.update(sid, { model: "" }); // back to the harness default
  expect(fake.configured).toEqual([{ approval: "read" }, { model: "fake-large", approval: "read" }, { approval: "read" }]);
  expect(sm.index().find((s) => s.sid === sid)).toMatchObject({ approval: "read", title: "renamed" });
  expect(sm.index().find((s) => s.sid === sid)?.model).toBeUndefined();
});

test("allow-for-session keys are forgotten after dormant / wake; the record's model and level go to the harness", async () => {
  const { sm, fake, ask, finish } = setup();
  const { sid } = await sm.start("fake", tmpdir(), { model: "fake-small", approval: "read" });
  expect(fake.started[0]).toMatchObject({ model: "fake-small", approval: "read" });
  const r = await ask(sid, "exec", "Bash");
  sm.approve(sid, (r as { approvalId: string }).approvalId, "allow", undefined, "session");
  await finish(sid);
  await sm.close(sid);
  expect(await ask(sid, "exec", "Bash")).toMatchObject({ k: "approval_request" }); // send woke it
  expect(fake.started[1]).toMatchObject({ model: "fake-small", approval: "read" });
});

test("bad model or level is rejected on start and update", async () => {
  const { sm } = setup();
  await expect(sm.start("fake", tmpdir(), { approval: "all" as ApprovalLevel })).rejects.toMatchObject({ code: "bad_request" });
  await expect(sm.start("fake", tmpdir(), { model: "m".repeat(201) })).rejects.toMatchObject({ code: "bad_request" });
  await expect(sm.start("fake", tmpdir(), { model: 5 as unknown as string })).rejects.toMatchObject({ code: "bad_request" });
  const { sid } = await sm.start("fake", tmpdir(), { model: "m".repeat(200) });
  await expect(sm.update(sid, { approval: "YOLO" as ApprovalLevel })).rejects.toMatchObject({ code: "bad_request" });
  await expect(sm.update(sid, { model: "x".repeat(201) })).rejects.toMatchObject({ code: "bad_request" });
});

test("models: adapter list, clamped; failures are an empty list", async () => {
  const { sm } = setup();
  expect(await sm.models("fake")).toEqual([{ id: "fake-small", name: "Fake Small" }, { id: "fake-large", name: "Fake Large" }]);
  const bad = new SessionManager({ adapters: [{ name: "b", available: async () => true, listSessions: async () => [], start: async () => { throw new Error("x"); }, models: async () => { throw new Error("down"); } }], broadcast: () => {} });
  expect(await bad.models("b")).toEqual([]);
  const odd = new SessionManager({ adapters: [{ name: "o", available: async () => true, listSessions: async () => [], start: async () => { throw new Error("x"); }, models: async () => [{ id: "a", name: "" }, { id: 3 } as never, { id: "x".repeat(300), name: "long" }] }], broadcast: () => {} });
  expect(await odd.models("o")).toEqual([{ id: "a", name: "a" }]);
});
