import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClaudeProcessGroup } from "../src/adapters/claude-process";

test.skipIf(process.platform === "win32")("close reaps a TERM-resistant descendant even after its launcher exits", async () => {
  const group = new ClaudeProcessGroup(), dir = mkdtempSync(join(tmpdir(), "harelay-wrapper-"));
  const ready = join(dir, "ready");
  const child = group.spawn({ command: "/bin/sh", args: ["-c",
    `/bin/sh -c 'trap "" TERM; echo $$ > "$1"; exec sleep 30' worker "$1" & read line`, "launcher", ready],
    env: process.env, cwd: dir, signal: new AbortController().signal });
  try {
    let pid = 0;
    for (let i = 0; i < 100 && !pid; i++) {
      try { pid = Number(readFileSync(ready, "utf8")); } catch { await Bun.sleep(10); }
    }
    expect(pid).toBeGreaterThan(1);
    const exited = new Promise(resolve => child.once("exit", resolve));
    child.stdin.end();
    await exited;
    expect(() => process.kill(pid, 0)).not.toThrow();
    await Promise.all([group.close(), group.close()]);
    expect(() => process.kill(pid, 0)).toThrow();
  } finally { await group.close(); rmSync(dir, { recursive: true, force: true }); }
}, 10_000);
