import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { acpKind, acpModels, mapAcpUpdate, stopReasonToTurnEnd } from "../src/adapters/acp-map";

const replay = (name: string) =>
  readFileSync(join(import.meta.dir, "fixtures", name), "utf8").trim().split("\n").map((l) => JSON.parse(l)).flatMap((m) =>
    m.method === "session/update" ? mapAcpUpdate(m.params.update) : m.result?.stopReason ? [stopReasonToTurnEnd(m.result.stopReason)] : []);

test("Kiro OK turn and touch turn map to text, paired tool events and turn_ends", () => {
  const callId = "run_command_toolu_bdrk_01L2xhkbncgMdQqHjA5D88xd";
  expect(replay("kiro.jsonl")).toEqual([
    { k: "text_delta", text: "OK" },
    { k: "turn_end", status: "completed" },
    { k: "tool_call", callId, tool: "Create empty probe file", input: { command: "touch kiro-probe.txt", description: "Create empty probe file", cwd: "/work", run_in_background: false } },
    { k: "tool_result", callId, ok: true, output: "Output:\n\n\nExit Code: 0" },
    { k: "text_delta", text: "DONE" },
    { k: "turn_end", status: "completed" },
  ]);
});

test("Kiro rm turn", () => {
  const evs = replay("kiro-approval.jsonl");
  expect(evs.map((e) => e.k)).toEqual(["tool_call", "tool_result", "text_delta", "turn_end"]);
});

test("user_message_chunk, failed tools, rawOutput fallback, finished tool_call, ignored updates", () => {
  expect(mapAcpUpdate({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "hi" } })).toEqual([{ k: "user_text", text: "hi" }]);
  expect(mapAcpUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "image", data: "x" } })).toEqual([]);
  expect(mapAcpUpdate({ sessionUpdate: "tool_call_update", toolCallId: "t", status: "failed", rawOutput: { err: 1 } }))
    .toEqual([{ k: "tool_result", callId: "t", ok: false, output: '{"err":1}' }]);
  expect(mapAcpUpdate({ sessionUpdate: "tool_call_update", toolCallId: "t", status: "in_progress" })).toEqual([]);
  // history replay may carry a tool_call that is already finished
  expect(mapAcpUpdate({ sessionUpdate: "tool_call", toolCallId: "t", kind: "read", status: "completed" })).toEqual([
    { k: "tool_call", callId: "t", tool: "read", input: null },
    { k: "tool_result", callId: "t", ok: true, output: "" },
  ]);
  for (const sessionUpdate of ["plan", "available_commands_update", "session_info_update", "config_option_update", "usage_update"]) {
    expect(mapAcpUpdate({ sessionUpdate })).toEqual([]);
  }
});

test("non-string fields never reach events as non-strings", () => {
  expect(mapAcpUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: 5 } })).toEqual([]);
  expect(mapAcpUpdate({ sessionUpdate: "user_message_chunk", content: { type: "text", text: null } })).toEqual([]);
  expect(mapAcpUpdate({ sessionUpdate: "tool_call", toolCallId: 3, title: { x: 1 }, kind: "read" })).toEqual([{ k: "tool_call", callId: "3", tool: "read", input: null }]);
  expect(mapAcpUpdate({ sessionUpdate: "tool_call_update", toolCallId: "t", status: "completed", content: [{ type: "content", content: { type: "text", text: 1 } }] }))
    .toEqual([{ k: "tool_result", callId: "t", ok: true, output: "" }]);
});

test("stopReason mapping", () => {
  for (const r of ["end_turn", "max_tokens", "max_turn_requests"]) expect(stopReasonToTurnEnd(r)).toEqual({ k: "turn_end", status: "completed" });
  expect(stopReasonToTurnEnd("cancelled")).toEqual({ k: "turn_end", status: "interrupted" });
  expect(stopReasonToTurnEnd("refusal")).toEqual({ k: "turn_end", status: "failed", error: "refusal" });
});

test("acpKind: read/search and edits only inside cwd, execute, fetch and the rest other", () => {
  expect(["read", "search", "fetch", "execute", "think", undefined].map((k) => acpKind(k, [{ path: "a.ts" }], "/w"))).toEqual(["read", "read", "other", "exec", "other", "other"]);
  expect(acpKind("read", [], "/w")).toBe("other"); // reads, like edits, must name where
  expect(acpKind("search", [{ path: "/etc" }], "/w")).toBe("other");
  expect(acpKind("edit", [{ path: ".kiro/agents/a.json" }], "/w")).toBe("other");
  expect(acpKind("edit", [{ path: "note.txt" }, { path: "/w/a/b" }], "/w")).toBe("edit");
  expect(acpKind("delete", [{ path: "../x" }], "/w")).toBe("other");
  expect(acpKind("move", [{ path: ".git/config" }], "/w")).toBe("other");
  expect(acpKind("edit", undefined, "/w")).toBe("other"); // no locations: can't tell where
});

test("acpModels: configOptions (grouped too) or the models block", () => {
  const c = acpModels({ configOptions: [{ id: "mode", category: "mode" }, { id: "model", category: "model", currentValue: "auto", options: [
    { value: "auto", name: "Auto" }, { group: "g", name: "G", options: [{ value: "big" }] }, { value: 3 },
  ] }] })!;
  expect([c.list, c.current, c.set("s", "big")]).toEqual([[{ id: "auto", name: "Auto" }, { id: "big", name: "big" }], "auto", ["session/set_config_option", { sessionId: "s", configId: "model", value: "big" }]]);
  const m = acpModels({ models: { currentModelId: "auto", availableModels: [{ modelId: "auto", name: "auto" }, { modelId: "haiku", name: "Haiku" }, { name: "x" }] } })!;
  expect([m.list, m.current, m.set("s", "haiku")]).toEqual([[{ id: "auto", name: "auto" }, { id: "haiku", name: "Haiku" }], "auto", ["session/set_model", { sessionId: "s", modelId: "haiku" }]]);
  expect(acpModels({ sessionId: "s" })).toBeUndefined();
});
