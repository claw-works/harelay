import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { HarelayError } from "../errors";

function missing(error: unknown) {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

async function isLive(pid: number, procStart: unknown) {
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

/** Claude Code publishes <pid>.json for each live CLI, including terminals outside this worker. */
export async function assertClaudeSessionAvailable(sessionId: string) {
  const dir = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "sessions");
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); } catch (error) {
    if (missing(error)) return;
    throw error;
  }
  for (const entry of entries) {
    if (!entry.isFile() || !/^[1-9]\d*\.json$/.test(entry.name)) continue;
    let record;
    try { record = JSON.parse(await readFile(join(dir, entry.name), "utf8")); } catch (error) {
      if (missing(error) || error instanceof SyntaxError) continue;
      throw error;
    }
    if (record?.sessionId !== sessionId || !Number.isSafeInteger(record.pid) || entry.name !== `${record.pid}.json`) continue;
    if (await isLive(record.pid, record.procStart))
      throw new HarelayError("resume_failed", `这个 Claude 会话正在工作机的其他进程中运行（PID ${record.pid}）。请先在原会话中退出 Claude，再重试续接。`);
  }
}
