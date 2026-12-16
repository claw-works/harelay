import type { LibraryKind, Bot, Project, SessionState, WsRoot } from "@harelay/protocol";
import type { SessionView } from "./store";

export type Group = "needs" | "running" | "idle";
export const groupOf = (state: SessionState): Group =>
  state === "waiting_approval" ? "needs" : state === "running" ? "running" : "idle";

export function filterSessions(
  sessions: SessionView[],
  o: { projectId?: string | null; search?: string; projects: Project[]; bots: Bot[] },
): SessionView[] {
  const q = (o.search ?? "").trim().toLowerCase();
  const name = <T extends { id: string; name: string }>(list: T[], id?: string) => list.find((x) => x.id === id)?.name ?? "";
  return sessions
    .filter((s) => !o.projectId || s.projectId === o.projectId)
    .filter((s) => !q || [s.title, name(o.projects, s.projectId), name(o.bots, s.botId)].some((t) => t.toLowerCase().includes(q)))
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

export interface SideGroups { needs: SessionView[]; running: SessionView[]; byProject: Record<string, SessionView[]>; other: SessionView[] }
/**
 * Sessions waiting for the user or running stay on top whatever their project; idle ones go under their project and the
 * rest (bot homes, plain or removed-project directories) under 其它目录. A bot's main chat is opened from its bot row.
 */
export function sideGroups(sessions: SessionView[], projects: Project[], bots: Bot[]): SideGroups {
  const ids = new Set(projects.map((p) => p.id));
  const mains = new Set(bots.flatMap((b) => (b.mainSessionId ? [b.mainSessionId] : [])));
  const g: SideGroups = { needs: [], running: [], byProject: {}, other: [] };
  for (const s of sessions) {
    const k = groupOf(s.state);
    if (k !== "idle") g[k].push(s);
    else if (s.projectId && ids.has(s.projectId)) (g.byProject[s.projectId] ??= []).push(s);
    else if (!mains.has(s.sid)) g.other.push(s);
  }
  return g;
}

export const libraryNames = { upload: "用户上传", output: "产出物" } as const;
export type LibraryTab = { kind: "library"; agentId: string; category: LibraryKind; folder: string; fileId?: string };
export type Tab =
  | LibraryTab
  | { kind: "session"; agentId: string; sid: string }
  | { kind: "file"; agentId: string; root: WsRoot; path: string }
  | { kind: "diff"; agentId: string; root: WsRoot; path?: string };
export interface Tabs { tabs: Tab[]; active: number }

export const rootKey = (r: WsRoot) => ("project" in r ? `p:${r.project}` : `b:${r.bot}`);
export function tabKey(t: Tab): string {
  if (t.kind === "library") return `library/${t.agentId}/${t.category}`;
  if (t.kind === "session") return `s/${t.agentId}/${t.sid}`;
  return `${t.kind === "file" ? "f" : "d"}/${t.agentId}/${rootKey(t.root)}/${t.path ?? ""}`;
}
const sameTab = (a: Tab, b: Tab) => tabKey(a) === tabKey(b);

export function openTab(tabs: Tab[], t: Tab): Tabs {
  const i = tabs.findIndex((x) => sameTab(x, t));
  return i >= 0 ? { tabs, active: i } : { tabs: [...tabs, t], active: tabs.length };
}

/** Opens `t` in place of the active tab (activating it instead if it is already open). */
export function replaceTab(tabs: Tab[], active: number, t: Tab): Tabs {
  const i = tabs.findIndex((x) => sameTab(x, t));
  if (i >= 0) return { tabs, active: i };
  if (active < 0 || active >= tabs.length) return openTab(tabs, t);
  return { tabs: tabs.map((x, n) => (n === active ? t : x)), active };
}

/** Closing the active tab activates its right neighbour, else the left one; -1 when none are left. */
export function closeTab(tabs: Tab[], active: number, index: number): Tabs {
  if (index < 0 || index >= tabs.length) return { tabs, active };
  const next = tabs.filter((_, i) => i !== index);
  if (index < active) return { tabs: next, active: active - 1 };
  if (index > active) return { tabs: next, active };
  return { tabs: next, active: Math.min(index, next.length - 1) };
}

/** Drops tabs failing `keep`; the active tab stays active if kept, else its nearest survivor to the right, else the left. */
export function keepTabs(tabs: Tab[], active: number, keep: (t: Tab) => boolean): Tabs {
  const next = tabs.filter(keep);
  if (next.length === tabs.length) return { tabs, active };
  const kept = tabs.slice(0, Math.max(active, 0)).filter(keep).length; // survivors before the active tab
  return { tabs: next, active: next.length ? Math.min(kept, next.length - 1) : -1 };
}

export function relativeTime(ms: number, now = Date.now()): string {
  const s = Math.max(0, (now - ms) / 1000);
  if (s < 60) return "刚刚";
  if (s < 3600) return `${Math.floor(s / 60)}分`;
  if (s < 86400) return `${Math.floor(s / 3600)}时`;
  if (s < 7 * 86400) return `${Math.floor(s / 86400)}天`;
  return `${Math.floor(s / (7 * 86400))}周`;
}

type Keys = { key: string; code: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean };
const ALT_CODES: Record<string, "search" | "new" | "close"> = { KeyK: "search", KeyN: "new", KeyW: "close" };

/**
 * ⌘/Ctrl + K, N, W, 1–9, and Alt/Option + the same keys (the browser keeps ⌘N, ⌘W, ⌘1–9); Option changes `key` on
 * macOS, so Alt is matched on `code`. `ctrlIsText`: Ctrl edits text here (macOS, focus in a field), so only ⌘ and
 * Option count. `tab` is the 0-based tab index (⌘1 is 0).
 */
export function shortcut(e: Keys, ctrlIsText = false): "search" | "new" | "close" | { tab: number } | null {
  if (e.shiftKey) return null;
  if (e.altKey && !e.metaKey && !e.ctrlKey) {
    const d = /^Digit([1-9])$/.exec(e.code);
    return d ? { tab: Number(d[1]) - 1 } : ALT_CODES[e.code] ?? null;
  }
  if (e.altKey || !(e.metaKey || (e.ctrlKey && !ctrlIsText))) return null;
  const k = e.key.toLowerCase();
  if (k === "k") return "search";
  if (k === "n") return "new";
  if (k === "w") return "close";
  return /^[1-9]$/.test(k) ? { tab: Number(k) - 1 } : null;
}

/** Enter sends and Shift+Enter breaks the line with `enterToSend` (desktop), else Ctrl/⌘+Enter sends (phone); never mid-IME (Safari reports keyCode 229). */
export function shouldSend(e: { key: string; shiftKey: boolean; ctrlKey: boolean; metaKey: boolean; isComposing: boolean; keyCode: number }, enterToSend: boolean): boolean {
  if (e.key !== "Enter" || e.isComposing || e.keyCode === 229) return false;
  return enterToSend ? !e.shiftKey : e.metaKey || e.ctrlKey;
}

/** Which directory the right pane shows: the filtered project, else the active file/diff tab's root, else the active session's project, else its bot home. */
export function workspaceRoot(o: { projectFilter: string | null; tab?: Tab; session?: { projectId?: string; botId?: string } }): WsRoot | null {
  if (o.tab?.kind === "library") return null;
  if (o.projectFilter) return { project: o.projectFilter };
  if (o.tab && o.tab.kind !== "session") return o.tab.root;
  if (o.session?.projectId) return { project: o.session.projectId };
  if (o.session?.botId) return { bot: o.session.botId };
  return null;
}

const LANG: Record<string, string> = {
  js: "javascript", mjs: "javascript", cjs: "javascript", jsx: "javascript", ts: "typescript", tsx: "typescript", mts: "typescript",
  json: "json", py: "python", sh: "bash", bash: "bash", zsh: "bash", css: "css", html: "xml", xml: "xml", svg: "xml",
  md: "markdown", markdown: "markdown", yml: "yaml", yaml: "yaml", toml: "ini", ini: "ini", go: "go", rs: "rust", java: "java", kt: "kotlin",
  sql: "sql", diff: "diff", patch: "diff", c: "c", h: "c", cpp: "cpp", rb: "ruby", swift: "swift",
};
/** The highlight.js language for a path, by extension (or the Dockerfile name). */
export function langOf(path: string): string | undefined {
  const name = path.split("/").pop() ?? "";
  if (name === "Dockerfile") return "dockerfile";
  return LANG[name.includes(".") ? name.split(".").pop()!.toLowerCase() : ""];
}

export type DiffLine = { kind: "add" | "del" | "hunk" | "meta" | "ctx"; text: string };
const META = ["+++", "---", "diff ", "index ", "new file", "deleted file"];
export function parseDiff(diff: string): DiffLine[] {
  return diff.split("\n").map((text): DiffLine => {
    if (META.some((m) => text.startsWith(m))) return { kind: "meta", text };
    if (text.startsWith("@@")) return { kind: "hunk", text };
    if (text.startsWith("+")) return { kind: "add", text };
    if (text.startsWith("-")) return { kind: "del", text };
    return { kind: "ctx", text };
  });
}

/** Files hidden unless "显示隐藏文件" is on. */
export const HIDDEN = new Set([".git", "node_modules", "dist", ".DS_Store"]);
export const isHidden = (name: string) => HIDDEN.has(name) || name.startsWith(".");

/**
 * Runs `tick` now, then `delayMs` after each run ends, never two at once. While `doc` is hidden runs are skipped and
 * resume at once when it shows again. Stops when `tick` resolves false or the returned function is called.
 */
export function poll(tick: () => Promise<boolean>, delayMs: number, doc: EventTarget & { visibilityState: string }): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined, busy = false, done = false;
  const run = async () => {
    timer = undefined;
    if (done || busy || doc.visibilityState !== "visible") return;
    busy = true;
    let more = true;
    try { more = await tick(); } catch { /* keep polling */ } finally { busy = false; }
    if (!more) stop();
    else if (!done && timer === undefined) timer = setTimeout(run, delayMs);
  };
  const onVis = () => { if (timer === undefined) void run(); };
  const stop = () => { done = true; clearTimeout(timer); doc.removeEventListener("visibilitychange", onVis); };
  doc.addEventListener("visibilitychange", onVis);
  void run();
  return stop;
}

/**
 * Whether opening a tab may replace the active one: never one with unsaved edits, and from the workspace pane only
 * a file or diff tab (a chat tab is kept).
 */
export const mayReplace = (active: Tab | undefined, activeDirty: boolean, fromPanel: boolean) =>
  !!active && active.kind !== "library" && !activeDirty && (!fromPanel || active.kind !== "session");

/** Changes only when files appear or vanish in git status (added, untracked, deleted), not on edits. */
export const treeChurn = (entries: { path: string; status: string }[]) =>
  entries.filter((e) => e.status === "??" || e.status === "A" || e.status === "D").map((e) => e.path).sort().join("\n");
