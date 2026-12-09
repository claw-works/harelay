import { b64, sodium, unb64 } from "./sodium";

export interface PairPayload { relay: string; agentId: string; token: string; exp: number }

/** Payload rides in the URL fragment so it never reaches the relay's HTTP server. */
export function encodePairUrl(webBase: string, p: PairPayload): string {
  return `${webBase.replace(/\/$/, "")}/pair#${b64(sodium.from_string(JSON.stringify(p)))}`;
}

export function decodePairFragment(fragment: string): PairPayload | null {
  try {
    const p = JSON.parse(sodium.to_string(unb64(fragment.replace(/^#/, ""))));
    const ok = p && typeof p.relay === "string" && typeof p.agentId === "string"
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
