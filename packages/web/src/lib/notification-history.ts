export interface ReceivedNotice {
  id: string;
  agentId: string;
  at: number;
  kind: "approval" | "failure" | "test";
  sid?: string;
  approvalId?: string;
}

const CACHE = "harelay-notifications-v1"; // Written by the per-worker notifications-sw.js.

export async function receivedNotices(): Promise<ReceivedNotice[]> {
  if (!("caches" in window)) return [];
  const cache = await caches.open(CACHE);
  const responses = await cache.matchAll();
  const records = await Promise.all(responses.map((response) => response.json().catch(() => null)));
  return records
    .filter(
      (n): n is ReceivedNotice =>
        n &&
        typeof n.id === "string" &&
        typeof n.agentId === "string" &&
        Number.isFinite(n.at) &&
        (n.kind === "test" || (typeof n.sid === "string" && (n.kind === "failure" || n.kind === "approval"))),
    )
    .sort((a, b) => b.at - a.at);
}

export async function forgetNotices(id: string) {
  if (!("caches" in window)) return;
  const cache = await caches.open(CACHE);
  const scope = new URL(`/push/${encodeURIComponent(id)}/`, location.origin).href;
  const keys = await cache.keys();
  await Promise.all(keys.filter((key) => key.url.startsWith(scope)).map((key) => cache.delete(key)));
}
