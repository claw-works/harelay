# harelay 第 3 期：Workspace 面板 实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** PC 端右栏变成 workspace 面板，有"文件"和"变更"两个标签。可以浏览当前项目或 Bot 家目录里的文件，在中栏的文件标签里查看（带语法高亮）、简单编辑并保存；可以查看 git 状态，并在 diff 标签里看统一 diff。agent 端严格限制可访问的路径。

**Architecture:** agent 端新增 `workspace.ts`，所有文件和 git 操作都在这里：root 解析、路径校验、读写、git 子进程。`agent.ts` 只负责校验消息形状、转发和回复。网页端：`net.ts` 加 5 个请求方法；`lib/desktop.ts` 的 `Tab` 增加 `file` 和 `diff` 两种，并新增纯函数 `workspaceRoot()`；`ui/desktop/workspace/*` 放右栏、文件标签和 diff 标签。语法高亮用 `highlight.js/lib/core`，只注册常用语言。

**Tech Stack:** bun 1.3、TypeScript 7、Preact 11、`@preact/signals`、highlight.js 11（新依赖，仅 web 包）。

**规格：** `docs/superpowers/specs/2026-12-09-harelay-workspace-design.md` §5

**运行环境提示：** 只用 bun。`bun run test`（设置了 NO_PROXY，不要在仓库根目录直接跑 `bun test`）、`bun run typecheck`、`bun run --cwd packages/web build`。relay 默认端口 15478，**不要**在这个端口上启动服务（走查时那里有一个正在运行的 relay）。TS 7 不能通过布尔别名做类型收窄。每个任务一次提交，只 stage 改动的文件；不要提交 `.superpowers/` 和 `.playwright-mcp/` 下的任何东西。

**大小上限（重要）：** relay 每帧最多 1 MiB，消息经过 JSON、加密和 base64 后会变大约 1.4 倍。所以：读写文件的内容最多 512 KiB（`MAX_FILE = 512 * 1024`），diff 截断到 256 KiB（`MAX_DIFF = 256 * 1024`），列目录和 git status 最多 2000 项。

---

## 文件结构

```
packages/protocol/src/messages.ts             # 改：WsRoot、FsEntry、GitEntry；5 个请求、4 个应答；ErrorCode 加 forbidden/conflict/too_large/not_git
packages/agent/src/workspace.ts               # 新：Workspace 类（resolveRoot、safePath、list、read、write、gitStatus、gitDiff）
packages/agent/src/agent.ts                   # 改：5 个 case，调用 Workspace
packages/agent/test/workspace.test.ts         # 新：路径安全、读写、冲突、git
packages/agent/test/e2e.test.ts               # 改：经过 relay 的一次 fs/git 往返
packages/web/src/lib/desktop.ts               # 改：Tab 增加 file/diff；tabKey、sameTab、workspaceRoot、langOf、parseDiff
packages/web/src/lib/store.ts                 # 改：restoreTabs 支持新的 tab 种类；pruneTabs 只修剪 session 标签；缓存 activeTab 用 tabKey
packages/web/src/lib/net.ts                   # 改：fsList、fsRead、fsWrite、gitStatus、gitDiff
packages/web/src/lib/highlight.ts             # 新：注册语言，highlight(code, lang) → HTML
packages/web/src/ui/desktop/workspace/Panel.tsx       # 右栏：标签、根目录标题、拖动调宽
packages/web/src/ui/desktop/workspace/FileTree.tsx    # 懒加载树 + git 标记
packages/web/src/ui/desktop/workspace/Changes.tsx     # git status 列表
packages/web/src/ui/desktop/workspace/FilePane.tsx    # 中栏文件标签：查看、编辑、保存、冲突
packages/web/src/ui/desktop/workspace/DiffPane.tsx    # 中栏 diff 标签
packages/web/src/ui/desktop/workspace/state.ts        # 右栏 signals：tab、showHidden、width、expanded、gitStatus 缓存与轮询
packages/web/src/ui/desktop/{DesktopApp,TabBar}.tsx   # 改：渲染新的标签种类、右栏
packages/web/src/styles.css                   # 改：.dk-ws-* 样式、hljs 配色
packages/web/test/{desktop,net,highlight}.test.ts
```

---

### Task 1: 协议类型

**Files:** Modify `packages/protocol/src/messages.ts`

- [ ] **Step 1: 加类型**

```ts
export type WsRoot = { project: string } | { bot: string };
export interface FsEntry { name: string; kind: "file" | "dir" | "link"; size?: number }
export interface GitEntry { path: string; status: string } // "M" "A" "D" "R" "??" 等，path 相对于 root
```

`PhoneToAgent` 增加：
```ts
  | { t: "fs_list"; reqId: string; root: WsRoot; path: string }
  | { t: "fs_read"; reqId: string; root: WsRoot; path: string }
  | { t: "fs_write"; reqId: string; root: WsRoot; path: string; content: string; baseHash?: string }
  | { t: "git_status"; reqId: string; root: WsRoot }
  | { t: "git_diff"; reqId: string; root: WsRoot; path?: string }
```

`AgentToPhone` 增加：
```ts
  | { t: "fs_entries"; reqId: string; entries: FsEntry[]; truncated: boolean }
  | { t: "fs_file"; reqId: string; content?: string; hash: string; size: number; binary: boolean }
  | { t: "fs_written"; reqId: string; hash: string }
  | { t: "git_status"; reqId: string; branch?: string; entries: GitEntry[]; truncated: boolean }
  | { t: "git_diff"; reqId: string; diff: string; truncated: boolean }
```

`ErrorCode` 增加 `"forbidden" | "conflict" | "too_large" | "not_git"`。

- [ ] **Step 2:** `bun run typecheck`。预计 `agent.ts` 的 switch 默认分支和 web 的 `Req` 类型不会报错（它们是开放的）；有报错就修复。然后跑 `bun run test`，应全部通过。

- [ ] **Step 3: Commit** `feat(protocol): workspace fs and git messages`

---

### Task 2: agent 端 Workspace

**Files:** Create `packages/agent/src/workspace.ts`、`packages/agent/test/workspace.test.ts`

这是安全边界，按 TDD 做，先写测试。

- [ ] **Step 1: 写测试** `packages/agent/test/workspace.test.ts`

测试夹具：`mkdtempSync` 建一个临时目录 `t`，下面有：
- `home/`（作为 `$HARELAY_HOME`），`home/bots/b1/`（Bot 家目录，含 `note.md`）；
- `proj/`（项目，`git init`，`git -c user.email=a@b -c user.name=a commit` 提交 `a.txt` 和 `src/b.ts`，然后改 `a.txt`、新建 `new.txt`）；
- `outside/secret.txt`；
- `proj/link-out` → 符号链接到 `outside/`；`proj/link-in` → 符号链接到 `proj/src`；
- `proj/big.bin` 写 600 KiB；`proj/nul.dat` 内容 `"ab\0cd"`。

用一个假的 registry：`{ projects: () => [{ id: "p1", path: join(t, "proj") }], bots: () => [{ id: "b1" }], botHome: (id) => join(t, "home", "bots", id) }`，类型按下面 `WorkspaceRegistry` 写。

```ts
import { describe, expect, test, beforeAll } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Workspace } from "../src/workspace";
import { HarelayError } from "../src/errors";

const code = async (p: Promise<unknown>) => { try { await p; return "ok"; } catch (e) { return e instanceof HarelayError ? e.code : String(e); } };
const P = { project: "p1" }, B = { bot: "b1" };
let t: string, ws: Workspace;

beforeAll(() => {
  t = realpathSync(mkdtempSync(join(tmpdir(), "hr-ws-")));
  // …按上面的列表建目录与文件；git 用 Bun.spawnSync(["git", "-C", proj, ...])
  ws = new Workspace({ home: join(t, "home"), registry: fakeRegistry(t) });
});

describe("root", () => {
  test("unknown project / bot / bad shape", async () => {
    expect(await code(ws.list({ project: "nope" }, ""))).toBe("not_found");
    expect(await code(ws.list({ bot: "nope" }, ""))).toBe("not_found");
    expect(await code(ws.list({ path: "/" } as any, ""))).toBe("bad_request");
  });
});

describe("path safety", () => {
  test.each(["../outside/secret.txt", "/etc/passwd", "src/../../outside/secret.txt", "a\0b", "link-out/secret.txt"])("rejects %p", async (p) => {
    expect(await code(ws.read(P, p))).toMatch(/forbidden|bad_request/);
  });
  test("symlink inside root is fine", async () => {
    expect((await ws.list(P, "link-in")).entries.map((e) => e.name)).toContain("b.ts");
  });
  test("no writes into .git", async () => {
    expect(await code(ws.write(P, ".git/config", "x"))).toBe("forbidden");
    expect(await code(ws.write(P, "src/.git", "x"))).toBe("forbidden");
  });
  test("new file through a symlinked dir that escapes", async () => {
    expect(await code(ws.write(P, "link-out/x.txt", "x"))).toBe("forbidden");
  });
  test("no new directories", async () => {
    expect(await code(ws.write(P, "nodir/x.txt", "x"))).toBe("not_found");
  });
  test("bot home is readable and writable", async () => {
    expect((await ws.read(B, "note.md")).content).toBe("hi");
    expect(await code(ws.write(B, "out.md", "x"))).toBe("ok");
  });
});

describe("read / write", () => {
  test("list sorts dirs first, reports kinds", async () => {
    const { entries } = await ws.list(P, "");
    expect(entries[0].kind).toBe("dir");
    expect(entries.find((e) => e.name === "link-out")?.kind).toBe("link");
    expect(entries.find((e) => e.name === "a.txt")?.size).toBeGreaterThan(0);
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
  });
  test("writing a directory is refused", async () => {
    expect(await code(ws.write(P, "src", "x"))).toBe("bad_request");
  });
});

describe("git", () => {
  test("status: branch, modified, untracked", async () => {
    const s = await ws.gitStatus(P);
    expect(s.branch).toBe("main"); // git init -b main
    expect(s.entries).toContainEqual({ path: "a.txt", status: "M" });
    expect(s.entries).toContainEqual({ path: "new.txt", status: "??" });
  });
  test("diff of one file and of an untracked file", async () => {
    expect((await ws.gitDiff(P, "a.txt")).diff).toContain("+++ b/a.txt");
    expect((await ws.gitDiff(P, "new.txt")).diff).toContain("+");
  });
  test("diff path goes through the same checks", async () => {
    expect(await code(ws.gitDiff(P, "../outside/secret.txt"))).toBe("forbidden");
  });
  test("not a git repo", async () => {
    expect(await code(ws.gitStatus(B))).toBe("not_git");
  });
  test("project in a subdirectory of a repo only sees its own files", async () => {
    // 在 proj/src 注册成第二个项目 p2，gitStatus 的 path 相对于 src，且不含 a.txt
  });
});
```

把 `test("project in a subdirectory…")` 写完整：给假 registry 再加一个 `{ id: "p2", path: join(t, "proj/src") }`，先改动 `src/b.ts`，断言 `gitStatus({project:"p2"}).entries` 含 `{ path: "b.ts", status: "M" }` 且不含 `a.txt`。

- [ ] **Step 2:** `bun run test packages/agent/test/workspace.test.ts` → FAIL（模块不存在）。（注意：根目录 `bun run test` 接受透传的路径参数；如果不接受，就用 `NO_PROXY=127.0.0.1,localhost no_proxy=127.0.0.1,localhost bun test packages/agent/test/workspace.test.ts`。）

- [ ] **Step 3: 实现** `packages/agent/src/workspace.ts`

```ts
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync, existsSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { FsEntry, GitEntry, WsRoot } from "@harelay/protocol";
import { HarelayError } from "./errors";
import { isAncestorOrSelf, isWithin } from "./paths";

export const MAX_FILE = 512 * 1024, MAX_DIFF = 256 * 1024, MAX_ENTRIES = 2000, GIT_TIMEOUT_MS = 10_000;
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

export interface WorkspaceRegistry {
  projects(): { id: string; path: string }[];
  bots(): { id: string }[];
  botHome(id: string): string;
}

const err = (code: ConstructorParameters<typeof HarelayError>[0], m: string) => new HarelayError(code, m);
const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
const real = (p: string) => { try { return realpathSync(p); } catch { return undefined; } };

export class Workspace {
  private realHome: string;
  constructor(private o: { home: string; registry: WorkspaceRegistry }) { this.realHome = realpathSync(o.home); }

  /** Registered project path or bot home, realpath'd. Never an arbitrary path. */
  root(r: WsRoot): { dir: string; isBot: boolean } {
    if (r && typeof r === "object" && "project" in r && typeof r.project === "string") {
      const p = this.o.registry.projects().find((x) => x.id === r.project);
      const dir = p && real(p.path);
      if (!dir) throw err("not_found", "项目不存在或目录已不在");
      return { dir, isBot: false };
    }
    if (r && typeof r === "object" && "bot" in r && typeof r.bot === "string") {
      if (!this.o.registry.bots().some((b) => b.id === r.bot)) throw err("not_found", "Bot 不存在");
      const dir = real(this.o.registry.botHome(r.bot));
      if (!dir) throw err("not_found", "Bot 家目录不存在");
      return { dir, isBot: true };
    }
    throw err("bad_request", "root must be {project} or {bot}");
  }

  /**
   * Resolve rel inside root. Existing targets are realpath'd; a missing target is checked via its parent's realpath.
   * Blocks `..`, absolute paths, and symlinks that leave the root.
   */
  private resolve(dir: string, rel: unknown): { abs: string; exists: boolean } {
    if (typeof rel !== "string" || rel.length > 4096 || rel.includes("\0")) throw err("bad_request", "path must be a string up to 4096 chars");
    if (isAbsolute(rel)) throw err("forbidden", "path must be relative");
    const lexical = resolve(dir, rel);
    if (!isAncestorOrSelf(dir, lexical)) throw err("forbidden", "path is outside the root");
    const r = real(lexical);
    if (r) {
      if (!isAncestorOrSelf(dir, r)) throw err("forbidden", "path is outside the root");
      return { abs: r, exists: true };
    }
    const parent = real(dirname(lexical));
    if (!parent) throw err("not_found", "目录不存在");
    if (!isAncestorOrSelf(dir, parent)) throw err("forbidden", "path is outside the root");
    return { abs: join(parent, basename(lexical)), exists: false };
  }

  async list(r: WsRoot, rel: string): Promise<{ entries: FsEntry[]; truncated: boolean }> {
    const { dir } = this.root(r);
    const { abs, exists } = this.resolve(dir, rel);
    if (!exists || !statSync(abs).isDirectory()) throw err("not_found", "目录不存在");
    const all = readdirSync(abs, { withFileTypes: true }).map((d): FsEntry => {
      if (d.isSymbolicLink()) return { name: d.name, kind: "link" };
      if (d.isDirectory()) return { name: d.name, kind: "dir" };
      let size: number | undefined;
      try { size = lstatSync(join(abs, d.name)).size; } catch {}
      return { name: d.name, kind: "file", size };
    });
    all.sort((a, b) => Number(b.kind === "dir") - Number(a.kind === "dir") || a.name.localeCompare(b.name));
    return { entries: all.slice(0, MAX_ENTRIES), truncated: all.length > MAX_ENTRIES };
  }

  async read(r: WsRoot, rel: string): Promise<{ content?: string; hash: string; size: number; binary: boolean }> {
    const { dir } = this.root(r);
    const { abs, exists } = this.resolve(dir, rel);
    if (!exists) throw err("not_found", "文件不存在");
    const st = statSync(abs);
    if (!st.isFile()) throw err("bad_request", "不是文件");
    if (st.size > MAX_FILE) throw err("too_large", `文件超过 ${MAX_FILE / 1024} KB`);
    const buf = readFileSync(abs);
    const binary = buf.subarray(0, 8000).includes(0);
    return { content: binary ? undefined : buf.toString("utf8"), hash: sha(buf), size: buf.length, binary };
  }

  async write(r: WsRoot, rel: string, content: string, baseHash?: string): Promise<{ hash: string }> {
    const { dir, isBot } = this.root(r);
    if (typeof content !== "string") throw err("bad_request", "content must be a string");
    if (Buffer.byteLength(content) > MAX_FILE) throw err("too_large", `内容超过 ${MAX_FILE / 1024} KB`);
    const { abs, exists } = this.resolve(dir, rel);
    if (relative(dir, abs).split(sep).includes(".git")) throw err("forbidden", "不能写入 .git");
    // Project roots never sit inside $HARELAY_HOME (registry rule); this also covers a bot root's own subtree.
    if (isAncestorOrSelf(this.realHome, abs) && !(isBot && isWithin(dir, abs))) throw err("forbidden", "不能写入 harelay 的数据目录");
    if (exists) {
      if (!statSync(abs).isFile()) throw err("bad_request", "不是文件");
      if (baseHash !== undefined && sha(readFileSync(abs)) !== baseHash) throw err("conflict", "文件在别处被改过");
    }
    writeFileSync(abs, content);
    return { hash: sha(content) };
  }

  async gitStatus(r: WsRoot): Promise<{ branch?: string; entries: GitEntry[]; truncated: boolean }> {
    const { dir } = this.root(r);
    const prefix = (await this.repoPrefix(dir));
    const out = await git(dir, ["status", "--porcelain=v1", "-z", "-b", "--untracked-files=all", "--", "."]);
    const parts = out.split("\0");
    let branch: string | undefined;
    const entries: GitEntry[] = [];
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i];
      if (!p) continue;
      if (p.startsWith("## ")) {
        const b = p.slice(3).replace(/^No commits yet on /, "").split("...")[0];
        branch = b.startsWith("HEAD (") ? undefined : b;
        continue;
      }
      const xy = p.slice(0, 2), path = p.slice(3);
      if (xy[0] === "R" || xy[0] === "C") i++; // -z: rename source follows as its own field
      const status = xy === "??" ? "??" : (xy[0] !== " " ? xy[0] : xy[1]);
      if (path.startsWith(prefix)) entries.push({ path: path.slice(prefix.length), status });
    }
    return { branch, entries: entries.slice(0, MAX_ENTRIES), truncated: entries.length > MAX_ENTRIES };
  }

  async gitDiff(r: WsRoot, rel?: string): Promise<{ diff: string; truncated: boolean }> {
    const { dir } = this.root(r);
    await this.repoPrefix(dir); // throws not_git
    const args = ["diff", "--no-color", "--no-ext-diff", "--relative"];
    let out: string;
    if (rel !== undefined) {
      const { abs, exists } = this.resolve(dir, rel);
      const relPath = relative(dir, abs);
      const tracked = exists && (await git(dir, ["ls-files", "--", relPath])).trim() !== "";
      out = exists && !tracked
        ? await git(dir, ["diff", "--no-color", "--no-index", "--", "/dev/null", relPath], [0, 1])
        : await git(dir, [...args, await this.base(dir), "--", relPath]);
    } else {
      out = await git(dir, [...args, await this.base(dir)]);
    }
    return { diff: out.slice(0, MAX_DIFF), truncated: out.length > MAX_DIFF };
  }

  /** Path of root inside its repo ("" or "sub/dir/"); not_git when root is not in a work tree. */
  private async repoPrefix(dir: string): Promise<string> {
    try { return (await git(dir, ["rev-parse", "--show-prefix"])).trim(); }
    catch { throw err("not_git", "不是 git 仓库"); }
  }

  private async base(dir: string): Promise<string> {
    try { await git(dir, ["rev-parse", "--verify", "-q", "HEAD"]); return "HEAD"; } catch { return EMPTY_TREE; }
  }
}

/** git with an argv array (no shell), repo hooks/fsmonitor disabled, 10 s timeout. */
async function git(dir: string, args: string[], ok = [0]): Promise<string> {
  const p = Bun.spawn(["git", "-c", "core.fsmonitor=false", "-c", "core.quotepath=off", "-C", dir, ...args], {
    stdout: "pipe", stderr: "pipe", stdin: "ignore",
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
  });
  const timer = setTimeout(() => p.kill(), GIT_TIMEOUT_MS);
  // shortcut: reads all stdout before truncating; fine for repos a person edits by hand, stream with a cap if diffs get huge.
  const [out, errText, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  clearTimeout(timer);
  if (!ok.includes(code)) throw new HarelayError("internal", `git ${args[0]} failed: ${errText.trim().slice(0, 200)}`);
  return out;
}
```

说明：
- `ls-files` 的判断是为了区分已跟踪和未跟踪的文件；未跟踪文件用 `--no-index` 对比 `/dev/null`（有差异时退出码为 1，属于正常）。
- `gitStatus` 里 porcelain 的路径相对于仓库顶层，`--show-prefix` 给出 root 在仓库里的前缀，去掉前缀后就是相对于 root 的路径。`-- .` 让 git 只看 root 之内。
- `HarelayError` 的构造参数类型以 `src/errors.ts` 为准；如果它不接受新的错误码，在那里把类型改成 `ErrorCode`。

- [ ] **Step 4:** 跑 workspace 测试直到全部通过，再跑 `bun run test`、`bun run typecheck`。

- [ ] **Step 5: Commit** `feat(agent): workspace file and git access with strict path checks`

---

### Task 3: agent 接线与 e2e

**Files:** Modify `packages/agent/src/agent.ts`；Test `packages/agent/test/e2e.test.ts`

- [ ] **Step 1:** 在 `Agent` 构造函数里，registry 创建之后：
```ts
this.workspace = new Workspace({ home, registry: this.registry });
```
（`readonly workspace: Workspace;` 声明放在类字段里。`Registry` 已经有 `projects()`、`bots()`、`botHome()`，结构上满足 `WorkspaceRegistry`。）

- [ ] **Step 2:** 在 `handle()` 的 switch 里，`close_session` 之后加：
```ts
      case "fs_list":
        return reply({ t: "fs_entries", reqId: m.reqId, ...(await this.workspace.list(m.root, m.path)) });
      case "fs_read":
        return reply({ t: "fs_file", reqId: m.reqId, ...(await this.workspace.read(m.root, m.path)) });
      case "fs_write":
        if (m.baseHash !== undefined && (typeof m.baseHash !== "string" || !/^[0-9a-f]{64}$/.test(m.baseHash))) throw new HarelayError("bad_request", "baseHash must be a sha256 hex string");
        return reply({ t: "fs_written", reqId: m.reqId, ...(await this.workspace.write(m.root, m.path, m.content, m.baseHash)) });
      case "git_status":
        return reply({ t: "git_status", reqId: m.reqId, ...(await this.workspace.gitStatus(m.root)) });
      case "git_diff":
        return reply({ t: "git_diff", reqId: m.reqId, ...(await this.workspace.gitDiff(m.root, m.path)) });
```
（`path` 的类型和长度校验已经在 `Workspace.resolve` 里做了；`git_diff` 的 `path` 可以省略。）

- [ ] **Step 3: e2e 用例**（沿用 e2e.test.ts 里现有的 agent + relay + PhoneSim 搭建方式）：
  - 在临时目录 `git init -b main`、提交一个 `a.txt`，`project_add` 注册；
  - `fs_list {project:id} ""` 返回 `a.txt`；
  - `fs_read` 拿到 hash，`fs_write` 带 baseHash 成功；再用旧 hash 写，得到 `error.code === "conflict"`；
  - `git_status` 里 `a.txt` 是 `M`；`git_diff` 含 `+++ b/a.txt`；
  - `fs_read {project:id} "../x"` 得到 `forbidden`；
  - 一个 400 KiB 的文本文件能完整读回（验证经过加密 + relay 之后不超过帧上限）。

- [ ] **Step 4:** `bun run test`、`bun run typecheck` 通过。

- [ ] **Step 5: Commit** `feat(agent): serve workspace fs/git requests`

---

### Task 4: 网页端数据层

**Files:** Modify `packages/web/src/lib/{desktop,store,net}.ts`；Create `packages/web/src/lib/highlight.ts`；Test `packages/web/test/{desktop,net,highlight}.test.ts`；`bun add --cwd packages/web highlight.js`

- [ ] **Step 1: Tab 种类**（`lib/desktop.ts`）

```ts
import type { WsRoot } from "@harelay/protocol";
export type Tab =
  | { kind: "session"; agentId: string; sid: string }
  | { kind: "file"; agentId: string; root: WsRoot; path: string }
  | { kind: "diff"; agentId: string; root: WsRoot; path?: string };
export const rootKey = (r: WsRoot) => ("project" in r ? `p:${r.project}` : `b:${r.bot}`);
export function tabKey(t: Tab): string {
  if (t.kind === "session") return `s/${t.agentId}/${t.sid}`;
  return `${t.kind === "file" ? "f" : "d"}/${t.agentId}/${rootKey(t.root)}/${t.path ?? ""}`;
}
const sameTab = (a: Tab, b: Tab) => tabKey(a) === tabKey(b);
```
`openTab` 和 `closeTab` 不变（它们只用 `sameTab`）。

- [ ] **Step 2: 纯函数**（同一个文件）

```ts
/** Which directory the right pane shows: the filtered project, else the active session's project, else its bot home. */
export function workspaceRoot(o: { projectFilter: string | null; tab?: Tab; session?: { projectId?: string; botId?: string } }): WsRoot | null {
  if (o.projectFilter) return { project: o.projectFilter };
  if (o.tab && o.tab.kind !== "session") return o.tab.root;
  if (o.session?.projectId) return { project: o.session.projectId };
  if (o.session?.botId) return { bot: o.session.botId };
  return null;
}

const LANG: Record<string, string> = {
  js: "javascript", mjs: "javascript", cjs: "javascript", jsx: "javascript", ts: "typescript", tsx: "typescript", mts: "typescript",
  json: "json", py: "python", sh: "bash", bash: "bash", zsh: "bash", css: "css", html: "xml", xml: "xml", svg: "xml",
  md: "markdown", yml: "yaml", yaml: "yaml", toml: "ini", ini: "ini", go: "go", rs: "rust", java: "java", kt: "kotlin",
  sql: "sql", diff: "diff", patch: "diff", c: "c", h: "c", cpp: "cpp", rb: "ruby", swift: "swift",
};
export function langOf(path: string): string | undefined {
  const name = path.split("/").pop() ?? "";
  if (name === "Dockerfile") return "dockerfile";
  return LANG[name.includes(".") ? name.split(".").pop()!.toLowerCase() : ""];
}

export type DiffLine = { kind: "add" | "del" | "hunk" | "meta" | "ctx"; text: string };
export function parseDiff(diff: string): DiffLine[] {
  return diff.split("\n").map((text): DiffLine => {
    if (text.startsWith("+++") || text.startsWith("---") || text.startsWith("diff ") || text.startsWith("index ") || text.startsWith("new file") || text.startsWith("deleted file")) return { kind: "meta", text };
    if (text.startsWith("@@")) return { kind: "hunk", text };
    if (text.startsWith("+")) return { kind: "add", text };
    if (text.startsWith("-")) return { kind: "del", text };
    return { kind: "ctx", text };
  });
}

/** Files hidden unless "显示隐藏文件" is on. */
export const HIDDEN = new Set([".git", "node_modules", "dist", ".DS_Store"]);
export const isHidden = (name: string) => HIDDEN.has(name) || name.startsWith(".");
```

测试（`test/desktop.test.ts` 追加）：
- `tabKey` 区分 session、file、diff；同一个文件在不同 root 下 key 不同；`openTab` 打开同一个文件两次只有一个标签；
- `workspaceRoot`：projectFilter 优先；文件标签用自己的 root；session 有 projectId 时用项目；只有 botId 时用 Bot；都没有时返回 null；
- `langOf("src/a.tsx") === "typescript"`、`langOf("Dockerfile") === "dockerfile"`、`langOf("README") === undefined`；
- `parseDiff` 的各类行；`isHidden`。

- [ ] **Step 3: store**（`lib/store.ts`）
  - `restoreTabs(agentId, raw, active)`：接受三种 kind，逐项校验形状（`root` 必须是 `{project:string}` 或 `{bot:string}`，`path` 是字符串）；`active` 改为 tabKey 字符串（旧缓存里存的是 sid，同时兼容：如果 active 等于某个 session 标签的 sid，也视为匹配）。
  - 缓存写入的 activeTab 改为 `tabKey(tab)`。
  - `pruneTabs(agentId, sids)`：只修剪 `kind === "session"` 的标签；file/diff 标签保留。再加一个参数 `roots: Set<string>`（存在的 rootKey），root 已不存在的 file/diff 标签也一起关掉。
  - 所有读取 `tab.sid` 的地方（`DesktopApp.tsx:75`、`Sidebar.tsx:153`、`ui/desktop/state.ts`）先判断 `tab.kind === "session"`。
  - 测试：restoreTabs 往返三种标签；坏数据被丢弃；pruneTabs 不动文件标签、会关掉 root 已删除的文件标签。

- [ ] **Step 4: net**（`lib/net.ts`，仿照现有的 `openBot` 写法：`request` 后检查 `r.t`，不对就抛错）

```ts
  async fsList(agentId: DeviceId, root: WsRoot, path: string) { const r = await this.request(agentId, { t: "fs_list", root, path }); if (r.t !== "fs_entries") throw unexpected(r); return r; }
  async fsRead(agentId: DeviceId, root: WsRoot, path: string) { const r = await this.request(agentId, { t: "fs_read", root, path }); if (r.t !== "fs_file") throw unexpected(r); return r; }
  async fsWrite(agentId: DeviceId, root: WsRoot, path: string, content: string, baseHash?: string) { const r = await this.request(agentId, { t: "fs_write", root, path, content, baseHash }); if (r.t !== "fs_written") throw unexpected(r); return r; }
  async gitStatus(agentId: DeviceId, root: WsRoot) { const r = await this.request(agentId, { t: "git_status", root }); if (r.t !== "git_status") throw unexpected(r); return r; }
  async gitDiff(agentId: DeviceId, root: WsRoot, path?: string) { const r = await this.request(agentId, { t: "git_diff", root, path }); if (r.t !== "git_diff") throw unexpected(r); return r; }
```
`unexpected` 用 net.ts 里现有的同类辅助函数；没有的话照 `openBot` 里的抛错方式写。错误应答已经由 `request` 转成 `RequestError`（带 `code`），UI 用 `code` 区分 `conflict`、`too_large`、`not_git`。

测试（`test/net.test.ts`）：用现有的假 relay/agent 测试方式，断言 `fsWrite` 发出的消息带 `baseHash`，以及 `conflict` 错误能以 `RequestError.code === "conflict"` 被拿到。

- [ ] **Step 5: 语法高亮**（`lib/highlight.ts`）

```ts
import hljs from "highlight.js/lib/core";
import bash from "highlight.js/lib/languages/bash";
import c from "highlight.js/lib/languages/c";
import cpp from "highlight.js/lib/languages/cpp";
import css from "highlight.js/lib/languages/css";
import diff from "highlight.js/lib/languages/diff";
import dockerfile from "highlight.js/lib/languages/dockerfile";
import go from "highlight.js/lib/languages/go";
import ini from "highlight.js/lib/languages/ini";
import java from "highlight.js/lib/languages/java";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import kotlin from "highlight.js/lib/languages/kotlin";
import markdown from "highlight.js/lib/languages/markdown";
import python from "highlight.js/lib/languages/python";
import ruby from "highlight.js/lib/languages/ruby";
import rust from "highlight.js/lib/languages/rust";
import sql from "highlight.js/lib/languages/sql";
import swift from "highlight.js/lib/languages/swift";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";

for (const [n, l] of Object.entries({ bash, c, cpp, css, diff, dockerfile, go, ini, java, javascript, json, kotlin, markdown, python, ruby, rust, sql, swift, typescript, xml, yaml })) hljs.registerLanguage(n, l);

/** Escaped HTML with hljs spans, or null when the language is unknown (render as plain text then). Large files skip highlighting. */
export function highlight(code: string, lang: string | undefined): string | null {
  if (!lang || !hljs.getLanguage(lang) || code.length > 200_000) return null;
  return hljs.highlight(code, { language: lang, ignoreIllegals: true }).value;
}
```

测试 `test/highlight.test.ts`：
- `highlight("<script>alert(1)</script>", "xml")` 不含 `<script>`，含 `&lt;`；
- `highlight("const a = '<img onerror=x>'", "typescript")` 不含 `<img`；
- 未知语言返回 null。

这是唯一一处用 `dangerouslySetInnerHTML` 的地方，依据是 hljs 会转义源码；这两条测试守住这个前提。

- [ ] **Step 6:** `bun run test`、`bun run typecheck`、`bun run --cwd packages/web build` 通过。

- [ ] **Step 7: Commit** `feat(web): workspace tabs, requests and highlighting`

---

### Task 5: 右栏与文件、diff 标签

**Files:** Create `ui/desktop/workspace/{state,Panel,FileTree,Changes,FilePane,DiffPane}.tsx`（state 用 `.ts`）；Modify `ui/desktop/{DesktopApp,TabBar}.tsx`、`styles.css`

- [ ] **Step 1: state.ts**
```ts
import { signal } from "@preact/signals";
import type { GitEntry, WsRoot } from "@harelay/protocol";
export const wsTab = signal<"files" | "changes">("files");
export const showHidden = signal(false);
export const rightWidth = signal(Number(localStorage.getItem("harelay.rightWidth")) || 300); // 240–600
export const expanded = signal(new Set<string>());          // `${rootKey}:${dirPath}`
export const gitState = signal(new Map<string, { branch?: string; entries: GitEntry[]; notGit?: boolean; at: number }>()); // by `${agentId}/${rootKey}`
```
加一个 `useGitPolling(agentId, root, running: boolean)` hook：右栏打开且 root 不为空时，立即拉一次，之后 `running` 为真时每 5 秒、否则每 30 秒拉一次 `net.gitStatus`；`not_git` 时记 `notGit: true`，停止轮询；组件卸载或 root 变化时清掉定时器。`running` = 这个 root 下有任一会话处于 `running` 或 `waiting_approval`。

- [ ] **Step 2: Panel.tsx**（替换 `DesktopApp.tsx:77-78` 的占位）
  - 顶部：root 名称（项目名或 Bot 头像 + 名字）和分支（来自 gitState）；root 为 null 时显示"这个会话不属于项目或 Bot"。
  - 两个标签按钮："文件"、"变更（N）"，N 是 git 变更数。
  - 左边缘一条 4px 的拖动条：pointerdown 记录起点，pointermove 改 `rightWidth`（夹在 240–600），pointerup 写 localStorage。`DesktopApp` 里 `--dk-right` 改为 `${rightWidth}px`。拖动条带 `role="separator" aria-orientation="vertical" aria-label="调整右栏宽度"`，支持左右方向键每次 16px。
  - "文件"标签下右上角有"显示隐藏文件"的勾选框。

- [ ] **Step 3: FileTree.tsx**
  - 节点状态：`Map<dirPath, FsEntry[] | "loading" | Error>`，放在组件内 `useState`，root 变化时清空；展开状态用 `expanded` signal。
  - 展开目录时调用 `net.fsList(agentId, root, dirPath)`；`truncated` 时在末尾显示"只显示前 2000 项"。
  - 每行：缩进、▸/▾、名称、git 标记（在 gitState 的 entries 里找 `path === 完整相对路径`；目录下有任何变更时目录名也着色，不显示字母）。标记颜色：M 黄、A/?? 绿、D 红。
  - `link` 类型：点击时当作文件尝试打开（agent 端会 realpath 并做校验，出界会返回 forbidden）。
  - 点击文件：`store.openTab({ kind: "file", agentId, root, path }, true)`。
  - 键盘：每行是 `button`，Enter 打开/展开。
  - `showHidden` 为假时过滤 `isHidden(name)`。

- [ ] **Step 4: Changes.tsx**
  - 列出 gitState 的 entries（状态字母 + 路径），顶部"全部改动"一行打开 `{ kind: "diff", agentId, root }`（不带 path）。
  - 点击某个文件：打开 `{ kind: "diff", agentId, root, path }`。
  - `notGit` 时显示"不是 git 仓库"；没有改动时显示"没有改动"。
  - 有一个刷新按钮（`aria-label="刷新"`），立即拉一次。

- [ ] **Step 5: FilePane.tsx**（中栏文件标签）
  - 模块级 `const drafts = new Map<string, { text: string; baseHash: string }>()`，key 为 `tabKey`，切换标签不丢编辑内容。
  - 打开时 `net.fsRead`。状态：加载中、`binary`（"无法预览：二进制文件"）、`too_large`（"无法预览：文件超过 512 KB"）、其他错误（显示 message）。
  - 查看模式：面包屑（root 名 / path），右上角"编辑"按钮；内容区：
    ```tsx
    const html = highlight(content, langOf(path));
    html === null ? <pre class="dk-code">{content}</pre>
                  : <pre class="dk-code hljs"><code dangerouslySetInnerHTML={{ __html: html }} /></pre>
    ```
    左侧显示行号（一个单独的 `<pre aria-hidden>`，内容是 1..n）。
  - 编辑模式：`<textarea class="dk-editor" spellcheck={false}>`，Tab 键插入两个空格；"保存"（⌘S / Ctrl+S，在 textarea 的 keydown 里拦截并 `preventDefault`）和"取消"按钮；有未保存改动时，标签标题前显示"●"（TabBar 读 `drafts` 是否存在且 text 和原文不同，用一个 `dirty` signal Set 触发重渲染）。
  - 保存：先用 `new TextEncoder().encode(text).length > 512 * 1024` 检查，超了就提示不发送；否则 `net.fsWrite(agentId, root, path, text, baseHash)`，成功后更新 baseHash 和原文、清掉 draft、回到查看模式。
  - `conflict`：在编辑区上方显示提示条"文件在别处被改过"，两个按钮："重新加载"（丢掉编辑，重新 fsRead）和"仍然覆盖"（`fsWrite` 不带 baseHash）。
  - 关闭一个有未保存改动的标签时 `confirm("放弃未保存的修改？")`（在 TabBar 的关闭逻辑和 ⌘W 里都要判断，用一个从 FilePane 导出的 `isDirty(tabKey)`）。

- [ ] **Step 6: DiffPane.tsx**
  - 打开时 `net.gitDiff(agentId, root, path)`；右上角刷新按钮。
  - 用 `parseDiff` 渲染为一行一个 `<div class={"dk-diff-" + kind}>`（用文本节点，不用 innerHTML）；`truncated` 时末尾提示"diff 太长，只显示前 256 KB"。空 diff 显示"没有改动"。

- [ ] **Step 7: TabBar 与 DesktopApp**
  - TabBar：按 kind 渲染：session 照旧；file 显示文件图标 + 文件名（title 属性是完整路径）；diff 显示 diff 图标 + "改动：文件名"或"全部改动"。
  - DesktopApp：中栏根据当前 tab 的 kind 渲染 `SessionPane`、`FilePane` 或 `DiffPane`（`key={tabKey(tab)}`）；右栏渲染 `<Panel/>`，root 由 `workspaceRoot({ projectFilter, tab, session })` 算出，session 是当前 session 标签对应的会话。
  - `pruneTabs` 调用处传入当前 agent 的 rootKey 集合（所有项目 `p:id` 加所有 Bot `b:id`）。

- [ ] **Step 8: 样式**（`styles.css`，全部用 `dk-ws-`、`dk-code`、`dk-editor`、`dk-diff-` 前缀）
  - 代码区等宽字体、`white-space: pre`、横向滚动、行号列；`dk-editor` 填满中栏、等宽字体；
  - diff：add 绿底、del 红底、hunk 蓝灰、meta 暗淡；
  - hljs 配色：手写一组和深色主题一致的颜色（`.hljs-keyword`、`.hljs-string`、`.hljs-comment`、`.hljs-number`、`.hljs-title`、`.hljs-attr`、`.hljs-built_in`、`.hljs-type`、`.hljs-literal`、`.hljs-meta`、`.hljs-tag`、`.hljs-name`、`.hljs-addition`、`.hljs-deletion`），不引入 hljs 自带的主题 CSS。

- [ ] **Step 9:** `bun run test`、`bun run typecheck`、`bun run --cwd packages/web build` 通过。

- [ ] **Step 10: Commit** `feat(web): workspace panel with file tree, changes, file and diff tabs`

---

### Task 6: 浏览器走查（控制器执行）

在 1440×900 的窗口里，用真实 harness 和 `/tmp/hr-e2e/proj`：

1. 打开项目里的一个会话，右栏展开，"文件"显示项目根目录；`.git` 默认隐藏，勾选"显示隐藏文件"后出现；
2. 打开 `calc.py`：有语法高亮、行号；点"编辑"，改一行，⌘S（或 Ctrl+S）保存，磁盘上的内容变了；
3. 在终端里改同一个文件，再在界面上编辑并保存 → 出现冲突提示；"重新加载"和"仍然覆盖"都能用；
4. 让 Codex 或 Claude 改 `calc.py`：运行期间 5 秒内文件树出现 M 标记，"变更"里出现该文件，点开 diff 标签，增删着色正确；
5. 打开 Bot 主聊天：右栏切到 Bot 家目录，"变更"显示"不是 git 仓库"；
6. 刷新页面：文件标签和 diff 标签恢复；
7. 拖动右栏边缘调宽，刷新后宽度保持；收起再展开右栏；
8. 打开一个大于 512 KB 的文件或二进制文件，显示"无法预览"。
