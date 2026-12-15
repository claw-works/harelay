import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FILE_PREVIEW_CHUNK_BYTES, MAX_FILE_PREVIEW_BYTES, RelayClient, decodePairFragment, deviceIdOf, generateIdentity, ready } from "@harelay/protocol";
import { createRelay } from "@harelay/relay";
import { Agent } from "@harelay/agent/src/agent";
import { FakeAdapter } from "@harelay/agent/src/adapters/fake";
import { runPairing } from "@harelay/agent/src/pair";
import { saveConfig, saveIdentity } from "@harelay/agent/src/store";
import { HarelayError } from "@harelay/agent/src/errors";

const PROJ = realpathSync(mkdtempSync(join(tmpdir(), "harelay-web-proj-")));
import { createStore, historyKey, sessionKey, type Store } from "../src/lib/store";
import { HISTORY_PAGE_SIZE, Net, RequestError } from "../src/lib/net";
import type { Snapshot, TranscriptCache } from "../src/lib/transcript-cache";
import { loadCache, memoryKV, type KV } from "../src/lib/storage";

await ready;

let relay: ReturnType<typeof createRelay>;
const cleanup: (() => unknown)[] = [];
beforeAll(() => { relay = createRelay({ port: 0, authPerMinPerIp: 1000 }); });
afterAll(async () => {
  for (const f of cleanup.reverse()) await f();
  relay.stop();
});

function phone(extra: Record<string, number> = {}, cache?: KV) {
  const store = createStore();
  const net = new Net(generateIdentity(), store, { requestTimeoutMs: 2000, heartbeatMs: 60_000, maxBackoffMs: 100, cache, ...extra });
  net.start();
  cleanup.push(() => net.stop());
  return { store, net };
}

async function until(pred: () => boolean, ms = 3000) {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(10)) if (pred()) return;
  throw new Error("condition not met in time");
}

async function pairedAgent(nets: Net[], name: string, confirm?: () => Promise<boolean>, agentFirst = false) {
  const home = join(mkdtempSync(join(tmpdir(), "harelay-web-")), "home");
  saveIdentity(home, generateIdentity());
  saveConfig(home, { relay: relay.url, name, projects: [PROJ] });
  let agentId = "";
  const agent = new Agent(home, [new FakeAdapter(PROJ)], () => {});
  cleanup.push(() => agent.stop());
  if (agentFirst) await agent.start();
  for (const net of nets) {
    let gotUrl!: (u: string) => void;
    const url = new Promise<string>((r) => (gotUrl = r));
    const done = runPairing(home, { onUrl: gotUrl, confirm });
    done.catch(() => {}); // awaited below on success; on rejection net.pair throws first
    const payload = decodePairFragment(new URL(await url).hash)!;
    agentId = payload.agentId;
    const saved = await net.pair(payload, "test-phone");
    expect(saved).toMatchObject({ id: agentId, name, relay: relay.url });
    await done;
  }
  if (!agentFirst) await agent.start();
  return { agent, agentId, home };
}

const session = (store: Store, agentId: string, sid: string) => store.sessions.value[sessionKey(agentId, sid)];
const texts = (store: Store, agentId: string, sid: string) =>
  (session(store, agentId, sid)?.events ?? []).flatMap((e) => (e.ev.k === "text" ? [e.ev.text] : []));

test("pair, refresh, start a session, chat", async () => {
  const { store, net } = phone();
  const { agentId } = await pairedAgent([net], "box-1");
  await net.refresh(agentId);
  expect(store.agents.value[agentId]).toMatchObject({ name: "box-1", harnesses: ["fake"], reachable: true, relayStatus: "online" });
  const sid = await net.startSession(agentId, "fake", PROJ);
  net.setTranscripts([sessionKey(agentId, sid)]);
  await net.send(agentId, sid, "hi");
  await until(() => texts(store, agentId, sid).includes("echo: hi") && session(store, agentId, sid).state === "idle");
});

test("single and multi-image messages reach the harness with only thumbnails synced back", async () => {
  const { store, net } = phone();
  const { agentId } = await pairedAgent([net], "box-image");
  const sid = await net.startSession(agentId, "fake", PROJ);
  const image = { mimeType: "image/png" as const, data: "iVBORw0KGgo=", preview: "/9j/" };
  const originalId = new Bun.CryptoHasher("sha256").update(image.data).digest("hex");
  await expect(net.send(agentId, sid, "", [image, { ...image, data: "broken" }])).rejects.toMatchObject({ code: "bad_request" });
  await net.send(agentId, sid, "", [image]);
  net.setTranscripts([sessionKey(agentId, sid)]);
  await net.sync(agentId, sid);
  expect(texts(store, agentId, sid)).toContain("echo: [图片]");
  expect(session(store, agentId, sid).events.filter(({ ev }) => ev.k === "user_text").map(({ ev }) => ev)).toEqual([
    { k: "user_text", text: "", image: { preview: image.preview, originalId } },
  ]);
  await net.send(agentId, sid, "both", [image, { ...image, preview: "/9j/abcd" }]);
  await net.sync(agentId, sid);
  expect(texts(store, agentId, sid)).toContain("echo: both [图片] [图片]");
  expect(session(store, agentId, sid).events.map(({ ev }) => ev)).toContainEqual({
    k: "user_text", text: "both", images: [{ preview: image.preview, originalId }, { preview: "/9j/abcd", originalId }],
  });
  const data = await net.request(agentId, { t: "chat_image", sid, imageId: originalId });
  expect(data).toMatchObject({ t: "chat_image_data", data: image.data, mimeType: image.mimeType });
  await expect(net.request(agentId, { t: "chat_image", sid: "different-session", imageId: originalId }))
    .rejects.toMatchObject({ code: "not_found" });
});

test("reopening a cached transcript paints offline and syncs just the missing events", async () => {
  const agentId = "machine", sid = "chat", key = sessionKey(agentId, sid);
  const events: Snapshot["events"] = [{ seq: 41, ev: { k: "text" as const, text: "already read" } },
    { seq: 42, ev: { k: "approval_request" as const, tool: "Bash", approvalId: "expired", input: {}, kind: "exec", key: "Bash" } }];
  let saved: Snapshot | undefined = { epoch: "old", events };
  const history: TranscriptCache = {
    async load() { return saved; },
    async save(_id, _sid, snapshot) { saved = snapshot; },
    async forget() { saved = undefined; },
  };
  const store = createStore();
  const net = new Net(generateIdentity(), store, { history });
  net.addAgent({ id: agentId, name: "box", pairedAt: 0, relay: relay.url });
  store.ensureSession(agentId, { sid, harness: "fake", cwd: "/", epoch: "old", state: "idle" });
  net.setTranscripts([key]);
  await until(() => session(store, agentId, sid).lastSeq === 42);
  expect(texts(store, agentId, sid)).toEqual(["already read"]);
  expect(session(store, agentId, sid).pending).toEqual([]);
  const cursors: number[] = [];
  net.request = async (_id, m) => {
    if (m.t !== "sync") throw new Error(m.t);
    cursors.push(m.lastSeq);
    return { t: "sync_reply", reqId: "", sid, epoch: "old", truncated: false, pendingApprovals: [],
      events: m.lastSeq < 43 ? [{ seq: 43, ev: { k: "text", text: "new" } }] : [] };
  };
  await net.sync(agentId, sid);
  net.setTranscripts([]);
  expect(session(store, agentId, sid).events).toEqual([]);
  net.setTranscripts([key]);
  await net.sync(agentId, sid);
  expect(cursors).toEqual([42, 43]);
  expect(texts(store, agentId, sid)).toEqual(["already read", "new"]);
  net.setTranscripts([]);
  store.ensureSession(agentId, { sid, harness: "fake", cwd: "/", epoch: "restarted" });
  net.setTranscripts([key]);
  await Bun.sleep(0);
  expect(session(store, agentId, sid).events).toEqual([]);
  net.removeAgent(agentId);
  expect(saved).toBeUndefined();
  net.stop();
});

test("projects and history load into the store", async () => {
  const { store, net } = phone();
  const { agentId } = await pairedAgent([net], "box-lists");
  await net.loadProjects(agentId);
  await net.loadHistory(agentId, "fake", PROJ);
  expect(store.agents.value[agentId].dirs).toEqual([{ path: PROJ, lastUsed: 1 }]);
  expect(store.agents.value[agentId].history[historyKey("fake", PROJ)]?.[0]?.id).toBe("fake-history-1");
});

test("a project can import an external session, replay its history and continue under the same sid", async () => {
  const { store, net } = phone();
  const { agentId } = await pairedAgent([net], "box-resume");
  await net.addProject(agentId, PROJ);
  const project = store.agents.value[agentId].projects[0];
  const [item] = await net.loadHistory(agentId, "fake", project.path);
  expect(store.agents.value[agentId].live).toHaveLength(0);

  const opts = { resumeId: item.id, projectId: project.id };
  const sid = await net.startSession(agentId, "fake", item.cwd, opts);
  net.setTranscripts([sessionKey(agentId, sid)]);
  await net.sync(agentId, sid);
  expect(session(store, agentId, sid).events.some(({ ev }) => ev.k === "user_text" && ev.text === "[history]")).toBe(true);
  await net.send(agentId, sid, "continue");
  await until(() => texts(store, agentId, sid).includes("echo: continue"));
  expect(await net.startSession(agentId, "fake", item.cwd, opts)).toBe(sid);
  await net.refresh(agentId);
  expect(store.agents.value[agentId].live).toMatchObject([{ sid, cwd: PROJ, ...opts }]);
});

test("lists skip transcripts; opening requests a bounded tail and older pages stay out of the live stream", async () => {
  const { store, net } = phone();
  const { agentId, agent } = await pairedAgent([net], "box-long-history");
  const { sid } = await agent.sessions.start("fake", PROJ);
  for (let i = 0; i < 40; i++) {
    await agent.sessions.send(sid, String(i));
    await Bun.sleep(1);
  }
  const cursors: number[] = [];
  const request = net.request.bind(net);
  net.request = (id, m, timeout) => {
    if (m.t === "sync") cursors.push(m.lastSeq);
    return request(id, m, timeout);
  };
  await net.refresh(agentId);
  const latest = store.agents.value[agentId].live.find((s) => s.sid === sid)!.lastSeq;
  expect(latest).toBeGreaterThan(HISTORY_PAGE_SIZE);
  expect(cursors).toEqual([]);
  expect(session(store, agentId, sid).events).toEqual([]);
  net.setTranscripts([sessionKey(agentId, sid)]);
  await net.sync(agentId, sid);
  expect(cursors).toEqual([latest - HISTORY_PAGE_SIZE]);
  const live = session(store, agentId, sid);
  expect(live.events).toHaveLength(HISTORY_PAGE_SIZE);
  const page = await net.historyBefore(agentId, sid, live.epoch, live.events[0].seq);
  expect(page.events).toHaveLength(HISTORY_PAGE_SIZE);
  expect(page.events[0].seq).toBe(live.events[0].seq - HISTORY_PAGE_SIZE);
  expect(page.events.at(-1)!.seq).toBe(live.events[0].seq - 1);
  expect(page.hasEarlier).toBe(true);
  expect(session(store, agentId, sid).events).toBe(live.events);
  net.setTranscripts([]);
  await net.refresh(agentId);
  expect(cursors).toHaveLength(2);
  expect(session(store, agentId, sid).events).toEqual([]);
});

test("approvals flow through the store", async () => {
  const { store, net } = phone();
  const { agentId } = await pairedAgent([net], "box-approve");
  const sid = await net.startSession(agentId, "fake", PROJ);
  net.setTranscripts([sessionKey(agentId, sid)]);
  await net.send(agentId, sid, "approve ls");
  await until(() => session(store, agentId, sid).pending.length === 1);
  await net.approve(agentId, sid, session(store, agentId, sid).pending[0].approvalId, "allow");
  await until(() => session(store, agentId, sid).state === "idle");
  expect(session(store, agentId, sid).pending).toEqual([]);
  expect(session(store, agentId, sid).events.some((e) => e.ev.k === "tool_result" && e.ev.ok)).toBe(true);
});

test("allow for this session: the next request of that kind is allowed by the agent and shown as approval_auto", async () => {
  const { store, net } = phone();
  const { agentId } = await pairedAgent([net], "box-scope");
  const sid = await net.startSession(agentId, "fake", PROJ);
  net.setTranscripts([sessionKey(agentId, sid)]);
  await net.send(agentId, sid, "approve ls");
  await until(() => session(store, agentId, sid).pending.length === 1);
  expect(session(store, agentId, sid).pending[0]).toMatchObject({ kind: "exec", key: "Bash" });
  await net.approve(agentId, sid, session(store, agentId, sid).pending[0].approvalId, "allow", "session");
  await until(() => session(store, agentId, sid).state === "idle");
  await net.send(agentId, sid, "approve pwd");
  await until(() => session(store, agentId, sid).events.some((e) => e.ev.k === "approval_auto" && e.ev.why === "session"));
  expect(session(store, agentId, sid).pending).toEqual([]);
});

test("models are listed per harness and cached; model and level are set at start and changed later", async () => {
  const { store, net } = phone();
  const { agentId } = await pairedAgent([net], "box-models");
  const models = await net.listModels(agentId, "fake");
  expect(models.map((m) => m.id)).toEqual(["fake-small", "fake-large"]);
  expect(await net.listModels(agentId, "fake")).toBe(models);
  for (const e of (net as any).models.values()) e.at -= 600_001; // ten minutes later
  const again = await net.listModels(agentId, "fake");
  expect(again).not.toBe(models);
  expect(again).toEqual(models);
  await expect(net.listModels(agentId, "nope")).rejects.toMatchObject({ code: "harness_unavailable" });
  const sid = await net.startSession(agentId, "fake", PROJ, { model: "fake-large", approval: "read" });
  await until(() => session(store, agentId, sid).model === "fake-large");
  expect(session(store, agentId, sid).approval).toBe("read");
  await net.updateSession(agentId, sid, { model: "", approval: "yolo" });
  expect(session(store, agentId, sid)).toMatchObject({ model: undefined, approval: "yolo" });
});

test("a \"default\" model entry is dropped: the picker has its own 默认", async () => {
  const orig = FakeAdapter.prototype.models;
  FakeAdapter.prototype.models = async () => [{ id: "default", name: "Default" }, { id: "x", name: "DEFAULT" }, { id: "opus", name: "Opus" }];
  try {
    const { net } = phone();
    const { agentId } = await pairedAgent([net], "box-models-default");
    expect(await net.listModels(agentId, "fake")).toEqual([{ id: "opus", name: "Opus" }]);
  } finally {
    FakeAdapter.prototype.models = orig;
  }
});

test("errors from the agent reject with their code", async () => {
  const { net } = phone();
  const { agentId } = await pairedAgent([net], "box-errors");
  await expect(net.startSession(agentId, "fake", "/no/such/dir")).rejects.toMatchObject({ code: "bad_cwd" });
  await expect(net.send(agentId, "nope", "x")).rejects.toBeInstanceOf(RequestError);
});

test("a phone that was offline catches up on reconnect, including sessions started elsewhere", async () => {
  const p1 = phone();
  const p2 = phone();
  const { agentId } = await pairedAgent([p1.net, p2.net], "box-multi");
  const sid = await p1.net.startSession(agentId, "fake", PROJ);
  for (const p of [p1, p2]) p.net.setTranscripts([sessionKey(agentId, sid)]);
  p1.net.stop();
  await p2.net.refresh(agentId);
  await p2.net.send(agentId, sid, "while you were away");
  await until(() => texts(p2.store, agentId, sid).includes("echo: while you were away"));
  p1.net.start();
  await until(() => texts(p1.store, agentId, sid).includes("echo: while you were away"));
  // p2 never started this session itself; it opened the session learned from agent_info
  expect(session(p2.store, agentId, sid).harness).toBe("fake");
});

test("rejected pairing rejects with pair_rejected", async () => {
  const { net } = phone();
  await expect(pairedAgent([net], "box-reject", async () => false)).rejects.toMatchObject({ code: "pair_rejected" });
});

test("expired pair payload is refused locally", async () => {
  const { net } = phone();
  await expect(net.pair({ relay: relay.url, agentId: "x", token: "t", exp: Date.now() - 1 }, "p")).rejects.toMatchObject({ code: "bad_request" });
});

test("requests to an offline agent fail fast", async () => {
  const { net, store } = phone();
  const { agentId, agent } = await pairedAgent([net], "box-off");
  await agent.stop();
  await expect(net.refresh(agentId)).rejects.toMatchObject({ code: "offline" });
  expect(store.agents.value[agentId].reachable).toBe(false);
});

test("a phone offline while the session crashes learns it is dead after reconnecting", async () => {
  const p1 = phone();
  const p2 = phone();
  const { agentId } = await pairedAgent([p1.net, p2.net], "box-crash");
  const sid = await p1.net.startSession(agentId, "fake", PROJ);
  for (const p of [p1, p2]) p.net.setTranscripts([sessionKey(agentId, sid)]);
  p1.net.stop();
  await p2.net.refresh(agentId);
  await p2.net.send(agentId, sid, "crash");
  await until(() => session(p2.store, agentId, sid).state === "dead");
  p1.net.start();
  // "dead" arrives with the index refresh; the error event follows with the sync, so wait for both.
  await until(() => { const s = session(p1.store, agentId, sid); return s.state === "dead" && s.events.some((e) => e.ev.k === "error"); });
  expect(session(p1.store, agentId, sid).pending).toEqual([]);
});

test("invalid pair payloads are refused locally", async () => {
  const { net } = phone();
  const good = generateIdentity();
  const id = deviceIdOf(good);
  const exp = Date.now() + 60_000;
  for (const p of [
    { relay: "http://x/ws", agentId: id, token: "t", exp },
    { relay: "not a url", agentId: id, token: "t", exp },
    { relay: relay.url, agentId: "x", token: "t", exp },
  ]) await expect(net.pair(p, "p")).rejects.toMatchObject({ code: "bad_request" });
});

test("pairing can be aborted before and during, and a concurrent pair for the same agent is refused", async () => {
  const { net, store } = phone();
  const home = join(mkdtempSync(join(tmpdir(), "harelay-web-")), "home");
  saveIdentity(home, generateIdentity());
  saveConfig(home, { relay: relay.url, name: "box-abort", projects: [PROJ] });
  let gotUrl!: (u: string) => void;
  const url = new Promise<string>((r) => (gotUrl = r));
  runPairing(home, { onUrl: gotUrl, confirm: () => new Promise<boolean>(() => {}) }).catch(() => {});
  const payload = decodePairFragment(new URL(await url).hash)!;

  const pre = new AbortController();
  pre.abort();
  await expect(net.pair(payload, "p", pre.signal)).rejects.toMatchObject({ code: "bad_request" });

  const ctl = new AbortController();
  const first = net.pair(payload, "p", ctl.signal);
  first.catch(() => {});
  await Bun.sleep(100);
  await expect(net.pair(payload, "p")).rejects.toMatchObject({ code: "bad_request", message: "正在配对这台工作机" });
  ctl.abort();
  await expect(first).rejects.toMatchObject({ code: "bad_request" });
  expect(store.agents.value[payload.agentId]).toBeUndefined();
});

test("losing the relay rejects in-flight requests immediately", async () => {
  const { net } = phone();
  const { agentId } = await pairedAgent([net], "box-loss");
  const t0 = Date.now();
  const req = net.refresh(agentId);
  (net as any).relays.get(relay.url).setStatus("offline"); // as the socket close handler would
  await expect(req).rejects.toMatchObject({ code: "offline" });
  expect(Date.now() - t0).toBeLessThan(500);
});

test("removing an agent rejects its in-flight requests immediately", async () => {
  const { net } = phone();
  const { agentId } = await pairedAgent([net], "box-remove");
  const t0 = Date.now();
  const req = net.refresh(agentId);
  net.removeAgent(agentId);
  await expect(req).rejects.toMatchObject({ code: "offline", message: "已移除" });
  expect(Date.now() - t0).toBeLessThan(500);
});

test("pairing that never answers times out shortly after the payload expires", async () => {
  const { net } = phone({ pairGraceMs: 100 });
  const home = join(mkdtempSync(join(tmpdir(), "harelay-web-")), "home");
  saveIdentity(home, generateIdentity());
  saveConfig(home, { relay: relay.url, name: "box-silent", projects: [PROJ] });
  let gotUrl!: (u: string) => void;
  const url = new Promise<string>((r) => (gotUrl = r));
  runPairing(home, { onUrl: gotUrl, confirm: () => new Promise<boolean>(() => {}) }).catch(() => {});
  const payload = decodePairFragment(new URL(await url).hash)!;
  const t0 = Date.now();
  await expect(net.pair({ ...payload, exp: Date.now() + 200 }, "p")).rejects.toMatchObject({ code: "timeout" });
  expect(Date.now() - t0).toBeLessThan(1500);
});

test("the machine is reachable right after pairing", async () => {
  const { net, store } = phone();
  const { agentId } = await pairedAgent([net], "box-fast", undefined, true);
  await until(() => store.agents.value[agentId].reachable, 1000);
});

test("a hello that times out marks the agent unreachable", async () => {
  const { net, store } = phone({ requestTimeoutMs: 150 });
  const silent = generateIdentity();
  const id = deviceIdOf(silent);
  const mute = new RelayClient({ url: relay.url, identity: silent, onEnvelope: () => {} });
  mute.start();
  cleanup.push(() => mute.stop());
  await mute.online();
  net.addAgent({ id, name: "mute", relay: relay.url, pairedAt: 1 });
  await until(() => store.agents.value[id].relayStatus === "online");
  store.setReachable(id, true);
  await expect(net.refresh(id)).rejects.toMatchObject({ code: "timeout" });
  expect(store.agents.value[id].reachable).toBe(false);
});

test("index: a project added on one phone reaches the other; the index is cached per computer", async () => {
  const kv = memoryKV();
  const p1 = phone();
  const p2 = phone({}, kv);
  const { agentId } = await pairedAgent([p1.net, p2.net], "box-index");
  await p2.net.refresh(agentId); // p2 is now subscribed to broadcasts
  expect(p2.store.agents.value[agentId]).toMatchObject({ projects: [], confirmed: true });
  await p1.net.addProject(agentId, PROJ, "proj");
  expect(p1.store.agents.value[agentId].projects).toMatchObject([{ name: "proj", path: PROJ }]);
  await until(() => p2.store.agents.value[agentId].projects.length === 1);
  await until(() => loadCache(kv, agentId)?.index.projects.length === 1);
  p2.store.openTab({ kind: "session", agentId, sid: "s-x" });
  await until(() => loadCache(kv, agentId)?.activeTab === `s/${agentId}/s-x`); // tab changes are cached too, the active one by tabKey
  const pid = p1.store.agents.value[agentId].projects[0].id;
  const sid = await p1.net.startSession(agentId, "fake", undefined, { projectId: pid });
  expect(session(p1.store, agentId, sid)).toMatchObject({ cwd: PROJ, projectId: pid });
  await p1.net.updateSession(agentId, sid, { title: "named" });
  expect(session(p1.store, agentId, sid).title).toBe("named");
  await until(() => session(p2.store, agentId, sid)?.title === "named");
  await p1.net.removeProject(agentId, pid);
  expect(p1.store.agents.value[agentId].projects).toEqual([]);
});

test("index: bots are added, opened (same main chat twice) and removed", async () => {
  const { store, net } = phone();
  const { agentId } = await pairedAgent([net], "box-bots");
  await net.addBot(agentId, { name: "Ann", avatar: "🤖", color: "#123456", harness: "fake", instructions: "be brief", model: "fake-small", approval: "trust" });
  const bot = store.agents.value[agentId].bots[0];
  expect(bot).toMatchObject({ name: "Ann", instructions: "be brief", model: "fake-small", approval: "trust" });
  const sid = await net.openBot(agentId, bot.id);
  expect(await net.openBot(agentId, bot.id)).toBe(sid);
  expect(session(store, agentId, sid).botId).toBe(bot.id);
  await net.updateBot(agentId, bot.id, { name: "Bea", model: "" });
  expect(store.agents.value[agentId].bots[0]).toMatchObject({ name: "Bea", approval: "trust" });
  expect(store.agents.value[agentId].bots[0].model).toBeUndefined();
  await net.removeBot(agentId, bot.id);
  expect(store.agents.value[agentId].bots).toEqual([]);
});

test("workspace: list, read, write with baseHash (conflict as a RequestError code), git", async () => {
  const { store, net } = phone();
  const { agentId } = await pairedAgent([net], "box-ws");
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "harelay-web-ws-")));
  writeFileSync(join(repo, "a.txt"), "one\n");
  await net.addProject(agentId, repo, "ws");
  const root = { project: store.agents.value[agentId].projects.find((p) => p.path === repo)!.id };
  expect((await net.fsList(agentId, root, "")).entries.map((e) => e.name)).toContain("a.txt");
  const f = await net.fsRead(agentId, root, "a.txt");
  expect(f).toMatchObject({ content: "one\n", binary: false });
  const sent: unknown[] = [];
  const orig = net.request.bind(net);
  net.request = (id, msg, ms) => { sent.push(msg); return orig(id, msg, ms); };
  await net.fsWrite(agentId, root, "a.txt", "two\n", f.hash);
  expect(sent[0]).toMatchObject({ t: "fs_write", path: "a.txt", baseHash: f.hash });
  const e = await net.fsWrite(agentId, root, "a.txt", "three\n", f.hash).catch((e) => e);
  expect(e).toBeInstanceOf(RequestError);
  expect(e.code).toBe("conflict");
  expect(await net.gitStatus(agentId, root).catch((e) => e.code)).toBe("not_git");
});

test("workspace preview reads 2 MiB of images, audio and UTF-8 through the relay, rejects larger files", async () => {
  const { store, net } = phone();
  const { agentId } = await pairedAgent([net], "box-preview");
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "harelay-preview-")));
  await net.addProject(agentId, repo, "preview");
  const root = { project: store.agents.value[agentId].projects.find(p => p.path === repo)!.id };
  const path = join(repo, "preview");
  const read = () => net.fsRead(agentId, root, "preview");
  // An escaped character in every byte and a multi-byte character across the first frame boundary.
  const prefix = '"'.repeat(FILE_PREVIEW_CHUNK_BYTES - 1) + "图";
  const content = prefix + "\\".repeat(MAX_FILE_PREVIEW_BYTES - Buffer.byteLength(prefix));
  writeFileSync(path, content);
  expect((await read()).content === content).toBe(true);
  const image = Buffer.alloc(MAX_FILE_PREVIEW_BYTES);
  image.set(Buffer.from("89504e470d0a1a0a", "hex"));
  writeFileSync(path, image);
  expect((await read()).imageSrc === "data:image/png;base64," + image.toString("base64")).toBe(true);
  const wave = Buffer.alloc(MAX_FILE_PREVIEW_BYTES);
  wave.write("RIFF");
  wave.write("WAVE", 8);
  writeFileSync(path, wave);
  const preview = await read();
  expect(preview.audio?.type).toBe("audio/wav");
  expect(Buffer.from(await preview.audio!.arrayBuffer()).equals(wave)).toBe(true);
  writeFileSync(path, Buffer.alloc(MAX_FILE_PREVIEW_BYTES + 1));
  expect(await read().catch(e => e.code)).toBe("too_large");
  writeFileSync(path, "");
  expect(await read()).toMatchObject({ content: "", size: 0, binary: false });
  writeFileSync(path, Buffer.from([0xff, 0xff]));
  expect(await read()).toMatchObject({ binary: true, content: undefined });
});

test("index_changed refreshes once per burst", async () => {
  const { net } = phone();
  const { agentId } = await pairedAgent([net], "box-burst");
  let n = 0;
  const orig = net.refresh.bind(net);
  net.refresh = (id) => { n++; return orig(id); };
  for (let i = 0; i < 3; i++) (net as any).onIndexChanged(agentId);
  await Bun.sleep(450);
  expect(n).toBe(1);
});

test("an unchanged saved index validates on reload without transferring the list", async () => {
  const cache = memoryKV();
  const { net } = phone({}, cache);
  const { agentId } = await pairedAgent([net], "box-index-cache");
  await net.addProject(agentId, PROJ);
  await net.refresh(agentId);
  net.flushCaches();
  const c = loadCache(cache, agentId)!;
  expect(c.indexTag).toHaveLength(43);
  const r = await net.request(agentId, { t: "hello", includeIndex: true, knownIndex: c.indexTag });
  expect(r).toMatchObject({ t: "agent_info", indexTag: c.indexTag, liveSessions: [] });
  expect(r).not.toHaveProperty("index");
  await net.updateProject(agentId, c.index.projects[0].id, { name: "Renamed" });
  const changed = await net.request(agentId, { t: "hello", includeIndex: true, knownIndex: c.indexTag });
  expect(changed).toMatchObject({ t: "agent_info", index: { projects: [{ name: "Renamed" }] } });
});

test("an agent without list_index falls back to hello", async () => {
  const { store, net } = phone();
  const { agent, agentId } = await pairedAgent([net], "box-old");
  const handle = (agent as any).handle.bind(agent);
  (agent as any).handle = (from: string, m: { t: string }) =>
    m.t === "list_index" ? Promise.reject(new HarelayError("bad_request", "unknown message type list_index")) : handle(from, m.t === "hello" ? { ...m, includeIndex: false } : m);
  const sid = await net.startSession(agentId, "fake", PROJ);
  await net.refresh(agentId);
  expect(store.agents.value[agentId]).toMatchObject({ name: "box-old", harnesses: ["fake"], reachable: true, projects: [] });
  expect(session(store, agentId, sid).state).toBe("idle");
});

test("syncing a dormant session with a buffer does not show it as waking (the agent only wakes an empty one)", async () => {
  const { store, net } = phone();
  const { agentId } = await pairedAgent([net], "box-dormant");
  const sid = await net.startSession(agentId, "fake", PROJ);
  net.setTranscripts([sessionKey(agentId, sid)]);
  await net.send(agentId, sid, "hi");
  await until(() => texts(store, agentId, sid).includes("echo: hi") && session(store, agentId, sid).state === "idle");
  await net.closeSession(agentId, sid);
  await net.refresh(agentId);
  expect(session(store, agentId, sid).state).toBe("dormant");
  const marked: string[] = [];
  const mark = store.markWaking;
  store.markWaking = (a, s) => { marked.push(s); mark(a, s); };
  await net.sync(agentId, sid);
  expect(marked).toEqual([]);
  expect(session(store, agentId, sid).state).toBe("dormant");
});

test("agent restart: sessions stay, the phone's view resets to the new epoch and shows the replay", async () => {
  const p1 = phone();
  const p2 = phone();
  const { agent, agentId, home } = await pairedAgent([p1.net, p2.net], "box-restart");
  const sid = await p1.net.startSession(agentId, "fake", PROJ);
  for (const p of [p1, p2]) p.net.setTranscripts([sessionKey(agentId, sid)]);
  for (const t of ["one", "two"]) {
    await p1.net.send(agentId, sid, t);
    await until(() => texts(p1.store, agentId, sid).includes(`echo: ${t}`) && session(p1.store, agentId, sid).state === "idle");
  }
  const before = session(p1.store, agentId, sid).lastSeq;
  expect(before).toBeGreaterThan(5);
  await p2.net.refresh(agentId);
  await until(() => session(p2.store, agentId, sid)?.lastSeq === before);
  p2.net.stop();
  await agent.stop();
  const again = new Agent(home, [new FakeAdapter(PROJ)], () => {});
  cleanup.push(() => again.stop());
  await again.start();

  await p1.net.refresh(agentId);
  // same sid, dormant, and under the new epoch the old transcript is gone (it would collide with the new seq numbers)
  expect(session(p1.store, agentId, sid)).toMatchObject({ state: "dormant", lastSeq: 0, events: [] });
  await p1.net.send(agentId, sid, "three");
  await until(() => texts(p1.store, agentId, sid).includes("echo: three") && session(p1.store, agentId, sid).state === "idle");
  const s = session(p1.store, agentId, sid);
  expect(s.events.map((e) => e.seq)).toEqual(s.events.map((_, i) => i + 1)); // contiguous from 1: nothing stale, nothing skipped
  expect(s.events[0].ev).toEqual({ k: "user_text", text: "[history]" }); // the harness's replay
  expect(texts(p1.store, agentId, sid)).toEqual(["echo: three"]);

  // a phone that was away through the restart still holds the old epoch's transcript; it converges on reconnect + open
  expect(session(p2.store, agentId, sid).lastSeq).toBe(before);
  p2.net.start();
  await until(() => session(p2.store, agentId, sid).epoch === s.epoch);
  await p2.net.sync(agentId, sid);
  expect(session(p2.store, agentId, sid).events.map((e) => e.seq)).toEqual(s.events.map((e) => e.seq));
  expect(texts(p2.store, agentId, sid)).toEqual(["echo: three"]);
});
