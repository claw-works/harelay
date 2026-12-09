import { b64, sodium, unb64 } from "./sodium";
import { publicKeyOf, type DeviceId, type Identity } from "./identity";
import { ReplayGuard } from "./replay";

/** Agent takes the kx "server" side, phone the "client" side. */
export type Role = "agent" | "phone";
interface Keys { tx: Uint8Array; rx: Uint8Array }
const MAX_CACHED_PEERS = 256;
const NONCE = 24; // crypto_aead_xchacha20poly1305_ietf_NPUBBYTES

/**
 * End-to-end crypto between this device and its peers.
 * Plaintext on the wire is {id, ts, m}; open() returns m.
 * shortcut: static-static kx has no forward secrecy; upgrade to a Noise handshake if needed.
 */
export class PeerCrypto {
  private keys = new Map<DeviceId, Keys>();
  private guard = new ReplayGuard();
  private myPk: Uint8Array;
  private mySk: Uint8Array;

  constructor(me: Identity, private role: Role) {
    this.myPk = sodium.crypto_sign_ed25519_pk_to_curve25519(me.publicKey);
    this.mySk = sodium.crypto_sign_ed25519_sk_to_curve25519(me.privateKey);
  }

  /** Derives without caching, so forged sender ids cannot grow the cache. */
  private derive(peer: DeviceId): Keys | null {
    const pk = publicKeyOf(peer);
    if (!pk) return null;
    try {
      const peerX = sodium.crypto_sign_ed25519_pk_to_curve25519(pk);
      const s = this.role === "agent"
        ? sodium.crypto_kx_server_session_keys(this.myPk, this.mySk, peerX)
        : sodium.crypto_kx_client_session_keys(this.myPk, this.mySk, peerX);
      return { tx: s.sharedTx, rx: s.sharedRx };
    } catch {
      return null;
    }
  }

  /** Insert/refresh as most recent; evict the oldest beyond the cap. */
  private remember(peer: DeviceId, k: Keys) {
    this.keys.delete(peer);
    if (this.keys.size >= MAX_CACHED_PEERS) this.keys.delete(this.keys.keys().next().value!);
    this.keys.set(peer, k);
  }

  private keysFor(peer: DeviceId): Keys | null {
    const cached = this.keys.get(peer);
    const k = cached ?? this.derive(peer);
    if (k) this.remember(peer, k);
    return k;
  }

  seal(peer: DeviceId, m: object): string {
    const k = this.keysFor(peer);
    if (!k) throw new Error(`invalid peer id: ${peer}`);
    const body = JSON.stringify({ id: b64(sodium.randombytes_buf(16)), ts: Date.now(), m });
    const nonce = sodium.randombytes_buf(NONCE);
    const ct = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(body, null, null, nonce, k.tx);
    const out = new Uint8Array(NONCE + ct.length);
    out.set(nonce);
    out.set(ct, NONCE);
    return b64(out);
  }

  /** Decrypts and replay-checks a box from `peer`. Returns null on any failure; never throws. */
  open<T = unknown>(peer: DeviceId, box: string): T | null {
    const cached = this.keys.get(peer);
    const k = cached ?? this.derive(peer);
    if (!k) return null;
    try {
      const raw = unb64(box);
      if (raw.length <= NONCE) return null;
      const pt = sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(
        null, raw.subarray(NONCE), null, raw.subarray(0, NONCE), k.rx,
      );
      const body = JSON.parse(sodium.to_string(pt));
      if (!body || typeof body !== "object" || !this.guard.accept(body.id, body.ts)) return null;
      this.remember(peer, k); // cache only once the peer proved to hold the key
      return body.m && typeof body.m === "object" ? (body.m as T) : null;
    } catch {
      return null;
    }
  }
}
