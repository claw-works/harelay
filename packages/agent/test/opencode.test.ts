import { expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OpenCodeAdapter } from "../src/adapters/opencode";

test("OpenCode scopes its ACP server to one session and keeps the worker's native permission rules", async () => {
  const dir = await mkdtemp(join(tmpdir(), "harelay-opencode-"));
  const command = join(dir, "opencode");
  const engine = new OpenCodeAdapter(command);
  const permission = process.env.OPENCODE_PERMISSION;
  try {
    delete process.env.OPENCODE_PERMISSION;
    await writeFile(command, `#!/usr/bin/env bun
import { existsSync, readFileSync, writeFileSync } from "node:fs";
if (process.argv[2] === "debug") {
  console.log(existsSync("rules.json") ? readFileSync("rules.json", "utf8") : "{}");
  process.exit(0);
}
writeFileSync(String(process.pid), JSON.stringify({ permission: process.env.OPENCODE_PERMISSION, password: !!process.env.OPENCODE_SERVER_PASSWORD }));
process.argv[2] = JSON.stringify({ on: {
  initialize: [{reply:{agentCapabilities:{sessionCapabilities:{close:{}}}}}],
  "session/new": [{reply:{sessionId:String(process.pid)}}],
  "session/close": [{reply:{}}]
}});
await import(${JSON.stringify(join(import.meta.dir, "fixtures/fake-rpc.ts"))});
`);
    await chmod(command, 0o755);
    const first = await engine.start({ cwd: dir });
    const firstId = await first.resumeId;
    expect(JSON.parse(await readFile(join(dir, firstId), "utf8"))).toEqual({ permission: '{"*":"ask"}', password: true });
    await writeFile(join(dir, "rules.json"), '{"permission":{"bash":"deny"}}');
    const second = await engine.start({ cwd: dir });
    const secondId = await second.resumeId;
    expect(firstId).not.toBe(secondId);
    expect(JSON.parse(await readFile(join(dir, secondId), "utf8"))).toEqual({ password: true });
    await first.close();
    expect(() => process.kill(Number(firstId), 0)).toThrow();
    expect(() => process.kill(Number(secondId), 0)).not.toThrow();
    await second.close();
  } finally {
    if (permission !== undefined) process.env.OPENCODE_PERMISSION = permission;
    await engine.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});
