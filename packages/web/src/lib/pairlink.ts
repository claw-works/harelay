import { decodePairFragment } from "@harelay/protocol";

/** Set by the scanner so the Pair page starts pairing right away (the computer still asks y/N). */
export const scanned = { auto: false };

/**
 * "/pair#…" for a pasted or scanned pairing link, or null when the text isn't one.
 * Only the fragment is kept: the app pairs against the relay named inside it, whatever host printed the link.
 */
export function pairPath(text: string): string | null {
  let u: URL;
  try { u = new URL(text.trim()); } catch { return null; }
  if (!/^https?:$/.test(u.protocol) || !u.pathname.endsWith("/pair") || u.hash.length < 2) return null;
  return decodePairFragment(u.hash) ? `/pair${u.hash}` : null;
}
