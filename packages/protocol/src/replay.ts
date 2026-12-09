/**
 * Rejects messages whose ts is outside ±skew or whose id was already seen.
 * retain must be >= 2*skew so an id is remembered for as long as its ts stays acceptable.
 * Entries are only added after a successful decrypt, so only keyholders (paired peers, or any keyholder the relay
 * forwards) can add them, and they expire after retainMs.
 * shortcut: seen ids live in memory only, so a replay within skew of a process restart passes; persist them if that matters.
 */
export class ReplayGuard {
  private seen = new Map<string, number>(); // id -> receive time, insertion ordered

  constructor(private skewMs = 5 * 60_000, private retainMs = 10 * 60_000) {
    if (retainMs < 2 * skewMs) throw new Error("retainMs must be >= 2*skewMs");
  }

  accept(id: string, ts: number, now = Date.now()): boolean {
    for (const [k, t] of this.seen) {
      if (now - t <= this.retainMs) break;
      this.seen.delete(k);
    }
    if (typeof id !== "string" || !Number.isFinite(ts)) return false;
    if (Math.abs(now - ts) > this.skewMs) return false;
    if (this.seen.has(id)) return false;
    this.seen.set(id, now);
    return true;
  }
}
