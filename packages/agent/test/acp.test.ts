import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HarnessEvent } from "@harelay/protocol";
import { AcpAdapter } from "../src/adapters/acp";
import type { HarnessSession } from "../src/adapters/types";

const FAKE = join(import.meta.dir, "fixtures/fake-rpc.ts");
const until = async (f: () => boolean) => { for (let i = 0; i < 400 && !f(); i++) await Bun.sleep(5); expect(f()).toBe(true); };
const opened: AcpAdapter[] = [];
afterEach(() => { for (const a of opened.splice(0)) a.shutdown(); });

const INIT = { reply: { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { list: {}, close: {} } } } };
// Session ids are the cwd, so two sessions on one fake get different ids.
const NEW = { reply: { sessionId: "$params.cwd", _meta: { id: "ignored" } } };
const chunk = (text: unknown, sessionId: unknown = "$params.sessionId") =>
  ({ notify: { method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } } });
// Reports the client's answer to the preceding { request } step as a tool_result output.
const ANSWER = { notify: { method: "session/update", params: { sessionId: "$params.sessionId", update: { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed", rawOutput: "$answer" } } } };
const perm = (options: object[]) => ({ request: { method: "session/request_permission", params: {
  sessionId: "$params.sessionId", toolCall: { toolCallId: "t1", title: "rm it", kind: "execute", rawInput: { command: "rm x" } }, options,
} } });
const OPTIONS = [
  { optionId: "aa", name: "Always", kind: "allow_always" }, { optionId: "ao", name: "Yes", kind: "allow_once" },
  { optionId: "ra", name: "Never", kind: "reject_always" }, { optionId: "ro", name: "No", kind: "reject_once" },
];

function adapter(on: Record<string, object[]>, o: { cancelGraceMs?: number; retryMs?: number; kiro?: boolean } = {}) {
  const a = new AcpAdapter("kiro", { command: "bun", args: [FAKE, JSON.stringify({ jsonrpc2: true, on: { initialize: [INIT], "session/new": [NEW], ...on } })], ...o });
  opened.push(a);
  return a;
}
function collect(s: HarnessSession) {
  const evs: HarnessEvent[] = [];
  const done = (async () => { for await (const e of s.events) evs.push(e); })();
  done.catch(() => {}); // sessions still open at shutdown fail; only some tests await this
  return { evs, done };
}
const answers = (evs: HarnessEvent[]) => evs.flatMap((e) => (e.k === "tool_result" ? [JSON.parse(e.output)] : []));
const outcomes = (evs: HarnessEvent[]) => answers(evs).map((a) => a.result?.outcome);
const turnEnds = (evs: HarnessEvent[]) => evs.filter((e) => e.k === "turn_end");
const texts = (evs: HarnessEvent[]) => evs.flatMap((e) => (e.k === "text_delta" ? [e.text] : []));

test("Kiro V2 handles a standalone /usage before the bot persona and leaves ordinary prompts alone", async () => {
  const a = adapter({
    "_kiro.dev/commands/execute": [chunk("$line"), { reply: { success: true, message: "Credits: 12 of 100" } }],
    "session/prompt": [chunk("$line"), { notify: { method: "_kiro.dev/metadata", params: {
      sessionId: "$params.sessionId", meteringUsage: [{ value: 1, unit: "credit", unitPlural: "credits" }],
    } } }, { reply: { stopReason: "end_turn" } }],
  }, { kiro: true });
  const s = await a.start({ cwd: "/w", instructions: "Be brief" });
  const { evs } = collect(s);
  s.send(" /usage\n");
  await until(() => turnEnds(evs).length === 1);
  expect(JSON.parse(texts(evs)[0])).toMatchObject({ method: "_kiro.dev/commands/execute", params: {
    sessionId: "/w", command: { command: "usage", args: {} },
  } });
  expect(evs).toContainEqual({ k: "text", text: expect.stringContaining("Credits: 12 of 100") });
  s.send("解释 /usage");
  await until(() => turnEnds(evs).length === 2);
  expect(JSON.parse(texts(evs)[1]).params.prompt[0].text).toBe("[角色设定]\nBe brief\n[/角色设定]\n\n解释 /usage");
  s.send("/usage");
  await until(() => turnEnds(evs).length === 3);
  expect(evs).toContainEqual({ k: "text", text: expect.stringContaining("**最近收到的单轮用量**　1 credit") });
});

test("Kiro V3 /usage renders account quota and the latest session total from replay", async () => {
  const usage = (n: number) => ({ notify: { method: "session/update", params: { sessionId: "$params.sessionId", update: {
    sessionUpdate: "session_info_update", _meta: { kiro: { kind: "session_usage", credits: [{ usage: n, unit: "credit", unitPlural: "credits" }] } },
  } } } });
  const a = adapter({
    initialize: [{ reply: { agentCapabilities: { loadSession: true, _meta: { kiro: { extensionMethods: [] } } } } }],
    "session/load": [usage(1), usage(2.5), { reply: {} }],
    "_kiro/account/getUsage": [chunk("$line"), { reply: { success: true, message: "1 usage breakdowns", data: {
      planName: "Test plan", billingCycleReset: "2027-01-01",
      usageBreakdowns: [{ displayName: "Credits", used: 12, limit: 100, hasLimit: true }],
    } } }],
  }, { kiro: true });
  const s = await a.start({ cwd: "/w", resumeId: "existing" });
  const { evs } = collect(s);
  s.send("/usage");
  await until(() => turnEnds(evs).length === 1);
  expect(JSON.parse(texts(evs)[0]).params).toEqual({ sessionId: "existing" });
  const report = evs.find(e => e.k === "text");
  expect(report?.text).toContain("Credits：12 / 100");
  expect(report?.text).toContain("2.5 credits");
  expect(report?.text).toContain("2027-01-01");
});

test("an unavailable Kiro usage command fails without sending a model prompt", async () => {
  const a = adapter({ "_kiro.dev/commands/execute": [{ error: { code: -32601, message: "method not found" } }] }, { kiro: true });
  const s = await a.start({ cwd: "/w" });
  const { evs } = collect(s);
  s.send("/usage");
  await until(() => turnEnds(evs).length === 1);
  expect(turnEnds(evs)).toEqual([{ k: "turn_end", status: "failed", error: expect.stringContaining("用量查询接口") }]);
});

test("interrupted /usage cannot put a late result into the next Kiro turn", async () => {
  const a = adapter({
    "_kiro.dev/commands/execute": [{ sleep: 40 }, { reply: { success: true, message: "late report" } }],
    "session/prompt": [chunk("$line"), { reply: { stopReason: "end_turn" } }],
  }, { kiro: true });
  const s = await a.start({ cwd: "/w" });
  const { evs } = collect(s);
  s.send("/usage");
  await s.interrupt();
  s.send("/usage", [{ mimeType: "image/png", data: "iVBORw0KGgo=", preview: "/9j/" }]);
  await until(() => turnEnds(evs).length === 2);
  await Bun.sleep(55);
  expect(turnEnds(evs)).toEqual([{ k: "turn_end", status: "interrupted" }, { k: "turn_end", status: "completed" }]);
  expect(JSON.parse(texts(evs)[0]).params.prompt[1].type).toBe("image");
  expect(evs.some(e => e.k === "text")).toBe(false);
});

test("ACP image prompts follow the negotiated image capability", async () => {
  const a = adapter({ initialize: [{ reply: { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true } } } }],
    "session/prompt": [chunk("$line"), { reply: { stopReason: "end_turn" } }] });
  const s = await a.start({ cwd: "/w" });
  expect(s.supportsImages).toBe(true);
  const { evs } = collect(s);
  s.send("", [{ mimeType: "image/png", data: "iVBORw0KGgo=", preview: "/9j/" },
    { mimeType: "image/jpeg", data: "/9j/1234", preview: "/9j/" }]);
  await until(() => turnEnds(evs).length === 1);
  expect(JSON.parse(texts(evs)[0]).params.prompt).toEqual([
    { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
    { type: "image", data: "/9j/1234", mimeType: "image/jpeg" },
  ]);
  expect((await adapter({}).start({ cwd: "/w" })).supportsImages).toBe(false);
});

test("new + prompt streams text and ends completed; messages carry jsonrpc 2.0; _kiro notifications ignored", async () => {
  const a = adapter({ "session/prompt": [
    { notify: { method: "_kiro/sessions/changed", params: { sessionId: "$params.sessionId" } } },
    chunk("$line"), { reply: { stopReason: "end_turn" } },
  ] });
  expect(await a.available()).toBe(true);
  const s = await a.start({ cwd: "/w" });
  expect(await s.resumeId).toBe("/w");
  const { evs } = collect(s);
  s.send("hello");
  await until(() => evs.some((e) => e.k === "turn_end"));
  expect(evs.length).toBe(2);
  const line = JSON.parse((evs[0] as { text: string }).text);
  expect(line).toMatchObject({ jsonrpc: "2.0", method: "session/prompt", params: { sessionId: "/w", prompt: [{ type: "text", text: "hello" }] } });
  expect(evs[1]).toEqual({ k: "turn_end", status: "completed" });
});

test("approval: allow picks only allow_once; deny picks reject_once, else reject_always; otherwise cancelled", async () => {
  const only = (kind: string) => perm([{ optionId: kind, name: kind, kind }]);
  const a = adapter({ "session/prompt": [
    perm(OPTIONS), ANSWER, perm(OPTIONS), ANSWER, only("allow_always"), ANSWER, only("reject_always"), ANSWER, only("allow_once"), ANSWER,
    { reply: { stopReason: "end_turn" } },
  ] });
  const s = await a.start({ cwd: "/w" });
  const { evs } = collect(s);
  s.send("go");
  for (const [i, d] of (["allow", "deny", "allow", "deny", "deny"] as const).entries()) {
    await until(() => evs.filter((e) => e.k === "approval_request").length === i + 1);
    s.respondApproval("t1", d);
  }
  await until(() => evs.some((e) => e.k === "turn_end"));
  expect(evs.find((e) => e.k === "approval_request")).toEqual({ k: "approval_request", approvalId: "t1", tool: "rm it", input: { command: "rm x" }, kind: "exec", key: "execute" });
  expect(answers(evs)).toEqual([
    { jsonrpc: "2.0", id: 1000, result: { outcome: { outcome: "selected", optionId: "ao" } } },
    { jsonrpc: "2.0", id: 1001, result: { outcome: { outcome: "selected", optionId: "ro" } } },
    { jsonrpc: "2.0", id: 1002, result: { outcome: { outcome: "cancelled" } } },
    { jsonrpc: "2.0", id: 1003, result: { outcome: { outcome: "selected", optionId: "reject_always" } } },
    { jsonrpc: "2.0", id: 1004, result: { outcome: { outcome: "cancelled" } } },
  ]);
});

test("approval card is filled from the earlier tool_call; a repeated request for the same tool cancels the first", async () => {
  const toolCall = { notify: { method: "session/update", params: { sessionId: "$params.sessionId", update: {
    sessionUpdate: "tool_call", toolCallId: "t1", title: "Delete x", kind: "execute", status: "pending", rawInput: { command: "rm x" },
  } } } };
  const partial = { request: { method: "session/request_permission", params: { sessionId: "$params.sessionId", toolCall: { toolCallId: "t1" }, options: OPTIONS } } };
  const a = adapter({ "session/prompt": [toolCall, partial, ANSWER, { reply: { stopReason: "end_turn" } }] });
  const s = await a.start({ cwd: "/w" });
  const { evs } = collect(s);
  s.send("go");
  await until(() => evs.some((e) => e.k === "approval_request"));
  expect(evs.find((e) => e.k === "approval_request")).toEqual({ k: "approval_request", approvalId: "t1", tool: "Delete x", input: { command: "rm x" }, kind: "exec", key: "execute" });
  s.send("again"); // adapter-level only: SessionManager never overlaps turns, but the agent may re-ask for one toolCallId
  await until(() => evs.filter((e) => e.k === "approval_request").length === 2);
  await until(() => answers(evs).length === 1);
  s.respondApproval("t1", "allow");
  await until(() => answers(evs).length === 2);
  expect(outcomes(evs)).toEqual([{ outcome: "cancelled" }, { outcome: "selected", optionId: "ao" }]);
});

test("interrupt sends session/cancel and cancels the pending approval; prompt ends interrupted", async () => {
  const a = adapter({
    "session/prompt": [perm(OPTIONS), ANSWER, { reply: { stopReason: "cancelled" } }],
    "session/cancel": [chunk("$line")],
  });
  const s = await a.start({ cwd: "/w" });
  const { evs } = collect(s);
  s.send("go");
  await until(() => evs.some((e) => e.k === "approval_request"));
  await s.interrupt();
  await until(() => evs.some((e) => e.k === "turn_end") && evs.some((e) => e.k === "text_delta"));
  expect(JSON.parse((evs.find((e) => e.k === "text_delta") as { text: string }).text))
    .toEqual({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "/w" } });
  expect(answers(evs)).toEqual([{ jsonrpc: "2.0", id: 1000, result: { outcome: { outcome: "cancelled" } } }]);
  expect(evs.at(-1)).toEqual({ k: "turn_end", status: "interrupted" });
  expect(turnEnds(evs).length).toBe(1);
  // no prompt running: interrupt ends the (non-existent) turn right away and still tells the agent
  await s.interrupt();
  expect(evs.at(-1)).toEqual({ k: "turn_end", status: "interrupted" });
  await until(() => texts(evs).length === 2);
});

test("after cancel, an error reply still ends the turn interrupted, exactly once", async () => {
  const a = adapter({ "session/prompt": [perm(OPTIONS), { error: { code: -32603, message: "aborted" } }] });
  const s = await a.start({ cwd: "/w" });
  const { evs } = collect(s);
  s.send("go");
  await until(() => evs.some((e) => e.k === "approval_request"));
  await s.interrupt();
  await until(() => turnEnds(evs).length > 0);
  await Bun.sleep(50);
  expect(turnEnds(evs)).toEqual([{ k: "turn_end", status: "interrupted" }]);
});

test("an agent that ignores cancel: turn ends interrupted after the grace period, the late reply is ignored", async () => {
  const a = adapter({ "session/prompt": [chunk("working"), { sleep: 300 }, { reply: { stopReason: "end_turn" } }] }, { cancelGraceMs: 50 });
  const s = await a.start({ cwd: "/w" });
  const { evs } = collect(s);
  s.send("go");
  await until(() => evs.length > 0);
  await s.interrupt();
  await Bun.sleep(150);
  expect(turnEnds(evs)).toEqual([{ k: "turn_end", status: "interrupted" }]);
  await Bun.sleep(300);
  expect(turnEnds(evs)).toEqual([{ k: "turn_end", status: "interrupted" }]);
});

test("close during a prompt sends session/cancel then session/close and cancels the pending approval", async () => {
  // Session /a is the one closed; everything the fake sees is reported into session /b.
  const report = (v: unknown) => chunk(v, "/b");
  const a = adapter({
    "session/prompt": [perm(OPTIONS), { notify: { method: "session/update", params: { sessionId: "/b", update: { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed", rawOutput: "$answer" } } } }],
    "session/cancel": [report("cancel $params.sessionId")],
    "session/close": [report("close $params.sessionId"), { reply: null }],
  });
  const [sa, sb] = [await a.start({ cwd: "/a" }), await a.start({ cwd: "/b" })];
  const ca = collect(sa), cb = collect(sb);
  sa.send("go");
  await until(() => ca.evs.some((e) => e.k === "approval_request"));
  await sa.close();
  await ca.done;
  await until(() => cb.evs.length === 3);
  expect(texts(cb.evs)).toEqual(["cancel $params.sessionId", "close $params.sessionId"]); // cancel goes out before close
  expect(outcomes(cb.evs)).toEqual([{ outcome: "cancelled" }]);
});

test("resume via session/load puts replayed history first; unsupported loadSession -> resume_unsupported", async () => {
  const user = { notify: { method: "session/update", params: { sessionId: "$params.sessionId", update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "earlier" } } } } };
  const a = adapter({ "session/load": [user, chunk("reply"), { reply: null }], "session/prompt": [{ reply: { stopReason: "end_turn" } }] });
  const s = await a.start({ cwd: "/w", resumeId: "old-1" });
  expect(await s.resumeId).toBe("old-1");
  const { evs } = collect(s);
  s.send("again");
  await until(() => evs.some((e) => e.k === "turn_end"));
  expect(evs).toEqual([{ k: "user_text", text: "earlier" }, { k: "text_delta", text: "reply" }, { k: "turn_end", status: "completed" }]);

  const b = new AcpAdapter("kiro", { command: "bun", args: [FAKE, JSON.stringify({ jsonrpc2: true, on: { initialize: [{ reply: { agentCapabilities: {} } }] } })] });
  opened.push(b);
  await expect(b.start({ cwd: "/w", resumeId: "old-1" })).rejects.toMatchObject({ code: "resume_unsupported" });
  expect(await b.listSessions()).toEqual([]);
});

test("resume-only ACP restores local messages after native resume accepts the workspace", async () => {
  const seen: string[] = [];
  const on = {
    initialize: [{ reply: { agentCapabilities: { sessionCapabilities: { resume: {}, close: {} } } } }],
    "session/resume": [{ reply: {} }], "session/resume#2": [{ error: { code: -32602, message: "already active" } }],
    "session/close": [{ reply: {} }],
  };
  const a = new AcpAdapter("dsh", { command: "bun", args: [FAKE, JSON.stringify({ jsonrpc2: true, on })],
    resumeHistory: async (cwd, id) => { seen.push(cwd, id); return [{ k: "user_text", text: "old prompt" }]; } });
  opened.push(a);
  const s = await a.start({ cwd: "/work", resumeId: "original" });
  const { evs, done } = collect(s);
  await expect(a.start({ cwd: "/work", resumeId: "original" })).rejects.toMatchObject({ code: "busy" });
  await s.close();
  await done;
  expect(evs).toEqual([{ k: "user_text", text: "old prompt" }]);
  await expect(a.start({ cwd: "/other", resumeId: "occupied" })).rejects.toThrow("already active");
  expect(seen).toEqual(["/work", "original"]);
});

test("DSH clears a persisted effort by reselecting the model after resume", async () => {
  const model = { id: "model", category: "model", type: "select", currentValue: "m", options: [{ value: "m" }] };
  const effort = { id: "reasoning_effort", category: "thought_level", type: "select", currentValue: "low", options: [{ value: "low" }, { value: "off" }] };
  const on = {
    initialize: [{ reply: { agentCapabilities: { sessionCapabilities: { resume: {}, close: {} } } } }],
    "session/resume": [{ reply: { configOptions: [model, effort] } }],
    "session/set_config_option": [chunk("$line"), { reply: { configOptions: [model, { ...effort, currentValue: "off" }] } }],
    "session/close": [{ reply: {} }],
  };
  const a = new AcpAdapter("dsh", { command: "bun", args: [FAKE, JSON.stringify({ jsonrpc2: true, on })], resetEffortByModel: true });
  opened.push(a);
  const s = await a.start({ cwd: "/work", resumeId: "original", effort: "low" });
  const { evs, done } = collect(s);
  await s.configure!({});
  await s.close();
  await done;
  expect(texts(evs).map(text => JSON.parse(text).params)).toEqual([{ sessionId: "original", configId: "model", value: "m" }]);
});

test("fs/*, terminal/* and _kiro/* requests get -32601; permission for an unknown session is cancelled", async () => {
  const ask = (method: string, params: object = {}) => [{ request: { method, params: { sessionId: "$params.sessionId", ...params } } }, ANSWER];
  const a = adapter({ "session/prompt": [
    ...ask("fs/read_text_file", { path: "/etc/passwd" }), ...ask("terminal/create", { command: "ls" }), ...ask("_kiro/whatever"),
    ...ask("session/request_permission", { sessionId: "nope", toolCall: { toolCallId: "z" }, options: OPTIONS }),
    { reply: { stopReason: "end_turn" } },
  ] });
  const s = await a.start({ cwd: "/w" });
  const { evs } = collect(s);
  s.send("go");
  await until(() => evs.some((e) => e.k === "turn_end"));
  expect(answers(evs).map((x) => x.error?.code ?? x.result.outcome)).toEqual([-32601, -32601, -32601, { outcome: "cancelled" }]);
  expect(evs.some((e) => e.k === "approval_request")).toBe(false);
});

test("a failed session/load leaves no session registered", async () => {
  const a = adapter({ "session/load": [chunk("ghost"), { error: { code: -32002, message: "no such session" } }] });
  await expect(a.start({ cwd: "/w", resumeId: "gone" })).rejects.toThrow("no such session");
  expect((a as unknown as { sessions: Map<string, unknown> }).sessions.size).toBe(0);
});

test("failed initialize: available() does not block; unavailable once failed, cached during the backoff, respawned after it", async () => {
  const count = join(mkdtempSync(join(tmpdir(), "harelay-acp-")), "spawns");
  const script = JSON.stringify({ jsonrpc2: true, on: { initialize: [{ error: { code: -32000, message: "not logged in" } }] } });
  const a = new AcpAdapter("kiro", { command: "sh", args: ["-c", 'echo x >> "$0"; exec bun "$1" "$2"', count, FAKE, script], retryMs: 100 });
  opened.push(a);
  const spawns = () => readFileSync(count, "utf8").trim().split("\n").length;
  expect(await a.available()).toBe(true); // optimistic: initialize runs in the background
  await expect(a.listSessions()).rejects.toThrow("not logged in");
  expect(await a.available()).toBe(false);
  expect(spawns()).toBe(1);
  await Bun.sleep(150);
  expect(await a.available()).toBe(true); // backoff over: respawns
  await expect(a.listSessions()).rejects.toThrow("not logged in");
  expect(spawns()).toBe(2);
});

test("events of different sessions do not cross; listSessions maps session/list", async () => {
  const a = adapter({
    "session/prompt": [chunk("$params.sessionId"), { reply: { stopReason: "end_turn" } }],
    "session/close": [{ reply: null }],
    "session/list": [{ reply: { sessions: [{ sessionId: "s9", cwd: "/w", title: "", updatedAt: "2026-12-08T15:15:22.427Z" }, { sessionId: 7 }, null] } }],
  });
  const [s1, s2] = [await a.start({ cwd: "/a" }), await a.start({ cwd: "/b" })];
  const c1 = collect(s1), c2 = collect(s2);
  s1.send("x");
  s2.send("y");
  await until(() => c1.evs.length === 2 && c2.evs.length === 2);
  expect(c1.evs[0]).toEqual({ k: "text_delta", text: "/a" });
  expect(c2.evs[0]).toEqual({ k: "text_delta", text: "/b" });
  expect(await a.listSessions("/w")).toEqual([{ id: "s9", title: "s9", cwd: "/w", updatedAt: Date.parse("2026-12-08T15:15:22.427Z") }]);
  await s1.close();
  await c1.done;
});

test("child exit fails live sessions; the next start relaunches the agent", async () => {
  const a = adapter({ "session/prompt": [{ exit: 1 }] });
  const s = await a.start({ cwd: "/w" });
  const { done } = collect(s);
  s.send("die");
  await expect(done).rejects.toThrow("exited");
  const s2 = await a.start({ cwd: "/w2" });
  expect(await s2.resumeId).toBe("/w2");
});

test("available() returns before a slow initialize completes", async () => {
  const a = adapter({ initialize: [{ sleep: 1500 }, { reply: { agentCapabilities: {} } }] });
  const t = Date.now();
  expect(await a.available()).toBe(true);
  expect(Date.now() - t).toBeLessThan(500);
});

test("unavailable when the command is missing", async () => {
  expect(await new AcpAdapter("x", { command: "harelay-no-such-binary" }).available()).toBe(false);
});

test("closing a session superseded by a resume of the same id sends no session/close", async () => {
  const report = (v: unknown) => chunk(v, "/b");
  const a = adapter({
    "session/load": [{ reply: {} }],
    "session/close": [report("close $params.sessionId"), { reply: null }],
  });
  const sb = await a.start({ cwd: "/b" });
  const cb = collect(sb);
  const old = await a.start({ cwd: "/w", resumeId: "/x" });
  const cur = await a.start({ cwd: "/w", resumeId: "/x" }); // takes over the id (the first was a late start)
  await old.close();
  await Bun.sleep(100);
  expect(cb.evs).toEqual([]);
  await cur.close();
  await until(() => cb.evs.length === 1);
  expect(texts(cb.evs)).toEqual(["close $params.sessionId"]);
});

test("models: cached from session/new; start with a model and configure switch it with session/set_model; clearing goes back to the agent's pick", async () => {
  const models = { currentModelId: "auto", availableModels: [{ modelId: "auto", name: "auto" }, { modelId: "haiku", name: "Haiku" }] };
  const a = adapter({
    "session/new": [{ reply: { sessionId: "$params.cwd", models } }],
    "session/set_model": [chunk("$line"), { reply: {} }],
  });
  expect(await a.models()).toEqual([]); // no session yet
  const s = await a.start({ cwd: "/w", model: "haiku" });
  expect(s.nativeDefaultModel).toBe("auto"); // saved for clearing the selection even after the worker restarts
  const { evs } = collect(s);
  expect(await a.models()).toEqual([{ id: "auto", name: "auto" }, { id: "haiku", name: "Haiku" }]);
  await s.configure!({ model: "haiku", approval: "yolo" }); // unchanged model: nothing sent
  await s.configure!({});
  await until(() => texts(evs).length === 2);
  expect(texts(evs).map((t) => JSON.parse(t).params)).toEqual([{ sessionId: "/w", modelId: "haiku" }, { sessionId: "/w", modelId: "auto" }]);
});

test("ACP applies a model's advertised thought level and restores its native default", async () => {
  const model = { id: "model", category: "model", currentValue: "sonnet", options: [{ value: "sonnet" }] };
  const effort = { id: "effort", category: "thought_level", type: "select", currentValue: "low",
    options: ["low", "high", "default"].map(value => ({ value })) };
  const a = adapter({
    "session/new": [{ reply: { sessionId: "/w", configOptions: [model, effort] } }],
    "session/set_config_option": [chunk("$line"), { reply: { configOptions: [model, { ...effort, currentValue: "$params.value" }] } }],
    "session/close": [{ reply: {} }],
  });
  const s = await a.start({ cwd: "/w", effort: "high" });
  const { evs } = collect(s);
  await expect(s.configure!({ effort: "unknown" })).rejects.toThrow();
  await s.configure!({ effort: "" });
  await until(() => texts(evs).length === 2);
  expect(texts(evs).map(line => JSON.parse(line).params.value)).toEqual(["high", "default"]);
  await s.close();
});

test("models: configOptions use session/set_config_option; a start whose model can't be set still starts", async () => {
  const configOptions = [{ id: "model", category: "model", currentValue: "auto", options: [{ value: "auto", name: "Auto" }, { value: "big", name: "Big" }] }];
  const a = adapter({
    "session/new": [{ reply: { sessionId: "$params.cwd", configOptions } }],
    "session/set_config_option": [chunk("$line"), { error: { code: -32602, message: "nope" } }],
  });
  const s = await a.start({ cwd: "/w", model: "big" });
  const { evs } = collect(s);
  await until(() => evs.some((e) => e.k === "error"));
  expect(JSON.parse(texts(evs)[0]).params).toEqual({ sessionId: "/w", configId: "model", value: "big" });
  expect(evs.find((e) => e.k === "error")).toMatchObject({ message: expect.stringContaining("big") });
});

test("approval kind and key come from the tool_call's kind and locations", async () => {
  const toolCall = (kind: string, path: string) => ({ notify: { method: "session/update", params: { sessionId: "$params.sessionId", update: {
    sessionUpdate: "tool_call", toolCallId: "t1", title: "w", kind, status: "pending", locations: [{ path }],
  } } } });
  const partial = { request: { method: "session/request_permission", params: { sessionId: "$params.sessionId", toolCall: { toolCallId: "t1" }, options: OPTIONS } } };
  const a = adapter({ "session/prompt": [toolCall("edit", "note.txt"), partial, toolCall("edit", "/etc/x"), partial, { reply: { stopReason: "end_turn" } }] });
  const s = await a.start({ cwd: "/w" });
  const { evs } = collect(s);
  s.send("go");
  await until(() => evs.some((e) => e.k === "approval_request"));
  s.respondApproval("t1", "allow");
  await until(() => evs.filter((e) => e.k === "approval_request").length === 2);
  s.respondApproval("t1", "allow");
  expect(evs.filter((e) => e.k === "approval_request").map((e) => e.k === "approval_request" && [e.kind, e.key])).toEqual([["edit", "edit"], ["other", "edit"]]);
});

test("Kiro V3 exposes model-specific efforts and confirms changes and the native default", async () => {
  const model = { id: "model", category: "model", currentValue: "opus", options: [
    { value: "auto" }, { value: "opus", _meta: { kiro: { hasEffort: true, effortLevels: ["low", "max"], defaultEffortLevel: "max" } } },
  ] };
  const effort = { id: "effortLevel", category: "thought_level", currentValue: "max" };
  const a = adapter({
    "session/new": [{ reply: { sessionId: "s", configOptions: [model, effort] } }],
    "session/set_config_option": [chunk("$line"), { reply: { configOptions: [model, { ...effort, currentValue: "$params.value" }] } }],
    "session/close": [{ reply: {} }],
  }, { kiro: true });
  const s = await a.start({ cwd: "/w" });
  const { evs } = collect(s);
  expect(await a.models()).toEqual([{ id: "auto", name: "auto" }, { id: "opus", name: "opus", efforts: ["low", "max"], isDefault: true }]);
  await s.configure!({ effort: "low" });
  await s.configure!({ effort: "" });
  await expect(s.configure!({ model: "auto", effort: "max" })).rejects.toThrow();
  await s.close();
  expect(texts(evs).map(t => JSON.parse(t).params)).toEqual(["low", "max"].map(value => ({ sessionId: "s", configId: "effortLevel", value })));
});

test("Kiro V2 discovers /model options, sets /effort on the session and resets by reselecting its model", async () => {
  const a = adapter({
    "session/new": [{ reply: { sessionId: "s", models: { currentModelId: "opus", availableModels: [{ modelId: "opus" }] } } }],
    "_kiro.dev/commands/options": [{ reply: { options: [{ value: "opus", reasoning: { effortLevels: ["low", "high"] } }] } }],
    "_kiro.dev/commands/execute": [chunk("$line"), { reply: { success: true } }],
    "session/set_model": [chunk("$line"), { reply: {} }],
    "session/close": [{ reply: {} }],
  }, { kiro: true });
  const s = await a.start({ cwd: "/w", effort: "high" });
  const { evs } = collect(s);
  expect(a.sessionModels("s")?.[0]).toMatchObject({ isDefault: true, efforts: ["low", "high"] });
  await s.configure!({ effort: "" });
  await s.close();
  expect(texts(evs).map(t => JSON.parse(t).params)).toEqual([
    { sessionId: "s", command: { command: "effort", args: { level: "high" } } },
    { sessionId: "s", modelId: "opus" },
  ]);
});
