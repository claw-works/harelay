import { open, readdir, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

/**
 * Whether a terminal Claude still has subagents (Agent / Task tool) at work after its main turn went idle. Claude Code
 * keeps no such field in ~/.claude/sessions/<pid>.json, so this is read from the transcript (field names as Claude
 * Code 2.1.3xx writes them):
 * - launch: an assistant tool_use named Agent / Task. Its tool_result ends a foreground subagent; a background one
 *   answers with toolUseResult {isAsync: true, status: "async_launched", agentId} and runs on;
 * - completion: a <task-notification> naming the agent id (or the launching tool_use id) with a final <status>
 *   (completed / failed / killed / stopped ...). It is a user row (origin.kind "task-notification") when the main
 *   turn is idle, an attachment {type: "queued_command", prompt} and a queue-operation "enqueue" row when it is busy;
 * - a TaskStop tool_result for the id, or an attachment {type: "task_status", taskType: "local_agent"} with a final
 *   status, also ends it; SendMessage to a finished agent resumes it (it notifies again), task_status "running"
 *   restates it;
 * - sidechain rows (isSidechain) and the subagent transcripts in <project>/<sessionId>/subagents/*.jsonl that were
 *   written in the last quietMs count as running too.
 * Background tasks (run_in_background Bash, Monitor, wakeups) are not subagents: they are ignored. Subagents are
 * in-process, so only launches since the terminal process started count, and harelay's own SDK rows (entrypoint
 * sdk-ts / sdk-py) are skipped unless the terminal is such a process itself. Anything ambiguous (an async result with
 * no id, an unknown status, an unreadable file) counts as running.
 */

const FINAL = new Set(["completed", "failed", "killed", "stopped", "cancelled", "canceled", "error", "errored", "done", "timeout", "timed_out"]);
const SDK = /^sdk-(ts|py)$/;
const AGENT_TOOLS = new Set(["Agent", "Task"]);
const STOP_TOOLS = new Set(["TaskStop", "KillShell", "KillBash"]);

interface Run { since?: number; entrypoint?: string }

function ts(e: Record<string, unknown>): number | undefined {
  const t = typeof e.timestamp === "string" ? Date.parse(e.timestamp) : NaN;
  return Number.isFinite(t) ? t : undefined;
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((b) => (b && typeof b === "object" && typeof (b as { text?: unknown }).text === "string" ? (b as { text: string }).text : "")).join("\n");
}

const tag = (s: string, name: string) => s.match(new RegExp(`<${name}>\\s*([^<]*?)\\s*</${name}>`))?.[1];

/** Every <task-notification> block in s: its task id, tool-use id and status (undefined = an event, not an end). */
export function taskNotifications(s: string): { taskId?: string; toolUseId?: string; status?: string }[] {
  if (!s.includes("<task-notification")) return [];
  return s.split("<task-notification").slice(1).map((b) => ({ taskId: tag(b, "task-id"), toolUseId: tag(b, "tool-use-id"), status: tag(b, "status")?.toLowerCase() }));
}

/** Folds transcript entries into the set of subagents still at work. */
export class SubagentTracker {
  /** Agent / Task tool_use ids still waiting for their tool_result. */
  private pending = new Map<string, Run>();
  /** Background subagents still at work, by agent id (or the launching tool_use id when no id was given). */
  private running = new Map<string, Run & { toolUseId?: string }>();
  private agents = new Set<string>();
  private stops = new Map<string, string>();
  private sends = new Map<string, string>();
  private sidechainAt: { at: number; entrypoint?: string }[] = [];

  feed(e: Record<string, unknown>) {
    const at = ts(e), entrypoint = typeof e.entrypoint === "string" ? e.entrypoint : undefined;
    if (e.isSidechain === true) {
      this.sidechainAt = [{ at: at ?? Date.now(), entrypoint }];
      return;
    }
    if (e.type === "queue-operation" && e.operation === "enqueue" && typeof e.content === "string") return this.notified(e.content);
    if (e.type === "attachment") {
      const a = e.attachment as Record<string, unknown> | undefined;
      if (a?.type === "queued_command") return this.notified(textOf(a.prompt));
      if (a?.type === "task_status" && typeof a.taskId === "string" && /agent/i.test(String(a.taskType ?? ""))) {
        const status = String(a.status ?? "").toLowerCase();
        if (FINAL.has(status)) this.end(a.taskId);
        else if (status === "running" && !this.running.has(a.taskId) && this.agents.has(a.taskId)) this.running.set(a.taskId, { since: at, entrypoint });
      }
      return;
    }
    const content = (e.message as { content?: unknown } | undefined)?.content;
    if (e.type === "assistant" && Array.isArray(content)) {
      for (const b of content as Record<string, any>[]) {
        if (b?.type !== "tool_use" || typeof b.id !== "string") continue;
        if (AGENT_TOOLS.has(b.name)) this.pending.set(b.id, { since: at, entrypoint });
        else if (STOP_TOOLS.has(b.name)) { const id = b.input?.task_id ?? b.input?.shell_id ?? b.input?.bash_id; if (typeof id === "string") this.stops.set(b.id, id); }
        else if (b.name === "SendMessage") { const to = b.input?.to ?? b.input?.recipient; if (typeof to === "string") this.sends.set(b.id, to); }
      }
      return;
    }
    if (e.type !== "user") return;
    if (Array.isArray(content)) {
      const r = (e.toolUseResult && typeof e.toolUseResult === "object" ? e.toolUseResult : {}) as Record<string, unknown>;
      for (const b of content as Record<string, any>[]) {
        if (b?.type !== "tool_result" || typeof b.tool_use_id !== "string") continue;
        const u = b.tool_use_id, failed = b.is_error === true;
        const launch = this.pending.get(u);
        if (launch) {
          this.pending.delete(u);
          const text = textOf(b.content);
          const async = r.isAsync === true || r.status === "async_launched" || /async agent launched/i.test(text);
          if (!failed && async) {
            const id = typeof r.agentId === "string" ? r.agentId : text.match(/agentId:\s*([\w-]+)/)?.[1];
            if (id) this.agents.add(id);
            this.running.set(id ?? u, { ...launch, toolUseId: u });
          }
        }
        const stop = this.stops.get(u);
        if (stop !== undefined) { this.stops.delete(u); if (!failed) this.end(stop); }
        const to = this.sends.get(u);
        if (to !== undefined) {
          this.sends.delete(u);
          if (!failed && this.agents.has(to) && !this.running.has(to)) this.running.set(to, { since: at, entrypoint });
        }
      }
    }
    this.notified(textOf(content));
  }

  private notified(s: string) {
    for (const n of taskNotifications(s)) {
      if (n.status === undefined || !FINAL.has(n.status)) continue; // a Monitor event, or a status we don't know: not an end
      if (n.taskId) this.end(n.taskId);
      if (n.toolUseId) { this.pending.delete(n.toolUseId); for (const [k, v] of this.running) if (v.toolUseId === n.toolUseId) this.running.delete(k); }
    }
  }

  private end(id: string) {
    this.running.delete(id);
    this.pending.delete(id);
  }

  /**
   * What still runs for a terminal that started at `since` (ms, its record's startedAt) with this entrypoint: one
   * line per subagent (empty = none). A launch without a timestamp always counts.
   */
  active(o: { since?: number; entrypoint?: string; now?: number; quietMs: number }): string[] {
    const now = o.now ?? Date.now();
    const ours = (r: Run) => (o.since === undefined || r.since === undefined || r.since >= o.since - 2000)
      && !(r.entrypoint && SDK.test(r.entrypoint) && r.entrypoint !== o.entrypoint);
    const out: string[] = [];
    for (const [id, r] of this.running) if (ours(r)) out.push(`background subagent ${id}`);
    for (const [id, r] of this.pending) if (ours(r)) out.push(`subagent tool_use ${id} without result`);
    for (const s of this.sidechainAt) if (now - s.at < o.quietMs && ours({ since: s.at, entrypoint: s.entrypoint })) out.push("recent sidechain activity");
    return out;
  }
}

/** Reads one transcript incrementally (it only grows; a shrunk file is read again) into a SubagentTracker. */
class TranscriptState {
  tracker = new SubagentTracker();
  offset = 0;
  partial = "";
  private chain: Promise<void> = Promise.resolve();
  constructor(readonly path: string) {}

  refresh(): Promise<void> {
    const run = this.chain.then(() => this.read());
    this.chain = run.catch(() => {});
    return run;
  }

  private async read() {
    const size = (await stat(this.path)).size;
    if (size < this.offset) { this.tracker = new SubagentTracker(); this.offset = 0; this.partial = ""; }
    if (size === this.offset) return;
    const fh = await open(this.path, "r");
    try {
      const CHUNK = 8 << 20;
      while (this.offset < size) {
        const buf = Buffer.alloc(Math.min(CHUNK, size - this.offset));
        const { bytesRead } = await fh.read(buf, 0, buf.length, this.offset);
        if (!bytesRead) break;
        this.offset += bytesRead;
        const lines = (this.partial + buf.subarray(0, bytesRead).toString("utf8")).split("\n");
        this.partial = lines.pop() ?? "";
        for (const line of lines) {
          // Only rows that can launch, end or show a subagent are parsed.
          if (!(line.includes("tool_use") || line.includes("task-notification") || line.includes("task_status") || line.includes("\"isSidechain\":true"))) continue;
          let e: unknown;
          try { e = JSON.parse(line); } catch { continue; }
          if (e && typeof e === "object") this.tracker.feed(e as Record<string, unknown>);
        }
      }
    } finally { await fh.close(); }
  }
}

const missing = (e: unknown) => (e as NodeJS.ErrnoException)?.code === "ENOENT";

/** Subagent transcripts of this conversation written in the last quietMs (they live next to the main transcript). */
async function recentSubagentFiles(path: string, now: number, quietMs: number): Promise<string[]> {
  const dir = join(dirname(path), basename(path, ".jsonl"), "subagents");
  let names: string[];
  try { names = await readdir(dir); } catch (e) { if (missing(e)) return []; throw e; }
  const out: string[] = [];
  for (const n of names) {
    if (!n.endsWith(".jsonl")) continue;
    const m = await stat(join(dir, n)).then((s) => s.mtimeMs, (e) => (missing(e) ? -Infinity : Promise.reject(e)));
    if (now - m < quietMs) out.push(`subagent transcript ${n} written ${Math.round((now - m) / 1000)} s ago`);
  }
  return out;
}

/** Remembers each transcript's state between checks, so a large transcript is read once and then only its new lines. */
export class SubagentWatch {
  private states = new Map<string, TranscriptState>();
  constructor(private quietMs = 20_000) {}

  /**
   * Subagents of this conversation still at work for a terminal that started at `since` with `entrypoint`: one line
   * each, empty = none. path undefined (no transcript yet) = none. A read error counts as one running ("unknown").
   */
  async active(path: string | undefined, o: { since?: number; entrypoint?: string; now?: number }): Promise<string[]> {
    if (!path) return [];
    const now = o.now ?? Date.now();
    try {
      let s = this.states.get(path);
      if (!s) this.states.set(path, (s = new TranscriptState(path)));
      await s.refresh();
      return [...s.tracker.active({ ...o, now, quietMs: this.quietMs }), ...await recentSubagentFiles(path, now, this.quietMs)];
    } catch (e) {
      if (missing(e)) { this.states.delete(path); return []; }
      return [`transcript unreadable: ${e instanceof Error ? e.message : String(e)}`];
    }
  }
}
