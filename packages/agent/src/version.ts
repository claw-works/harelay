import { spawnSync } from "node:child_process";

declare const HARELAY_BUILD_VERSION: string;

/** Read once at startup for a source checkout. Standalone builds embed this value. */
export const agentVersion = typeof HARELAY_BUILD_VERSION !== "undefined" ? HARELAY_BUILD_VERSION :
  spawnSync("git", ["describe", "--always", "--tags", "--dirty"], {
    cwd: import.meta.dir, encoding: "utf8", timeout: 2000,
  }).stdout?.trim() || "未标记版本";
