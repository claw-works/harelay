import { expect, test } from "bun:test";
import { RingBuffer } from "../src/ring-buffer";

test("assigns increasing seq starting at 1", () => {
  const r = new RingBuffer<string>(10);
  expect(r.push("a")).toBe(1);
  expect(r.push("b")).toBe(2);
  expect(r.since(0)).toEqual({ events: [{ seq: 1, ev: "a" }, { seq: 2, ev: "b" }], truncated: false });
  expect(r.since(1)).toEqual({ events: [{ seq: 2, ev: "b" }], truncated: false });
  expect(r.since(2)).toEqual({ events: [], truncated: false });
});

test("evicts beyond capacity and reports truncation", () => {
  const r = new RingBuffer<number>(3);
  for (let i = 1; i <= 5; i++) r.push(i);
  expect(r.since(2)).toEqual({ events: [{ seq: 3, ev: 3 }, { seq: 4, ev: 4 }, { seq: 5, ev: 5 }], truncated: false });
  expect(r.since(1).truncated).toBe(true);
  expect(r.since(1).events.map((e) => e.seq)).toEqual([3, 4, 5]);
});

test("a lastSeq from the future (another ring) gets everything, truncated", () => {
  const r = new RingBuffer<string>(10);
  r.push("a"); r.push("b");
  expect(r.since(5)).toEqual({ events: [{ seq: 1, ev: "a" }, { seq: 2, ev: "b" }], truncated: true });
  expect(new RingBuffer(3).since(1)).toEqual({ events: [], truncated: true });
});

test("empty buffer", () => {
  expect(new RingBuffer(3).since(0)).toEqual({ events: [], truncated: false });
});
