import { expect, test } from "bun:test";
import { TokenBucket, WindowCounter } from "../src/ratelimit";

test("allows up to limit per window then resets", () => {
  const c = new WindowCounter(1000);
  expect(c.hit(2, 0)).toBe(true);
  expect(c.hit(2, 10)).toBe(true);
  expect(c.hit(2, 20)).toBe(false);
  expect(c.hit(2, 1000)).toBe(true);
});

test("expired reports an idle window", () => {
  const c = new WindowCounter(1000);
  c.hit(1, 0);
  expect(c.expired(999)).toBe(false);
  expect(c.expired(1000)).toBe(true);
});

test("token bucket allows a burst then refills at the steady rate", () => {
  const b = new TokenBucket(10, 3);
  expect([b.take(0), b.take(0), b.take(0), b.take(0)]).toEqual([true, true, true, false]);
  expect(b.take(50)).toBe(false); // 0.5 token
  expect(b.take(100)).toBe(true); // 1 token refilled
  expect(b.take(100)).toBe(false);
  expect([b.take(10_000), b.take(10_000), b.take(10_000), b.take(10_000)]).toEqual([true, true, true, false]); // capped at burst
});

test("token bucket ignores a backwards clock step", () => {
  const b = new TokenBucket(10, 2);
  b.take(1000); b.take(1000);
  expect(b.take(0)).toBe(false);
  expect(b.take(100)).toBe(true);
});
