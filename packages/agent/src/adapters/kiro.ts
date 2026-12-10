import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { promisify } from "node:util";
import type { SessionInfo } from "@harelay/protocol";
import { childEnv } from "../util/env";
import { AcpAdapter } from "./acp";
import type { HarnessAdapter } from "./types";

const exec = promisify(execFile);
type Engine = "default" | "v2" | "v3";
type HistoryEntry = { info: SessionInfo; engine: "v2" | "v3" };

/** Kiro's CLI indexes all local stores. Its ACP session/list sees only the active engine's store. */
export class KiroAdapter implements HarnessAdapter {
  readonly name = "kiro";
  private engines: Record<Engine, AcpAdapter>;
  private last: AcpAdapter;

  constructor(private command = "kiro-cli") {
    const acp = (args: string[]) => new AcpAdapter(this.name, { command, args: ["acp", ...args] });
    this.engines = { default: acp([]), v2: acp(["--agent-engine", "v2"]), v3: acp(["--agent-engine", "v3"]) };
    this.last = this.engines.default;
  }

  async available() { return Bun.which(this.command) !== null; }

  private async history(cwd?: string): Promise<HistoryEntry[] | undefined> {
    const dir = cwd && await realpath(cwd);
    const args = ["chat", "--list-sessions", "--format", "json"];
    if (!dir) args.push("--all-cwds");

    let stdout: string;
    try {
      ({ stdout } = await exec(this.command, args, { cwd: dir, env: childEnv(), timeout: 12_000, maxBuffer: 8 * 1024 * 1024 }));
    } catch (e) {
      // Older CLIs only offer ACP. Surface other failures so the picker can offer a retry.
      if (/unexpected argument|unknown (option|argument)|unrecognized option/i.test((e as { stderr?: string }).stderr ?? "")) return undefined;
      throw e;
    }
    const groups = JSON.parse(stdout);
    if (!Array.isArray(groups) || !groups.every(g => typeof g?.cwd === "string" && Array.isArray(g.sessions))) return undefined;
    const rows = new Map<string, HistoryEntry>();
    for (const group of groups) {
      // Compare resolved paths: on macOS /var and /tmp are symlinks, so Kiro's recorded cwd may differ from ours.
      if (dir && dir !== group.cwd && dir !== await realpath(group.cwd).catch(() => group.cwd)) continue;
      for (const item of group.sessions) {
        if (!["v1", "v2", "v3"].includes(item?.source)) continue;
        if (item.executionTarget && item.executionTarget !== "local") continue;
        const engine = item.source === "v3" ? "v3" : "v2";
        const id = item.sessionId;
        if (typeof id !== "string" || !id) continue;
        const updatedAt = Date.parse(item.updatedAt) || 0;
        const prev = rows.get(id);
        // Migrated conversations can exist in both stores under one ID. Use the most recent copy.
        if (prev && (prev.info.updatedAt > updatedAt || (prev.info.updatedAt === updatedAt && prev.engine === "v3"))) continue;
        const title = typeof item.title === "string" && item.title.trim() ? item.title : id;
        rows.set(id, { engine, info: { id, title, cwd: group.cwd, updatedAt } });
      }
    }
    return [...rows.values()].sort((a, b) => b.info.updatedAt - a.info.updatedAt);
  }

  async listSessions(cwd?: string) {
    const rows = await this.history(cwd);
    return rows ? rows.map(row => row.info) : this.engines.default.listSessions(cwd);
  }

  async start(opts: Parameters<HarnessAdapter["start"]>[0]) {
    // Resolve again on wake: the worker may have restarted since this ID was picked.
    let adapter = this.engines.default;
    if (opts.resumeId) {
      const rows = await this.history(opts.cwd);
      const entry = rows?.find(row => row.info.id === opts.resumeId);
      if (entry) adapter = this.engines[entry.engine];
    }
    const session = await adapter.start(opts);
    this.last = adapter;
    return session;
  }

  models() { return this.last.models(); }
  shutdown() { for (const adapter of Object.values(this.engines)) adapter.shutdown(); }
}
