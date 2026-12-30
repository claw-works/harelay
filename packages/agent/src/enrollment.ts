import { RelayClient, safeAdmissionUrl, type Identity } from "@harelay/protocol";
import { loadPeers } from "./store";

/** Private relays acknowledge enrollment and the current peer list before init saves its config. */
export async function syncAdmission(home: string, url: string, identity: Identity, {
  code, workerName, requirePrivate = true, groupPeers,
}: { code?: string; workerName?: string; requirePrivate?: boolean; groupPeers?: () => string[] } = {}) {
  const secure = safeAdmissionUrl(url);
  const requireSecure = () => {
    if (!secure) throw new Error("private admission requires wss:// (ws:// is allowed on loopback)");
  };
  if (requirePrivate || code !== undefined) requireSecure();
  const relay = new RelayClient({
    url, identity, requirePrivate, onEnvelope: () => {},
    admission: () => {
      requireSecure();
      return groupPeers ? { groupPeers: groupPeers() } : { code, workerName, peers: loadPeers(home).map(p => p.id) };
    },
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    relay.start();
    await Promise.race([
      relay.online(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("relay connection timed out")), 15_000);
      }),
    ]);
    if (groupPeers && !relay.groupRouting) throw Error("请更新 relay 以启用跨工作机群聊");
    return relay.privateMode;
  } finally {
    clearTimeout(timer);
    relay.stop();
  }
}
