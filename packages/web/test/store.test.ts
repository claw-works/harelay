import { expect, test } from "bun:test";
import type { AgentToPhone, HarnessEvent, Index, IndexSession, SeqEvent, WsRoot } from "@harelay/protocol";
import { rootKey, tabKey, type Tab } from "../src/lib/desktop";
import { agentReady, createStore, MAX_EVENTS, sessionKey, sessionTitle } from "../src/lib/store";

const agent = { id: "A", name: "box", relay: "ws://r/ws", pairedAt: 1 };
const ev = (sid: string, seq: number, e: HarnessEvent): Extract<AgentToPhone, { t: "event" }> => ({ t: "event", sid, seq, ev: e });
const info = (live: { sid: string; state: "idle" | "running" | "waiting_approval" | "dead"; resumeId?: string; lastSeq?: number }[]): Extract<AgentToPhone, { t: "agent_info" }> => ({
  t: "agent_info", reqId: "r", agentName: "box-renamed", harnesses: ["fake"],
  liveSessions: live.map((l) => ({ harness: "fake", cwd: "/tmp", lastSeq: 0, title: "t", createdAt: 1, updatedAt: 1, epoch: "", ...l })),
});

function setup() {
  const s = createStore();
  s.addAgent(agent);
  return s;
}

test("agent_info updates the agent and creates sessions it lists", () => {
  const s = setup();
  s.applyAgentInfo("A", info([{ sid: "s1", state: "idle", resumeId: "R1" }]));
  expect(s.agents.value.A).toMatchObject({ name: "box-renamed", harnesses: ["fake"], reachable: true });
  expect(s.sessions.value[sessionKey("A", "s1")]).toMatchObject({ state: "idle", resumeId: "R1", lastSeq: 0, events: [] });
});

test("sessions the agent no longer lists are marked dead", () => {
  const s = setup();
  s.applyAgentInfo("A", info([{ sid: "s1", state: "idle" }]));
  s.applyAgentInfo("A", info([]));
  expect(s.sessions.value[sessionKey("A", "s1")].state).toBe("dead");
});

test("events apply in order; duplicates ignored; gaps reported", () => {
  const s = setup();
  s.applyAgentInfo("A", info([{ sid: "s1", state: "idle" }]));
  expect(s.applyEvent("A", ev("s1", 1, { k: "session_state", state: "running" }))).toBe("ok");
  expect(s.applyEvent("A", ev("s1", 1, { k: "session_state", state: "running" }))).toBe("dup");
  expect(s.applyEvent("A", ev("s1", 3, { k: "text", text: "x" }))).toBe("gap");
  expect(s.applyEvent("A", ev("nope", 1, { k: "text", text: "x" }))).toBe("unknown");
  const sv = s.sessions.value[sessionKey("A", "s1")];
  expect(sv.lastSeq).toBe(1);
  expect(sv.state).toBe("running");
});

test("pending approvals follow requests, resolutions, turn_end and death", () => {
  const s = setup();
  s.applyAgentInfo("A", info([{ sid: "s1", state: "idle" }]));
  const k = sessionKey("A", "s1");
  s.applyEvent("A", ev("s1", 1, { k: "approval_request", approvalId: "a1", tool: "Bash", input: {}, kind: "exec", key: "Bash" }));
  s.applyEvent("A", ev("s1", 2, { k: "approval_request", approvalId: "a2", tool: "Bash", input: {}, kind: "exec", key: "Bash" }));
  expect(s.sessions.value[k].pending.map((p) => p.approvalId)).toEqual(["a1", "a2"]);
  s.applyEvent("A", ev("s1", 3, { k: "approval_resolved", approvalId: "a1", decision: "allow" }));
  expect(s.sessions.value[k].pending.map((p) => p.approvalId)).toEqual(["a2"]);
  s.applyEvent("A", ev("s1", 4, { k: "turn_end", status: "completed" }));
  expect(s.sessions.value[k].pending).toEqual([]);
  s.applyEvent("A", ev("s1", 5, { k: "approval_request", approvalId: "a3", tool: "Bash", input: {}, kind: "exec", key: "Bash" }));
  s.applyEvent("A", ev("s1", 6, { k: "session_state", state: "dead" }));
  expect(s.sessions.value[k]).toMatchObject({ pending: [], state: "dead" });
});

test("sync appends after lastSeq, or replaces everything when truncated", () => {
  const s = setup();
  s.applyAgentInfo("A", info([{ sid: "s1", state: "idle" }]));
  const k = sessionKey("A", "s1");
  s.applyEvent("A", ev("s1", 1, { k: "user_text", text: "a" }));
  s.applySync("A", {
    t: "sync_reply", reqId: "r", sid: "s1", truncated: false, pendingApprovals: [],
    events: [{ seq: 1, ev: { k: "user_text", text: "a" } }, { seq: 2, ev: { k: "session_state", state: "running" } }],
  });
  expect(s.sessions.value[k]).toMatchObject({ lastSeq: 2, state: "running" });
  expect(s.sessions.value[k].events.map((e) => e.seq)).toEqual([1, 2]);
  s.applySync("A", {
    t: "sync_reply", reqId: "r", sid: "s1", truncated: true,
    pendingApprovals: [{ approvalId: "p", tool: "Bash", input: {} }],
    events: [{ seq: 50, ev: { k: "text", text: "late" } }],
  });
  expect(s.sessions.value[k].events.map((e) => e.seq)).toEqual([50]);
  expect(s.sessions.value[k]).toMatchObject({ lastSeq: 50, pending: [{ approvalId: "p" }] });
});

test("relay status fans out to its agents; removeAgent drops its sessions", () => {
  const s = setup();
  s.addAgent({ id: "B", name: "b", relay: "ws://other/ws", pairedAt: 1 });
  s.applyAgentInfo("A", info([{ sid: "s1", state: "idle" }]));
  s.setRelayStatus("ws://r/ws", "online");
  expect(s.agents.value.A.relayStatus).toBe("online");
  expect(s.agents.value.B.relayStatus).toBe("offline");
  s.setRelayStatus("ws://r/ws", "offline");
  expect(s.agents.value.A.reachable).toBe(false);
  s.removeAgent("A");
  expect(s.agents.value.A).toBeUndefined();
  expect(s.sessions.value[sessionKey("A", "s1")]).toBeUndefined();
});

test("events are capped per session", () => {
  const s = setup();
  s.applyAgentInfo("A", info([{ sid: "s1", state: "idle" }]));
  for (let i = 1; i <= MAX_EVENTS + 5; i++) s.applyEvent("A", ev("s1", i, { k: "text", text: String(i) }));
  const sv = s.sessions.value[sessionKey("A", "s1")];
  expect(sv.events).toHaveLength(MAX_EVENTS);
  expect(sv.events[0].seq).toBe(6);
  expect(sv.lastSeq).toBe(MAX_EVENTS + 5);
});

test("large multibyte messages respect the byte budget while offscreen approvals remain actionable", () => {
  const s = setup();
  s.applyAgentInfo("A", info([{ sid: "s1", state: "idle" }]));
  s.applyEvent("A", ev("s1", 1, { k: "approval_request", approvalId: "p", tool: "edit", input: {}, kind: "edit", key: "edit" }));
  for (let seq = 2; seq <= 21; seq++) s.applyEvent("A", ev("s1", seq, { k: "text", text: "字".repeat(32768) }));
  const view = s.sessions.value[sessionKey("A", "s1")];
  expect(view.events).toHaveLength(5);
  expect(view.events.at(-1)?.seq).toBe(21);
  expect(view.pending.map((p) => p.approvalId)).toEqual(["p"]);
});

test("applyAgentInfo returns the sids whose agent lastSeq is ahead of ours", () => {
  const s = setup();
  expect(s.applyAgentInfo("A", info([{ sid: "s1", state: "idle", lastSeq: 2 }, { sid: "s2", state: "idle", lastSeq: 0 }]))).toEqual(["s1"]);
  s.applyEvent("A", ev("s1", 1, { k: "text", text: "x" }));
  s.applyEvent("A", ev("s1", 2, { k: "text", text: "y" }));
  expect(s.applyAgentInfo("A", info([{ sid: "s1", state: "idle", lastSeq: 2 }]))).toEqual([]);
  expect(s.applyAgentInfo("A", info([{ sid: "s1", state: "dead", lastSeq: 5 }]))).toEqual(["s1"]);
});

test("a session that arrives dead has no pending approvals", () => {
  const s = setup();
  s.applyAgentInfo("A", info([{ sid: "s1", state: "idle" }]));
  s.applyEvent("A", ev("s1", 1, { k: "approval_request", approvalId: "a1", tool: "Bash", input: {}, kind: "exec", key: "Bash" }));
  s.applyAgentInfo("A", info([{ sid: "s1", state: "dead", lastSeq: 1 }]));
  expect(s.sessions.value[sessionKey("A", "s1")]).toMatchObject({ state: "dead", pending: [] });
});

test("a non-numeric lastSeq from the agent is ignored", () => {
  const s = setup();
  const i = info([{ sid: "s1", state: "idle" }]);
  (i.liveSessions[0] as any).lastSeq = "9";
  expect(s.applyAgentInfo("A", i)).toEqual([]);
});

const idx = (sessions: Partial<IndexSession>[], extra: Partial<Index> = {}): Index => ({
  projects: [{ id: "p1", name: "proj", path: "/tmp/p", color: "#f00", createdAt: 1, branch: "main" }],
  bots: [{ id: "b1", name: "bot", avatar: "🤖", color: "#0f0", harness: "fake", instructions: "be nice", createdAt: 1 }],
  sessions: sessions.map((l) => ({ sid: "s1", harness: "fake", cwd: "/tmp/p", title: "新会话", createdAt: 1, updatedAt: 1, state: "idle", lastSeq: 0, epoch: "", ...l })),
  ...extra,
});

test("applyIndex sets projects, bots and session metadata, dormant sessions included", () => {
  const s = setup();
  expect(s.applyIndex("A", idx([{ sid: "s1", state: "dormant", title: "fix bug", projectId: "p1", botId: "b1", lastSeq: 3 }, { sid: "s2" }]))).toEqual(["s1"]);
  expect(s.agents.value.A).toMatchObject({ reachable: true, confirmed: true, projects: [{ id: "p1", branch: "main" }], bots: [{ id: "b1" }] });
  expect(s.sessions.value[sessionKey("A", "s1")]).toMatchObject({ state: "dormant", title: "fix bug", projectId: "p1", botId: "b1", events: [], lastSeq: 0 });
  s.applyEvent("A", ev("s2", 1, { k: "text", text: "x" }));
  s.applyIndex("A", idx([{ sid: "s2", title: "renamed" }], { projects: [], bots: [] }));
  expect(s.agents.value.A).toMatchObject({ projects: [], bots: [] });
  expect(s.sessions.value[sessionKey("A", "s2")]).toMatchObject({ title: "renamed", lastSeq: 1 });
  expect(s.sessions.value[sessionKey("A", "s1")].state).toBe("dead"); // no longer listed (archived)
});

test("a cached index is shown but stays unconfirmed and does not claim the agent is reachable", () => {
  const s = setup();
  s.applyIndex("A", idx([{ sid: "s1", state: "dormant" }]), true);
  expect(s.agents.value.A).toMatchObject({ reachable: false, confirmed: false, projects: [{ id: "p1" }] });
  expect(s.sessions.value[sessionKey("A", "s1")].state).toBe("dormant");
  s.applyIndex("A", idx([{ sid: "s1", state: "dormant" }]));
  expect(s.agents.value.A.confirmed).toBe(true);
});

test("another epoch resets the session's events; the same epoch keeps them", () => {
  const s = setup();
  const k = sessionKey("A", "s1");
  s.applyIndex("A", idx([{ sid: "s1", epoch: "e1" }]));
  for (let i = 1; i <= 3; i++) s.applyEvent("A", { ...ev("s1", i, { k: "text", text: `old${i}` }), epoch: "e1" });
  s.applyIndex("A", idx([{ sid: "s1", state: "dormant", epoch: "e1", lastSeq: 3 }]));
  expect(s.sessions.value[k]).toMatchObject({ lastSeq: 3, epoch: "e1", state: "dormant" });
  // agent restarted: seq starts again from 1 under a new epoch
  expect(s.applyEvent("A", { ...ev("s1", 1, { k: "user_text", text: "[history]" }), epoch: "e2" })).toBe("ok");
  expect(s.sessions.value[k]).toMatchObject({ lastSeq: 1, epoch: "e2" });
  expect(s.sessions.value[k].events.map((e) => e.ev.k)).toEqual(["user_text"]);
  // a later event of a new epoch: reset, and the caller must sync from 0
  expect(s.applyEvent("A", { ...ev("s1", 7, { k: "text", text: "x" }), epoch: "e3" })).toBe("gap");
  expect(s.sessions.value[k]).toMatchObject({ lastSeq: 0, events: [], epoch: "e3" });
  s.applyEvent("A", { ...ev("s1", 1, { k: "text", text: "y" }), epoch: "e3" });
  expect(s.applyIndex("A", idx([{ sid: "s1", epoch: "e4", lastSeq: 2 }]))).toEqual(["s1"]);
  expect(s.sessions.value[k]).toMatchObject({ lastSeq: 0, events: [], epoch: "e4" });
  // an agent that sends no epoch never resets anything
  s.applyEvent("A", ev("s1", 1, { k: "text", text: "z" }));
  expect(s.sessions.value[k]).toMatchObject({ lastSeq: 1, epoch: "e4" });
});

test("an empty transcript is confirmed only by a sync reply, until it is released or the agent restarts", () => {
  const s = setup();
  const key = sessionKey("A", "s1");
  const index = idx([{ sid: "s1", epoch: "e1" }]);
  const status = () => s.sessions.value[key].transcriptStatus;
  const reply = { t: "sync_reply" as const, reqId: "r", sid: "s1", epoch: "e1", events: [], pendingApprovals: [], truncated: false };
  s.applyIndex("A", index, true);
  expect(status()).toBe("loading");
  s.setInitialSyncStatus(key, "error");
  s.applyIndex("A", index);
  expect(status()).toBe("error");
  s.applySync("A", reply);
  s.applyIndex("A", index);
  expect(status()).toBe("ready");
  s.releaseTranscript(key);
  expect(status()).toBe("loading");
  s.applySync("A", reply);
  s.applyIndex("A", idx([{ sid: "s1", epoch: "e2" }]));
  expect(status()).toBe("loading");
});

test("a sync reply from a different epoch than the request asks for a resync from 0", () => {
  const s = setup();
  const k = sessionKey("A", "s1");
  s.applyIndex("A", idx([{ sid: "s1", epoch: "e1" }]));
  for (let i = 1; i <= 5; i++) s.applyEvent("A", { ...ev("s1", i, { k: "text", text: `old${i}` }), epoch: "e1" });
  const reply = (events: SeqEvent[]) => ({ t: "sync_reply" as const, reqId: "r", sid: "s1", truncated: false, pendingApprovals: [], events, epoch: "e2" });
  expect(s.applySync("A", reply([{ seq: 6, ev: { k: "text", text: "new6" } }]), { lastSeq: 5, epoch: "e1" })).toBe(true);
  expect(s.sessions.value[k]).toMatchObject({ lastSeq: 0, events: [], epoch: "e2" });
  const all = [1, 2].map((seq) => ({ seq, ev: { k: "text" as const, text: `new${seq}` } }));
  expect(s.applySync("A", reply(all), { lastSeq: 0, epoch: "e2" })).toBe(false);
  expect(s.sessions.value[k]).toMatchObject({ lastSeq: 2, epoch: "e2" });
  // requested from 0 under an unknown epoch: the reply is complete, apply it directly
  expect(s.applySync("A", { ...reply(all), epoch: "e3" }, { lastSeq: 0, epoch: "e2" })).toBe(false);
  expect(s.sessions.value[k].events.map((e) => e.seq)).toEqual([1, 2]);
  expect(s.sessions.value[k].epoch).toBe("e3");
});

test("sessions carry updatedAt from the index", () => {
  const s = setup();
  s.applyAgentInfo("A", { ...info([{ sid: "s1", state: "idle" }]), liveSessions: [{ ...info([{ sid: "s1", state: "idle" }]).liveSessions[0], updatedAt: 42 }] });
  expect(s.sessions.value[sessionKey("A", "s1")].updatedAt).toBe(42);
});

test("tabs are per computer; active agent falls back to the first paired one", () => {
  const s = setup();
  s.addAgent({ ...agent, id: "B" });
  expect(s.activeAgentId.value).toBe("A");
  s.setActiveAgent("B");
  expect(s.activeAgentId.value).toBe("B");
  s.openTab({ kind: "session", agentId: "A", sid: "a1" });
  expect(s.openTabs.value).toEqual([]);
  s.openTab({ kind: "session", agentId: "B", sid: "b1" });
  s.openTab({ kind: "session", agentId: "B", sid: "b2" });
  s.activateTab(0);
  expect(s.activeTab.value).toBe(0);
  s.closeTab(0);
  expect(s.openTabs.value).toEqual([{ kind: "session", agentId: "B", sid: "b2" }]);
  s.setActiveAgent("A");
  expect([s.openTabs.value.length, s.activeTab.value]).toEqual([1, 0]);
  s.removeAgent("B");
  s.setActiveAgent("B"); // no longer paired
  expect(s.activeAgentId.value).toBe("A");
});

test("restoreTabs drops malformed entries and finds the active one by sid (old caches)", () => {
  const s = setup();
  s.restoreTabs("A", [{ kind: "session", sid: "x" }, { kind: "file" }, null, { kind: "session", sid: "y" }], "y");
  expect(s.openTabs.value).toEqual([{ kind: "session", agentId: "A", sid: "x" }, { kind: "session", agentId: "A", sid: "y" }]);
  expect(s.activeTab.value).toBe(1);
  s.restoreTabs("A", [], null);
  expect(s.activeTab.value).toBe(-1);
});

test("restoreTabs round-trips file and diff tabs by tabKey and drops bad roots and paths", () => {
  const s = setup();
  const tabs: Tab[] = [
    { kind: "session", agentId: "A", sid: "x" },
    { kind: "file", agentId: "A", root: { project: "p1" }, path: "src/a.ts" },
    { kind: "diff", agentId: "A", root: { bot: "b1" } },
    { kind: "diff", agentId: "A", root: { project: "p1" }, path: "a.ts" },
  ];
  const bad = [{ kind: "file", root: { project: 1 }, path: "a" }, { kind: "file", root: {}, path: "a" }, { kind: "file", root: { bot: "b" } },
    { kind: "diff", root: { bot: "b" }, path: 3 }, { kind: "file", root: null, path: "a" }, { kind: "other" }];
  s.restoreTabs("A", [...JSON.parse(JSON.stringify(tabs)), ...bad], tabKey(tabs[2]));
  expect(s.openTabs.value).toEqual(tabs);
  expect(s.activeTab.value).toBe(2);
});

test("library selection is restored and scoped to its worker and category", () => {
  const s = setup();
  const upload = {kind:"library", agentId:"A", category:"upload", folder:""} as const;
  const output = {...upload, category:"output"} as const;
  s.openTab(upload);
  const selected = {...upload, folder:"资料", fileId:"f1"};
  s.setLibraryLocation(selected);
  s.openTab(output);
  s.openTab(upload);
  s.pruneTabs("A",new Set(),new Set());
  s.restoreTabs("A", JSON.parse(JSON.stringify(s.openTabs.value)), tabKey(upload));
  expect(s.openTabs.value).toEqual([selected,output]);
  expect(s.activeTab.value).toBe(0);
});

test("pruneTabs closes gone sessions and file tabs of removed roots, keeps the rest", () => {
  const s = setup();
  const file = (root: WsRoot): Tab => ({ kind: "file", agentId: "A", root, path: "a" });
  for (const t of [{ kind: "session", agentId: "A", sid: "x" } as Tab, file({ project: "p1" }), file({ project: "gone" }), { kind: "session", agentId: "A", sid: "y" } as Tab,
    { kind: "diff", agentId: "A", root: { bot: "b1" } } as Tab]) s.openTab(t);
  s.pruneTabs("A", new Set(["y"]), new Set([rootKey({ project: "p1" }), rootKey({ bot: "b1" })]));
  expect(s.openTabs.value.map(tabKey)).toEqual(["f/A/p:p1/a", "s/A/y", "d/A/b:b1/"]);
});

test("waking: only dormant sessions, cleared by a state change or by new events", () => {
  const s = setup();
  const k = sessionKey("A", "s1");
  s.applyIndex("A", { projects: [], bots: [], sessions: [{ sid: "s1", harness: "fake", cwd: "/", state: "dormant", title: "t", createdAt: 1, updatedAt: 1, lastSeq: 0, epoch: "e" }] });
  s.markWaking("A", "s1");
  expect(s.waking.value[k]).toBe(true);
  s.applyEvent("A", { ...ev("s1", 1, { k: "text", text: "hi" }), epoch: "e" });
  expect(s.waking.value[k]).toBeUndefined();
  s.markWaking("A", "s1"); // dormant again? still dormant here
  s.applyEvent("A", ev("s1", 2, { k: "session_state", state: "idle" }));
  expect(s.waking.value[k]).toBeUndefined();
  s.markWaking("A", "s1"); // not dormant any more: ignored
  expect(s.waking.value[k]).toBeUndefined();
});

test("sessionsListKey: unchanged by streamed text, changed by listed fields", () => {
  const s = setup();
  s.applyAgentInfo("A", info([{ sid: "s1", state: "idle" }]));
  s.applyEvent("A", ev("s1", 1, { k: "user_text", text: "hi" }));
  const k0 = s.sessionsListKey.value;
  s.applyEvent("A", ev("s1", 2, { k: "text", text: "x" }));
  expect(s.sessionsListKey.value).toBe(k0);
  s.applyEvent("A", ev("s1", 3, { k: "session_state", state: "running" }));
  expect(s.sessionsListKey.value).not.toBe(k0);
});

test("agentReady needs the relay online and the computer reachable", () => {
  expect(agentReady(undefined)).toBe(false);
  expect(agentReady({ relayStatus: "online", reachable: false })).toBe(false);
  expect(agentReady({ relayStatus: "offline", reachable: true })).toBe(false);
  expect(agentReady({ relayStatus: "online", reachable: true })).toBe(true);
});

test("sessionTitle: untitled sessions show the dir name, except in a bot home (an opaque id)", () => {
  const base = { agentId: "a", sid: "s", harness: "codex", title: "新会话", state: "idle", events: [] } as any;
  expect(sessionTitle({ ...base, cwd: "/p/proj" })).toBe("proj");
  expect(sessionTitle({ ...base, cwd: "/h/bots/ffc84dd7", botId: "ffc84dd7" })).toBe("新会话");
  expect(sessionTitle({ ...base, cwd: "/p/proj", botId: "b", projectId: "p" })).toBe("proj");
  expect(sessionTitle({ ...base, cwd: "/p/proj", title: "修 bug" })).toBe("修 bug");
});

test("model and approval follow the index, cleared when it drops them; pending approvals keep their key", () => {
  const s = setup();
  s.applyIndex("A", idx([{ sid: "s1", model: "m1", approval: "trust" }]));
  expect(s.sessions.value[sessionKey("A", "s1")]).toMatchObject({ model: "m1", approval: "trust" });
  const before = s.sessionsListKey.value;
  s.applyIndex("A", idx([{ sid: "s1" }]));
  expect(s.sessions.value[sessionKey("A", "s1")]).toMatchObject({ model: undefined, approval: undefined });
  expect(s.sessionsListKey.value).not.toBe(before); // controls re-render on it
  s.applyEvent("A", ev("s1", 1, { k: "approval_request", approvalId: "a1", tool: "Bash", input: {}, kind: "exec", key: "Bash" }));
  expect(s.sessions.value[sessionKey("A", "s1")].pending[0]).toMatchObject({ kind: "exec", key: "Bash" });
});

test("read-only state comes from sync replies and control broadcasts, and survives index refreshes", () => {
  const s = setup();
  s.applyAgentInfo("A", info([{ sid: "s1", state: "idle", resumeId: "R1" }]));
  const k = sessionKey("A", "s1");
  const owner = { pid: 4242, by: "terminal", entrypoint: "cli" };
  s.applySync("A", { t: "sync_reply", reqId: "r", sid: "s1", truncated: false, pendingApprovals: [], events: [], readOnly: owner });
  expect(s.sessions.value[k].readOnly).toEqual(owner);
  s.applyAgentInfo("A", info([{ sid: "s1", state: "idle", resumeId: "R1" }]));
  expect(s.sessions.value[k].readOnly).toEqual(owner);
  s.applyControl("A", { sid: "s1", leased: true });
  expect(s.sessions.value[k]).toMatchObject({ readOnly: undefined, leased: true });
  s.applyControl("A", { sid: "s1", readOnly: owner });
  expect(s.sessions.value[k]).toMatchObject({ readOnly: owner, leased: undefined });
});

test("a queued send's wait for the terminal comes from control broadcasts and sync replies", () => {
  const s = setup();
  s.applyAgentInfo("A", info([{ sid: "s1", state: "idle", resumeId: "R1" }]));
  const k = sessionKey("A", "s1"), owner = { pid: 4242, by: "terminal" };
  s.applyControl("A", { sid: "s1", readOnly: owner, waitingForTerminal: { since: 5 } });
  expect(s.sessions.value[k].waitingForTerminal).toEqual({ since: 5 });
  s.applyAgentInfo("A", info([{ sid: "s1", state: "idle", resumeId: "R1" }]));
  expect(s.sessions.value[k].waitingForTerminal).toEqual({ since: 5 });
  s.applySync("A", { t: "sync_reply", reqId: "r", sid: "s1", truncated: false, pendingApprovals: [], events: [], readOnly: owner, waitingForTerminal: { since: 5, stillBusy: true } });
  expect(s.sessions.value[k].waitingForTerminal).toEqual({ since: 5, stillBusy: true });
  s.applyControl("A", { sid: "s1", leased: true });
  expect(s.sessions.value[k]).toMatchObject({ readOnly: undefined, leased: true, waitingForTerminal: undefined });
});

test("an interjection (harelay drives only while the terminal's subagents run) comes from control broadcasts and sync replies", () => {
  const s = setup();
  s.applyAgentInfo("A", info([{ sid: "s1", state: "idle", resumeId: "R1" }]));
  const k = sessionKey("A", "s1");
  s.applyControl("A", { sid: "s1", leased: true, interjecting: true });
  expect(s.sessions.value[k]).toMatchObject({ leased: true, interjecting: true });
  s.applySync("A", { t: "sync_reply", reqId: "r", sid: "s1", truncated: false, pendingApprovals: [], events: [], leased: true });
  expect(s.sessions.value[k].interjecting).toBeUndefined();
  s.applyControl("A", { sid: "s1", leased: true, interjecting: true });
  s.applyControl("A", { sid: "s1", readOnly: { pid: 4242, by: "terminal" } });
  expect(s.sessions.value[k]).toMatchObject({ leased: undefined, interjecting: undefined });
});

test("a read-only transcript under the index's epoch survives index refreshes and takes live-tailed events", () => {
  // The reply epoch must equal the index epoch: a "-ro" epoch made each index refresh reset the view to loading.
  const s = setup(), k = sessionKey("A", "s1");
  const listed = () => ({ ...info([{ sid: "s1", state: "idle", resumeId: "R1", lastSeq: 2 }]), liveSessions: info([{ sid: "s1", state: "idle", resumeId: "R1", lastSeq: 2 }]).liveSessions.map((l) => ({ ...l, epoch: "E1" })) });
  s.applyAgentInfo("A", listed());
  s.applySync("A", { t: "sync_reply", reqId: "r", sid: "s1", truncated: false, pendingApprovals: [], epoch: "E1",
    events: [{ seq: 1, ev: { k: "user_text", text: "from terminal" } }, { seq: 2, ev: { k: "text", text: "reply" } }], readOnly: { pid: 1, by: "terminal" } });
  s.applyAgentInfo("A", listed());
  expect(s.sessions.value[k]).toMatchObject({ transcriptStatus: "ready", lastSeq: 2 });
  expect(s.applyEvent("A", { ...ev("s1", 3, { k: "text", text: "tailed" }), epoch: "E1" })).toBe("ok");
  expect(s.sessions.value[k].lastSeq).toBe(3);
});
