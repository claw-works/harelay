import { basename } from "node:path";
import type { Config } from "../store";
import { AcpAdapter } from "./acp";
import { ClaudeAdapter } from "./claude";
import { CodexAdapter } from "./codex";
import { CopilotAdapter } from "./copilot";
import { DshAdapter } from "./dsh";
import { FakeAdapter } from "./fake";
import { PiAdapter } from "./pi";
import { KiroAdapter } from "./kiro";
import { OpenCodeAdapter } from "./opencode";
import { QwenAdapter } from "./qwen";
import type { HarnessAdapter } from "./types";

export const DEFAULT_ACP = {
  kiro: { command: "kiro-cli", args: ["acp"] },
  copilot: { command: "copilot", args: ["--acp"] },
  opencode: { command: "opencode", args: ["acp"] },
  dsh: { command: "dsh", args: ["acp"] },
  qwen: { command: "qwen", args: ["--acp"] },
};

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
    const executable = config.claude?.executable ?? Bun.which("claude") ?? "claude";
    list.push(new ClaudeAdapter({ executable }));
  } else {
    list.push(new ClaudeAdapter(config.claude));
  }
  list.push(new CodexAdapter());
  for (const [name, c] of Object.entries(acp)) {
    const kiro = name === "kiro" && basename(c.command) === "kiro-cli" && c.args?.length === 1 && c.args[0] === "acp";
    if (kiro) list.push(new KiroAdapter(c.command));
    else if (name === "dsh" && basename(c.command) === "dsh" && c.args?.length === 1 && c.args[0] === "acp")
      list.push(new DshAdapter(c.command, env.DSH_HOME));
    else if (name === "qwen" && basename(c.command) === "qwen" && c.args?.length === 1 && c.args[0] === "--acp")
      list.push(new QwenAdapter(c.command));
    else if (name === "opencode" && basename(c.command) === "opencode" && c.args?.length === 1 && c.args[0] === "acp")
      list.push(new OpenCodeAdapter(c.command));
    else if (name === "copilot" && basename(c.command) === "copilot" && c.args?.length === 1 && c.args[0] === "--acp")
      list.push(new CopilotAdapter(c.command, env));
    else list.push(new AcpAdapter(name, c));
  }
  if (!("pi" in acp)) list.push(new PiAdapter(config.pi?.executable));
  if (env.HARELAY_FAKE === "1") list.push(new FakeAdapter());
  return list;
}
