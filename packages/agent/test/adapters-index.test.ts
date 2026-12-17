import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildAdapters } from "../src/adapters";
import { defaultConfig } from "../src/store";

const names = (c = defaultConfig(), env: Record<string, string | undefined> = {}) => buildAdapters(c, env).map((a) => a.name);

test("defaults to claude, codex, kiro, copilot, opencode, dsh, qwen, pi", () => {
  expect(names()).toEqual(["claude", "codex", "kiro", "copilot", "opencode", "dsh", "qwen", "pi"]);
});
test("HARELAY_FAKE=1 adds fake", () => {
  expect(names(defaultConfig(), { HARELAY_FAKE: "1" })).toEqual(["claude", "codex", "kiro", "copilot", "opencode", "dsh", "qwen", "pi", "fake"]);
});
test("custom ACP agents are added", () => {
  expect(names({ ...defaultConfig(), acp: { my: { command: "x", args: ["y"] } } })).toContain("my");
});
test("name conflicts throw", () => {
  for (const n of ["claude", "codex"]) {
    expect(() => buildAdapters({ ...defaultConfig(), acp: { [n]: { command: "x" } } }, {})).toThrow(n);
  }
});

test("Copilot lists saved provider models before the first session", async () => {
  const home = await mkdtemp(join(tmpdir(), "harelay-copilot-"));
  const file = join(home, "providers.json");
  const models = (env: Record<string, string>) =>
    buildAdapters(defaultConfig(), env).find(a => a.name === "copilot")!.models!();
  try {
    await writeFile(file, JSON.stringify({
      providers: [{ name: "bedrock" }],
      models: [{ provider: "bedrock", id: "opus", wireModel: "global.anthropic.claude-opus-5-5" }, { provider: "removed", id: "stale" }],
    }));
    const expected = [{ id: "bedrock/opus", name: "bedrock/opus" }];
    expect(await models({ COPILOT_HOME: home })).toEqual(expected);
    expect(await models({ COPILOT_HOME: home, COPILOT_PROVIDER_BASE_URL: "http://localhost" })).toEqual([]);
    expect(await models({ COPILOT_PROVIDERS_CONFIG: file, COPILOT_PROVIDER_BASE_URL: "http://localhost" })).toEqual(expected);
    await writeFile(file, "{");
    expect(await models({ COPILOT_HOME: home })).toEqual([]);
  } finally { await rm(home, { recursive: true, force: true }); }
});
