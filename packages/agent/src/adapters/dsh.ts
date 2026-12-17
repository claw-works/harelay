import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelInfo } from "@harelay/protocol";
import { AcpAdapter } from "./acp";
import { dshHistory, dshSummary } from "./dsh-history";
import type { ModelContext } from "./types";
import { childEnv } from "../util/env";

export class DshAdapter extends AcpAdapter {
  private probing?: Promise<ModelInfo[]>;
  constructor(private command = "dsh", private home = process.env.DSH_HOME || join(homedir(), ".dsh")) {
    super("dsh", { command, args: ["acp"], env: { ...childEnv(), DSH_HOME: home }, strictModel: true, resetEffortByModel: true,
      resumeHistory: (cwd, id) => dshHistory(home, cwd, id) });
  }

  override async available() { return Bun.which(this.command) !== null; }

  override async listSessions(cwd?: string) {
    const sessions = await super.listSessions(cwd);
    // ACP returns IDs and workspaces. The native cache supplies display titles and modification times.
    const list = [];
    for (const session of sessions) list.push(await dshSummary(this.home, session));
    return list;
  }

  readHistory(cwd: string, id: string) { return dshHistory(this.home, cwd, id); }

  override async models(context?: ModelContext) {
    const live = context?.resumeId && this.sessionModels(context.resumeId);
    if (live) return live;
    return this.probing ??= this.probeModels().finally(() => { this.probing = undefined; });
  }

  private async probeModels() {
    const temp = await mkdtemp(join(tmpdir(), "harelay-dsh-models-"));
    const patch = join(temp, "catalog.yml");
    const probe = new AcpAdapter("dsh", { command: this.command, args: ["acp", "--patch", patch], cwd: temp,
      env: { ...childEnv(), DSH_HOME: this.home } });
    try {
      // Retain the worker's provider configuration while keeping the probe out of native session lists.
      await writeFile(patch, JSON.stringify([
        { id: "session-persistence-jsonl", config: { root: join(temp, "sessions") } },
        { id: "storage-json", config: { root: join(temp, "storages") } },
      ]));
      const session = await probe.start({ cwd: temp });
      try {
        return (await probe.models()).map(m => m.id === session.nativeDefaultModel ? { ...m, isDefault: true } : m);
      } finally { await session.close(); }
    } finally {
      await probe.shutdown();
      await rm(temp, { recursive: true, force: true });
    }
  }
}
