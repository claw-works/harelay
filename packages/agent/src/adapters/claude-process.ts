import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import type { SpawnOptions } from "@anthropic-ai/claude-agent-sdk";

/** Process groups of Claude CLIs this agent spawned and has not reaped yet. */
const owned = new Set<number>();
/** True for a process group this agent spawned (its CLI may have been reparented after its launcher exited). */
export const ownsClaudeProcessGroup = (pgid: number) => owned.has(pgid);

/** Own one POSIX process group so the CLI is still reachable after a launcher exits. */
export class ClaudeProcessGroup {
  private pgid?: number;
  private closed = false;
  private draining?: Promise<void>;

  readonly spawn = ({ command, args, cwd, env, signal }: SpawnOptions) => {
    if (this.closed || this.pgid !== undefined) throw new Error("Claude process group is already in use or closed");
    const child = spawn(command, args, { cwd, env, signal, detached: true, stdio: ["pipe", "pipe", "pipe"] });
    this.pgid = child.pid;
    if (this.pgid) owned.add(this.pgid);
    if (env.DEBUG_CLAUDE_AGENT_SDK) child.stderr.pipe(process.stderr, { end: false });
    else child.stderr.resume();
    // A launcher can exit or crash while a descendant still holds stdout open.
    child.once("exit", () => { void this.close().catch(() => {}); });
    return child;
  };

  private signal(signal: NodeJS.Signals | 0) {
    if (!this.pgid) return false;
    try { process.kill(-this.pgid, signal); return true; } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      owned.delete(this.pgid);
      this.pgid = undefined;
      return false;
    }
  }

  private async waitForExit(ms: number) {
    const until = Date.now() + ms;
    while (this.signal(0)) {
      if (Date.now() >= until) return false;
      await delay(25);
    }
    return true;
  }

  close(): Promise<void> {
    this.closed = true;
    this.draining ??= this.drain().catch(error => {
      this.draining = undefined; // a retry must verify that the group is gone
      throw error;
    });
    return this.draining;
  }

  private async drain() {
    // The SDK closes stdin first so Claude can flush the transcript and remove its live record.
    if (await this.waitForExit(2000)) return;
    if (!this.signal("SIGTERM") || await this.waitForExit(1000)) return;
    if (this.signal("SIGKILL") && !await this.waitForExit(2000))
      throw new Error(`Claude 进程组 ${this.pgid} 尚未退出，请稍后重试`);
  }
}
