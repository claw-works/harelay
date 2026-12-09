import type { ErrorCode } from "@harelay/protocol";

export class HarelayError extends Error {
  constructor(readonly code: ErrorCode, message: string) {
    super(message);
  }
}

/** Rejects with HarelayError(code, message) if p takes longer than ms; a value arriving late goes to onLate. */
export function withTimeout<T>(p: Promise<T>, ms: number, code: ErrorCode, message: string, onLate?: (v: T) => void): Promise<T> {
  return new Promise((resolve, reject) => {
    let timedOut = false;
    const t = setTimeout(() => { timedOut = true; reject(new HarelayError(code, message)); }, ms);
    (t as { unref?: () => void }).unref?.();
    p.then(
      (v) => { clearTimeout(t); if (timedOut) onLate?.(v); else resolve(v); },
      (e) => { clearTimeout(t); if (!timedOut) reject(e); },
    );
  });
}
