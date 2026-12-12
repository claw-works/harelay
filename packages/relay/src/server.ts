import { join, resolve, sep } from "node:path";
import type { ServerWebSocket } from "bun";
import { b64, sodium, verifyChallenge, type ClientToRelay, type RelayToClient } from "@harelay/protocol";
import { TokenBucket, WindowCounter } from "./ratelimit";

import type { Admission } from "./admission";
import { PrivateRouting, type Scope } from "./private-routing";

export interface RelayOptions {
  admission?: Admission;
  hostname?: string;
  port?: number;
  staticDir?: string;
  msgsPerSec?: number;
  msgBurst?: number;
  authPerMinPerIp?: number;
  authTimeoutMs?: number;
  maxPayloadBytes?: number;
  trustProxy?: boolean; // honor the rightmost X-Forwarded-For entry; only behind a proxy that sets it
  maxSocketsPerDevice?: number;
}

interface WsData {
  scope?: Scope;
  challengedAt: number;
  ip: string;
  nonce: string;
  deviceId: string | null;
  authTimer: ReturnType<typeof setTimeout> | null;
  rate: TokenBucket;
}
type Ws = ServerWebSocket<WsData>;

/** Relay: authenticates sockets by Ed25519 challenge and forwards opaque boxes. Requires `await ready` first. */
export function createRelay(opts: RelayOptions = {}) {
  const o = {
    hostname: "127.0.0.1", port: 15478, msgsPerSec: 200, msgBurst: 400, authPerMinPerIp: 30,
    authTimeoutMs: 10_000, maxPayloadBytes: 1024 * 1024, trustProxy: false, maxSocketsPerDevice: 4, ...opts,
  };
  const privateRouting = opts.admission && new PrivateRouting(opts.admission);
  const devices = new Map<string, Set<Ws>>();
  const authByIp = new Map<string, WindowCounter>();
  const pruner = setInterval(() => {
    for (const [ip, c] of authByIp) if (c.expired()) authByIp.delete(ip);
  }, 60_000);
  const staticRoot = o.staticDir ? resolve(o.staticDir) : null;
  const send = (ws: Ws, m: RelayToClient) => { ws.send(JSON.stringify(m)); };

  const server = Bun.serve({
    hostname: o.hostname,
    port: o.port,
    development: false,
    fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname !== "/ws") return serveStatic(staticRoot, url.pathname);
      const ip = (o.trustProxy && req.headers.get("x-forwarded-for")?.split(",").at(-1)?.trim())
        || srv.requestIP(req)?.address || "unknown";
      let c = authByIp.get(ip);
      if (!c) authByIp.set(ip, (c = new WindowCounter(60_000)));
      if (!c.hit(o.authPerMinPerIp)) return new Response("rate limited", { status: 429 });
      const data: WsData = {
        ip, challengedAt: privateRouting?.snapshot() ?? 0, nonce: b64(sodium.randombytes_buf(32)), deviceId: null, authTimer: null, rate: new TokenBucket(o.msgsPerSec, o.msgBurst),
      };
      return srv.upgrade(req, { data }) ? undefined : new Response("websocket upgrade required", { status: 400 });
    },
    websocket: {
      data: {} as WsData,
      maxPayloadLength: o.maxPayloadBytes,
      backpressureLimit: 2 * o.maxPayloadBytes,
      closeOnBackpressureLimit: true,
      idleTimeout: 60, // Bun pings before this; dead peers are dropped
      open(ws) {
        ws.data.authTimer = setTimeout(() => ws.close(1008, "auth timeout"), o.authTimeoutMs);
        send(ws, { t: "challenge", nonce: ws.data.nonce, private: privateRouting ? true : undefined });
      },
      message(ws, raw) {
        if (!ws.data.rate.take()) return ws.close(1008, "rate limit");
        let m: ClientToRelay;
        try { m = JSON.parse(String(raw)); } catch { return ws.close(1003, "bad json"); }
        if (!m || typeof m !== "object") return ws.close(1003, "bad frame");

        if (!ws.data.deviceId) {
          if (m.t !== "auth" || typeof m.deviceId !== "string" || typeof m.sig !== "string"
            || !verifyChallenge(m.deviceId, ws.data.nonce, m.sig)) return ws.close(1008, "auth failed");
          clearTimeout(ws.data.authTimer!);
          if (privateRouting) {
            const access = privateRouting.authorize(m.deviceId, m.admission, ws.data.challengedAt);
            if (access === "retry") return ws.close(1013, "retry peer update");
            if (!access) {
              send(ws, { t: "auth_denied" });
              return ws.close(1008, "access denied");
            }
            if (access !== true) {
              ws.data.scope = access;
              ws.data.authTimer = setTimeout(() => ws.close(1008, "pairing expired"), Math.max(1, access.window.exp - Date.now()));
            }
          }
          ws.data.deviceId = m.deviceId;
          let set = devices.get(m.deviceId);
          if (!set) devices.set(m.deviceId, (set = new Set()));
          if (set.size >= o.maxSocketsPerDevice) set.values().next().value!.close(1008, "replaced");
          set.add(ws);
          return send(ws, { t: "auth_ok", groupRouting: true, private: privateRouting ? true : undefined });
        }

        if (privateRouting && !privateRouting.active(ws.data.deviceId, ws.data.scope)) return ws.close(1008, "access denied");
        if (m.t === "ping") return send(ws, { t: "pong" });
        if ((m.t !== "env" && m.t !== "group_env") || typeof m.to !== "string" || typeof m.box !== "string") {
          return send(ws, { t: "error", message: "bad frame" });
        }
        const targets = devices.get(m.to);
        if (!targets?.size) return send(ws, { t: "peer_offline", to: m.to });
        const out = JSON.stringify({ t: m.t, from: ws.data.deviceId, box: m.box } satisfies RelayToClient);
        let delivered = false;
        for (const target of targets) {
          if (m.t === "group_env") {
            if (ws.data.scope || target.data.scope || (opts.admission && !opts.admission.groupLinked(ws.data.deviceId, m.to))) continue;
          } else if (privateRouting && !privateRouting.canRoute(ws.data.deviceId, m.to, ws.data.scope, target.data.scope)) continue;
          target.send(out);
          delivered = true;
        }
        if (!delivered) send(ws, { t: "peer_offline", to: m.to });
      },
      close(ws) {
        privateRouting?.close(ws.data.scope);
        if (ws.data.authTimer) clearTimeout(ws.data.authTimer);
        const id = ws.data.deviceId;
        if (!id) return;
        const set = devices.get(id);
        set?.delete(ws);
        if (set?.size === 0) devices.delete(id);
      },
    },
  });

  return {
    port: server.port as number,
    url: `ws://${o.hostname}:${server.port}/ws`,
    stop() {
      clearInterval(pruner);
      server.stop(true);
    },
  };
}

const SECURITY_HEADERS: Record<string, string> = {
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self' ws: wss:; img-src 'self' data:; media-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};

/** Hashed build output under /assets/ never changes; everything else must revalidate. */
function staticResponse(body: Blob | string, pathname: string, status = 200): Response {
  const headers = new Headers(SECURITY_HEADERS);
  headers.set("Cache-Control", status === 200 && pathname.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-cache");
  if (body instanceof Blob && body.type) headers.set("Content-Type", body.type);
  return new Response(body, { status, headers });
}

async function serveStatic(root: string | null, pathname: string): Promise<Response> {
  if (!root) return staticResponse("not found", pathname, 404);
  let rel: string;
  try { rel = decodeURIComponent(pathname); } catch { return staticResponse("bad path", pathname, 400); }
  if (rel.includes("\0")) return staticResponse("bad path", pathname, 400);
  const p = resolve(join(root, rel));
  if (p.startsWith(root + sep)) {
    try {
      const f = Bun.file(p);
      if (await f.exists()) return staticResponse(f, pathname);
    } catch { /* e.g. ENAMETOOLONG: fall through to the index fallback */ }
  }
  if (pathname.startsWith("/assets/")) return staticResponse("not found", pathname, 404); // no SPA fallback for missing assets
  const index = Bun.file(join(root, "index.html")); // SPA fallback (also catches traversal attempts)
  return (await index.exists()) ? staticResponse(index, "/index.html") : staticResponse("not found", pathname, 404);
}
