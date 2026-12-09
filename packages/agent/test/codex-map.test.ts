import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { mapCodexHistory, mapCodexNotification } from "../src/adapters/codex-map";

const lines = readFileSync(join(import.meta.dir, "fixtures/codex.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
const notes = lines.filter((m) => m.id === undefined);
const THREAD = "01a25633-1e18-7762-8691-b5782fc7fc49";
const CMD = "call_b4610ff39ea153b894615dcf945bd4e3";

test("fixture notifications map to the OK turn and the command turn", () => {
  const mapped = notes.map((m) => mapCodexNotification(m.method, m.params));
  expect(mapped.every((r) => r.threadId === THREAD)).toBe(true);
  expect(mapped[0].turnId).toBe("01a25633-1e66-7f90-ac15-df6e89761ed0");
  expect(mapped.flatMap((r) => r.events)).toEqual([
    { k: "text_delta", text: "OK" },
    { k: "text", text: "OK" },
    { k: "turn_end", status: "completed" },
    { k: "text_delta", text: "I’ll run the command in the current directory." },
    { k: "text", text: "I’ll run the command in the current directory." },
    { k: "tool_call", callId: CMD, tool: "Bash", input: { command: "/bin/zsh -lc 'touch codex-probe.txt'", cwd: "/work" } },
    { k: "tool_result", callId: CMD, ok: true, output: "exit code 0" },
    { k: "text_delta", text: "DONE" },
    { k: "text", text: "DONE" },
    { k: "turn_end", status: "completed" },
  ]);
});

test("turn status, errors, file changes, other tools and ignored items", () => {
  const ev = (method: string, params: any) => mapCodexNotification(method, { threadId: "t", ...params }).events;
  expect(ev("turn/completed", { turn: { id: "u", status: "interrupted", error: null } })).toEqual([{ k: "turn_end", status: "interrupted" }]);
  expect(mapCodexNotification("turn/completed", { threadId: "t", turn: { id: "u", status: "completed", error: null } }).turnId).toBe("u");
  expect(ev("turn/completed", { turn: { id: "u", status: "inProgress", error: { message: "boom" } } })).toEqual([{ k: "turn_end", status: "failed", error: "boom" }]);
  expect(ev("error", { error: { message: "retrying" }, willRetry: true })).toEqual([]);
  expect(ev("error", { error: { message: "dead" }, willRetry: false })).toEqual([{ k: "error", message: "dead" }]);
  const changes = [{ path: "/work/a", kind: { type: "add" }, diff: "+x" }];
  expect(ev("item/started", { item: { type: "fileChange", id: "f", changes, status: "inProgress" } })).toEqual([{ k: "tool_call", callId: "f", tool: "Edit", input: changes }]);
  expect(ev("item/completed", { item: { type: "fileChange", id: "f", changes, status: "declined" } })).toEqual([{ k: "tool_result", callId: "f", ok: false, output: "declined" }]);
  expect(ev("item/completed", { item: { type: "commandExecution", id: "c", command: "false", cwd: "/w", status: "failed", aggregatedOutput: null, exitCode: 1 } }))
    .toEqual([{ k: "tool_result", callId: "c", ok: false, output: "exit code 1" }]);
  const web = { type: "webSearch", id: "w", query: "q", status: "completed" };
  expect(ev("item/started", { item: web })).toEqual([{ k: "tool_call", callId: "w", tool: "webSearch", input: web }]);
  expect(ev("item/completed", { item: web })).toEqual([{ k: "tool_result", callId: "w", ok: true, output: "" }]);
  for (const type of ["reasoning", "plan", "userMessage", "contextCompaction", "hookPrompt", "sleep", "subAgentActivity"]) {
    expect(ev("item/started", { item: { type, id: "x" } })).toEqual([]);
    expect(ev("item/completed", { item: { type, id: "x" } })).toEqual([]);
  }
  expect(ev("thread/tokenUsage/updated", {})).toEqual([]);
});

test("history maps user, agent and tool items in order", () => {
  const turns = [[0, 7], [7]].map(([a, b]) => ({
    id: "u", status: "completed", error: null,
    items: notes.slice(a, b).filter((m) => m.method === "item/completed").map((m) => m.params.item),
  }));
  expect(mapCodexHistory({ id: THREAD, turns } as any)).toEqual([
    { k: "user_text", text: "Reply with exactly the word OK and nothing else." },
    { k: "text", text: "OK" },
    { k: "user_text", text: "Run the shell command `touch codex-probe.txt` in the current directory, then reply with the single word DONE." },
    { k: "text", text: "I’ll run the command in the current directory." },
    { k: "tool_call", callId: CMD, tool: "Bash", input: { command: "/bin/zsh -lc 'touch codex-probe.txt'", cwd: "/work" } },
    { k: "tool_result", callId: CMD, ok: true, output: "exit code 0" },
    { k: "text", text: "DONE" },
  ]);
});
