import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ready, generateIdentity, deviceIdOf, signChallenge, RelayClient,
  type Identity, type RelayStatus,
} from "@harelay/protocol";
import { createRelay, type RelayOptions } from "../src/server";

await ready;

const relays: ReturnType<typeof createRelay>[] = [];
const clients: RelayClient[] = [];
afterEach(() => {
  for (const c of clients.splice(0)) c.stop();
  for (const r of relays.splice(0)) r.stop();
});
function relay(o: RelayOptions = {}) {
  const r = createRelay({ port: 0, ...o });
  relays.push(r);
  return r;
}

async function rawClient(url: string) {
  const ws = new WebSocket(url);
  const queue: any[] = [];
  let wake: (() => void) | null = null;
  ws.onmessage = (e) => { queue.push(JSON.parse(String(e.data))); wake?.(); };
  const closed = new Promise<number>((r) => ws.addEventListener("close", (e) => r(e.code)));
  await new Promise((r) => ws.addEventListener("open", r));
  const next = async () => {
    while (!queue.length) await new Promise<void>((r) => (wake = r));
    return queue.shift();
  };
  return { ws, next, closed };
}

async function authed(url: string, id: Identity = generateIdentity()) {
  const c = await rawClient(url);
  const ch = await c.next();
  c.ws.send(JSON.stringify({ t: "auth", deviceId: deviceIdOf(id), sig: signChallenge(id, ch.nonce) }));
  expect((await c.next()).t).toBe("auth_ok");
  return { ...c, id };
}

function client(url: string, onEnvelope: (from: string, box: string) => void = () => {}, onStatus?: (s: RelayStatus) => void) {
  const c = new RelayClient({ url, identity: generateIdentity(), onEnvelope, onStatus, maxBackoffMs: 100 });
  clients.push(c);
  c.start();
  return c;
}

test("valid challenge signature is accepted", async () => {
  const r = relay();
  await authed(r.url);
});

test("bad signature closes the socket with 1008", async () => {
  const r = relay();
  const c = await rawClient(r.url);
  const ch = await c.next();
  const a = generateIdentity(), b = generateIdentity();
  c.ws.send(JSON.stringify({ t: "auth", deviceId: deviceIdOf(a), sig: signChallenge(b, ch.nonce) }));
  expect(await c.closed).toBe(1008);
});

test("env before auth closes the socket", async () => {
  const r = relay();
  const c = await rawClient(r.url);
  await c.next();
  c.ws.send(JSON.stringify({ t: "env", to: "x", box: "y" }));
  expect(await c.closed).toBe(1008);
});

test("auth timeout closes the socket", async () => {
  const r = relay({ authTimeoutMs: 100 });
  const c = await rawClient(r.url);
  expect(await c.closed).toBe(1008);
});

test("routes envelopes and stamps the authenticated sender", async () => {
  const r = relay();
  const got: { from: string; box: string }[] = [];
  const b = client(r.url, (from, box) => got.push({ from, box }));
  await b.online();
  const a = await authed(r.url);
  a.ws.send(JSON.stringify({ t: "env", to: b.deviceId, box: "hello", from: "forged" }));
  await Bun.sleep(50);
  expect(got).toEqual([{ from: deviceIdOf(a.id), box: "hello" }]);
});

test("delivers to every socket of the same device", async () => {
  const r = relay();
  const id = generateIdentity();
  const got: string[] = [];
  const mk = () => new RelayClient({ url: r.url, identity: id, onEnvelope: (_f, box) => got.push(box) });
  const b1 = mk(), b2 = mk();
  clients.push(b1, b2);
  b1.start(); b2.start();
  await Promise.all([b1.online(), b2.online()]);
  const a = await authed(r.url);
  a.ws.send(JSON.stringify({ t: "env", to: deviceIdOf(id), box: "x" }));
  await Bun.sleep(50);
  expect(got).toEqual(["x", "x"]);
});

test("offline target yields peer_offline", async () => {
  const r = relay();
  const a = await authed(r.url);
  const to = deviceIdOf(generateIdentity());
  a.ws.send(JSON.stringify({ t: "env", to, box: "x" }));
  expect(await a.next()).toEqual({ t: "peer_offline", to });
});

test("malformed frame after auth yields an error, not a close", async () => {
  const r = relay();
  const a = await authed(r.url);
  a.ws.send(JSON.stringify({ t: "env", to: 5 }));
  expect((await a.next()).t).toBe("error");
});

test("message rate limit closes the socket", async () => {
  const r = relay({ msgsPerSec: 5, msgBurst: 5 });
  const a = await authed(r.url); // auth counts as 1
  for (let i = 0; i < 10; i++) a.ws.send(JSON.stringify({ t: "env", to: "x", box: "y" }));
  expect(await a.closed).toBe(1008);
});

test("oversized frame closes the socket", async () => {
  const r = relay({ maxPayloadBytes: 1024 });
  const a = await authed(r.url);
  a.ws.send(JSON.stringify({ t: "env", to: "x", box: "y".repeat(700) })); // ~730 bytes, under the limit
  expect((await a.next()).t).toBe("peer_offline");
  a.ws.send(JSON.stringify({ t: "env", to: "x", box: "y".repeat(2000) }));
  // Bun versions either send the message-too-big close frame or drop the oversized connection.
  expect([1009, 1006]).toContain(await a.closed);
  await authed(r.url); // relay survived
});

test("auth attempts per IP are limited", async () => {
  const r = relay({ authPerMinPerIp: 2 });
  const http = r.url.replace("ws://", "http://");
  const codes: number[] = [];
  for (let i = 0; i < 3; i++) codes.push((await fetch(http)).status);
  expect(codes).toEqual([400, 400, 429]);
});

test("RelayClient reconnects after relay restart", async () => {
  const r1 = createRelay({ port: 0 });
  const port = r1.port;
  const statuses: RelayStatus[] = [];
  const c = client(r1.url, () => {}, (s) => statuses.push(s));
  await c.online();
  r1.stop();
  while (c.status === "online") await Bun.sleep(10);
  const r2 = relay({ port });
  await c.online();
  expect(statuses).toContain("offline");
  expect(c.status as RelayStatus).toBe("online");
  expect(r2.port).toBe(port);
});

test("static files are served, traversal falls back to index.html, missing dir is 404", async () => {
  const parent = mkdtempSync(join(tmpdir(), "harelay-static-"));
  writeFileSync(join(parent, "secret.txt"), "SECRET");
  const dir = join(parent, "static");
  mkdirSync(dir);
  writeFileSync(join(dir, "index.html"), "INDEX");
  writeFileSync(join(dir, "a.txt"), "A");
  const r = relay({ staticDir: dir });
  const http = `http://127.0.0.1:${r.port}`;
  expect(await (await fetch(`${http}/a.txt`)).text()).toBe("A");
  expect(await (await fetch(`${http}/pair`)).text()).toBe("INDEX");
  expect(await (await fetch(`${http}/..%2F..%2Fetc%2Fpasswd`)).text()).toBe("INDEX");
  expect(await (await fetch(`${http}/..%2Fsecret.txt`)).text()).toBe("INDEX");
  expect((await fetch(`${http}/%00`)).status).toBe(400);
  const long = await fetch(`${http}/${"a".repeat(5000)}`);
  expect(long.status).toBe(200);
  expect(await long.text()).toBe("INDEX");
  const bare = relay();
  expect((await fetch(`http://127.0.0.1:${bare.port}/`)).status).toBe(404);
});

test("hostile JSON `null` closes with 1003 and the relay keeps serving", async () => {
  const r = relay();
  const c = await rawClient(r.url);
  await c.next();
  c.ws.send("null");
  expect(await c.closed).toBe(1003);
  await authed(r.url);
});

test("trustProxy keys the auth limit on the rightmost X-Forwarded-For entry", async () => {
  const r = relay({ authPerMinPerIp: 1, trustProxy: true });
  const http = r.url.replace("ws://", "http://");
  const f = (xff: string) => fetch(http, { headers: { "x-forwarded-for": xff } }).then((x) => x.status);
  expect(await f("evil, 1.1.1.1")).toBe(400);
  expect(await f("evil2, 2.2.2.2")).toBe(400);
  expect(await f("evil3, 1.1.1.1")).toBe(429);
});

test("X-Forwarded-For is ignored without trustProxy", async () => {
  const r = relay({ authPerMinPerIp: 1 });
  const http = r.url.replace("ws://", "http://");
  const f = (xff: string) => fetch(http, { headers: { "x-forwarded-for": xff } }).then((x) => x.status);
  expect(await f("1.1.1.1")).toBe(400);
  expect(await f("2.2.2.2")).toBe(429);
});

test("per-device socket cap closes the oldest socket", async () => {
  const r = relay({ maxSocketsPerDevice: 2 });
  const id = generateIdentity();
  const s1 = await authed(r.url, id), s2 = await authed(r.url, id), s3 = await authed(r.url, id);
  expect(await s1.closed).toBe(1008);
  const a = await authed(r.url);
  a.ws.send(JSON.stringify({ t: "env", to: deviceIdOf(id), box: "x" }));
  expect(await s2.next()).toMatchObject({ t: "env", box: "x" });
  expect(await s3.next()).toMatchObject({ t: "env", box: "x" });
  await Bun.sleep(50);
  expect(s1.ws.readyState).not.toBe(WebSocket.OPEN);
});

test("an authenticated socket survives past authTimeoutMs", async () => {
  const r = relay({ authTimeoutMs: 100 });
  const a = await authed(r.url);
  await Bun.sleep(250);
  const to = deviceIdOf(generateIdentity());
  a.ws.send(JSON.stringify({ t: "env", to, box: "x" }));
  expect(await a.next()).toEqual({ t: "peer_offline", to });
});

test("authenticated ping gets a pong", async () => {
  const r = relay();
  const a = await authed(r.url);
  a.ws.send(JSON.stringify({ t: "ping" }));
  expect(await a.next()).toEqual({ t: "pong" });
});

test("static responses carry security and cache headers", async () => {
  const dir = mkdtempSync(join(tmpdir(), "harelay-hdr-"));
  writeFileSync(join(dir, "index.html"), "INDEX");
  writeFileSync(join(dir, "a.txt"), "A");
  mkdirSync(join(dir, "assets"));
  writeFileSync(join(dir, "assets", "app-123.js"), "JS");
  const r = relay({ staticDir: dir });
  const http = `http://127.0.0.1:${r.port}`;

  const a = await fetch(`${http}/a.txt`);
  expect(a.headers.get("x-content-type-options")).toBe("nosniff");
  expect(a.headers.get("content-security-policy")).toContain("default-src 'self'");
  expect(a.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  expect(a.headers.get("content-security-policy")).toContain("object-src 'none'");
  expect(a.headers.get("content-security-policy")).toContain("media-src 'self' blob:");
  expect(a.headers.get("content-security-policy")).not.toContain("unsafe-inline");
  // libsodium compiles WebAssembly; allow that, but never plain eval
  expect(a.headers.get("content-security-policy")).toContain("script-src 'self' 'wasm-unsafe-eval'");
  expect(a.headers.get("content-security-policy")).not.toMatch(/'unsafe-eval'/);
  expect(a.headers.get("cache-control")).toBe("no-cache");
  expect(a.headers.get("content-type")).toContain("text/plain");

  const js = await fetch(`${http}/assets/app-123.js`);
  expect(js.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
  expect(js.headers.get("content-type")).toContain("javascript");

  const miss = await fetch(`${http}/assets/missing.js`);
  expect(miss.status).toBe(404);
  expect(miss.headers.get("cache-control")).toBe("no-cache");
  expect(miss.headers.get("x-content-type-options")).toBe("nosniff");

  const spa = await fetch(`${http}/m/whatever`);
  expect(await spa.text()).toBe("INDEX");
  expect(spa.headers.get("cache-control")).toBe("no-cache");
  expect(spa.headers.get("content-type")).toContain("text/html");
  expect(spa.headers.get("x-content-type-options")).toBe("nosniff");
});

test("static dir unset: /assets/x.js is 404 no-cache", async () => {
  const r = relay();
  const res = await fetch(`http://127.0.0.1:${r.port}/assets/x.js`);
  expect(res.status).toBe(404);
  expect(res.headers.get("cache-control")).toBe("no-cache");
});
