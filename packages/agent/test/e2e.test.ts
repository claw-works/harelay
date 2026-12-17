import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, unlinkSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodePairFragment, generateIdentity, INBOX_IMAGE_CHUNK_BYTES, ready } from "@harelay/protocol";
import { createRelay } from "@harelay/relay";
import { runPairing } from "../src/pair";
import { loadPeers, saveConfig, saveIdentity, savePeers } from "../src/store";
import { Agent } from "../src/agent";
import { Automations } from "../src/automations";
import { Registry } from "../src/registry";
import { FakeAdapter } from "../src/adapters/fake";
import type { HarnessAdapter, HarnessStart } from "../src/adapters/types";
import { PhoneSim } from "./phone-sim";
import { ControlledFake } from "./controlled-fake";

await ready;

let relay: ReturnType<typeof createRelay>;
const PROJ = realpathSync(mkdtempSync(join(tmpdir(), "harelay-e2e-proj-")));
const cleanup: (() => unknown)[] = [];
beforeAll(() => { relay = createRelay({ port: 0, authPerMinPerIp: 1000 }); });
afterAll(async () => {
  for (const f of cleanup.reverse()) await f();
  relay.stop();
});

function makeHome(name: string): string {
  const home = join(mkdtempSync(join(tmpdir(), "harelay-e2e-")), "home");
  saveIdentity(home, generateIdentity());
  saveConfig(home, { relay: relay.url, name, projects: [PROJ] });
  return home;
}

async function phone(): Promise<PhoneSim> {
  const p = await new PhoneSim(relay.url).connect();
  cleanup.push(() => p.stop());
  return p;
}

function startPairing(home: string, ttlMs?: number, extra: Partial<Parameters<typeof runPairing>[1]> = {}) {
  let resolveUrl!: (u: string) => void;
  const url = new Promise<string>((r) => (resolveUrl = r));
  const done = runPairing(home, { ttlMs, onUrl: resolveUrl, ...extra });
  return { url, done };
}

test("pairing: valid token pairs the phone and is recorded in peers.json", async () => {
  const home = makeHome("box-a");
  const p = await phone();
  const { url, done } = startPairing(home);
  const u = await url;
  expect(u.startsWith(relay.url.replace("ws://", "http://").replace(/\/ws$/, "") + "/pair#")).toBe(true);
  const agentId = await p.pair(u, "my-phone");
  expect(await done).toEqual({ id: p.id, name: "my-phone" });
  expect(loadPeers(home).map((x) => x.id)).toEqual([p.id]);
  const [peer] = loadPeers(home);
  expect(peer.lastActiveAt).toBe(peer.pairedAt);
  expect(agentId).toBe(decodePairFragment(new URL(u).hash)!.agentId);
});

test("pairing: wrong token is ignored and pairing times out", async () => {
  const home = makeHome("box-b");
  const p = await phone();
  const { url, done } = startPairing(home, 400);
  const payload = decodePairFragment(new URL(await url).hash)!;
  p.post(payload.agentId, { t: "pair_request", token: "wrong", name: "evil" });
  await expect(done).rejects.toThrow("pairing timed out");
  expect(loadPeers(home)).toEqual([]);
  expect(p.inbox).toEqual([]);
});

async function pairedAgent(p: PhoneSim, name: string, seed?: (home: string) => void) {
  const home = makeHome(name);
  const { url, done } = startPairing(home);
  const agentId = await p.pair(await url);
  await done;
  seed?.(home);
  const { agent, fake } = await bootAgent(home);
  return { agent, agentId, home, fake };
}

async function bootAgent(home: string) {
  const fake = new FakeAdapter(PROJ);
  const agent = new Agent(home, [fake], () => {});
  cleanup.push(() => agent.stop());
  await agent.start();
  return { agent, fake };
}

const isEvent = (sid: string, pred: (ev: any) => boolean) => (m: { msg: any }) =>
  m.msg.t === "event" && m.msg.sid === sid && pred(m.msg.ev);

test("renaming a web task updates its session and a retried create keeps that same task", async () => {
  const p = await phone();
  const { agentId, agent } = await pairedAgent(p, "task-rename");
  const project = agent.registry.addProject({ path: PROJ });
  const create = { t: "task_create" as const, creationId: crypto.randomUUID(), projectId: project.id,
    harness: "fake", name: "original", prompt: "report" };
  const created = await p.request(agentId, create);
  if (created.t !== "index" || !created.index.tasks?.length) throw Error("missing created task");
  const id = created.index.tasks[0].id;
  expect(created.index.sessions).toHaveLength(0);
  for (let i = 0; i < 2; i++) {
    expect(await p.request(agentId, { t: "task_open", id })).toMatchObject({ t: "history_opened",
      session: { sid: id, projectId: project.id, title: "original", automation: true, state: "dormant" } });
  }
  expect(await p.request(agentId, { t: "task_action", id, action: "pause" })).toMatchObject({ t: "index",
    index: { tasks: [{ id, paused: 1, queued: 0, status: "ready" }] } });
  expect(await p.request(agentId, { t: "task_action", id, action: "resume" })).toMatchObject({ t: "index",
    index: { tasks: [{ id, paused: 0, queued: 0, status: "ready" }] } });
  expect(await p.request(agentId, { t: "task_get", id })).toMatchObject({ t: "task_detail", canRename: true });
  await p.request(agentId, { t: "task_rename", id, name: "renamed" });
  expect(await p.request(agentId, create)).toMatchObject({ t: "index", index: {
    tasks: [{ id, name: "renamed" }], sessions: [{ sid: id, title: "renamed" }],
  } });
});

test("hello returns agent_info with available harnesses", async () => {
  const p = await phone();
  const { agentId } = await pairedAgent(p, "box-hello");
  expect(await p.request(agentId, { t: "hello" })).toMatchObject({
    t: "agent_info", agentName: "box-hello", harnesses: ["fake"], liveSessions: [],
  });
});

test("worker diagnostics distinguish availability from the latest start and survive restart", async () => {
  const p = await phone(), home = makeHome("diagnostics");
  savePeers(home, [{ id: p.id, name: "browser", pairedAt: 1 }]);
  const fake = new FakeAdapter(PROJ);
  const worker = new Agent(home, [fake], () => {});
  const info = async () => {
    const reply = await p.request(worker.deviceId, { t: "hello" });
    if (reply.t !== "agent_info" || !reply.diagnostics) throw Error("missing worker diagnostics");
    return reply.diagnostics;
  };
  await worker.start();
  let lastStart;
  let connectedAt: number;
  try {
    const initial = await info();
    connectedAt = initial.connectedAt;
    expect(connectedAt).toBeGreaterThan(0);
    expect(initial.version.length).toBeGreaterThan(0);
    expect(initial.harnesses).toEqual([{ name: "fake", available: true }]);
    await worker.sessions.start("fake", PROJ);
    expect((await info()).harnesses[0]).toMatchObject({ lastStart: { result: "started" } });
    fake.start = async () => { throw Error("private stderr"); };
    await expect(worker.sessions.start("fake", PROJ)).rejects.toThrow("private stderr");
    const failure = (await info()).harnesses[0];
    expect(failure).toMatchObject({ available: true, lastStart: { result: "failed" } });
    expect(JSON.stringify(failure)).not.toContain("private stderr");
    fake.available = async () => false;
    await expect(worker.sessions.start("fake", PROJ)).rejects.toThrow();
    const unavailable = (await info()).harnesses[0];
    expect(unavailable).toMatchObject({ available: false, lastStart: { result: "unavailable" } });
    lastStart = unavailable.lastStart;
  } finally { await worker.stop(); }
  const restarted = new Agent(home, [new FakeAdapter(PROJ)], () => {});
  await restarted.start();
  try {
    const after = await info();
    expect(after.connectedAt).toBeGreaterThanOrEqual(connectedAt);
    expect(after.harnesses[0]).toEqual({ name: "fake", available: true, lastStart });
  } finally { await restarted.stop(); }
});

test("peers CLI shows a legacy device's last activity after its first authenticated request", async () => {
  const p = await phone();
  const home = makeHome("peer-activity");
  savePeers(home, [{ id: p.id, name: "work browser", pairedAt: 1 }]);
  const { agent } = await bootAgent(home);
  const peers = () => {
    const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "../src/cli.ts"), "peers"], {
      env: { ...process.env, HARELAY_HOME: home },
    });
    expect(result.exitCode).toBe(0);
    return result.stdout.toString().trim();
  };
  // A known sender with an unreadable envelope cannot advance the timestamp.
  p.relay.send(agent.deviceId, "invalid");
  await p.expectSilence(m => m.msg.t === "agent_info");
  expect(peers()).toBe(`${p.id.slice(0, 12)} work browser：\ncreated：1970-01-01T00:00:00.001Z\nlast active：unknown\n---`);
  const before = Date.now();
  await p.request(agent.deviceId, { t: "hello" });
  await agent.stop();
  const at = loadPeers(home)[0].lastActiveAt!;
  expect(at).toBeGreaterThanOrEqual(before);
  expect(at).toBeLessThanOrEqual(Date.now());
  expect(peers()).toEndWith(`\nlast active：${new Date(at).toISOString().replace(/\.\d{3}Z$/, "Z")}\n---`);
});

test("projects and history listing", async () => {
  const p = await phone();
  const { agentId } = await pairedAgent(p, "box-list");
  const projects = await p.request(agentId, { t: "list_projects" });
  expect(projects).toMatchObject({ t: "projects", items: [{ path: PROJ, lastUsed: 1 }] });
  const sessions = await p.request(agentId, { t: "list_sessions", harness: "fake" });
  expect(sessions).toMatchObject({ t: "sessions", harness: "fake", items: [{ id: "fake-history-1" }] });
});

test("start, send, stream events, approve, sync", async () => {
  const p = await phone();
  const { agentId } = await pairedAgent(p, "box-flow");
  const started = await p.request(agentId, { t: "start_session", harness: "fake", cwd: PROJ });
  expect(started.t).toBe("session_started");
  const sid = (started as { sid: string }).sid;

  expect(await p.request(agentId, { t: "send", sid, text: "hi" })).toMatchObject({ t: "ok" });
  await p.waitFor(isEvent(sid, (ev) => ev.k === "text" && ev.text === "echo: hi"));
  await p.waitFor(isEvent(sid, (ev) => ev.k === "session_state" && ev.state === "idle"));

  await p.request(agentId, { t: "send", sid, text: "approve rm -rf build" });
  const ap = await p.waitFor(isEvent(sid, (ev) => ev.k === "approval_request"));
  const approvalId = (ap.msg as any).ev.approvalId;
  const mid = await p.request(agentId, { t: "sync", sid, lastSeq: 0 });
  expect(mid).toMatchObject({ t: "sync_reply", truncated: false, pendingApprovals: [{ approvalId }] });

  expect(await p.request(agentId, { t: "approval_response", sid, approvalId, decision: "deny" })).toMatchObject({ t: "ok" });
  await p.waitFor(isEvent(sid, (ev) => ev.k === "tool_result" && ev.ok === false));

  const all = (await p.request(agentId, { t: "sync", sid, lastSeq: 0 })) as any;
  const seqs = all.events.map((e: any) => e.seq);
  expect(seqs).toEqual(seqs.map((_: unknown, i: number) => i + 1));
  const tail = (await p.request(agentId, { t: "sync", sid, lastSeq: seqs.length - 2 })) as any;
  expect(tail.events.map((e: any) => e.seq)).toEqual(seqs.slice(-2));
});

test("bad requests come back as typed errors", async () => {
  const p = await phone();
  const { agentId } = await pairedAgent(p, "box-err");
  expect(await p.request(agentId, { t: "start_session", harness: "fake", cwd: "/nope/nope" })).toMatchObject({ t: "error", code: "bad_cwd" });
  expect(await p.request(agentId, { t: "start_session", harness: "zzz", cwd: PROJ })).toMatchObject({ t: "error", code: "harness_unavailable" });
  expect(await p.request(agentId, { t: "send", sid: "nope", text: "x" })).toMatchObject({ t: "error", code: "no_session" });
  const s = (await p.request(agentId, { t: "start_session", harness: "fake", cwd: PROJ })) as any;
  await p.request(agentId, { t: "send", sid: s.sid, text: "approve ls" });
  await p.waitFor(isEvent(s.sid, (ev) => ev.k === "approval_request"));
  expect(await p.request(agentId, { t: "approval_response", sid: s.sid, approvalId: "ap-1", decision: "yes" as any }))
    .toMatchObject({ t: "error", code: "bad_request" });
});

test("crash -> dead -> resume with the same resumeId", async () => {
  const p = await phone();
  const { agentId } = await pairedAgent(p, "box-crash");
  const s = (await p.request(agentId, { t: "start_session", harness: "fake", cwd: PROJ })) as any;
  await p.request(agentId, { t: "send", sid: s.sid, text: "crash" });
  await p.waitFor(isEvent(s.sid, (ev) => ev.k === "session_state" && ev.state === "dead"));
  const info = (await p.request(agentId, { t: "hello" })) as any;
  const dead = info.liveSessions.find((l: any) => l.sid === s.sid);
  expect(dead.state).toBe("dead");
  const resumed = await p.request(agentId, { t: "start_session", harness: "fake", cwd: PROJ, resumeId: dead.resumeId });
  expect(resumed).toMatchObject({ t: "session_started", resumeId: dead.resumeId });
});

test("unpaired phone gets no response", async () => {
  const p = await phone();
  const { agentId } = await pairedAgent(p, "box-auth");
  const stranger = await phone();
  stranger.post(agentId, { t: "hello", reqId: "x" });
  await stranger.expectSilence(() => true);
});

test("unpair takes effect on the running agent without restart", async () => {
  const p = await phone();
  const { agentId, home } = await pairedAgent(p, "box-unpair");
  expect((await p.request(agentId, { t: "hello" })).t).toBe("agent_info");
  await Bun.sleep(10); // make sure mtime moves
  savePeers(home, []);
  p.post(agentId, { t: "hello", reqId: "after-unpair" });
  await p.expectSilence((m) => "reqId" in m.msg && m.msg.reqId === "after-unpair");
});

test("multi-host: one phone drives two agents independently", async () => {
  const p = await phone();
  const a = await pairedAgent(p, "host-1");
  const b = await pairedAgent(p, "host-2");
  expect(a.agentId).not.toBe(b.agentId);
  const sa = (await p.request(a.agentId, { t: "start_session", harness: "fake", cwd: PROJ })) as any;
  const sb = (await p.request(b.agentId, { t: "start_session", harness: "fake", cwd: PROJ })) as any;
  await p.request(a.agentId, { t: "send", sid: sa.sid, text: "from a" });
  await p.request(b.agentId, { t: "send", sid: sb.sid, text: "from b" });
  const ea = await p.waitFor(isEvent(sa.sid, (ev) => ev.k === "text"));
  const eb = await p.waitFor(isEvent(sb.sid, (ev) => ev.k === "text"));
  expect(ea.from).toBe(a.agentId);
  expect((ea.msg as any).ev.text).toBe("echo: from a");
  expect(eb.from).toBe(b.agentId);
  expect((eb.msg as any).ev.text).toBe("echo: from b");
  // host-1 going offline does not affect host-2
  await a.agent.stop();
  expect((await p.request(b.agentId, { t: "hello" })).t).toBe("agent_info");
});

// --- hardening ---

test("pairing: corrupt peers.json rejects instead of hanging, phone gets no pair_ok", async () => {
  const home = makeHome("box-corrupt");
  writeFileSync(join(home, "peers.json"), "{not json");
  const p = await phone();
  const { url, done } = startPairing(home);
  done.catch(() => {}); // avoid an unhandled rejection while the phone waits
  await p.pair(await url).catch(() => {}); // pair() waits for pair_ok, which must never come
  await expect(done).rejects.toThrow();
  expect(p.inbox.some((m) => m.msg.t === "pair_ok")).toBe(false);
  expect(p.inbox.some((m) => m.msg.t === "error" && (m.msg as any).code === "pair_rejected")).toBe(true);
});

test("pairing: confirm() returning false rejects, peers.json unchanged, no pair_ok", async () => {
  const home = makeHome("box-reject");
  const p = await phone();
  let seen: unknown;
  const { url, done } = startPairing(home, undefined, { confirm: async (d) => ((seen = d), false) });
  const pairing = p.pair(await url, "intruder").catch(() => {});
  await expect(done).rejects.toThrow("pairing rejected on this computer");
  expect(seen).toEqual({ id: p.id, name: "intruder" });
  expect(loadPeers(home)).toEqual([]);
  const rej = await p.waitFor((m) => m.msg.t === "error");
  expect(rej.msg).toMatchObject({ t: "error", code: "pair_rejected" });
  expect(p.inbox.some((m) => m.msg.t === "pair_ok")).toBe(false);
  void pairing;
});

test("pairing: phone-supplied name is stripped of control characters", async () => {
  const home = makeHome("box-name");
  const p = await phone();
  const { url, done } = startPairing(home);
  await p.pair(await url, "\u202eevil\u200b\u001b[31mevil\u0007");
  expect((await done).name).toBe("evil[31mevil");
  expect(loadPeers(home)[0].name).toBe("evil[31mevil");
});

test("pairing: a token works once; second phone is not paired", async () => {
  const home = makeHome("box-once");
  const p1 = await phone();
  const p2 = await phone();
  const { url, done } = startPairing(home);
  const u = await url;
  await p1.pair(u);
  await done;
  const payload = decodePairFragment(new URL(u).hash)!;
  p2.post(payload.agentId, { t: "pair_request", token: payload.token, name: "late" });
  await p2.expectSilence(() => true);
  expect(loadPeers(home).map((x) => x.id)).toEqual([p1.id]);
});

test("paired phone receives events started by another paired phone without saying hello", async () => {
  const a = await phone();
  const b = await phone();
  const home = makeHome("box-bcast");
  for (const p of [a, b]) {
    const { url, done } = startPairing(home);
    await p.pair(await url);
    await done;
  }
  const agent = new Agent(home, [new FakeAdapter(PROJ)], () => {});
  cleanup.push(() => agent.stop());
  await agent.start();
  const s = (await b.request(agent.deviceId, { t: "start_session", harness: "fake", cwd: PROJ })) as any;
  await b.request(agent.deviceId, { t: "send", sid: s.sid, text: "hi" });
  await a.waitFor(isEvent(s.sid, (ev) => ev.k === "text" && ev.text === "echo: hi"));
});

test("revoked phone stops receiving events of a session it was subscribed to", async () => {
  const a = await phone();
  const b = await phone();
  const home = makeHome("box-revoke");
  for (const p of [a, b]) {
    const { url, done } = startPairing(home);
    await p.pair(await url);
    await done;
  }
  const agent = new Agent(home, [new FakeAdapter(PROJ)], () => {});
  cleanup.push(() => agent.stop());
  await agent.start();
  const s = (await a.request(agent.deviceId, { t: "start_session", harness: "fake", cwd: PROJ })) as any;
  await a.request(agent.deviceId, { t: "send", sid: s.sid, text: "one" });
  await a.waitFor(isEvent(s.sid, (ev) => ev.k === "session_state" && ev.state === "idle"));
  await Bun.sleep(10);
  savePeers(home, loadPeers(home).filter((x) => x.id !== a.id));
  const before = a.inbox.length;
  await b.request(agent.deviceId, { t: "send", sid: s.sid, text: "two" });
  await b.waitFor(isEvent(s.sid, (ev) => ev.k === "text" && ev.text === "echo: two"));
  await a.expectSilence(() => a.inbox.length > before);
});

test("stranger's start_session has no side effect; pair_request to running agent is ignored", async () => {
  const p = await phone();
  const { agent, agentId, home } = await pairedAgent(p, "box-stranger");
  const stranger = await phone();
  stranger.post(agentId, { t: "start_session", reqId: "x", harness: "fake", cwd: PROJ });
  stranger.post(agentId, { t: "pair_request", token: "whatever", name: "s" });
  await stranger.expectSilence(() => true);
  expect(agent.sessions.live()).toEqual([]);
  expect(loadPeers(home).map((x) => x.id)).toEqual([p.id]);
});

test("non-string harness is a bad_request", async () => {
  const p = await phone();
  const { agentId } = await pairedAgent(p, "box-harness");
  expect(await p.request(agentId, { t: "start_session", harness: 5 as any, cwd: PROJ })).toMatchObject({ t: "error", code: "bad_request" });
  expect(await p.request(agentId, { t: "list_sessions", harness: {} as any })).toMatchObject({ t: "error", code: "bad_request" });
  expect(await p.request(agentId, { t: "list_sessions", harness: "fake", cwd: "x".repeat(4097) })).toMatchObject({ t: "error", code: "bad_request" });
});

test("pairing: confirm() that outlives the ttl rejects without saving or pair_ok", async () => {
  const home = makeHome("box-slow");
  const p = await phone();
  const { url, done } = startPairing(home, 1500, { confirm: async () => (await Bun.sleep(1700), true) });
  done.catch(() => {});
  p.pair(await url).catch(() => {});
  await expect(done).rejects.toThrow("pairing timed out");
  expect(loadPeers(home)).toEqual([]);
  await p.expectSilence((m) => m.msg.t === "pair_ok");
});

test("streaming a 600-word reply to two phones stays under the relay limits", async () => {
  const a = await phone();
  const b = await phone();
  const home = makeHome("box-stream");
  for (const p of [a, b]) {
    const { url, done } = startPairing(home);
    await p.pair(await url);
    await done;
  }
  const logs: string[] = [];
  const agent = new Agent(home, [new FakeAdapter(PROJ)], (m) => logs.push(m));
  cleanup.push(() => agent.stop());
  await agent.start();
  const s = (await a.request(agent.deviceId, { t: "start_session", harness: "fake", cwd: PROJ })) as any;
  await b.request(agent.deviceId, { t: "hello" });
  const text = Array.from({ length: 600 }, (_, i) => `w${i}`).join(" ");
  await a.request(agent.deviceId, { t: "send", sid: s.sid, text });
  for (const p of [a, b]) {
    await p.waitFor(isEvent(s.sid, (ev) => ev.k === "turn_end"), 5000);
    const got = p.inbox.flatMap((m) => (m.msg.t === "event" && m.msg.sid === s.sid && m.msg.ev.k === "text_delta" ? [m.msg.ev.text] : []));
    expect(got.join("")).toBe(`echo: ${text}`);
  }
  expect(logs.filter((l) => l.includes("offline") || l.includes("reconnecting"))).toEqual([]);
});

test("oversized or non-string reqId/sid is a bad_request without echoing the reqId", async () => {
  const p = await phone();
  const { agentId } = await pairedAgent(p, "box-reqid");
  p.post(agentId, { t: "hello", reqId: "x".repeat(400 * 1024) });
  const e = await p.waitFor((m) => m.msg.t === "error");
  expect(e.msg).toMatchObject({ t: "error", code: "bad_request" });
  expect((e.msg as any).reqId).toBeUndefined();
  expect(await p.request(agentId, { t: "sync", sid: "s".repeat(129), lastSeq: 0 })).toMatchObject({ t: "error", code: "bad_request" });
  expect(await p.request(agentId, { t: "sync", sid: 5 as any, lastSeq: 0 })).toMatchObject({ t: "error", code: "bad_request" });
});

test("pairing: expiry after confirm tells the phone pair_rejected", async () => {
  const home = makeHome("box-expire");
  const p = await phone();
  const { url, done } = startPairing(home, undefined, { ttlMs: 400, confirm: async () => (await Bun.sleep(500), true) });
  done.catch(() => {});
  p.pair(await url, "slow").catch(() => {});
  await expect(done).rejects.toThrow("pairing timed out");
  const rej = await p.waitFor((m) => m.msg.t === "error");
  expect(rej.msg).toMatchObject({ t: "error", code: "pair_rejected" });
  expect(p.inbox.some((m) => m.msg.t === "pair_ok")).toBe(false);
});

test("projects() still returns other harnesses when one listSessions times out", async () => {
  const hang: HarnessAdapter = { name: "hang", available: async () => true, listSessions: () => new Promise(() => {}), start: async () => { throw new Error("x"); } };
  const p = await phone();
  const home = makeHome("box-slow");
  const { url, done } = startPairing(home);
  const agentId = await p.pair(await url);
  await done;
  const agent = new Agent(home, [hang, new FakeAdapter(PROJ)], () => {}, { startMs: 1000, listMs: 100 });
  cleanup.push(() => agent.stop());
  await agent.start();
  expect(await p.request(agentId, { t: "list_projects" })).toMatchObject({ t: "projects", items: [{ path: PROJ, lastUsed: 1 }] });
});

test("projects(): config first, realpath-deduped, missing and $HARELAY_HOME dirs dropped, capped at 30", async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "harelay-proj-")));
  const mk = (n: string) => { mkdirSync(join(base, n)); return join(base, n); };
  const [a, b, c] = [mk("a"), mk("b"), mk("c")];
  symlinkSync(a, join(base, "link"));
  const many = Array.from({ length: 40 }, (_, i) => mk(`m${i}`));
  const hist: HarnessAdapter = {
    name: "hist", available: async () => true, start: async () => { throw new Error("x"); },
    listSessions: async () => [
      { id: "1", title: "", cwd: a, updatedAt: 50 }, { id: "2", title: "", cwd: c, updatedAt: 20 }, { id: "3", title: "", cwd: join(base, "gone"), updatedAt: 99 },
      { id: "h", title: "", cwd: home, updatedAt: 98 },
      { id: "4", title: "", cwd: b, updatedAt: 10 }, ...many.map((cwd, i) => ({ id: `m${i}`, title: "", cwd, updatedAt: 5 })),
    ],
  };
  const p = await phone();
  const home = makeHome("box-proj");
  saveConfig(home, { relay: relay.url, name: "box-proj", projects: [b, join(base, "link")] });
  const { url, done } = startPairing(home);
  const agentId = await p.pair(await url);
  await done;
  const agent = new Agent(home, [hist], () => {});
  cleanup.push(() => agent.stop());
  await agent.start();
  const r = (await p.request(agentId, { t: "list_projects" })) as { items: { path: string; lastUsed?: number }[] };
  expect(r.items.length).toBe(30);
  expect(r.items.slice(0, 3).map((i) => i.path)).toEqual([b, join(base, "link"), c]);
  expect(r.items.some((i) => i.path === join(base, "gone"))).toBe(false);
  expect(r.items.some((i) => i.path === realpathSync(home))).toBe(false);
  expect(r.items.filter((i) => i.path === a || i.path === join(base, "link")).length).toBe(1);
});

// --- index, projects, bots ---

const indexOf = async (p: PhoneSim, agentId: string) => ((await p.request(agentId, { t: "list_index" })) as any).index;

test("project_add is broadcast as index_changed; list_index carries the git branch", async () => {
  const a = await phone();
  const b = await phone();
  const home = makeHome("box-index");
  for (const p of [a, b]) {
    const { url, done } = startPairing(home);
    await p.pair(await url);
    await done;
  }
  const { agent } = await bootAgent(home);
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "harelay-git-")));
  for (const args of [["init", "-q", "-b", "trunk"], ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"]]) {
    expect(Bun.spawnSync(["git", ...args], { cwd: repo }).exitCode).toBe(0);
  }
  const detached = realpathSync(mkdtempSync(join(tmpdir(), "harelay-detached-")));
  mkdirSync(join(detached, ".git"));
  writeFileSync(join(detached, ".git", "HEAD"), "0123456789abcdef0123456789abcdef01234567\n");

  const r = (await a.request(agent.deviceId, { t: "project_add", path: repo, name: "Repo" })) as any;
  expect(r).toMatchObject({ t: "index", index: { projects: [{ name: "Repo", path: repo, branch: "trunk" }] } });
  await b.waitFor((m) => m.msg.t === "index_changed");
  await a.request(agent.deviceId, { t: "project_add", path: detached });
  await a.request(agent.deviceId, { t: "project_add", path: PROJ });
  const idx = await indexOf(b, agent.deviceId);
  expect(idx.projects.map((x: any) => x.branch)).toEqual(["trunk", undefined, undefined]);

  const id = idx.projects[0].id;
  expect(((await a.request(agent.deviceId, { t: "project_update", id, name: "Renamed" })) as any).index.projects[0].name).toBe("Renamed");
  expect(await a.request(agent.deviceId, { t: "project_update", id, name: 5 as any })).toMatchObject({ t: "error", code: "bad_request" });
  expect(await a.request(agent.deviceId, { t: "project_remove", id: "x".repeat(200) })).toMatchObject({ t: "error", code: "bad_request" });
  expect(((await a.request(agent.deviceId, { t: "project_remove", id })) as any).index.projects.length).toBe(2);
  expect(await a.request(agent.deviceId, { t: "project_remove", id })).toMatchObject({ t: "error", code: "not_found" });
}, 20_000); // git init + commit can take seconds

test("a session state change alone is broadcast as index_changed", async () => {
  const p = await phone();
  const { agentId } = await pairedAgent(p, "box-statechg");
  const s = (await p.request(agentId, { t: "start_session", harness: "fake", cwd: PROJ })) as any;
  await p.request(agentId, { t: "send", sid: s.sid, text: "hi" });
  await p.waitFor(isEvent(s.sid, (ev) => ev.k === "session_state" && ev.state === "idle"));
  await Bun.sleep(400); // let the turn's own index_changed go out
  const before = p.inbox.length;
  await p.request(agentId, { t: "close_session", sid: s.sid });
  await p.waitFor((m) => m.msg.t === "index_changed" && p.inbox.indexOf(m) >= before);
  expect((await indexOf(p, agentId)).sessions).toMatchObject([{ sid: s.sid, state: "dormant", epoch: expect.stringMatching(/^[0-9a-f]{8}$/) }]);
});

test("bots: home dir, main chat reuse, bot in a project, instructions, no mainSessionId from the phone", async () => {
  const p = await phone();
  const { agentId, home, fake } = await pairedAgent(p, "box-bot");
  const added = (await p.request(agentId, { t: "bot_add", name: "Pirate", avatar: "🏴", color: "#112233", harness: "fake", instructions: "talk like a pirate" })) as any;
  const bot = added.index.bots[0];
  const botHome = join(home, "bots", bot.id);
  expect(existsSync(botHome)).toBe(true);
  expect(statSync(botHome).mode & 0o777).toBe(0o700);
  expect(await p.request(agentId, { t: "bot_add", name: "x", avatar: "x", color: "#112233", harness: "nope", instructions: "" })).toMatchObject({ t: "error", code: "bad_request" });

  const o1 = (await p.request(agentId, { t: "bot_open", id: bot.id })) as any;
  expect(o1).toMatchObject({ t: "session_started", harness: "fake", cwd: botHome });
  expect(fake.started.at(-1)).toMatchObject({ cwd: realpathSync(botHome), instructions: "talk like a pirate" });
  const n = fake.started.length;
  const o2 = (await p.request(agentId, { t: "bot_open", id: bot.id })) as any;
  expect(o2.sid).toBe(o1.sid);
  expect(fake.started.length).toBe(n);
  let idx = await indexOf(p, agentId);
  expect(idx.bots[0].mainSessionId).toBe(o1.sid);
  expect(idx.sessions.find((s: any) => s.sid === o1.sid)).toMatchObject({ botId: bot.id, cwd: botHome });

  // the phone cannot point the main chat elsewhere, and bad field types are rejected
  await p.request(agentId, { t: "bot_update", id: bot.id, name: "Captain", mainSessionId: "evil" } as any);
  idx = await indexOf(p, agentId);
  expect(idx.bots[0]).toMatchObject({ name: "Captain", mainSessionId: o1.sid });
  expect(await p.request(agentId, { t: "bot_update", id: bot.id, instructions: 7 as any })).toMatchObject({ t: "error", code: "bad_request" });

  // sessions without a bot get no persona, in or outside a project
  await p.request(agentId, { t: "start_session", harness: "fake", cwd: PROJ });
  expect(fake.started.at(-1)!.instructions).toBeUndefined();

  // bot joins a project: cwd is the project, record has both ids, persona injected
  const proj = ((await p.request(agentId, { t: "project_add", path: PROJ })) as any).index.projects[0];
  const s = (await p.request(agentId, { t: "start_session", harness: "fake", projectId: proj.id, botId: bot.id })) as any;
  expect(s).toMatchObject({ t: "session_started", cwd: PROJ });
  expect(fake.started.at(-1)).toMatchObject({ cwd: PROJ, instructions: "talk like a pirate" });
  expect((await indexOf(p, agentId)).sessions.find((x: any) => x.sid === s.sid)).toMatchObject({ projectId: proj.id, botId: bot.id, cwd: PROJ });
  // botId alone: the bot's home
  expect(await p.request(agentId, { t: "start_session", harness: "fake", botId: bot.id })).toMatchObject({ t: "session_started", cwd: botHome });
  expect(await p.request(agentId, { t: "start_session", harness: "fake", projectId: "nope" })).toMatchObject({ t: "error", code: "not_found" });
  expect(await p.request(agentId, { t: "start_session", harness: "fake", botId: "nope" })).toMatchObject({ t: "error", code: "not_found" });
  expect(await p.request(agentId, { t: "bot_open", id: "nope" })).toMatchObject({ t: "error", code: "not_found" });

  // archived main chat: the next bot_open makes a new one
  const arch = (await p.request(agentId, { t: "session_update", sid: o1.sid, archived: true })) as any;
  expect(arch.index.sessions.some((x: any) => x.sid === o1.sid)).toBe(false);
  const o3 = (await p.request(agentId, { t: "bot_open", id: bot.id })) as any;
  expect(o3.sid).not.toBe(o1.sid);
  expect((await indexOf(p, agentId)).bots[0].mainSessionId).toBe(o3.sid);

  // removing the bot archives every session in its home (main chat included); its project sessions stay
  mkdirSync(join(botHome, "sub"));
  const sub = (await p.request(agentId, { t: "start_session", harness: "fake", cwd: join(botHome, "sub") })) as any;
  const removed = ((await p.request(agentId, { t: "bot_remove", id: bot.id })) as any).index;
  expect(removed.bots).toEqual([]);
  const left = removed.sessions.map((x: any) => x.sid);
  for (const gone of [o3.sid, sub.sid]) expect(left).not.toContain(gone);
  expect(left).toContain(s.sid);
  expect(removed.sessions.every((x: any) => !x.cwd.startsWith(botHome))).toBe(true);
  expect(existsSync(botHome)).toBe(true);
});

test("bot_open: concurrent opens share one main chat; a bot removed mid-open leaves no orphan", async () => {
  const p = await phone();
  const { agentId, fake } = await pairedAgent(p, "box-botrace");
  const add = async () => ((await p.request(agentId, { t: "bot_add", name: "B", avatar: "b", color: "#000000", harness: "fake", instructions: "" })) as any).index.bots.at(-1);
  const bot = await add();
  const [x, y] = (await Promise.all([p.request(agentId, { t: "bot_open", id: bot.id }), p.request(agentId, { t: "bot_open", id: bot.id })])) as any[];
  expect(x.t).toBe("session_started");
  expect(y.sid).toBe(x.sid);
  expect(fake.started.length).toBe(1);
  expect((await indexOf(p, agentId)).sessions.length).toBe(1);

  const doomed = await add();
  const [opened, removed] = (await Promise.all([p.request(agentId, { t: "bot_open", id: doomed.id }), p.request(agentId, { t: "bot_remove", id: doomed.id })])) as any[];
  expect(removed.t).toBe("index");
  expect(opened).toMatchObject({ t: "error", code: "not_found" });
  expect((await indexOf(p, agentId)).sessions.filter((s: any) => s.botId === doomed.id)).toEqual([]);
});

test("list_index and agent_info cap sessions: 300 most recent, cwd <= 4096, well under the relay frame", async () => {
  const seed = (n: number, cwd: (i: number) => string) => (home: string) => {
    const reg = new Registry({ home, debounceMs: 0 });
    for (let i = 0; i < n; i++) reg.upsertSession({ id: `s-${i}`, harness: "fake", cwd: cwd(i), title: "长".repeat(80), resumeId: "r".repeat(256), createdAt: i, updatedAt: i });
    reg.flush();
  };
  const p = await phone();
  const a = await pairedAgent(p, "box-cap", seed(1000, (i) => (i >= 990 ? "/" + "d".repeat(6000) : `/w/${i}`)));
  const r = (await p.request(a.agentId, { t: "list_index" })) as any;
  expect(r.index.sessions.length).toBe(300);
  expect(r.index.sessions.map((s: any) => s.updatedAt).sort((x: number, y: number) => y - x)).toEqual(Array.from({ length: 300 }, (_, i) => 999 - i));
  expect(Math.max(...r.index.sessions.map((s: any) => s.cwd.length))).toBe(4096);
  const info = (await p.request(a.agentId, { t: "hello" })) as any;
  expect(info.liveSessions).toEqual(r.index.sessions);

  // worst case: every cwd at the cap
  const b = await pairedAgent(p, "box-cap2", seed(1000, () => "/" + "d".repeat(6000)));
  for (const t of ["list_index", "hello"] as const) {
    const m = await p.request(b.agentId, { t });
    expect(Buffer.byteLength(JSON.stringify(m))).toBeLessThan(700 * 1024);
  }
}, 15_000);

test("sessions inside $HARELAY_HOME are refused outside a registered bot's home", async () => {
  const p = await phone();
  const { agentId, home } = await pairedAgent(p, "box-homeguard");
  mkdirSync(join(home, "other"));
  mkdirSync(join(home, "bots", "ghost"), { recursive: true });
  for (const cwd of [home, join(home, "other"), join(home, "bots"), join(home, "bots", "ghost")]) {
    expect(await p.request(agentId, { t: "start_session", harness: "fake", cwd })).toMatchObject({ t: "error", code: "bad_cwd" });
  }
  const bot = ((await p.request(agentId, { t: "bot_add", name: "B", avatar: "b", color: "#000000", harness: "fake", instructions: "" })) as any).index.bots[0];
  mkdirSync(join(home, "bots", bot.id, "sub"));
  expect(await p.request(agentId, { t: "start_session", harness: "fake", cwd: join(home, "bots", bot.id, "sub") })).toMatchObject({ t: "session_started" });
});

test("restart: sessions come back dormant with the same sid and wake on send", async () => {
  const p = await phone();
  const { agent, agentId, home } = await pairedAgent(p, "box-restart");
  const s = (await p.request(agentId, { t: "start_session", harness: "fake", cwd: PROJ })) as any;
  await p.request(agentId, { t: "send", sid: s.sid, text: "hi" });
  await p.waitFor(isEvent(s.sid, (ev) => ev.k === "session_state" && ev.state === "idle"));
  await agent.stop();

  await bootAgent(home);
  const idx = await indexOf(p, agentId);
  expect(idx.sessions).toMatchObject([{ sid: s.sid, state: "dormant", title: "hi", cwd: PROJ }]);
  expect(((await p.request(agentId, { t: "hello" })) as any).liveSessions).toMatchObject([{ sid: s.sid, state: "dormant" }]);
  expect(await p.request(agentId, { t: "send", sid: s.sid, text: "again" })).toMatchObject({ t: "ok" });
  await p.waitFor(isEvent(s.sid, (ev) => ev.k === "text" && ev.text === "echo: again"));
});

test("workspace: fs and git round trip through the relay", async () => {
  const p = await phone();
  const { agentId } = await pairedAgent(p, "box-ws");
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "harelay-ws-")));
  const git = (...a: string[]) => expect(Bun.spawnSync(["git", "-C", repo, "-c", "user.email=a@b", "-c", "user.name=a", ...a]).exitCode).toBe(0);
  git("init", "-q", "-b", "main");
  writeFileSync(join(repo, "a.txt"), "one\n");
  git("add", "a.txt");
  git("commit", "-q", "-m", "init");
  const big = Array.from({ length: 400 * 1024 / 64 }, (_, i) => `${String(i).padStart(8, "0")} ${"x".repeat(54)}\n`).join("");
  writeFileSync(join(repo, "big.txt"), big);
  const id = ((await p.request(agentId, { t: "project_add", path: repo })) as any).index.projects[0].id;
  const root = { project: id };

  const ls = (await p.request(agentId, { t: "fs_list", root, path: "" })) as any;
  expect(ls).toMatchObject({ t: "fs_entries", truncated: false });
  expect(ls.entries.map((e: any) => e.name)).toContain("a.txt");

  const f = (await p.request(agentId, { t: "fs_read", root, path: "a.txt" })) as any;
  expect(f).toMatchObject({ t: "fs_file", content: "one\n", binary: false });
  expect(await p.request(agentId, { t: "fs_write", root, path: "a.txt", content: "two\n", baseHash: f.hash })).toMatchObject({ t: "fs_written" });
  expect(await p.request(agentId, { t: "fs_write", root, path: "a.txt", content: "three\n", baseHash: f.hash })).toMatchObject({ t: "error", code: "conflict" });
  expect(await p.request(agentId, { t: "fs_write", root, path: "a.txt", content: "x", baseHash: "nope" })).toMatchObject({ t: "error", code: "bad_request" });

  const st = (await p.request(agentId, { t: "git_status", root })) as any;
  expect(st).toMatchObject({ t: "git_status", branch: "main", truncated: false });
  expect(st.entries).toContainEqual({ path: "a.txt", status: "M" });
  const d = (await p.request(agentId, { t: "git_diff", root, path: "a.txt" })) as any;
  expect(d).toMatchObject({ t: "git_diff", truncated: false });
  expect(d.diff).toContain("+++ b/a.txt");

  expect(await p.request(agentId, { t: "fs_read", root, path: "../x" })).toMatchObject({ t: "error", code: "forbidden" });
  expect(await p.request(agentId, { t: "fs_read", root: { project: "nope" }, path: "a.txt" })).toMatchObject({ t: "error", code: "not_found" });

  const b = (await p.request(agentId, { t: "fs_read", root, path: "big.txt" })) as any;
  expect(b.t).toBe("fs_file");
  expect(b.content.length).toBe(big.length);
  expect(b.content === big).toBe(true);
});

test("a reply too big for one relay frame is a too_large error, and the agent stays connected", async () => {
  const p = await phone();
  const logs: string[] = [];
  const home = makeHome("box-frame");
  const { url, done } = startPairing(home);
  const agentId = await p.pair(await url);
  await done;
  const agent = new Agent(home, [new FakeAdapter(PROJ)], (m) => logs.push(m));
  cleanup.push(() => agent.stop());
  await agent.start();
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "harelay-frame-")));
  writeFileSync(join(repo, "quotes.txt"), '"'.repeat(500 * 1024)); // JSON-escapes to 1 MiB, ~1.4 MiB sealed
  const id = ((await p.request(agentId, { t: "project_add", path: repo })) as any).index.projects[0].id;
  expect(await p.request(agentId, { t: "fs_read", root: { project: id }, path: "quotes.txt" })).toMatchObject({ t: "error", code: "too_large" });
  expect(await p.request(agentId, { t: "hello" })).toMatchObject({ t: "agent_info" });
  expect(logs.filter((l) => l.includes("offline") || l.includes("reconnecting"))).toEqual([]);
});

test.skipIf(process.platform === "win32")("list_projects does not block on a FIFO history cwd", async () => {
  const ff = join(realpathSync(mkdtempSync(join(tmpdir(), "harelay-fifo-"))), "ff");
  Bun.spawnSync(["mkfifo", ff]);
  const hist: HarnessAdapter = {
    name: "hist", available: async () => true, start: async () => { throw new Error("x"); },
    listSessions: async () => [{ id: "1", title: "", cwd: ff, updatedAt: 5 }],
  };
  const p = await phone();
  const home = makeHome("box-fifo");
  const { url, done } = startPairing(home);
  const agentId = await p.pair(await url);
  await done;
  const agent = new Agent(home, [hist], () => {});
  cleanup.push(() => agent.stop());
  await agent.start();
  expect(await p.request(agentId, { t: "list_projects" })).toMatchObject({ t: "projects" });
});

test("approval levels and models over the relay: read level, allow-for-session, list_models, bot defaults", async () => {
  const p = await phone();
  const { agentId, fake } = await pairedAgent(p, "box-approval");
  expect(await p.request(agentId, { t: "list_models", harness: "fake" })).toEqual({
    t: "models", reqId: expect.any(String), harness: "fake", items: [{ id: "fake-small", name: "Fake Small" }, { id: "fake-large", name: "Fake Large" }],
  });
  expect(await p.request(agentId, { t: "list_models", harness: 3 as never })).toMatchObject({ t: "error", code: "bad_request" });
  expect(await p.request(agentId, { t: "start_session", harness: "fake", cwd: PROJ, approval: "all" as never })).toMatchObject({ t: "error", code: "bad_request" });

  const { sid } = (await p.request(agentId, { t: "start_session", harness: "fake", cwd: PROJ, approval: "read", model: "fake-large" })) as { sid: string };
  expect(fake.started.at(-1)).toMatchObject({ model: "fake-large", approval: "read" });
  await p.request(agentId, { t: "send", sid, text: "ask read Read" });
  const auto = await p.waitFor(isEvent(sid, (ev) => ev.k === "approval_auto"));
  expect((auto.msg as any).ev).toEqual({ k: "approval_auto", approvalId: "ap-1", tool: "Read", input: { kind: "read", key: "Read" }, why: "read" });
  await p.waitFor(isEvent(sid, (ev) => ev.k === "session_state" && ev.state === "idle"));

  await p.request(agentId, { t: "send", sid, text: "ask exec Bash" });
  const ap = await p.waitFor(isEvent(sid, (ev) => ev.k === "approval_request"));
  expect((ap.msg as any).ev).toMatchObject({ kind: "exec", key: "Bash" });
  expect(await p.request(agentId, { t: "approval_response", sid, approvalId: "ap-2", decision: "allow", scope: "session" })).toMatchObject({ t: "ok" });
  await p.waitFor(isEvent(sid, (ev) => ev.k === "session_state" && ev.state === "idle"));
  await p.request(agentId, { t: "send", sid, text: "ask exec Bash" });
  await p.waitFor(isEvent(sid, (ev) => ev.k === "approval_auto" && ev.why === "session"));

  expect(await p.request(agentId, { t: "session_update", sid, approval: "nope" as never })).toMatchObject({ t: "error", code: "bad_request" });
  const idx = (await p.request(agentId, { t: "session_update", sid, approval: "yolo", model: "" })) as any;
  expect(idx.index.sessions.find((s: any) => s.sid === sid)).toMatchObject({ approval: "yolo" });
  expect(idx.index.sessions.find((s: any) => s.sid === sid).model).toBeUndefined();

  const bots = (await p.request(agentId, { t: "bot_add", name: "B", avatar: "🤖", color: "#112233", harness: "fake", instructions: "", model: "fake-small", approval: "trust" })) as any;
  const bot = bots.index.bots[0];
  expect(bot).toMatchObject({ model: "fake-small", approval: "trust" });
  await p.request(agentId, { t: "bot_open", id: bot.id });
  expect(fake.started.at(-1)).toMatchObject({ model: "fake-small", approval: "trust" });
  await p.request(agentId, { t: "start_session", harness: "fake", botId: bot.id, approval: "normal" });
  expect(fake.started.at(-1)).toMatchObject({ model: "fake-small", approval: "normal" });
  expect(await p.request(agentId, { t: "bot_update", id: bot.id, model: "x".repeat(201) })).toMatchObject({ t: "error", code: "bad_request" });
});

test("start_session inherits the bot's model only on the bot's own harness (the level always)", async () => {
  const p = await phone();
  const home = makeHome("box-bot-model");
  const { url, done } = startPairing(home);
  const agentId = await p.pair(await url);
  await done;
  const fake = new FakeAdapter(PROJ), other = new FakeAdapter(PROJ, "fake2");
  const agent = new Agent(home, [fake, other], () => {});
  cleanup.push(() => agent.stop());
  await agent.start();
  const bots = (await p.request(agentId, { t: "bot_add", name: "B", avatar: "🤖", color: "#112233", harness: "fake", instructions: "", model: "fake-small", approval: "read" })) as any;
  const botId = bots.index.bots[0].id;
  await p.request(agentId, { t: "start_session", harness: "fake2", botId });
  expect(other.started.at(-1)).toMatchObject({ approval: "read" });
  expect(other.started.at(-1)?.model).toBeUndefined();
  await p.request(agentId, { t: "start_session", harness: "fake", botId });
  expect(fake.started.at(-1)).toMatchObject({ model: "fake-small", approval: "read" });
});

test("automations survive creator archival, resume only their own harness and deliver durable inbox results", async () => {
  const p = await phone();
  const {home, agentId, agent} = await pairedAgent(p, "automations");
  const {sid} = await agent.sessions.start("fake", PROJ, {model: "fake-small"});
  const db = new Automations(home);
  try {
    for (const name of ["first", "second"]) {
      db.define(sid, {name, prompt: `result for ${name}`});
      db.action(sid, name, "run");
    }
    await agent.sessions.update(sid, {archived: true});
    const waitForResults = async (count: number) => {
      const deadline = Date.now() + 6000;
      while (db.receipts().length < count && Date.now() < deadline) await Bun.sleep(25);
      expect(db.receipts()).toHaveLength(count);
    };
    await waitForResults(2);
    const [first, second] = db.catalog();
    const native = [sid, first.id, second.id].map(id => agent.registry.session(id)?.resumeId);
    expect(native.every(Boolean)).toBe(true);
    expect(new Set(native).size).toBe(3);
    expect(agent.registry.session(first.id)).toMatchObject({automation:true, model:"fake-small", cwd:PROJ});
    await agent.stop();
    const {fake} = await bootAgent(home);
    await p.request(agentId, {t:"task_action", id:first.id, action:"run"});
    await waitForResults(3);
    expect(fake.started.map(call => call.resumeId)).toEqual([native[1]]);
    const result = db.receipts()[0];
    expect(result).toMatchObject({taskId:first.id, status:"completed"});
    expect(await p.request(agentId, {t:"task_action", id:first.id, action:"delete"})).toMatchObject({t:"index", index:{tasks:[{id:second.id}]}});
    expect(await p.request(agentId, {t:"task_result", id:result.id})).toMatchObject({t:"task_output", body:"echo: [自动化 · first]\nresult for first"});
    expect(p.inbox.some(isEvent(sid, ev => ev.k === "user_text"))).toBe(false);
  } finally { db.close(); }
}, 15000);

test("session MCP sends snapshots to the paired inbox and the relay delivers large images on demand", async () => {
  const p = await phone();
  const { agent, agentId, fake } = await pairedAgent(p, "image-inbox");
  await agent.sessions.start("fake", PROJ);
  const config = (fake.started[0] as HarnessStart).automation!;
  const mcp = new Client({name: "image-test", version: "1"});
  const icon = readFileSync(join(import.meta.dir, "../../web/public/icon-192.png"));
  const large = Buffer.concat([icon, Buffer.alloc(1024 * 1024, 42)]);
  writeFileSync(join(PROJ, "chart.png"), large);
  writeFileSync(join(PROJ, "icon.png"), icon);
  try {
    await mcp.connect(new StdioClientTransport(config));
    expect((await mcp.listTools()).tools.map(t => t.name)).toContain("send_images");
    const send = (paths: string[]) => mcp.callTool({name:"send_images", arguments:{paths, caption:"Reports"}});
    expect((await send(["icon.png","absent.png"])).isError).toBe(true);
    expect((await indexOf(p,agentId)).results).toEqual([]);
    expect((await send(["chart.png","icon.png"])).isError).not.toBe(true);
    unlinkSync(join(PROJ,"chart.png"));
    const [receipt] = (await indexOf(p,agentId)).results;
    expect(receipt).toMatchObject({kind:"images", imageCount:2, preview:"Reports"});
    expect(JSON.stringify(receipt)).not.toContain("base64");
    const detail = await p.request(agentId,{t:"task_result",id:receipt.id});
    if (detail.t !== "task_output" || !detail.images) throw Error("missing attachments");
    expect(detail.images.map(image => image.name)).toEqual(["chart.png","icon.png"]);
    const fetchChunk = (resultId: number, offset: number) => p.request(agentId,
      {t:"inbox_image",resultId,imageId:detail.images![0].id,offset});
    let data = "";
    for (let offset=0; offset<large.length; offset+=INBOX_IMAGE_CHUNK_BYTES) {
      const chunk = await fetchChunk(receipt.id,offset);
      if (chunk.t !== "inbox_image_chunk") throw Error("missing chunk");
      data += chunk.data;
    }
    expect(Buffer.from(data,"base64").equals(large)).toBe(true);
    expect(await fetchChunk(receipt.id+1,0)).toMatchObject({t:"error", code:"not_found"});
    expect(await fetchChunk(receipt.id,1)).toMatchObject({t:"error", code:"bad_request"});
  } finally { await mcp.close(); }
});

test("cross-worker transfer pins a commit and returns only the delegated turn, even after a lost acknowledgement", async () => {
  const p = await phone();
  const source = await pairedAgent(p,"transfer-source"), target = await pairedAgent(p,"transfer-target");
  const dir = realpathSync(mkdtempSync(join(tmpdir(),"harelay-transfer-project-")));
  const git = (...args: string[]) => {
    const r = Bun.spawnSync(["git","-C",dir,...args]);
    expect(r.exitCode).toBe(0);
    return r.stdout.toString().trim();
  };
  git("init","-q");
  git("-c","user.name=test","-c","user.email=test@example.com","commit","--allow-empty","-qm","baseline");
  const commit = git("rev-parse","HEAD");
  const project = target.agent.registry.addProject({path:dir});
  const {sid} = await source.agent.sessions.start("fake",dir);
  const mcp = new Client({name:"transfer-test",version:"1"});
  const config = (source.fake.started[0] as HarnessStart).automation!;
  let draftId: string;
  try {
    await mcp.connect(new StdioClientTransport(config));
    const result = await mcp.callTool({name:"prepare_transfer",arguments:{target:"transfer-target",project:project.name,title:"Mac compatibility",text:"Check the runtime"}});
    const content = result.content as {text:string}[];
    const link = new URL(JSON.parse(content[0].text).url);
    draftId = new URLSearchParams(link.hash.slice(1)).get("transfer")!;
    expect(link.pathname).toBe("/s/"+source.agentId+"/"+sid);
    expect(link.href).not.toContain("runtime");
    expect(await p.request(source.agentId,{t:"transfer_template",id:draftId,sid})).toMatchObject({draft:{commit,title:"Mac compatibility"}});
    expect(await p.request(source.agentId,{t:"transfer_template",id:draftId,sid:"other"})).toMatchObject({code:"not_found"});
  } finally { await mcp.close(); }
  const transfer = {id:draftId,sourceAgent:source.agentId,sourceSid:sid,targetAgent:target.agentId,
    project:project.id,harness:"fake",title:"Mac compatibility",text:"Check the runtime",commit};
  const save = await p.request(source.agentId,{t:"transfer_save",transfer});
  expect(save).toMatchObject({receipt:{state:"pending"}});
  const deliveryIssue = {state:"pending" as const,result:"目标项目尚无指定提交"};
  expect(await p.request(source.agentId,{t:"transfer_note",id:transfer.id,receipt:deliveryIssue})).toMatchObject({t:"ok"});
  expect(await p.request(source.agentId,{t:"transfer_draft",id:transfer.id})).toMatchObject({receipt:deliveryIssue});
  const accepted = await Promise.all([1,2].map(() => p.request(target.agentId,{t:"transfer_receive",transfer})));
  if (accepted[0].t !== "transfer_receipt" || !accepted[0].receipt.sid) throw Error("missing receiver");
  const dest = accepted[0].receipt.sid;
  expect(accepted[1]).toMatchObject({receipt:{sid:dest}});
  await p.waitFor(isEvent(dest, e => e.k === "turn_end"));
  const result = await p.request(target.agentId,{t:"transfer_status",id:transfer.id});
  if (result.t !== "transfer_receipt") throw Error("missing receipt");
  expect(result.receipt).toMatchObject({state:"completed",sid:dest});
  expect(result.receipt.result).toContain("Check the runtime");
  expect(await p.request(source.agentId,{t:"transfer_note",id:transfer.id,receipt:result.receipt})).toMatchObject({t:"ok"});
  await p.request(source.agentId,{t:"transfer_note",id:transfer.id,receipt:{sid:dest,state:"queued"}});
  await p.request(source.agentId,{t:"transfer_note",id:transfer.id,receipt:deliveryIssue});
  expect(await p.request(source.agentId,{t:"transfer_list",sid})).toMatchObject({cards:[{id:transfer.id,state:"completed",sid:dest}]});
  expect(await p.request(target.agentId,{t:"transfer_receive",transfer:{...transfer,text:"different"}})).toMatchObject({code:"conflict"});
  expect(target.agent.registry.session(dest)?.cwd).not.toBe(dir);
  expect(target.fake.started).toHaveLength(1);
  writeFileSync(join(dir,"local.txt"),"committed on target");
  git("add","local.txt");
  git("-c","user.name=test","-c","user.email=test@example.com","commit","-qm","target is ahead");
  const targetHead = git("rev-parse","HEAD"), branch = git("branch","--show-current");
  writeFileSync(join(dir,"local.txt"),"work in progress");
  const {sid: existing} = await target.agent.sessions.start("fake",dir,{projectId:project.id});
  const another = {...transfer,existingSid:existing,id:crypto.randomUUID(),text:"Second check"};
  await target.agent.sessions.send(existing,"approve earlier-turn");
  await p.waitFor(isEvent(existing, e => e.k === "approval_request"));
  expect(await p.request(target.agentId,{t:"transfer_receive",transfer:another})).toMatchObject({receipt:{state:"queued",sid:existing}});
  expect(await p.request(target.agentId,{t:"transfer_status",id:another.id})).toMatchObject({receipt:{state:"queued"}});
  await p.request(target.agentId,{t:"approval_response",sid:existing,approvalId:"ap-1",decision:"allow"});
  await p.waitFor(isEvent(existing,e=>e.k==="text" && e.text.includes("Second check")));
  const next = await p.request(target.agentId,{t:"transfer_status",id:another.id});
  if (next.t !== "transfer_receipt") throw Error("missing existing session receipt");
  expect(next.receipt.state).toBe("completed");
  expect(next.receipt.sid).toBe(existing);
  expect(next.receipt.result).toContain("Second check");
  const tree = git("worktree","list","--porcelain").split("\n").find(line => line.startsWith("worktree ") && line.endsWith("/"+another.id))!.slice(9);
  expect(next.receipt.result).toContain(JSON.stringify(tree));
  expect(git("-C",tree,"rev-parse","HEAD")).toBe(commit);
  expect(existsSync(join(tree,"local.txt"))).toBe(false);
  expect(git("rev-parse","HEAD")).toBe(targetHead);
  expect(git("branch","--show-current")).toBe(branch);
  expect(readFileSync(join(dir,"local.txt"),"utf8")).toBe("work in progress");
  expect(await p.request(target.agentId,{t:"transfer_receive",transfer:another})).toMatchObject({receipt:{state:"completed",sid:existing}});
  expect(target.fake.started).toHaveLength(2);
  // An older receiver can already start pinned new sessions. Switching a pending handoff
  // retains the original specification and ID except for the selected session.
  const retry = {...another,id:crypto.randomUUID()};
  await p.request(source.agentId,{t:"transfer_save",transfer:retry});
  await p.request(source.agentId,{t:"transfer_note",id:retry.id,receipt:deliveryIssue});
  const switched = await p.request(source.agentId,{t:"transfer_new_session",id:retry.id});
  if (switched.t !== "transfer_details") throw Error("missing retargeted transfer");
  const {existingSid, ...expected} = retry;
  expect(switched.transfer).toEqual(expected);
  expect(switched.receipt).toEqual({state:"pending"});
  expect(await p.request(source.agentId,{t:"transfer_new_session",id:retry.id})).toMatchObject({transfer:expected});
  const fresh = await p.request(target.agentId,{t:"transfer_receive",transfer:switched.transfer});
  if (fresh.t !== "transfer_receipt" || !fresh.receipt.sid) throw Error("missing new receiver");
  expect(fresh.receipt.sid).not.toBe(existingSid);
  await p.request(source.agentId,{t:"transfer_note",id:retry.id,receipt:fresh.receipt});
  expect(await p.request(source.agentId,{t:"transfer_new_session",id:retry.id})).toMatchObject({receipt:fresh.receipt});
  expect(await p.request(target.agentId,{t:"transfer_receive",transfer:retry})).toMatchObject({code:"conflict"});
  // Once an existing session has accepted, a stale browser cannot redirect it.
  await p.request(source.agentId,{t:"transfer_save",transfer:another});
  await p.request(source.agentId,{t:"transfer_note",id:another.id,receipt:next.receipt});
  expect(await p.request(source.agentId,{t:"transfer_new_session",id:another.id})).toMatchObject({transfer:{existingSid:existing},receipt:{state:"completed",sid:existing}});
  expect(await p.request(target.agentId,{t:"transfer_receive",transfer:{...transfer,id:crypto.randomUUID(),commit:"a".repeat(40)}})).toMatchObject({code:"conflict"});
  await target.agent.stop();
  const reconnected = await bootAgent(target.home);
  expect(await p.request(target.agentId,{t:"transfer_receive",transfer})).toMatchObject({receipt:{state:"completed",sid:dest}});
  expect(reconnected.fake.started).toHaveLength(0);

});

test("group work survives closing the browser, uses its own Bot session, and delivers one result", async () => {
  const phone1=await phone(), host=await pairedAgent(phone1,"group-host"), remote=await pairedAgent(phone1,"group-bot");
  const project=remote.agent.registry.addProject({path:PROJ});
  const bot=remote.agent.registry.addBot({name:"Tester",avatar:"🐇",color:"#123456",harness:"fake",instructions:"Report tests"},["fake"]);
  const member={id:crypto.randomUUID(),bot:bot.id,project:project.id,name:bot.name,worker:remote.agentId};
  const group=crypto.randomUUID(), info={id:group,name:"Compatibility",lead:member.id,members:[member]};
  expect(await phone1.request(host.agentId,{t:"group_create",info})).toMatchObject({t:"ok"});
  const post={id:crypto.randomUUID(),text:"Check the project",kind:"task" as const};
  for(let i=0;i<2;i++) expect(await phone1.request(host.agentId,{t:"group_post",group,post})).toMatchObject({t:"ok"});
  expect(await phone1.request(remote.agentId,{t:"group_bind",host:host.agentId,group,member})).toMatchObject({t:"ok"});
  phone1.stop();
  await Bun.sleep(6800);
  await phone1.connect();
  const page=await phone1.request(host.agentId,{t:"group_read",group});
  if(page.t!=="group_page")throw Error(JSON.stringify(page));
  expect(page.entries.map(e=>[e.kind,e.state])).toEqual([["task","completed"],["reply",null]]);
  expect(page.entries[1].text).toContain("Check the project");
  const record=remote.agent.registry.session(page.entries[0].sid!);
  expect(record).toMatchObject({groupMember:member.id,botId:bot.id,projectId:project.id});
  expect(remote.fake.started).toHaveLength(1);
  expect(await phone1.request(host.agentId,{t:"group_read",group,search:"project"})).toMatchObject({entries:[{id:post.id},{kind:"reply"}]});
  const mcp=new Client({name:"group-tools",version:"1"});
  try {
    await mcp.connect(new StdioClientTransport((remote.fake.started[0] as HarnessStart).automation!));
    const result=await mcp.callTool({name:"group_question",arguments:{text:"Publish these results?"}});
    expect(result.isError).toBeFalsy();
    const pending=await phone1.request(host.agentId,{t:"group_read",group});
    if(pending.t!=="group_page")throw Error("missing question");
    const question=pending.open.find(e=>e.kind==="question")!;
    const answer={id:crypto.randomUUID(),kind:"decision" as const,parent:question.id,text:"Publish tomorrow"};
    expect(await phone1.request(host.agentId,{t:"group_post",group,post:answer})).toMatchObject({t:"ok"});
    expect(await phone1.request(host.agentId,{t:"group_post",group,post:{...answer,id:crypto.randomUUID()}})).toMatchObject({code:"conflict"});
  }finally{await mcp.close();}
},25000);

test("two browsers of the host can settle a remote group tool approval only once", async () => {
  const browser = await phone(), other = await phone();
  const host = await pairedAgent(browser, "group-host-approvals", home => {
    savePeers(home, [...loadPeers(home), {id:other.id,name:"second browser",pairedAt:Date.now()}]);
  });
  const remote = await pairedAgent(browser, "group-worker-approvals");
  const start = remote.fake.start.bind(remote.fake);
  remote.fake.start = async opts => {
    const session = await start(opts);
    const send = session.send.bind(session);
    session.send = () => send("approve verify-build");
    return session;
  };
  const project=remote.agent.registry.addProject({path:PROJ});
  const bot=remote.agent.registry.addBot({name:"Tester",avatar:"🐇",color:"#123456",harness:"fake",instructions:"",approval:"normal"},["fake"]);
  const member={id:crypto.randomUUID(),bot:bot.id,project:project.id,name:bot.name,worker:remote.agentId};
  const group=crypto.randomUUID(), info={id:group,name:"Approvals",lead:member.id,members:[member]};
  await browser.request(host.agentId,{t:"group_create",info});
  await browser.request(remote.agentId,{t:"group_bind",host:host.agentId,group,member});
  await browser.request(host.agentId,{t:"group_post",group,post:{id:crypto.randomUUID(),text:"Run a check",kind:"task"}});
  const waitEntry = async (check: (e: import("@harelay/protocol").GroupEntry)=>boolean) => {
    for (let i=0;i<65;i++) {
      const page=await other.request(host.agentId,{t:"group_read",group});
      if (page.t!=="group_page") throw Error(JSON.stringify(page));
      const entry=page.entries.find(check);
      if(entry)return entry;
      await Bun.sleep(200);
    }
    throw Error("group entry timed out");
  };
  const approval=await waitEntry(e=>!!e.permission && e.state==="open");
  expect(approval.text).toContain("verify-build");
  const respond=(p:PhoneSim,permit:"allow"|"deny")=>p.request(host.agentId,{t:"group_post",group,post:{
    id:crypto.randomUUID(),kind:"decision",text:permit,parent:approval.id,permit,
  }});
  expect(await respond(other,"allow")).toMatchObject({t:"ok"});
  expect(await respond(browser,"deny")).toMatchObject({code:"conflict"});
  const complete=await waitEntry(e=>e.kind==="task" && e.state==="completed");
  await browser.waitFor(isEvent(complete.sid!,ev=>ev.k==="tool_result" && ev.ok));
  expect(remote.fake.started).toHaveLength(1);
},30000);

test("project notes are shared by sessions on one registered project and preserve the source", async () => {
  const p = await phone(), {agent, fake} = await pairedAgent(p,"project-notes");
  const project = agent.registry.addProject({path:PROJ});
  const other = agent.registry.addProject({path:realpathSync(mkdtempSync(join(tmpdir(),"harelay-private-notes-")))});
  const run=async (root: typeof project) => {
    const {sid}=await agent.sessions.start("fake",root.path,{projectId:root.id});
    const mcp=new Client({name:"notes-test",version:"1"});
    await mcp.connect(new StdioClientTransport((fake.started.at(-1) as HarnessStart).automation!));
    cleanup.push(()=>mcp.close());
    return {sid, async tool(name:string,text:string) {
      const result=await mcp.callTool({name,arguments:{text}});
      if(result.isError)throw Error(JSON.stringify(result.content));
      return JSON.parse((result.content as {text:string}[])[0].text);
    }};
  };
  const a=await run(project), b=await run(project), c=await run(other);
  const note=await a.tool("project_note","Build the macOS release on an arm64 worker");
  expect(await b.tool("project_search","arm64")).toMatchObject([{id:note.id,session:a.sid}]);
  expect(await c.tool("project_search","arm64")).toEqual([]);
});

test("cancelling a group assignment before a disconnected worker returns never starts a harness", async () => {
  const p=await phone(), host=await pairedAgent(p,"group-cancel-host"), remote=await pairedAgent(p,"group-cancel-worker");
  const project=remote.agent.registry.addProject({path:PROJ});
  const bot=remote.agent.registry.addBot({name:"Builder",avatar:"B",color:"#123456",harness:"fake",instructions:""},["fake"]);
  const member={id:crypto.randomUUID(),bot:bot.id,project:project.id,name:bot.name,worker:remote.agentId};
  const group=crypto.randomUUID(), job=crypto.randomUUID();
  await p.request(host.agentId,{t:"group_create",info:{id:group,name:"Build",members:[member],lead:member.id}});
  await p.request(host.agentId,{t:"group_post",group,post:{id:job,kind:"task",text:"build"}});
  await p.request(host.agentId,{t:"group_cancel",group,job});
  await p.request(remote.agentId,{t:"group_bind",group,host:host.agentId,member});
  for(let i=0;i<50;i++){
    const page=await p.request(host.agentId,{t:"group_read",group});
    if(page.t==="group_page" && page.entries[0].state==="interrupted"){
      expect(remote.fake.started).toHaveLength(0);
      return;
    }
    await Bun.sleep(150);
  }
  throw Error("worker did not acknowledge cancellation");
},12000);

test("two clients on one terminal-driven session: a retry is deduplicated, both clients see the original terminal's messages", async () => {
  const a = await phone(), b = await phone(), home = makeHome("box-control");
  for (const p of [a, b]) {
    const { url, done } = startPairing(home);
    await p.pair(await url);
    await done;
  }
  const fake = new ControlledFake(PROJ);
  const agent = new Agent(home, [fake], () => {});
  cleanup.push(() => agent.stop());
  await agent.start();
  const id = agent.deviceId;
  const { sid } = (await a.request(id, { t: "start_session", harness: "fake", cwd: PROJ, resumeId: "native-2" })) as any;
  for (const p of [a, b]) {
    const r = (await p.request(id, { t: "sync", sid, lastSeq: 0 })) as any;
    expect(r.readOnly).toMatchObject({ pid: 4242, by: "terminal" });
    expect(r.events.map((e: any) => e.ev)).toEqual(fake.history);
  }
  const req = { t: "enqueue" as const, sid, id: crypto.randomUUID(), text: "hi", terminal: {pid:4242,startedAt:1} };
  expect((await b.request(id, req)).t).toBe("ok");
  expect((await b.request(id, req)).t).toBe("ok");
  for (let i = 0; i < 100 && !fake.delivered.length; i++) await Bun.sleep(5);
  expect(fake.delivered).toHaveLength(1);
  fake.write({k:"user_text",text:"hi"});
  fake.ack(fake.delivered[0].id);
  fake.write({k:"text",text:"reply from terminal"});
  for (const p of [a,b]) await p.waitFor(isEvent(sid, ev => ev.k === "text" && ev.text === "reply from terminal"));
  expect(await a.request(id, {t:"takeover", sid})).toMatchObject({code:"read_only"});
  expect(fake.started).toHaveLength(0);
}, 10000);
