import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HarnessEvent } from "@harelay/protocol";
import { PiAdapter, piKind } from "../src/adapters/pi";
import type { HarnessSession } from "../src/adapters/types";

test("Pi edits and reads use the project's approval boundary", () => {
  const cwd = import.meta.dir;
  expect(piKind("read", { path: "pi.test.ts" }, cwd)).toBe("read");
  expect(piKind("write", { path: "note.txt" }, cwd)).toBe("edit");
  expect(piKind("write", { path: ".pi/settings.json" }, cwd)).toBe("other");
  expect(piKind("read", { path: "@/other/file" }, cwd)).toBe("other");
  expect(piKind("write", { path: "file:///other/file" }, cwd)).toBe("other");
  expect(piKind("bash", { path: "." }, cwd)).toBe("exec");
});

const adapter = new PiAdapter();
test.skipIf(!(await adapter.available()))(
  "Pi SDK streams, gates tools, changes models and resumes its native session",
  async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "harelay-pi-"))),
      agentDir = join(dir, "pi"),
      cwd = join(dir, "project");
    mkdirSync(agentDir);
    mkdirSync(cwd);
    const env = {
      PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
      PI_OFFLINE: process.env.PI_OFFLINE,
      PI_CODING_AGENT_SESSION_DIR: process.env.PI_CODING_AGENT_SESSION_DIR,
    };
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.PI_CODING_AGENT_SESSION_DIR = join(dir, "sessions");
    process.env.PI_OFFLINE = "1";
    const models: string[] = [],
      tools: string[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(r) {
        const body = await r.json();
        models.push(body.model);
        tools.push(...body.tools.map((t: any) => t.function.name));
        const requestTool = models.length === 1;
        const delta = requestTool
          ? {
              role: "assistant",
              tool_calls: [
                {
                  index: 0,
                  id: "test-write",
                  type: "function",
                  function: { name: "write", arguments: JSON.stringify({ path: "blocked.txt", content: "test" }) },
                },
              ],
            }
          : { role: "assistant", content: "verified" };
        const chunk = (delta: unknown, finish_reason: string | null) =>
          "data: " +
          JSON.stringify({
            id: "cmpl-test",
            object: "chat.completion.chunk",
            created: 1700000000,
            model: body.model,
            choices: [{ index: 0, delta, finish_reason }],
          }) +
          "\n\n";
        return new Response(chunk(delta, null) + chunk({}, requestTool ? "tool_calls" : "stop") + "data: [DONE]\n\n", {
          headers: { "Content-Type": "text/event-stream" },
        });
      },
    });
    let session: HarnessSession | undefined;
    try {
      writeFileSync(
        join(agentDir, "models.json"),
        JSON.stringify({
          providers: {
            fixture: {
              api: "openai-completions",
              baseUrl: server.url + "v1",
              apiKey: "local-test",
              models: [{ id: "one" }, { id: "two" }],
            },
          },
        }),
      );
      const settingsPath = join(agentDir, "settings.json");
      const defaults = { defaultProvider: "fixture", defaultModel: "one" };
      writeFileSync(settingsPath, JSON.stringify(defaults));
      expect(await adapter.models()).toContainEqual(
        expect.objectContaining({ id: "amazon-bedrock/us.anthropic.claude-sonnet-4-6" }),
      );
      writeFileSync(settingsPath, JSON.stringify({ ...defaults, enabledModels: ["fixture/two", "fixture/*"] }));
      expect((await adapter.models()).map((m) => m.id)).toEqual(["fixture/two", "fixture/one"]);
      writeFileSync(settingsPath, JSON.stringify({ ...defaults, enabledModels: ["retired/missing"] }));
      expect((await adapter.models()).map((m) => m.id)).toContain("fixture/one");
      writeFileSync(settingsPath, JSON.stringify(defaults));
      const automation = {
        command: process.execPath,
        args: [join(import.meta.dir, "../src/cli.ts"), "automation-mcp", dir, "session", cwd],
      };
      session = await adapter.start({ cwd, model: "fixture/two", automation });
      async function turn(s: HarnessSession) {
        const events: HarnessEvent[] = [];
        s.send("check fixture");
        for await (const ev of s.events) {
          events.push(ev);
          if (ev.k === "approval_request") s.respondApproval(ev.approvalId, "deny");
          if (ev.k === "turn_end") break;
        }
        expect(events.at(-1)).toMatchObject({ k: "turn_end", status: "completed" });
        expect(events).toContainEqual({ k: "text", text: "verified" });
        return events;
      }
      const events = await turn(session);
      expect(events).toContainEqual(expect.objectContaining({ k: "approval_request", tool: "write", kind: "edit" }));
      expect(events).toContainEqual(expect.objectContaining({ k: "tool_result", ok: false }));
      expect(existsSync(join(cwd, "blocked.txt"))).toBe(false);
      expect(tools).toContain("mcp__harelay_automation__list_tasks");
      const id = await session.resumeId;
      expect(await adapter.listSessions(cwd)).toContainEqual(expect.objectContaining({ id, cwd }));
      expect(await adapter.readHistory(cwd, id)).toContainEqual({ k: "user_text", text: "check fixture" });
      await session.close();
      session = await adapter.start({ cwd, resumeId: id });
      expect(await session.resumeId).toBe(id);
      await session.configure!({ model: "fixture/two" });
      await session.configure!({ model: "" });
      await turn(session);
      expect(models).toEqual(["two", "two", "one"]);
      await expect(adapter.start({ cwd: dir, resumeId: id })).rejects.toThrow();
    } finally {
      await session?.close();
      server.stop(true);
      for (const [key, value] of Object.entries(env))
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      rmSync(dir, { recursive: true, force: true });
    }
  },
  30000,
);
