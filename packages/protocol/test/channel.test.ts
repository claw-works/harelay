import { expect, test } from "bun:test";
import { ready, b64, unb64 } from "../src/sodium";
import { deviceIdOf, generateIdentity } from "../src/identity";
import { PeerCrypto } from "../src/channel";

await ready;

function setup() {
  const agentId = generateIdentity(), phoneId = generateIdentity(), evilId = generateIdentity();
  return {
    agent: new PeerCrypto(agentId, "agent"), A: deviceIdOf(agentId),
    phone: new PeerCrypto(phoneId, "phone"), P: deviceIdOf(phoneId),
    evil: new PeerCrypto(evilId, "phone"), E: deviceIdOf(evilId),
  };
}

test("phone -> agent and agent -> phone round-trip", () => {
  const { agent, A, phone, P } = setup();
  expect(agent.open(P, phone.seal(A, { t: "hello", reqId: "1" }))).toEqual({ t: "hello", reqId: "1" });
  expect(phone.open(A, agent.seal(P, { t: "ok", reqId: "1" }))).toEqual({ t: "ok", reqId: "1" });
});

test("tampered box is rejected", () => {
  const { agent, A, phone, P } = setup();
  const raw = unb64(phone.seal(A, { t: "hello" }));
  raw[raw.length - 1] ^= 1;
  expect(agent.open(P, b64(raw))).toBeNull();
});

test("box cannot be attributed to a different sender", () => {
  const { agent, A, phone, E } = setup();
  const box = phone.seal(A, { t: "hello" });
  expect(agent.open(E, box)).toBeNull(); // relay claims it came from evil
});

test("third party cannot forge a message as the phone", () => {
  const { agent, A, evil, P } = setup();
  expect(agent.open(P, evil.seal(A, { t: "hello" }))).toBeNull();
});

test("replayed box is rejected", () => {
  const { agent, A, phone, P } = setup();
  const box = phone.seal(A, { t: "hello" });
  expect(agent.open(P, box)).not.toBeNull();
  expect(agent.open(P, box)).toBeNull();
});

test("garbage input never throws", () => {
  const { agent, P } = setup();
  expect(agent.open(P, "!!!")).toBeNull();
  expect(agent.open(P, "")).toBeNull();
  expect(agent.open("bad id", "AAAA")).toBeNull();
});

test("seal to a malformed peer id throws", () => {
  const { phone } = setup();
  expect(() => phone.seal("bad id", { t: "x" })).toThrow();
});

test("reflected box (own seal opened as peer) is rejected", () => {
  const { A, phone } = setup();
  expect(phone.open(A, phone.seal(A, { t: "x" }))).toBeNull();
});

test("short box is rejected", () => {
  const { agent, P } = setup();
  expect(agent.open(P, b64(crypto.getRandomValues(new Uint8Array(30))))).toBeNull();
});

test("sealed body without an object m is rejected", () => {
  const { agent, A, phone, P } = setup();
  for (const bad of [null, 5, "str"])
    expect(agent.open(P, phone.seal(A, bad as any))).toBeNull();
});

test("forged random sender ids with garbage boxes yield null", () => {
  const { agent } = setup();
  for (let i = 0; i < 1000; i++) {
    const fake = deviceIdOf(generateIdentity());
    expect(agent.open(fake, b64(crypto.getRandomValues(new Uint8Array(64))))).toBeNull();
  }
  expect((agent as any).keys.size).toBe(0);
});

test("key cache is capped at 256 peers", () => {
  const agentId = generateIdentity(), agent = new PeerCrypto(agentId, "agent"), A = deviceIdOf(agentId);
  for (let i = 0; i < 300; i++) {
    const pid = generateIdentity();
    expect(agent.open(deviceIdOf(pid), new PeerCrypto(pid, "phone").seal(A, { t: "x" }))).not.toBeNull();
  }
  expect((agent as any).keys.size).toBe(256);
});
