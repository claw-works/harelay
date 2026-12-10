import { signal } from "@preact/signals";
import type { Bot, Project } from "@harelay/protocol";
import { store } from "../../app";
import { sessionKey, type AgentView, type SessionView } from "../../lib/store";
import { navigate } from "../../router";
import { openHere } from "./workspace/state";

const mq = matchMedia("(min-width: 1024px)");
/** True while the window is wide enough for the desktop layout. */
export const wide = signal(mq.matches);
mq.addEventListener("change", (e) => { wide.value = e.matches; });

export type DialogReq =
  | { kind: "new"; target?: string } // target: "p:<projectId>" or "b:<botId>" to preselect
  | { kind: "resume"; agentId: string; project: Project }
  | { kind: "project" }
  | { kind: "bot"; bot?: Bot }
  /** One text field (and optional colour swatches); `onSubmit` throws to keep the dialog open with the error. */
  | { kind: "text"; title: string; label: string; value: string; color?: string; placeholder?: string; maxLength?: number; onSubmit: (value: string, color?: string) => Promise<void> };
export const dialog = signal<DialogReq | null>(null);

/** Opens a session tab: in place of the active one unless `newTab` (or the active one has unsaved edits); on a phone, its page. */
export function openSession(agentId: string, sid: string, newTab = false) {
  if (!wide.value) navigate(`/s/${encodeURIComponent(agentId)}/${encodeURIComponent(sid)}`);
  else if (newTab) store.openTab({ kind: "session", agentId, sid });
  else openHere({ kind: "session", agentId, sid });
}

// Session lists read through these: they re-render when a listed field changes, not on every streamed event.
const sessions = () => { void store.sessionsListKey.value; return store.sessions.peek(); };
export const listedSession = (agentId: string, sid: string): SessionView | undefined => sessions()[sessionKey(agentId, sid)];

/** The computer's listed sessions: those in its index, plus ones started since (archived ones end up dead and absent). */
export function agentSessions(a: AgentView): SessionView[] {
  const listed = new Set(a.live.map((l) => l.sid));
  return Object.values(sessions()).filter((s) => s.agentId === a.id && (listed.has(s.sid) || s.state !== "dead"));
}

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
