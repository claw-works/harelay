import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { HarelayError } from "../errors";

function missing(error: unknown) {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

/** True while pid runs and (on Linux, when known) still has the given procStart cookie; a reused pid is dead. */
export async function isLive(pid: number, procStart: unknown) {
  try { process.kill(pid, 0); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
  }
  if (process.platform === "linux") {
    try {
      const stat = await readFile(`/proc/${pid}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      // Field 22 is Claude's procStart cookie, in clock ticks since boot.
      if (fields[0] === "Z" || fields[0] === "X") return false;
      if (procStart != null && /^\d+$/.test(String(procStart))) return String(procStart) === fields[19];
    } catch (error) {
      if (missing(error)) return false;
      // hidepid can hide stat for an otherwise live PID.
    }
  }
  return true;
}

/** The fields of ~/.claude/sessions/<pid>.json that harelay reads. */
export interface ClaudeLiveRecord { pid: number; sessionId: string; procStart?: string; cwd?: string; entrypoint?: string; startedAt?: number; messagingSocketPath?: string; /** "busy" while a turn runs, "idle" between turns (2.1.3xx). */ status?: string }

export const claudeSessionsDir = (env: Record<string, string | undefined> = process.env) =>
  join(env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "sessions");

/** Claude Code publishes <pid>.json for each live CLI, including terminals outside this worker. */
export async function liveClaudeSessions(sessionId: string, dir = claudeSessionsDir()): Promise<ClaudeLiveRecord[]> {
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); } catch (error) {
    if (missing(error)) return [];
    throw error;
  }
  const live: ClaudeLiveRecord[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !/^[1-9]\d*\.json$/.test(entry.name)) continue;
    let record;
    try { record = JSON.parse(await readFile(join(dir, entry.name), "utf8")); } catch (error) {
      if (missing(error) || error instanceof SyntaxError) continue;
      throw error;
    }
    if (record?.sessionId !== sessionId || !Number.isSafeInteger(record.pid) || entry.name !== `${record.pid}.json`) continue;
    if (await isLive(record.pid, record.procStart)) live.push(record);
  }
  return live;
}

export async function assertClaudeSessionAvailable(sessionId: string, dir?: string) {
  const [record] = await liveClaudeSessions(sessionId, dir);
  if (record) throw new HarelayError("resume_failed", `这个 Claude 会话正在工作机的其他进程中运行（PID ${record.pid}）。请先在原会话中退出 Claude，再重试续接。`);
}
