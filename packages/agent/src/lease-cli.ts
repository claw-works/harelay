import { liveClaudeSessions } from "./adapters/claude-live";
import { isAlive, leasePath, liveLease, procStartOf, readLease, releaseLease, takeLease } from "./control-lease";

const when = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

/** `harelay lease show|take|release <claude-session-id> [--pid N]`; returns the exit code. */
export async function runLease(home: string, args: string[], pidFlag?: string, out = console.log, err = console.error): Promise<number> {
  const [action, resumeId] = args;
  if (!resumeId || !["show", "take", "release"].includes(action)) {
    err("usage: harelay lease <show|take|release> <claude-session-id> [--pid N]");
    return 2;
  }
  try { leasePath(home, resumeId); } catch (e) { err(e instanceof Error ? e.message : String(e)); return 2; }
  const live = await liveClaudeSessions(resumeId);
  if (action === "show") {
    const lease = readLease(home, resumeId);
    if (!lease) out("lease: none (free)");
    else out(`lease: ${lease.by} pid ${lease.owner_pid} since ${when(lease.since)}${(await isAlive(lease.owner_pid, lease.owner_procStart)) ? "" : " (owner gone: free)"}`);
    for (const r of live) out(`live: pid ${r.pid} ${r.entrypoint ?? "?"} ${r.cwd ?? ""}`);
    if (!live.length) out("live: no Claude process runs this conversation");
    return 0;
  }
  if (action === "release") {
    releaseLease(home, resumeId);
    out("lease cleared");
    return 0;
  }
  let pid: number;
  if (pidFlag !== undefined) {
    pid = Number(pidFlag);
    if (!Number.isSafeInteger(pid) || pid < 1) { err("--pid must be a process id"); return 2; }
  } else {
    // A terminal CLI reports entrypoint "cli"; the ones harelay launches through the SDK report sdk-*.
    const terminals = live.filter((r) => r.entrypoint === "cli");
    if (terminals.length !== 1) {
      err(terminals.length ? `several terminal Claude processes run ${resumeId}: ${terminals.map((r) => r.pid).join(", ")}; pick one with --pid` : `no terminal Claude process runs ${resumeId}; pass --pid`);
      return 1;
    }
    pid = terminals[0].pid;
  }
  const rec = live.find((r) => r.pid === pid), procStart = rec?.procStart ?? procStartOf(pid);
  if (!(await isAlive(pid, procStart))) { err(`process ${pid} is not running`); return 1; }
  const before = await liveLease(home, resumeId);
  takeLease(home, resumeId, pid, procStart, "terminal");
  out(`lease: terminal pid ${pid}${before && before.owner_pid !== pid ? ` (was ${before.by} pid ${before.owner_pid})` : ""}; harelay is now read-only for this conversation`);
  return 0;
}
