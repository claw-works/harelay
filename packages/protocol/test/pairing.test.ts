import { expect, test } from "bun:test";
import { ready } from "../src/sodium";
import { decodePairFragment, encodePairUrl, newPairToken, webBaseFromRelay } from "../src/pairing";

await ready;

test("pair url round-trips through the fragment", () => {
  const p = { relay: "wss://r.example.com/ws", agentId: "abc", token: newPairToken(), exp: 123 };
  const url = encodePairUrl("https://r.example.com/", p);
  expect(url.startsWith("https://r.example.com/pair#")).toBe(true);
  expect(decodePairFragment(new URL(url).hash)).toEqual(p);
});

test("malformed fragments decode to null", () => {
  expect(decodePairFragment("#!!!")).toBeNull();
  expect(decodePairFragment("")).toBeNull();
  // valid base64url JSON but wrong shape
  expect(decodePairFragment(btoa(JSON.stringify({ relay: 1 })).replace(/=+$/, ""))).toBeNull();
});

test("tokens are 32 random bytes", () => {
  const a = newPairToken(), b = newPairToken();
  expect(a).toHaveLength(43);
  expect(a).not.toBe(b);
});

test("web base is derived from the relay url", () => {
  expect(webBaseFromRelay("wss://r.example.com/ws")).toBe("https://r.example.com");
  expect(webBaseFromRelay("ws://127.0.0.1:15478/ws")).toBe("http://127.0.0.1:15478");
  expect(webBaseFromRelay("wss://x.dev/harelay/ws")).toBe("https://x.dev/harelay");
});
