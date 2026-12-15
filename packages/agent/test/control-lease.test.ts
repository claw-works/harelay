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

test.skipIf(!linux)("ClaudeAdapter control: terminal owns it until takeover; takeover is idempotent and fails closed; handback returns it", async () => {
  const home = tmp("harelay-lease-"), dir = tmp("harelay-cc-"), notifier = recorder();
  const a = new ClaudeAdapter({ leaseHome: home, sessionsDir: dir, notifier });
  expect(await a.controlOwner(RID)).toBeUndefined(); // nobody else: free
  const t = terminal(dir);
  expect(await a.controlOwner(RID)).toMatchObject({ pid: t.pid, by: "terminal", entrypoint: "cli" });

  notifier.fail = true;
  takeLease(home, RID, t.pid, procStartOf(t.pid), "terminal");
  await expect(a.takeControl(RID, "taken")).rejects.toThrow("未接管");
  expect(readLease(home, RID)).toMatchObject({ owner_pid: t.pid, by: "terminal" }); // old lease restored
  expect(await a.controlOwner(RID)).toMatchObject({ pid: t.pid, by: "terminal" });

  notifier.fail = false;
  expect(await a.takeControl(RID, "taken")).toBe(true);
  expect(await a.takeControl(RID, "taken")).toBe(false); // second client: no second notice
  expect(notifier.sent).toEqual([{ pid: t.pid, text: "taken" }]);
  expect(await a.controlOwner(RID)).toBeUndefined();
  expect(await a.holdsControl(RID)).toBe(true);

  expect(await a.releaseControl(RID, "back")).toBe(true);
  expect(await a.releaseControl(RID, "back")).toBe(false);
  expect(notifier.sent.at(-1)).toEqual({ pid: t.pid, text: "back" });
  expect(readLease(home, RID)).toMatchObject({ owner_pid: t.pid, by: "terminal" });
  expect(await a.controlOwner(RID)).toMatchObject({ pid: t.pid });
});

/** A query that never yields: enough for ClaudeAdapter.start to build a session. */
const idleQuery = () => {
  const q: any = (async function* () { await new Promise(() => {}); })();
  q.close = () => {};
  q.interrupt = async () => {};
  return q;
};

test.skipIf(!linux)("ClaudeAdapter.start refuses a live terminal's session unless this agent holds the lease", async () => {
  const home = tmp("harelay-lease-"), dir = tmp("harelay-cc-");
  const a = new ClaudeAdapter({ leaseHome: home, sessionsDir: dir, notifier: recorder() },
    { query: idleQuery as any, listSessions: (async () => []) as any, getSessionMessages: (async () => []) as any });
  terminal(dir);
  await expect(a.start({ cwd: tmpdir(), resumeId: RID })).rejects.toThrow("其他进程");
  await a.takeControl(RID, "taken");
  const s = await a.start({ cwd: tmpdir(), resumeId: RID });
  await s.close();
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
  expect(lines[0]).toBe("lease: none (free)");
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
  const a = new ClaudeAdapter({ leaseHome: tmp("harelay-lease-"), sessionsDir: dir, notifier: recorder() });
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

test.skipIf(!linux)("harelay lease takeover / handback act for the running agent and tell the terminal", async () => {
  const home = tmp("harelay-lease-"), dir = tmp("harelay-cc-"), notifier = recorder(), lines: string[] = [];
  const out = (s: string) => lines.push(s);
  const agent = Bun.spawn(["sleep", "30"]);
  cleanup.push(() => agent.kill("SIGKILL"));
  const me = { pid: agent.pid, procStart: procStartOf(agent.pid) };
  writeFileSync(join(home, "sessions.json"), JSON.stringify([{ id: "hsid-1", harness: "claude", cwd: "/x", title: "t", resumeId: RID, createdAt: 1, updatedAt: 1 }]));
  const t = terminal(dir);
  const deps = { notifier, sessionsDir: dir, agents: async () => [me] };

  notifier.fail = true;
  expect(await runLease(home, ["takeover", RID], undefined, out, out, deps)).toBe(1);
  expect(readLease(home, RID)).toBeUndefined(); // failed closed
  notifier.fail = false;
  expect(await runLease(home, ["takeover", RID], undefined, out, out, deps)).toBe(0);
  expect(readLease(home, RID)).toMatchObject({ owner_pid: agent.pid, owner_procStart: me.procStart, by: "harelay" });
  expect(notifier.sent).toEqual([{ pid: t.pid, text: expect.stringContaining("会话 hsid-1") }]);
  expect(await runLease(home, ["takeover", RID], undefined, out, out, deps)).toBe(0);
  expect(notifier.sent).toHaveLength(1);

  expect(await runLease(home, ["handback", RID], undefined, out, out, deps)).toBe(0);
  expect(readLease(home, RID)).toMatchObject({ owner_pid: t.pid, by: "terminal" });
  expect(notifier.sent.at(-1)!.text).toContain("交还");
  expect(await runLease(home, ["handback", RID], undefined, out, out, deps)).toBe(0);
  expect(notifier.sent).toHaveLength(2);
  expect(await runLease(home, ["takeover", RID], undefined, out, out, { ...deps, agents: async () => [] })).toBe(1);
});
