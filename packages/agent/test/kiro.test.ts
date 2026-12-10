import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KiroAdapter } from "../src/adapters/kiro";

const opened: { cwd: string; adapter: KiroAdapter }[] = [];
afterEach(() => {
  for (const { cwd, adapter } of opened.splice(0)) {
    adapter.shutdown();
    rmSync(cwd, { recursive: true, force: true });
  }
});

function fixture() {
  const cwd = mkdtempSync(join(tmpdir(), "harelay-kiro-test-"));
  const cmd = join(cwd, "kiro-cli");
  writeFileSync(cmd, `#!/usr/bin/env bun
const args = process.argv.slice(2);
if (args[0] === "chat") {
  if (!args.includes("--list-sessions") || !args.includes("--format")) process.exit(1);
  if (await Bun.file(import.meta.dir + "/old").exists()) {
    console.error("unexpected argument '--list-sessions'"); process.exit(2);
  }
  if (process.cwd() !== import.meta.dir && !args.includes("--all-cwds")) process.exit(1);
  console.log(await Bun.file(import.meta.dir + "/history.json").text()); process.exit(0);
}
const engine = args.includes("--agent-engine") ? args.at(-1) : "default";
process.argv[2] = JSON.stringify({jsonrpc2:true, on:{
  initialize:[{reply:{agentCapabilities:{loadSession:true, sessionCapabilities:{list:{}}}}}],
  "session/list":[{reply:{sessions:[{sessionId:"acp-only",cwd:import.meta.dir}]}}],
  "session/load":[{notify:{method:"session/update",params:{sessionId:"$params.sessionId",update:{
    sessionUpdate:"agent_message_chunk",content:{type:"text",text:engine}
  }}}},{reply:{}}]
}});
await import(${JSON.stringify(join(import.meta.dir, "fixtures/fake-rpc.ts"))});
`);
  chmodSync(cmd, 0o755);
  const adapter = new KiroAdapter(cmd);
  opened.push({ cwd, adapter });
  return { cwd, adapter };
}

test("Kiro lists local project metadata once and resumes the newest copy in its own engine after a cold start", async () => {
  const { cwd, adapter } = fixture();
  const row = (sessionId: string, source: string, day: number) => ({ sessionId, source, title: source, updatedAt: `2026-01-0${day}T00:00:00Z` });
  writeFileSync(join(cwd, "history.json"), JSON.stringify([
    { cwd, sessions: [row("legacy", "v2", 2), row("migrated", "v3", 3), row("migrated", "v2", 1),
      { ...row("remote", "v3", 4), executionTarget: "cloud-sandbox" }] },
    { cwd: "/elsewhere", sessions: [row("other", "v3", 1)] },
  ]));
  for (const [id, engine] of [["legacy", "v2"], ["migrated", "v3"]]) {
    const session = await adapter.start({ cwd, resumeId: id });
    expect(await session.resumeId).toBe(id);
    expect((await session.events[Symbol.asyncIterator]().next()).value).toEqual({ k: "text_delta", text: engine });
    await session.close();
  }
  const rows = await adapter.listSessions(cwd);
  expect(rows.map(row => row.id)).toEqual(["migrated", "legacy"]);
  expect(rows[0]).toEqual({ id: "migrated", title: "v3", cwd, updatedAt: Date.parse("2026-01-03T00:00:00Z") });
  expect((await adapter.listSessions()).map(row => row.id)).toContain("other");
});

test("Kiro versions without structured CLI listing still use ACP list and load", async () => {
  const { cwd, adapter } = fixture();
  writeFileSync(join(cwd, "old"), "");
  expect((await adapter.listSessions(cwd)).map(row => row.id)).toEqual(["acp-only"]);
  const s = await adapter.start({ cwd, resumeId: "acp-only" });
  expect((await s.events[Symbol.asyncIterator]().next()).value).toEqual({ k: "text_delta", text: "default" });
  await s.close();
});
