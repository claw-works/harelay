import { computed, signal } from "@preact/signals-core";
import type {
  AgentToPhone, ApprovalLevel, Bot, ControlOwner, TerminalWait, DeviceId, Index, LiveSession, PendingApproval, RelayStatus, SeqEvent, SessionInfo, SessionState, WsRoot,
} from "@harelay/protocol";
import { closeTab, keepTabs, openTab, replaceTab, rootKey, tabKey, type LibraryTab, type Tab, type Tabs } from "./desktop";
import type { SavedAgent } from "./storage";

export interface AgentView extends SavedAgent {
  relayStatus: RelayStatus;
  /** The agent answered recently (relay online is not enough: the computer may be off). */
  reachable: boolean;
  diagnostics?: Extract<AgentToPhone, {t:"agent_info"}>["diagnostics"];
  push?: Extract<AgentToPhone, {t:"agent_info"}>["push"];
  workerQueue?: boolean;
  libraryLimit?: number;
  libraryFolders?: boolean;
  automations?: boolean;
  tasks?: Index["tasks"];
  results?: Index["results"];
  historySearch?: boolean;
  handoff?: boolean;
  groupsEnabled?: boolean;
  groups?: Index["groups"];
  transfers?: boolean;
  transferNewSession?: boolean;
  harnesses: string[];
  live: LiveSession[];
  /** Registered projects and bots from the agent's index. */
  projects: Index["projects"];
  bots: Bot[];
  /** False while showing only the cached index (not yet refreshed from the agent). */
  confirmed: boolean;
  indexTag?: string;
  /** Recent working directories (list_projects), for the new-session picker. */
  dirs: { path: string; lastUsed?: number }[];
  /** Keyed by historyKey(harness, cwd). */
  history: Record<string, SessionInfo[]>;
}

export interface SessionView {
  automation?: true;
  agentId: DeviceId;
  sid: string;
  harness: string;
  cwd: string;
  state: SessionState;
  title: string;
  projectId?: string;
  botId?: string;
  resumeId?: string;
  /** "" or missing: the harness default. */
  model?: string; effort?: string;
  approval?: ApprovalLevel;
  updatedAt: number;
  /** The agent's buffer `events`/`lastSeq` belong to; seq numbers restart under a new epoch (agent restart). */
  epoch: string;
  transcriptStatus: "loading" | "ready" | "error";
  events: SeqEvent[];
  lastSeq: number;
  pending: PendingApproval[];
  /** Another process (a terminal Claude) drives this session: harelay only shows its transcript until "接管". */
  readOnly?: ControlOwner;
  /** Harelay holds the session's control lease (it took it over); "交还" gives it back. */
  leased?: boolean;
  /** Harelay holds the lease only for web turns while the terminal's subagents run; it hands back after them. */
  interjecting?: boolean;
  /** A message sent here waits for the terminal's running turn to end; harelay takes over then. */
  waitingForTerminal?: TerminalWait;
}

export const MAX_EVENTS = 160;
const MAX_EVENT_BYTES = 512 * 1024;
const eventSizes = new WeakMap<SeqEvent, number>();
const encoder = new TextEncoder();

/** Bound big tool results as well as runs of tiny streaming deltas. */
export function recentEvents(events: SeqEvent[], count = MAX_EVENTS, maxBytes = MAX_EVENT_BYTES): SeqEvent[] {
  let start = events.length;
  let bytes = 0;
  while (start > 0 && events.length - start < count) {
    const event = events[start - 1];
    let size = eventSizes.get(event);
    if (size === undefined) {
      size = encoder.encode(JSON.stringify(event)).length;
      eventSizes.set(event, size);
    }
    if (bytes + size > maxBytes) break;
    bytes += size;
    start--;
  }
  return start ? events.slice(start) : events;
}
export const historyKey = (harness: string, cwd: string) => `${harness}\u0000${cwd}`;
export const sessionKey = (agentId: string, sid: string) => `${agentId}/${sid}`;

export const DEFAULT_TITLE = "新会话";
/** Requests can go out: the relay is up and the computer answered; one sent before that fails at once. */
export const agentReady = (a: Pick<AgentView, "relayStatus" | "reachable"> | undefined) => !!a && a.relayStatus === "online" && a.reachable;
export const baseName = (p: string) => p.split("/").filter(Boolean).pop() ?? p;
/** The session's title, or its directory while it is still an untouched new session. */
// A bot home's directory name is an opaque id, so untitled bot-home sessions keep the default title.
export const sessionTitle = (s: SessionView) =>
  s.title && !(s.title === DEFAULT_TITLE && s.events.length === 0) ? s.title : s.botId && !s.projectId ? DEFAULT_TITLE : baseName(s.cwd);

type AgentInfo = Extract<AgentToPhone, { t: "agent_info" }>;
type EventMsg = Extract<AgentToPhone, { t: "event" }>;
type SyncReply = Extract<AgentToPhone, { t: "sync_reply" }>;

function reduce(s: SessionView, evs: SeqEvent[]): SessionView {
  if (!evs.length) return s;
  let state = s.state;
  let pending = s.pending;
  for (const { ev } of evs) {
    if (ev.k === "session_state") state = ev.state;
    else if (ev.k === "approval_request") pending = [...pending, { approvalId: ev.approvalId, tool: ev.tool, input: ev.input, reason: ev.reason, kind: ev.kind, key: ev.key }];
    else if (ev.k === "approval_resolved") pending = pending.filter((p) => p.approvalId !== ev.approvalId);
    else if (ev.k === "turn_end") pending = [];
    if (state === "dead") pending = [];
  }
  return { ...s, state, pending, events: recentEvents([...s.events, ...evs]), lastSeq: evs[evs.length - 1].seq };
}

const str = (v: unknown): v is string => typeof v === "string";
function cachedRoot(r: any): WsRoot | null {
  if (str(r?.project)) return { project: r.project };
  if (str(r?.bot)) return { bot: r.bot };
  return null;
}
/** A cached tab rebuilt field by field, or null when malformed. */
function cachedTab(agentId: string, t: any): Tab | null {
  if (t?.kind === "session") return str(t.sid) ? { kind: "session", agentId, sid: t.sid } : null;
  if (t?.kind === "library" && (t.category === "upload" || t.category === "output") && str(t.folder))
    return {kind:"library",agentId,category:t.category,folder:t.folder,...(str(t.fileId) && {fileId:t.fileId})};
  const root = cachedRoot(t?.root);
  if (!root) return null;
  if (t.kind === "file") return str(t.path) ? { kind: "file", agentId, root, path: t.path } : null;
  if (t.kind === "diff") return t.path === undefined ? { kind: "diff", agentId, root } : str(t.path) ? { kind: "diff", agentId, root, path: t.path } : null;
  return null;
}

export function createStore() {
  const agents = signal<Record<string, AgentView>>({});
  const sessions = signal<Record<string, SessionView>>({});

  /** Changes only with what session lists show, not with every streamed event: lists subscribe to this and `peek()` sessions. */
  const sessionsListKey = computed(() => Object.values(sessions.value)
    .map((s) => [s.agentId, s.sid, s.state, s.automation, sessionTitle(s), s.updatedAt, s.projectId, s.botId, s.cwd, s.harness, s.resumeId, s.model, s.effort, s.approval, !!s.readOnly].join("\u0000"))
    .join("\u0001"));

  // desktop UI state: tabs are kept per computer, the signals below show the active computer's
  const tabsByAgent = signal<Record<string, Tabs>>({});
  const preferredAgent = signal<string | null>(null);
  /** The chosen computer if still paired, else the first paired one. */
  const activeAgentId = computed(() => {
    const ids = Object.keys(agents.value);
    return preferredAgent.value && ids.includes(preferredAgent.value) ? preferredAgent.value : ids[0] ?? null;
  });
  const current = computed((): Tabs => tabsByAgent.value[activeAgentId.value ?? ""] ?? { tabs: [], active: -1 });
  const openTabs = computed(() => current.value.tabs);
  const activeTab = computed(() => current.value.active);
  const projectFilter = signal<string | null>(null);
  const search = signal("");
  const setTabs = (agentId: string, t: Tabs) => { tabsByAgent.value = { ...tabsByAgent.value, [agentId]: t }; };

  const patchAgent = (id: string, p: Partial<AgentView>) => {
    const a = agents.value[id];
    if (a) agents.value = { ...agents.value, [id]: { ...a, ...p } };
  };
  /** Sessions being woken (sent to or synced while dormant), by sessionKey; cleared once the state changes or an event arrives. */
  const waking = signal<Record<string, true>>({});
  const setWaking = (key: string, on: boolean) => {
    if (!!waking.value[key] === on) return;
    const { [key]: _w, ...rest } = waking.value;
    waking.value = on ? { ...rest, [key]: true } : rest;
  };
  const putSession = (s: SessionView) => {
    const key = sessionKey(s.agentId, s.sid);
    const old = sessions.value[key];
    if (waking.value[key] && old && (s.state !== "dormant" || s.lastSeq > old.lastSeq)) setWaking(key, false);
    sessions.value = { ...sessions.value, [sessionKey(s.agentId, s.sid)]: s };
  };

  const resetTranscript = (s: SessionView): SessionView => ({
    ...s, transcriptStatus: "loading", events: [], lastSeq: 0, pending: [],
  });
  /** Another epoch means the agent restarted and its seq numbers began again: what we hold is void. (Old agents send none.) */
  const atEpoch = (s: SessionView, epoch: string | undefined): SessionView =>
    epoch !== undefined && epoch !== s.epoch ? resetTranscript({ ...s, epoch }) : s;

  type Meta = { automation?: true; sid: string; harness: string; cwd: string; state?: SessionState; resumeId?: string; title?: string; projectId?: string; botId?: string; epoch?: string; updatedAt?: number; model?: string; effort?: string; approval?: ApprovalLevel };
  /** Creates the session view if missing and refreshes its metadata. */
  const ensureSession = (agentId: DeviceId, l: Meta) => {
    const old = sessions.value[sessionKey(agentId, l.sid)];
    const s = old && atEpoch(old, l.epoch);
    const state = l.state ?? s?.state ?? "idle";
    putSession({
      agentId, sid: l.sid, harness: l.harness, cwd: l.cwd, state,
      automation: l.automation ?? s?.automation, title: l.title ?? s?.title ?? DEFAULT_TITLE,
      projectId: l.projectId ?? s?.projectId, botId: l.botId ?? s?.botId,
      updatedAt: l.updatedAt ?? s?.updatedAt ?? Date.now(),
      // the index says them always (absent = default); a bare start reply keeps what we had
      effort: "effort" in l ? l.effort : s?.effort, model: "model" in l ? l.model : s?.model, approval: "approval" in l ? l.approval : s?.approval,
      resumeId: l.resumeId ?? s?.resumeId, epoch: s ? s.epoch : l.epoch ?? "",
      transcriptStatus: s?.transcriptStatus ?? "loading",
      events: s?.events ?? [], lastSeq: s?.lastSeq ?? 0, pending: state === "dead" ? [] : s?.pending ?? [],
      readOnly: s?.readOnly, leased: s?.leased, interjecting: s?.interjecting, waitingForTerminal: s?.waitingForTerminal,
    });
  };

  /** Shared by agent_info and index: returns the sids the agent has newer events for than we do. */
  const applySessions = (id: DeviceId, list: LiveSession[]): string[] => {
    const behind: string[] = [];
    for (const l of list) {
      ensureSession(id, { ...l, model: l.model, effort: l.effort, approval: l.approval });
      if (typeof l.lastSeq === "number" && l.lastSeq > sessions.value[sessionKey(id, l.sid)].lastSeq) behind.push(l.sid);
    }
    for (const s of Object.values(sessions.value)) {
      // the agent archived or forgot it: nothing more will arrive for this sid
      if (s.agentId === id && s.state !== "dead" && !list.some((l) => l.sid === s.sid)) {
        putSession({ ...s, state: "dead", pending: [] });
      }
    }
    return behind;
  };

  return {
    agents,
    sessions,
    sessionsListKey,
    waking,
    /** Marks a dormant session as waking; other states are ignored. */
    markWaking(agentId: DeviceId, sid: string) {
      if (sessions.value[sessionKey(agentId, sid)]?.state === "dormant") setWaking(sessionKey(agentId, sid), true);
    },
    clearWaking(agentId: DeviceId, sid: string) { setWaking(sessionKey(agentId, sid), false); },
    tabsByAgent,
    preferredAgent,
    activeAgentId,
    openTabs,
    activeTab,
    projectFilter,
    search,

    setActiveAgent(id: string | null) { preferredAgent.value = id; projectFilter.value = null; },
    /** `here`: in place of the active tab rather than as a new one. */
    openTab(t: Tab, here = false) {
      const c = tabsByAgent.value[t.agentId] ?? { tabs: [], active: -1 };
      setTabs(t.agentId, here ? replaceTab(c.tabs, c.active, t) : openTab(c.tabs, t));
    },
    setLibraryLocation(t: LibraryTab) {
      const c = tabsByAgent.peek()[t.agentId];
      if (c) setTabs(t.agentId, {...c,tabs:c.tabs.map(other => tabKey(other) === tabKey(t) ? t : other)});
    },
    /** Closes a tab of the active computer by index. */
    closeTab(index: number) {
      const id = activeAgentId.value;
      if (id) setTabs(id, closeTab(current.value.tabs, current.value.active, index));
    },
    /** Closes the computer's session tabs not in `sids` (archived, or gone from the index) and file/diff tabs whose rootKey is not in `roots`. */
    pruneTabs(agentId: string, sids: Set<string>, roots: Set<string>) {
      const c = tabsByAgent.value[agentId];
      if (!c) return;
      const next = keepTabs(c.tabs, c.active, (t) => (t.kind === "library" || (t.kind === "session" ? sids.has(t.sid) : roots.has(rootKey(t.root)))));
      if (next.tabs !== c.tabs) setTabs(agentId, next);
    },
    activateTab(index: number) {
      const id = activeAgentId.value;
      if (id && index >= 0 && index < current.value.tabs.length) setTabs(id, { ...current.value, active: index });
    },
    /** Restores tabs from the cache (shape-checked); `active` is the active tab's tabKey, or its sid in caches from before file tabs. */
    restoreTabs(agentId: string, raw: unknown[], active: string | null) {
      const tabs = raw.flatMap((t) => { const x = cachedTab(agentId, t); return x ? [x] : []; });
      const i = tabs.findIndex((t) => tabKey(t) === active || (t.kind === "session" && t.sid === active));
      setTabs(agentId, { tabs, active: Math.max(i, tabs.length ? 0 : -1) });
    },

    addAgent(a: SavedAgent) {
      if (agents.value[a.id]) return patchAgent(a.id, a);
      agents.value = {
        ...agents.value,
        [a.id]: { ...a, relayStatus: "offline", reachable: false, harnesses: [], live: [], projects: [], bots: [], confirmed: false, dirs: [], history: {} },
      };
    },

    removeAgent(id: DeviceId) {
      const { [id]: _t, ...restTabs } = tabsByAgent.value;
      tabsByAgent.value = restTabs;
      const { [id]: _gone, ...rest } = agents.value;
      agents.value = rest;
      sessions.value = Object.fromEntries(Object.entries(sessions.value).filter(([, s]) => s.agentId !== id));
    },

    setRelayStatus(relay: string, status: RelayStatus) {
      const next = { ...agents.value };
      for (const [id, a] of Object.entries(next)) {
        if (a.relay === relay) next[id] = { ...a, relayStatus: status, reachable: status === "online" ? a.reachable : false };
      }
      agents.value = next;
    },

    setReachable(id: DeviceId, reachable: boolean) {
      if (agents.value[id]?.reachable !== reachable) patchAgent(id, { reachable });
    },

    ensureSession,

    restoreTranscript(key: string, snapshot: { epoch: string; events: SeqEvent[] }) {
      const s = sessions.peek()[key];
      const last = snapshot.events.at(-1);
      if (s && last && !s.lastSeq && s.transcriptStatus !== "ready" && s.epoch === snapshot.epoch) {
        // Cached history can be displayed immediately; only the worker can grant a live approval.
        putSession({ ...s, events: snapshot.events, lastSeq: last.seq, transcriptStatus: "ready" });
      }
    },

    releaseTranscript(key: string) {
      const s = sessions.peek()[key];
      if (s) putSession(resetTranscript(s));
    },

    setInitialSyncStatus(key: string, status: "loading" | "error") {
      const s = sessions.peek()[key];
      if (s && s.transcriptStatus !== "ready" && s.transcriptStatus !== status) putSession({ ...s, transcriptStatus: status });
    },

    /** Returns the sids the agent has newer events for than we do (the caller should sync them). */
    setPushEnabled(id: DeviceId, enabled: boolean) {
      const current = agents.peek()[id]?.push;
      if (current) patchAgent(id, {push:{publicKey:current.publicKey, enabled}});
    },
    applyAgentInfo(id: DeviceId, info: AgentInfo, withSessions = true): string[] {
      patchAgent(id, { name: info.agentName, diagnostics: info.diagnostics, push: info.push, harnesses: info.harnesses, automations: info.automations === true, workerQueue: info.workerQueue === true, libraryLimit: info.libraryLimit, libraryFolders: info.libraryFolders === true, historySearch: info.historySearch === true, handoff: info.handoff === true, groupsEnabled: info.groups === true, transfers: info.transfers === true, transferNewSession: info.transferNewSession === true, reachable: true, ...(withSessions ? { live: info.liveSessions } : {}) });
      return withSessions ? applySessions(id, info.liveSessions) : [];
    },

    /** The agent's index replaces projects, bots and session metadata; `cached` ones are shown but not confirmed. */
    applyIndex(id: DeviceId, index: Index, cached = false, indexTag?: string): string[] {
      patchAgent(id, { indexTag, groups: index.groups, tasks: index.tasks, results: index.results, projects: index.projects, bots: index.bots, live: index.sessions, ...(cached ? {} : { reachable: true, confirmed: true }) });
      return applySessions(id, index.sessions);
    },

    confirmIndex(id: DeviceId) {
      if (!agents.peek()[id]?.confirmed) patchAgent(id, { confirmed: true });
    },

    applyDirs(id: DeviceId, dirs: AgentView["dirs"]) {
      patchAgent(id, { dirs });
    },

    applyHistory(id: DeviceId, harness: string, cwd: string, items: SessionInfo[]) {
      const a = agents.value[id];
      if (a) patchAgent(id, { history: { ...a.history, [historyKey(harness, cwd)]: items } });
    },

    /** "gap" means events were missed and the caller should sync; "unknown" means refresh first. */
    applyEvent(agentId: DeviceId, m: EventMsg): "ok" | "dup" | "gap" | "unknown" {
      const old = sessions.value[sessionKey(agentId, m.sid)];
      if (!old) return "unknown";
      const s = atEpoch(old, m.epoch);
      if (s !== old) putSession(s);
      if (m.seq <= s.lastSeq) return "dup";
      if (m.seq !== s.lastSeq + 1) return "gap";
      putSession(reduce(s, [{ seq: m.seq, ev: m.ev }]));
      return "ok";
    },

    /**
     * `sent` is what the request asked from. Returns true when the reply is from another epoch than that and
     * only covers part of it: the session is reset and the caller must sync again from 0.
     */
    applySync(agentId: DeviceId, r: SyncReply, sent?: { lastSeq: number; epoch: string }): boolean {
      const old = sessions.value[sessionKey(agentId, r.sid)];
      if (!old) return false;
      if (r.epoch !== undefined && r.epoch !== (sent?.epoch ?? old.epoch) && (sent?.lastSeq ?? old.lastSeq) > 0 && !r.truncated) {
        putSession(resetTranscript({ ...old, epoch: r.epoch }));
        return true;
      }
      const s = atEpoch(old, r.epoch);
      const base: SessionView = r.truncated ? { ...s, events: [], lastSeq: 0 } : s;
      const fresh = r.truncated ? r.events : r.events.filter((e) => e.seq > s.lastSeq);
      putSession({ ...reduce(base, fresh), transcriptStatus: "ready", pending: r.pendingApprovals, readOnly: r.readOnly, leased: r.leased || undefined, interjecting: r.interjecting || undefined, waitingForTerminal: r.waitingForTerminal });
      return false;
    },

    /** Who drives the session changed (another client took over or handed back, or a terminal took the lease). */
    applyControl(agentId: DeviceId, m: { sid: string; readOnly?: ControlOwner; leased?: boolean; interjecting?: boolean; waitingForTerminal?: TerminalWait }) {
      const s = sessions.value[sessionKey(agentId, m.sid)];
      if (s) putSession({ ...s, readOnly: m.readOnly, leased: m.leased || undefined, interjecting: m.interjecting || undefined, waitingForTerminal: m.waitingForTerminal });
    },
  };
}

export type Store = ReturnType<typeof createStore>;
