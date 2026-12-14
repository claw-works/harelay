import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isLive } from "./adapters/claude-live";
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
