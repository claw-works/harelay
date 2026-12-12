import { lstatSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/**
 * realpathSync that refuses FIFOs, sockets and devices (throws): Bun's realpath opens the path, which blocks
 * forever on a FIFO. stat follows symlinks without opening, so a link to an outside FIFO is caught too.
 */
export function realpathPlain(p: string): string {
  const st = statSync(p);
  if (!st.isFile() && !st.isDirectory()) throw new Error(`不支持的文件类型: ${p}`);
  return realpathSync(p);
}

/** Some segment is `.git` (case-insensitive: case-insensitive filesystems). */
export const hasGitSegment = (p: string) => p.split(sep).some((s) => s.toLowerCase() === ".git");

const outside = (rel: string) => rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel);

/** child is strictly inside parent. */
export function isWithin(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel !== "" && !outside(rel);
}

/** a is b, or a contains b. */
export function isAncestorOrSelf(a: string, b: string): boolean {
  return !outside(relative(a, b));
}

/** The bot id when p is `<home>/bots/<id>` or inside it. */
export function botHomeId(home: string, p: string): string | undefined {
  const bots = join(home, "bots");
  return isWithin(bots, p) ? relative(bots, p).split(sep)[0] : undefined;
}

/**
 * Session cwd / project path rule (all paths already realpath'd): p must not be root, an ancestor of it,
 * or inside it, unless allowInside accepts p.
 */
export function clashesWithHome(root: string, p: string, allowInside?: (p: string) => boolean): boolean {
  if (isAncestorOrSelf(p, root)) return true;
  return isWithin(root, p) && !allowInside?.(p);
}

/**
 * Realpath of p's nearest existing ancestor with the rest re-appended, so a symlink on the way can't point outside.
 * lstat, not exists: a dangling symlink exists too, and writing through it creates its (maybe outside) target.
 * null when an existing path can't be resolved (dangling link, loop): callers treat that as outside.
 */
function realOrNull(p: string): string | null {
  let base = p, rest = "";
  for (;;) {
    try { lstatSync(base); break; } catch { /* missing: go up */ }
    if (dirname(base) === base) return null;
    rest = rest ? join(basename(base), rest) : basename(base);
    base = dirname(base);
  }
  try { return join(realpathSync(base), rest); } catch { return null; }
}

/** Segments that configure git or a harness: writing there is as good as running a command. */
const CONFIG_DIRS = new Set([".git", ".pi", ".claude", ".kiro", ".codex", ".amazonq"]);

/**
 * For approval kinds: true when there is at least one path and every one (relative ones against dir) is inside dir
 * and is not git/harness config (.git, .claude, .kiro, .codex, .amazonq, .mcp.json; any case). Any ".." is outside: the OS
 * resolves a symlink before it, a lexical check doesn't. A leading "~" is outside: harnesses expand it to $HOME.
 */
export function insideProject(dir: string, paths: unknown[]): boolean {
  const root = realOrNull(dir);
  if (!root || !paths.length) return false;
  return paths.every((p) => {
    if (typeof p !== "string" || !p || p.startsWith("~") || p.split(/[\\/]/).includes("..")) return false;
    const real = realOrNull(resolve(dir, p));
    if (!real || !isAncestorOrSelf(root, real)) return false;
    const segs = relative(root, real).toLowerCase().split(sep);
    return !segs.some((s) => CONFIG_DIRS.has(s)) && segs.at(-1) !== ".mcp.json";
  });
}
