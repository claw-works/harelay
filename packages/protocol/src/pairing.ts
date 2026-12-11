import { b64, sodium, unb64 } from "./sodium";

export interface PairPayload { relay: string; agentId: string; token: string; exp: number; route?: string }

/** Payload rides in the URL fragment so it never reaches the relay's HTTP server. */
export function encodePairUrl(webBase: string, p: PairPayload): string {
  return `${webBase.replace(/\/$/, "")}/pair#${b64(sodium.from_string(JSON.stringify(p)))}`;
}

export function decodePairFragment(fragment: string): PairPayload | null {
  try {
    const p = JSON.parse(sodium.to_string(unb64(fragment.replace(/^#/, ""))));
    const ok = p && typeof p.relay === "string" && typeof p.agentId === "string"
      && (p.route === undefined || (typeof p.route === "string" && /^[A-Za-z0-9_-]{43}$/.test(p.route)))
      && typeof p.token === "string" && typeof p.exp === "number";
    return ok ? p : null;
  } catch {
    return null;
  }
}

export const newPairToken = (): string => b64(sodium.randombytes_buf(32));

/** wss://host/path/ws -> https://host/path (the relay serves the PWA next to /ws). */
export function webBaseFromRelay(relayUrl: string): string {
  const u = new URL(relayUrl);
  u.protocol = u.protocol === "wss:" ? "https:" : "http:";
  u.pathname = u.pathname.replace(/\/ws\/?$/, "");
  u.search = "";
  u.hash = "";
  return u.toString().replace(/\/$/, "");
}

/** A registration code is a bearer credential. Only send one over TLS or to loopback. */
export function safeAdmissionUrl(value: string): boolean {
  try {
    const url = new URL(value);
    if (url.username || url.password || url.hash || url.search || /\s/.test(value)) return false;
    return url.protocol === "wss:" || (url.protocol === "ws:" && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname));
  } catch { return false; }
}
