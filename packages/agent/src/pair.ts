import {
  PeerCrypto, RelayClient, encodePairUrl, newPairToken, webBaseFromRelay,
  type AgentToPhone, type PhoneToAgent, type RelayStatus,
} from "@harelay/protocol";
import { loadConfig, loadIdentity, updatePeers } from "./store";

import { syncAdmission } from "./enrollment";

export interface PairResult { id: string; name: string }

/**
 * Connects as the agent identity, shows a one-time pairing URL, and accepts the first
 * pair_request carrying the token. Runs alongside (not inside) `harelay start`; the running
 * agent picks up peers.json changes on its own.
 */
export function runPairing(
  home: string,
  opts: {
    onUrl: (url: string) => void;
    webBase?: string;
    ttlMs?: number;
    confirm?: (device: { id: string; name: string }) => Promise<boolean>;
    onStatus?: (s: RelayStatus) => void;
  },
): Promise<PairResult> {
  const identity = loadIdentity(home);
  if (!identity) return Promise.reject(new Error(`no identity in ${home}; run \`harelay init\` first`));
  const config = loadConfig(home);
  const crypto = new PeerCrypto(identity, "agent");
  const token = newPairToken();
  const route = newPairToken();
  const exp = Date.now() + (opts.ttlMs ?? 5 * 60_000);
  let busy = false;

  return new Promise((resolve, reject) => {
    const relay = new RelayClient({
      url: config.relay,
      identity,
      requirePrivate: config.privateRelay,
      admission: () => ({ pairWindow: { route, exp } }),
      onStatus: opts.onStatus,
      onEnvelope: (from, box) => {
        const m = crypto.open<PhoneToAgent>(from, box);
        if (busy || !m || m.t !== "pair_request" || m.token !== token || Date.now() > exp) return;
        busy = true; // one candidate only, also while confirm() is pending
        clearTimeout(timer);
        const name = (typeof m.name === "string" ? m.name.replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩﻿]/g, "").trim().slice(0, 64) : "") || from.slice(0, 8);
        void (async () => {
          // best effort: the phone must never be left waiting
          const fail = (message: string) => {
            const err: AgentToPhone = { t: "error", code: "pair_rejected", message };
            try { relay.send(from, crypto.seal(from, err)); } catch { /* nothing more to do */ }
          };
          try {
            if (!(await (opts.confirm ?? (async () => true))({ id: from, name }))) {
              fail("pairing was rejected on the computer");
              throw new Error("pairing rejected on this computer");
            }
            if (Date.now() > exp) { // the ttl timer was cleared at the token check
              fail("pairing expired on the computer");
              throw new Error("pairing timed out");
            }
            try {
              const now = Date.now();
              updatePeers(home, peers => [...peers.filter((p) => p.id !== from), { id: from, name, pairedAt: now, lastActiveAt: now }]);
            } catch (e) {
              fail("the computer could not save the pairing");
              throw e;
            }
            if (relay.privateMode) {
              try { await syncAdmission(home, config.relay, identity); }
              catch (e) { fail("the relay could not confirm this pairing"); throw e; }
            }
            const ok: AgentToPhone = { t: "pair_ok", agentName: config.name };
            if (!relay.send(from, crypto.seal(from, ok))) {
              fail("the computer lost its relay connection while pairing");
              throw new Error("relay disconnected before pair_ok; the device is saved and can still connect, or run pair again");
            }
          } catch (e) {
            setTimeout(() => { relay.stop(); reject(e); }, 200); // let a pair_rejected reply flush before the CLI exits
            return;
          }
          setTimeout(() => { // let pair_ok flush before closing
            relay.stop();
            resolve({ id: from, name });
          }, 200);
        })();
      },
    });
    const timer = setTimeout(() => {
      relay.stop();
      reject(new Error("pairing timed out"));
    }, exp - Date.now());
    relay.start();
    relay.online().then(() => {
      const webBase = opts.webBase ?? webBaseFromRelay(config.relay);
      opts.onUrl(encodePairUrl(webBase, { relay: config.relay, agentId: relay.deviceId, token, exp, route: relay.privateMode ? route : undefined }));
    }).catch(e => { clearTimeout(timer); relay.stop(); reject(e); });
  });
}
