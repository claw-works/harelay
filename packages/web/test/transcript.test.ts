import { expect, test } from "bun:test";
import type { HarnessEvent } from "@harelay/protocol";
import { buildTranscript, formatInput, groupToolActivity, isTruncatedInput, toolPreview } from "../src/lib/transcript";

const seq = (evs: HarnessEvent[]) => evs.map((ev, i) => ({ seq: i + 1, ev }));

test("published files stay at the result event across new turns and history pages", () => {
  const file = { id: "7e76cd4b-c550-4aaa-895e-b4bb4d4f0edd", name: "报告.md", size: 100, hash: "a".repeat(64) };
  const output = JSON.stringify({ ...file, kind: "output", sid: "s" });
  const events = seq([
    { k: "tool_call", callId: "a", tool: "mcp__harelay_automation__publish_file", input: { path: file.name } },
    { k: "tool_result", callId: "a", ok: true, output },
    { k: "text", text: "已经发布" },
    { k: "turn_end", status: "completed" },
    { k: "user_text", text: "下一轮" },
    { k: "text", text: "新的回复" },
  ]);
  const card = { kind: "output", key: "output-2", file } as const;
  const rows = groupToolActivity(buildTranscript(events, "s"), new Set());
  expect(rows.map(r => r.kind)).toEqual(["tools", "output", "assistant", "user", "assistant"]);
  expect(rows[1]).toEqual(card);
  expect(buildTranscript(events.slice(1, 3), "s")).toContainEqual(card);
  expect(buildTranscript(events.slice(3), "s").some(i => i.kind === "output")).toBe(false);
  expect(buildTranscript(events.slice(1, 3), "other").some(i => i.kind === "output")).toBe(false);
  expect(buildTranscript(events, "s").filter(i => i.kind === "output")).toEqual([card]);
});

test("only successful publications link to session outputs when the harness omits a receipt", () => {
  const call = (id: string, server: string): HarnessEvent => ({
    k: "tool_call", callId: id, tool: "mcpToolCall", input: { server, tool: "publish_file" },
  });
  const result = (id: string, ok: boolean): HarnessEvent => ({ k: "tool_result", callId: id, ok, output: "" });
  const events = seq([call("a", "harelay_automation"), result("a", true), result("a", true),
    call("b", "other"), result("b", true), call("c", "harelay_automation"), result("c", false)]);
  expect(buildTranscript(events, "s").filter(i => i.kind === "output")).toEqual([{ kind: "output", key: "output-2", file: undefined }]);
});

test("tool groups preserve message order and keep a live approval visible until resolved", () => {
  const events = seq([
    { k: "text", text: "checking" },
    { k: "tool_call", callId: "r", tool: "Read", input: {} },
    { k: "approval_auto", approvalId: "read", why: "read", tool: "Read", input: {} },
    { k: "tool_call", callId: "e", tool: "Edit", input: {} },
    { k: "approval_request", approvalId: "edit", tool: "Edit", input: {}, kind: "edit", key: "Edit" },
    { k: "tool_call", callId: "t", tool: "Test", input: {} },
    { k: "text", text: "done" },
  ]);
  const rows = groupToolActivity(buildTranscript(events), new Set(["edit"]));
  expect(rows.map((r) => r.kind)).toEqual(["assistant", "tools", "approval", "tools", "assistant"]);
  expect(rows[1]).toMatchObject({ key: "tools-2", entries: [{ key: "2" }, { key: "3" }, { key: "4" }] });
  events.push({ seq: 8, ev: { k: "approval_resolved", approvalId: "edit", decision: "allow" } });
  const resolved = groupToolActivity(buildTranscript(events), new Set());
  expect(resolved.map((r) => r.kind)).toEqual(["assistant", "tools", "assistant"]);
  expect(resolved[1]).toMatchObject({ key: "tools-2", entries: [{ key: "2" }, { key: "3" }, { key: "4" }, { status: "allow" }, { key: "6" }] });
});

test("user text, streamed deltas and the final text block merge into one assistant item", () => {
  const items = buildTranscript(seq([
    { k: "user_text", text: "hi" },
    { k: "session_state", state: "running" },
    { k: "text_delta", text: "echo: " },
    { k: "text_delta", text: "hi" },
    { k: "text", text: "echo: hi" },
    { k: "turn_end", status: "completed" },
    { k: "session_state", state: "idle" },
  ]));
  expect(items.map((i) => i.kind)).toEqual(["user", "assistant"]);
  expect(items[1]).toMatchObject({ kind: "assistant", text: "echo: hi" });
});

test("a text block without deltas is its own item; deltas after a tool start a new item", () => {
  const items = buildTranscript(seq([
    { k: "text", text: "one" },
    { k: "tool_call", callId: "c1", tool: "Bash", input: { command: "ls" } },
    { k: "tool_result", callId: "c1", ok: true, output: "a\nb" },
    { k: "text_delta", text: "two" },
  ]));
  expect(items.map((i) => i.kind)).toEqual(["assistant", "tool", "assistant"]);
  expect(items[1]).toMatchObject({ tool: "Bash", result: { ok: true, output: "a\nb" } });
  expect(items[2]).toMatchObject({ text: "two" });
});

test("approval lifecycle: pending, resolved, expired by turn_end or death", () => {
  const items = buildTranscript(seq([
    { k: "approval_request", approvalId: "a1", tool: "Bash", input: { command: "rm" }, kind: "exec", key: "Bash" },
    { k: "approval_resolved", approvalId: "a1", decision: "deny" },
    { k: "approval_request", approvalId: "a2", tool: "Bash", input: {}, kind: "exec", key: "Bash" },
    { k: "turn_end", status: "interrupted" },
    { k: "approval_request", approvalId: "a3", tool: "Bash", input: {}, kind: "exec", key: "Bash" },
    { k: "session_state", state: "dead" },
  ]));
  const approvals = items.filter((i) => i.kind === "approval");
  expect(approvals.map((a) => (a as any).status)).toEqual(["deny", "expired", "expired"]);
  const notices = items.filter((i) => i.kind === "notice").map((n) => (n as any).text);
  expect(notices).toEqual(["已中断", "会话已结束，可以续接"]);
});

test("failed turns and errors become error notices", () => {
  const items = buildTranscript(seq([
    { k: "turn_end", status: "failed", error: "boom" },
    { k: "error", message: "pipe closed" },
  ]));
  expect(items).toMatchObject([
    { kind: "notice", tone: "error", text: "本轮失败：boom" },
    { kind: "notice", tone: "error", text: "pipe closed" },
  ]);
});

test("item keys are unique and stable per seq", () => {
  const items = buildTranscript(seq([{ k: "user_text", text: "a" }, { k: "user_text", text: "b" }]));
  expect(items.map((i) => i.key)).toEqual(["1", "2"]);
});

test("input helpers", () => {
  expect(isTruncatedInput({ truncated: true, preview: "{..." })).toBe(true);
  expect(isTruncatedInput({ command: "ls" })).toBe(false);
  expect(formatInput({ truncated: true, preview: "{\"a\":1" })).toBe("{\"a\":1…");
  expect(formatInput({ command: "ls" })).toBe('{\n  "command": "ls"\n}');
  expect(formatInput(undefined)).toBe("");
});

test("an error event ends the streaming assistant block", () => {
  const items = buildTranscript(seq([
    { k: "text_delta", text: "a" },
    { k: "error", message: "boom" },
    { k: "text_delta", text: "b" },
  ]));
  expect(items.map((i) => i.kind)).toEqual(["assistant", "notice", "assistant"]);
});

test("tools without a result are flagged stopped on turn_end and on dead", () => {
  const call = (id: string) => ({ k: "tool_call" as const, callId: id, tool: "Bash", input: {} });
  const items = buildTranscript(seq([
    call("a"), call("b"), { k: "tool_result", callId: "b", ok: true, output: "x" },
    { k: "turn_end", status: "interrupted" },
    call("c"), { k: "session_state", state: "dead" },
    call("d"),
  ]));
  const tools = items.filter((i) => i.kind === "tool") as { callId: string; stopped?: true }[];
  expect(tools.map((t) => [t.callId, t.stopped])).toEqual([["a", true], ["b", undefined], ["c", true], ["d", undefined]]);
});

test("toolPreview picks the most telling field, else truncated JSON", () => {
  expect(toolPreview({ command: "ls -la", description: "list" })).toBe("ls -la");
  expect(toolPreview({ description: "list" })).toBe("list");
  expect(toolPreview({ file_path: "/a/b" })).toBe("/a/b");
  expect(toolPreview({ path: "/p" })).toBe("/p");
  expect(toolPreview({ title: "T" })).toBe("T");
  expect(toolPreview({ x: "y".repeat(200) }).length).toBe(80);
  expect(toolPreview(undefined)).toBe("");
});

test("a repeated approval id expires the older card; only the newest is pending", () => {
  const items = buildTranscript(seq([
    { k: "approval_request", approvalId: "a1", tool: "Bash", input: { command: "one" }, kind: "exec", key: "Bash" },
    { k: "approval_request", approvalId: "a1", tool: "Bash", input: { command: "two" }, kind: "exec", key: "Bash" },
    { k: "approval_resolved", approvalId: "a1", decision: "allow" },
  ]));
  expect(items.map((i) => (i as any).status)).toEqual(["expired", "allow"]);
});

test("approval_auto is one muted line with the tool and a short input summary", () => {
  const items = buildTranscript(seq([
    { k: "approval_auto", approvalId: "a1", tool: "Edit", input: { file_path: "src/a.ts", old_string: "x" }, why: "trust" },
    { k: "approval_auto", approvalId: "a2", tool: "Bash", input: undefined, why: "session" },
  ]));
  expect(items).toEqual([
    { kind: "auto", key: "1", text: "自动允许（会话信任）· Edit src/a.ts" },
    { kind: "auto", key: "2", text: "自动允许（本会话）· Bash" },
  ]);
});

test("an approval card offers allow-for-session only when the request says what to remember", () => {
  const items = buildTranscript(seq([
    { k: "approval_request", approvalId: "a1", tool: "Bash", input: {}, kind: "exec", key: "Bash" },
    { k: "approval_request", approvalId: "a2", tool: "Bash", input: {} } as HarnessEvent, // an older agent
  ]));
  expect(items.map((i) => (i as any).scope)).toEqual(["Bash", undefined]);
});
