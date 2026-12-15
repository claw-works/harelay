import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClaudeAdapter } from "../src/adapters/claude";
import { liveClaudeSessions } from "../src/adapters/claude-live";
import { ClaudePeerNotifier } from "../src/adapters/claude-peer";
import {
  belongsToAgent, findRunningAgents, holdsLease, isAlive, leasePath, liveLease, procStartOf, readLease, releaseLease, takeLease, writeAgentPid,
} from "../src/control-lease";
import { runLease } from "../src/lease-cli";

const linux = process.platform === "linux";
const RID = "0f8b6b1e-7e43-4d43-9d3c-6b0e9a1c2d3e";
const cleanup: (() => void)[] = [];
afterEach(() => { for (const f of cleanup.splice(0)) f(); });

const tmp = (p: string) => {
  const d = mkdtempSync(join(tmpdir(), p));
  cleanup.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
};
/** A long-lived process standing in for a terminal Claude CLI, with its ~/.claude/sessions record. */
function terminal(dir: string, sessionId = RID, extra: Record<string, unknown> = {}) {
  const p = Bun.spawn(["sleep", "30"]);
  cleanup.push(() => p.kill("SIGKILL"));
  writeFileSync(join(dir, `${p.pid}.json`), JSON.stringify({ pid: p.pid, sessionId, procStart: procStartOf(p.pid), entrypoint: "cli", cwd: "/x", ...extra }));
  return p;
}
async function exitedPid() {
  const p = Bun.spawn(["true"]);
  await p.exited;
  return p.pid;
}

test("takeLease writes atomically and readLease reads it back; release clears it", () => {
  const home = tmp("harelay-lease-");
  const l = takeLease(home, RID, 1234, "99", "terminal");
  expect(readLease(home, RID)).toEqual(l);
  expect(l).toMatchObject({ owner_pid: 1234, owner_procStart: "99", by: "terminal" });
  expect(readdirSync(join(home, "lease"))).toEqual([`${RID}.json`]); // no tmp file left behind
  takeLease(home, RID, 4321, undefined, "harelay");
  expect(readLease(home, RID)).toMatchObject({ owner_pid: 4321, by: "harelay" });
  releaseLease(home, RID);
  expect(readLease(home, RID)).toBeUndefined();
  expect(() => leasePath(home, "../evil")).toThrow();
  writeFileSync(leasePath(home, RID), "{not json");
  expect(readLease(home, RID)).toBeUndefined();
});

test.skipIf(!linux)("isAlive: a running pid with its procStart is alive; a mismatched procStart or exited pid is dead", async () => {
  expect(await isAlive(process.pid, procStartOf(process.pid))).toBe(true);
  expect(await isAlive(process.pid, String(Number(procStartOf(process.pid)) + 1))).toBe(false); // pid reused
  expect(await isAlive(await exitedPid(), undefined)).toBe(false);
});

test.skipIf(!linux)("liveLease: a lease held by a dead (or reused) pid is free; holdsLease matches only this process", async () => {
  const home = tmp("harelay-lease-");
  takeLease(home, RID, await exitedPid(), undefined, "terminal");
  expect(await liveLease(home, RID)).toBeUndefined();
  takeLease(home, RID, process.pid, "1", "harelay"); // same pid, other start time: a previous incarnation
  expect(await liveLease(home, RID)).toBeUndefined();
  expect(await holdsLease(home, RID)).toBe(false);
  takeLease(home, RID, process.pid, procStartOf(process.pid), "harelay");
  expect(await holdsLease(home, RID)).toBe(true);
});

test.skipIf(!linux)("liveClaudeSessions keeps only live records of that session", async () => {
  const dir = tmp("harelay-cc-");
  const t = terminal(dir);
  terminal(dir, "another-session");
  const dead = await exitedPid();
  writeFileSync(join(dir, `${dead}.json`), JSON.stringify({ pid: dead, sessionId: RID }));
  const reused = Bun.spawn(["sleep", "30"]);
  cleanup.push(() => reused.kill("SIGKILL"));
  writeFileSync(join(dir, `${reused.pid}.json`), JSON.stringify({ pid: reused.pid, sessionId: RID, procStart: "1" }));
  expect((await liveClaudeSessions(RID, dir)).map((r) => r.pid)).toEqual([t.pid]);
});

/** A notifier that records what it was asked to deliver; `fail` makes it throw. */
function recorder() {
  const sent: { pid: number; text: string }[] = [];
  const n = { fail: false, sent, notify: async (t: { pid: number }, text: string) => {
    if (n.fail) throw new Error("socket gone");
    sent.push({ pid: t.pid, text });
  } };
  return n;
}

test.skipIf(!linux)("only one matching terminal accepts browser messages, including while busy", async () => {
  const dir = tmp("harelay-cc-"), notifier = recorder();
  const adapter = new ClaudeAdapter({ sessionsDir: dir, notifier });
  const process = terminal(dir, RID, { startedAt: 123, messagingSocketPath: "/fixture.sock", status: "busy" });
  const target = {pid: process.pid, startedAt: 123};
  expect((await adapter.controlOwner(RID))?.terminal).toEqual(target);
  await adapter.sendTerminal(RID, target, "hello", "first");
  await expect(adapter.sendTerminal(RID, {...target, startedAt: 124}, "wrong generation", "second")).rejects.toThrow("更换");
  terminal(dir);
  expect((await adapter.controlOwner(RID))?.terminal).toBeUndefined();
  await expect(adapter.sendTerminal(RID, target, "ambiguous", "third")).rejects.toThrow();
  expect(notifier.sent).toHaveLength(1);
});

/** A query that never yields: enough for ClaudeAdapter.start to build a session. */
const idleQuery = () => {
  const q: any = (async function* () { await new Promise(() => {}); })();
  q.close = () => {};
  q.interrupt = async () => {};
  return q;
};

test.skipIf(!linux)("ClaudeAdapter.start refuses a live terminal's session even if this agent holds a legacy lease", async () => {
  const home = tmp("harelay-lease-"), dir = tmp("harelay-cc-");
  const a = new ClaudeAdapter({ sessionsDir: dir, notifier: recorder() },
    { query: idleQuery as any, listSessions: (async () => []) as any, getSessionMessages: (async () => []) as any });
  terminal(dir);
  await expect(a.start({ cwd: tmpdir(), resumeId: RID })).rejects.toThrow("其他进程");
  takeLease(home, RID, process.pid, procStartOf(process.pid), "harelay");
  await expect(a.start({ cwd: tmpdir(), resumeId: RID })).rejects.toThrow("其他进程");
});

test.skipIf(process.platform === "win32")("ClaudePeerNotifier speaks Claude Code's socket protocol: auth line, then a user line", async () => {
  const dir = tmp("harelay-cc-"), sock = join(dir, "peer.sock"), token = "ab".repeat(16);
  writeFileSync(join(dir, `4242.${createHash("sha256").update(sock).digest("hex")}.key`), JSON.stringify({ peerToken: token }));
  let got = "";
  const server: Server = createServer((c) => c.on("data", (d) => (got += d)));
  await new Promise<void>((r) => server.listen(sock, r));
  cleanup.push(() => server.close());
  await new ClaudePeerNotifier(dir).notify({ pid: 4242, sessionId: RID, messagingSocketPath: sock }, "hello terminal");
  for (let i = 0; i < 100 && got.split("\n").length < 3; i++) await Bun.sleep(5);
  const [auth, user] = got.trim().split("\n").map((l) => JSON.parse(l));
  expect(auth).toEqual({ type: "auth", token });
  expect(user).toMatchObject({ type: "user", message: { content: "hello terminal" }, session_id: RID, from: "harelay", priority: "next" });
  await expect(new ClaudePeerNotifier(dir).notify({ pid: 4343, sessionId: RID, messagingSocketPath: sock }, "x")).rejects.toThrow("密钥");
});

test.skipIf(!linux)("harelay lease show / take --pid / release", async () => {
  const home = tmp("harelay-lease-"), lines: string[] = [];
  const out = (s: string) => lines.push(s);
  expect(await runLease(home, ["show", RID], undefined, out, out)).toBe(0);
  expect(lines[0]).toBe("legacy lease: none");
  expect(await runLease(home, ["take", RID], String(process.pid), out, out)).toBe(0);
  expect(readLease(home, RID)).toMatchObject({ owner_pid: process.pid, by: "terminal", owner_procStart: procStartOf(process.pid) });
  expect(await runLease(home, ["take", RID], String(await exitedPid()), out, out)).toBe(1);
  expect(await runLease(home, ["bogus", RID], undefined, out, out)).toBe(2);
  expect(await runLease(home, ["release", RID], undefined, out, out)).toBe(0);
  expect(existsSync(leasePath(home, RID))).toBe(false);
});

test.skipIf(!linux)("a CLI in a process group this agent spawned is never a foreign owner", async () => {
  const { ClaudeProcessGroup } = await import("../src/adapters/claude-process");
  const dir = tmp("harelay-cc-"), group = new ClaudeProcessGroup();
  const child = group.spawn({ command: "sleep", args: ["30"], env: process.env, signal: new AbortController().signal });
  cleanup.push(() => void group.close());
  writeFileSync(join(dir, `${child.pid}.json`), JSON.stringify({ pid: child.pid, sessionId: RID, procStart: procStartOf(child.pid!), entrypoint: "sdk-ts" }));
  const a = new ClaudeAdapter({ sessionsDir: dir, notifier: recorder() });
  expect(await a.controlOwner(RID)).toBeUndefined();
  child.kill("SIGKILL");
  await group.close();
});

test("findRunningAgents: a live pid file wins; otherwise a /proc scan finds `harelay start` of this home only", async () => {
  const root = tmp("harelay-proc-"), home = join(root, ".harelay");
  const put = (pid: number, argv: string[], env: string[]) => {
    const d = join(root, "proc", String(pid));
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "cmdline"), argv.join("\0") + "\0");
    writeFileSync(join(d, "environ"), env.join("\0") + "\0");
  };
  put(111, ["/home/u/.local/bin/harelay", "start"], [`HARELAY_HOME=${home}`]);
  put(222, ["/home/u/.local/bin/harelay", "start"], [`HARELAY_HOME=${join(root, "other")}`]);
  put(333, ["/home/u/.local/bin/harelay", "pair"], [`HARELAY_HOME=${home}`]);
  put(444, ["bun", "packages/agent/src/cli.ts", "start"], ["PATH=/bin"]); // default home = $HOME/.harelay
  const proc = join(root, "proc"), env = { HOME: root };
  if (linux) expect((await findRunningAgents(home, env, proc)).map((a) => a.pid).sort()).toEqual([111, 444]);
  const agent = Bun.spawn(["sleep", "30"]);
  cleanup.push(() => agent.kill("SIGKILL"));
  writeAgentPid(home, agent.pid);
  expect(await findRunningAgents(home, env, proc)).toEqual([{ pid: agent.pid, procStart: procStartOf(agent.pid) }]);
});

test.skipIf(!linux)("belongsToAgent: descendants of the agent are its own, other processes are not", () => {
  const child = Bun.spawn(["sleep", "30"]);
  cleanup.push(() => child.kill("SIGKILL"));
  expect(belongsToAgent(child.pid, process.pid)).toBe(true);
  expect(belongsToAgent(process.pid, child.pid)).toBe(false);
});

test.skipIf(!linux)("even --force cannot take a live terminal away from its process", async () => {
  const home = tmp("harelay-lease-"), dir = tmp("harelay-cc-");
  terminal(dir);
  const out = () => {};
  expect(await runLease(home, ["takeover", RID, "--force"], undefined, out, out, {sessionsDir: dir})).toBe(1);
  expect(readLease(home, RID)).toBeUndefined();
  expect(await runLease(home, ["handback", RID], undefined, out, out, {sessionsDir: dir})).toBe(0);
});
