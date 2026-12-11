/** The work machine the phone opens straight away: the only paired one, else none (the list is shown). */
export const soleAgent = (ids: string[]): string | null => (ids.length === 1 ? ids[0] : null);

type Timers = { set: (fn: () => void, ms: number) => unknown; clear: (t: unknown) => void };
const realTimers: Timers = { set: (fn, ms) => setTimeout(fn, ms), clear: (t) => clearTimeout(t as ReturnType<typeof setTimeout>) };

/**
 * Long press: `fire` runs once the pointer is held `ms` without moving more than `slop` px. `takeFired()` tells the
 * click that follows the release (and only that one) to be swallowed.
 */
export function longPress(fire: () => void, o: { ms?: number; slop?: number; timers?: Timers } = {}) {
  const ms = o.ms ?? 500, slop = o.slop ?? 10, t = o.timers ?? realTimers;
  let timer: unknown, x = 0, y = 0, fired = false;
  const cancel = () => { if (timer !== undefined) t.clear(timer); timer = undefined; };
  const trigger = () => {
    cancel();
    if (fired) return;
    fired = true;
    fire();
  };
  return {
    down(px: number, py: number) {
      cancel();
      fired = false;
      [x, y] = [px, py];
      timer = t.set(trigger, ms);
    },
    move(px: number, py: number) { if (timer !== undefined && Math.hypot(px - x, py - y) > slop) cancel(); },
    cancel,
    trigger,
    takeFired() { const f = fired; fired = false; return f; },
  };
}
