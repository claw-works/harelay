import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { promisify } from "node:util";
import type { ModelInfo, SessionInfo } from "@harelay/protocol";
import { childEnv } from "../util/env";
import { AcpAdapter } from "./acp";
import type { HarnessAdapter, HarnessStart, ModelContext } from "./types";

const exec = promisify(execFile);

export class OpenCodeAdapter implements HarnessAdapter {
  readonly name = "opencode";
  private engines = new Set<AcpAdapter>();

  constructor(private command = "opencode") {}

  async available() { return Bun.which(this.command) !== null; }

  private async inspect(args: string[], cwd?: string) {
    return (await exec(this.command, args, { cwd, env: childEnv(), timeout: 12_000, maxBuffer: 16 * 1024 * 1024 })).stdout;
  }

  async listSessions(cwd?: string): Promise<SessionInfo[]> {
    const dir = cwd && await realpath(cwd);
    const rows = JSON.parse(await this.inspect(["session", "list", "--format", "json"], dir));
    if (!Array.isArray(rows)) throw Error("OpenCode 未返回会话列表");
    const items: SessionInfo[] = [];
    for (const s of rows) {
      if (typeof s?.id !== "string" || typeof s.directory !== "string" || (dir && s.directory !== dir)) continue;
      items.push({ id: s.id, title: typeof s.title === "string" && s.title ? s.title : s.id,
        cwd: s.directory, updatedAt: Number(s.updated) || 0 });
    }
    return items;
  }

  async models(context?: ModelContext): Promise<ModelInfo[]> {
    // OpenCode prints a provider/model ID on its own line, followed by one pretty-printed JSON object.
    const catalog = await this.inspect(["models", "--verbose"], context?.cwd);
    return Array.from(catalog.matchAll(/^(\S+\/\S+)\r?\n(\{\r?\n[\s\S]*?^\})/gm), ([, id, json]) => {
      const model = JSON.parse(json);
      return { id, name: model.providerID && model.name ? `${model.providerID} / ${model.name}` : id,
        efforts: Object.keys(model.variants ?? {}).filter(v => v !== "default") };
    });
  }

  async start(opts: HarnessStart, signal?: AbortSignal) {
    const env = childEnv();
    // On an unconfigured install OpenCode allows shell and edits. Ask harelay unless the worker set native rules.
    if (!env.OPENCODE_PERMISSION) {
      const config = JSON.parse(await this.inspect(["debug", "config"], opts.cwd));
      if (!config.permission && !config.permissions) env.OPENCODE_PERMISSION = '{"*":"ask"}';
    }
    signal?.throwIfAborted();
    // ACP registers MCP tools by directory, so two sessions in one project need separate servers.
    env.OPENCODE_SERVER_PASSWORD ||= randomUUID();
    const engine = new AcpAdapter(this.name, { command: this.command, args: ["acp", "--hostname", "127.0.0.1", "--port", "0", "--mdns=false"],
      cwd: opts.cwd, env, dedicated: true, onExit: () => this.engines.delete(engine) });
    this.engines.add(engine);
    const abort = () => { void engine.shutdown(); };
    signal?.addEventListener("abort", abort, { once: true });
    try {
      return await engine.start(opts);
    } catch (error) {
      this.engines.delete(engine);
      await engine.shutdown();
      throw error;
    } finally {
      signal?.removeEventListener("abort", abort);
    }
  }

  async shutdown() { await Promise.all([...this.engines].map(engine => engine.shutdown())); }
}
