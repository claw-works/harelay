import { afterEach, expect, test } from "bun:test";
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SubagentTracker, SubagentWatch, taskNotifications } from "../src/adapters/claude-subagents";

// Synthesized entries with the field names Claude Code 2.1.3xx writes (no real content).
const SID = "0b7e2c1d-4f3a-4e5b-8c9d-1a2b3c4d5e6f";
const T0 = Date.parse("2026-12-14T10:00:00.000Z");
const at = (s: number) => new Date(T0 + s * 1000).toISOString();
let n = 0;
const row = (o: Record<string, unknown>, s = 1) => ({ sessionId: SID, isSidechain: false, entrypoint: "cli", uuid: `u-${++n}`, timestamp: at(s), ...o });
const use = (id: string, name: string, input: Record<string, unknown> = {}, s = 1) =>
  row({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id, name, input }] } }, s);
const result = (id: string, toolUseResult: unknown, text = "ok", s = 2, extra: Record<string, unknown> = {}) =>
  row({ type: "user", toolUseResult, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: [{ type: "text", text }], ...extra }] } }, s);
const note = (o: { task?: string; use?: string; status?: string; event?: string }) =>
  `<task-notification>\n${o.task ? `<task-id>${o.task}</task-id>\n` : ""}${o.use ? `<tool-use-id>${o.use}</tool-use-id>\n` : ""}${o.status ? `<status>${o.status}</status>\n` : ""}${o.event ? `<event>${o.event}</event>\n` : ""}<summary>x</summary>\n</task-notification>`;
const notified = (text: string, s = 3) => row({ type: "user", origin: { kind: "task-notification", producer: "session-task" }, promptSource: "system", message: { role: "user", content: text } }, s);
const bgAgent = (useId: string, agentId: string, s = 1) => [
  use(useId, "Agent", { description: "d", prompt: "p", run_in_background: true }, s),
  result(useId, { isAsync: true, status: "async_launched", agentId }, `Async agent launched successfully.\nagentId: ${agentId}`, s + 1),
];
const q = { since: T0, entrypoint: "cli", now: T0 + 60_000, quietMs: 20_000 };
const track = (...rows: Record<string, unknown>[]) => {
  const t = new SubagentTracker();
  for (const r of rows) t.feed(r);
  return t.active(q);
};

test("taskNotifications reads task id, tool-use id and status; a Monitor event has no status", () => {
  expect(taskNotifications(note({ task: "a1", use: "toolu_1", status: "completed" }))).toEqual([{ taskId: "a1", toolUseId: "toolu_1", status: "completed" }]);
  expect(taskNotifications(note({ task: "m1", event: "line" }))).toEqual([{ taskId: "m1", toolUseId: undefined, status: undefined }]);
  expect(taskNotifications("plain text")).toEqual([]);
});

test("a background subagent runs until its task-notification with a final status (completed / failed / killed / stopped)", () => {
  expect(track(...bgAgent("toolu_a", "a1"))).toEqual(["background subagent a1"]);
  for (const status of ["completed", "failed", "killed", "stopped"]) expect(track(...bgAgent("toolu_a", "a1"), notified(note({ task: "a1", use: "toolu_a", status })))).toEqual([]);
  // matched by the launching tool_use id alone, too
  expect(track(...bgAgent("toolu_a", "a1"), notified(note({ use: "toolu_a", status: "completed" })))).toEqual([]);
});

test("a notification queued while the main turn was busy (attachment queued_command / queue-operation enqueue) ends it too", () => {
  const queued = row({ type: "attachment", attachment: { type: "queued_command", prompt: note({ task: "a1", status: "completed" }), commandMode: "task-notification" } });
  expect(track(...bgAgent("toolu_a", "a1"), queued)).toEqual([]);
  const enqueue = { type: "queue-operation", operation: "enqueue", timestamp: at(5), sessionId: SID, content: note({ task: "a1", status: "completed" }) };
  expect(track(...bgAgent("toolu_a", "a1"), enqueue)).toEqual([]);
});

test("unknown status, a Monitor event or a different task id does not end a subagent (unknown = running)", () => {
  expect(track(...bgAgent("toolu_a", "a1"), notified(note({ task: "a1", status: "paused" })))).toHaveLength(1);
  expect(track(...bgAgent("toolu_a", "a1"), notified(note({ task: "a1", event: "tick" })))).toHaveLength(1);
  expect(track(...bgAgent("toolu_a", "a1"), notified(note({ task: "b9", status: "completed" })))).toHaveLength(1);
  // an async result without an agent id: running until a notification names its tool_use id
  const noId = [use("toolu_x", "Task", { run_in_background: true }), result("toolu_x", { status: "async_launched" }, "launched")];
  expect(track(...noId)).toEqual(["background subagent toolu_x"]);
  expect(track(...noId, notified(note({ use: "toolu_x", status: "completed" })))).toEqual([]);
});

test("a foreground subagent runs until its tool_result; an error result launches nothing", () => {
  expect(track(use("toolu_f", "Agent", { prompt: "p" }))).toEqual(["subagent tool_use toolu_f without result"]);
  expect(track(use("toolu_f", "Agent", { prompt: "p" }), result("toolu_f", { status: "completed", content: [] }, "the answer"))).toEqual([]);
  expect(track(use("toolu_f", "Agent", { run_in_background: true }), result("toolu_f", undefined, "denied", 2, { is_error: true }))).toEqual([]);
});

test("background tasks are not subagents: background Bash, a Bash moved to the background, Monitor never count", () => {
  expect(track(
    use("toolu_b", "Bash", { command: "sleep 99", run_in_background: true }),
    result("toolu_b", { stdout: "", backgroundTaskId: "b1" }, "Command running in background with ID: b1."),
    use("toolu_t", "Bash", { command: "make" }),
    result("toolu_t", { backgroundTaskId: "b2", timedOutAfterMs: 120000 }, "moved to the background (ID: b2)"),
    use("toolu_m", "Monitor", { command: "tail -F x" }),
    result("toolu_m", { taskId: "m1", timeoutMs: 1800000, persistent: true }, "Monitor started (task m1)"),
    row({ type: "attachment", attachment: { type: "task_status", taskId: "b1", taskType: "local_bash", status: "running" } }),
  )).toEqual([]);
});

test("TaskStop ends a subagent; SendMessage to a finished one resumes it; task_status restates or ends it", () => {
  const done = [...bgAgent("toolu_a", "a1"), notified(note({ task: "a1", status: "completed" }))];
  expect(track(...bgAgent("toolu_a", "a1"), use("toolu_s", "TaskStop", { task_id: "a1" }, 4), result("toolu_s", { message: "stopped", task_id: "a1" }, "ok", 5))).toEqual([]);
  expect(track(...bgAgent("toolu_a", "a1"), use("toolu_s", "TaskStop", { task_id: "a1" }, 4), result("toolu_s", undefined, "no such task", 5, { is_error: true }))).toHaveLength(1);
  const resumed = [...done, use("toolu_m", "SendMessage", { to: "a1", message: "more" }, 6), result("toolu_m", undefined, "{\"success\":true}", 7)];
  expect(track(...resumed)).toEqual(["background subagent a1"]);
  expect(track(...resumed, notified(note({ task: "a1", status: "completed" }), 9))).toEqual([]);
  // SendMessage to something that is no subagent of ours changes nothing
  expect(track(use("toolu_m", "SendMessage", { to: "peer-x", message: "hi" }), result("toolu_m", undefined, "ok"))).toEqual([]);
  const status = (s: string) => row({ type: "attachment", attachment: { type: "task_status", taskId: "a1", taskType: "local_agent", status: s } }, 8);
  expect(track(...bgAgent("toolu_a", "a1"), status("completed"))).toEqual([]);
  expect(track(...done, status("running"))).toEqual(["background subagent a1"]);
});

test("only launches by this terminal process count: before its start, or harelay's own SDK rows, are ignored", () => {
  const t = new SubagentTracker();
  for (const r of bgAgent("toolu_old", "old", -600)) t.feed(r); // a previous process: in-process subagents died with it
  for (const r of bgAgent("toolu_sdk", "sdk", 5)) t.feed({ ...r, entrypoint: "sdk-ts" }); // harelay's own child
  expect(t.active(q)).toEqual([]);
  expect(t.active({ ...q, entrypoint: "sdk-ts" })).toEqual(["background subagent sdk"]); // unless the terminal is one
  expect(t.active({ ...q, since: undefined })).toEqual(["background subagent old"]); // start unknown: every launch counts
  const noTs = new SubagentTracker();
  for (const r of bgAgent("toolu_n", "n1")) noTs.feed({ ...r, timestamp: undefined });
  expect(noTs.active(q)).toEqual(["background subagent n1"]);
});

test("sidechain rows keep it busy while recent", () => {
  const side = row({ type: "assistant", isSidechain: true, agentId: "a1", message: { role: "assistant", content: [] } }, 50);
  expect(track(side)).toEqual(["recent sidechain activity"]);
  const t = new SubagentTracker();
  t.feed(side);
  expect(t.active({ ...q, now: T0 + 50_000 + 25_000 })).toEqual([]);
});

const cleanup: (() => void)[] = [];
afterEach(() => { for (const f of cleanup.splice(0)) f(); });

function transcript() {
  const dir = mkdtempSync(join(tmpdir(), "harelay-sub-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, `${SID}.jsonl`);
  writeFileSync(path, "");
  return { dir, path, append: (...rows: unknown[]) => appendFileSync(path, rows.map((r) => JSON.stringify(r) + "\n").join("")) };
}

test("SubagentWatch reads the transcript incrementally and checks the subagent transcripts' mtimes", async () => {
  const { dir, path, append } = transcript(), w = new SubagentWatch(20_000), now = Date.now();
  const o = { since: now - 60_000, entrypoint: "cli", now };
  const recent = (s: number) => new Date(now - 30_000 + s * 1000).toISOString();
  append(...bgAgent("toolu_a", "a1").map((r) => ({ ...r, timestamp: recent(0) })));
  expect(await w.active(path, o)).toEqual(["background subagent a1"]);
  appendFileSync(path, JSON.stringify(notified(note({ task: "a1", status: "completed" }))).slice(0, 40)); // half a line
  expect(await w.active(path, o)).toEqual(["background subagent a1"]);
  appendFileSync(path, JSON.stringify(notified(note({ task: "a1", status: "completed" }))).slice(40) + "\n");
  expect(await w.active(path, o)).toEqual([]);
  // a subagent transcript written just now keeps it busy; an old one does not
  const subs = join(dir, SID, "subagents");
  mkdirSync(subs, { recursive: true });
  writeFileSync(join(subs, "agent-a1.jsonl"), "{}\n");
  writeFileSync(join(subs, "agent-a1.meta.json"), "{}");
  expect(await w.active(path, o)).toEqual([expect.stringContaining("agent-a1.jsonl")]);
  utimesSync(join(subs, "agent-a1.jsonl"), (now - 60_000) / 1000, (now - 60_000) / 1000);
  expect(await w.active(path, o)).toEqual([]);
  expect(await w.active(undefined, o)).toEqual([]); // no transcript yet: nothing launched
});

test.skipIf(process.platform !== "linux" || process.getuid?.() === 0)("an unreadable transcript counts as a running subagent", async () => {
  const { path, append } = transcript();
  append(...bgAgent("toolu_a", "a1"));
  chmodSync(path, 0);
  cleanup.unshift(() => chmodSync(path, 0o600));
  expect(await new SubagentWatch().active(path, { now: Date.now() })).toEqual([expect.stringContaining("unreadable")]);
});
