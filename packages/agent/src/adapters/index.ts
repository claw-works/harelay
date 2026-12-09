import type { Config } from "../store";
import { AcpAdapter } from "./acp";
import { ClaudeAdapter } from "./claude";
import { CodexAdapter } from "./codex";
import { FakeAdapter } from "./fake";
import type { HarnessAdapter } from "./types";

export const DEFAULT_ACP = { kiro: { command: "kiro-cli", args: ["acp"] } };

export function buildAdapters(config: Config, env: Record<string, string | undefined> = process.env): HarnessAdapter[] {
  const acp = { ...DEFAULT_ACP, ...(config.acp ?? {}) };
  for (const n of ["claude", "codex", "fake"]) {
    if (n in acp) throw new Error(`config.acp: "${n}" is a built-in harness name; pick another name`);
  }
  const list: HarnessAdapter[] = [new ClaudeAdapter(config.claude ?? {}), new CodexAdapter(), ...Object.entries(acp).map(([name, c]) => new AcpAdapter(name, c))];
  if (env.HARELAY_FAKE === "1") list.push(new FakeAdapter());
  return list;
}
