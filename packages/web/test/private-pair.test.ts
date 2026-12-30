import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RelayClient, decodePairFragment, deviceIdOf, generateIdentity, ready } from "@harelay/protocol";
import { createRelay } from "@harelay/relay";
import { Admission } from "../../relay/src/admission";
import { Agent } from "../../agent/src/agent";
import { runPairing } from "../../agent/src/pair";
import { loadConfig, loadIdentity, saveConfig, saveIdentity } from "../../agent/src/store";
import { createStore } from "../src/lib/store";
import { Net } from "../src/lib/net";

await ready;
test("private relay: CLI enrollment, browser approval, independent routes, unpair and worker revocation", async () => {
  const root = mkdtempSync(join(tmpdir(), "harelay-private-pair-"));
  const db = new Admission(root);
  const relay = createRelay({ port: 0, admission: db, authPerMinPerIp: 200 });
  const home = join(root, "worker");
  const cli = async (args: string[], workerHome = home) => {
    const p = Bun.spawn([process.execPath, "packages/agent/src/cli.ts", ...args], {
      env: { ...process.env, HARELAY_HOME: workerHome }, stdout: "ignore", stderr: "pipe",
    });
    return { exit: await p.exited, stderr: await new Response(p.stderr).text() };
  };
  const browser = generateIdentity();
  const probe = (id = browser) => new RelayClient({ url: relay.url, identity: id, onEnvelope: () => {} });
  const unknown = probe();
  const store = createStore();
  const net = new Net(browser, store, { requestTimeoutMs: 2000 });
  let agent: Agent | undefined;
  try {
    unknown.start();
    await expect(unknown.online()).rejects.toThrow();
    expect((await cli(["init", "--relay", relay.url])).exit).toBe(1);
    expect(() => loadConfig(home)).toThrow();
    const init = ["init", "--relay", relay.url, "--code", db.createCode().code, "--name", "worker01"];
    const other = join(root, "other");
    const results = await Promise.all([cli(init), cli(init, other)]);
    expect(results.map(x => x.exit).sort()).toEqual([0, 1]);
    const winner = results[0].exit === 0 ? home : other;
    expect((await cli(init, winner)).exit).toBe(0);
    expect((await cli([...init.slice(0, 4), "invalid", "--name", "wrong"], winner)).exit).toBe(1);
    expect(loadConfig(winner)).toMatchObject({ name: "worker01", privateRelay: true });
    const worker = deviceIdOf(loadIdentity(winner)!);
    expect(db.workers()).toEqual([{ id: worker, name: "worker01" }]);
    expect((await cli(["init", "--name", "办公 Mac"], winner)).exit).toBe(0);
    expect(db.workers()).toEqual([{ id: worker, name: "办公 Mac" }]);
    saveConfig(winner, { ...loadConfig(winner), name: "worker-renamed" });
    agent = new Agent(winner, [], () => {});
    await agent.start();
    expect(db.workers()).toEqual([{ id: worker, name: "worker-renamed" }]);
    net.start();
    const links = Promise.withResolvers<string>();
    const confirm = Promise.withResolvers<boolean>();
    const asked = Promise.withResolvers<void>();
    const paired = runPairing(winner, { onUrl: links.resolve, confirm: () => { asked.resolve(); return confirm.promise; } });
    const payload = decodePairFragment(new URL(await links.promise).hash)!;
    expect(payload.route).toBeTruthy();
    const saved = net.pair(payload, "test browser");
    await asked.promise;
    expect(db.isMember(deviceIdOf(browser))).toBe(false);
    confirm.resolve(true);
    await Promise.all([saved, paired]);
    await net.refresh(worker);
    expect(store.agents.value[worker].reachable).toBe(true);
    expect(db.linked(worker, deviceIdOf(browser))).toBe(true);

    const otherWorker = generateIdentity();
    db.redeem(db.createCode().code, deviceIdOf(otherWorker));
    expect(db.workers()).toContainEqual({ id: deviceIdOf(otherWorker), name: null });
    const target = probe(otherWorker);
    const denied = Promise.withResolvers<string>();
    const source = new RelayClient({ url: relay.url, identity: browser, onEnvelope: () => {}, onPeerOffline: denied.resolve });
    try {
      target.start(); source.start();
      await Promise.all([target.online(), source.online()]);
      source.send(target.deviceId, "unrelated");
      expect(await denied.promise).toBe(target.deviceId);
      expect((await cli(["unpair", "test browser"], winner)).exit).toBe(0);
      expect(db.linked(worker, source.deviceId)).toBe(false);
      unknown.start();
      await expect(unknown.online()).rejects.toThrow();
      expect(db.revoke(worker)).toBe(true);
      expect((await cli(init, winner)).exit).toBe(1);
    } finally { source.stop(); target.stop(); }
  } finally {
    unknown.stop(); net.stop(); await agent?.stop(); relay.stop(); db.close(); rmSync(root, { recursive: true });
  }
}, 15_000);

test("a stale saved worker going offline cannot cancel its private pairing request", async () => {
  const root = mkdtempSync(join(tmpdir(), "harelay-private-repair-"));
  const db = new Admission(root);
  const relay = createRelay({ port: 0, admission: db });
  const browser = generateIdentity(), id = generateIdentity(), worker = deviceIdOf(id);
  const home = join(root, "worker");
  saveIdentity(home, id);
  saveConfig(home, { name: "saved", relay: relay.url, projects: [], privateRelay: true });
  db.redeem(db.createCode().code, worker);
  // The browser's shared connection is admitted by a different paired work machine.
  const other = deviceIdOf(generateIdentity());
  db.redeem(db.createCode().code, other);
  db.replacePeers(other, [deviceIdOf(browser)]);
  const store = createStore(), net = new Net(browser, store);
  const confirm = Promise.withResolvers<boolean>(), asked = Promise.withResolvers<void>();
  try {
    net.addAgent({ id: worker, relay: relay.url, name: "saved", pairedAt: 0 });
    net.start();
    const link = Promise.withResolvers<string>();
    const paired = runPairing(home, { onUrl: link.resolve, confirm: () => { asked.resolve(); return confirm.promise; } });
    const p = decodePairFragment(new URL(await link.promise).hash)!;
    let sent = false;
    const reply = net.pair(p, "browser", undefined, () => { sent = true; });
    reply.catch(() => {});
    await asked.promise;
    expect(sent).toBe(true);
    await expect(net.refresh(worker)).rejects.toMatchObject({ message: "工作机不在线" });
    confirm.resolve(true);
    const [saved] = await Promise.all([reply, paired]);
    expect(saved.id).toBe(worker);
  } finally {
    confirm.resolve(false);
    net.stop(); relay.stop(); db.close(); rmSync(root, { recursive: true });
  }
});
