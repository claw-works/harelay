import { basename } from "node:path";
import type { Config } from "../store";
import { AcpAdapter } from "./acp";
import { ClaudeAdapter } from "./claude";
import { CodexAdapter } from "./codex";
import { FakeAdapter } from "./fake";
import { PiAdapter } from "./pi";
import { KiroAdapter } from "./kiro";
import type { HarnessAdapter } from "./types";

export const DEFAULT_ACP = { kiro: { command: "kiro-cli", args: ["acp"] } };

// The standalone binary bundles the SDK's JS. Its native Claude CLI must be installed on the worker.
declare const HARELAY_STANDALONE: boolean;
const standalone = typeof HARELAY_STANDALONE !== "undefined" && HARELAY_STANDALONE;

/** home: HARELAY_HOME, where Claude control leases are kept (omit to disable takeover). */
export function buildAdapters(config: Config, env: Record<string, string | undefined> = process.env, home?: string): HarnessAdapter[] {
  const acp = { ...DEFAULT_ACP, ...(config.acp ?? {}) };
  for (const n of ["claude", "codex", "fake"]) {
    if (n in acp) throw new Error(`config.acp: "${n}" is a built-in harness name; pick another name`);
  }
  const list: HarnessAdapter[] = [];
  if (standalone) {
    const executable = config.claude?.executable ?? Bun.which("claude");
    if (executable) list.push(new ClaudeAdapter({ executable, leaseHome: home }));
  } else {
    list.push(new ClaudeAdapter({ ...config.claude, leaseHome: home }));
  }
  list.push(new CodexAdapter());
  for (const [name, c] of Object.entries(acp)) {
    const kiro = name === "kiro" && basename(c.command) === "kiro-cli" && c.args?.length === 1 && c.args[0] === "acp";
    list.push(kiro ? new KiroAdapter(c.command) : new AcpAdapter(name, c));
  }
  if (!("pi" in acp)) list.push(new PiAdapter(config.pi?.executable));
  if (env.HARELAY_FAKE === "1") list.push(new FakeAdapter());
  return list;
}
