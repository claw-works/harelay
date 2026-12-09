import { realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";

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
