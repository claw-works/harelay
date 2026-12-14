import { execFile } from "node:child_process";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelInfo, SessionInfo } from "@harelay/protocol";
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
  private probes = new Map<Engine, Promise<ModelInfo[]>>();

  constructor(private command = "kiro-cli") {
    this.engines = { default: this.acp("default"), v2: this.acp("v2"), v3: this.acp("v3") };
  }

  private acp(engine: Engine) {
    const args = engine === "default" ? ["acp"] : ["acp", "--agent-engine", engine];
    return new AcpAdapter(this.name, { command: this.command, args, kiro: true });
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

  private async engine(cwd: string, resumeId?: string): Promise<Engine> {
    if (!resumeId) return "default";
    return (await this.history(cwd))?.find(row => row.info.id === resumeId)?.engine ?? "default";
  }

  async start(opts: Parameters<HarnessAdapter["start"]>[0]) {
    return this.engines[await this.engine(opts.cwd, opts.resumeId)].start(opts);
  }

  private async probe(engine: Engine) {
    const cwd = await mkdtemp(join(tmpdir(), "harelay-kiro-models-"));
    const adapter = this.acp(engine);
    try {
      return await adapter.probeKiroModels(cwd, async id => {
        await exec(this.command, ["chat", "--delete-session", id, "--session-source", "v2"], { cwd, env: childEnv(), timeout: 8_000 });
      });
    } finally {
      await adapter.shutdown();
      await rm(cwd, { recursive: true, force: true });
    }
  }

  async models(context?: { cwd: string; resumeId?: string }) {
    if (context?.resumeId) {
      for (const adapter of Object.values(this.engines)) {
        const list = adapter.sessionModels(context.resumeId);
        if (list) return list;
      }
    }
    const engine = context ? await this.engine(context.cwd, context.resumeId) : "default";
    const warm = await this.engines[engine].models();
    if (warm.length) return warm;
    let p = this.probes.get(engine);
    if (!p) {
      p = this.probe(engine);
      this.probes.set(engine, p);
      p.then(list => { if (!list.length) this.probes.delete(engine); }, () => this.probes.delete(engine));
    }
    return p;
  }

  async shutdown() { await Promise.all(Object.values(this.engines).map(adapter => adapter.shutdown())); }
}
