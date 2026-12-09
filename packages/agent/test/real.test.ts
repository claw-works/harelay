import { describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildAdapters } from "../src/adapters";
import { defaultConfig } from "../src/store";

// Real harnesses; costs a few tokens. Run with HARELAY_REAL=1.
// Installed but not logged in: skip with the message instead of failing.
const AUTH = /auth|log ?in|logged|credential|unauthori[sz]ed|api key|sign ?in|token/i;
const adapters = buildAdapters(defaultConfig(), {});
describe.skipIf(process.env.HARELAY_REAL !== "1")("real harnesses", () => {
  for (const a of adapters) {
    test(`${a.name} answers a prompt`, async () => {
      if (!(await a.available())) { console.log(`skip ${a.name}: not available`); return; }
      const skipAuth = (m: string) => { console.log(`skip ${a.name}: ${m}`); return true; };
      let s;
      try {
        s = await a.start({ cwd: realpathSync(mkdtempSync(join(tmpdir(), "harelay-real-"))) });
      } catch (e) {
        const m = e instanceof Error ? e.message : String(e);
        if (AUTH.test(m) && skipAuth(m)) return;
        throw e;
      }
      let text = "";
      s.send("Reply with exactly the word OK and nothing else.");
      for await (const ev of s.events) {
        if (ev.k === "text_delta" || ev.k === "text") text += ev.text;
        if (ev.k === "turn_end") {
          if (ev.status === "failed" && AUTH.test(ev.error ?? "") && skipAuth(ev.error!)) { await s.close(); return; }
          expect(ev.status).toBe("completed");
          break;
        }
        if (ev.k === "error" && AUTH.test(ev.message) && skipAuth(ev.message)) { await s.close(); return; }
      }
      expect(text).toContain("OK");
      await s.close();
    }, 120_000);
  }
  test("shutdown", async () => { for (const a of adapters) await a.shutdown?.(); });
});
