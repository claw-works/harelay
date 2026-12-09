import { signal } from "@preact/signals";
import { useEffect } from "preact/hooks";
import type { GitEntry, WsRoot } from "@harelay/protocol";
import { getNet, store } from "../../../app";
import { mayReplace, poll, rootKey, tabKey, type Tab } from "../../../lib/desktop";
import { RequestError } from "../../../lib/net";
import type { AgentView } from "../../../lib/store";

export const wsTab = signal<"files" | "changes">("files");
export const showHidden = signal(false);

const OPEN_KEY = "harelay.rightOpen";
export const rightOpen = signal(localStorage.getItem(OPEN_KEY) === "1");
export function setRightOpen(on: boolean) { rightOpen.value = on; localStorage.setItem(OPEN_KEY, on ? "1" : "0"); }

const WIDTH_KEY = "harelay.rightWidth";
const clampWidth = (w: number) => Math.min(600, Math.max(240, Math.round(w)));
export const rightWidth = signal(clampWidth(Number(localStorage.getItem(WIDTH_KEY)) || 300));
export function setRightWidth(w: number, save = true) {
  rightWidth.value = clampWidth(w);
  if (save) localStorage.setItem(WIDTH_KEY, String(rightWidth.value));
}

/** Expanded directories, as `${agentId}/${rootKey}:${dirPath}`. */
export const expanded = signal(new Set<string>());
/** Bumped by the files tab's refresh button; the tree reloads what it shows. */
export const treeEpoch = signal(0);

export interface GitState { branch?: string; entries: GitEntry[]; truncated?: boolean; notGit?: boolean; error?: string; at: number }
/** By `gitKey`. */
export const gitState = signal(new Map<string, GitState>());
export const gitKey = (agentId: string, root: WsRoot) => `${agentId}/${rootKey(root)}`;

/** Fetches git status once; false (stop polling) when the root is not a git repo. */
export async function refreshGit(agentId: string, root: WsRoot): Promise<boolean> {
  const k = gitKey(agentId, root);
  let next: GitState;
  try {
    const r = await getNet().gitStatus(agentId, root);
    next = { branch: r.branch, entries: r.entries, truncated: r.truncated, at: Date.now() };
  } catch (e) {
    if (e instanceof RequestError && e.code === "not_git") next = { entries: [], notGit: true, at: Date.now() };
    else next = { ...(gitState.peek().get(k) ?? { entries: [] }), error: e instanceof Error ? e.message : String(e), at: Date.now() };
  }
  gitState.value = new Map(gitState.peek()).set(k, next);
  return !next.notGit;
}

/**
 * Polls git status for the shown root once the computer is `ready`: every 5 s while one of its sessions runs, else
 * every 30 s; mount it only while the pane is open.
 */
export function useGitPolling(agentId: string, root: WsRoot | null, running: boolean, ready: boolean) {
  const rk = root ? rootKey(root) : null;
  useEffect(() => {
    if (!root || !ready) return;
    return poll(() => refreshGit(agentId, root), running ? 5000 : 30_000, document);
  }, [agentId, rk, running, ready]);
}

export const rootName = (a: AgentView | undefined, root: WsRoot) =>
  "project" in root ? a?.projects.find((p) => p.id === root.project)?.name ?? "项目" : a?.bots.find((b) => b.id === root.bot)?.name ?? "Bot";

// unsaved edits of file tabs, by tabKey; module-level so switching tabs keeps them
export interface Draft { text: string; baseHash: string; orig: string }
export const drafts = new Map<string, Draft>();
const dirty = signal(new Set<string>());
/** Whether a file tab has unsaved changes (subscribes the caller). */
export const isDirty = (key: string) => dirty.value.has(key);
export function setDirty(key: string, on: boolean) {
  if (dirty.peek().has(key) === on) return;
  const s = new Set(dirty.peek());
  if (on) s.add(key); else s.delete(key);
  dirty.value = s;
}
export function discardDraft(key: string) { drafts.delete(key); setDirty(key, false); }
/** Drops the drafts of the computer's file tabs that are no longer open (closed by pruning). */
export function pruneDrafts(agentId: string, open: Set<string>) {
  for (const k of [...drafts.keys(), ...dirty.peek()]) if (k.startsWith(`f/${agentId}/`) && !open.has(k)) discardDraft(k);
}
addEventListener("beforeunload", (e) => { if (dirty.peek().size) e.preventDefault(); });

const DISCARD = "放弃未保存的修改？";
export const confirmDiscard = (key: string) => !dirty.peek().has(key) || confirm(DISCARD);

/** Closes a tab, asking first when it has unsaved changes. */
export function closeTabSafely(index: number) {
  const t = store.openTabs.peek()[index];
  if (!t) return;
  const k = tabKey(t);
  if (!confirmDiscard(k)) return;
  discardDraft(k);
  store.closeTab(index);
}

/** Opens a tab in place of the active one when `mayReplace` allows (`fromPanel`: a file or diff from the workspace pane), else in a new one. */
export function openHere(t: Tab, fromPanel = false) {
  const tabs = store.openTabs.peek(), cur = tabs[store.activeTab.peek()];
  const here = mayReplace(cur, !!cur && dirty.peek().has(tabKey(cur)), fromPanel);
  // the replaced tab goes away (unless `t` is open already and just gets activated): so does its unchanged draft
  if (here && cur && !tabs.some((x) => tabKey(x) === tabKey(t))) discardDraft(tabKey(cur));
  store.openTab(t, here);
}
