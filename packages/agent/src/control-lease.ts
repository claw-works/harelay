import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { isLive } from "./adapters/claude-live";
import { HarelayError } from "./errors";

/** Legacy lease metadata, retained for CLI diagnostics. */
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

export interface AgentProc { pid: number; procStart?: string }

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
