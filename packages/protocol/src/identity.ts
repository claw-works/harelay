import { b64, sodium, unb64 } from "./sodium";

export type DeviceId = string;
export interface Identity { publicKey: Uint8Array; privateKey: Uint8Array }
export interface IdentityJson { publicKey: string; privateKey: string }

export function generateIdentity(): Identity {
  const kp = sodium.crypto_sign_keypair();
  return { publicKey: kp.publicKey, privateKey: kp.privateKey };
}

export const deviceIdOf = (id: Identity): DeviceId => b64(id.publicKey);

/** Ed25519 public key for a device id, or null if malformed. */
export function publicKeyOf(deviceId: string): Uint8Array | null {
  try {
    const pk = unb64(deviceId);
    return pk.length === sodium.crypto_sign_PUBLICKEYBYTES ? pk : null;
  } catch {
    return null;
  }
}

export const identityToJson = (id: Identity): IdentityJson =>
  ({ publicKey: b64(id.publicKey), privateKey: b64(id.privateKey) });
export const identityFromJson = (j: IdentityJson): Identity =>
  ({ publicKey: unb64(j.publicKey), privateKey: unb64(j.privateKey) });

const AUTH_PREFIX = "harelay-auth-v1:";

export const signChallenge = (id: Identity, nonce: string): string =>
  b64(sodium.crypto_sign_detached(AUTH_PREFIX + nonce, id.privateKey));

export function verifyChallenge(deviceId: string, nonce: string, sig: string): boolean {
  const pk = publicKeyOf(deviceId);
  if (!pk) return false;
  try {
    return sodium.crypto_sign_verify_detached(unb64(sig), AUTH_PREFIX + nonce, pk);
  } catch {
    return false;
  }
}
