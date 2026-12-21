import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import type { HarnessEvent } from "@harelay/protocol";
import { CodexAdapter } from "../src/adapters/codex";
import type { HarnessSession } from "../src/adapters/types";

const FAKE = join(import.meta.dir, "fixtures/fake-rpc.ts");
const adapters: CodexAdapter[] = [];
afterEach(() => { for (const a of adapters.splice(0)) a.shutdown(); });

const fake = (on: Record<string, object[]>, o: Partial<ConstructorParameters<typeof CodexAdapter>[0]> = {}) => {
  const a = new CodexAdapter({ command: "bun", args: [FAKE, JSON.stringify({ on: { initialize: [{ reply: {} }], ...on } })], ...o });
  adapters.push(a);
  return a;
};
/** Notification for the thread of the request being handled. */
const N = (method: string, params: object = {}) => ({ notify: { method, params: { threadId: "$params.threadId", ...params } } });
const newThread = { "thread/start": [{ reply: { thread: { id: "$params.cwd" } } }] };
const done = (status = "completed") => N("turn/completed", { turn: { id: "u1", status, error: null } });

/** Reads events until stop(collected) is true. */
async function collect(s: HarnessSession, stop: (evs: HarnessEvent[]) => boolean = (e) => e.at(-1)?.k === "turn_end") {
  const out: HarnessEvent[] = [];
  const it = s.events[Symbol.asyncIterator]();
  while (!stop(out)) {
    const r = await it.next();
    if (r.done) break;
    out.push(r.value);
  }
  return out;
}

test("two images and their caption are sent in order in one turn/start", async () => {
  const a = fake({ ...newThread, "turn/start": [
    { reply: { turn: { id: "u1" } } }, N("item/agentMessage/delta", { delta: "$line" }), done(),
  ] });
  const s = await a.start({ cwd: "/work" });
  s.send("caption", [{ mimeType: "image/png", data: "iVBORw0KGgo=", preview: "/9j/" },
    { mimeType: "image/jpeg", data: "/9j/1234", preview: "/9j/" }]);
  const [event] = await collect(s);
  expect(event.k === "text_delta" && JSON.parse(event.text).params.input).toEqual([
    { type: "text", text: "caption", text_elements: [] }, { type: "image", url: "data:image/png;base64,iVBORw0KGgo=" },
    { type: "image", url: "data:image/jpeg;base64,/9j/1234" },
  ]);
});

test("available() checks the command", async () => {
  expect(await new CodexAdapter({ command: "bun" }).available()).toBe(true);
  expect(await new CodexAdapter({ command: "no-such-codex-binary-xyz" }).available()).toBe(false);
});

test("start and one turn: thread/start, turn/start, delta, completed, turn_end", async () => {
  const a = fake({
    ...newThread,
    "turn/start": [
      { reply: { turn: { id: "u1" } } }, N("turn/started", { turn: { id: "u1" } }),
      N("item/agentMessage/delta", { delta: "$params.threadId" }),
      N("item/completed", { item: { type: "agentMessage", id: "m", text: "hi" } }), done(),
    ],
  });
  const s = await a.start({ cwd: "/tmp/one" });
  expect(await s.resumeId).toBe("/tmp/one");
  s.send("hello");
  expect(await collect(s)).toEqual([{ k: "text_delta", text: "/tmp/one" }, { k: "text", text: "hi" }, { k: "turn_end", status: "completed" }]);
  await s.close();
  expect(await collect(s)).toEqual([]);
});

test("listSessions maps threads, converts updatedAt seconds to ms", async () => {
  const a = fake({
    "thread/list": [{ reply: { data: [
      { id: "t1", name: null, preview: "hello", cwd: "$params.cwd", updatedAt: 1796742543 },
      { id: "t2", name: "Named", preview: "", environments: [{ cwd: "/env" }], updatedAt: 5 },
      { id: "t3", name: null, preview: "", cwd: "/w", updatedAt: 6 },
    ] } }],
  });
  expect(await a.listSessions("/w")).toEqual([
    { id: "t1", title: "hello", cwd: "/w", updatedAt: 1796742543000 },
    { id: "t2", title: "Named", cwd: "/env", updatedAt: 5000 },
    { id: "t3", title: "t3", cwd: "/w", updatedAt: 6000 },
  ]);
});

test("command and file approvals answer accept / decline back to the server", async () => {
  const a = fake({
    ...newThread,
    "turn/start": [
      { reply: { turn: { id: "u1" } } },
      { request: { method: "item/commandExecution/requestApproval", params: { threadId: "$params.threadId", turnId: "u1", itemId: "c1", kind: "command", command: "ls", cwd: "/w", reason: "why", networkApprovalContext: { host: "x.dev", protocol: "https" } } } },
      N("item/agentMessage/delta", { delta: "$answer.result" }),
      { request: { method: "item/fileChange/requestApproval", params: { threadId: "$params.threadId", turnId: "u1", itemId: "f1" } } },
      N("item/agentMessage/delta", { delta: "$answer.result" }),
      done(),
    ],
  });
  const s = await a.start({ cwd: "/tmp/ap" });
  s.send("go");
  expect(await collect(s, (e) => e.length === 1)).toEqual([
    { k: "approval_request", approvalId: "c1", tool: "Bash", input: { command: "ls", cwd: "/w", kind: "command", networkApprovalContext: { host: "x.dev", protocol: "https" } }, reason: "why", kind: "other", key: "network" },
  ]);
  s.respondApproval("c1", "allow");
  expect(await collect(s, (e) => e.length === 2)).toEqual([
    { k: "text_delta", text: { decision: "accept" } as any },
    { k: "approval_request", approvalId: "f1", tool: "Edit", input: { reason: undefined, changes: undefined }, kind: "other", key: "file_change" },
  ]);
  s.respondApproval("f1", "deny");
  expect(await collect(s)).toEqual([{ k: "text_delta", text: { decision: "decline" } as any }, { k: "turn_end", status: "completed" }]);
});

test.each([
  ["define_task", "other"], ["pause_task", "other"], ["resume_task", "other"],
  ["group_note", "other"], ["group_search", "read"], ["project_note", "other"],
])("Codex %s calls present their arguments and honor a denied approval", async (tool, kind) => {
  const input = tool==="define_task" ? {name:"weekly",prompt:"check tests"}
    : tool.endsWith("_task") ? {name:"weekly"} : {text:"group verification"};
  const a = fake({ ...newThread, "turn/start": [
    { reply: { turn: { id: "u1" } } },
    { request: { method: "mcpServer/elicitation/request", params: {
      threadId: "$params.threadId", serverName: "harelay_automation", mode: "form",
      requestedSchema: {type:"object",properties:{}},
      _meta: {codex_approval_kind:"mcp_tool_call",tool_name:tool,tool_params:input},
    } } }, N("item/agentMessage/delta", {delta:"$answer.result"}), done(),
  ] });
  const s = await a.start({cwd:"/work",automation:{command:"harelay",args:[]}});
  s.send("schedule");
  const [ev] = await collect(s, e => e.length === 1);
  if (ev.k !== "approval_request") throw Error("missing approval");
  expect(ev).toMatchObject({tool:"harelay_automation/"+tool,kind,input});
  s.respondApproval(ev.approvalId,"deny");
  expect((await collect(s))[0]).toEqual({k:"text_delta",text:{action:"decline",content:null,_meta:null} as any});
});

test("unsupported server requests get -32601 and an error event", async () => {
  const a = fake({
    ...newThread,
    "turn/start": [
      { reply: { turn: { id: "u1" } } },
      { request: { method: "item/tool/requestUserInput", params: { threadId: "$params.threadId", turnId: "u1", itemId: "q" } } },
      N("item/agentMessage/delta", { delta: "$answer.error" }), done(),
    ],
  });
  const s = await a.start({ cwd: "/tmp/un" });
  s.send("go");
  const evs = await collect(s);
  expect(evs[0]).toEqual({ k: "error", message: expect.stringContaining("item/tool/requestUserInput") });
  expect(evs.slice(1)).toEqual([{ k: "text_delta", text: { code: -32601, message: "not supported by harelay" } as any }, { k: "turn_end", status: "completed" }]);
});

test("interrupt cancels pending approvals and sends turn/interrupt for the running turn", async () => {
  const a = fake({
    ...newThread,
    "turn/start": [
      { reply: { turn: { id: "u1" } } }, N("turn/started", { turn: { id: "u1" } }),
      { request: { method: "item/commandExecution/requestApproval", params: { threadId: "$params.threadId", turnId: "u1", itemId: "c1", command: "rm -rf /" } } },
      N("item/agentMessage/delta", { delta: "$answer.result" }),
    ],
    "turn/interrupt": [{ reply: {} }, N("turn/completed", { turn: { id: "$params.turnId", status: "interrupted", error: { message: "$params.turnId" } } })],
  });
  const s = await a.start({ cwd: "/tmp/int" });
  s.send("go");
  expect((await collect(s, (e) => e.length === 1))[0].k).toBe("approval_request");
  await s.interrupt();
  const evs = await collect(s, (e) => e.some((x) => x.k === "turn_end") && e.some((x) => x.k === "text_delta"));
  expect(evs).toContainEqual({ k: "text_delta", text: { decision: "cancel" } as any });
  expect(evs).toContainEqual({ k: "turn_end", status: "interrupted", error: "u1" });
});

const running = [{ reply: { turn: { id: "u1" } } }, N("turn/started", { turn: { id: "u1" } }), N("item/agentMessage/delta", { delta: "go" })];
const turnEnds = async (s: HarnessSession) => { await s.close(); return (await collect(s, () => false)).filter((e) => e.k === "turn_end"); };

test("one turn_end: Codex completes the turn, then turn/interrupt fails", async () => {
  const a = fake({ ...newThread, "turn/start": running, "turn/interrupt": [done("interrupted"), { error: { code: -1, message: "no active turn" } }] });
  const s = await a.start({ cwd: "/tmp/one-end" });
  s.send("go");
  await collect(s, (e) => e.length === 1);
  await s.interrupt();
  expect(await turnEnds(s)).toEqual([{ k: "turn_end", status: "interrupted" }]);
});

test("one turn_end: double interrupt", async () => {
  const a = fake({ ...newThread, "turn/start": running, "turn/interrupt": [done("interrupted"), { reply: {} }] });
  const s = await a.start({ cwd: "/tmp/dbl" });
  s.send("go");
  await collect(s, (e) => e.length === 1);
  await Promise.all([s.interrupt(), s.interrupt()]);
  await s.interrupt();
  expect(await turnEnds(s)).toEqual([{ k: "turn_end", status: "interrupted" }]);
});

test("one turn_end: send failure, then interrupt", async () => {
  const a = fake({ ...newThread, "turn/start": [{ error: { code: -1, message: "nope" } }] });
  const s = await a.start({ cwd: "/tmp/sendfail" });
  s.send("go");
  expect(await collect(s)).toEqual([{ k: "turn_end", status: "failed", error: "nope" }]);
  await s.interrupt();
  expect(await turnEnds(s)).toEqual([]);
});

test("a late turn/completed for a locally ended turn does not end the next turn", async () => {
  const a = fake({ ...newThread, "turn/start": running, "turn/interrupt": [{ error: { code: -1, message: "busy" } }], "thread/list": [{ notify: { method: "turn/completed", params: { threadId: "/tmp/late", turn: { id: "u1", status: "interrupted", error: null } } } }, { reply: { data: [] } }] });
  const s = await a.start({ cwd: "/tmp/late" });
  s.send("go");
  await collect(s, (e) => e.length === 1);
  await s.interrupt(); // turn/interrupt fails → ended locally
  expect(await collect(s)).toEqual([{ k: "turn_end", status: "interrupted" }]);
  await a.listSessions(); // Codex's own completion of u1 arrives late
  expect(await turnEnds(s)).toEqual([]);
});

test("close interrupts the running turn and unsubscribes the thread", async () => {
  const obs = (delta: string) => ({ notify: { method: "item/agentMessage/delta", params: { threadId: "/tmp/obs", delta } } });
  const a = fake({ ...newThread, "turn/start": running, "turn/interrupt": [obs("$params.turnId"), { reply: {} }], "thread/unsubscribe": [obs("$params.threadId"), { reply: { status: "unsubscribed" } }] });
  const watcher = await a.start({ cwd: "/tmp/obs" });
  const s = await a.start({ cwd: "/tmp/closing" });
  s.send("go");
  await collect(s, (e) => e.length === 1);
  await s.close();
  expect(await collect(watcher, (e) => e.length === 2)).toEqual([{ k: "text_delta", text: "u1" }, { k: "text_delta", text: "/tmp/closing" }]);
});

test("thread/start and thread/resume carry the safety settings", async () => {
  const a = fake({ "thread/start": [{ reply: { thread: { id: "$line" } } }], "thread/resume": [{ reply: { thread: { id: "$line" } } }], "thread/turns/list": [{ reply: { data: [] } }] });
  const safety = { approvalPolicy: "on-request", sandbox: "workspace-write", approvalsReviewer: "user" };
  const s1 = await a.start({ cwd: "/tmp/s" });
  expect(JSON.parse(await s1.resumeId).params).toEqual({ cwd: "/tmp/s", ...safety });
  const s2 = await a.start({ cwd: "/tmp/s", resumeId: "old" });
  expect(JSON.parse(await s2.resumeId).params).toEqual({ threadId: "old", excludeTurns: true, cwd: "/tmp/s", ...safety });
});

test("approvals: unknown thread declined, same id replaces the earlier one, leftovers cancelled on turn_end", async () => {
  const ask = (threadId: string) => ({ request: { method: "item/commandExecution/requestApproval", params: { threadId, turnId: "u1", itemId: "c1", command: "ls" } } });
  const answer = { notify: { method: "item/agentMessage/delta", params: { threadId: "/tmp/apx", delta: "$answer.result" } } };
  const a = fake({
    ...newThread,
    "turn/start": [{ reply: { turn: { id: "u1" } } }, N("turn/started", { turn: { id: "u1" } }), ask("nope"), answer, ask("/tmp/apx"), answer],
    "thread/list": [{ reply: { data: [] } }, ask("/tmp/apx"), answer], // listSessions() triggers a second c1
    "thread/resume": [{ reply: { thread: { id: "$params.threadId" } } }, N("turn/completed", { threadId: "/tmp/apx", turn: { id: "u1", status: "completed", error: null } })],
    "thread/turns/list": [{ reply: { data: [] } }],
  });
  const s = await a.start({ cwd: "/tmp/apx" });
  s.send("go");
  expect(await collect(s, (e) => e.length === 2)).toEqual([
    { k: "text_delta", text: { decision: "decline" } as any },
    { k: "approval_request", approvalId: "c1", tool: "Bash", input: { command: "ls" }, kind: "exec", key: "command" },
  ]);
  void a.listSessions();
  const second = await collect(s, (e) => e.length === 2);
  expect(second).toContainEqual({ k: "text_delta", text: { decision: "decline" } as any });
  expect(second).toContainEqual({ k: "approval_request", approvalId: "c1", tool: "Bash", input: { command: "ls" }, kind: "exec", key: "command" });
  await a.start({ cwd: "/tmp/other", resumeId: "other" }); // its thread/resume sends turn/completed for /tmp/apx
  expect(await collect(s, (e) => e.length === 2)).toEqual([{ k: "turn_end", status: "completed" }, { k: "text_delta", text: { decision: "cancel" } as any }]);
});

test("a fatal error carried by the failed turn_end is shown once", async () => {
  const a = fake({
    ...newThread,
    "turn/start": [
      { reply: { turn: { id: "u1" } } }, N("turn/started", { turn: { id: "u1" } }),
      N("error", { error: { message: "quota" }, willRetry: false }),
      N("turn/completed", { turn: { id: "u1", status: "failed", error: { message: "quota" } } }),
    ],
  });
  const s = await a.start({ cwd: "/tmp/err" });
  s.send("go");
  expect(await collect(s)).toEqual([{ k: "error", message: "quota" }, { k: "turn_end", status: "failed" }]);
});

const turn = (id: string, q: string, a: string) => ({ id, status: "completed", error: null, items: [
  { type: "userMessage", id: `${id}q`, content: [{ type: "text", text: q, text_elements: [] }] },
  { type: "agentMessage", id: `${id}a`, text: a },
] });

test("resume excludes turns from thread/resume and pages the history in order; history comes first", async () => {
  const a = fake({
    "thread/resume": [{ reply: { thread: { id: "$params.threadId" } } }],
    // Long threads: one full reply can pass the app-server's 16 MiB limit and is never answered.
    "thread/turns/list#1": [{ reply: { data: [turn("u0", "old q", "old a")], nextCursor: "c1" } }],
    "thread/turns/list#2": [{ reply: { data: [turn("u1", "$params.cursor", "$params.sortDirection")], nextCursor: null } }],
    "turn/start": [{ reply: { turn: { id: "u2" } } }, N("item/agentMessage/delta", { delta: "$params.threadId" }), done()],
  });
  const s = await a.start({ cwd: "/tmp/res", resumeId: "th-old" });
  expect(await s.resumeId).toBe("th-old");
  s.send("new");
  expect(await collect(s)).toEqual([
    { k: "user_text", text: "old q" }, { k: "text", text: "old a" },
    { k: "user_text", text: "c1" }, { k: "text", text: "asc" },
    { k: "text_delta", text: "th-old" }, { k: "turn_end", status: "completed" },
  ]);

  const b = fake({ "thread/resume": [{ reply: { thread: { id: "$params.threadId" } } }], "thread/turns/list": [{ error: { code: -1, message: "gone" } }] });
  const s2 = await b.start({ cwd: "/tmp/res", resumeId: "th-x" });
  expect(await collect(s2, (e) => e.length === 1)).toEqual([{ k: "error", message: expect.stringContaining("gone") }]);
});

test("history falls back to thread/read on an app-server without thread/turns/list", async () => {
  const a = fake({
    "thread/resume": [{ reply: { thread: { id: "$params.threadId" } } }],
    "thread/turns/list": [{ error: { code: -32600, message: "Invalid request: unknown variant `thread/turns/list`, expected one of `initialize`" } }],
    "thread/read": [{ reply: { thread: { id: "$params.threadId", turns: [turn("u0", "old q", "$params.includeTurns")] } } }],
  });
  expect(await a.readHistory("/tmp/res", "th-old")).toEqual([{ k: "user_text", text: "old q" }, { k: "text", text: true as any }]);
});

test("app-server exit fails the session's events; the next start spawns a new process", async () => {
  const a = fake({ ...newThread, "turn/start": [{ exit: 1 }] });
  const s = await a.start({ cwd: "/tmp/die" });
  s.send("go");
  await expect(collect(s)).rejects.toThrow("codex app-server exited");
  const s2 = await a.start({ cwd: "/tmp/again" });
  expect(await s2.resumeId).toBe("/tmp/again");
});

test("notifications of two threads stay apart", async () => {
  const a = fake({ ...newThread, "turn/start": [{ reply: { turn: { id: "u1" } } }, N("item/agentMessage/delta", { delta: "$params.threadId" }), done()] });
  const [s1, s2] = await Promise.all([a.start({ cwd: "/tmp/a" }), a.start({ cwd: "/tmp/b" })]);
  s1.send("x");
  s2.send("y");
  const [e1, e2] = await Promise.all([collect(s1), collect(s2)]);
  expect(e1).toEqual([{ k: "text_delta", text: "/tmp/a" }, { k: "turn_end", status: "completed" }]);
  expect(e2).toEqual([{ k: "text_delta", text: "/tmp/b" }, { k: "turn_end", status: "completed" }]);
});

test("a second (late) resume of a live thread is closed and leaves the live session alone", async () => {
  const a = fake({
    "thread/resume": [{ reply: { thread: { id: "$params.threadId" } } }],
    "thread/turns/list": [{ reply: { data: [] } }],
    "thread/unsubscribe": [N("item/agentMessage/delta", { delta: "unsubscribed" }), { reply: {} }],
    "turn/start": [{ reply: { turn: { id: "u1" } } }, N("item/agentMessage/delta", { delta: "live" }), done()],
  });
  const s1 = await a.start({ cwd: "/tmp/dup", resumeId: "X" });
  const s2 = await a.start({ cwd: "/tmp/dup", resumeId: "X" });
  expect(await collect(s2, () => false)).toEqual([]); // already ended
  s1.send("go");
  expect(await collect(s1)).toEqual([{ k: "text_delta", text: "live" }, { k: "turn_end", status: "completed" }]);
});

test("file approval carries the changes cached from item/started", async () => {
  const changes = [{ path: "/w/a.txt", kind: { type: "add" }, diff: "x" }];
  const a = fake({
    ...newThread,
    "turn/start": [
      { reply: { turn: { id: "u1" } } },
      N("item/started", { item: { type: "fileChange", id: "f1", changes, status: "inProgress" } }),
      { request: { method: "item/fileChange/requestApproval", params: { threadId: "$params.threadId", turnId: "u1", itemId: "f1", reason: "r" } } },
    ],
  });
  const s = await a.start({ cwd: "/tmp/ch" });
  s.send("go");
  const evs = await collect(s, (e) => e.length === 2);
  expect(evs[1]).toEqual({ k: "approval_request", approvalId: "f1", tool: "Edit", input: { reason: "r", changes }, reason: "r", kind: "other", key: "file_change" });
});

test("file approval with grantRoot is declined without asking the phone", async () => {
  const a = fake({
    ...newThread,
    "turn/start": [
      { reply: { turn: { id: "u1" } } },
      { request: { method: "item/fileChange/requestApproval", params: { threadId: "$params.threadId", turnId: "u1", itemId: "f1", grantRoot: "/w" } } },
      N("item/agentMessage/delta", { delta: "$answer.result" }), done(),
    ],
  });
  const s = await a.start({ cwd: "/tmp/gr" });
  s.send("go");
  expect(await collect(s)).toEqual([
    { k: "error", message: expect.stringContaining("/w") },
    { k: "text_delta", text: { decision: "decline" } as any },
    { k: "turn_end", status: "completed" },
  ]);
});

test("turn/start carries model, and approvalPolicy/sandboxPolicy for yolo (and the safe policy after it)", async () => {
  const a = fake({
    ...newThread,
    "turn/start": [{ reply: { turn: {} } }, N("item/agentMessage/delta", { delta: "$line" }), N("turn/completed", { turn: { status: "completed", error: null } })], // no turn ids: every turn ends
  });
  const s = await a.start({ cwd: "/tmp/pol", model: "gpt-a" });
  const turn = async (): Promise<Record<string, unknown>> => {
    s.send("go");
    const evs = await collect(s);
    const { model, approvalPolicy, sandboxPolicy } = JSON.parse((evs[0] as { text: string }).text).params;
    return { model, approvalPolicy, sandboxPolicy };
  };
  expect(await turn()).toEqual({ model: "gpt-a" }); // normal: nothing overridden, as before
  await s.configure!({ model: "gpt-b", approval: "yolo" });
  expect(await turn()).toEqual({ model: "gpt-b", approvalPolicy: "never", sandboxPolicy: { type: "dangerFullAccess" } });
  await s.configure!({ approval: "trust" });
  expect(await turn()).toEqual({
    approvalPolicy: "on-request",
    sandboxPolicy: { type: "workspaceWrite", writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false },
  });
  await s.close();
});

test("file approval inside cwd is kind edit", async () => {
  const changes = [{ path: "/tmp/in/a.txt", kind: { type: "add" }, diff: "x" }, { path: "b.txt", kind: { type: "add" }, diff: "y" }];
  const a = fake({
    ...newThread,
    "turn/start": [
      { reply: { turn: { id: "u1" } } },
      N("item/started", { item: { type: "fileChange", id: "f1", changes, status: "inProgress" } }),
      { request: { method: "item/fileChange/requestApproval", params: { threadId: "$params.threadId", turnId: "u1", itemId: "f1" } } },
    ],
  });
  const s = await a.start({ cwd: "/tmp/in" });
  s.send("go");
  expect((await collect(s, (e) => e.length === 2))[1]).toMatchObject({ k: "approval_request", kind: "edit", key: "file_change" });
  await s.close();
});

test("models() maps model/list, hidden ones dropped", async () => {
  const a = fake({ "model/list": [{ reply: { data: [
    { id: "a", model: "gpt-a", displayName: "GPT A", hidden: false }, { id: "h", model: "gpt-h", displayName: "Hidden", hidden: true }, { id: "n", model: 5 },
  ], nextCursor: null } }] });
  expect(await a.models()).toEqual([{ id: "gpt-a", name: "GPT A" }]);
});

test("a file change that moves a file out of cwd is other, not edit; a network approval has its own key", async () => {
  const changes = [{ path: "/tmp/in/a.txt", kind: { type: "update", move_path: "/Users/someone/.zshenv" }, diff: "x" }];
  const camel = [{ path: "/tmp/in/a.txt", kind: { type: "update", movePath: "/etc/x" }, diff: "x" }];
  const inside = [{ path: "/tmp/in/a.txt", kind: { type: "update", move_path: "/tmp/in/b.txt" }, diff: "x" }];
  const fileAsk = (id: string, c: object) => [
    N("item/started", { item: { type: "fileChange", id, changes: c, status: "inProgress" } }),
    { request: { method: "item/fileChange/requestApproval", params: { threadId: "$params.threadId", turnId: "u1", itemId: id } } },
  ];
  const a = fake({
    ...newThread,
    "turn/start": [
      { reply: { turn: { id: "u1" } } }, ...fileAsk("f1", changes), ...fileAsk("f2", camel), ...fileAsk("f3", inside),
      { request: { method: "item/commandExecution/requestApproval", params: { threadId: "$params.threadId", turnId: "u1", itemId: "c1", command: "curl x", networkApprovalContext: { host: "x.dev", protocol: "https" } } } },
    ],
  });
  const s = await a.start({ cwd: "/tmp/in" });
  s.send("go");
  const got: unknown[] = [];
  for (const id of ["f1", "f2", "f3", "c1"]) {
    const evs = await collect(s, (e) => e.some((x) => x.k === "approval_request"));
    const r = evs.find((e) => e.k === "approval_request")!;
    if (r.k === "approval_request") got.push([r.approvalId, r.kind, r.key]);
    s.respondApproval(id, "allow");
  }
  expect(got).toEqual([["f1", "other", "file_change"], ["f2", "other", "file_change"], ["f3", "edit", "file_change"], ["c1", "other", "network"]]);
  await s.close();
});

test("lowering from yolo while a yolo turn runs throws (so the session is restarted); otherwise configure just stores", async () => {
  const a = fake({ ...newThread, "turn/start": [{ reply: { turn: { id: "u1" } } }, N("turn/started", { turn: { id: "u1" } })] });
  const s = await a.start({ cwd: "/tmp/dn", approval: "yolo" });
  await s.configure!({ approval: "trust" }); // no turn running: next turn/start carries the safe policy
  await s.configure!({ approval: "yolo" });
  s.send("go");
  await collect(s, () => true);
  await Bun.sleep(50); // turn/started arrives
  await s.configure!({ approval: "yolo", model: "m" }); // still yolo: fine
  await expect(s.configure!({ approval: "normal" })).rejects.toThrow();
  await s.close();
});

test("a grantRoot file approval is declined outright, inside cwd or not, never classified", async () => {
  for (const grantRoot of ["/tmp/gr", "/elsewhere"]) {
    const a = fake({
      ...newThread,
      "turn/start": [
        { reply: { turn: { id: "u1" } } },
        { request: { method: "item/fileChange/requestApproval", params: { threadId: "$params.threadId", turnId: "u1", itemId: "f1", grantRoot } } },
        N("item/agentMessage/delta", { delta: "$answer.result" }),
      ],
    });
    const s = await a.start({ cwd: "/tmp/gr", approval: "yolo" });
    s.send("go");
    const evs = await collect(s, (e) => e.some((x) => x.k === "text_delta"));
    expect(evs.some((e) => e.k === "approval_request")).toBe(false);
    expect(evs.find((e) => e.k === "text_delta")).toEqual({ k: "text_delta", text: { decision: "decline" } as any });
    await s.close();
  }
});

test("model capabilities, explicit turn effort and reset to the configured default", async () => {
  const a = fake({
    ...newThread,
    "model/list": [{ reply: { data: [{
      model: "gpt-a", supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "ultra" }],
      defaultReasoningEffort: "ultra", isDefault: true,
    }] } }],
    "config/read": [{ reply: { config: { model: "gpt-a", model_reasoning_effort: "low" } } }],
    "turn/start": [{ reply: { turn: {} } }, N("item/agentMessage/delta", { delta: "$line" }),
      N("turn/completed", { turn: { status: "completed", error: null } })],
  });
  expect(await a.models()).toEqual([{ id: "gpt-a", name: "gpt-a", efforts: ["low", "ultra"], isDefault: true }]);
  const s = await a.start({ cwd: "/tmp/effort", effort: "ultra" });
  const turnEffort = async () => {
    s.send("go");
    return JSON.parse(((await collect(s))[0] as { text: string }).text).params.effort;
  };
  expect(await turnEffort()).toBe("ultra");
  await s.configure!({ effort: "" });
  expect(await turnEffort()).toBe("low");
  await s.close();
});

test("an updated codex replaces the app-server once no session uses it", async () => {
  let version = "0.1 (stable)";
  const a = fake({ ...newThread, "thread/list": [{ reply: { data: [{ id: "$pid", name: null, preview: "", updatedAt: 1 }] } }] },
    { version: async () => version, versionTtlMs: 0 });
  const pid = async () => (await a.listSessions())[0]!.id;
  expect(await a.outdated()).toBe(false); // nothing running yet
  const first = await pid();
  const s = await a.start({ cwd: "/tmp/upd" });
  version = "0.2 (stable)";
  expect(await a.outdated()).toBe(true);
  expect(await pid()).toBe(first); // its thread stays locked to this process, so it keeps running
  await s.close();
  const second = await pid();
  expect(second).not.toBe(first);
  expect(() => process.kill(Number(first), 0)).toThrow(); // stopped before the new one started
  expect(await a.outdated()).toBe(false);
});
