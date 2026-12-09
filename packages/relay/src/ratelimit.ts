/** Fixed-window counter. */
export class WindowCounter {
  private start = -Infinity;
  private n = 0;

  constructor(private windowMs: number) {}

  /** Counts one event; false once more than `limit` events land in the current window. */
  hit(limit: number, now = Date.now()): boolean {
    if (now - this.start >= this.windowMs) {
      this.start = now;
      this.n = 0;
    }
    return ++this.n <= limit;
  }

  expired(now = Date.now()): boolean {
    return now - this.start >= this.windowMs;
  }
}

/** Token bucket: `burst` tokens max, refilled at `ratePerSec`. */
export class TokenBucket {
  private tokens: number;
  private last = -1;

  constructor(private ratePerSec: number, private burst: number) {
    this.tokens = burst;
  }

  take(now = Date.now()): boolean {
    if (this.last >= 0) this.tokens = Math.min(this.burst, this.tokens + (Math.max(0, now - this.last) / 1000) * this.ratePerSec);
    this.last = now;
    if (this.tokens < 1) return false;
    this.tokens--;
    return true;
  }
}
