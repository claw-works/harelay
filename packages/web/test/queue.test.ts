import { expect, test } from "bun:test";
import type { AgentToPhone, ChatImage, HarnessEvent, SessionState } from "@harelay/protocol";
import { createQueue } from "../src/lib/queue";
import { createStore, sessionKey } from "../src/lib/store";

function setup(fail = false) {
  const store = createStore();
  store.addAgent({ id: "A", name: "box", relay: "ws://r", pairedAt: 1 });
  store.setRelayStatus("ws://r", "online");
  store.setReachable("A", true);
  store.ensureSession("A", { sid: "s1", harness: "fake", cwd: "/x", state: "running" });
  const sent: string[] = [];
  const images: ChatImage[] = [];
  const errors: unknown[] = [];
  let seq = 0;
  const ev = (e: HarnessEvent) => store.applyEvent("A", { t: "event", sid: "s1", seq: ++seq, ev: e } as Extract<AgentToPhone, { t: "event" }>);
  const state = (st: SessionState) => ev({ k: "session_state", state: st });
  const q = createQueue(store, async (_a, _s, text, image) => {
    if (fail) throw new Error("busy");
    sent.push(text);
    if (image) images.push(...image);
  }, (e) => errors.push(e));
  return { store, q, sent, images, errors, ev, state, key: sessionKey("A", "s1") };
}
const tick = () => Bun.sleep(0);

test("a queued image-only message keeps both attachments until the next turn", async () => {
  const { q, key, sent, images, state } = setup();
  const image = { mimeType: "image/png" as const, data: "iVBORw0KGgo=", preview: "/9j/" };
  q.add(key, "", [image, image]);
  expect(images).toEqual([]);
  state("idle");
  await tick();
  expect(images).toEqual([image, image]);
  expect(sent).toEqual([""]);
  expect(q.queued.value[key]).toBeUndefined();
});

test("queued messages go out one per turn, each after the previous turn ended", async () => {
  const { q, sent, ev, state, key } = setup();
  q.add(key, "one");
  q.add(key, "two");
  await tick();
  expect(sent).toEqual([]); // still running
  ev({ k: "turn_end", status: "completed" });
  state("idle");
  await tick();
  expect(sent).toEqual(["one"]);
  expect(q.queued.value[key]).toEqual([{ text: "two" }]);
  state("idle"); // still looks idle before the new turn shows: no second send yet
  await tick();
  expect(sent).toEqual(["one"]);
  state("running");
  ev({ k: "turn_end", status: "completed" });
  state("idle");
  await tick();
  expect(sent).toEqual(["one", "two"]);
  expect(q.queued.value[key]).toBeUndefined();
});

test("waits while offline or awaiting approval; removal and a failed send stop it until retry", async () => {
  const { store, q, sent, ev, state, key } = setup();
  q.add(key, "a");
  q.add(key, "b");
  q.remove(key, 1);
  expect(q.queued.value[key]).toEqual([{ text: "a" }]);
  state("waiting_approval");
  await tick();
  expect(sent).toEqual([]);
  store.setReachable("A", false);
  ev({ k: "turn_end", status: "completed" });
  state("idle");
  await tick();
  expect(sent).toEqual([]);
  store.setReachable("A", true);
  await tick();
  expect(sent).toEqual(["a"]);

  const f = setup(true);
  f.q.add(f.key, "x");
  f.state("idle");
  await tick();
  expect(f.errors.length).toBe(1);
  expect(f.q.stalled.value[f.key]).toBe(true);
  expect(f.q.queued.value[f.key]).toEqual([{ text: "x" }]); // kept, not lost
  f.state("idle");
  await tick();
  expect(f.errors.length).toBe(1); // no retry storm
  f.q.retry(f.key);
  await tick();
  expect(f.errors.length).toBe(2);
});
