import { signal } from "@preact/signals";
import type { Bot, Project } from "@harelay/protocol";
import { store } from "../../app";
import { sessionKey, type AgentView, type SessionView } from "../../lib/store";
import { navigate, path } from "../../router";
import { openHere } from "./workspace/state";

const mq = matchMedia("(min-width: 1024px)");
/** True while the window is wide enough for the desktop layout. */
export const wide = signal(mq.matches);
mq.addEventListener("change", (e) => { wide.value = e.matches; });

export type DialogReq =
  | { kind: "worker-details"; agentId: string }
  | { kind: "library"; agentId?: string; project?: string }
  | { kind: "new"; agentId?: string; target?: string } // target: "p:<projectId>" or "b:<botId>" to preselect
  | { kind: "resume"; agentId: string; project: Project }
  | { kind: "project"; agentId?: string }
  | { kind: "task"; agentId: string; id: string; rename: boolean }
  | { kind: "bot"; agentId?: string; bot?: Bot }
  /** One text field (and optional colour swatches); `onSubmit` throws to keep the dialog open with the error. */
  | { kind: "text"; title: string; label: string; value: string; color?: string; placeholder?: string; maxLength?: number; onSubmit: (value: string, color?: string) => Promise<void> };
export const dialog = signal<DialogReq | null>(null);

/** Opens a session tab: in place of the active one unless `newTab` (or the active one has unsaved edits); on a phone, its page. */
export function openSession(agentId: string, sid: string, newTab = false) {
  if (store.activeAgentId.peek() !== agentId) store.setActiveAgent(agentId);
  if (!wide.value) navigate(`/s/${encodeURIComponent(agentId)}/${encodeURIComponent(sid)}`, false, path.peek() === "/all" ? { fromAll: true } : null);
  else if (newTab) store.openTab({ kind: "session", agentId, sid });
  else openHere({ kind: "session", agentId, sid });
}

// Session lists read through these: they re-render when a listed field changes, not on every streamed event.
const sessions = () => { void store.sessionsListKey.value; return store.sessions.peek(); };
export const listedSession = (agentId: string, sid: string): SessionView | undefined => sessions()[sessionKey(agentId, sid)];

/** Sessions in the given machines' indexes, plus ones started since (archived ones end up dead and absent). */
export function workspaceSessions(agents: AgentView[]): SessionView[] {
  const listed = new Map(agents.map(a => [a.id, new Set(a.live.map(l => l.sid))]));
  return Object.values(sessions()).filter(s => {
    const ids = listed.get(s.agentId);
    return ids && (ids.has(s.sid) || s.state !== "dead");
  });
}
export const agentSessions = (a: AgentView) => workspaceSessions([a]);

/** Opens the pairing page for a pasted `…/pair#…` link; false when it is not one. */
export function openPairLink(link: string): boolean {
  try {
    const u = new URL(link.trim());
    if (u.pathname.endsWith("/pair") && u.hash.length > 1) { navigate(`/pair${u.hash}`); return true; }
  } catch { /* fall through */ }
  return false;
}

const nav = navigator as Navigator & { userAgentData?: { platform: string } };
export const IS_MAC = /mac|iphone|ipad/i.test(nav.userAgentData?.platform ?? navigator.platform);
/** Shortcut hint: ⌘K / Ctrl K, or with `alt` ⌥N / Alt N (the browser keeps ⌘N, ⌘W, ⌘1–9 and Ctrl+N/W/T). */
export const kbd = (key: string, alt = false) => (IS_MAC ? `${alt ? "⌥" : "⌘"}${key}` : `${alt ? "Alt" : "Ctrl"} ${key}`);

export const PALETTE = ["#4f8cff", "#e5484d", "#30a46c", "#f5a524", "#8e4ec6", "#12a594", "#e93d82", "#ff7a3d"];
