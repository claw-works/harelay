import type { AttentionNotice, BrowserPushSubscription, PushSettings } from "@harelay/protocol";
import { createHash, ECDH } from "node:crypto";
import { generateRequestDetails, generateVAPIDKeys, type RequestDetails } from "web-push";
import { HarelayError } from "./errors";
import { openPrivateDatabase } from "./store";

const PROVIDERS = ["push.services.mozilla.com", "notify.windows.com", "push.apple.com"];
const invalid = (message: string) => new HarelayError("bad_request", message);

function validate(sub: BrowserPushSubscription) {
  if (!sub || typeof sub.endpoint !== "string" || sub.endpoint.length > 4096) throw invalid("推送地址无效");
  const url = URL.parse(sub.endpoint);
  if (
    !url ||
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.port ||
    url.hash ||
    !(
      url.hostname === "fcm.googleapis.com" ||
      PROVIDERS.some((host) => url.hostname === host || url.hostname.endsWith("." + host))
    )
  ) {
    throw invalid("工作机不支持此浏览器的推送服务");
  }
  const key = sub.keys?.p256dh,
    auth = sub.keys?.auth;
  if (typeof auth !== "string" || !/^[\w-]{22}$/.test(auth) || typeof key !== "string" || !/^[\w-]{87}$/.test(key))
    throw invalid("浏览器推送密钥无效");
  try {
    const bytes = Buffer.from(key, "base64url");
    if (bytes[0] !== 4) throw Error();
    ECDH.convertKey(bytes, "prime256v1");
  } catch {
    throw invalid("浏览器推送公钥无效");
  }
}

async function post(request: RequestDetails) {
  const response = await fetch(request.endpoint, {
    method: "POST",
    headers: request.headers,
    body: request.body ? new Uint8Array(request.body) : undefined,
    redirect: "error",
    signal: AbortSignal.timeout(10000),
  });
  await response.body?.cancel();
  return response.status;
}

interface Registration {
  peer: string;
  pairedAt: number;
  endpoint: string;
  auth: string;
  p256dh: string;
}

/** A worker sends directly to the browser's push provider. The relay never handles subscriptions or notifications. */
export class BrowserPush {
  private db;
  private keys;
  private subject: string;
  constructor(
    home: string,
    relay: string,
    private pairing: (id: string) => number | undefined,
    private log: (message: string) => void,
    private deliver = post,
  ) {
    this.db = openPrivateDatabase(home, "push.sqlite");
    this.db
      .exec(`CREATE TABLE IF NOT EXISTS vapid (id INTEGER PRIMARY KEY, publicKey TEXT NOT NULL, privateKey TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS subscriptions (peer TEXT PRIMARY KEY, pairedAt INTEGER NOT NULL,
        endpoint TEXT NOT NULL, p256dh TEXT NOT NULL, auth TEXT NOT NULL);`);
    this.keys = this.db
      .transaction(() => {
        const stored = this.db
          .query<ReturnType<typeof generateVAPIDKeys>, []>("SELECT publicKey, privateKey FROM vapid WHERE id=1")
          .get();
        if (stored) return stored;
        const keys = generateVAPIDKeys();
        this.db.run("INSERT INTO vapid VALUES (1, ?, ?)", [keys.publicKey, keys.privateKey]);
        return keys;
      })
      .immediate();
    this.subject = "https://" + new URL(relay).host;
  }

  settings(peer: string): PushSettings {
    const sub = this.registration(peer);
    const binding =
      sub &&
      createHash("sha256")
        .update(sub.endpoint + "\n" + sub.p256dh)
        .digest("hex");
    return { publicKey: this.keys.publicKey, enabled: !!sub, ...(binding && { binding }) };
  }

  private registration(peer: string) {
    const sub = this.db.query<Registration, [string]>("SELECT * FROM subscriptions WHERE peer=?").get(peer);
    if (sub && sub.pairedAt !== this.pairing(peer)) {
      this.db.run("DELETE FROM subscriptions WHERE peer=?", [peer]);
      return null;
    }
    return sub;
  }

  set(peer: string, sub: BrowserPushSubscription | null, renewIf?: string) {
    // A reconnecting tab may only replace the subscription that it originally observed.
    if (renewIf !== undefined && (!renewIf || this.settings(peer).binding !== renewIf)) return;
    if (sub === null) {
      this.db.run("DELETE FROM subscriptions WHERE peer=?", [peer]);
      return;
    }
    const pairedAt = this.pairing(peer);
    if (pairedAt === undefined) throw new HarelayError("forbidden", "浏览器尚未配对");
    validate(sub);
    this.db.run("INSERT OR REPLACE INTO subscriptions VALUES (?, ?, ?, ?, ?)", [
      peer,
      pairedAt,
      sub.endpoint,
      sub.keys.p256dh,
      sub.keys.auth,
    ]);
  }

  notify(notice: AttentionNotice) {
    for (const { peer } of this.db.query<{ peer: string }, []>("SELECT peer FROM subscriptions").all()) {
      const sub = this.registration(peer);
      if (sub) void this.send(sub, notice).catch((e) => this.log(e.message));
    }
  }

  async test(peer: string) {
    const sub = this.registration(peer);
    if (!sub) throw invalid("请先开启此工作机的系统通知");
    await this.send(sub, { kind: "test" });
  }

  private async send(sub: Registration, notice: AttentionNotice | { kind: "test" }) {
    let status: number;
    try {
      const request = generateRequestDetails(
        { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
        JSON.stringify(notice),
        { TTL: 900, urgency: "high", vapidDetails: { subject: this.subject, ...this.keys } },
      );
      status = await this.deliver(request);
    } catch {
      throw Error("推送未发出，请检查工作机到浏览器推送服务的连接");
    }
    if (status === 404 || status === 410) {
      this.db.run("DELETE FROM subscriptions WHERE peer=? AND endpoint=? AND auth=?", [
        sub.peer,
        sub.endpoint,
        sub.auth,
      ]);
      throw Error("浏览器推送订阅已失效，请重新开启系统通知");
    }
    if (status < 200 || status >= 300) throw Error(`推送服务暂未接收通知（HTTP ${status}）`);
  }
}
