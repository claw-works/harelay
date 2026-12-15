import { expect, test } from "bun:test";
import { botActivities, isActive, sessionActivity } from "../src/lib/activity";
import {
  closeTab, filterSessions, groupOf, sideGroups, isHidden, keepTabs, langOf, mayReplace, openTab, parseDiff, poll, relativeTime, replaceTab, shortcut, shouldSend, tabKey, treeChurn, workspaceRoot, type Tab,
} from "../src/lib/desktop";
import type { WsRoot } from "@harelay/protocol";
import type { SessionView } from "../src/lib/store";

const sv = (sid: string, o: Partial<SessionView> = {}): SessionView => ({
  agentId: "A", sid, harness: "fake", cwd: "/x", state: "idle", title: sid, epoch: "", transcriptStatus: "ready", events: [], lastSeq: 0, pending: [], updatedAt: 1, ...o,
});
const projects = [{ id: "p1", name: "Alpha", path: "/a", color: "", createdAt: 1 }, { id: "p2", name: "Beta", path: "/b", color: "", createdAt: 1 }];
const bots = [{ id: "b1", name: "Helper", avatar: "", color: "", harness: "fake", instructions: "", createdAt: 1 }];
const o = { projects, bots };

test("bot activity follows its busiest session on its own worker, including a waking chat or automation", () => {
  const sessions = [
    sv("main", { botId: "b1" }),
    sv("project", { botId: "b1", projectId: "p1", state: "running" }),
    sv("task", { botId: "b1", automation: true, state: "waiting_approval" }),
    sv("main", { agentId: "B", botId: "b1", state: "dormant" }),
    sv("idle", { botId: "b2" }),
    sv("unrelated", { state: "running" }),
  ];
  for (const rows of [sessions, [...sessions].reverse()]) {
    expect(botActivities(rows, {"B/main": true})).toEqual(new Map([["A/b1", "waiting_approval"], ["B/b1", "waking"]]));
  }
  expect(botActivities(sessions.filter(s => s.sid !== "task"), {}).get("A/b1")).toBe("running");
  expect(sessionActivity(sv("old", {state:"dormant"}), false)).toBe("dormant");
  expect(isActive("offline")).toBe(false);
});

test("sideGroups: waiting and running on top, idle under their project, the rest under other; bot main chats left out", () => {
  expect(["waiting_approval", "running", "idle", "dormant", "dead"].map((s) => groupOf(s as any))).toEqual(["needs", "running", "idle", "idle", "idle"]);
  const g = sideGroups([
    sv("run", { state: "running", projectId: "p1" }), sv("p1a", { projectId: "p1" }), sv("ask", { state: "waiting_approval", botId: "b1" }),
    sv("p2a", { projectId: "p2", state: "dormant" }), sv("gone", { projectId: "removed" }), sv("plain"), sv("main", { botId: "b1" }), sv("home", { botId: "b1" }),
  ], projects, [{ ...bots[0], mainSessionId: "main" }]);
  expect(g.needs.map((s) => s.sid)).toEqual(["ask"]);
  expect(g.running.map((s) => s.sid)).toEqual(["run"]);
  expect(Object.fromEntries(Object.entries(g.byProject).map(([k, v]) => [k, v.map((s) => s.sid)]))).toEqual({ p1: ["p1a"], p2: ["p2a"] });
  expect(g.other.map((s) => s.sid)).toEqual(["gone", "plain", "home"]);
});

test("filterSessions: project, case-insensitive search over title/project/bot, newest first", () => {
  const list = [sv("old", { title: "Fix Bug", projectId: "p1", updatedAt: 1 }), sv("new", { title: "other", projectId: "p2", updatedAt: 9 }), sv("bot", { title: "chat", botId: "b1", updatedAt: 5 })];
  expect(filterSessions(list, o).map((s) => s.sid)).toEqual(["new", "bot", "old"]);
  expect(filterSessions(list, { ...o, projectId: "p1" }).map((s) => s.sid)).toEqual(["old"]);
  expect(filterSessions(list, { ...o, search: "FIX" }).map((s) => s.sid)).toEqual(["old"]);
  expect(filterSessions(list, { ...o, search: "beta" }).map((s) => s.sid)).toEqual(["new"]);
  expect(filterSessions(list, { ...o, search: "helper" }).map((s) => s.sid)).toEqual(["bot"]);
  expect(filterSessions(list, { ...o, search: "zzz" })).toEqual([]);
  expect(filterSessions(list, { ...o, projectId: "p2", search: "fix" })).toEqual([]);
});

const t = (sid: string): Tab => ({ kind: "session", agentId: "A", sid });
test("openTab appends or activates the existing one", () => {
  expect(openTab([], t("a"))).toEqual({ tabs: [t("a")], active: 0 });
  expect(openTab([t("a")], t("b"))).toEqual({ tabs: [t("a"), t("b")], active: 1 });
  const tabs = [t("a"), t("b")];
  expect(openTab(tabs, t("a"))).toEqual({ tabs, active: 0 });
});

test("replaceTab swaps the active tab, activates an open one, appends when none is active", () => {
  expect(replaceTab([], -1, t("a"))).toEqual({ tabs: [t("a")], active: 0 });
  expect(replaceTab([t("a"), t("b")], 0, t("c"))).toEqual({ tabs: [t("c"), t("b")], active: 0 });
  const tabs = [t("a"), t("b")];
  expect(replaceTab(tabs, 0, t("b"))).toEqual({ tabs, active: 1 });
});

test("closeTab: right neighbour, else left, else none; other tabs keep the active one", () => {
  const abc = [t("a"), t("b"), t("c")];
  expect(closeTab(abc, 1, 1)).toEqual({ tabs: [t("a"), t("c")], active: 1 });
  expect(closeTab(abc, 2, 2)).toEqual({ tabs: [t("a"), t("b")], active: 1 });
  expect(closeTab(abc, 0, 0)).toEqual({ tabs: [t("b"), t("c")], active: 0 });
  expect(closeTab(abc, 2, 0)).toEqual({ tabs: [t("b"), t("c")], active: 1 });
  expect(closeTab(abc, 0, 2)).toEqual({ tabs: [t("a"), t("b")], active: 0 });
  expect(closeTab([t("a")], 0, 0)).toEqual({ tabs: [], active: -1 });
  expect(closeTab(abc, 1, 5)).toEqual({ tabs: abc, active: 1 });
});

test("relativeTime", () => {
  const now = 10_000_000_000;
  const ago = (s: number) => relativeTime(now - s * 1000, now);
  expect([ago(5), ago(180), ago(7200), ago(5 * 86400), ago(21 * 86400), ago(-5)]).toEqual(["刚刚", "3分", "2时", "5天", "3周", "刚刚"]);
});

test("shortcut: Cmd or Ctrl, no shift", () => {
  const e = (key: string, x: object = { metaKey: true }) => shortcut({ key, code: "", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...x });
  expect([e("k"), e("N"), e("w"), e("1"), e("9")]).toEqual(["search", "new", "close", { tab: 0 }, { tab: 8 }]);
  expect(e("k", { ctrlKey: true })).toBe("search");
  expect(e("k", {})).toBeNull();
  expect(e("0")).toBeNull();
  expect(e("k", { metaKey: true, shiftKey: true })).toBeNull();
});

test("shortcut: Alt/Option matched on code, since Option changes key on macOS", () => {
  const e = (code: string, x: object = {}) => shortcut({ key: "˚", code, metaKey: false, ctrlKey: false, altKey: true, shiftKey: false, ...x });
  expect([e("KeyK"), e("KeyN"), e("KeyW"), e("Digit1"), e("Digit9")]).toEqual(["search", "new", "close", { tab: 0 }, { tab: 8 }]);
  expect([e("Digit0"), e("KeyT"), e("KeyK", { shiftKey: true })]).toEqual([null, null, null]);
  expect(e("KeyK", { ctrlKey: true })).toBeNull(); // AltGr on Windows is Ctrl+Alt
  expect(e("KeyK", { metaKey: true })).toBeNull();
});

test("shortcut: in a macOS text field Ctrl edits text, ⌘ and Option still work", () => {
  const e = (x: object) => shortcut({ key: "k", code: "KeyK", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...x }, true);
  expect(e({ ctrlKey: true })).toBeNull();
  expect(e({ metaKey: true })).toBe("search");
  expect(e({ altKey: true })).toBe("search");
});

test("shouldSend: Enter on desktop, Ctrl/⌘+Enter on the phone, never while composing", () => {
  const k = (x: object = {}) => ({ key: "Enter", shiftKey: false, ctrlKey: false, metaKey: false, isComposing: false, keyCode: 13, ...x });
  expect([shouldSend(k(), true), shouldSend(k({ shiftKey: true }), true), shouldSend(k({ key: "a" }), true)]).toEqual([true, false, false]);
  expect([shouldSend(k(), false), shouldSend(k({ ctrlKey: true }), false), shouldSend(k({ metaKey: true }), false)]).toEqual([false, true, true]);
  expect([shouldSend(k({ isComposing: true }), true), shouldSend(k({ keyCode: 229 }), true), shouldSend(k({ keyCode: 229, metaKey: true }), false)]).toEqual([false, false, false]);
});

test("keepTabs keeps the active tab, else the next survivor, else none", () => {
  const abcd = [t("a"), t("b"), t("c"), t("d")];
  const no = (...sids: string[]) => (x: Tab) => x.kind !== "session" || !sids.includes(x.sid);
  expect(keepTabs(abcd, 2, no("x"))).toEqual({ tabs: abcd, active: 2 });
  expect(keepTabs(abcd, 2, no("a"))).toEqual({ tabs: [t("b"), t("c"), t("d")], active: 1 });
  expect(keepTabs(abcd, 1, no("b"))).toEqual({ tabs: [t("a"), t("c"), t("d")], active: 1 });
  expect(keepTabs(abcd, 3, no("d"))).toEqual({ tabs: [t("a"), t("b"), t("c")], active: 2 });
  expect(keepTabs(abcd, 1, no("a", "b", "c", "d"))).toEqual({ tabs: [], active: -1 });
});

const f = (path: string, root: WsRoot = { project: "p1" }): Tab => ({ kind: "file", agentId: "A", root, path });
test("tabKey tells session, file and diff tabs apart, and the same path under different roots", () => {
  const keys = [t("x"), f("x"), f("x", { bot: "p1" }), f("x", { project: "p2" }), { kind: "diff", agentId: "A", root: { project: "p1" }, path: "x" } as Tab,
    { kind: "diff", agentId: "A", root: { project: "p1" } } as Tab].map(tabKey);
  expect(new Set(keys).size).toBe(keys.length);
  expect(openTab(openTab([], f("a.ts")).tabs, f("a.ts"))).toEqual({ tabs: [f("a.ts")], active: 0 });
});

test("workspaceRoot: project filter, else the file tab's root, else the session's project, else its bot", () => {
  const session = { projectId: "s1", botId: "b1" };
  expect(workspaceRoot({ projectFilter: "pf", tab: f("a", { bot: "b9" }), session })).toEqual({ project: "pf" });
  expect(workspaceRoot({ projectFilter: null, tab: f("a", { bot: "b9" }), session })).toEqual({ bot: "b9" });
  expect(workspaceRoot({ projectFilter: null, tab: t("x"), session })).toEqual({ project: "s1" });
  expect(workspaceRoot({ projectFilter: null, tab: t("x"), session: { botId: "b1" } })).toEqual({ bot: "b1" });
  expect(workspaceRoot({ projectFilter: null, tab: t("x"), session: {} })).toBeNull();
  expect(workspaceRoot({ projectFilter: null })).toBeNull();
});

test("langOf", () => {
  expect(langOf("src/a.tsx")).toBe("typescript");
  expect(langOf("x/Dockerfile")).toBe("dockerfile");
  expect(langOf("A.PY")).toBe("python");
  expect(langOf("README")).toBeUndefined();
  expect(langOf("a.unknown")).toBeUndefined();
});

test("parseDiff classifies lines", () => {
  const d = "diff --git a/x b/x\nindex 1..2 100644\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-old\n+new\n same\nnew file mode 100644\ndeleted file mode 100644";
  expect(parseDiff(d).map((l) => l.kind)).toEqual(["meta", "meta", "meta", "meta", "hunk", "del", "add", "ctx", "meta", "meta"]);
  expect(parseDiff("+a")[0]).toEqual({ kind: "add", text: "+a" });
});

test("isHidden", () => {
  for (const n of [".git", ".env", "node_modules", "dist", ".DS_Store"]) expect(isHidden(n)).toBe(true);
  for (const n of ["src", "a.ts", "distx"]) expect(isHidden(n)).toBe(false);
});

test("poll: runs at once, waits between runs, pauses while hidden, stops on false or stop()", async () => {
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const doc = Object.assign(new EventTarget(), { visibilityState: "visible" });
  let n = 0, more = true;
  const stop = poll(async () => { n++; await wait(5); return more; }, 20, doc);
  expect(n).toBe(1);
  doc.dispatchEvent(new Event("visibilitychange")); // while running: no second run
  doc.dispatchEvent(new Event("visibilitychange"));
  await wait(40);
  expect(n).toBe(2);
  doc.visibilityState = "hidden";
  await wait(60);
  expect(n).toBe(2);
  doc.visibilityState = "visible";
  doc.dispatchEvent(new Event("visibilitychange"));
  doc.dispatchEvent(new Event("visibilitychange")); // repeated events do not stack runs
  expect(n).toBe(3);
  more = false;
  await wait(60);
  expect(n).toBe(3);
  stop();

  let m = 0;
  const stop2 = poll(async () => { m++; return true; }, 10, doc);
  stop2();
  await wait(40);
  expect(m).toBe(1);
});

test("mayReplace: dirty tabs never, chat tabs not from the workspace pane", () => {
  const s: Tab = { kind: "session", agentId: "A", sid: "s" };
  const f: Tab = { kind: "file", agentId: "A", root: { project: "p" }, path: "a" };
  const d: Tab = { kind: "diff", agentId: "A", root: { project: "p" } };
  expect(mayReplace({kind:"library",agentId:"A",category:"upload",folder:""}, false, false)).toBe(false);
  expect(mayReplace(undefined, false, false)).toBe(false);
  expect(mayReplace(s, false, false)).toBe(true);
  expect(mayReplace(s, false, true)).toBe(false);
  expect(mayReplace(f, false, true)).toBe(true);
  expect(mayReplace(d, false, true)).toBe(true);
  expect(mayReplace(f, true, true)).toBe(false);
  expect(mayReplace(f, true, false)).toBe(false);
});

test("treeChurn ignores modifications and order", () => {
  const a = treeChurn([{ path: "b", status: "??" }, { path: "a", status: "M" }, { path: "c", status: "D" }]);
  expect(a).toBe(treeChurn([{ path: "c", status: "D" }, { path: "b", status: "??" }, { path: "z", status: "M" }]));
  expect(a).not.toBe(treeChurn([{ path: "b", status: "??" }]));
  expect(treeChurn([{ path: "a", status: "M" }])).toBe("");
});
