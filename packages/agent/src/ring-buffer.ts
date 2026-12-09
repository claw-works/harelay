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

  /** Items with seq > lastSeq; truncated=true (and everything returned) when some were already evicted or lastSeq is from another ring. */
  since(lastSeq: number): { events: Seq<T>[]; truncated: boolean } {
    if (lastSeq > this.lastSeq) return { events: [...this.items], truncated: true };
    const first = this.items[0]?.seq ?? this.nextSeq;
    if (lastSeq + 1 < first) return { events: [...this.items], truncated: true };
    return { events: this.items.filter((i) => i.seq > lastSeq), truncated: false };
  }
}
