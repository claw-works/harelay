import { beforeAll, expect, test } from "bun:test";
import { encodePairUrl, ready } from "@harelay/protocol";
import { pairPath } from "../src/lib/pairlink";

beforeAll(async () => { await ready; });

test("pairPath: accepts harelay pair links from any host, rejects everything else", () => {
  const url = encodePairUrl("https://r.example.chat", { relay: "wss://r.example.chat/ws", agentId: "a".repeat(43), token: "t", exp: 1 });
  const hash = url.slice(url.indexOf("#"));
  expect(pairPath(url)).toBe(`/pair${hash}`);
  expect(pairPath(`  ${url}\n`)).toBe(`/pair${hash}`);
  expect(pairPath(`http://127.0.0.1:15478/pair${hash}`)).toBe(`/pair${hash}`);
  for (const bad of ["", "hello", "https://x/pair", "https://x/pair#", "https://x/other" + hash, "https://x/pair#bm90IGpzb24", `javascript:alert(1)//pair${hash}`, `ftp://x/pair${hash}`]) {
    expect(pairPath(bad)).toBeNull();
  }
});
