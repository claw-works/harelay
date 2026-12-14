import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { AcpAdapter } from "../src/adapters/acp";
import { ClaudeAdapter } from "../src/adapters/claude";
import { CodexAdapter } from "../src/adapters/codex";
import { FakeAdapter } from "../src/adapters/fake";

const FAKE = join(import.meta.dir, "fixtures/fake-rpc.ts");
const opened: { shutdown(): void }[] = [];
afterEach(() => { for (const a of opened.splice(0)) a.shutdown(); });
const PERSONA = "你是小助手";
const PREFIX = `[角色设定]\n${PERSONA}\n[/角色设定]\n\n`;

test("claude: instructions become systemPrompt preset+append; absent otherwise", async () => {
  const calls: any[] = [];
  const none = async () => [];
  const query = (p: any) => { calls.push(p.options); return { async *[Symbol.asyncIterator]() {}, interrupt: async () => {}, close() {} }; };
  const a = new ClaudeAdapter({}, { query: query as any, listSessions: none as any, getSessionMessages: none as any });
  await (await a.start({ cwd: "/w", instructions: PERSONA })).close();
  await (await a.start({ cwd: "/w" })).close();
  expect(calls[0].systemPrompt).toEqual({ type: "preset", preset: "claude_code", append: PERSONA });
  expect("systemPrompt" in calls[1]).toBe(false);
});

test("codex: developerInstructions on thread/start and thread/resume; absent otherwise", async () => {
  const a = new CodexAdapter({ command: "bun", args: [FAKE, JSON.stringify({ on: {
    initialize: [{ reply: {} }],
    "thread/start": [{ reply: { thread: { id: "$line" } } }],
    "thread/resume": [{ reply: { thread: { id: "$line" } } }],
    "thread/read": [{ reply: { thread: { turns: [] } } }],
  } })] });
  opened.push(a);
  const params = async (s: { resumeId: Promise<string> }) => JSON.parse(await s.resumeId).params;
  expect((await params(await a.start({ cwd: "/t", instructions: PERSONA }))).developerInstructions).toBe(PERSONA);
  expect((await params(await a.start({ cwd: "/t", resumeId: "old", instructions: PERSONA }))).developerInstructions).toBe(PERSONA);
  expect("developerInstructions" in (await params(await a.start({ cwd: "/u" })))).toBe(false);
});

const upd = (update: object) => ({ notify: { method: "session/update", params: { sessionId: "$params.sessionId", update } } });
const echoPrompt = upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "$line" } });

function acp(on: { load?: object[]; prompt?: object[] }) {
  const a = new AcpAdapter("kiro", { command: "bun", args: [FAKE, JSON.stringify({ jsonrpc2: true, on: {
    initialize: [{ reply: { protocolVersion: 1, agentCapabilities: { loadSession: true } } }],
    "session/new": [{ reply: { sessionId: "$params.cwd" } }],
    "session/load": on.load ?? [{ reply: null }],
    "session/prompt": on.prompt ?? [echoPrompt, { reply: { stopReason: "end_turn" } }],
  } })] });
  opened.push(a);
  return async (cwd: string, resumeId: string | undefined, ...texts: string[]) => {
    const s = await a.start({ cwd, resumeId, instructions: PERSONA });
    const out: string[] = [];
    const it = s.events[Symbol.asyncIterator]();
    for (const t of texts) {
      s.send(t);
      for (;;) {
        const r = await it.next();
        if (r.value?.k === "text_delta") out.push(JSON.parse(r.value.text).params.prompt[0].text);
        if (r.value?.k === "turn_end") break;
      }
    }
    return out;
  };
}

test("acp: the first prompt of a session is prefixed, later ones are not", async () => {
  const sent = acp({});
  expect(await sent("/n", undefined, "hi", "again")).toEqual([`${PREFIX}hi`, "again"]);
  // resumed with no user message in its history (created, never used): still gets the persona
  expect(await sent("/r", "old", "hi", "again")).toEqual([`${PREFIX}hi`, "again"]);
});

test("acp: a resumed session whose history has a user message is not prefixed", async () => {
  const sent = acp({ load: [upd({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "earlier" } }), { reply: null }] });
  expect(await sent("/r", "old", "hi")).toEqual(["hi"]);
});

test("acp: a failed prompt keeps the prefix for the next one", async () => {
  const sent = acp({ prompt: [echoPrompt, { error: { code: -32000, message: "boom" } }] });
  expect(await sent("/n", undefined, "hi", "again")).toEqual([`${PREFIX}hi`, `${PREFIX}again`]);
});

test("fake: records what start() received", async () => {
  const f = new FakeAdapter();
  await f.start({ cwd: "/x", instructions: PERSONA });
  expect(f.started).toEqual([{ cwd: "/x", instructions: PERSONA }]);
});
