import { deviceIdOf, signChallenge, type DeviceId, type Identity } from "./identity";
import type { ClientToRelay, RelayToClient } from "./messages";

export type RelayStatus = "connecting" | "online" | "offline";

export interface RelayClientOptions {
  url: string;
  identity: Identity;
  onEnvelope: (from: DeviceId, box: string) => void;
  onPeerOffline?: (to: DeviceId) => void;
  onStatus?: (s: RelayStatus) => void;
  maxBackoffMs?: number;
  /** Send an app-level ping this often once online (browsers can't send protocol pings). */
  pingIntervalMs?: number;
  /** Drop the socket and reconnect when no pong arrives within this window. */
  pongTimeoutMs?: number;
}

/** Authenticated relay connection with exponential-backoff reconnect (1s -> maxBackoffMs). */
export class RelayClient {
  readonly deviceId: DeviceId;
  status: RelayStatus = "offline";
  private ws: WebSocket | null = null;
  private stopped = true;
  private attempt = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private onlineWaiters: (() => void)[] = [];
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private pongTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private o: RelayClientOptions) {
    this.deviceId = deviceIdOf(o.identity);
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.attempt = 0;
    if (this.timer) clearTimeout(this.timer);
    this.stopHeartbeat();
    const ws = this.ws;
    this.ws = null;
    ws?.close();
    this.setStatus("offline");
  }

  /** Resolves the next time (or now, if already) the client is authenticated. */
  online(): Promise<void> {
    if (this.status === "online") return Promise.resolve();
    return new Promise((r) => this.onlineWaiters.push(r));
  }

  /** Returns false when not online; the message is dropped, callers resync on reconnect. */
  send(to: DeviceId, box: string): boolean {
    if (this.status !== "online" || !this.ws) return false;
    this.ws.send(JSON.stringify({ t: "env", to, box } satisfies ClientToRelay));
    return true;
  }

  private setStatus(s: RelayStatus) {
    if (this.status === s) return;
    this.status = s;
    this.o.onStatus?.(s);
    if (s === "online") for (const w of this.onlineWaiters.splice(0)) w();
  }

  private startHeartbeat(ws: WebSocket) {
    this.stopHeartbeat();
    this.pingTimer = setInterval(() => {
      if (this.ws !== ws) return this.stopHeartbeat();
      try { ws.send(JSON.stringify({ t: "ping" } satisfies ClientToRelay)); } catch {}
      if (!this.pongTimer) this.pongTimer = setTimeout(() => this.dropSocket(ws), this.o.pongTimeoutMs ?? 10_000);
    }, this.o.pingIntervalMs ?? 20_000);
  }

  private stopHeartbeat() {
    if (this.pingTimer) clearInterval(this.pingTimer);
    if (this.pongTimer) clearTimeout(this.pongTimer);
    this.pingTimer = null;
    this.pongTimer = null;
  }

  /** A silently dead network may never deliver onclose; give up on the socket ourselves. */
  private dropSocket(ws: WebSocket) {
    if (this.ws !== ws) return;
    this.stopHeartbeat();
    this.ws = null;
    try { ws.close(); } catch {}
    this.setStatus("offline");
    this.scheduleReconnect();
  }

  private scheduleReconnect() {
    if (this.stopped) return;
    const delay = Math.min(this.o.maxBackoffMs ?? 30_000, 1000 * 2 ** this.attempt++);
    this.timer = setTimeout(() => this.connect(), delay);
  }

  private connect() {
    if (this.stopped) return;
    this.setStatus("connecting");
    if (this.stopped) return; // onStatus may have called stop()
    let ws: WebSocket;
    try {
      ws = new WebSocket(this.o.url);
    } catch {
      this.setStatus("offline");
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    ws.onmessage = (e) => {
      if (this.ws !== ws) return; // stale socket
      let m: any;
      try { m = JSON.parse(String(e.data)); } catch { return; }
      if (!m || typeof m !== "object") return;
      try {
        if (m.t === "challenge" && typeof m.nonce === "string") {
          const auth: ClientToRelay = { t: "auth", deviceId: this.deviceId, sig: signChallenge(this.o.identity, m.nonce) };
          ws.send(JSON.stringify(auth));
        } else if (m.t === "auth_ok") {
          this.attempt = 0;
          this.setStatus("online");
          this.startHeartbeat(ws);
        } else if (m.t === "pong") {
          if (this.pongTimer) clearTimeout(this.pongTimer);
          this.pongTimer = null;
        } else if (m.t === "env" && typeof m.from === "string" && typeof m.box === "string") {
          this.o.onEnvelope(m.from, m.box);
        } else if (m.t === "peer_offline" && typeof m.to === "string") {
          this.o.onPeerOffline?.(m.to);
        }
      } catch {} // a buggy consumer must not kill the socket handler
    };
    ws.onerror = () => {}; // onclose always follows
    ws.onclose = () => {
      if (this.ws !== ws) return; // stale socket or stop() already handled it
      this.stopHeartbeat();
      this.ws = null;
      this.setStatus("offline");
      this.scheduleReconnect();
    };
  }
}
