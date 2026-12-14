import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ready, generateIdentity } from "@harelay/protocol";
import {
  defaultConfig, loadConfig, loadIdentity, loadPeers, peersStamp, recordPeerActivity,
  saveConfig, saveIdentity, savePeers,
} from "../src/store";

await ready;
const tmpHome = () => join(mkdtempSync(join(tmpdir(), "harelay-store-")), "home");

test("identity is saved with 0600 inside a 0700 dir and loads back", () => {
  const home = tmpHome();
  expect(loadIdentity(home)).toBeNull();
  const id = generateIdentity();
  saveIdentity(home, id);
  expect(statSync(join(home, "identity.json")).mode & 0o777).toBe(0o600);
  expect(statSync(home).mode & 0o777).toBe(0o700);
  expect(loadIdentity(home)!.publicKey).toEqual(id.publicKey);
});

test("loadConfig without init throws a helpful error", () => {
  expect(() => loadConfig(tmpHome())).toThrow(/harelay init/);
});

test("config and peers round-trip; peersStamp changes on write", async () => {
  const home = tmpHome();
  saveConfig(home, defaultConfig("ws://r/ws", "box"));
  expect(loadConfig(home)).toEqual({ relay: "ws://r/ws", name: "box", projects: [] });
  expect(loadPeers(home)).toEqual([]);
  expect(peersStamp(home)).toBe("");
  savePeers(home, [{ id: "p1", name: "phone", pairedAt: 1 }]);
  const m1 = peersStamp(home);
  expect(m1).not.toBe("");
  await Bun.sleep(10);
  savePeers(home, []);
  expect(peersStamp(home)).not.toBe(m1);
  expect(loadPeers(home)).toEqual([]);
});

test("writes are atomic-style: existing 0644 file ends 0600, no .tmp left", () => {
  const home = tmpHome();
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "config.json"), "{}", { mode: 0o644 });
  saveConfig(home, defaultConfig("ws://r/ws", "box"));
  expect(statSync(join(home, "config.json")).mode & 0o777).toBe(0o600);
  expect(readdirSync(home).filter((f) => f.endsWith(".tmp"))).toEqual([]);
});

test("peer activity advances once per second and belongs to the original pairing", () => {
  const home = tmpHome();
  const peer = { id: "p1", name: "browser", pairedAt: 1 };
  const other = { id: "p2", name: "other", pairedAt: 2 };
  savePeers(home, [peer, other]);
  recordPeerActivity(home, peer, 2100);
  const stamp = peersStamp(home);
  recordPeerActivity(home, peer, 2900);
  recordPeerActivity(home, peer, 1900);
  expect(peersStamp(home)).toBe(stamp);
  recordPeerActivity(home, peer, 3800);
  expect(loadPeers(home)).toEqual([{ ...peer, lastActiveAt: 3800 }, other]);
  savePeers(home, [other]);
  recordPeerActivity(home, peer, 4500);
  expect(loadPeers(home)).toEqual([other]);
  const replacement = { ...peer, pairedAt: 5000 };
  savePeers(home, [replacement, other]);
  recordPeerActivity(home, peer, 6100);
  expect(loadPeers(home)).toEqual([replacement, other]);
});
