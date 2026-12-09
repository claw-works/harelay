import sodium from "libsodium-wrappers-sumo";

/** Await once at startup before calling any other protocol function. */
export const ready: Promise<void> = sodium.ready;
export { sodium };

export const b64 = (u: Uint8Array): string =>
  sodium.to_base64(u, sodium.base64_variants.URLSAFE_NO_PADDING);
/** Throws on malformed input. */
export const unb64 = (s: string): Uint8Array =>
  sodium.from_base64(s, sodium.base64_variants.URLSAFE_NO_PADDING);
