import { expect, test } from "bun:test";
import { createECDH, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RequestDetails } from "web-push";
import type { AttentionNotice } from "@harelay/protocol";
import { BrowserPush } from "../src/browser-push";
import { SessionManager } from "../src/session-manager";
import { FakeAdapter } from "../src/adapters/fake";

test("push subscriptions survive restart, expire independently and follow the original pairing", async () => {
  const home = mkdtempSync(join(tmpdir(), "harelay-push-"));
  const endpoint = "https://fcm.googleapis.com/wp/test";
  const keys = {
    p256dh: createECDH("prime256v1").generateKeys().toString("base64url"),
    auth: randomBytes(16).toString("base64url"),
  };
  let pairedAt = 10,
    status = 201;
  const sent: RequestDetails[] = [];
  const create = () =>
    new BrowserPush(
      home,
      "wss://relay.example/ws",
      () => pairedAt,
      () => {},
      async (r) => {
        sent.push(r);
        return status;
      },
    );
  try {
    const first = create();
    expect(first.settings("a").enabled).toBe(false);
    expect(() => first.set("a", { endpoint: "https://example.org/", keys })).toThrow();
    first.set("a", { endpoint, keys });
    const push = create();
    expect(push.settings("a")).toEqual(first.settings("a"));
    expect(statSync(join(home, "push.sqlite")).mode & 0o777).toBe(0o600);
    await push.test("a");
    expect(sent[0].headers.Authorization ?? sent[0].headers.authorization).toMatch(/^vapid /);
    expect(sent[0].body?.includes('"test"')).toBe(false);
    expect(sent[0].body!.length).toBeGreaterThan(80);
    const prior = push.settings("a").binding;
    push.set("a", null);
    push.set("a", { endpoint, keys }, prior);
    expect(push.settings("a").enabled).toBe(false);
    push.set("a", { endpoint, keys });
    pairedAt++;
    push.notify({ kind: "approval", sid: "s", approvalId: "a1" });
    expect(sent.length).toBe(1);
    expect(push.settings("a").enabled).toBe(false);
    push.set("a", { endpoint, keys });
    status = 503;
    await expect(push.test("a")).rejects.toThrow("503");
    expect(push.settings("a").enabled).toBe(true);
    status = 410;
    await expect(push.test("a")).rejects.toThrow("失效");
    expect(push.settings("a").enabled).toBe(false);
  } finally {
    rmSync(home, { recursive: true });
  }
});

test("a live approval and a harness crash notify once; ordinary and automatically approved turns stay quiet", async () => {
  const seen: AttentionNotice[] = [];
  const manager = new SessionManager({
    adapters: [new FakeAdapter()],
    broadcast: () => {},
    onAttention: (n) => seen.push(n),
  });
  try {
    const { sid } = await manager.start("fake", tmpdir());
    await manager.send(sid, "approve build");
    await Bun.sleep(10);
    expect(seen).toEqual([{ kind: "approval", sid, approvalId: "ap-1" }]);
    manager.approve(sid, "ap-1", "allow");
    await Bun.sleep(10);
    await manager.update(sid, { approval: "yolo" });
    await manager.send(sid, "approve build");
    await Bun.sleep(10);
    await manager.send(sid, "crash");
    await Bun.sleep(10);
    expect(seen).toEqual([
      { kind: "approval", sid, approvalId: "ap-1" },
      { kind: "failure", sid },
    ]);
  } finally {
    await manager.closeAll();
  }
});
