import { expect, test } from "bun:test";
import { longPress, soleAgent } from "../src/lib/mobile";

test("soleAgent: only with exactly one work machine", () => {
  expect(soleAgent([])).toBeNull();
  expect(soleAgent(["a"])).toBe("a");
  expect(soleAgent(["a", "b"])).toBeNull();
});

function fake() {
  let due: (() => void) | undefined;
  return {
    timers: { set: (fn: () => void) => { due = fn; return 1; }, clear: () => { due = undefined; } },
    elapse: () => { const f = due; due = undefined; f?.(); },
  };
}

test("longPress: fires after the hold and swallows only the next click", () => {
  const f = fake();
  let n = 0;
  const lp = longPress(() => n++, { timers: f.timers });
  lp.down(10, 10);
  lp.move(14, 13); // within the slop
  f.elapse();
  expect(n).toBe(1);
  lp.cancel(); // pointerup
  expect(lp.takeFired()).toBe(true);
  expect(lp.takeFired()).toBe(false); // a later keyboard click goes through
});

test("longPress: moving or lifting early cancels", () => {
  const f = fake();
  let n = 0;
  const lp = longPress(() => n++, { timers: f.timers });
  lp.down(0, 0);
  lp.move(0, 11);
  f.elapse();
  lp.down(0, 0);
  lp.cancel();
  f.elapse();
  expect(n).toBe(0);
  expect(lp.takeFired()).toBe(false);
});

test("native contextmenu and the long press timer open the sheet only once for a gesture", () => {
  const f = fake();
  let calls = 0;
  const lp = longPress(() => calls++, { timers: f.timers });
  lp.down(0, 0);
  lp.trigger();
  f.elapse();
  lp.trigger();
  expect(calls).toBe(1);
  expect(lp.takeFired()).toBe(true);
});

test("longPress: a new press clears the previous one's swallow", () => {
  const f = fake();
  const lp = longPress(() => {}, { timers: f.timers });
  lp.down(0, 0);
  f.elapse();
  lp.down(0, 0); // Android: no click after the long press, then a plain tap
  lp.cancel();
  expect(lp.takeFired()).toBe(false);
});
