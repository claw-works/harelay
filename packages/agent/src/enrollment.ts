import { RelayClient, safeAdmissionUrl, type Identity } from "@harelay/protocol";
import { loadPeers } from "./store";

/** Completes only after the private relay commits this identity and its current peer list. */
export async function syncAdmission(home: string, url: string, identity: Identity, code?: string) {
  if (!safeAdmissionUrl(url)) throw new Error("private admission requires wss:// (ws:// is allowed on loopback)");
  const relay = new RelayClient({
    url, identity, requirePrivate: true, onEnvelope: () => {},
    admission: () => ({ code, peers: loadPeers(home).map(p => p.id) }),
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
  } finally {
    clearTimeout(timer);
    relay.stop();
  }
}
