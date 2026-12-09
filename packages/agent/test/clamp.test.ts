import { expect, test } from "bun:test";
import { clampEvent } from "../src/clamp";

const M = "\n…[truncated]";
test("tool_result output clamps at 8192", () => {
  const r = clampEvent({ k: "tool_result", callId: "c", ok: true, output: "a".repeat(9000) }) as any;
  expect(r.output).toBe("a".repeat(8192) + M);
});
test("text fields clamp at 65536", () => {
  for (const k of ["text", "text_delta", "user_text"] as const) {
    const r = clampEvent({ k, text: "a".repeat(70000) } as any) as any;
    expect(r.text).toBe("a".repeat(65536) + M);
  }
});
test("error fields clamp at 4096", () => {
  expect((clampEvent({ k: "error", message: "e".repeat(5000) }) as any).message).toBe("e".repeat(4096) + M);
  expect((clampEvent({ k: "turn_end", status: "failed", error: "e".repeat(5000) }) as any).error).toBe("e".repeat(4096) + M);
});
test("big tool input is replaced by preview", () => {
  const input = { command: "x".repeat(20000) };
  for (const ev of [
    { k: "tool_call", callId: "c", tool: "Bash", input },
    { k: "approval_request", approvalId: "a", tool: "Bash", input, kind: "exec", key: "Bash" },
  ] as const) {
    const r = clampEvent(ev) as any;
    expect(r.input).toEqual({ truncated: true, preview: JSON.stringify(input).slice(0, 16384) });
  }
});
test("small events unchanged", () => {
  const evs = [
    { k: "text", text: "hi" },
    { k: "tool_call", callId: "c", tool: "Bash", input: { command: "ls" } },
    { k: "tool_result", callId: "c", ok: true, output: "ok" },
    { k: "turn_end", status: "completed" },
  ] as const;
  for (const e of evs) expect(clampEvent(e)).toEqual(e);
});

test("approval key is capped at 200 chars", () => {
  const r = clampEvent({ k: "approval_request", approvalId: "a", tool: "T", input: {}, kind: "other", key: "k".repeat(300) });
  expect(r.k === "approval_request" && r.key.length).toBe(200);
});

test("a missing approval key stays missing (no \"undefined\" string)", () => {
  const r = clampEvent({ k: "approval_request", approvalId: "a", tool: "T", input: {} } as never);
  expect(r.k === "approval_request" && r.key).toBeUndefined();
});
