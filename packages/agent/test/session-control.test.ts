import { afterEach, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import type { AgentToPhone } from "@harelay/protocol";
import { SessionManager } from "../src/session-manager";
import { ControlledFake } from "./controlled-fake";

const cleanup: SessionManager[] = [];
afterEach(async () => { for (const sm of cleanup.splice(0)) await sm.closeAll(); });
async function setup(timeout = 1000) {
  const out: AgentToPhone[] = [], fake = new ControlledFake();
  const sm = new SessionManager({adapters:[fake], broadcast:m => out.push(m), receiptTimeoutMs:timeout});
  cleanup.push(sm);
  const {sid} = await sm.start("fake", tmpdir(), {resumeId:"native-1"});
  const view = await sm.sync(sid, 0);
  return {fake, sm, sid, view, target:view.readOnly!.terminal!, out};
}

test("opening, sending and typing in the terminal share one transcript and one writer", async () => {
  const {fake, sm, sid, target, view, out} = await setup();
  expect(view.events.map(e => e.ev)).toEqual(fake.history);
  expect(sm.index()[0].epoch).toBe(view.epoch);
  expect((await sm.start("fake",tmpdir(),{resumeId:"native-1"})).sid).toBe(sid);
  await expect(sm.send(sid,"managed-only")).rejects.toThrow("终端");
  await expect(sm.wake(sid)).rejects.toThrow("终端");
  let received = false;
  const sent = sm.sendTerminal(sid,target,"hello","receipt-1").then(() => {received = true;});
  await Bun.sleep(5);
  expect(fake.delivered).toEqual([{target,text:"hello",id:"receipt-1"}]);
  fake.ack("other");
  await Bun.sleep(1);
  expect(received).toBe(false);
  fake.write({k:"user_text",text:"hello"});
  fake.ack("receipt-1");
  await sent;
  fake.write({k:"user_text",text:"typed next"});
  expect(out.at(-1)).toMatchObject({t:"event", sid, epoch:view.epoch, ev:{k:"user_text",text:"typed next"}});
  expect((await sm.sync(sid,0)).events.map(e => e.ev)).toEqual(fake.history);
  expect(fake.started).toHaveLength(0);
});

test("losing the pinned terminal cannot wake a second process; explicit managed send resumes after exit", async () => {
  const {fake, sm, sid, target, view} = await setup();
  fake.foreign = undefined;
  await expect(sm.sendTerminal(sid,target,"old input","id")).rejects.toThrow("退出");
  const after = await sm.sync(sid,0);
  expect(after.readOnly).toBeUndefined();
  expect(after.epoch).toBe(view.epoch);
  expect(fake.started).toHaveLength(0);
  await sm.send(sid,"resume explicitly");
  expect(fake.started).toMatchObject([{resumeId:"native-1"}]);
  expect((await sm.sync(sid,0)).epoch).not.toBe(view.epoch);
});

test("a missing receipt fails once and shutdown cancels outstanding deliveries", async () => {
  const {fake,sm,sid,target} = await setup(75);
  await expect(sm.sendTerminal(sid,target,"uncertain","first")).rejects.toThrow("未确认");
  const second = sm.sendTerminal(sid,target,"pending","second");
  await Bun.sleep(5);
  sm.stopTerminalDelivery();
  await expect(second).rejects.toThrow("未确认");
  expect(fake.delivered.map(d => d.id)).toEqual(["first","second"]);
  expect(fake.started).toHaveLength(0);
});

test("shutdown during slow terminal discovery cancels the socket write", async () => {
  const {sm,fake,sid,target} = await setup();
  let resume!: () => void, started!: () => void, writes = 0;
  const discovering = new Promise<void>(r => { started = r; });
  const gate = new Promise<void>(r => { resume = r; });
  const adapter: import("../src/adapters/types").HarnessAdapter = fake;
  adapter.sendTerminal = async (_rid,_target,_text,_id,signal) => {
    started();
    await gate;
    signal?.throwIfAborted();
    writes++;
  };
  const sent = sm.sendTerminal(sid,target,"slow","one");
  await discovering;
  sm.stopTerminalDelivery();
  await expect(sent).rejects.toThrow("未确认");
  resume();
  await Bun.sleep(1);
  expect(writes).toBe(0);
});

test("a terminal reopened after a managed crash becomes the live writer", async () => {
  const {fake,sm,sid,target} = await setup();
  fake.foreign = undefined;
  await sm.send(sid,"crash");
  for (let i = 0; i < 100 && sm.state(sid) !== "dead"; i++) await Bun.sleep(2);
  expect(sm.state(sid)).toBe("dead");
  fake.foreign = target.pid;
  const view = await sm.sync(sid,0);
  expect(view.readOnly?.terminal).toEqual(target);
  expect(sm.state(sid)).toBe("dormant");
  const sent = sm.sendTerminal(sid,target,"in the reopened terminal","new");
  await Bun.sleep(5);
  fake.ack("new");
  await sent;
  expect(fake.started).toHaveLength(1);
});
