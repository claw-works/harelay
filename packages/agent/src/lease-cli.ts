import { readFileSync } from "node:fs";
import { join } from "node:path";
import { claudeSessionsDir, liveClaudeSessions } from "./adapters/claude-live";
import { ClaudePeerNotifier, type ClaudeNotifier } from "./adapters/claude-peer";
import { SubagentWatch } from "./adapters/claude-subagents";
import { claudeProjectsDir, findTranscript } from "./adapters/claude-transcript";
import {
  belongsToAgent, findRunningAgents, FORCE_TAKEOVER_NOTICE, HANDBACK_NOTICE, isAlive, leasePath, leaseToHarelay, leaseToTerminal, liveLease, procStartOf,
  readLease, releaseLease, takeLease, TAKEOVER_NOTICE, type AgentProc,
} from "./control-lease";

const when = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

const ACTIONS = ["show", "take", "release", "takeover", "handback"];

/** harelay's session id for a native Claude session, from the agent's sessions.json (read only). */
function harelaySid(home: string, resumeId: string): string {
  try {
    const list = JSON.parse(readFileSync(join(home, "sessions.json"), "utf8"));
    const r = Array.isArray(list) ? list.find((s) => s?.harness === "claude" && s.resumeId === resumeId && !s.archived) : undefined;
    if (typeof r?.id === "string") return r.id;
  } catch { /* no registry yet */ }
  return resumeId;
}

export interface LeaseDeps { notifier?: ClaudeNotifier; agents?: () => Promise<AgentProc[]>; sessionsDir?: string; projectsDir?: string }

/**
 * `harelay lease show|take|release|takeover|handback <claude-session-id> [--pid N]`; returns the exit code.
 * takeover / handback do what the web's 接管 / 交还 do, for the agent already running on this HARELAY_HOME: it re-reads
 * the lease on every send and sync, so it follows without a restart.
 */
export async function runLease(home: string, args: string[], pidFlag?: string, out = console.log, err = console.error, deps: LeaseDeps = {}): Promise<number> {
  const force = args.includes("--force");
  const [action, resumeId] = args.filter((a) => a !== "--force");
  if (!resumeId || !ACTIONS.includes(action)) {
    err("usage: harelay lease <show|take|release|takeover|handback> <claude-session-id> [--pid N] [--force]");
    return 2;
  }
  try { leasePath(home, resumeId); } catch (e) { err(e instanceof Error ? e.message : String(e)); return 2; }
  const sessionsDir = deps.sessionsDir ?? claudeSessionsDir();
  const live = await liveClaudeSessions(resumeId, sessionsDir);
  if (action === "takeover" || action === "handback") {
    const agents = await (deps.agents ?? (() => findRunningAgents(home)))();
    if (agents.length !== 1) {
      err(agents.length ? `several harelay agents run on ${home}: ${agents.map((a) => a.pid).join(", ")}` : `no running \`harelay start\` found for HARELAY_HOME=${home}`);
      return 1;
    }
    const [agent] = agents, sid = harelaySid(home, resumeId);
    const others = live.filter((r) => !belongsToAgent(r.pid, agent.pid));
    const o = { home, resumeId, agent, others, notifier: deps.notifier ?? new ClaudePeerNotifier(sessionsDir) };
    try {
      if (action === "takeover") {
        // Never mid-turn without --force: the web's own sends wait for the terminal's turn to end instead.
        const busy = others.filter((r) => r.status === "busy");
        if (busy.length && !force) {
          err(`terminal Claude ${busy.map((r) => `pid ${r.pid}`).join(", ")} is in the middle of a turn; retry when it is idle, or pass --force (it is not interrupted)`);
          return 1;
        }
        // A shell takeover keeps the lease (no handback after one turn), so running subagents need --force as well,
        // whose notice asks the terminal to stop them.
        if (!force && others.length) {
          const path = await findTranscript(resumeId, others[0].cwd, deps.projectsDir ?? claudeProjectsDir()), watch = new SubagentWatch();
          for (const r of others) {
            const running = await watch.active(path, { since: r.startedAt, entrypoint: r.entrypoint });
            if (running.length) {
              err(`terminal Claude pid ${r.pid} still has subagents at work (${running.slice(0, 3).join("; ")}); send from the web instead (it interjects and hands back), or pass --force (its notice asks the terminal to stop them)`);
              return 1;
            }
          }
        }
        const changed = await leaseToHarelay({ ...o, notice: force ? FORCE_TAKEOVER_NOTICE(sid) : TAKEOVER_NOTICE(sid) });
        out(changed ? `lease: harelay pid ${agent.pid}; notified ${others.map((r) => `pid ${r.pid}`).join(", ") || "no other Claude"}; harelay drives ${sid} from its next send`
          : `lease: harelay pid ${agent.pid} already holds it; nothing sent`);
      } else {
        const changed = await leaseToTerminal({ ...o, notice: HANDBACK_NOTICE(sid) });
        out(changed ? `lease: ${others.length === 1 ? `terminal pid ${others[0].pid}` : "none"}; notified ${others.map((r) => `pid ${r.pid}`).join(", ") || "no other Claude"}; harelay is read-only for ${sid} from its next sync`
          : `harelay pid ${agent.pid} does not hold the lease; nothing to hand back`);
      }
    } catch (e) {
      err(e instanceof Error ? e.message : String(e));
      return 1;
    }
    return 0;
  }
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
