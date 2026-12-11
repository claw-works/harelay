import { describe, expect, test, beforeAll } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, readFileSync, realpathSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_DIFF, Workspace, type WorkspaceRegistry } from "../src/workspace";
import { FILE_PREVIEW_CHUNK_BYTES } from "@harelay/protocol";
import { HarelayError } from "../src/errors";

const code = async (p: Promise<unknown>) => { try { await p; return "ok"; } catch (e) { return e instanceof HarelayError ? e.code : String(e); } };
const P = { project: "p1" }, P2 = { project: "p2" }, B = { bot: "b1" };
const SEP = { project: "sep" }, DOTGIT = { project: "dotgit" }, INBOT = { project: "inbot" }, HOME = { project: "home" };
const SHA256 = { project: "sha256" }, SP = { project: "sp" };
const unix = process.platform !== "win32";
let t: string, proj: string, ws: Workspace;

const gitIn = (dir: string, ...args: string[]) => {
  const r = Bun.spawnSync(["git", "-C", dir, "-c", "user.email=a@b", "-c", "user.name=a", ...args]);
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
};
const git = (...args: string[]) => gitIn(proj, ...args);

const fakeRegistry = (t: string): WorkspaceRegistry => ({
  projects: () => [
    { id: "p1", path: join(t, "proj") }, { id: "p2", path: join(t, "proj/src") },
    { id: "sep", path: join(t, "sep") }, { id: "dotgit", path: join(t, "proj/.git") },
    { id: "inbot", path: join(t, "home/bots/b1/sub") }, { id: "home", path: join(t, "home") },
    { id: "sha256", path: join(t, "sha") }, { id: "sp", path: join(t, "proj/ sp") },
  ],
  bots: () => [{ id: "b1" }],
  botHome: (id) => join(t, "home", "bots", id),
});

beforeAll(() => {
  t = realpathSync(mkdtempSync(join(tmpdir(), "hr-ws-")));
  proj = join(t, "proj");
  mkdirSync(join(t, "home/bots/b1"), { recursive: true });
  writeFileSync(join(t, "home/bots/b1/note.md"), "hi");
  writeFileSync(join(t, "home/agent.json"), "{}");
  mkdirSync(join(t, "outside"));
  writeFileSync(join(t, "outside/secret.txt"), "s3cret");
  mkdirSync(join(proj, "src"), { recursive: true });
  writeFileSync(join(proj, "a.txt"), "a\n");
  writeFileSync(join(proj, "src/b.ts"), "b\n");
  mkdirSync(join(proj, "d"));
  writeFileSync(join(proj, "d/x.txt"), "x\n");
  writeFileSync(join(proj, "huge.txt"), "h\n");
  Bun.spawnSync(["git", "init", "-q", "-b", "main", proj]);
  git("add", "a.txt", "src/b.ts", "d/x.txt", "huge.txt");
  git("commit", "-q", "-m", "init");
  rmSync(join(proj, "d"), { recursive: true });
  writeFileSync(join(proj, "huge.txt"), Array.from({ length: 20000 }, (_, i) => `line ${i} ${"y".repeat(30)}\n`).join(""));
  writeFileSync(join(proj, "gbk.txt"), Buffer.from([0xc4, 0xe3, 0xba, 0xc3, 0x0a]));
  mkdirSync(join(proj, " sp"));
  writeFileSync(join(proj, " sp/f.txt"), "f\n");
  mkdirSync(join(t, "home/bots/b1/sub"));
  mkdirSync(join(t, "sep"));
  gitIn(t, "init", "-q", "-b", "main", `--separate-git-dir=${join(t, "sep/gitdata")}`, join(t, "sep"));
  mkdirSync(join(t, "home/bots/b1/vendor/lib"), { recursive: true });
  gitIn(t, "init", "-q", `--separate-git-dir=${join(t, "home/bots/b1/.libgit")}`, join(t, "home/bots/b1/vendor/lib"));
  mkdirSync(join(t, "sha"));
  gitIn(join(t, "sha"), "init", "-q", "-b", "main", "--object-format=sha256");
  writeFileSync(join(t, "sha/f.txt"), "f\n");
  gitIn(join(t, "sha"), "add", "f.txt");
  if (unix) {
    Bun.spawnSync(["mkfifo", join(proj, "ff"), join(t, "outside/ff2")]);
    symlinkSync(join(t, "outside/ff2"), join(proj, "link-fifo"));
  }
  writeFileSync(join(proj, "a.txt"), "a changed\n");
  writeFileSync(join(proj, "new.txt"), "new\n");
  symlinkSync(join(t, "outside"), join(proj, "link-out"));
  symlinkSync(join(proj, "src"), join(proj, "link-in"));
  symlinkSync(join(t, "outside/planted.txt"), join(proj, "dangle")); // dangling, points outside
  symlinkSync(join(t, "home"), join(t, "home/bots/b1/up")); // bot home link back into $HARELAY_HOME
  writeFileSync(join(proj, "big.bin"), Buffer.alloc(600 * 1024, 1));
  writeFileSync(join(proj, "nul.dat"), "ab\0cd");
  ws = new Workspace({ home: join(t, "home"), registry: fakeRegistry(t) });
});

describe("root", () => {
  test("unknown project / bot / bad shape", async () => {
    expect(await code(ws.list({ project: "nope" }, ""))).toBe("not_found");
    expect(await code(ws.list({ bot: "nope" }, ""))).toBe("not_found");
    expect(await code(ws.list({ path: "/" } as any, ""))).toBe("bad_request");
    expect(await code(ws.list(null as any, ""))).toBe("bad_request");
    expect(await code(ws.list({ project: 1 } as any, ""))).toBe("bad_request");
  });
});

describe("path safety", () => {
  test.each(["../outside/secret.txt", "/etc/passwd", "src/../../outside/secret.txt", "a\0b", "link-out/secret.txt"])("rejects %p", async (p) => {
    expect(await code(ws.read(P, p))).toMatch(/forbidden|bad_request/);
  });
  test("non-string and overlong paths", async () => {
    expect(await code(ws.read(P, 1 as any))).toBe("bad_request");
    expect(await code(ws.read(P, "a".repeat(5000)))).toBe("bad_request");
  });
  test("symlink inside root is fine", async () => {
    expect((await ws.list(P, "link-in")).entries.map((e) => e.name)).toContain("b.ts");
  });
  test("no writes into .git", async () => {
    expect(await code(ws.write(P, ".git/config", "x"))).toBe("forbidden");
    expect(await code(ws.write(P, "src/.git", "x"))).toBe("forbidden");
    expect(await code(ws.write(P, ".GIT/config", "x"))).toBe("forbidden"); // case-insensitive filesystems
    expect(await code(ws.write(P, ".git", "x"))).toBe("forbidden");
  });
  test("new file through a symlinked dir that escapes", async () => {
    expect(await code(ws.write(P, "link-out/x.txt", "x"))).toBe("forbidden");
    expect(existsSync(join(t, "outside/x.txt"))).toBe(false);
  });
  test("dangling symlink that points outside is not followed", async () => {
    expect(await code(ws.write(P, "dangle", "x"))).toBe("forbidden");
    expect(existsSync(join(t, "outside/planted.txt"))).toBe(false);
  });
  test("no new directories", async () => {
    expect(await code(ws.write(P, "nodir/x.txt", "x"))).toBe("not_found");
  });
  test("bot home is readable and writable", async () => {
    expect((await ws.read(B, "note.md")).content).toBe("hi");
    expect(await code(ws.write(B, "out.md", "x"))).toBe("ok");
  });
  test("bot cannot reach the rest of $HARELAY_HOME", async () => {
    expect(await code(ws.read(B, "../../agent.json"))).toBe("forbidden");
    expect(await code(ws.read(B, "up/agent.json"))).toBe("forbidden");
    expect(await code(ws.write(B, "up/agent.json", "x"))).toBe("forbidden");
    expect(readFileSync(join(t, "home/agent.json"), "utf8")).toBe("{}");
  });
});

describe("read / write", () => {
  test("preview ranges stay inside the root and cannot mix file versions", () => {
    expect(() => ws.readPreview(P, "link-out/secret.txt", { offset: 0 })).toThrow();
    expect(() => ws.readPreview(P, "src", { offset: 0 })).toThrow();
    const path = join(proj, "changing.bin");
    writeFileSync(path, Buffer.alloc(FILE_PREVIEW_CHUNK_BYTES + 1));
    const first = ws.readPreview(P, "changing.bin", { offset: 0 });
    expect(() => ws.readPreview(P, "changing.bin", { offset: 1, version: first.version })).toThrow();
    expect(() => ws.readPreview(P, "changing.bin", { offset: FILE_PREVIEW_CHUNK_BYTES })).toThrow();
    writeFileSync(path, Buffer.alloc(FILE_PREVIEW_CHUNK_BYTES + 2));
    expect(() => ws.readPreview(P, "changing.bin", { offset: FILE_PREVIEW_CHUNK_BYTES, version: first.version })).toThrow(/已更改/);
  });
  test("list sorts dirs first, reports kinds", async () => {
    const { entries, truncated } = await ws.list(P, "");
    expect(truncated).toBe(false);
    expect(entries[0].kind).toBe("dir");
    expect(entries.find((e) => e.name === "link-out")?.kind).toBe("link");
    expect(entries.find((e) => e.name === "a.txt")?.size).toBeGreaterThan(0);
  });
  test("list of a file or missing dir", async () => {
    expect(await code(ws.list(P, "a.txt"))).toBe("not_found");
    expect(await code(ws.list(P, "nodir"))).toBe("not_found");
  });
  test("binary and too large", async () => {
    expect((await ws.read(P, "nul.dat")).binary).toBe(true);
    expect((await ws.read(P, "nul.dat")).content).toBeUndefined();
    expect(await code(ws.read(P, "big.bin"))).toBe("too_large");
    expect(await code(ws.write(P, "a.txt", "x".repeat(512 * 1024 + 1)))).toBe("too_large");
  });
  test("baseHash conflict, then forced overwrite", async () => {
    const f = await ws.read(P, "src/b.ts");
    const w = await ws.write(P, "src/b.ts", "one", f.hash);
    expect(await code(ws.write(P, "src/b.ts", "two", f.hash))).toBe("conflict");
    expect(await code(ws.write(P, "src/b.ts", "two"))).toBe("ok");
    expect(readFileSync(join(t, "proj/src/b.ts"), "utf8")).toBe("two");
    expect(w.hash).toHaveLength(64);
    expect((await ws.read(P, "src/b.ts")).hash).not.toBe(w.hash);
  });
  test("writing a directory is refused", async () => {
    expect(await code(ws.write(P, "src", "x"))).toBe("bad_request");
    expect(await code(ws.write(P, "a.txt", 1 as any))).toBe("bad_request");
  });
});

describe("git", () => {
  test("status: branch, modified, untracked", async () => {
    const s = await ws.gitStatus(P);
    expect(s.branch).toBe("main");
    expect(s.entries).toContainEqual({ path: "a.txt", status: "M" });
    expect(s.entries).toContainEqual({ path: "new.txt", status: "??" });
  });
  test("diff of one file and of an untracked file", async () => {
    expect((await ws.gitDiff(P, "a.txt")).diff).toContain("+++ b/a.txt");
    expect((await ws.gitDiff(P, "new.txt")).diff).toContain("+new");
    expect((await ws.gitDiff(P)).diff).toContain("+++ b/a.txt");
  });
  test("diff path goes through the same checks", async () => {
    expect(await code(ws.gitDiff(P, "../outside/secret.txt"))).toBe("forbidden");
  });
  test("not a git repo", async () => {
    expect(await code(ws.gitStatus(B))).toBe("not_git");
    expect(await code(ws.gitDiff(B))).toBe("not_git");
  });
  test("project in a subdirectory of a repo only sees its own files", async () => {
    writeFileSync(join(proj, "src/b.ts"), "b changed\n");
    const s = await ws.gitStatus(P2);
    expect(s.entries).toContainEqual({ path: "b.ts", status: "M" });
    expect(s.entries.some((e) => e.path.includes("a.txt"))).toBe(false);
    const d = (await ws.gitDiff(P2)).diff;
    expect(d).toContain("b.ts");
    expect(d).not.toContain("a.txt");
  });
  test("pathspec magic cannot escape a subdirectory root", async () => {
    for (const p of [":(top)a.txt", ":/a.txt", ":(top)"]) {
      const r = await ws.gitDiff(P2, p).catch((e) => ({ diff: "", e }));
      expect(r.diff).not.toContain("a.txt");
    }
  });
});

describe("hardening", () => {
  test("no writes into a git dir, whatever the root", async () => {
    expect(await code(ws.write(DOTGIT, "config", "x"))).toBe("forbidden");
    expect(await code(ws.write(DOTGIT, "hooks/pre-commit", "x"))).toBe("forbidden");
    expect(await code(ws.write(SEP, "gitdata/config", "x"))).toBe("forbidden");
    expect(await code(ws.write(SEP, "gitdata/new", "x"))).toBe("forbidden");
    expect(await code(ws.write(SEP, ".git", "x"))).toBe("forbidden");
    expect(await code(ws.write(SEP, "ok.txt", "x"))).toBe("ok");
  });
  test("a nested repo's separate git dir inside a non-git root is not writable", async () => {
    expect(await code(ws.write(B, ".libgit/config", "x"))).toBe("forbidden");
    expect(await code(ws.write(B, ".libgit/hooks/post-checkout", "x"))).toBe("forbidden");
  });
  test.skipIf(!unix)("FIFOs are refused without blocking", async () => {
    for (const p of ["ff", "ff/x", "link-fifo"]) expect(await code(ws.read(P, p))).toBe("bad_request");
    expect(await code(ws.write(P, "ff", "x"))).toBe("bad_request");
    expect(await code(ws.gitDiff(P, "ff"))).toBe("bad_request");
  });
  test("non-UTF-8 text is binary, so it can't be corrupted by a save", async () => {
    const f = await ws.read(P, "gbk.txt");
    expect(f.binary).toBe(true);
    expect(f.content).toBeUndefined();
  });
  test("a UTF-8 BOM is kept", async () => {
    writeFileSync(join(proj, "bom.txt"), "\uFEFFhi");
    expect((await ws.read(P, "bom.txt")).content).toBe("\uFEFFhi");
  });
  test("untracked file over MAX_FILE is too_large for diff", async () => {
    expect(await code(ws.gitDiff(P, "big.bin"))).toBe("too_large");
  });
  test("big diffs are capped in bytes and flagged", async () => {
    for (const d of [await ws.gitDiff(P, "huge.txt"), await ws.gitDiff(P)]) {
      expect(d.truncated).toBe(true);
      expect(Buffer.byteLength(d.diff)).toBeLessThanOrEqual(MAX_DIFF);
      expect(d.diff).toContain("+++ b/huge.txt");
    }
  });
  test("deleted file inside a deleted directory still diffs", async () => {
    expect((await ws.gitStatus(P)).entries).toContainEqual({ path: "d/x.txt", status: "D" });
    expect((await ws.gitDiff(P, "d/x.txt")).diff).toContain("--- a/d/x.txt");
    expect(await code(ws.gitDiff(P, "link-out/nodir/x"))).toBe("forbidden");
    expect(await code(ws.gitDiff(P, "../nodir/x"))).toBe("forbidden");
  });
  test("diff in a sha256 repo with no commits", async () => {
    expect((await ws.gitDiff(SHA256)).diff).toContain("+++ b/f.txt");
  });
  test("root dir names with leading spaces keep their prefix", async () => {
    expect((await ws.gitStatus(SP)).entries).toContainEqual({ path: "f.txt", status: "??" });
  });
  test("a project inside a bot home is writable; the rest of $HARELAY_HOME is not", async () => {
    expect(await code(ws.write(INBOT, "x.md", "x"))).toBe("ok");
    expect(await code(ws.write(HOME, "agent.json", "x"))).toBe("forbidden");
    expect(await code(ws.write(HOME, "bots/b1/y.md", "x"))).toBe("ok");
    expect(await code(ws.write(HOME, "bots/zz.md", "x"))).toBe("forbidden");
  });
});
