import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HarnessEvent } from "@harelay/protocol";
import { ClaudeAdapter } from "../src/adapters/claude";
import type { HarnessSession } from "../src/adapters/types";

const load = (f: string) => readFileSync(join(import.meta.dir, "fixtures", f), "utf8").trim().split("\n").map((l) => JSON.parse(l));
/** Splits a fixture into turns at each result line. */
function turns(lines: any[]): any[][] {
  const out: any[][] = [[]];
  for (const l of lines) {
    out[out.length - 1].push(l);
    if (l.type === "result") out.push([]);
  }
  return out;
}
const CHAT = turns(load("claude.jsonl"));
const APPROVAL = turns(load("claude-approval.jsonl"));
const SID = "d9becca4-298d-4484-9620-59b09915632e";
const TOUCH = "toolu_bdrk_01Jks79NNYwQUA3QyTaQB9TG";

/**
 * Fake SDK query: replays one scripted turn per prompt message.
 * `__canUseTool` lines call options.canUseTool (awaited, or collected when `nowait` until an `__await` line);
 * `__hang` waits until the abortController fires, then throws; `__throw` throws.
 */
function fake(script: any[][], opts: { interruptRejects?: boolean; refuseMode?: boolean; modeReply?: (m: string) => unknown; hangModels?: boolean } = {}) {
  const calls: any[] = [], decisions: any[] = [], signals: AbortController[] = [], controls: unknown[][] = [];
  const prompts: unknown[] = [];
  const query = (params: { prompt: AsyncIterable<unknown>; options: any }) => {
    calls.push(params);
    let stop = false, active = false;
    const gen = (async function* () {
      let i = 0;
      for await (const prompt of params.prompt) {
        prompts.push(prompt);
        active = true;
        let waiting: Promise<unknown>[] = [];
        for (const line of script[i++] ?? []) {
          if (stop) break;
          if (line.__throw) throw new Error(line.__throw);
          if (line.__hang) {
            await new Promise((_, rej) => params.options.abortController.signal.addEventListener("abort", () => rej(new Error("aborted"))));
          } else if (line.__await) {
            decisions.push(...await Promise.all(waiting));
            waiting = [];
          } else if (line.__canUseTool) {
            const { toolName, inp, toolUseID } = line.__canUseTool, ac = new AbortController();
            signals.push(ac);
            const p = params.options.canUseTool(toolName, inp, { signal: ac.signal, toolUseID, decisionReason: "asks" });
            if (line.nowait) waiting.push(p);
            else decisions.push(await p);
          } else yield line;
        }
        active = false;
        if (stop) {
          stop = false;
          yield { type: "result", subtype: "error_during_execution", errors: [], session_id: SID };
        }
      }
    })();
    return Object.assign(gen, {
      interrupt: async () => {
        if (opts.interruptRejects) throw new Error("control channel closed");
        if (active) stop = true; // like the real SDK, interrupting an idle query is a no-op
      },
      setModel: async (m?: string) => { controls.push(["setModel", m]); },
      setPermissionMode: async (m: string) => { controls.push(["setPermissionMode", m]); if (opts.refuseMode) throw new Error("refused"); return opts.modeReply ? opts.modeReply(m) : { mode: m }; },
      applyFlagSettings: async (v: unknown) => { controls.push(["applyFlagSettings", v]); },
      supportedModels: async () => { controls.push(["supportedModels"]); if (opts.hangModels) await new Promise(() => {}); return [{ value: "opus", displayName: "Opus", description: "" }, { value: "x", displayName: "", description: "" }]; },
      close: () => { controls.push(["close"]); },
    });
  };
  const none = (async () => []) as any;
  return { calls, prompts, decisions, signals, controls, deps: { query: query as any, listSessions: none, getSessionMessages: none } };
}

async function until(s: HarnessSession, k: HarnessEvent["k"]): Promise<HarnessEvent[]> {
  const it = s.events[Symbol.asyncIterator](), out: HarnessEvent[] = [];
  for (;;) {
    const r = await it.next();
    if (r.done) return out;
    out.push(r.value);
    if (r.value.k === k) return out;
  }
}

let s: HarnessSession | undefined;
afterEach(async () => { await s?.close(); s = undefined; });

test("multiple photos become ordered native SDK image blocks in one turn without text", async () => {
  const f = fake(CHAT);
  s = await new ClaudeAdapter({}, f.deps).start({ cwd: "/work" });
  s.send("", [{ mimeType: "image/png", data: "iVBORw0KGgo=", preview: "/9j/" },
    { mimeType: "image/jpeg", data: "/9j/1234", preview: "/9j/" }]);
  await until(s, "turn_end");
  expect(f.prompts[0]).toMatchObject({ message: { content: [
    { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" } },
    { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "/9j/1234" } },
  ] } });
});

test("native cron snapshots keep Claude awake until cleared; live background work is independent", async () => {
  const background = (tasks: unknown[]) => ({ type: "system", subtype: "background_tasks_changed", tasks });
  const end = { type: "result", subtype: "success", session_id: SID };
  const f = fake([[background([{ task_id: "a" }]), end], [background([{ task_id: "watch", ambient: true }]), end]]);
  s = await new ClaudeAdapter({}, f.deps).start({ cwd: "/work" });
  const stop = f.calls[0].options.hooks.Stop[0].hooks[0];
  expect(s.keepAliveWhileIdle).toBe(false);
  await stop({ hook_event_name: "Stop", session_crons: [{ id: "job" }] });
  expect(s.keepAliveWhileIdle).toBe(true);
  s.send("run a task");
  await until(s, "turn_end");
  await stop({ hook_event_name: "Stop", session_crons: [] });
  expect(s.keepAliveWhileIdle).toBe(true);
  s.send("task finished");
  await until(s, "turn_end");
  expect(s.keepAliveWhileIdle).toBe(false);
});

test("plain chat streams text and resolves resumeId from the first message", async () => {
  const f = fake(CHAT);
  s = await new ClaudeAdapter({}, f.deps).start({ cwd: "/work" });
  s.send("Reply OK");
  expect(await until(s, "turn_end")).toEqual([
    { k: "text_delta", text: "OK" }, { k: "text", text: "OK" }, { k: "turn_end", status: "completed" },
  ]);
  expect(await s.resumeId).toBe(SID);
  expect(f.calls[0].prompt).toBeDefined();
  expect(f.calls[0].options).toMatchObject({ cwd: "/work", includePartialMessages: true, permissionMode: "default" });
  expect(f.calls[0].options.resume).toBeUndefined();
});

test("approval allow passes the original input back", async () => {
  const f = fake(APPROVAL);
  s = await new ClaudeAdapter({}, f.deps).start({ cwd: "/work" });
  s.send("touch");
  const evs = await until(s, "approval_request");
  const req = evs.at(-1)!;
  expect(req).toEqual({ k: "approval_request", approvalId: TOUCH, tool: "Bash", input: { command: "touch harelay-probe-$RANDOM.txt", description: "Create a probe file with random suffix" }, reason: "asks", kind: "exec", key: "Bash" });
  s.respondApproval(TOUCH, "allow");
  expect((await until(s, "turn_end")).at(-1)).toEqual({ k: "turn_end", status: "completed" });
  expect(f.decisions).toEqual([{ behavior: "allow", updatedInput: (req as any).input }]);
});

test("approval deny carries the message; unknown ids are ignored", async () => {
  const f = fake(APPROVAL);
  s = await new ClaudeAdapter({}, f.deps).start({ cwd: "/work" });
  s.send("touch");
  await until(s, "approval_request");
  s.respondApproval("nope", "allow");
  s.respondApproval(TOUCH, "deny", "not now");
  await until(s, "turn_end");
  expect(f.decisions).toEqual([{ behavior: "deny", message: "not now" }]);
});

test("AskUserQuestion is denied without an approval card", async () => {
  const f = fake([[{ __canUseTool: { toolName: "AskUserQuestion", inp: { questions: [] }, toolUseID: "q1" } }, { type: "result", subtype: "success", session_id: SID }]]);
  s = await new ClaudeAdapter({}, f.deps).start({ cwd: "/work" });
  s.send("ask me");
  expect(await until(s, "turn_end")).toEqual([{ k: "turn_end", status: "completed" }]);
  expect(f.decisions).toEqual([{ behavior: "deny", message: expect.any(String) }]);
});

test("interrupt while an approval is pending denies it and ends the turn as interrupted", async () => {
  const f = fake(APPROVAL);
  s = await new ClaudeAdapter({}, f.deps).start({ cwd: "/work" });
  s.send("touch");
  await until(s, "approval_request");
  await s.interrupt();
  expect((await until(s, "turn_end")).at(-1)).toEqual({ k: "turn_end", status: "interrupted" });
  expect(f.decisions).toEqual([{ behavior: "deny", message: expect.any(String), interrupt: true }]);
});

test("a late interrupt after the result does not mislabel the next turn", async () => {
  const f = fake(CHAT);
  s = await new ClaudeAdapter({}, f.deps).start({ cwd: "/work" });
  s.send("one");
  await until(s, "turn_end");
  await s.interrupt();
  s.send("two");
  expect((await until(s, "turn_end")).at(-1)).toEqual({ k: "turn_end", status: "completed" });
});

test("a failing interrupt aborts the query so events throw instead of hanging", async () => {
  const f = fake([[{ __hang: true }]], { interruptRejects: true });
  s = await new ClaudeAdapter({}, f.deps).start({ cwd: "/work" });
  s.send("hang");
  await s.interrupt();
  await expect(until(s, "turn_end")).rejects.toThrow("aborted");
});

test("an SDK-side abort signal settles the pending approval as deny", async () => {
  const f = fake(APPROVAL);
  s = await new ClaudeAdapter({}, f.deps).start({ cwd: "/work" });
  s.send("touch");
  await until(s, "approval_request");
  f.signals[0].abort();
  await until(s, "turn_end");
  expect(f.decisions).toEqual([{ behavior: "deny", message: expect.any(String) }]);
  s.respondApproval(TOUCH, "allow"); // already settled: ignored
  expect(f.decisions).toHaveLength(1);
});

test("two approvals can be pending at once and are answered independently", async () => {
  const ask = (id: string) => ({ __canUseTool: { toolName: "Bash", inp: { command: id }, toolUseID: id }, nowait: true });
  const f = fake([[ask("a1"), ask("a2"), { __await: true }, { type: "result", subtype: "success", session_id: SID }]]);
  s = await new ClaudeAdapter({}, f.deps).start({ cwd: "/work" });
  s.send("two");
  await until(s, "approval_request");
  await until(s, "approval_request");
  s.respondApproval("a2", "deny", "no");
  s.respondApproval("a1", "allow");
  await until(s, "turn_end");
  expect(f.decisions).toEqual([{ behavior: "allow", updatedInput: { command: "a1" } }, { behavior: "deny", message: "no" }]);
});

test("a duplicate toolUseID denies the earlier pending approval", async () => {
  const ask = (n: number) => ({ __canUseTool: { toolName: "Bash", inp: { n }, toolUseID: "dup" }, nowait: true });
  const f = fake([[ask(1), ask(2), { __await: true }, { type: "result", subtype: "success", session_id: SID }]]);
  s = await new ClaudeAdapter({}, f.deps).start({ cwd: "/work" });
  s.send("dup");
  await until(s, "approval_request");
  await until(s, "approval_request");
  s.respondApproval("dup", "allow");
  await until(s, "turn_end");
  expect(f.decisions).toEqual([{ behavior: "deny", message: expect.any(String) }, { behavior: "allow", updatedInput: { n: 2 } }]);
});

test("close aborts the query and swallows the resulting error", async () => {
  const f = fake([[{ __hang: true }]]);
  s = await new ClaudeAdapter({}, f.deps).start({ cwd: "/work" });
  s.send("hang");
  await Bun.sleep(5);
  await s.close();
  expect(f.calls[0].options.abortController.signal.aborted).toBe(true);
  await Bun.sleep(5);
  expect(await until(s, "turn_end")).toEqual([]);
});

test("resume refuses a live Claude session before spawning, then allows retry with stale records", async () => {
  const f = fake(CHAT), adapter = new ClaudeAdapter({}, f.deps);
  const config = mkdtempSync(join(tmpdir(), "harelay-claude-"));
  const previous = process.env.CLAUDE_CONFIG_DIR;
  const dir = join(config, "sessions"), file = join(dir, `${process.pid}.json`);
  try {
    process.env.CLAUDE_CONFIG_DIR = config;
    mkdirSync(dir);
    writeFileSync(file, JSON.stringify({ pid: process.pid, sessionId: SID }));
    await expect(adapter.start({ cwd: "/work", resumeId: SID })).rejects.toMatchObject({ code: "resume_failed", message: expect.stringContaining("其他进程") });
    expect(f.calls).toHaveLength(0);
    writeFileSync(file, JSON.stringify({ pid: process.pid, sessionId: process.platform === "linux" ? SID : "other", procStart: "0" }));
    writeFileSync(join(dir, "2147483647.json"), JSON.stringify({ pid: 2147483647, sessionId: SID }));
    writeFileSync(join(dir, "4.json"), "{");
    s = await adapter.start({ cwd: "/work", resumeId: SID });
    expect(f.calls).toHaveLength(1);
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previous;
    rmSync(config, { recursive: true, force: true });
  }
});

test("a timed-out resume finishing history cannot spawn another CLI", async () => {
  const f = fake(CHAT);
  let finish!: () => void;
  const history = new Promise<[]>(resolve => { finish = () => resolve([]); });
  const adapter = new ClaudeAdapter({}, { ...f.deps, getSessionMessages: () => history });
  const abort = new AbortController();
  const start = adapter.start({ cwd: "/work", resumeId: SID }, abort.signal);
  abort.abort();
  finish();
  await expect(start).rejects.toThrow();
  expect(f.calls).toHaveLength(0);
});

test("resume replays history before live events and passes resume", async () => {
  const f = fake(CHAT);
  const history = [
    { type: "user", message: { role: "user", content: "earlier" } },
    { type: "assistant", message: { content: [{ type: "text", text: "before" }] } },
  ];
  let asked: unknown[] = [];
  const getSessionMessages = (async (...a: unknown[]) => { asked = a; return history; }) as any;
  s = await new ClaudeAdapter({}, { ...f.deps, getSessionMessages }).start({ cwd: "/work", resumeId: "old-id" });
  expect(await s.resumeId).toBe("old-id");
  expect(asked).toEqual(["old-id", { dir: "/work" }]);
  expect(f.calls[0].options.resume).toBe("old-id");
  s.send("again");
  expect((await until(s, "turn_end")).slice(0, 3)).toEqual([
    { k: "user_text", text: "earlier" }, { k: "text", text: "before" }, { k: "text_delta", text: "OK" },
  ]);
});

test("history failure surfaces as an error event but the session still starts", async () => {
  const f = fake(CHAT);
  const getSessionMessages = (async () => { throw new Error("gone"); }) as any;
  s = await new ClaudeAdapter({}, { ...f.deps, getSessionMessages }).start({ cwd: "/work", resumeId: "old-id" });
  s.send("again");
  const evs = await until(s, "turn_end");
  expect(evs[0]).toMatchObject({ k: "error" });
  expect(evs.at(-1)).toEqual({ k: "turn_end", status: "completed" });
});

test("a crashing query makes events throw", async () => {
  const f = fake([[{ __throw: "process died" }]]);
  s = await new ClaudeAdapter({}, f.deps).start({ cwd: "/work" });
  s.send("hi");
  await expect(until(s, "turn_end")).rejects.toThrow("process died");
});

test("child env drops nested Claude Code variables; close ends events", async () => {
  const prev = process.env.CLAUDE_CODE_SESSION_ID;
  process.env.CLAUDE_CODE_SESSION_ID = "outer";
  try {
    const f = fake(CHAT);
    s = await new ClaudeAdapter({ executable: "/bin/claude" }, f.deps).start({ cwd: "/work" });
    expect(f.calls[0].options.env.CLAUDE_CODE_SESSION_ID).toBeUndefined();
    expect(f.calls[0].options.env.PATH).toBe(process.env.PATH);
    expect(f.calls[0].options.pathToClaudeCodeExecutable).toBe("/bin/claude");
    await s.close();
    expect(await until(s, "turn_end")).toEqual([]);
  } finally {
    if (prev === undefined) delete process.env.CLAUDE_CODE_SESSION_ID;
    else process.env.CLAUDE_CODE_SESSION_ID = prev;
  }
});

test("listSessions maps SDK session info", async () => {
  let asked: unknown;
  const listSessions = (async (o: unknown) => {
    asked = o;
    return [
      { sessionId: "a", summary: "sum", customTitle: "Custom", lastModified: 5, cwd: "/w" },
      { sessionId: "b", summary: "", firstPrompt: "first", lastModified: 6 },
      { sessionId: "c", summary: "", lastModified: 7 },
    ];
  }) as any;
  const a = new ClaudeAdapter({}, { ...fake([]).deps, listSessions });
  expect(await a.available()).toBe(true);
  expect(await a.listSessions("/x")).toEqual([
    { id: "a", title: "Custom", cwd: "/w", updatedAt: 5 },
    { id: "b", title: "first", cwd: "/x", updatedAt: 6 },
    { id: "c", title: "c", cwd: "/x", updatedAt: 7 },
  ]);
  expect(asked).toEqual({ dir: "/x", limit: 50 });
});

test("approval level picks the permission mode; yolo also allows skipping permissions; model is passed at start", async () => {
  const f = fake([]);
  const a = new ClaudeAdapter({}, f.deps);
  for (const approval of [undefined, "normal", "read", "trust", "yolo"] as const) await (await a.start({ cwd: "/w", approval, model: approval && "opus" })).close();
  expect(f.calls.map((c) => [c.options.permissionMode, c.options.allowDangerouslySkipPermissions, c.options.model])).toEqual([
    ["default", undefined, undefined], ["default", undefined, "opus"], ["default", undefined, "opus"], ["acceptEdits", undefined, "opus"], ["bypassPermissions", true, "opus"],
  ]);
});

test("approval_request carries kind and key: in-project edit, outside edit, read, command", async () => {
  const ask = (toolName: string, inp: object, toolUseID: string) => ({ __canUseTool: { toolName, inp, toolUseID }, nowait: true });
  const f = fake([[ask("Edit", { file_path: "/w/src/a.ts" }, "e1"), ask("Write", { file_path: "/etc/x" }, "e2"), ask("Write", { file_path: "/w/.git/hooks/pre-commit" }, "e3"),
    ask("Grep", { pattern: "x" }, "r1"), ask("Bash", { command: "ls" }, "b1"), ask("Task", {}, "t1"), { __await: true }, { type: "result", subtype: "success", session_id: SID }]]);
  s = await new ClaudeAdapter({}, f.deps).start({ cwd: "/w" });
  s.send("go");
  const reqs: HarnessEvent[] = [];
  while (reqs.length < 6) reqs.push(...(await until(s, "approval_request")));
  expect(reqs.map((e) => e.k === "approval_request" && [e.approvalId, e.kind, e.key])).toEqual([
    ["e1", "edit", "Edit"], ["e2", "other", "Write"], ["e3", "other", "Write"], ["r1", "read", "Grep"], ["b1", "exec", "Bash"], ["t1", "other", "Task"],
  ]);
  for (const id of ["e1", "e2", "e3", "r1", "b1", "t1"]) s.respondApproval(id, "allow");
  await until(s, "turn_end");
});

test("configure: setModel / setPermissionMode only for what changed; a refused mode is not an error", async () => {
  const f = fake([], { refuseMode: true });
  s = await new ClaudeAdapter({}, f.deps).start({ cwd: "/w", model: "opus", approval: "read" });
  await s.configure!({ model: "opus", approval: "normal" }); // same model, same native mode (default)
  await s.configure!({ model: "sonnet", approval: "trust" });
  await s.configure!({ model: undefined, approval: "yolo" });
  expect(f.controls).toEqual([["setModel", "sonnet"], ["setPermissionMode", "acceptEdits"], ["setModel", undefined], ["setPermissionMode", "bypassPermissions"]]);
});

test("models() asks a prompt-less query once, maps and caches", async () => {
  const f = fake([]);
  const a = new ClaudeAdapter({}, f.deps);
  expect(await a.models()).toEqual([{ id: "opus", name: "Opus" }, { id: "x", name: "x" }]);
  expect(await a.models()).toEqual([{ id: "opus", name: "Opus" }, { id: "x", name: "x" }]);
  expect(f.calls.length).toBe(1);
  expect(f.controls).toEqual([["supportedModels"], ["close"]]);
});

test("configure: narrowing the mode must take effect; refused or a different mode in effect is an error", async () => {
  for (const o of [{ refuseMode: true }, { modeReply: () => ({ mode: "bypassPermissions" }) }, { modeReply: () => undefined }]) {
    const f = fake([], o);
    s = await new ClaudeAdapter({}, f.deps).start({ cwd: "/w", approval: "yolo" });
    await expect(s.configure!({ approval: "normal" })).rejects.toThrow();
    await s.close();
  }
  const f = fake([]);
  s = await new ClaudeAdapter({}, f.deps).start({ cwd: "/w", approval: "yolo" });
  await s.configure!({ approval: "trust" });
  await s.configure!({ approval: "read" });
  expect(f.controls).toEqual([["setPermissionMode", "acceptEdits"], ["setPermissionMode", "default"]]);
});

test("models(): a probe that never answers times out, is closed, and the next call tries again", async () => {
  const f = fake([], { hangModels: true });
  const a = new ClaudeAdapter({}, { ...f.deps, modelsTimeoutMs: 50 });
  await expect(a.models()).rejects.toThrow();
  expect(f.controls).toEqual([["supportedModels"], ["close"]]);
  await expect(a.models()).rejects.toThrow();
  expect(f.calls.length).toBe(2);
});

test("Claude starts with effort and changes or clears only the session setting", async () => {
  const f = fake([]);
  s = await new ClaudeAdapter({}, f.deps).start({ cwd: "/w", effort: "high" });
  expect(f.calls[0].options).toMatchObject({ effort: "high" });
  await s.configure!({ effort: "max" });
  await s.configure!({ effort: "" });
  expect(f.controls).toEqual([
    ["applyFlagSettings", { effortLevel: "max" }], ["applyFlagSettings", { effortLevel: null }],
  ]);
});
