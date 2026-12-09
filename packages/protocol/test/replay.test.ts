import { expect, test } from "bun:test";
import { ReplayGuard } from "../src/replay";

test("accepts fresh ids once", () => {
  const g = new ReplayGuard();
  const now = 1_000_000;
  expect(g.accept("a", now, now)).toBe(true);
  expect(g.accept("a", now, now)).toBe(false);
  expect(g.accept("b", now, now)).toBe(true);
});

test("rejects timestamps outside the skew window", () => {
  const g = new ReplayGuard(5 * 60_000);
  const now = 10_000_000;
  expect(g.accept("old", now - 5 * 60_000 - 1, now)).toBe(false);
  expect(g.accept("future", now + 5 * 60_000 + 1, now)).toBe(false);
  expect(g.accept("edge", now - 5 * 60_000, now)).toBe(true);
});

test("rejects malformed id or ts", () => {
  const g = new ReplayGuard();
  expect(g.accept(undefined as unknown as string, Date.now())).toBe(false);
  expect(g.accept("x", "1" as unknown as number)).toBe(false);
});

test("forgets ids after retention but they are then too old anyway", () => {
  const g = new ReplayGuard(5 * 60_000, 10 * 60_000);
  const t0 = 50_000_000;
  expect(g.accept("a", t0, t0)).toBe(true);
  const later = t0 + 10 * 60_000 + 1;
  expect(g.accept("a", t0, later)).toBe(false); // pruned from map, but ts is stale
});

test("id stays remembered for as long as its ts is acceptable", () => {
  const skew = 5 * 60_000, g = new ReplayGuard(skew, 2 * skew);
  const t0 = 50_000_000;
  expect(g.accept("a", t0 + skew, t0)).toBe(true);
  expect(g.accept("a", t0 + skew, t0 + 2 * skew)).toBe(false);
});

test("constructor rejects retain < 2*skew", () => {
  expect(() => new ReplayGuard(5 * 60_000, 9 * 60_000)).toThrow();
});
