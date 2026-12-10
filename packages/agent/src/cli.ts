#!/usr/bin/env bun
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import * as qrcode from "qrcode-terminal";
import { deviceIdOf, generateIdentity, ready } from "@harelay/protocol";
import { buildAdapters } from "./adapters";
import { Agent } from "./agent";
import { runPairing } from "./pair";
import {
  defaultConfig, homeDir, loadConfig, loadIdentity, loadPeers, saveConfig, saveIdentity, savePeers,
} from "./store";

const USAGE = `usage: harelay <command>
  init [--relay <ws-url>] [--name <name>]   create identity and config
  pair [--web <https-url>]                  show a one-time pairing QR code (5 min)
  start                                     connect to the relay and serve sessions
  peers                                     list paired devices
  unpair <id-prefix|name>                   revoke a paired device
env: HARELAY_HOME (default ~/.harelay)`;

await ready;
const [cmd, ...rest] = process.argv.slice(2);
const die = (msg: string, code = 2): never => {
  console.error(msg);
  process.exit(code);
};
const flag = (name: string) => {
  const i = rest.indexOf(`--${name}`);
  if (i < 0) return undefined;
  const v = rest[i + 1];
  if (v === undefined || v.startsWith("--")) return die(`--${name} needs a value`);
  return v;
};
const relayFlag = flag("relay");
if (relayFlag) {
  let proto = "";
  try { proto = new URL(relayFlag).protocol; } catch {}
  if (proto !== "ws:" && proto !== "wss:") die(`--relay must be a ws:// or wss:// URL, got ${relayFlag}`);
}
const home = homeDir();

switch (cmd) {
  case "init": {
    if (!loadIdentity(home)) saveIdentity(home, generateIdentity());
    const prev = existsSync(join(home, "config.json")) ? loadConfig(home) : defaultConfig();
    const cfg = { ...prev, relay: relayFlag ?? prev.relay, name: flag("name") ?? prev.name };
    saveConfig(home, cfg);
    console.log(`initialized ${home}\n  device: ${deviceIdOf(loadIdentity(home)!)}\n  relay:  ${cfg.relay}\n  name:   ${cfg.name}`);
    break;
  }
  case "pair": {
    const cfg = loadConfig(home);
    if (!process.stdin.isTTY) die("harelay pair needs an interactive terminal to confirm the device");
    const r = await runPairing(home, {
      webBase: flag("web"),
      onStatus: (st) => console.log(`relay ${cfg.relay}: ${st}`),
      confirm: async (d) => {
        const rl = createInterface({ input: process.stdin, output: process.stdout }); // short-lived so Ctrl-C works elsewhere
        try {
          return /^y(es)?$/i.test((await rl.question(`Pair device "${d.name}" (${d.id.slice(0, 12)})? [y/N] `)).trim());
        } finally {
          rl.close();
        }
      },
      onUrl: (url) => {
        qrcode.generate(url, { small: true });
        console.log(`\nScan the QR code or open the link below in the browser you want to pair.\n${url}\n\nwaiting up to 5 minutes...`);
      },
    }).catch((e) => die(e instanceof Error ? e.message : String(e), 1));
    console.log(`paired with ${r.name} (${r.id.slice(0, 8)})`);
    process.exit(0);
  }
  case "start": {
    const agent = new Agent(home, buildAdapters(loadConfig(home)));
    console.log(`agent "${agent.config.name}" connecting to ${agent.config.relay} ...`);
    await agent.start();
    console.log(`online\nharnesses: ${(await agent.sessions.harnesses()).join(", ") || "(none available)"}`);
    let stopping = false;
    const shutdown = async () => {
      if (stopping) process.exit(1);
      stopping = true;
      setTimeout(() => process.exit(1), 5000).unref();
      await agent.stop();
      process.exit(0);
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    break;
  }
  case "peers": {
    const peers = loadPeers(home);
    if (!peers.length) console.log("no paired devices");
    for (const p of peers) console.log(`${p.id.slice(0, 12)}  ${p.name}  ${new Date(p.pairedAt).toISOString()}`);
    break;
  }
  case "unpair": {
    const key = rest[0];
    if (!key) {
      console.error("usage: harelay unpair <id-prefix|name>");
      process.exit(2);
    }
    const peers = loadPeers(home);
    const hit = peers.filter((p) => p.name === key || p.id.startsWith(key));
    if (hit.length !== 1) {
      console.error(hit.length ? `ambiguous: ${hit.map((p) => p.name).join(", ")}` : `no device matches ${key}`);
      process.exit(1);
    }
    savePeers(home, peers.filter((p) => p !== hit[0]));
    console.log(`unpaired ${hit[0].name}`);
    break;
  }
  default:
    console.log(USAGE);
    process.exit(cmd && cmd !== "help" ? 2 : 0);
}
