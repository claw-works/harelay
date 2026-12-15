import { afterEach, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClaudeAdapter } from "../src/adapters/claude";
import { encodeProjectDir, findTranscript, isHumanTurn, watchTranscript } from "../src/adapters/claude-transcript";
import { procStartOf, readLease, takeLease } from "../src/control-lease";
import { runLease } from "../src/lease-cli";

const linux = process.platform === "linux";
const SID = "6d1c3f0a-2b4e-4c8d-9e7f-0a1b2c3d4e5f";
const cleanup: (() => void)[] = [];
afterEach(() => { for (const f of cleanup.splice(0)) f(); });
const tmp = (p: string) => {
  const d = mkdtempSync(join(tmpdir(), p));
  cleanup.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
};
const until = async (ok: () => boolean, what = "condition") => {
  for (let i = 0; i < 400 && !ok(); i++) await Bun.sleep(5);
  if (!ok()) throw Error(`timed out waiting for ${what}`);
};

// Synthesized entries with the shape Claude Code 2.1.3xx writes (field names only; no real content).
const base = { sessionId: SID, cwd: "/work/proj", version: "2.1.346", userType: "external", isSidechain: false, parentUuid: null, timestamp: "2026-12-14T00:00:00.000Z" };
let n = 0;
const entry = (o: Record<string, unknown>): Record<string, any> & { uuid: string } => ({ ...base, uuid: `u-${++n}`, promptId: `p-${n}`, ...o });
const typed = (text: string) => entry({ type: "user", entrypoint: "cli", origin: { kind: "human" }, promptSource: "typed", permissionMode: "default", message: { role: "user", content: text } });
const LINES = {
  typed: typed("please run the tests"),
  queuedWhileBusy: entry({ type: "user", entrypoint: "cli", origin: { kind: "human" }, promptSource: "queued", message: { role: "user", content: "and then lint" } }),
  typedWithImage: entry({ type: "user", entrypoint: "cli", origin: { kind: "human" }, promptSource: "typed", message: { role: "user", content: [{ type: "image", source: {} }, { type: "text", text: "see this" }] } }),
  peerNotice: entry({ type: "user", entrypoint: "cli", isMeta: true, origin: { kind: "peer", from: "uds:/run/x.sock" }, promptSource: "system", message: { role: "user", content: "<cross-session-message from=\"harelay\">控制权已由 harelay 网页端接管</cross-session-message>" } }),
  peerNoticeNoMeta: entry({ type: "user", entrypoint: "cli", origin: { kind: "human" }, message: { role: "user", content: "<cross-session-message from=\"x\">hi</cross-session-message>" } }),
  loopWakeup: entry({ type: "user", entrypoint: "cli", wakeupSource: "loop_wakeup", scheduledTaskId: "t1", scheduledFireId: "f1", turnOrigin: "scheduled", message: { role: "user", content: "<command-message>loop</command-message>" } }),
  loopBody: entry({ type: "user", entrypoint: "cli", isMeta: true, wakeupSource: "loop_wakeup", message: { role: "user", content: [{ type: "text", text: "check the farm" }] } }),
  scheduleWakeup: entry({ type: "user", entrypoint: "cli", isMeta: true, promptSource: "system", wakeupSource: "schedule_wakeup", scheduledTaskId: "t2", message: { role: "user", content: "wake up" } }),
  taskNotification: entry({ type: "user", entrypoint: "cli", origin: { kind: "task-notification", producer: "session-task" }, promptSource: "system", message: { role: "user", content: "<task-notification><task-id>b1</task-id></task-notification>" } }),
  systemReminder: entry({ type: "user", entrypoint: "cli", isMeta: true, rowSource: "harness", message: { role: "user", content: "<system-reminder>x</system-reminder>" } }),
  toolResult: entry({ type: "user", entrypoint: "cli", toolUseResult: { stdout: "" }, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: "ok" }] } }),
  compactSummary: entry({ type: "user", entrypoint: "cli", isCompactSummary: true, isVisibleInTranscriptOnly: true, message: { role: "user", content: "summary" } }),
  harelaySdk: entry({ type: "user", entrypoint: "sdk-ts", promptSource: "sdk", message: { role: "user", content: "sent from the web" } }),
  harelaySdkHuman: entry({ type: "user", entrypoint: "sdk-ts", origin: { kind: "human" }, message: { role: "user", content: "never seen, but excluded" } }),
  otherSession: { ...typed("elsewhere"), sessionId: "another" },
  assistant: entry({ type: "assistant", entrypoint: "cli", message: { role: "assistant", content: [{ type: "text", text: "done" }] } }),
};

test("isHumanTurn: only lines a human typed into a terminal CLI", () => {
  const human = Object.entries(LINES).filter(([, e]) => isHumanTurn(e, SID)).map(([k]) => k);
  expect(human).toEqual(["typed", "queuedWhileBusy", "typedWithImage"]);
});

test("encodeProjectDir matches the SDK's directory names", () => {
  expect(encodeProjectDir("/home/u/my.proj")).toBe("-home-u-my-proj");
  const long = "/" + "a".repeat(250);
  expect(encodeProjectDir(long)).toMatch(/^-a{199}-[0-9a-z]+$/);
});

function project(cwd = tmp("harelay-cwd-")) {
  const projects = tmp("harelay-projects-"), dir = join(projects, encodeProjectDir(cwd));
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${SID}.jsonl`);
  return { projects, cwd, file, append: (...es: unknown[]) => appendFileSync(file, es.map((e) => JSON.stringify(e) + "\n").join("")) };
}

test("findTranscript: under the encoded cwd, else any project directory", async () => {
  const p = project();
  p.append(LINES.typed);
  expect(await findTranscript(SID, p.cwd, p.projects)).toBe(p.file);
  expect(await findTranscript(SID, "/elsewhere", p.projects)).toBe(p.file);
  expect(await findTranscript("missing", p.cwd, p.projects)).toBeUndefined();
});

test("watchTranscript: only lines appended after it starts, a partial line once complete", async () => {
  const p = project(), got: unknown[] = [];
  p.append(LINES.typed);
  const w = watchTranscript({ locate: async () => p.file, onEntry: (e) => got.push(e.uuid), pollMs: 5 });
  cleanup.push(() => w.close());
  await Bun.sleep(20);
  expect(got).toEqual([]);
  const line = JSON.stringify(LINES.assistant);
  appendFileSync(p.file, line.slice(0, 10));
  await Bun.sleep(20);
  expect(got).toEqual([]);
  appendFileSync(p.file, line.slice(10) + "\n");
  await until(() => got.length === 1, "entry");
  expect(got).toEqual([LINES.assistant.uuid]);
});

test("ClaudeAdapter.followTranscript: history, then new messages as events; onHuman for typed lines only", async () => {
  const p = project();
  p.append(LINES.typed, LINES.assistant);
  const history = [
    { type: "user", uuid: LINES.typed.uuid, session_id: SID, message: LINES.typed.message, parent_tool_use_id: null },
    { type: "assistant", uuid: LINES.assistant.uuid, session_id: SID, message: LINES.assistant.message, parent_tool_use_id: null },
  ];
  const a = new ClaudeAdapter({ projectsDir: p.projects, transcriptPollMs: 5 }, { query: (() => {}) as any, listSessions: (async () => []) as any, getSessionMessages: (async () => history) as any });
  const events: unknown[] = [];
  let humans = 0;
  const f = await a.followTranscript(p.cwd, SID, { history: true, onEvents: (evs) => events.push(...evs), onHuman: () => humans++ });
  cleanup.push(() => f.close());
  expect(f.history).toEqual([{ k: "user_text", text: "please run the tests" }, { k: "text", text: "done" }]);
  // none of these is a human: no takeback (the peer notice, loop wakeups, task notifications, harelay's own send...)
  p.append(LINES.peerNotice, LINES.loopWakeup, LINES.loopBody, LINES.scheduleWakeup, LINES.taskNotification, LINES.systemReminder, LINES.toolResult, LINES.harelaySdk, LINES.otherSession);
  const next = entry({ type: "assistant", entrypoint: "cli", message: { role: "assistant", content: [{ type: "text", text: "after the wakeup" }] } });
  p.append(next);
  await until(() => events.some((e: any) => e.text === "after the wakeup"), "tailed assistant text");
  expect(humans).toBe(0);
  p.append(LINES.typed); // already in history (same uuid): skipped
  const t2 = typed("terminal human");
  p.append(t2);
  await until(() => humans === 1, "human");
  await Bun.sleep(20);
  expect(humans).toBe(1);
  expect(events).toContainEqual({ k: "user_text", text: "terminal human" });
  expect(events.filter((e: any) => e.text === "please run the tests")).toHaveLength(0);
});

/** A process standing in for a terminal CLI with its ~/.claude/sessions record (status busy / idle). */
function terminal(dir: string, status: string) {
  const p = Bun.spawn(["sleep", "30"]);
  cleanup.push(() => p.kill("SIGKILL"));
  const write = (s: string) => writeFileSync(join(dir, `${p.pid}.json`), JSON.stringify({ pid: p.pid, sessionId: SID, procStart: procStartOf(p.pid), entrypoint: "cli", status: s }));
  write(status);
  return { pid: p.pid, set: write };
}

test.skipIf(!linux)("ClaudeAdapter: controlBusy follows the record's status; yieldControl hands the lease to the terminal without a notice", async () => {
  const home = tmp("harelay-lease-"), dir = tmp("harelay-cc-"), sent: string[] = [];
  const a = new ClaudeAdapter({ leaseHome: home, sessionsDir: dir, notifier: { notify: async (_t, text) => { sent.push(text); } } });
  const t = terminal(dir, "busy");
  expect(await a.controlBusy(SID)).toBe("turn");
  t.set("idle");
  expect(await a.controlBusy(SID)).toBe(false);
  expect(await a.yieldControl(SID)).toBe(false); // not ours to give
  expect(await a.takeControl(SID)).toBe(true); // already warned: no notice
  expect(sent).toEqual([]);
  expect(await a.yieldControl(SID)).toBe(true);
  expect(readLease(home, SID)).toMatchObject({ owner_pid: t.pid, by: "terminal" });
  expect(sent).toEqual([]);
});

test.skipIf(!linux)("harelay lease takeover refuses a mid-turn terminal unless --force (which interrupts nothing)", async () => {
  const home = tmp("harelay-lease-"), dir = tmp("harelay-cc-"), sent: string[] = [], lines: string[] = [];
  const out = (s: string) => lines.push(s);
  const agent = Bun.spawn(["sleep", "30"]);
  cleanup.push(() => agent.kill("SIGKILL"));
  const t = terminal(dir, "busy");
  takeLease(home, SID, t.pid, procStartOf(t.pid), "terminal");
  const deps = { notifier: { notify: async (_t: unknown, text: string) => { sent.push(text); } }, sessionsDir: dir, agents: async () => [{ pid: agent.pid, procStart: procStartOf(agent.pid) }] };
  expect(await runLease(home, ["takeover", SID], undefined, out, out, deps)).toBe(1);
  expect(lines.at(-1)).toContain("--force");
  expect(readLease(home, SID)).toMatchObject({ owner_pid: t.pid });
  expect(sent).toEqual([]);
  expect(await runLease(home, ["takeover", SID, "--force"], undefined, out, out, deps)).toBe(0);
  expect(readLease(home, SID)).toMatchObject({ owner_pid: agent.pid, by: "harelay" });
  expect(sent).toHaveLength(1);
});

/** A terminal record with cwd and startedAt, as Claude Code writes it, idle unless told otherwise. */
function terminalAt(dir: string, cwd: string, status = "idle") {
  const p = Bun.spawn(["sleep", "30"]);
  cleanup.push(() => p.kill("SIGKILL"));
  writeFileSync(join(dir, `${p.pid}.json`), JSON.stringify({ pid: p.pid, sessionId: SID, procStart: procStartOf(p.pid), entrypoint: "cli", cwd, status, startedAt: Date.now() - 60_000 }));
  return p.pid;
}
const now = (s = 0) => new Date(Date.now() - 30_000 + s * 1000).toISOString();
const launchAgent = (useId: string, agentId: string) => [
  entry({ type: "assistant", entrypoint: "cli", timestamp: now(), message: { role: "assistant", content: [{ type: "tool_use", id: useId, name: "Agent", input: { prompt: "p", run_in_background: true } }] } }),
  entry({ type: "user", entrypoint: "cli", timestamp: now(1), toolUseResult: { isAsync: true, status: "async_launched", agentId }, message: { role: "user", content: [{ type: "tool_result", tool_use_id: useId, content: [{ type: "text", text: `agentId: ${agentId}` }] }] } }),
];
const agentDone = (agentId: string) => entry({ type: "user", entrypoint: "cli", timestamp: now(2), origin: { kind: "task-notification", producer: "session-task" }, promptSource: "system",
  message: { role: "user", content: `<task-notification>\n<task-id>${agentId}</task-id>\n<status>completed</status>\n</task-notification>` } });
const bgBash = [
  entry({ type: "assistant", entrypoint: "cli", timestamp: now(), message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_b", name: "Bash", input: { command: "sleep 99", run_in_background: true } }] } }),
  entry({ type: "user", entrypoint: "cli", timestamp: now(1), toolUseResult: { backgroundTaskId: "b1" }, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_b", content: "running in background" }] } }),
];

test.skipIf(!linux)("ClaudeAdapter.controlBusy: 'subagent' while an idle terminal's subagent runs, false once it completes; background Bash never counts", async () => {
  const p = project(), dir = tmp("harelay-cc-");
  const a = new ClaudeAdapter({ leaseHome: tmp("harelay-lease-"), sessionsDir: dir, projectsDir: p.projects });
  terminalAt(dir, p.cwd);
  p.append(LINES.typed, ...bgBash);
  expect(await a.controlBusy(SID)).toBe(false);
  p.append(...launchAgent("toolu_a", "a1"));
  expect(await a.controlBusy(SID)).toBe("subagent");
  p.append(agentDone("a1"));
  expect(await a.controlBusy(SID)).toBe(false);
  // a background-task completion arriving while harelay holds the lease is no human input (no takeback)
  expect(isHumanTurn(agentDone("a1"), SID)).toBe(false);
});

test.skipIf(!linux)("harelay lease takeover: a terminal with a running subagent needs --force, whose notice asks for TaskStop", async () => {
  const p = project(), home = tmp("harelay-lease-"), dir = tmp("harelay-cc-"), sent: string[] = [], lines: string[] = [];
  const out = (s: string) => lines.push(s);
  const agent = Bun.spawn(["sleep", "30"]);
  cleanup.push(() => agent.kill("SIGKILL"));
  terminalAt(dir, p.cwd);
  p.append(...launchAgent("toolu_a", "a1"));
  const deps = { notifier: { notify: async (_t: unknown, text: string) => { sent.push(text); } }, sessionsDir: dir, projectsDir: p.projects, agents: async () => [{ pid: agent.pid, procStart: procStartOf(agent.pid) }] };
  expect(await runLease(home, ["takeover", SID], undefined, out, out, deps)).toBe(1);
  expect(lines.at(-1)).toContain("subagents");
  expect(sent).toEqual([]);
  expect(await runLease(home, ["takeover", SID, "--force"], undefined, out, out, deps)).toBe(0);
  expect(readLease(home, SID)).toMatchObject({ owner_pid: agent.pid, by: "harelay" });
  expect(sent).toEqual([expect.stringContaining("TaskStop")]);
});
