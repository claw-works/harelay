import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { claudeKind, mapHistoryMessage, mapSdkMessage } from "../src/adapters/claude-map";

const load = (f: string) => readFileSync(join(import.meta.dir, "fixtures", f), "utf8").trim().split("\n").map((l) => JSON.parse(l));
const LS = "toolu_bdrk_015TYT2ijSo8xzHkEN4jhBcC";
const TOUCH = "toolu_bdrk_01Jks79NNYwQUA3QyTaQB9TG";

test("chat fixture maps to the OK turn and the ls turn", () => {
  expect(load("claude.jsonl").flatMap((m) => mapSdkMessage(m))).toEqual([
    { k: "text_delta", text: "OK" },
    { k: "text", text: "OK" },
    { k: "turn_end", status: "completed" },
    { k: "tool_call", callId: LS, tool: "Bash", input: { command: "ls", description: "List files in current directory" } },
    { k: "tool_result", callId: LS, ok: true, output: "a.txt" },
    { k: "text_delta", text: "DONE" },
    { k: "text", text: "DONE" },
    { k: "turn_end", status: "completed" },
  ]);
});

test("approval fixture ignores thinking and pairs the tool call with its result", () => {
  const evs = load("claude-approval.jsonl").filter((m) => !m.__canUseTool).flatMap((m) => mapSdkMessage(m));
  expect(evs).toEqual([
    { k: "tool_call", callId: TOUCH, tool: "Bash", input: { command: "touch harelay-probe-$RANDOM.txt", description: "Create a probe file with random suffix" } },
    { k: "tool_result", callId: TOUCH, ok: true, output: "(Bash completed with no output)" },
    { k: "text_delta", text: "DONE" },
    { k: "text", text: "DONE" },
    { k: "turn_end", status: "completed" },
  ]);
});

test("result variants", () => {
  expect(mapSdkMessage({ type: "result", subtype: "error_during_execution", errors: ["boom", "bang"] } as never))
    .toEqual([{ k: "turn_end", status: "failed", error: "boom; bang" }]);
  expect(mapSdkMessage({ type: "result", subtype: "error_max_turns", errors: [] } as never))
    .toEqual([{ k: "turn_end", status: "failed", error: "error_max_turns" }]);
  expect(mapSdkMessage({ type: "result", subtype: "success", is_error: true, result: "API Error: 403" } as never))
    .toEqual([{ k: "turn_end", status: "failed", error: "API Error: 403" }]);
  expect(mapSdkMessage({ type: "result", subtype: "success", is_error: true } as never))
    .toEqual([{ k: "turn_end", status: "failed", error: "Claude reported an error" }]);
  expect(mapSdkMessage({ type: "result", subtype: "error_during_execution", errors: [] } as never, { interrupted: true }))
    .toEqual([{ k: "turn_end", status: "interrupted" }]);
});

test("tool_result array output, error flag, user text and system messages", () => {
  const m = { type: "user", message: { role: "user", content: [
    { type: "tool_result", tool_use_id: "t1", is_error: true, content: [{ type: "text", text: "no " }, { type: "image" }, { type: "text", text: "such" }] },
  ] } };
  expect(mapSdkMessage(m as never)).toEqual([{ k: "tool_result", callId: "t1", ok: false, output: "no [image]such" }]);
  expect(mapSdkMessage({ type: "user", message: { role: "user", content: "hello" } } as never)).toEqual([]);
  expect(mapSdkMessage({ type: "system", subtype: "init" } as never)).toEqual([]);
  expect(mapSdkMessage({ type: "stream_event", event: { type: "message_stop" } } as never)).toEqual([]);
});

test("subagent messages keep tools but drop their text", () => {
  const sub = { parent_tool_use_id: "task1" };
  expect(mapSdkMessage({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "x" } }, ...sub } as never)).toEqual([]);
  expect(mapSdkMessage({ type: "assistant", message: { content: [{ type: "text", text: "inner" }, { type: "tool_use", id: "t2", name: "Read", input: {} }] }, ...sub } as never))
    .toEqual([{ k: "tool_call", callId: "t2", tool: "Read", input: {} }]);
  expect(mapSdkMessage({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t2", content: "ok" }] }, ...sub } as never))
    .toEqual([{ k: "tool_result", callId: "t2", ok: true, output: "ok" }]);
});

test("history messages", () => {
  const h = [
    { type: "system", message: {} },
    { type: "user", message: { role: "user", content: "hi" } },
    { type: "assistant", message: { content: [{ type: "thinking", thinking: "" }, { type: "text", text: "OK" }, { type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } }] } },
    { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "a.txt" }] } },
    { type: "user", message: { role: "user", content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] } },
  ];
  expect(h.flatMap((m) => mapHistoryMessage(m as never))).toEqual([
    { k: "user_text", text: "hi" },
    { k: "text", text: "OK" },
    { k: "tool_call", callId: "t1", tool: "Bash", input: { command: "ls" } },
    { k: "tool_result", callId: "t1", ok: true, output: "a.txt" },
    { k: "user_text", text: "a\nb" },
  ]);
});

test("claudeKind: reads and edits only inside cwd, network fetches and unknown tools are other", () => {
  const k = (tool: string, input: object) => claudeKind(tool, input, "/w");
  expect([
    k("Read", { file_path: "/w/a.ts" }), k("Read", { file_path: "/etc/passwd" }), k("NotebookRead", { notebook_path: "/w/n.ipynb" }),
    k("Grep", { pattern: "x" }), k("Grep", { pattern: "x", path: "/home" }), k("Glob", { pattern: "**/*.ts" }), k("Glob", { pattern: "/etc/*" }),
    k("Glob", { pattern: "../**" }), k("LS", { path: "/w/src" }), k("LS", {}), k("WebFetch", { url: "https://x" }), k("WebSearch", { query: "q" }),
  ]).toEqual(["read", "other", "read", "read", "other", "read", "other", "other", "read", "other", "other", "other"]);
  expect([
    k("Edit", { file_path: "/w/a.ts" }), k("Write", { file_path: "/w/.claude/settings.json" }), k("NotebookEdit", { notebook_path: "/w/n.ipynb" }),
    k("NotebookEdit", { file_path: "/w/n.ipynb", notebook_path: "/etc/n.ipynb" }), k("Bash", { command: "ls" }), k("Task", {}),
  ]).toEqual(["edit", "other", "edit", "other", "exec", "other"]);
});

test("claudeKind: ~ paths and Glob patterns with ~, { or .. are other", () => {
  const k = (tool: string, input: object) => claudeKind(tool, input, "/w");
  expect([
    k("Read", { file_path: "~/.ssh/id_rsa" }), k("Write", { file_path: "~/.zshenv" }), k("Glob", { pattern: "~/**" }), k("Glob", { pattern: "{src,/etc}/*" }),
    k("Glob", { pattern: "src/..*/x" }), k("Glob", { pattern: "*.ts", path: "~" }), k("Glob", { pattern: "src/**/*.ts" }),
  ]).toEqual(["other", "other", "other", "other", "other", "other", "read"]);
});
