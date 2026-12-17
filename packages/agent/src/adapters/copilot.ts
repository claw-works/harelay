import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ModelInfo } from "@harelay/protocol";
import { AcpAdapter } from "./acp";
import type { ModelContext } from "./types";

export class CopilotAdapter extends AcpAdapter {
  constructor(command: string, private env: Record<string, string | undefined>) {
    super("copilot", { command, args: ["--acp"] });
  }

  override async models(context?: ModelContext): Promise<ModelInfo[]> {
    const live = (context?.resumeId && this.sessionModels(context.resumeId)) || await super.models();
    if (live.length) return this.env.COPILOT_OFFLINE === "true" ? live.filter(m => m.id !== "auto") : live;

    // ACP exposes the catalog after a session opens. Surface saved providers in the new-session picker too.
    const { COPILOT_PROVIDERS_CONFIG, COPILOT_PROVIDER_BASE_URL, COPILOT_HOME } = this.env;
    if (COPILOT_PROVIDER_BASE_URL && !COPILOT_PROVIDERS_CONFIG) return [];
    const file = COPILOT_PROVIDERS_CONFIG || join(COPILOT_HOME || join(homedir(), ".copilot"), "providers.json");
    try {
      const config = JSON.parse(await readFile(file, "utf8"));
      if (!Array.isArray(config?.models) || !Array.isArray(config.providers)) return [];
      const providers = new Set(config.providers.map((p: { name?: string } | null) => p?.name));
      const models: ModelInfo[] = [];
      for (const m of config.models) {
        if (typeof m?.id !== "string" || !m.id || typeof m.provider !== "string" || !providers.has(m.provider)) continue;
        const id = `${m.provider}/${m.id}`;
        models.push({ id, name: id });
      }
      return models;
    } catch {
      return [];
    }
  }
}
