import { claudeSessionsDir, liveClaudeSessions } from "./adapters/claude-live";
import { isAlive, leasePath, liveLease, procStartOf, readLease, releaseLease, takeLease } from "./control-lease";

const when = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

const ACTIONS = ["show", "take", "release", "takeover", "handback"];

/** Inspect live native processes and maintain lease files written by earlier releases. */
export async function runLease(home: string, args: string[], pidFlag?: string, out = console.log, err = console.error, deps: { sessionsDir?: string } = {}): Promise<number> {
  const [action, resumeId] = args.filter((a) => a !== "--force");
  if (!resumeId || !ACTIONS.includes(action)) {
    err("usage: harelay lease <show|take|release|takeover|handback> <claude-session-id> [--pid N] [--force]");
    return 2;
  }
  try { leasePath(home, resumeId); } catch (e) { err(e instanceof Error ? e.message : String(e)); return 2; }
  const sessionsDir = deps.sessionsDir ?? claudeSessionsDir();
  const live = await liveClaudeSessions(resumeId, sessionsDir);
  if (action === "takeover" || action === "handback") {
    if (action === "takeover" && live.length) {
      err("Claude is already running this conversation. Send from the browser to the original terminal.");
      return 1;
    }
    out(live.length ? "The original Claude process retains control." : "No live Claude process. Resume this conversation from the browser or the terminal.");
    return 0;
  }
  if (action === "show") {
    const lease = readLease(home, resumeId);
    if (!lease) out("legacy lease: none");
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
  out(`lease: terminal pid ${pid}${before && before.owner_pid !== pid ? ` (was ${before.by} pid ${before.owner_pid})` : ""}; legacy lease recorded`);
  return 0;
}
