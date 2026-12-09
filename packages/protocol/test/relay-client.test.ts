import { expect, test } from "bun:test";
import { ready } from "../src/sodium";
import { generateIdentity } from "../src/identity";
import { RelayClient } from "../src/relay-client";

await ready;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function server(onOpen: (ws: any) => void) {
  const s = { upgrades: 0, srv: null as any };
  s.srv = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    fetch(req, srv) { s.upgrades++; return srv.upgrade(req) ? undefined : new Response("no", { status: 400 }); },
    websocket: { open: onOpen, message() {} },
  });
  return s;
}

test("hostile relay frames are ignored", async () => {
  const s = server((ws) => {
    for (const f of ["null", "5", '{"t":"env","from":5,"box":"x"}', '{"t":"challenge"}', '{"t":"peer_offline"}',
      '{"t":"env","from":"x","box":"y"}']) // last one is the positive control
      ws.send(f);
  });
  const got: [string, string][] = [];
  let offline = 0;
  const c = new RelayClient({
    url: `ws://127.0.0.1:${s.srv.port}`, identity: generateIdentity(),
    onEnvelope: (f, b) => { got.push([f, b]); }, onPeerOffline: () => { offline++; },
  });
  c.start();
  await sleep(200);
  c.stop();
  s.srv.stop(true);
  expect(offline).toBe(0);
  expect(got).toEqual([["x", "y"]]);
});

test("stop() inside onStatus(offline) prevents reconnects", async () => {
  const s = server((ws) => ws.close());
  const c: RelayClient = new RelayClient({
    url: `ws://127.0.0.1:${s.srv.port}`, identity: generateIdentity(),
    onEnvelope: () => {}, maxBackoffMs: 50,
    onStatus: (st) => { if (st === "offline") c.stop(); },
  });
  c.start();
  await sleep(300);
  s.srv.stop(true);
  expect(s.upgrades).toBe(1);
});

function fakeRelay(answerPings: boolean) {
  let upgrades = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(req, srv) { upgrades++; return srv.upgrade(req, { data: {} }) ? undefined : new Response("no", { status: 400 }); },
    websocket: {
      data: {} as Record<string, never>,
      open(ws) { ws.send(JSON.stringify({ t: "challenge", nonce: "n" })); },
      message(ws, raw) {
        const m = JSON.parse(String(raw));
        if (m.t === "auth") ws.send(JSON.stringify({ t: "auth_ok" }));
        else if (m.t === "ping" && answerPings) ws.send(JSON.stringify({ t: "pong" }));
      },
    },
  });
  return { url: `ws://127.0.0.1:${server.port}/ws`, upgrades: () => upgrades, stop: () => server.stop(true) };
}

test("heartbeat keeps a healthy connection", async () => {
  const s = fakeRelay(true);
  const c = new RelayClient({ url: s.url, identity: generateIdentity(), onEnvelope: () => {}, pingIntervalMs: 50, pongTimeoutMs: 100, maxBackoffMs: 50 });
  c.start();
  await c.online();
  await Bun.sleep(400);
  expect(c.status).toBe("online");
  expect(s.upgrades()).toBe(1);
  c.stop();
  s.stop();
});

test("missing pongs make the client reconnect", async () => {
  const s = fakeRelay(false);
  const statuses: string[] = [];
  const c = new RelayClient({
    url: s.url, identity: generateIdentity(), onEnvelope: () => {}, onStatus: (x) => statuses.push(x),
    pingIntervalMs: 50, pongTimeoutMs: 100, maxBackoffMs: 50,
  });
  c.start();
  await c.online();
  await Bun.sleep(600);
  expect(statuses).toContain("offline");
  expect(s.upgrades()).toBeGreaterThanOrEqual(2);
  c.stop();
  s.stop();
});
