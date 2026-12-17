import { expect, test } from "bun:test";
import { buildAdapters } from "../src/adapters";
import { defaultConfig } from "../src/store";

const names = (c = defaultConfig(), env: Record<string, string | undefined> = {}) => buildAdapters(c, env).map((a) => a.name);

test("defaults to claude, codex, kiro, copilot, pi", () => {
  expect(names()).toEqual(["claude", "codex", "kiro", "copilot", "pi"]);
});
test("HARELAY_FAKE=1 adds fake", () => {
  expect(names(defaultConfig(), { HARELAY_FAKE: "1" })).toEqual(["claude", "codex", "kiro", "copilot", "pi", "fake"]);
});
test("custom ACP agents are added", () => {
  expect(names({ ...defaultConfig(), acp: { my: { command: "x", args: ["y"] } } })).toContain("my");
});
test("name conflicts throw", () => {
  for (const n of ["claude", "codex"]) {
    expect(() => buildAdapters({ ...defaultConfig(), acp: { [n]: { command: "x" } } }, {})).toThrow(n);
  }
});
