import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { type ClaudeLiveRecord, isLive } from "./adapters/claude-live";
import type { ClaudeNotifier } from "./adapters/claude-peer";
import { HarelayError } from "./errors";

/**
 * Which process may drive one Claude conversation. Nothing is ever stopped: harelay refuses to start or send while
 * another live CLI runs the conversation and harelay does not hold the lease; on takeover the terminal is told over
 * Claude Code's cross-session socket to stay read-only (see docs/control-lease.md). The owner is a process — the
 * harelay agent (which owns the CLIs it spawns) or a terminal CLI — never a browser. A lease whose owner process is
 * gone (pid exited or reused) counts as free.
 */
export interface Lease { owner_pid: number; owner_procStart?: string; by: string; since: number }

const ID = /^[\w.:-]{1,256}$/;

export function leasePath(home: string, resumeId: string): string {
  if (!ID.test(resumeId) || resumeId.includes("..")) throw new HarelayError("bad_request", `invalid Claude session id: ${resumeId}`);
  return join(home, "lease", `${resumeId}.json`);
}

/** The lease file as written, live or not; undefined when missing or unreadable. */
export function readLease(home: string, resumeId: string): Lease | undefined {
  try {
    const l = JSON.parse(readFileSync(leasePath(home, resumeId), "utf8"));
    return Number.isSafeInteger(l?.owner_pid) && l.owner_pid > 0 ? l : undefined;
  } catch (e) {
    if (e instanceof HarelayError) throw e;
    return undefined;
  }
}

/** Field 22 of /proc/<pid>/stat (start time in clock ticks since boot), as Claude Code records it; undefined off Linux. */
export function procStartOf(pid: number): string | undefined {
  if (process.platform !== "linux") return undefined;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
  } catch { return undefined; }
}

/** Process group of pid, or undefined when it can't be read. */
export function processGroupOf(pid: number): number | undefined {
  if (process.platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const pgid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[2]);
      return Number.isSafeInteger(pgid) ? pgid : undefined;
    } catch { return undefined; }
  }
  const r = spawnSync("ps", ["-o", "pgid=", "-p", String(pid)], { encoding: "utf8" });
  const pgid = Number(r.stdout?.trim());
  return r.status === 0 && Number.isSafeInteger(pgid) && pgid > 0 ? pgid : undefined;
}

export const isAlive = (pid: number, procStart?: string) => isLive(pid, procStart);

/** The lease when its owner still runs; undefined when there is none or the owner is gone (free). */
export async function liveLease(home: string, resumeId: string): Promise<Lease | undefined> {
  const l = readLease(home, resumeId);
  return l && (await isAlive(l.owner_pid, l.owner_procStart)) ? l : undefined;
}

/** True when this very process holds the lease. */
export async function holdsLease(home: string, resumeId: string, pid = process.pid): Promise<boolean> {
  const l = await liveLease(home, resumeId);
  return !!l && l.owner_pid === pid && (l.owner_procStart === undefined || l.owner_procStart === procStartOf(pid));
}

/** Writes the lease atomically (tmp + rename), replacing any holder. */
export function takeLease(home: string, resumeId: string, pid: number, procStart: string | undefined, by: string): Lease {
  const path = leasePath(home, resumeId);
  mkdirSync(join(home, "lease"), { recursive: true, mode: 0o700 });
  const lease: Lease = { owner_pid: pid, ...(procStart ? { owner_procStart: procStart } : {}), by, since: Date.now() };
  const tmp = `${path}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.tmp`;
  writeFileSync(tmp, JSON.stringify(lease) + "\n", { mode: 0o600 });
  renameSync(tmp, path);
  return lease;
}

/** Removes the lease: nobody holds it. */
export function releaseLease(home: string, resumeId: string) {
  rmSync(leasePath(home, resumeId), { force: true });
}

/**
 * What the other live CLI is told when harelay takes control / gives it back (sid: harelay's session id). Background
 * tasks (background Bash, Monitor) keep running either way; their completions reach the terminal, which only reports
 * them read-only while harelay holds the lease.
 */
export const TAKEOVER_NOTICE = (sid: string) => `控制权已由 harelay 网页端接管（会话 ${sid}）。请停止修改文件、启动程序或操作角色，只做只读观察，直到收到交还通知，或终端里有人输入新消息（那时控制权自动回到终端）。后台任务（后台 Bash、Monitor 等）可以继续运行，它们的结果只做只读汇报，不要据此修改文件或开始新的操作。`;
/** 强制接管: the lease stays with harelay; the terminal is asked to stop its subagents first (background tasks may run on). */
export const FORCE_TAKEOVER_NOTICE = (sid: string) => `控制权已由 harelay 网页端强制接管（会话 ${sid}）。请先用 TaskStop 停止你正在运行的子代理（Agent / Task 工具启动的），再做别的；后台任务（后台 Bash、Monitor 等）不用停，它们的结果只做只读汇报。之后请停止修改文件、启动程序或操作角色，只做只读观察，直到收到交还通知，或终端里有人输入新消息（那时控制权自动回到终端）。`;
/** Sent while a web message waits for the terminal's running turn: harelay takes over once that turn ends. */
export const QUEUED_NOTICE = (sid: string) => `harelay 网页端有一条消息在排队（会话 ${sid}）。这一轮结束后控制权交给 harelay：请收尾当前操作，不要开始新的操作。`;
/**
 * The terminal's main turn is idle but its subagents still run: harelay runs the web turn(s) in between and hands
 * control back by itself. Informational only — the subagents are not asked to change anything.
 */
export const INTERJECT_NOTICE = (sid: string) => `harelay 网页端插播一轮（会话 ${sid}），完成后自动交还控制权给你。你的子代理照常继续工作。`;
export const INTERJECT_DONE_NOTICE = (sid: string) => `harelay 网页端的插播已结束（会话 ${sid}），控制权已交还给你，你可以恢复正常工作。`;
export const HANDBACK_NOTICE = (sid: string) => `harelay 网页端已交还控制权（会话 ${sid}）。你可以恢复正常工作。`;

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The process that owns harelay's side of a session: a running `harelay start`. */
export interface AgentProc { pid: number; procStart?: string }

/**
 * Leases the conversation to agent (by "harelay") and tells every CLI in `others` to stay read-only. Fails closed:
 * if a notice can't be delivered the previous lease is put back. false = agent already held it (nothing sent).
 * notice undefined: the others were told already (a queued web message warned them), nothing is sent.
 */
export async function leaseToHarelay(o: { home: string; resumeId: string; agent: AgentProc; others: ClaudeLiveRecord[]; notifier: ClaudeNotifier; notice?: string }): Promise<boolean> {
  if (await holdsLease(o.home, o.resumeId, o.agent.pid)) return false;
  const previous = readLease(o.home, o.resumeId);
  takeLease(o.home, o.resumeId, o.agent.pid, o.agent.procStart, "harelay");
  try {
    if (o.notice !== undefined) for (const r of o.others) await o.notifier.notify(r, o.notice);
  } catch (e) {
    if (previous) takeLease(o.home, o.resumeId, previous.owner_pid, previous.owner_procStart, previous.by);
    else releaseLease(o.home, o.resumeId);
    throw new HarelayError("internal", `未能通知终端，未接管：${msg(e)}`);
  }
  return true;
}

/** Hands the lease from agent to the only other live CLI (or frees it) and tells them. false = agent did not hold it. */
export async function leaseToTerminal(o: { home: string; resumeId: string; agent: AgentProc; others: ClaudeLiveRecord[]; notifier: ClaudeNotifier; notice: string }): Promise<boolean> {
  if (!(await holdsLease(o.home, o.resumeId, o.agent.pid))) return false;
  if (o.others.length === 1) takeLease(o.home, o.resumeId, o.others[0].pid, o.others[0].procStart, "terminal");
  else releaseLease(o.home, o.resumeId);
  // Control is back with the terminal either way; a lost notice only means its model hasn't heard yet.
  const failed: string[] = [];
  for (const r of o.others) await o.notifier.notify(r, o.notice).catch((e) => failed.push(msg(e)));
  if (failed.length) throw new HarelayError("internal", `已交还，但未能通知终端：${failed.join("; ")}`);
  return true;
}

/** The terminal CLI among `others` that should get the lease: the only entrypoint "cli" one, else the only one. */
export function terminalOf(others: ClaudeLiveRecord[]): ClaudeLiveRecord | undefined {
  const cli = others.filter((r) => r.entrypoint === "cli");
  return cli.length === 1 ? cli[0] : others.length === 1 ? others[0] : undefined;
}

/**
 * A human typed into the terminal while agent held the lease: the lease goes to that terminal (or is freed when it
 * can't be told apart), without a notice — the human is there. false = agent did not hold it.
 */
export async function leaseToTyper(o: { home: string; resumeId: string; agent: AgentProc; others: ClaudeLiveRecord[] }): Promise<boolean> {
  if (!(await holdsLease(o.home, o.resumeId, o.agent.pid))) return false;
  const t = terminalOf(o.others);
  if (t) takeLease(o.home, o.resumeId, t.pid, t.procStart, "terminal");
  else releaseLease(o.home, o.resumeId);
  return true;
}

/** ppid of pid on Linux; undefined elsewhere or when it can't be read. */
export function parentOf(pid: number): number | undefined {
  if (process.platform !== "linux") return undefined;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
    return Number.isSafeInteger(ppid) ? ppid : undefined;
  } catch { return undefined; }
}

/**
 * pid is the agent, runs under it, or sits in a process group whose leader (a launcher) the agent spawned — what an
 * agent-spawned CLI looks like even when seen from another process (the CLI's own `harelay lease` commands).
 */
export function belongsToAgent(pid: number, agentPid: number): boolean {
  for (let p: number | undefined = pid, n = 0; p && p > 1 && n < 64; p = parentOf(p), n++) if (p === agentPid) return true;
  const pgid = processGroupOf(pid);
  return pgid !== undefined && pgid !== pid && parentOf(pgid) === agentPid;
}

const agentPidFile = (home: string) => join(home, "agent.pid");

/** Written by `harelay start` so shell commands can find the running agent of this HARELAY_HOME. */
export function writeAgentPid(home: string, pid = process.pid) {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const path = agentPidFile(home), tmp = `${path}.${pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ pid, procStart: procStartOf(pid) }) + "\n", { mode: 0o600 });
  renameSync(tmp, path);
}

/** Running `harelay start` processes of this home: the pid file if it is live, else a /proc scan (Linux). */
export async function findRunningAgents(home: string, env: Record<string, string | undefined> = process.env, proc = "/proc"): Promise<AgentProc[]> {
  try {
    const a = JSON.parse(readFileSync(agentPidFile(home), "utf8"));
    if (Number.isSafeInteger(a?.pid) && a.pid !== process.pid && await isAlive(a.pid, a.procStart)) return [{ pid: a.pid, procStart: a.procStart }];
  } catch { /* none, or an older agent that writes no pid file */ }
  if (process.platform !== "linux") return [];
  const want = resolve(home), found: AgentProc[] = [];
  let entries: string[] = [];
  try { entries = readdirSync(proc); } catch { return []; }
  for (const name of entries) {
    const pid = Number(name);
    if (!/^\d+$/.test(name) || pid === process.pid) continue;
    try {
      const argv = readFileSync(join(proc, name, "cmdline"), "utf8").split("\0").filter(Boolean);
      const i = argv.findIndex((a) => basename(a) === "harelay" || a.endsWith("/agent/src/cli.ts"));
      if (i < 0 || argv[i + 1] !== "start") continue;
      const environ = readFileSync(join(proc, name, "environ"), "utf8").split("\0");
      const h = environ.find((e) => e.startsWith("HARELAY_HOME="))?.slice("HARELAY_HOME=".length);
      const home2 = resolve(h || join(env.HOME || homedir(), ".harelay"));
      if (home2 === want) found.push({ pid, procStart: procStartOf(pid) });
    } catch { /* gone, or not ours to read */ }
  }
  return found;
}
