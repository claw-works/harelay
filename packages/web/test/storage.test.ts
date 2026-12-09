import { expect, test } from "bun:test";
import { deviceIdOf, generateIdentity, identityToJson, ready } from "@harelay/protocol";
import type { Index } from "@harelay/protocol";
import { loadAgents, loadCache, loadOrCreateIdentity, memoryKV, removeAgent, saveAgent, saveCache } from "../src/lib/storage";

await ready;

test("identity is created once and then reused", () => {
  const kv = memoryKV();
  const a = loadOrCreateIdentity(kv);
  const b = loadOrCreateIdentity(kv);
  expect(a.reset).toBe(false);
  expect(b.reset).toBe(false);
  expect(deviceIdOf(b.identity)).toBe(deviceIdOf(a.identity));
});

test("corrupted identity is replaced instead of crashing", () => {
  const kv = memoryKV();
  kv.setItem("harelay.identity", "{not json");
  const r = loadOrCreateIdentity(kv);
  expect(deviceIdOf(r.identity)).toHaveLength(43);
  expect(r.reset).toBe(true);
  expect(loadOrCreateIdentity(kv).reset).toBe(false);
});

test("structurally valid but inconsistent identities are replaced", () => {
  const good = identityToJson(generateIdentity());
  const other = identityToJson(generateIdentity());
  for (const bad of [
    { publicKey: other.publicKey, privateKey: good.privateKey }, // key pair mismatch
    { publicKey: "AAAA", privateKey: good.privateKey }, // wrong lengths
    { publicKey: good.publicKey, privateKey: good.publicKey },
  ]) {
    const kv = memoryKV();
    kv.setItem("harelay.identity", JSON.stringify(bad));
    expect(loadOrCreateIdentity(kv).reset).toBe(true);
  }
});

test("agents: save, replace by id, remove, and ignore garbage", () => {
  const kv = memoryKV();
  expect(loadAgents(kv)).toEqual([]);
  saveAgent(kv, { id: "a", name: "box", relay: "ws://r/ws", pairedAt: 1 });
  saveAgent(kv, { id: "a", name: "box2", relay: "ws://r/ws", pairedAt: 2 });
  saveAgent(kv, { id: "b", name: "other", relay: "ws://r/ws", pairedAt: 3 });
  expect(loadAgents(kv).map((a) => a.name)).toEqual(["box2", "other"]);
  removeAgent(kv, "a");
  expect(loadAgents(kv).map((a) => a.id)).toEqual(["b"]);
  kv.setItem("harelay.agents", JSON.stringify([{ id: 5 }, { id: "c", name: "ok", relay: "ws://r/ws", pairedAt: 1 }]));
  expect(loadAgents(kv).map((a) => a.id)).toEqual(["c"]);
  kv.setItem("harelay.agents", "nope");
  expect(loadAgents(kv)).toEqual([]);
});

const index: Index = {
  projects: [{ id: "p1", name: "proj", path: "/tmp/p", color: "#f00", createdAt: 1 }],
  bots: [],
  sessions: [{ sid: "s1", harness: "fake", cwd: "/tmp/p", title: "t", createdAt: 1, updatedAt: 1, state: "dormant", lastSeq: 0, epoch: "" }],
};

test("cache: round trip per computer", () => {
  const kv = memoryKV();
  expect(loadCache(kv, "a")).toBeNull();
  saveCache(kv, "a", { index, openTabs: [], activeTab: null });
  expect(loadCache(kv, "a")).toEqual({ index, openTabs: [], activeTab: null });
  expect(loadCache(kv, "b")).toBeNull();
  expect(kv.getItem("harelay.cache.a")).not.toBeNull();
});

test("cache: over the limit keeps only the index; an index alone over the limit is not saved", () => {
  const kv = memoryKV();
  const tabs = [{ kind: "file", path: "x".repeat(600 * 1024) }];
  saveCache(kv, "a", { index, openTabs: tabs, activeTab: "t" });
  expect(loadCache(kv, "a")).toEqual({ index, openTabs: [], activeTab: null });
  const huge: Index = { ...index, bots: [{ id: "b", name: "b", avatar: "", color: "", harness: "fake", instructions: "y".repeat(600 * 1024), createdAt: 1 }] };
  saveCache(kv, "a", { index: huge, openTabs: [], activeTab: null });
  expect(loadCache(kv, "a")).toBeNull();
});

test("cache: corrupt or malformed entries read as null", () => {
  const kv = memoryKV();
  for (const bad of ["{nope", "null", "[]", JSON.stringify({ index: { projects: [] } }), JSON.stringify({ index: { projects: 1, bots: [], sessions: [] } })]) {
    kv.setItem("harelay.cache.a", bad);
    expect(loadCache(kv, "a")).toBeNull();
  }
  kv.setItem("harelay.cache.a", JSON.stringify({ index: { ...index, sessions: [{ sid: 5 }, ...index.sessions] } }));
  expect(loadCache(kv, "a")).toEqual({ index, openTabs: [], activeTab: null }); // bad rows dropped, missing tabs defaulted
});
