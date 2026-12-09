import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { insideProject } from "../src/paths";

function tree() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "inside-")));
  const proj = join(root, "proj"), out = join(root, "out");
  mkdirSync(join(proj, "src"), { recursive: true });
  mkdirSync(out);
  writeFileSync(join(proj, "src", "a.ts"), "");
  return { root, proj, out };
}

test("plain files inside the project, existing or not, absolute or relative", () => {
  const { proj } = tree();
  expect(insideProject(proj, ["src/a.ts", join(proj, "src/new/b.ts"), "c.md"])).toBe(true);
  expect(insideProject(proj, [])).toBe(false); // nothing known
  expect(insideProject(proj, [undefined])).toBe(false);
  expect(insideProject(proj, ["src/a.ts", "/etc/hosts"])).toBe(false);
});

test("a dangling symlink to outside is outside (writing through it would create the outside file)", () => {
  const { proj, out } = tree();
  symlinkSync(join(out, "zshenv"), join(proj, "notes.md"));
  expect(insideProject(proj, ["notes.md"])).toBe(false);
});

test("a directory symlink to outside is outside", () => {
  const { proj, out } = tree();
  symlinkSync(out, join(proj, "link"));
  expect(insideProject(proj, ["link/x.txt"])).toBe(false);
  expect(insideProject(proj, ["link/new/x.txt"])).toBe(false);
});

test("any .. segment is outside, even one that lands back inside (a symlink before it would change where it goes)", () => {
  const { proj } = tree();
  expect(insideProject(proj, ["../out/x"])).toBe(false);
  expect(insideProject(proj, ["src/../c.md"])).toBe(false);
});

test("harness and git config inside the project are not plain edits, in any case", () => {
  const { proj } = tree();
  for (const p of [".amazonq/mcp.json", ".git/hooks/pre-commit", ".GIT/config", ".claude/settings.json", ".Kiro/agents/x.json", ".codex/config.toml", ".mcp.json", "sub/.MCP.json"]) {
    expect([p, insideProject(proj, [p])]).toEqual([p, false]);
  }
  expect(insideProject(proj, ["CLAUDE.md", "docs/.mcp.json.bak"])).toBe(true);
});

test("a leading ~ is outside: a harness expands it to the home directory", () => {
  const { proj } = tree();
  expect(insideProject(proj, ["~/.zshenv"])).toBe(false);
  expect(insideProject(proj, ["~"])).toBe(false);
  expect(insideProject(proj, ["src/~notes.md"])).toBe(true); // only a leading ~ expands
});
