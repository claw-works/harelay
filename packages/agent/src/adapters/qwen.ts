import { execFile } from "node:child_process";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { ModelInfo, SessionInfo } from "@harelay/protocol";
import { childEnv } from "../util/env";
import { AcpAdapter, DedicatedAcpSessions } from "./acp";
import type { HarnessAdapter, HarnessStart, ModelContext } from "./types";

const exec = promisify(execFile);
const args = ["--acp", "--approval-mode", "default"];

export class QwenAdapter implements HarnessAdapter {
  readonly name = "qwen";
  private sessions = new DedicatedAcpSessions();
  private probing?: Promise<ModelInfo[]>;

  constructor(private command = "qwen") {}
  async available() { return Bun.which(this.command) !== null; }

  async listSessions(cwd?: string): Promise<SessionInfo[]> {
    const directory = cwd && await realpath(cwd);
    const { stdout } = await exec(this.command, ["sessions", "list", "--json", "--limit", "200"], {
      cwd: directory, env: childEnv(), timeout: 12_000, maxBuffer: 8 * 1024 * 1024,
    });
    const sessions: SessionInfo[] = [];
    for (const line of stdout.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const s = JSON.parse(line);
      if (typeof s?.sessionId !== "string" || typeof s.cwd !== "string" || (directory && s.cwd !== directory)) continue;
      const title = [s.customTitle, s.prompt].find(v => typeof v === "string" && v);
      sessions.push({ id: s.sessionId, cwd: s.cwd, title: title || s.sessionId, updatedAt: Math.trunc(s.mtime) || 0 });
    }
    return sessions;
  }

  private async probeModels() {
    // Ask Qwen for its exact model IDs, including provider and endpoint disambiguation.
    const temp = await mkdtemp(join(tmpdir(), "harelay-qwen-models-"));
    const probe = new AcpAdapter(this.name, { command: this.command, args: [...args, "--safe-mode", "--chat-recording=false"], cwd: temp,
      env: { ...childEnv(), QWEN_RUNTIME_DIR: temp } });
    try {
      await probe.start({ cwd: temp });
      return await probe.models();
    } finally {
      await probe.shutdown();
      await rm(temp, { recursive: true, force: true });
    }
  }

  async models(context?: ModelContext) {
    const live = context?.resumeId && this.sessions.models(context.resumeId);
    if (live) return live;
    return this.probing ??= this.probeModels().finally(() => { this.probing = undefined; });
  }

  start(opts: HarnessStart, signal?: AbortSignal) {
    // Qwen does not advertise session/close. Closing its private process also releases its MCP servers.
    return this.sessions.start(this.name, { command: this.command, args }, opts, signal);
  }

  shutdown() { return this.sessions.shutdown(); }
}
