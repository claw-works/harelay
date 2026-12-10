export interface Seq<T> { seq: number; ev: T }

export class RingBuffer<T> {
  private items: Seq<T>[] = [];
  private nextSeq = 1;

  constructor(private capacity = 2000) {}

  /** Seq of the newest event ever pushed (0 when none). */
  get lastSeq(): number { return this.nextSeq - 1; }

  push(ev: T): number {
    const seq = this.nextSeq++;
    this.items.push({ seq, ev });
    if (this.items.length > this.capacity) this.items.shift();
    return seq;
  }

  get firstSeq(): number { return this.items[0]?.seq ?? this.nextSeq; }

  /** A suffix of (lastSeq, before), directly indexed by the contiguous sequence numbers. */
  since(lastSeq: number, before = this.nextSeq, limit = this.capacity): { events: Seq<T>[]; truncated: boolean } {
    const stale = lastSeq > this.lastSeq || lastSeq < this.firstSeq - 1;
    const end = Math.max(0, Math.min(this.items.length, before - this.firstSeq));
    const begin = stale ? 0 : Math.max(0, lastSeq + 1 - this.firstSeq);
    const from = Math.max(begin, end - limit);
    return { events: this.items.slice(from, end), truncated: stale || from > begin };
  }
}
