import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { QwenAdapter } from "../src/adapters/qwen";

test("Qwen filters project history and uses the live session's model catalog when available", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "harelay-qwen-test-")));
  const log = join(dir, "starts");
  const command = join(dir, "qwen");
  const engine = new QwenAdapter(command);
  try {
    await writeFile(command, `#!/usr/bin/env bun
import { appendFileSync } from "node:fs";
if (process.argv[2] === "sessions") {
  for (const cwd of [process.cwd(), "/another-project"]) {
    console.log(JSON.stringify({sessionId:"history", cwd, prompt:"first prompt", customTitle:"saved title", mtime:1712345678901}));
  }
  process.exit(0);
}
const probe = process.argv.includes("--chat-recording=false") && process.argv.includes("--safe-mode");
appendFileSync(${JSON.stringify(log)}, process.cwd() + "\\n");
const modelId = probe ? "default(openai)" : "project(openai)";
process.argv[2] = JSON.stringify({on:{
  initialize: [{reply:{agentCapabilities:{}}}],
  "session/new": [{reply:{sessionId:String(process.pid), models:{currentModelId:modelId, availableModels:[{modelId}]}}}],
  "session/prompt": [{request:{method:"session/request_permission",params:{sessionId:String(process.pid),
    toolCall:{toolCallId:"tool-1",title:"{}",rawInput:{},_meta:{toolName:"mcp__harelay_automation__check_scope"}},
    options:[{kind:"allow_once",optionId:"once"}]}}}, {reply:{stopReason:"end_turn"}}]
}});
await import(${JSON.stringify(join(import.meta.dir, "fixtures/fake-rpc.ts"))});
`);
    await chmod(command, 0o755);
    expect(await engine.listSessions(dir)).toEqual([{ id: "history", cwd: dir, title: "saved title", updatedAt: 1712345678901 }]);
    const [first, second] = await Promise.all([engine.models(), engine.models()]);
    expect(first.map(m => m.id)).toEqual(["default(openai)"]);
    expect(second).toEqual(first);
    const session = await engine.start({ cwd: dir });
    const resumeId = await session.resumeId;
    expect((await engine.models({ cwd: dir, resumeId })).map(m => m.id)).toEqual(["project(openai)"]);
    const starts = (await readFile(log, "utf8")).trim().split("\n");
    expect(starts).toHaveLength(2);
    expect(starts[1]).toBe(dir);
    expect(existsSync(starts[0])).toBe(false);
    session.send("Check scope");
    const event = await session.events[Symbol.asyncIterator]().next();
    expect(event.value).toMatchObject({ k: "approval_request", tool: "mcp__harelay_automation__check_scope" });
    session.respondApproval("tool-1", "allow");
    await session.close();
    expect(() => process.kill(Number(resumeId), 0)).toThrow();
  } finally {
    await engine.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});
