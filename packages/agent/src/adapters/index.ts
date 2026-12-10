import type { Config } from "../store";
import { AcpAdapter } from "./acp";
import { ClaudeAdapter } from "./claude";
import { CodexAdapter } from "./codex";
import { FakeAdapter } from "./fake";
import type { HarnessAdapter } from "./types";

export const DEFAULT_ACP = { kiro: { command: "kiro-cli", args: ["acp"] } };

// The standalone binary bundles the SDK's JS. Its native Claude CLI must be installed on the worker.
declare const HARELAY_STANDALONE: boolean;
const standalone = typeof HARELAY_STANDALONE !== "undefined" && HARELAY_STANDALONE;

export function buildAdapters(config: Config, env: Record<string, string | undefined> = process.env): HarnessAdapter[] {
  const acp = { ...DEFAULT_ACP, ...(config.acp ?? {}) };
  for (const n of ["claude", "codex", "fake"]) {
    if (n in acp) throw new Error(`config.acp: "${n}" is a built-in harness name; pick another name`);
  }
  const list: HarnessAdapter[] = [];
  if (standalone) {
    const executable = config.claude?.executable ?? Bun.which("claude");
    if (executable) list.push(new ClaudeAdapter({ executable }));
  } else {
    list.push(new ClaudeAdapter(config.claude));
  }
  list.push(new CodexAdapter(), ...Object.entries(acp).map(([name, c]) => new AcpAdapter(name, c)));
  if (env.HARELAY_FAKE === "1") list.push(new FakeAdapter());
  return list;
}
