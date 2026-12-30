#!/usr/bin/env bun
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import * as qrcode from "qrcode-terminal";
import { deviceIdOf, ready } from "@harelay/protocol";
import { buildAdapters } from "./adapters";
import { agentVersion } from "./version";
import { Agent } from "./agent";
import { syncAdmission } from "./enrollment";
import { runPairing } from "./pair";
import {
  defaultConfig, ensureIdentity, homeDir, loadConfig, loadIdentity, loadPeers, saveConfig, updatePeers,
} from "./store";

const USAGE = `usage: harelay <command>
  --version                                 print the running build revision
  init [--relay <ws-url>] [--code <code>] [--name <name>]   initialize or enroll a work machine
  pair [--web <https-url>]                  show a one-time pairing QR code (5 min)
  start                                     connect to the relay and serve sessions
  peers                                     list paired devices and their last activity (UTC)
  tasks list                                list local tasks and IDs as JSON
  tasks <pause|resume> <name>               pause or resume a uniquely named local task
  tasks <pause|resume> --id <task-id>       pause or resume by exact task ID
  unpair <id-prefix|name>                   revoke a paired device
  lease show <claude-session-id>            list live Claude processes and any legacy lease
  lease release <claude-session-id>         clear a legacy lease file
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
const home = homeDir();

switch (cmd) {
  case "--version": console.log(agentVersion); break;
  case "automation-mcp": {
    if ((rest.length < 2 || rest.length > 4 || (rest[3] && !/^[a-f0-9-]{36}$/.test(rest[3]))) || !rest[0] || !/^[\w-]{1,128}$/.test(rest[1])) die("expected automation-mcp <worker-home> <session-id> [session-cwd [project-id]]");
    const { serveAutomationTools } = await import("./automation-mcp");
    await serveAutomationTools(rest[0], rest[1], rest[2], rest[3]);
    break;
  }
  case "init": {
    const relayFlag = flag("relay");
    if (relayFlag) {
      let proto = "";
      try { proto = new URL(relayFlag).protocol; } catch {}
      if (proto !== "ws:" && proto !== "wss:") die(`--relay must be a ws:// or wss:// URL, got ${relayFlag}`);
    }
    const identity = ensureIdentity(home);
    const prev = existsSync(join(home, "config.json")) ? loadConfig(home) : defaultConfig();
    const cfg = { ...prev, relay: relayFlag ?? prev.relay, name: flag("name") ?? prev.name };
    if (cfg.relay !== prev.relay) delete cfg.privateRelay;
    const code = flag("code");
    if (relayFlag || code !== undefined || cfg.privateRelay) {
      const privateMode = await syncAdmission(home, cfg.relay, identity, { code, workerName: cfg.name, requirePrivate: code !== undefined || !!cfg.privateRelay })
        .catch(e => die(e.message, 1));
      if (privateMode) cfg.privateRelay = true;
    }
    saveConfig(home, cfg);
    console.log(`initialized ${home}\n  device: ${deviceIdOf(identity)}\n  relay:  ${cfg.relay}\n  name:   ${cfg.name}`);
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
    try { (await import("./control-lease")).writeAgentPid(home); } catch (e) { console.error(`cannot write agent.pid: ${e instanceof Error ? e.message : String(e)}`); }
    console.log(`agent "${agent.config.name}" connecting to ${agent.config.relay} ...`);
    await agent.start().catch(e => die(e.message, 1));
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
    for (const p of peers) {
      const active = p.lastActiveAt === undefined ? "unknown" : new Date(p.lastActiveAt).toISOString().replace(/\.\d{3}Z$/, "Z");
      console.log(`${p.id.slice(0, 12)} ${p.name}：\ncreated：${new Date(p.pairedAt).toISOString()}\nlast active：${active}\n---`);
    }
    break;
  }
  case "tasks": {
    const [action, key, id] = rest;
    const byName = rest.length === 2;
    const byId = rest.length === 3 && key === "--id" && !!id;
    const valid = action === "list" ? rest.length === 1 : (action === "pause" || action === "resume") && (byName || byId);
    if (!valid) {
      die("usage: harelay tasks list | harelay tasks <pause|resume> <name> | harelay tasks <pause|resume> --id <task-id>");
    }
    const { Automations } = await import("./automations");
    const tasks = new Automations(home);
    try {
      const result = action === "list"
        ? tasks.catalog().map(t => ({ ...t, paused: !!t.paused, queued: !!t.queued }))
        : tasks.setPaused(id ?? { name: key }, action === "pause");
      console.log(JSON.stringify(result, null, 2));
    } catch (e) {
      console.error(e instanceof Error ? e.message : String(e));
      process.exitCode = 1;
    } finally { tasks.close(); }
    break;
  }
  case "lease": {
    const { runLease } = await import("./lease-cli");
    process.exit(await runLease(home, rest, flag("pid")));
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
    updatePeers(home, current => current.filter(p => p.id !== hit[0].id));
    const cfg = loadConfig(home);
    if (cfg.privateRelay) {
      await syncAdmission(home, cfg.relay, loadIdentity(home)!).catch(e =>
        die(`已撤销本地配对。Relay 尚未确认更新：${e.message}。恢复连接后运行 harelay init 以同步。`, 1));
    }
    console.log(`unpaired ${hit[0].name}`);
    break;
  }
  default:
    console.log(USAGE);
    process.exit(cmd && cmd !== "help" ? 2 : 0);
}
