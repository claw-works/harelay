import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync, writeFileSync, type BigIntStats } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { FILE_PREVIEW_CHUNK_BYTES, MAX_FILE_EDIT_BYTES, MAX_FILE_PREVIEW_BYTES, type ErrorCode, type FsEntry, type GitEntry, type PreviewRange, type WsRoot } from "@harelay/protocol";
import { HarelayError } from "./errors";
import { botHomeId, hasGitSegment, isAncestorOrSelf, isWithin } from "./paths";

export const MAX_FILE = MAX_FILE_EDIT_BYTES, MAX_DIFF = 256 * 1024, MAX_ENTRIES = 2000, GIT_TIMEOUT_MS = 10_000;
const GIT_OUT_CAP = 8 * 1024 * 1024;

export interface WorkspaceRegistry {
  projects(): { id: string; path: string }[];
  bots(): { id: string }[];
  botHome(id: string): string;
}

const err = (code: ErrorCode, m: string) => new HarelayError(code, m);
const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
const fileVersion = (s: BigIntStats) => sha([s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(":"));
/** realpath, or undefined when missing or dangling. FIFOs/sockets/devices are bad_request: Bun's realpath opens the path and blocks on a FIFO. */
const real = (p: string) => {
  let st;
  try { st = statSync(p, { throwIfNoEntry: false }); } catch { return undefined; }
  if (!st) return undefined;
  if (!st.isFile() && !st.isDirectory()) throw err("bad_request", "不支持的文件类型");
  try { return realpathSync(p); } catch { return undefined; }
};
const lexists = (p: string) => { try { lstatSync(p); return true; } catch { return false; } };

export async function commitAt(dir: string) {
    const result = await git(dir, ["rev-parse", "--verify", "HEAD^{commit}"], {cap:256}).catch(() => null);
    return result?.out.trim() || undefined;
  }

export class Workspace {
  private realHome: string;
  constructor(private o: { home: string; registry: WorkspaceRegistry }) { this.realHome = realpathSync(o.home); }

  /** Registered project path or bot home, realpath'd. Never an arbitrary path. */
  root(r: WsRoot): string {
    if (r && typeof r === "object" && "project" in r && typeof r.project === "string") {
      const id = r.project;
      const p = this.o.registry.projects().find((x) => x.id === id);
      const dir = p && real(p.path);
      if (!dir) throw err("not_found", "项目不存在或目录已不在");
      return dir;
    }
    if (r && typeof r === "object" && "bot" in r && typeof r.bot === "string") {
      const id = r.bot;
      if (!this.o.registry.bots().some((b) => b.id === id)) throw err("not_found", "Bot 不存在");
      const dir = real(this.o.registry.botHome(id));
      if (!dir) throw err("not_found", "Bot 家目录不存在");
      return dir;
    }
    throw err("bad_request", "root must be {project} or {bot}");
  }

  /**
   * Resolve rel inside root. Existing targets are realpath'd; a missing target is checked via its parent's realpath.
   * Blocks `..`, absolute paths, and symlinks that leave the root.
   */
  private resolve(dir: string, rel: unknown, missingOk = false): { abs: string; exists: boolean } {
    if (typeof rel !== "string" || rel.length > 4096 || rel.includes("\0")) throw err("bad_request", "path must be a string up to 4096 chars");
    if (isAbsolute(rel)) throw err("forbidden", "path must be relative");
    const lexical = resolve(dir, rel);
    if (!isAncestorOrSelf(dir, lexical)) throw err("forbidden", "path is outside the root");
    const r = real(lexical);
    if (r) {
      if (!isAncestorOrSelf(dir, r)) throw err("forbidden", "path is outside the root");
      return { abs: r, exists: true };
    }
    // realpath failed but something is there: a dangling symlink, which writeFileSync would follow anywhere.
    if (lexists(lexical)) throw err("forbidden", "dangling symlink");
    const parent = real(dirname(lexical));
    if (!parent && missingOk) {
      // git can still diff a path gone from disk (deleted dir); the deepest ancestor that exists must stay inside.
      let a = dirname(lexical);
      while (!lexists(a)) a = dirname(a);
      const ra = real(a);
      if (!ra || !isAncestorOrSelf(dir, ra)) throw err("forbidden", "path is outside the root");
      return { abs: lexical, exists: false };
    }
    if (!parent) throw err("not_found", "目录不存在");
    if (!isAncestorOrSelf(dir, parent)) throw err("forbidden", "path is outside the root");
    return { abs: join(parent, basename(lexical)), exists: false };
  }

  async list(r: WsRoot, rel: string): Promise<{ entries: FsEntry[]; truncated: boolean }> {
    const dir = this.root(r);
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
    const dir = this.root(r);
    const { abs, exists } = this.resolve(dir, rel);
    if (!exists) throw err("not_found", "文件不存在");
    const st = statSync(abs);
    if (!st.isFile()) throw err("bad_request", "不是文件");
    if (st.size > MAX_FILE) throw err("too_large", `文件超过 ${MAX_FILE / 1024} KB`);
    const buf = readFileSync(abs);
    if (buf.length > MAX_FILE) throw err("too_large", `文件超过 ${MAX_FILE / 1024} KB`); // grew since stat
    // Non-UTF-8 text (GBK…) counts as binary: decoding it lossily and saving back would corrupt it.
    let content: string | undefined;
    if (!buf.subarray(0, 8000).includes(0)) try { content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buf); } catch {}
    return { content, hash: sha(buf), size: buf.length, binary: content === undefined };
  }

  readPreview(r: WsRoot, rel: string, range: PreviewRange) {
    const offset = range?.offset;
    if (!Number.isSafeInteger(offset) || offset < 0 || offset >= MAX_FILE_PREVIEW_BYTES || offset % FILE_PREVIEW_CHUNK_BYTES
      || (offset > 0 && (typeof range.version !== "string" || !/^[0-9a-f]{64}$/.test(range.version))))
      throw err("bad_request", "无效的文件预览位置");
    const dir = this.root(r);
    const { abs, exists } = this.resolve(dir, rel);
    if (!exists) throw err("not_found", "文件不存在");
    const fd = openSync(abs, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd, { bigint: true });
      if (!stat.isFile()) throw err("bad_request", "不是文件");
      const current = real(abs);
      const linked = current && statSync(current, { bigint: true });
      if (!current || !linked || !isAncestorOrSelf(dir, current) || linked.dev !== stat.dev || linked.ino !== stat.ino)
        throw err("forbidden", "文件路径已改变");
      const version = fileVersion(stat);
      const changed = () => err("conflict", "文件在读取期间已更改，请重试");
      if (range.version !== undefined && range.version !== version) throw changed();
      if (stat.size > MAX_FILE_PREVIEW_BYTES) throw err("too_large", "文件超过 2 MiB，无法预览");
      const size = Number(stat.size);
      if (offset > 0 && offset >= size) throw err("bad_request", "无效的文件预览位置");
      const buf = Buffer.alloc(Math.min(FILE_PREVIEW_CHUNK_BYTES, size - offset));
      let n = 0;
      while (n < buf.length) {
        const count = readSync(fd, buf, n, buf.length - n, offset + n);
        if (!count) throw changed();
        n += count;
      }
      if (fileVersion(fstatSync(fd, { bigint: true })) !== version) throw changed();
      return { offset, size, version, data: buf.toString("base64") };
    } finally { closeSync(fd); }
  }

  async write(r: WsRoot, rel: string, content: string, baseHash?: string): Promise<{ hash: string }> {
    const dir = this.root(r);
    if (typeof content !== "string") throw err("bad_request", "content must be a string");
    if (Buffer.byteLength(content) > MAX_FILE) throw err("too_large", `内容超过 ${MAX_FILE / 1024} KB`);
    if (typeof rel === "string" && hasGitSegment(rel)) throw err("forbidden", "不能写入 .git");
    const { abs, exists } = this.resolve(dir, rel);
    // A git dir write (config, hooks) is code execution on the user's next git command. Check the whole realpath,
    // not just the part under root (a root can itself be in .git), plus the repo's real git dirs (--separate-git-dir).
    if (hasGitSegment(abs)) throw err("forbidden", "不能写入 .git");
    // Ask from the target's own directory: inside a (possibly nested, separate) git dir git reports that dir.
    for (const g of await this.gitDirs(dirname(abs))) if (isAncestorOrSelf(g, abs)) throw err("forbidden", "不能写入 git 目录");
    // Inside $HARELAY_HOME only a registered bot's home is writable (a bot root, or a project registered inside one).
    if (isAncestorOrSelf(this.realHome, abs)) {
      const id = botHomeId(this.realHome, abs);
      if (!(id && this.o.registry.bots().some((b) => b.id === id) && isWithin(join(this.realHome, "bots", id), abs))) throw err("forbidden", "不能写入 harelay 的数据目录");
    }
    if (exists) {
      if (!statSync(abs).isFile()) throw err("bad_request", "不是文件");
      if (baseHash !== undefined && sha(readFileSync(abs)) !== baseHash) throw err("conflict", "文件在别处被改过");
    }
    writeFileSync(abs, content);
    return { hash: sha(content) };
  }

  async gitStatus(r: WsRoot): Promise<{ branch?: string; entries: GitEntry[]; truncated: boolean }> {
    return this.statusAt(this.root(r));
  }

  private async statusAt(dir: string) {
    const prefix = await this.repoPrefix(dir);
    const { out, capped } = await git(dir, ["status", "--porcelain=v1", "-z", "-b", "--untracked-files=all", "--", "."]);
    const parts = out.split("\0");
    if (capped) parts.pop(); // cut mid-entry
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
    return { branch, entries: entries.slice(0, MAX_ENTRIES), truncated: capped || entries.length > MAX_ENTRIES };
  }

  async hasCommit(root: WsRoot, commit: string) {
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)) return false;
    return git(this.root(root), ["cat-file", "-e", commit + "^{commit}"], {cap:256}).then(() => true, () => false);
  }

  async transferWorktree(projectId: string, id: string, commit: string) {
    const dir = this.root({project:projectId});
    const prefix = await this.repoPrefix(dir);
    const base = join(dirname(this.realHome), ".harelay-worktrees", sha(this.realHome).slice(0,16));
    mkdirSync(base,{recursive:true,mode:0o700});
    const dest = join(base,id);
    if (lexists(dest)) {
      const common = (cwd: string) => git(cwd,["rev-parse","--path-format=absolute","--git-common-dir"]).then(r => r.out.trim());
      if (await commitAt(dest) !== commit || await common(dest) !== await common(dir))
        throw err("conflict","已有转交工作目录与目标版本不匹配");
    } else {
      await git(dir,["worktree","add","--detach",dest,commit]);
    }
    return join(dest,prefix);
  }

  async handoffGit(cwd: string) {
    const status = await this.statusAt(cwd);
    const commit = await commitAt(cwd);
    const commits = await git(cwd, ["log","-4","--format=%h %s","--","."], {cap:4096}).catch(() => null);
    const text = [`工作区改动（${status.branch ?? "HEAD"}）`, ...status.entries.slice(0,40).map(e => e.status + " " + (e.path.length > 360 ? e.path.slice(0,360) + "…" : e.path)),
      ...(!status.entries.length ? ["工作区干净"] : []), ...(status.entries.length > 40 ? ["…"] : []),
      "", "目录最近的提交", commits?.out.trim() || "暂无"].join("\n");
    return {text,commit,dirty:status.entries.length > 0};
  }

  async gitDiff(r: WsRoot, rel?: string): Promise<{ diff: string; truncated: boolean }> {
    const dir = this.root(r);
    await this.repoPrefix(dir); // throws not_git
    const args = ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--relative"];
    const cap = { cap: MAX_DIFF }; // bytes, not UTF-16 units: the frame limit is in bytes
    let r2: { out: string; capped: boolean };
    if (rel !== undefined) {
      const { abs, exists } = this.resolve(dir, rel, true);
      const relPath = relative(dir, abs) || ".";
      const tracked = exists && (await git(dir, ["ls-files", "--", relPath])).out.trim() !== "";
      if (exists && !tracked) {
        if (statSync(abs).size > MAX_FILE) throw err("too_large", `文件超过 ${MAX_FILE / 1024} KB`);
        r2 = await git(dir, ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--no-index", "--", "/dev/null", relPath], { ok: [0, 1], ...cap });
      } else r2 = await git(dir, [...args, await this.base(dir), "--", relPath], cap);
    } else {
      r2 = await git(dir, [...args, await this.base(dir)], cap);
    }
    return { diff: r2.out, truncated: r2.capped };
  }

  /** Path of root inside its repo ("" or "sub/dir/"); not_git when root is not in a work tree. */
  private async repoPrefix(dir: string): Promise<string> {
    try { return (await git(dir, ["rev-parse", "--show-prefix"])).out.replace(/\n$/, ""); }
    catch { throw err("not_git", "不是 git 仓库"); }
  }

  /** HEAD, or the empty tree when there are no commits (hashed by git: sha1 and sha256 repos differ). */
  private async base(dir: string): Promise<string> {
    try { await git(dir, ["rev-parse", "--verify", "-q", "HEAD"]); return "HEAD"; }
    catch { return (await git(dir, ["hash-object", "-t", "tree", "/dev/null"])).out.trim(); }
  }

  /** Realpaths of the repo's git dir and common dir; [] when root isn't in (or is not itself) a git dir. */
  private async gitDirs(dir: string): Promise<string[]> {
    let out: string;
    try { ({ out } = await git(dir, ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"])); } catch { return []; }
    return out.split("\n").filter(Boolean).map((p) => real(p) ?? p);
  }
}

/**
 * git with an argv array (no shell), fsmonitor off, 10 s timeout. Pathspecs are literal so ":(top)…" / ":/…"
 * can't widen a subdirectory root to the whole repo. Stdout stops at `cap` bytes (git is killed, capped = true).
 */
async function git(dir: string, args: string[], o: { ok?: number[]; cap?: number } = {}): Promise<{ out: string; capped: boolean }> {
  const { ok = [0], cap = GIT_OUT_CAP } = o;
  const p = Bun.spawn(["git", "-c", "core.fsmonitor=false", "-c", "core.quotepath=off", "-C", dir, ...args], {
    stdout: "pipe", stderr: "pipe", stdin: "ignore",
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", GIT_LITERAL_PATHSPECS: "1" },
  });
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; p.kill("SIGKILL"); }, GIT_TIMEOUT_MS);
  const errText = new Response(p.stderr).text();
  const chunks: Uint8Array[] = [];
  let n = 0, capped = false;
  for await (const c of p.stdout) {
    chunks.push(c);
    n += c.length;
    if (n > cap) { capped = true; p.kill("SIGKILL"); break; }
  }
  const [code, e] = await Promise.all([p.exited, errText]);
  clearTimeout(timer);
  if (timedOut) throw new HarelayError("internal", `git ${args[0]} 超时`);
  if (!capped && !ok.includes(code)) throw new HarelayError("internal", `git ${args[0]} failed: ${e.trim().slice(0, 200)}`);
  return { out: Buffer.concat(chunks).subarray(0, cap).toString("utf8"), capped };
}
