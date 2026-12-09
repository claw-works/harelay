# harelay 核心链路实现计划（计划 1/3）

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 做出可运行、可测试的 harelay 核心链路：E2E 加密协议、无状态 relay、agent（配对、会话管理、CLI），用 FakeAdapter 在无界面的情况下跑通"手机 ↔ relay ↔ agent"全链路。

**Architecture:** bun workspaces monorepo，包含三个包：`@harelay/protocol`（加密、消息类型、RelayClient，三端共用）、`@harelay/relay`（`Bun.serve` WebSocket 路由）、`@harelay/agent`（CLI、SessionManager、adapter 接口）。手机端在本计划中用测试里的 `PhoneSim` 模拟。

**Tech Stack:** bun 1.3、TypeScript 7、`libsodium-wrappers-sumo` 0.8、`qrcode-terminal`、`bun test`。

**规格：** `docs/superpowers/specs/2026-12-08-harelay-design.md`

**后续计划（本计划完成后再写）：**
- 计划 2：真实适配器 Claude / Codex / ACP（Kiro）。依赖 `codex app-server generate-ts` 的输出，以及对 Kiro `session/list` 的实测结果。
- 计划 3：手机 PWA。

---

## 文件结构

```
package.json                     # workspaces、脚本
tsconfig.json                    # strict，覆盖所有包
.gitignore
packages/protocol/
  package.json
  src/sodium.ts                  # libsodium 初始化 + base64url
  src/identity.ts                # Ed25519 身份、deviceId、challenge 签名
  src/replay.ts                  # ReplayGuard
  src/channel.ts                 # PeerCrypto：kx 派生 + AEAD + 防重放
  src/messages.ts                # 所有线上消息类型（仅类型）
  src/pairing.ts                 # 配对 URL 编解码
  src/relay-client.ts            # 带认证和重连的 relay 客户端
  src/index.ts
  test/{identity,replay,channel,pairing}.test.ts
packages/relay/
  package.json
  src/ratelimit.ts               # WindowCounter
  src/server.ts                  # createRelay()
  src/main.ts                    # 入口
  test/relay.test.ts
packages/agent/
  package.json
  src/store.ts                   # $HARELAY_HOME 下的 identity/config/peers
  src/util/async-queue.ts
  src/ring-buffer.ts
  src/adapters/types.ts          # HarnessAdapter / HarnessSession
  src/adapters/fake.ts           # FakeAdapter
  src/session-manager.ts
  src/pair.ts                    # runPairing()
  src/agent.ts                   # Agent：relay + 加密 + 授权 + 路由
  src/cli.ts
  test/phone-sim.ts              # 模拟手机
  test/{store,async-queue,ring-buffer,session-manager,e2e}.test.ts
```

---

### Task 0: 脚手架

**Files:**
- Create: `package.json`, `tsconfig.json`, `.gitignore`, `packages/protocol/package.json`, `packages/relay/package.json`, `packages/agent/package.json`

- [ ] **Step 1: 写根配置**

`package.json`：
```json
{
  "name": "harelay",
  "private": true,
  "type": "module",
  "workspaces": ["packages/*"],
  "scripts": {
    "test": "bun test",
    "typecheck": "tsc --noEmit -p .",
    "relay": "bun packages/relay/src/main.ts",
    "agent": "bun packages/agent/src/cli.ts"
  },
  "devDependencies": {
    "@types/bun": "latest",
    "typescript": "^7.0.0"
  }
}
```

`tsconfig.json`：
```json
{
  "compilerOptions": {
    "target": "ESNext",
    "module": "ESNext",
    "moduleResolution": "bundler",
    "strict": true,
    "skipLibCheck": true,
    "noEmit": true,
    "types": ["bun"]
  },
  "include": ["packages/*/src", "packages/*/test"]
}
```

`.gitignore`：
```
node_modules/
dist/
*.log
```

- [ ] **Step 2: 写各包的 package.json**

`packages/protocol/package.json`：
```json
{
  "name": "@harelay/protocol",
  "private": true,
  "type": "module",
  "exports": { ".": "./src/index.ts" },
  "dependencies": { "libsodium-wrappers-sumo": "^0.8.4" }
}
```

`packages/relay/package.json`：
```json
{
  "name": "@harelay/relay",
  "private": true,
  "type": "module",
  "exports": { ".": "./src/server.ts" },
  "dependencies": { "@harelay/protocol": "workspace:*" }
}
```

`packages/agent/package.json`：
```json
{
  "name": "@harelay/agent",
  "private": true,
  "type": "module",
  "bin": { "harelay": "./src/cli.ts" },
  "dependencies": {
    "@harelay/protocol": "workspace:*",
    "qrcode-terminal": "^0.12.0"
  },
  "devDependencies": {
    "@harelay/relay": "workspace:*",
    "@types/qrcode-terminal": "^0.12.2"
  }
}
```

- [ ] **Step 3: 安装依赖**

Run: `bun install`
Expected: 成功生成 `bun.lock`，没有报错。

- [ ] **Step 4: Commit**

```bash
git add package.json tsconfig.json .gitignore bun.lock packages/*/package.json
git commit -m "chore: scaffold bun workspace"
```

---

### Task 1: protocol — sodium 与身份

**Files:**
- Create: `packages/protocol/src/sodium.ts`, `packages/protocol/src/identity.ts`
- Test: `packages/protocol/test/identity.test.ts`

- [ ] **Step 1: 写失败的测试**

`packages/protocol/test/identity.test.ts`：
```ts
import { expect, test } from "bun:test";
import { ready } from "../src/sodium";
import {
  deviceIdOf, generateIdentity, identityFromJson, identityToJson,
  publicKeyOf, signChallenge, verifyChallenge,
} from "../src/identity";

await ready;

test("deviceId is the base64url public key and round-trips", () => {
  const id = generateIdentity();
  const did = deviceIdOf(id);
  expect(did).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(publicKeyOf(did)).toEqual(id.publicKey);
});

test("publicKeyOf rejects malformed ids", () => {
  expect(publicKeyOf("not base64 !!")).toBeNull();
  expect(publicKeyOf("AAAA")).toBeNull();
});

test("identity json round-trip", () => {
  const id = generateIdentity();
  const back = identityFromJson(identityToJson(id));
  expect(back.publicKey).toEqual(id.publicKey);
  expect(back.privateKey).toEqual(id.privateKey);
});

test("challenge signature verifies only for the right key and nonce", () => {
  const a = generateIdentity(), b = generateIdentity();
  const sig = signChallenge(a, "nonce-1");
  expect(verifyChallenge(deviceIdOf(a), "nonce-1", sig)).toBe(true);
  expect(verifyChallenge(deviceIdOf(a), "nonce-2", sig)).toBe(false);
  expect(verifyChallenge(deviceIdOf(b), "nonce-1", sig)).toBe(false);
  expect(verifyChallenge(deviceIdOf(a), "nonce-1", "garbage")).toBe(false);
  expect(verifyChallenge("bad id", "nonce-1", sig)).toBe(false);
});
```

- [ ] **Step 2: 运行，确认失败**

Run: `bun test packages/protocol/test/identity.test.ts`
Expected: FAIL，提示 `Cannot find module '../src/sodium'`

- [ ] **Step 3: 实现**

`packages/protocol/src/sodium.ts`：
```ts
import sodium from "libsodium-wrappers-sumo";

/** Await once at startup before calling any other protocol function. */
export const ready: Promise<void> = sodium.ready;
export { sodium };

export const b64 = (u: Uint8Array): string =>
  sodium.to_base64(u, sodium.base64_variants.URLSAFE_NO_PADDING);
/** Throws on malformed input. */
export const unb64 = (s: string): Uint8Array =>
  sodium.from_base64(s, sodium.base64_variants.URLSAFE_NO_PADDING);
```

`packages/protocol/src/identity.ts`：
```ts
import { b64, sodium, unb64 } from "./sodium";

export type DeviceId = string;
export interface Identity { publicKey: Uint8Array; privateKey: Uint8Array }
export interface IdentityJson { publicKey: string; privateKey: string }

export function generateIdentity(): Identity {
  const kp = sodium.crypto_sign_keypair();
  return { publicKey: kp.publicKey, privateKey: kp.privateKey };
}

export const deviceIdOf = (id: Identity): DeviceId => b64(id.publicKey);

/** Ed25519 public key for a device id, or null if malformed. */
export function publicKeyOf(deviceId: string): Uint8Array | null {
  try {
    const pk = unb64(deviceId);
    return pk.length === sodium.crypto_sign_PUBLICKEYBYTES ? pk : null;
  } catch {
    return null;
  }
}

export const identityToJson = (id: Identity): IdentityJson =>
  ({ publicKey: b64(id.publicKey), privateKey: b64(id.privateKey) });
export const identityFromJson = (j: IdentityJson): Identity =>
  ({ publicKey: unb64(j.publicKey), privateKey: unb64(j.privateKey) });

const AUTH_PREFIX = "harelay-auth-v1:";

export const signChallenge = (id: Identity, nonce: string): string =>
  b64(sodium.crypto_sign_detached(AUTH_PREFIX + nonce, id.privateKey));

export function verifyChallenge(deviceId: string, nonce: string, sig: string): boolean {
  const pk = publicKeyOf(deviceId);
  if (!pk) return false;
  try {
    return sodium.crypto_sign_verify_detached(unb64(sig), AUTH_PREFIX + nonce, pk);
  } catch {
    return false;
  }
}
```

- [ ] **Step 4: 运行，确认通过**

Run: `bun test packages/protocol/test/identity.test.ts`
Expected: 4 pass, 0 fail

- [ ] **Step 5: Commit**

```bash
git add packages/protocol
git commit -m "feat(protocol): ed25519 identity and challenge signing"
```

---

### Task 2: protocol — ReplayGuard

**Files:**
- Create: `packages/protocol/src/replay.ts`
- Test: `packages/protocol/test/replay.test.ts`

- [ ] **Step 1: 写失败的测试**

`packages/protocol/test/replay.test.ts`：
```ts
import { expect, test } from "bun:test";
import { ReplayGuard } from "../src/replay";

test("accepts fresh ids once", () => {
  const g = new ReplayGuard();
  const now = 1_000_000;
  expect(g.accept("a", now, now)).toBe(true);
  expect(g.accept("a", now, now)).toBe(false);
  expect(g.accept("b", now, now)).toBe(true);
});

test("rejects timestamps outside the skew window", () => {
  const g = new ReplayGuard(5 * 60_000);
  const now = 10_000_000;
  expect(g.accept("old", now - 5 * 60_000 - 1, now)).toBe(false);
  expect(g.accept("future", now + 5 * 60_000 + 1, now)).toBe(false);
  expect(g.accept("edge", now - 5 * 60_000, now)).toBe(true);
});

test("rejects malformed id or ts", () => {
  const g = new ReplayGuard();
  expect(g.accept(undefined as unknown as string, Date.now())).toBe(false);
  expect(g.accept("x", "1" as unknown as number)).toBe(false);
});

test("forgets ids after retention but they are then too old anyway", () => {
  const g = new ReplayGuard(5 * 60_000, 10 * 60_000);
  const t0 = 50_000_000;
  expect(g.accept("a", t0, t0)).toBe(true);
  const later = t0 + 10 * 60_000 + 1;
  expect(g.accept("a", t0, later)).toBe(false); // pruned from map, but ts is stale
});
```

- [ ] **Step 2: 运行，确认失败**

Run: `bun test packages/protocol/test/replay.test.ts`
Expected: FAIL，提示 `Cannot find module '../src/replay'`

- [ ] **Step 3: 实现**

`packages/protocol/src/replay.ts`：
```ts
/**
 * Rejects messages whose ts is outside ±skew or whose id was already seen.
 * retain must be >= 2*skew so an id is remembered for as long as its ts stays acceptable.
 * shortcut: seen ids live in memory only, so a replay within skew of a process restart passes; persist them if that matters.
 */
export class ReplayGuard {
  private seen = new Map<string, number>(); // id -> receive time, insertion ordered

  constructor(private skewMs = 5 * 60_000, private retainMs = 10 * 60_000) {}

  accept(id: string, ts: number, now = Date.now()): boolean {
    for (const [k, t] of this.seen) {
      if (now - t <= this.retainMs) break;
      this.seen.delete(k);
    }
    if (typeof id !== "string" || typeof ts !== "number") return false;
    if (Math.abs(now - ts) > this.skewMs) return false;
    if (this.seen.has(id)) return false;
    this.seen.set(id, now);
    return true;
  }
}
```

- [ ] **Step 4: 运行，确认通过**

Run: `bun test packages/protocol/test/replay.test.ts`
Expected: 4 pass, 0 fail

- [ ] **Step 5: Commit**

```bash
git add packages/protocol
git commit -m "feat(protocol): replay guard"
```

---

### Task 3: protocol — PeerCrypto

**Files:**
- Create: `packages/protocol/src/channel.ts`
- Test: `packages/protocol/test/channel.test.ts`

- [ ] **Step 1: 写失败的测试**

`packages/protocol/test/channel.test.ts`：
```ts
import { expect, test } from "bun:test";
import { ready, b64, unb64 } from "../src/sodium";
import { deviceIdOf, generateIdentity } from "../src/identity";
import { PeerCrypto } from "../src/channel";

await ready;

function setup() {
  const agentId = generateIdentity(), phoneId = generateIdentity(), evilId = generateIdentity();
  return {
    agent: new PeerCrypto(agentId, "agent"), A: deviceIdOf(agentId),
    phone: new PeerCrypto(phoneId, "phone"), P: deviceIdOf(phoneId),
    evil: new PeerCrypto(evilId, "phone"), E: deviceIdOf(evilId),
  };
}

test("phone -> agent and agent -> phone round-trip", () => {
  const { agent, A, phone, P } = setup();
  expect(agent.open(P, phone.seal(A, { t: "hello", reqId: "1" }))).toEqual({ t: "hello", reqId: "1" });
  expect(phone.open(A, agent.seal(P, { t: "ok", reqId: "1" }))).toEqual({ t: "ok", reqId: "1" });
});

test("tampered box is rejected", () => {
  const { agent, A, phone, P } = setup();
  const raw = unb64(phone.seal(A, { t: "hello" }));
  raw[raw.length - 1] ^= 1;
  expect(agent.open(P, b64(raw))).toBeNull();
});

test("box cannot be attributed to a different sender", () => {
  const { agent, A, phone, E } = setup();
  const box = phone.seal(A, { t: "hello" });
  expect(agent.open(E, box)).toBeNull(); // relay claims it came from evil
});

test("third party cannot forge a message as the phone", () => {
  const { agent, A, evil, P } = setup();
  expect(agent.open(P, evil.seal(A, { t: "hello" }))).toBeNull();
});

test("replayed box is rejected", () => {
  const { agent, A, phone, P } = setup();
  const box = phone.seal(A, { t: "hello" });
  expect(agent.open(P, box)).not.toBeNull();
  expect(agent.open(P, box)).toBeNull();
});

test("garbage input never throws", () => {
  const { agent, P } = setup();
  expect(agent.open(P, "!!!")).toBeNull();
  expect(agent.open(P, "")).toBeNull();
  expect(agent.open("bad id", "AAAA")).toBeNull();
});

test("seal to a malformed peer id throws", () => {
  const { phone } = setup();
  expect(() => phone.seal("bad id", { t: "x" })).toThrow();
});
```

- [ ] **Step 2: 运行，确认失败**

Run: `bun test packages/protocol/test/channel.test.ts`
Expected: FAIL，提示 `Cannot find module '../src/channel'`

- [ ] **Step 3: 实现**

`packages/protocol/src/channel.ts`：
```ts
import { b64, sodium, unb64 } from "./sodium";
import { publicKeyOf, type DeviceId, type Identity } from "./identity";
import { ReplayGuard } from "./replay";

/** Agent takes the kx "server" side, phone the "client" side. */
export type Role = "agent" | "phone";
interface Keys { tx: Uint8Array; rx: Uint8Array }
const NONCE = 24; // crypto_aead_xchacha20poly1305_ietf_NPUBBYTES

/**
 * End-to-end crypto between this device and its peers.
 * Plaintext on the wire is {id, ts, m}; open() returns m.
 * shortcut: static-static kx has no forward secrecy; upgrade to a Noise handshake if needed.
 */
export class PeerCrypto {
  private keys = new Map<DeviceId, Keys>();
  private guard = new ReplayGuard();
  private myPk: Uint8Array;
  private mySk: Uint8Array;

  constructor(me: Identity, private role: Role) {
    this.myPk = sodium.crypto_sign_ed25519_pk_to_curve25519(me.publicKey);
    this.mySk = sodium.crypto_sign_ed25519_sk_to_curve25519(me.privateKey);
  }

  private keysFor(peer: DeviceId): Keys | null {
    const cached = this.keys.get(peer);
    if (cached) return cached;
    const pk = publicKeyOf(peer);
    if (!pk) return null;
    try {
      const peerX = sodium.crypto_sign_ed25519_pk_to_curve25519(pk);
      const s = this.role === "agent"
        ? sodium.crypto_kx_server_session_keys(this.myPk, this.mySk, peerX)
        : sodium.crypto_kx_client_session_keys(this.myPk, this.mySk, peerX);
      const k = { tx: s.sharedTx, rx: s.sharedRx };
      this.keys.set(peer, k);
      return k;
    } catch {
      return null;
    }
  }

  seal(peer: DeviceId, m: object): string {
    const k = this.keysFor(peer);
    if (!k) throw new Error(`invalid peer id: ${peer}`);
    const body = JSON.stringify({ id: b64(sodium.randombytes_buf(16)), ts: Date.now(), m });
    const nonce = sodium.randombytes_buf(NONCE);
    const ct = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(body, null, null, nonce, k.tx);
    const out = new Uint8Array(NONCE + ct.length);
    out.set(nonce);
    out.set(ct, NONCE);
    return b64(out);
  }

  /** Decrypts and replay-checks a box from `peer`. Returns null on any failure; never throws. */
  open<T = unknown>(peer: DeviceId, box: string): T | null {
    const k = this.keysFor(peer);
    if (!k) return null;
    try {
      const raw = unb64(box);
      if (raw.length <= NONCE) return null;
      const pt = sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(
        null, raw.subarray(NONCE), null, raw.subarray(0, NONCE), k.rx,
      );
      const body = JSON.parse(sodium.to_string(pt));
      if (!body || typeof body !== "object" || !this.guard.accept(body.id, body.ts)) return null;
      return body.m as T;
    } catch {
      return null;
    }
  }
}
```

- [ ] **Step 4: 运行，确认通过**

Run: `bun test packages/protocol/test/channel.test.ts`
Expected: 7 pass, 0 fail

- [ ] **Step 5: Commit**

```bash
git add packages/protocol
git commit -m "feat(protocol): PeerCrypto with kx session keys, AEAD and replay guard"
```

---

### Task 4: protocol — 消息类型、配对载荷、导出

**Files:**
- Create: `packages/protocol/src/messages.ts`, `packages/protocol/src/pairing.ts`, `packages/protocol/src/index.ts`
- Test: `packages/protocol/test/pairing.test.ts`

- [ ] **Step 1: 写失败的测试**

`packages/protocol/test/pairing.test.ts`：
```ts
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
  expect(webBaseFromRelay("ws://127.0.0.1:8787/ws")).toBe("http://127.0.0.1:8787");
  expect(webBaseFromRelay("wss://x.dev/harelay/ws")).toBe("https://x.dev/harelay");
});
```

- [ ] **Step 2: 运行，确认失败**

Run: `bun test packages/protocol/test/pairing.test.ts`
Expected: FAIL，提示 `Cannot find module '../src/pairing'`

- [ ] **Step 3: 实现**

`packages/protocol/src/messages.ts`：
```ts
import type { DeviceId } from "./identity";

// ---- relay framing (visible to relay) ----
export type ClientToRelay =
  | { t: "auth"; deviceId: DeviceId; sig: string }
  | { t: "env"; to: DeviceId; box: string };

export type RelayToClient =
  | { t: "challenge"; nonce: string }
  | { t: "auth_ok" }
  | { t: "env"; from: DeviceId; box: string }
  | { t: "peer_offline"; to: DeviceId }
  | { t: "error"; message: string };

// ---- end-to-end application messages (inside box) ----
export type Decision = "allow" | "deny";
export type SessionState = "idle" | "running" | "waiting_approval" | "dead";

export type HarnessEvent =
  | { k: "user_text"; text: string }
  | { k: "text_delta"; text: string }
  | { k: "text"; text: string }
  | { k: "tool_call"; callId: string; tool: string; input: unknown }
  | { k: "tool_result"; callId: string; ok: boolean; output: string }
  | { k: "approval_request"; approvalId: string; tool: string; input: unknown; reason?: string }
  | { k: "approval_resolved"; approvalId: string; decision: Decision }
  | { k: "turn_end"; status: "completed" | "interrupted" | "failed"; error?: string }
  | { k: "session_state"; state: SessionState }
  | { k: "error"; message: string };

export interface SessionInfo { id: string; title: string; cwd: string; updatedAt: number }
export interface LiveSession { sid: string; harness: string; cwd: string; state: SessionState; resumeId?: string }
export interface PendingApproval { approvalId: string; tool: string; input: unknown; reason?: string }
export interface SeqEvent { seq: number; ev: HarnessEvent }

export type PhoneToAgent =
  | { t: "pair_request"; token: string; name: string }
  | { t: "hello"; reqId: string }
  | { t: "list_projects"; reqId: string }
  | { t: "list_sessions"; reqId: string; harness: string; cwd?: string }
  | { t: "start_session"; reqId: string; harness: string; cwd: string; resumeId?: string }
  | { t: "send"; reqId: string; sid: string; text: string }
  | { t: "interrupt"; reqId: string; sid: string }
  | { t: "approval_response"; reqId: string; sid: string; approvalId: string; decision: Decision; message?: string }
  | { t: "sync"; reqId: string; sid: string; lastSeq: number }
  | { t: "close_session"; reqId: string; sid: string };

export type AgentToPhone =
  | { t: "pair_ok"; agentName: string }
  | { t: "agent_info"; reqId: string; agentName: string; harnesses: string[]; liveSessions: LiveSession[] }
  | { t: "projects"; reqId: string; items: { path: string; lastUsed?: number }[] }
  | { t: "sessions"; reqId: string; harness: string; items: SessionInfo[] }
  | { t: "session_started"; reqId: string; sid: string; harness: string; cwd: string; resumeId?: string }
  | { t: "ok"; reqId: string }
  | { t: "event"; sid: string; seq: number; ev: HarnessEvent }
  | { t: "sync_reply"; reqId: string; sid: string; events: SeqEvent[]; pendingApprovals: PendingApproval[]; truncated: boolean }
  | { t: "error"; reqId?: string; code: string; message: string };
```

`packages/protocol/src/pairing.ts`：
```ts
import { b64, sodium, unb64 } from "./sodium";

export interface PairPayload { relay: string; agentId: string; token: string; exp: number }

/** Payload rides in the URL fragment so it never reaches the relay's HTTP server. */
export function encodePairUrl(webBase: string, p: PairPayload): string {
  return `${webBase.replace(/\/$/, "")}/pair#${b64(sodium.from_string(JSON.stringify(p)))}`;
}

export function decodePairFragment(fragment: string): PairPayload | null {
  try {
    const p = JSON.parse(sodium.to_string(unb64(fragment.replace(/^#/, ""))));
    const ok = p && typeof p.relay === "string" && typeof p.agentId === "string"
      && typeof p.token === "string" && typeof p.exp === "number";
    return ok ? p : null;
  } catch {
    return null;
  }
}

export const newPairToken = (): string => b64(sodium.randombytes_buf(32));

/** wss://host/path/ws -> https://host/path (the relay serves the PWA next to /ws). */
export function webBaseFromRelay(relayUrl: string): string {
  const u = new URL(relayUrl);
  u.protocol = u.protocol === "wss:" ? "https:" : "http:";
  u.pathname = u.pathname.replace(/\/ws\/?$/, "");
  u.search = "";
  u.hash = "";
  return u.toString().replace(/\/$/, "");
}
```

`packages/protocol/src/index.ts`：
```ts
export * from "./sodium";
export * from "./identity";
export * from "./replay";
export * from "./channel";
export * from "./messages";
export * from "./pairing";
export * from "./relay-client";
```

由于 `relay-client.ts` 要到 Task 5 才创建，这一步先临时建一个空文件，避免 index 报错：

```bash
echo "export {};" > packages/protocol/src/relay-client.ts
```

- [ ] **Step 4: 运行，确认通过**

Run: `bun test packages/protocol`
Expected: 19 pass, 0 fail（identity 4 + replay 4 + channel 7 + pairing 4）

- [ ] **Step 5: Commit**

```bash
git add packages/protocol
git commit -m "feat(protocol): message types and pairing payload"
```

---

### Task 5: protocol — RelayClient

`RelayClient` 需要一个真实的 relay 才能测试，测试放在 Task 7。本任务只实现代码，并通过类型检查。

**Files:**
- Modify: `packages/protocol/src/relay-client.ts`（替换 Task 4 的占位文件）

- [ ] **Step 1: 实现**

`packages/protocol/src/relay-client.ts`：
```ts
import { deviceIdOf, signChallenge, type DeviceId, type Identity } from "./identity";
import type { ClientToRelay, RelayToClient } from "./messages";

export type RelayStatus = "connecting" | "online" | "offline";

export interface RelayClientOptions {
  url: string;
  identity: Identity;
  onEnvelope: (from: DeviceId, box: string) => void;
  onPeerOffline?: (to: DeviceId) => void;
  onStatus?: (s: RelayStatus) => void;
  maxBackoffMs?: number;
}

/** Authenticated relay connection with exponential-backoff reconnect (1s -> maxBackoffMs). */
export class RelayClient {
  readonly deviceId: DeviceId;
  status: RelayStatus = "offline";
  private ws: WebSocket | null = null;
  private stopped = true;
  private attempt = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private onlineWaiters: (() => void)[] = [];

  constructor(private o: RelayClientOptions) {
    this.deviceId = deviceIdOf(o.identity);
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    const ws = this.ws;
    this.ws = null;
    ws?.close();
    this.setStatus("offline");
  }

  /** Resolves the next time (or now, if already) the client is authenticated. */
  online(): Promise<void> {
    if (this.status === "online") return Promise.resolve();
    return new Promise((r) => this.onlineWaiters.push(r));
  }

  /** Returns false when not online; the message is dropped, callers resync on reconnect. */
  send(to: DeviceId, box: string): boolean {
    if (this.status !== "online" || !this.ws) return false;
    this.ws.send(JSON.stringify({ t: "env", to, box } satisfies ClientToRelay));
    return true;
  }

  private setStatus(s: RelayStatus) {
    if (this.status === s) return;
    this.status = s;
    this.o.onStatus?.(s);
    if (s === "online") for (const w of this.onlineWaiters.splice(0)) w();
  }

  private connect() {
    this.setStatus("connecting");
    const ws = new WebSocket(this.o.url);
    this.ws = ws;
    ws.onmessage = (e) => {
      let m: RelayToClient;
      try { m = JSON.parse(String(e.data)); } catch { return; }
      if (m.t === "challenge") {
        const auth: ClientToRelay = { t: "auth", deviceId: this.deviceId, sig: signChallenge(this.o.identity, m.nonce) };
        ws.send(JSON.stringify(auth));
      } else if (m.t === "auth_ok") {
        this.attempt = 0;
        this.setStatus("online");
      } else if (m.t === "env") {
        this.o.onEnvelope(m.from, m.box);
      } else if (m.t === "peer_offline") {
        this.o.onPeerOffline?.(m.to);
      }
    };
    ws.onerror = () => {}; // onclose always follows
    ws.onclose = () => {
      if (this.ws !== ws) return; // stale socket or stop() already handled it
      this.ws = null;
      this.setStatus("offline");
      const delay = Math.min(this.o.maxBackoffMs ?? 30_000, 1000 * 2 ** this.attempt++);
      this.timer = setTimeout(() => this.connect(), delay);
    };
  }
}
```

- [ ] **Step 2: 类型检查**

Run: `bunx tsc --noEmit -p .`
Expected: 没有输出，退出码 0

- [ ] **Step 3: Commit**

```bash
git add packages/protocol
git commit -m "feat(protocol): RelayClient with challenge auth and reconnect"
```

---

### Task 6: relay — WindowCounter

**Files:**
- Create: `packages/relay/src/ratelimit.ts`
- Test: `packages/relay/test/ratelimit.test.ts`

- [ ] **Step 1: 写失败的测试**

`packages/relay/test/ratelimit.test.ts`：
```ts
import { expect, test } from "bun:test";
import { WindowCounter } from "../src/ratelimit";

test("allows up to limit per window then resets", () => {
  const c = new WindowCounter(1000);
  expect(c.hit(2, 0)).toBe(true);
  expect(c.hit(2, 10)).toBe(true);
  expect(c.hit(2, 20)).toBe(false);
  expect(c.hit(2, 1000)).toBe(true);
});

test("expired reports an idle window", () => {
  const c = new WindowCounter(1000);
  c.hit(1, 0);
  expect(c.expired(999)).toBe(false);
  expect(c.expired(1000)).toBe(true);
});
```

- [ ] **Step 2: 运行，确认失败**

Run: `bun test packages/relay/test/ratelimit.test.ts`
Expected: FAIL，提示 `Cannot find module '../src/ratelimit'`

- [ ] **Step 3: 实现**

`packages/relay/src/ratelimit.ts`：
```ts
/** Fixed-window counter. */
export class WindowCounter {
  private start = -Infinity;
  private n = 0;

  constructor(private windowMs: number) {}

  /** Counts one event; false once more than `limit` events land in the current window. */
  hit(limit: number, now = Date.now()): boolean {
    if (now - this.start >= this.windowMs) {
      this.start = now;
      this.n = 0;
    }
    return ++this.n <= limit;
  }

  expired(now = Date.now()): boolean {
    return now - this.start >= this.windowMs;
  }
}
```

- [ ] **Step 4: 运行，确认通过**

Run: `bun test packages/relay/test/ratelimit.test.ts`
Expected: 2 pass, 0 fail

- [ ] **Step 5: Commit**

```bash
git add packages/relay
git commit -m "feat(relay): fixed-window rate counter"
```

---

### Task 7: relay — 服务器（认证、路由、限流、静态文件）

**Files:**
- Create: `packages/relay/src/server.ts`, `packages/relay/src/main.ts`
- Test: `packages/relay/test/relay.test.ts`

- [ ] **Step 1: 写失败的测试**

`packages/relay/test/relay.test.ts`：
```ts
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ready, generateIdentity, deviceIdOf, signChallenge, RelayClient,
  type Identity, type RelayStatus,
} from "@harelay/protocol";
import { createRelay, type RelayOptions } from "../src/server";

await ready;

const relays: ReturnType<typeof createRelay>[] = [];
const clients: RelayClient[] = [];
afterEach(() => {
  for (const c of clients.splice(0)) c.stop();
  for (const r of relays.splice(0)) r.stop();
});
function relay(o: RelayOptions = {}) {
  const r = createRelay({ port: 0, ...o });
  relays.push(r);
  return r;
}

async function rawClient(url: string) {
  const ws = new WebSocket(url);
  const queue: any[] = [];
  let wake: (() => void) | null = null;
  ws.onmessage = (e) => { queue.push(JSON.parse(String(e.data))); wake?.(); };
  const closed = new Promise<number>((r) => ws.addEventListener("close", (e) => r(e.code)));
  await new Promise((r) => ws.addEventListener("open", r));
  const next = async () => {
    while (!queue.length) await new Promise<void>((r) => (wake = r));
    return queue.shift();
  };
  return { ws, next, closed };
}

async function authed(url: string, id: Identity = generateIdentity()) {
  const c = await rawClient(url);
  const ch = await c.next();
  c.ws.send(JSON.stringify({ t: "auth", deviceId: deviceIdOf(id), sig: signChallenge(id, ch.nonce) }));
  expect((await c.next()).t).toBe("auth_ok");
  return { ...c, id };
}

function client(url: string, onEnvelope: (from: string, box: string) => void = () => {}, onStatus?: (s: RelayStatus) => void) {
  const c = new RelayClient({ url, identity: generateIdentity(), onEnvelope, onStatus, maxBackoffMs: 100 });
  clients.push(c);
  c.start();
  return c;
}

test("valid challenge signature is accepted", async () => {
  const r = relay();
  await authed(r.url);
});

test("bad signature closes the socket with 1008", async () => {
  const r = relay();
  const c = await rawClient(r.url);
  const ch = await c.next();
  const a = generateIdentity(), b = generateIdentity();
  c.ws.send(JSON.stringify({ t: "auth", deviceId: deviceIdOf(a), sig: signChallenge(b, ch.nonce) }));
  expect(await c.closed).toBe(1008);
});

test("env before auth closes the socket", async () => {
  const r = relay();
  const c = await rawClient(r.url);
  await c.next();
  c.ws.send(JSON.stringify({ t: "env", to: "x", box: "y" }));
  expect(await c.closed).toBe(1008);
});

test("auth timeout closes the socket", async () => {
  const r = relay({ authTimeoutMs: 100 });
  const c = await rawClient(r.url);
  expect(await c.closed).toBe(1008);
});

test("routes envelopes and stamps the authenticated sender", async () => {
  const r = relay();
  const got: { from: string; box: string }[] = [];
  const b = client(r.url, (from, box) => got.push({ from, box }));
  await b.online();
  const a = await authed(r.url);
  a.ws.send(JSON.stringify({ t: "env", to: b.deviceId, box: "hello", from: "forged" }));
  await Bun.sleep(50);
  expect(got).toEqual([{ from: deviceIdOf(a.id), box: "hello" }]);
});

test("delivers to every socket of the same device", async () => {
  const r = relay();
  const id = generateIdentity();
  const got: string[] = [];
  const mk = () => new RelayClient({ url: r.url, identity: id, onEnvelope: (_f, box) => got.push(box) });
  const b1 = mk(), b2 = mk();
  clients.push(b1, b2);
  b1.start(); b2.start();
  await Promise.all([b1.online(), b2.online()]);
  const a = await authed(r.url);
  a.ws.send(JSON.stringify({ t: "env", to: deviceIdOf(id), box: "x" }));
  await Bun.sleep(50);
  expect(got).toEqual(["x", "x"]);
});

test("offline target yields peer_offline", async () => {
  const r = relay();
  const a = await authed(r.url);
  const to = deviceIdOf(generateIdentity());
  a.ws.send(JSON.stringify({ t: "env", to, box: "x" }));
  expect(await a.next()).toEqual({ t: "peer_offline", to });
});

test("malformed frame after auth yields an error, not a close", async () => {
  const r = relay();
  const a = await authed(r.url);
  a.ws.send(JSON.stringify({ t: "env", to: 5 }));
  expect((await a.next()).t).toBe("error");
});

test("message rate limit closes the socket", async () => {
  const r = relay({ msgsPerSec: 5 });
  const a = await authed(r.url); // auth counts as 1
  for (let i = 0; i < 10; i++) a.ws.send(JSON.stringify({ t: "env", to: "x", box: "y" }));
  expect(await a.closed).toBe(1008);
});

test("oversized frame closes the socket with 1009", async () => {
  const r = relay({ maxPayloadBytes: 1024 });
  const a = await authed(r.url);
  a.ws.send(JSON.stringify({ t: "env", to: "x", box: "y".repeat(2000) }));
  expect(await a.closed).toBe(1009);
});

test("auth attempts per IP are limited", async () => {
  const r = relay({ authPerMinPerIp: 2 });
  const http = r.url.replace("ws://", "http://");
  const codes: number[] = [];
  for (let i = 0; i < 3; i++) codes.push((await fetch(http)).status);
  expect(codes).toEqual([400, 400, 429]);
});

test("RelayClient reconnects after relay restart", async () => {
  const r1 = createRelay({ port: 0 });
  const port = r1.port;
  const statuses: RelayStatus[] = [];
  const c = client(r1.url, () => {}, (s) => statuses.push(s));
  await c.online();
  r1.stop();
  while (c.status === "online") await Bun.sleep(10);
  const r2 = relay({ port });
  await c.online();
  expect(statuses).toContain("offline");
  expect(c.status).toBe("online");
  expect(r2.port).toBe(port);
});

test("static files are served, traversal falls back to index.html, missing dir is 404", async () => {
  const dir = mkdtempSync(join(tmpdir(), "harelay-static-"));
  writeFileSync(join(dir, "index.html"), "INDEX");
  writeFileSync(join(dir, "a.txt"), "A");
  const r = relay({ staticDir: dir });
  const http = `http://127.0.0.1:${r.port}`;
  expect(await (await fetch(`${http}/a.txt`)).text()).toBe("A");
  expect(await (await fetch(`${http}/pair`)).text()).toBe("INDEX");
  expect(await (await fetch(`${http}/..%2F..%2Fetc%2Fpasswd`)).text()).toBe("INDEX");
  const bare = relay();
  expect((await fetch(`http://127.0.0.1:${bare.port}/`)).status).toBe(404);
});
```

- [ ] **Step 2: 运行，确认失败**

Run: `bun test packages/relay/test/relay.test.ts`
Expected: FAIL，提示 `Cannot find module '../src/server'`

- [ ] **Step 3: 实现 server**

`packages/relay/src/server.ts`：
```ts
import { join, resolve, sep } from "node:path";
import type { ServerWebSocket } from "bun";
import { b64, sodium, verifyChallenge, type ClientToRelay, type RelayToClient } from "@harelay/protocol";
import { WindowCounter } from "./ratelimit";

export interface RelayOptions {
  hostname?: string;
  port?: number;
  staticDir?: string;
  msgsPerSec?: number;
  authPerMinPerIp?: number;
  authTimeoutMs?: number;
  maxPayloadBytes?: number;
}

interface WsData {
  ip: string;
  nonce: string;
  deviceId: string | null;
  authTimer: ReturnType<typeof setTimeout> | null;
  rate: WindowCounter;
}
type Ws = ServerWebSocket<WsData>;

/** Stateless relay: authenticates sockets by Ed25519 challenge and forwards opaque boxes. Requires `await ready` first. */
export function createRelay(opts: RelayOptions = {}) {
  const o = {
    hostname: "127.0.0.1", port: 8787, msgsPerSec: 50, authPerMinPerIp: 30,
    authTimeoutMs: 10_000, maxPayloadBytes: 1024 * 1024, ...opts,
  };
  const devices = new Map<string, Set<Ws>>();
  const authByIp = new Map<string, WindowCounter>();
  const pruner = setInterval(() => {
    for (const [ip, c] of authByIp) if (c.expired()) authByIp.delete(ip);
  }, 60_000);
  const staticRoot = o.staticDir ? resolve(o.staticDir) : null;
  const send = (ws: Ws, m: RelayToClient) => { ws.send(JSON.stringify(m)); };

  const server = Bun.serve({
    hostname: o.hostname,
    port: o.port,
    fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname !== "/ws") return serveStatic(staticRoot, url.pathname);
      const ip = srv.requestIP(req)?.address ?? "unknown";
      let c = authByIp.get(ip);
      if (!c) authByIp.set(ip, (c = new WindowCounter(60_000)));
      if (!c.hit(o.authPerMinPerIp)) return new Response("rate limited", { status: 429 });
      const data: WsData = {
        ip, nonce: b64(sodium.randombytes_buf(32)), deviceId: null, authTimer: null, rate: new WindowCounter(1000),
      };
      return srv.upgrade(req, { data }) ? undefined : new Response("websocket upgrade required", { status: 400 });
    },
    websocket: {
      data: {} as WsData,
      maxPayloadLength: o.maxPayloadBytes,
      idleTimeout: 60, // Bun pings before this; dead peers are dropped
      open(ws) {
        ws.data.authTimer = setTimeout(() => ws.close(1008, "auth timeout"), o.authTimeoutMs);
        send(ws, { t: "challenge", nonce: ws.data.nonce });
      },
      message(ws, raw) {
        if (!ws.data.rate.hit(o.msgsPerSec)) return ws.close(1008, "rate limit");
        let m: ClientToRelay;
        try { m = JSON.parse(String(raw)); } catch { return ws.close(1003, "bad json"); }

        if (!ws.data.deviceId) {
          const ok = m.t === "auth" && typeof m.deviceId === "string" && typeof m.sig === "string"
            && verifyChallenge(m.deviceId, ws.data.nonce, m.sig);
          if (!ok) return ws.close(1008, "auth failed");
          clearTimeout(ws.data.authTimer!);
          ws.data.deviceId = m.deviceId;
          let set = devices.get(m.deviceId);
          if (!set) devices.set(m.deviceId, (set = new Set()));
          set.add(ws);
          return send(ws, { t: "auth_ok" });
        }

        if (m.t !== "env" || typeof m.to !== "string" || typeof m.box !== "string") {
          return send(ws, { t: "error", message: "bad frame" });
        }
        const targets = devices.get(m.to);
        if (!targets?.size) return send(ws, { t: "peer_offline", to: m.to });
        const out = JSON.stringify({ t: "env", from: ws.data.deviceId, box: m.box } satisfies RelayToClient);
        for (const t of targets) t.send(out);
      },
      close(ws) {
        if (ws.data.authTimer) clearTimeout(ws.data.authTimer);
        const id = ws.data.deviceId;
        if (!id) return;
        const set = devices.get(id);
        set?.delete(ws);
        if (set?.size === 0) devices.delete(id);
      },
    },
  });

  return {
    port: server.port as number,
    url: `ws://${o.hostname}:${server.port}/ws`,
    stop() {
      clearInterval(pruner);
      server.stop(true);
    },
  };
}

async function serveStatic(root: string | null, pathname: string): Promise<Response> {
  if (!root) return new Response("not found", { status: 404 });
  let rel: string;
  try { rel = decodeURIComponent(pathname); } catch { return new Response("bad path", { status: 400 }); }
  const p = resolve(join(root, rel));
  if (p.startsWith(root + sep)) {
    const f = Bun.file(p);
    if (await f.exists()) return new Response(f);
  }
  const index = Bun.file(join(root, "index.html")); // SPA fallback (also catches traversal attempts)
  return (await index.exists()) ? new Response(index) : new Response("not found", { status: 404 });
}
```

- [ ] **Step 4: 实现入口**

`packages/relay/src/main.ts`：
```ts
import { ready } from "@harelay/protocol";
import { createRelay } from "./server";

await ready;
const r = createRelay({
  hostname: process.env.HOST ?? "127.0.0.1", // put a TLS reverse proxy (Caddy/nginx) in front for public use
  port: Number(process.env.PORT ?? 8787),
  staticDir: process.env.STATIC_DIR,
});
console.log(`harelay relay listening on ${r.url}`);
```

- [ ] **Step 5: 运行，确认通过**

Run: `bun test packages/relay`
Expected: 15 pass, 0 fail（ratelimit 2 + relay 13）

如果 "oversized frame" 用例得到的关闭码不是 1009，就打印实际的 code。这一条测的是 Bun 自身的行为，按 Bun 实际返回的关闭码修正测试的期望值，但必须确认连接确实被关闭了。

- [ ] **Step 6: Commit**

```bash
git add packages/relay
git commit -m "feat(relay): authenticated stateless websocket relay with limits and static serving"
```

---

### Task 8: agent — store

**Files:**
- Create: `packages/agent/src/store.ts`
- Test: `packages/agent/test/store.test.ts`

- [ ] **Step 1: 写失败的测试**

`packages/agent/test/store.test.ts`：
```ts
import { expect, test } from "bun:test";
import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ready, generateIdentity } from "@harelay/protocol";
import {
  defaultConfig, loadConfig, loadIdentity, loadPeers, peersMtime,
  saveConfig, saveIdentity, savePeers,
} from "../src/store";

await ready;
const tmpHome = () => join(mkdtempSync(join(tmpdir(), "harelay-store-")), "home");

test("identity is saved with 0600 inside a 0700 dir and loads back", () => {
  const home = tmpHome();
  expect(loadIdentity(home)).toBeNull();
  const id = generateIdentity();
  saveIdentity(home, id);
  expect(statSync(join(home, "identity.json")).mode & 0o777).toBe(0o600);
  expect(statSync(home).mode & 0o777).toBe(0o700);
  expect(loadIdentity(home)!.publicKey).toEqual(id.publicKey);
});

test("loadConfig without init throws a helpful error", () => {
  expect(() => loadConfig(tmpHome())).toThrow(/harelay init/);
});

test("config and peers round-trip; peersMtime changes on write", async () => {
  const home = tmpHome();
  saveConfig(home, defaultConfig("ws://r/ws", "box"));
  expect(loadConfig(home)).toEqual({ relay: "ws://r/ws", name: "box", projects: [] });
  expect(loadPeers(home)).toEqual([]);
  expect(peersMtime(home)).toBe(0);
  savePeers(home, [{ id: "p1", name: "phone", pairedAt: 1 }]);
  const m1 = peersMtime(home);
  expect(m1).toBeGreaterThan(0);
  await Bun.sleep(10);
  savePeers(home, []);
  expect(peersMtime(home)).not.toBe(m1);
  expect(loadPeers(home)).toEqual([]);
});
```

- [ ] **Step 2: 运行，确认失败**

Run: `bun test packages/agent/test/store.test.ts`
Expected: FAIL，提示 `Cannot find module '../src/store'`

- [ ] **Step 3: 实现**

`packages/agent/src/store.ts`：
```ts
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { identityFromJson, identityToJson, type Identity, type IdentityJson } from "@harelay/protocol";

export interface Config { relay: string; name: string; projects: string[] }
export interface Peer { id: string; name: string; pairedAt: number }

export const DEFAULT_RELAY = "ws://127.0.0.1:8787/ws";
export const homeDir = (): string => process.env.HARELAY_HOME ?? join(homedir(), ".harelay");
export const defaultConfig = (relay = DEFAULT_RELAY, name = hostname()): Config => ({ relay, name, projects: [] });

function readJson<T>(path: string): T | null {
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as T) : null;
}

function writePrivate(home: string, file: string, data: unknown) {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  chmodSync(home, 0o700);
  const p = join(home, file);
  writeFileSync(p, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
  chmodSync(p, 0o600); // writeFileSync's mode only applies when creating
}

export function loadIdentity(home: string): Identity | null {
  const j = readJson<IdentityJson>(join(home, "identity.json"));
  return j && identityFromJson(j);
}
export const saveIdentity = (home: string, id: Identity) => writePrivate(home, "identity.json", identityToJson(id));

export function loadConfig(home: string): Config {
  const c = readJson<Config>(join(home, "config.json"));
  if (!c) throw new Error(`no config in ${home}; run \`harelay init\` first`);
  return c;
}
export const saveConfig = (home: string, c: Config) => writePrivate(home, "config.json", c);

export const loadPeers = (home: string): Peer[] => readJson<Peer[]>(join(home, "peers.json")) ?? [];
export const savePeers = (home: string, peers: Peer[]) => writePrivate(home, "peers.json", peers);

/** 0 when peers.json does not exist. */
export function peersMtime(home: string): number {
  try { return statSync(join(home, "peers.json")).mtimeMs; } catch { return 0; }
}
```

- [ ] **Step 4: 运行，确认通过**

Run: `bun test packages/agent/test/store.test.ts`
Expected: 3 pass, 0 fail

- [ ] **Step 5: Commit**

```bash
git add packages/agent
git commit -m "feat(agent): private on-disk store for identity, config, peers"
```

---

### Task 9: agent — AsyncQueue 与 RingBuffer

**Files:**
- Create: `packages/agent/src/util/async-queue.ts`, `packages/agent/src/ring-buffer.ts`
- Test: `packages/agent/test/async-queue.test.ts`, `packages/agent/test/ring-buffer.test.ts`

- [ ] **Step 1: 写失败的测试**

`packages/agent/test/async-queue.test.ts`：
```ts
import { expect, test } from "bun:test";
import { AsyncQueue } from "../src/util/async-queue";

test("delivers pushed items in order, including ones pushed before iteration", async () => {
  const q = new AsyncQueue<number>();
  q.push(1);
  setTimeout(() => { q.push(2); q.end(); }, 5);
  const got: number[] = [];
  for await (const v of q) got.push(v);
  expect(got).toEqual([1, 2]);
});

test("fail() drains queued items then throws", async () => {
  const q = new AsyncQueue<number>();
  q.push(1);
  q.fail(new Error("boom"));
  const got: number[] = [];
  await expect((async () => { for await (const v of q) got.push(v); })()).rejects.toThrow("boom");
  expect(got).toEqual([1]);
});

test("push after end is ignored", async () => {
  const q = new AsyncQueue<number>();
  q.end();
  q.push(1);
  const got: number[] = [];
  for await (const v of q) got.push(v);
  expect(got).toEqual([]);
});
```

`packages/agent/test/ring-buffer.test.ts`：
```ts
import { expect, test } from "bun:test";
import { RingBuffer } from "../src/ring-buffer";

test("assigns increasing seq starting at 1", () => {
  const r = new RingBuffer<string>(10);
  expect(r.push("a")).toBe(1);
  expect(r.push("b")).toBe(2);
  expect(r.since(0)).toEqual({ events: [{ seq: 1, ev: "a" }, { seq: 2, ev: "b" }], truncated: false });
  expect(r.since(1)).toEqual({ events: [{ seq: 2, ev: "b" }], truncated: false });
  expect(r.since(2)).toEqual({ events: [], truncated: false });
});

test("evicts beyond capacity and reports truncation", () => {
  const r = new RingBuffer<number>(3);
  for (let i = 1; i <= 5; i++) r.push(i);
  expect(r.since(2)).toEqual({ events: [{ seq: 3, ev: 3 }, { seq: 4, ev: 4 }, { seq: 5, ev: 5 }], truncated: false });
  expect(r.since(1).truncated).toBe(true);
  expect(r.since(1).events.map((e) => e.seq)).toEqual([3, 4, 5]);
});

test("empty buffer", () => {
  expect(new RingBuffer(3).since(0)).toEqual({ events: [], truncated: false });
});
```

- [ ] **Step 2: 运行，确认失败**

Run: `bun test packages/agent/test/async-queue.test.ts packages/agent/test/ring-buffer.test.ts`
Expected: FAIL，提示找不到模块

- [ ] **Step 3: 实现**

`packages/agent/src/util/async-queue.ts`：
```ts
type Waiter<T> = { resolve: (r: IteratorResult<T>) => void; reject: (e: unknown) => void };

/** Single-consumer push queue exposed as an AsyncIterable. */
export class AsyncQueue<T> implements AsyncIterable<T> {
  private items: T[] = [];
  private waiters: Waiter<T>[] = [];
  private done = false;
  private error: unknown = null;

  push(v: T): void {
    if (this.done) return;
    const w = this.waiters.shift();
    if (w) w.resolve({ value: v, done: false });
    else this.items.push(v);
  }

  end(): void {
    this.done = true;
    for (const w of this.waiters.splice(0)) w.resolve({ value: undefined, done: true });
  }

  fail(e: unknown): void {
    this.error = e ?? new Error("queue failed");
    this.done = true;
    for (const w of this.waiters.splice(0)) w.reject(this.error);
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        if (this.items.length) return Promise.resolve({ value: this.items.shift()!, done: false });
        if (this.error) return Promise.reject(this.error);
        if (this.done) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }));
      },
    };
  }
}
```

`packages/agent/src/ring-buffer.ts`：
```ts
export interface Seq<T> { seq: number; ev: T }

export class RingBuffer<T> {
  private items: Seq<T>[] = [];
  private nextSeq = 1;

  constructor(private capacity = 2000) {}

  push(ev: T): number {
    const seq = this.nextSeq++;
    this.items.push({ seq, ev });
    if (this.items.length > this.capacity) this.items.shift();
    return seq;
  }

  /** Items with seq > lastSeq; truncated=true (and everything returned) when some were already evicted. */
  since(lastSeq: number): { events: Seq<T>[]; truncated: boolean } {
    const first = this.items[0]?.seq ?? this.nextSeq;
    if (lastSeq + 1 < first) return { events: [...this.items], truncated: true };
    return { events: this.items.filter((i) => i.seq > lastSeq), truncated: false };
  }
}
```

- [ ] **Step 4: 运行，确认通过**

Run: `bun test packages/agent/test/async-queue.test.ts packages/agent/test/ring-buffer.test.ts`
Expected: 6 pass, 0 fail

- [ ] **Step 5: Commit**

```bash
git add packages/agent
git commit -m "feat(agent): async queue and event ring buffer"
```

---

### Task 10: agent — adapter 接口与 FakeAdapter

**Files:**
- Create: `packages/agent/src/adapters/types.ts`, `packages/agent/src/adapters/fake.ts`

FakeAdapter 的行为由 Task 11 的 SessionManager 测试覆盖，本任务只做类型检查。

- [ ] **Step 1: 实现**

`packages/agent/src/adapters/types.ts`：
```ts
import type { Decision, HarnessEvent, SessionInfo } from "@harelay/protocol";

export interface HarnessAdapter {
  readonly name: string;
  available(): Promise<boolean>;
  listSessions(cwd?: string): Promise<SessionInfo[]>;
  start(opts: { cwd: string; resumeId?: string }): Promise<HarnessSession>;
}

/**
 * Adapters emit content events only (text, tools, approvals, turn_end, error).
 * SessionManager owns user_text echo, approval_resolved and session_state.
 */
export interface HarnessSession {
  /** The harness's own session id; may resolve only after the first turn starts. */
  readonly resumeId: Promise<string>;
  send(text: string): void;
  interrupt(): Promise<void>;
  respondApproval(approvalId: string, decision: Decision, message?: string): void;
  close(): Promise<void>;
  /** Ends when the session closes; throws if the harness process dies. */
  readonly events: AsyncIterable<HarnessEvent>;
}
```

`packages/agent/src/adapters/fake.ts`：
```ts
import { tmpdir } from "node:os";
import type { Decision, HarnessEvent, SessionInfo } from "@harelay/protocol";
import { AsyncQueue } from "../util/async-queue";
import type { HarnessAdapter, HarnessSession } from "./types";

/**
 * Scripted harness for tests and demos.
 *   "approve <cmd>" -> tool_call + approval_request, then tool_result after the decision
 *   "crash"         -> the session dies
 *   anything else   -> echoes back as streamed text
 */
export class FakeAdapter implements HarnessAdapter {
  readonly name = "fake";
  async available() { return true; }
  async listSessions(): Promise<SessionInfo[]> {
    return [{ id: "fake-history-1", title: "Fake history", cwd: tmpdir(), updatedAt: 1 }];
  }
  async start(opts: { cwd: string; resumeId?: string }): Promise<HarnessSession> {
    return new FakeSession(opts.resumeId ?? `fake-${crypto.randomUUID()}`);
  }
}

class FakeSession implements HarnessSession {
  readonly events = new AsyncQueue<HarnessEvent>();
  readonly resumeId: Promise<string>;
  private pending = new Map<string, (d: Decision) => void>();
  private n = 0;

  constructor(id: string) {
    this.resumeId = Promise.resolve(id);
  }

  send(text: string) {
    void this.run(text);
  }

  private async run(text: string) {
    const q = this.events;
    if (text === "crash") return q.fail(new Error("fake crash"));
    if (text.startsWith("approve ")) {
      const n = ++this.n, approvalId = `ap-${n}`, callId = `call-${n}`, command = text.slice("approve ".length);
      q.push({ k: "tool_call", callId, tool: "Bash", input: { command } });
      const decision = await new Promise<Decision>((resolve) => {
        this.pending.set(approvalId, resolve);
        q.push({ k: "approval_request", approvalId, tool: "Bash", input: { command } });
      });
      q.push({ k: "tool_result", callId, ok: decision === "allow", output: decision === "allow" ? `ran ${command}` : "denied" });
      q.push({ k: "turn_end", status: "completed" });
      return;
    }
    const reply = `echo: ${text}`;
    for (const w of reply.split(/(?<= )/)) q.push({ k: "text_delta", text: w });
    q.push({ k: "text", text: reply });
    q.push({ k: "turn_end", status: "completed" });
  }

  async interrupt() {
    this.pending.clear(); // abandoned approvals never resolve
    this.events.push({ k: "turn_end", status: "interrupted" });
  }

  respondApproval(approvalId: string, decision: Decision) {
    this.pending.get(approvalId)?.(decision);
    this.pending.delete(approvalId);
  }

  async close() {
    this.events.end();
  }
}
```

- [ ] **Step 2: 类型检查**

Run: `bunx tsc --noEmit -p .`
Expected: 退出码 0

- [ ] **Step 3: Commit**

```bash
git add packages/agent
git commit -m "feat(agent): harness adapter interface and scripted FakeAdapter"
```

---

### Task 11: agent — SessionManager

**Files:**
- Create: `packages/agent/src/session-manager.ts`
- Test: `packages/agent/test/session-manager.test.ts`

- [ ] **Step 1: 写失败的测试**

`packages/agent/test/session-manager.test.ts`：
```ts
import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import type { AgentToPhone, HarnessEvent } from "@harelay/protocol";
import { FakeAdapter } from "../src/adapters/fake";
import { HarelayError, SessionManager } from "../src/session-manager";

const thrown = (f: () => unknown): unknown => {
  try { f(); } catch (e) { return e; }
  throw new Error("expected a throw");
};

function setup() {
  const out: AgentToPhone[] = [];
  const sm = new SessionManager([new FakeAdapter()], (m) => out.push(m));
  const evs = (sid: string): HarnessEvent[] =>
    out.flatMap((m) => (m.t === "event" && m.sid === sid ? [m.ev] : []));
  const until = async (sid: string, pred: (e: HarnessEvent) => boolean) => {
    for (let i = 0; i < 200 && !evs(sid).some(pred); i++) await Bun.sleep(5);
    expect(evs(sid).some(pred)).toBe(true);
  };
  return { sm, out, evs, until };
}

test("echo turn emits user_text, running, deltas, text, turn_end, idle in order", async () => {
  const { sm, evs, until } = setup();
  const { sid } = await sm.start("fake", tmpdir());
  sm.send(sid, "hi there");
  await until(sid, (e) => e.k === "session_state" && e.state === "idle");
  expect(evs(sid)).toEqual([
    { k: "user_text", text: "hi there" },
    { k: "session_state", state: "running" },
    { k: "text_delta", text: "echo: " },
    { k: "text_delta", text: "hi " },
    { k: "text_delta", text: "there" },
    { k: "text", text: "echo: hi there" },
    { k: "turn_end", status: "completed" },
    { k: "session_state", state: "idle" },
  ]);
});

test("approval: pending is visible in sync, resolves, and unknown ids are rejected", async () => {
  const { sm, evs, until } = setup();
  const { sid } = await sm.start("fake", tmpdir());
  sm.send(sid, "approve ls");
  await until(sid, (e) => e.k === "session_state" && e.state === "waiting_approval");
  const s = sm.sync(sid, 0);
  expect(s.pendingApprovals).toEqual([{ approvalId: "ap-1", tool: "Bash", input: { command: "ls" }, reason: undefined }]);
  expect(() => sm.approve(sid, "nope", "allow")).toThrow(HarelayError);
  sm.approve(sid, "ap-1", "allow");
  await until(sid, (e) => e.k === "turn_end");
  expect(evs(sid)).toContainEqual({ k: "approval_resolved", approvalId: "ap-1", decision: "allow" });
  expect(evs(sid)).toContainEqual({ k: "tool_result", callId: "call-1", ok: true, output: "ran ls" });
  expect(sm.sync(sid, 0).pendingApprovals).toEqual([]);
});

test("sync returns events after lastSeq", async () => {
  const { sm, until } = setup();
  const { sid } = await sm.start("fake", tmpdir());
  sm.send(sid, "x");
  await until(sid, (e) => e.k === "turn_end");
  const all = sm.sync(sid, 0).events;
  expect(all[0].seq).toBe(1);
  expect(sm.sync(sid, 2).events.map((e) => e.seq)).toEqual(all.slice(2).map((e) => e.seq));
});

test("crash marks the session dead and further sends fail", async () => {
  const { sm, evs, until } = setup();
  const { sid } = await sm.start("fake", tmpdir());
  sm.send(sid, "crash");
  await until(sid, (e) => e.k === "session_state" && e.state === "dead");
  expect(evs(sid)).toContainEqual({ k: "error", message: "fake crash" });
  expect(thrown(() => sm.send(sid, "again"))).toMatchObject({ code: "session_dead" });
  expect(sm.live().find((l) => l.sid === sid)?.state).toBe("dead");
});

test("start validates harness and cwd", async () => {
  const { sm } = setup();
  await expect(sm.start("nope", tmpdir())).rejects.toMatchObject({ code: "harness_unavailable" });
  await expect(sm.start("fake", "relative/dir")).rejects.toMatchObject({ code: "bad_cwd" });
  await expect(sm.start("fake", "/definitely/not/here")).rejects.toMatchObject({ code: "bad_cwd" });
});

test("live lists sessions with their resumeId", async () => {
  const { sm } = setup();
  const { sid } = await sm.start("fake", tmpdir(), "fake-abc");
  await Bun.sleep(1);
  expect(sm.live()).toEqual([{ sid, harness: "fake", cwd: tmpdir(), state: "idle", resumeId: "fake-abc" }]);
  expect(await sm.harnesses()).toEqual(["fake"]);
});

test("unknown sid is rejected", () => {
  const { sm } = setup();
  expect(thrown(() => sm.send("nope", "x"))).toMatchObject({ code: "no_session" });
});
```

- [ ] **Step 2: 运行，确认失败**

Run: `bun test packages/agent/test/session-manager.test.ts`
Expected: FAIL，提示 `Cannot find module '../src/session-manager'`

- [ ] **Step 3: 实现**

`packages/agent/src/session-manager.ts`：
```ts
import { existsSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import type {
  AgentToPhone, Decision, HarnessEvent, LiveSession, PendingApproval, SeqEvent, SessionState,
} from "@harelay/protocol";
import type { HarnessAdapter, HarnessSession } from "./adapters/types";
import { RingBuffer } from "./ring-buffer";

export class HarelayError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

interface Live {
  sid: string;
  harness: string;
  cwd: string;
  session: HarnessSession;
  ring: RingBuffer<HarnessEvent>;
  pending: Map<string, PendingApproval>;
  state: SessionState;
  resumeId?: string;
}

export class SessionManager {
  private sessions = new Map<string, Live>();
  private adapters: Map<string, HarnessAdapter>;

  constructor(adapters: HarnessAdapter[], private broadcast: (m: AgentToPhone) => void, private bufferSize = 2000) {
    this.adapters = new Map(adapters.map((a) => [a.name, a]));
  }

  async harnesses(): Promise<string[]> {
    const out: string[] = [];
    for (const a of this.adapters.values()) if (await a.available().catch(() => false)) out.push(a.name);
    return out;
  }

  adapter(name: string): HarnessAdapter {
    const a = this.adapters.get(name);
    if (!a) throw new HarelayError("harness_unavailable", `unknown harness: ${name}`);
    return a;
  }

  live(): LiveSession[] {
    return [...this.sessions.values()].map(({ sid, harness, cwd, state, resumeId }) => ({ sid, harness, cwd, state, resumeId }));
  }

  async start(harness: string, cwd: string, resumeId?: string): Promise<{ sid: string }> {
    const a = this.adapter(harness);
    if (!(await a.available().catch(() => false))) {
      throw new HarelayError("harness_unavailable", `${harness} is not installed or not usable`);
    }
    if (typeof cwd !== "string" || !isAbsolute(cwd) || !existsSync(cwd) || !statSync(cwd).isDirectory()) {
      throw new HarelayError("bad_cwd", `not an existing absolute directory: ${cwd}`);
    }
    const session = await a.start({ cwd, resumeId });
    const live: Live = {
      sid: crypto.randomUUID(), harness, cwd, session, resumeId,
      ring: new RingBuffer(this.bufferSize), pending: new Map(), state: "idle",
    };
    this.sessions.set(live.sid, live);
    session.resumeId.then((id) => (live.resumeId = id), () => {});
    void this.pump(live);
    return { sid: live.sid };
  }

  send(sid: string, text: string): void {
    const l = this.alive(sid);
    if (typeof text !== "string") throw new HarelayError("bad_request", "text must be a string");
    this.emit(l, { k: "user_text", text });
    this.setState(l, "running");
    l.session.send(text);
  }

  async interrupt(sid: string): Promise<void> {
    await this.alive(sid).session.interrupt();
  }

  approve(sid: string, approvalId: string, decision: Decision, message?: string): void {
    if (decision !== "allow" && decision !== "deny") throw new HarelayError("bad_request", "decision must be allow or deny");
    const l = this.alive(sid);
    if (!l.pending.delete(approvalId)) throw new HarelayError("no_approval", `no pending approval ${approvalId}`);
    l.session.respondApproval(approvalId, decision, message);
    this.emit(l, { k: "approval_resolved", approvalId, decision });
    if (l.pending.size === 0) this.setState(l, "running");
  }

  sync(sid: string, lastSeq: number): { events: SeqEvent[]; truncated: boolean; pendingApprovals: PendingApproval[] } {
    const l = this.get(sid);
    const { events, truncated } = l.ring.since(Number(lastSeq) || 0);
    return { events, truncated, pendingApprovals: [...l.pending.values()] };
  }

  async close(sid: string): Promise<void> {
    const l = this.get(sid);
    this.sessions.delete(sid);
    await l.session.close();
  }

  async closeAll(): Promise<void> {
    for (const sid of [...this.sessions.keys()]) await this.close(sid).catch(() => {});
  }

  private get(sid: string): Live {
    const l = this.sessions.get(sid);
    if (!l) throw new HarelayError("no_session", `no live session ${sid}`);
    return l;
  }

  private alive(sid: string): Live {
    const l = this.get(sid);
    if (l.state === "dead") throw new HarelayError("session_dead", `session ${sid} has ended; resume it`);
    return l;
  }

  private emit(l: Live, ev: HarnessEvent) {
    const seq = l.ring.push(ev);
    this.broadcast({ t: "event", sid: l.sid, seq, ev });
  }

  private setState(l: Live, state: SessionState) {
    if (l.state === state) return;
    l.state = state;
    this.emit(l, { k: "session_state", state });
  }

  private async pump(l: Live) {
    try {
      for await (const ev of l.session.events) {
        if (ev.k === "approval_request") {
          l.pending.set(ev.approvalId, { approvalId: ev.approvalId, tool: ev.tool, input: ev.input, reason: ev.reason });
        }
        this.emit(l, ev);
        if (ev.k === "approval_request") this.setState(l, "waiting_approval");
        else if (ev.k === "turn_end") {
          l.pending.clear();
          this.setState(l, "idle");
        }
      }
    } catch (e) {
      this.emit(l, { k: "error", message: e instanceof Error ? e.message : String(e) });
    }
    l.pending.clear();
    this.setState(l, "dead");
  }
}
```

- [ ] **Step 4: 运行，确认通过**

Run: `bun test packages/agent/test/session-manager.test.ts`
Expected: 7 pass, 0 fail

- [ ] **Step 5: Commit**

```bash
git add packages/agent
git commit -m "feat(agent): SessionManager with ring buffer, approvals and state tracking"
```

---

### Task 12: agent — 配对（runPairing）与 PhoneSim

**Files:**
- Create: `packages/agent/src/pair.ts`, `packages/agent/test/phone-sim.ts`
- Test: `packages/agent/test/e2e.test.ts`（本任务先写其中的配对用例）

- [ ] **Step 1: 写 PhoneSim（测试工具）**

`packages/agent/test/phone-sim.ts`：
```ts
import {
  PeerCrypto, RelayClient, decodePairFragment, generateIdentity,
  type AgentToPhone, type DeviceId, type PhoneToAgent,
} from "@harelay/protocol";

export type Inbound = { from: DeviceId; msg: AgentToPhone };
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type Req = DistributiveOmit<Extract<PhoneToAgent, { reqId: string }>, "reqId">;

/** Test double for the phone PWA: same crypto and relay client the real PWA will use. */
export class PhoneSim {
  readonly identity = generateIdentity();
  readonly crypto = new PeerCrypto(this.identity, "phone");
  readonly inbox: Inbound[] = [];
  readonly relay: RelayClient;
  private listeners = new Set<(m: Inbound) => void>();
  private n = 0;

  constructor(relayUrl: string) {
    this.relay = new RelayClient({
      url: relayUrl, identity: this.identity, maxBackoffMs: 200,
      onEnvelope: (from, box) => {
        const msg = this.crypto.open<AgentToPhone>(from, box);
        if (!msg) return;
        const m = { from, msg };
        this.inbox.push(m);
        for (const l of [...this.listeners]) l(m);
      },
    });
  }

  get id(): DeviceId { return this.relay.deviceId; }

  async connect(): Promise<this> {
    this.relay.start();
    await this.relay.online();
    return this;
  }

  stop() { this.relay.stop(); }

  post(agent: DeviceId, msg: PhoneToAgent) {
    if (!this.relay.send(agent, this.crypto.seal(agent, msg))) throw new Error("phone is offline");
  }

  /** First message (already received or future) matching pred. */
  waitFor(pred: (m: Inbound) => boolean, timeoutMs = 2000): Promise<Inbound> {
    const hit = this.inbox.find(pred);
    if (hit) return Promise.resolve(hit);
    return new Promise((resolve, reject) => {
      const l = (m: Inbound) => {
        if (!pred(m)) return;
        clearTimeout(t);
        this.listeners.delete(l);
        resolve(m);
      };
      const t = setTimeout(() => { this.listeners.delete(l); reject(new Error("waitFor timed out")); }, timeoutMs);
      this.listeners.add(l);
    });
  }

  /** Asserts nothing matching pred arrives within ms. */
  async expectSilence(pred: (m: Inbound) => boolean, ms = 300) {
    await Bun.sleep(ms);
    if (this.inbox.some(pred)) throw new Error("unexpected message arrived");
  }

  async request(agent: DeviceId, msg: Req): Promise<AgentToPhone> {
    const reqId = `r${++this.n}`;
    this.post(agent, { ...msg, reqId } as PhoneToAgent);
    const m = await this.waitFor((x) => x.from === agent && "reqId" in x.msg && x.msg.reqId === reqId);
    return m.msg;
  }

  async pair(url: string, name = "test-phone"): Promise<DeviceId> {
    const p = decodePairFragment(new URL(url).hash);
    if (!p) throw new Error("bad pair url");
    this.post(p.agentId, { t: "pair_request", token: p.token, name });
    await this.waitFor((m) => m.from === p.agentId && m.msg.t === "pair_ok");
    return p.agentId;
  }
}
```

- [ ] **Step 2: 写失败的配对测试**

`packages/agent/test/e2e.test.ts`（初版，Task 13 会继续追加）：
```ts
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodePairFragment, generateIdentity, ready } from "@harelay/protocol";
import { createRelay } from "@harelay/relay";
import { runPairing } from "../src/pair";
import { loadPeers, saveConfig, saveIdentity } from "../src/store";
import { PhoneSim } from "./phone-sim";

await ready;

let relay: ReturnType<typeof createRelay>;
const cleanup: (() => unknown)[] = [];
beforeAll(() => { relay = createRelay({ port: 0 }); });
afterAll(async () => {
  for (const f of cleanup.reverse()) await f();
  relay.stop();
});

function makeHome(name: string): string {
  const home = join(mkdtempSync(join(tmpdir(), "harelay-e2e-")), "home");
  saveIdentity(home, generateIdentity());
  saveConfig(home, { relay: relay.url, name, projects: [tmpdir()] });
  return home;
}

async function phone(): Promise<PhoneSim> {
  const p = await new PhoneSim(relay.url).connect();
  cleanup.push(() => p.stop());
  return p;
}

function startPairing(home: string, ttlMs?: number) {
  let resolveUrl!: (u: string) => void;
  const url = new Promise<string>((r) => (resolveUrl = r));
  const done = runPairing(home, { ttlMs, onUrl: resolveUrl });
  return { url, done };
}

test("pairing: valid token pairs the phone and is recorded in peers.json", async () => {
  const home = makeHome("box-a");
  const p = await phone();
  const { url, done } = startPairing(home);
  const u = await url;
  expect(u.startsWith(relay.url.replace("ws://", "http://").replace(/\/ws$/, "") + "/pair#")).toBe(true);
  const agentId = await p.pair(u, "my-phone");
  expect(await done).toEqual({ id: p.id, name: "my-phone" });
  expect(loadPeers(home).map((x) => x.id)).toEqual([p.id]);
  expect(agentId).toBe(decodePairFragment(new URL(u).hash)!.agentId);
});

test("pairing: wrong token is ignored and pairing times out", async () => {
  const home = makeHome("box-b");
  const p = await phone();
  const { url, done } = startPairing(home, 400);
  const payload = decodePairFragment(new URL(await url).hash)!;
  p.post(payload.agentId, { t: "pair_request", token: "wrong", name: "evil" });
  await expect(done).rejects.toThrow("pairing timed out");
  expect(loadPeers(home)).toEqual([]);
  expect(p.inbox).toEqual([]);
});
```

- [ ] **Step 3: 运行，确认失败**

Run: `bun test packages/agent/test/e2e.test.ts`
Expected: FAIL，提示 `Cannot find module '../src/pair'`

- [ ] **Step 4: 实现 runPairing**

`packages/agent/src/pair.ts`：
```ts
import {
  PeerCrypto, RelayClient, encodePairUrl, newPairToken, webBaseFromRelay,
  type AgentToPhone, type PhoneToAgent,
} from "@harelay/protocol";
import { loadConfig, loadIdentity, loadPeers, savePeers } from "./store";

export interface PairResult { id: string; name: string }

/**
 * Connects as the agent identity, shows a one-time pairing URL, and accepts the first
 * pair_request carrying the token. Runs alongside (not inside) `harelay start`; the running
 * agent picks up peers.json changes on its own.
 */
export function runPairing(
  home: string,
  opts: { onUrl: (url: string) => void; webBase?: string; ttlMs?: number },
): Promise<PairResult> {
  const identity = loadIdentity(home);
  if (!identity) return Promise.reject(new Error(`no identity in ${home}; run \`harelay init\` first`));
  const config = loadConfig(home);
  const crypto = new PeerCrypto(identity, "agent");
  const token = newPairToken();
  const exp = Date.now() + (opts.ttlMs ?? 5 * 60_000);
  let used = false;

  return new Promise((resolve, reject) => {
    const relay = new RelayClient({
      url: config.relay,
      identity,
      onEnvelope: (from, box) => {
        const m = crypto.open<PhoneToAgent>(from, box);
        if (used || !m || m.t !== "pair_request" || m.token !== token || Date.now() > exp) return;
        used = true;
        clearTimeout(timer);
        const name = typeof m.name === "string" && m.name.trim() ? m.name.trim().slice(0, 64) : from.slice(0, 8);
        savePeers(home, [...loadPeers(home).filter((p) => p.id !== from), { id: from, name, pairedAt: Date.now() }]);
        const ok: AgentToPhone = { t: "pair_ok", agentName: config.name };
        relay.send(from, crypto.seal(from, ok));
        setTimeout(() => relay.stop(), 200); // let pair_ok flush before closing
        resolve({ id: from, name });
      },
    });
    const timer = setTimeout(() => {
      relay.stop();
      reject(new Error("pairing timed out"));
    }, exp - Date.now());
    relay.start();
    relay.online().then(() => {
      const webBase = opts.webBase ?? webBaseFromRelay(config.relay);
      opts.onUrl(encodePairUrl(webBase, { relay: config.relay, agentId: relay.deviceId, token, exp }));
    });
  });
}
```

- [ ] **Step 5: 运行，确认通过**

Run: `bun test packages/agent/test/e2e.test.ts`
Expected: 2 pass, 0 fail

- [ ] **Step 6: Commit**

```bash
git add packages/agent
git commit -m "feat(agent): one-time token pairing over the relay"
```

---

### Task 13: agent — Agent（授权、请求路由、广播）

**Files:**
- Create: `packages/agent/src/agent.ts`
- Modify: `packages/agent/test/e2e.test.ts`（追加用例）

- [ ] **Step 1: 追加失败的 e2e 用例**

在 `packages/agent/test/e2e.test.ts` 顶部的 import 中加入：
```ts
import { Agent } from "../src/agent";
import { FakeAdapter } from "../src/adapters/fake";
import { savePeers } from "../src/store";
```
（`savePeers` 加到已有的 `../src/store` import 里，不要重复 import。）

在文件末尾追加：
```ts
async function pairedAgent(p: PhoneSim, name: string) {
  const home = makeHome(name);
  const { url, done } = startPairing(home);
  const agentId = await p.pair(await url);
  await done;
  const agent = new Agent(home, [new FakeAdapter()], () => {});
  cleanup.push(() => agent.stop());
  await agent.start();
  return { agent, agentId, home };
}

const isEvent = (sid: string, pred: (ev: any) => boolean) => (m: { msg: any }) =>
  m.msg.t === "event" && m.msg.sid === sid && pred(m.msg.ev);

test("hello returns agent_info with available harnesses", async () => {
  const p = await phone();
  const { agentId } = await pairedAgent(p, "box-hello");
  expect(await p.request(agentId, { t: "hello" })).toMatchObject({
    t: "agent_info", agentName: "box-hello", harnesses: ["fake"], liveSessions: [],
  });
});

test("projects and history listing", async () => {
  const p = await phone();
  const { agentId } = await pairedAgent(p, "box-list");
  const projects = await p.request(agentId, { t: "list_projects" });
  expect(projects).toMatchObject({ t: "projects", items: [{ path: tmpdir(), lastUsed: 1 }] });
  const sessions = await p.request(agentId, { t: "list_sessions", harness: "fake" });
  expect(sessions).toMatchObject({ t: "sessions", harness: "fake", items: [{ id: "fake-history-1" }] });
});

test("start, send, stream events, approve, sync", async () => {
  const p = await phone();
  const { agentId } = await pairedAgent(p, "box-flow");
  const started = await p.request(agentId, { t: "start_session", harness: "fake", cwd: tmpdir() });
  expect(started.t).toBe("session_started");
  const sid = (started as { sid: string }).sid;

  expect(await p.request(agentId, { t: "send", sid, text: "hi" })).toMatchObject({ t: "ok" });
  await p.waitFor(isEvent(sid, (ev) => ev.k === "text" && ev.text === "echo: hi"));
  await p.waitFor(isEvent(sid, (ev) => ev.k === "session_state" && ev.state === "idle"));

  await p.request(agentId, { t: "send", sid, text: "approve rm -rf build" });
  const ap = await p.waitFor(isEvent(sid, (ev) => ev.k === "approval_request"));
  const approvalId = (ap.msg as any).ev.approvalId;
  const mid = await p.request(agentId, { t: "sync", sid, lastSeq: 0 });
  expect(mid).toMatchObject({ t: "sync_reply", truncated: false, pendingApprovals: [{ approvalId }] });

  expect(await p.request(agentId, { t: "approval_response", sid, approvalId, decision: "deny" })).toMatchObject({ t: "ok" });
  await p.waitFor(isEvent(sid, (ev) => ev.k === "tool_result" && ev.ok === false));

  const all = (await p.request(agentId, { t: "sync", sid, lastSeq: 0 })) as any;
  const seqs = all.events.map((e: any) => e.seq);
  expect(seqs).toEqual(seqs.map((_: unknown, i: number) => i + 1));
  const tail = (await p.request(agentId, { t: "sync", sid, lastSeq: seqs.length - 2 })) as any;
  expect(tail.events.map((e: any) => e.seq)).toEqual(seqs.slice(-2));
});

test("bad requests come back as typed errors", async () => {
  const p = await phone();
  const { agentId } = await pairedAgent(p, "box-err");
  expect(await p.request(agentId, { t: "start_session", harness: "fake", cwd: "/nope/nope" })).toMatchObject({ t: "error", code: "bad_cwd" });
  expect(await p.request(agentId, { t: "start_session", harness: "zzz", cwd: tmpdir() })).toMatchObject({ t: "error", code: "harness_unavailable" });
  expect(await p.request(agentId, { t: "send", sid: "nope", text: "x" })).toMatchObject({ t: "error", code: "no_session" });
  const s = (await p.request(agentId, { t: "start_session", harness: "fake", cwd: tmpdir() })) as any;
  await p.request(agentId, { t: "send", sid: s.sid, text: "approve ls" });
  await p.waitFor(isEvent(s.sid, (ev) => ev.k === "approval_request"));
  expect(await p.request(agentId, { t: "approval_response", sid: s.sid, approvalId: "ap-1", decision: "yes" as any }))
    .toMatchObject({ t: "error", code: "bad_request" });
});

test("crash -> dead -> resume with the same resumeId", async () => {
  const p = await phone();
  const { agentId } = await pairedAgent(p, "box-crash");
  const s = (await p.request(agentId, { t: "start_session", harness: "fake", cwd: tmpdir() })) as any;
  await p.request(agentId, { t: "send", sid: s.sid, text: "crash" });
  await p.waitFor(isEvent(s.sid, (ev) => ev.k === "session_state" && ev.state === "dead"));
  const info = (await p.request(agentId, { t: "hello" })) as any;
  const dead = info.liveSessions.find((l: any) => l.sid === s.sid);
  expect(dead.state).toBe("dead");
  const resumed = await p.request(agentId, { t: "start_session", harness: "fake", cwd: tmpdir(), resumeId: dead.resumeId });
  expect(resumed).toMatchObject({ t: "session_started", resumeId: dead.resumeId });
});

test("unpaired phone gets no response", async () => {
  const p = await phone();
  const { agentId } = await pairedAgent(p, "box-auth");
  const stranger = await phone();
  stranger.post(agentId, { t: "hello", reqId: "x" });
  await stranger.expectSilence(() => true);
});

test("unpair takes effect on the running agent without restart", async () => {
  const p = await phone();
  const { agentId, home } = await pairedAgent(p, "box-unpair");
  expect((await p.request(agentId, { t: "hello" })).t).toBe("agent_info");
  await Bun.sleep(10); // make sure mtime moves
  savePeers(home, []);
  p.post(agentId, { t: "hello", reqId: "after-unpair" });
  await p.expectSilence((m) => "reqId" in m.msg && m.msg.reqId === "after-unpair");
});

test("multi-host: one phone drives two agents independently", async () => {
  const p = await phone();
  const a = await pairedAgent(p, "host-1");
  const b = await pairedAgent(p, "host-2");
  expect(a.agentId).not.toBe(b.agentId);
  const sa = (await p.request(a.agentId, { t: "start_session", harness: "fake", cwd: tmpdir() })) as any;
  const sb = (await p.request(b.agentId, { t: "start_session", harness: "fake", cwd: tmpdir() })) as any;
  await p.request(a.agentId, { t: "send", sid: sa.sid, text: "from a" });
  await p.request(b.agentId, { t: "send", sid: sb.sid, text: "from b" });
  const ea = await p.waitFor(isEvent(sa.sid, (ev) => ev.k === "text"));
  const eb = await p.waitFor(isEvent(sb.sid, (ev) => ev.k === "text"));
  expect(ea.from).toBe(a.agentId);
  expect((ea.msg as any).ev.text).toBe("echo: from a");
  expect(eb.from).toBe(b.agentId);
  expect((eb.msg as any).ev.text).toBe("echo: from b");
  // host-1 going offline does not affect host-2
  await a.agent.stop();
  expect((await p.request(b.agentId, { t: "hello" })).t).toBe("agent_info");
});
```

- [ ] **Step 2: 运行，确认失败**

Run: `bun test packages/agent/test/e2e.test.ts`
Expected: FAIL，提示 `Cannot find module '../src/agent'`

- [ ] **Step 3: 实现 Agent**

`packages/agent/src/agent.ts`：
```ts
import {
  PeerCrypto, RelayClient,
  type AgentToPhone, type DeviceId, type Identity, type PhoneToAgent,
} from "@harelay/protocol";
import type { HarnessAdapter } from "./adapters/types";
import { HarelayError, SessionManager } from "./session-manager";
import { loadConfig, loadIdentity, loadPeers, peersMtime, type Config, type Peer } from "./store";

export class Agent {
  readonly identity: Identity;
  readonly config: Config;
  readonly sessions: SessionManager;
  private crypto: PeerCrypto;
  private relay: RelayClient;
  private peers: Peer[] = [];
  private peersStamp = -1;
  private subscribers = new Set<DeviceId>();

  constructor(private home: string, adapters: HarnessAdapter[], private log: (msg: string) => void = console.error) {
    const id = loadIdentity(home);
    if (!id) throw new Error(`no identity in ${home}; run \`harelay init\` first`);
    this.identity = id;
    this.config = loadConfig(home);
    this.crypto = new PeerCrypto(id, "agent");
    this.sessions = new SessionManager(adapters, (m) => this.broadcast(m));
    this.relay = new RelayClient({
      url: this.config.relay,
      identity: id,
      onEnvelope: (from, box) => this.onEnvelope(from, box),
      onPeerOffline: (to) => this.subscribers.delete(to),
      onStatus: (s) => this.log(`relay ${this.config.relay}: ${s}`),
    });
  }

  get deviceId(): DeviceId { return this.relay.deviceId; }

  /** Resolves once authenticated with the relay; keeps reconnecting afterwards. */
  start(): Promise<void> {
    this.relay.start();
    return this.relay.online();
  }

  async stop(): Promise<void> {
    this.relay.stop();
    await this.sessions.closeAll();
  }

  /** Re-reads peers.json when it changes, so `harelay pair` / `unpair` apply without restart. */
  private isPeer(id: DeviceId): boolean {
    const stamp = peersMtime(this.home);
    if (stamp !== this.peersStamp) {
      this.peersStamp = stamp;
      this.peers = loadPeers(this.home);
    }
    return this.peers.some((p) => p.id === id);
  }

  private send(to: DeviceId, m: AgentToPhone) {
    this.relay.send(to, this.crypto.seal(to, m));
  }

  private broadcast(m: AgentToPhone) {
    for (const id of this.subscribers) {
      if (this.isPeer(id)) this.send(id, m);
      else this.subscribers.delete(id);
    }
  }

  private onEnvelope(from: DeviceId, box: string) {
    const m = this.crypto.open<PhoneToAgent>(from, box);
    if (!m || typeof m !== "object" || typeof m.t !== "string") return this.log(`dropped undecryptable message from ${from.slice(0, 8)}`);
    if (m.t === "pair_request") return; // only `harelay pair` handles these
    if (!this.isPeer(from)) return this.log(`dropped message from unpaired device ${from.slice(0, 8)}`);
    this.subscribers.add(from);
    this.handle(from, m).catch((e) => {
      this.send(from, {
        t: "error",
        reqId: "reqId" in m ? m.reqId : undefined,
        code: e instanceof HarelayError ? e.code : "internal",
        message: e instanceof Error ? e.message : String(e),
      });
    });
  }

  private async handle(from: DeviceId, m: PhoneToAgent): Promise<void> {
    const reply = (r: AgentToPhone) => this.send(from, r);
    switch (m.t) {
      case "hello":
        return reply({
          t: "agent_info", reqId: m.reqId, agentName: this.config.name,
          harnesses: await this.sessions.harnesses(), liveSessions: this.sessions.live(),
        });
      case "list_projects":
        return reply({ t: "projects", reqId: m.reqId, items: await this.projects() });
      case "list_sessions":
        return reply({ t: "sessions", reqId: m.reqId, harness: m.harness, items: await this.sessions.adapter(m.harness).listSessions(m.cwd) });
      case "start_session": {
        const { sid } = await this.sessions.start(m.harness, m.cwd, m.resumeId);
        return reply({ t: "session_started", reqId: m.reqId, sid, harness: m.harness, cwd: m.cwd, resumeId: m.resumeId });
      }
      case "send":
        this.sessions.send(m.sid, m.text);
        return reply({ t: "ok", reqId: m.reqId });
      case "interrupt":
        await this.sessions.interrupt(m.sid);
        return reply({ t: "ok", reqId: m.reqId });
      case "approval_response":
        this.sessions.approve(m.sid, m.approvalId, m.decision, m.message);
        return reply({ t: "ok", reqId: m.reqId });
      case "sync":
        return reply({ t: "sync_reply", reqId: m.reqId, sid: m.sid, ...this.sessions.sync(m.sid, m.lastSeq) });
      case "close_session":
        await this.sessions.close(m.sid);
        return reply({ t: "ok", reqId: m.reqId });
      default:
        throw new HarelayError("bad_request", `unknown message type ${(m as { t: string }).t}`);
    }
  }

  /** Configured projects plus every cwd seen in harness history, most recent first. */
  private async projects(): Promise<{ path: string; lastUsed?: number }[]> {
    const seen = new Map<string, number>();
    for (const p of this.config.projects) seen.set(p, 0);
    for (const name of await this.sessions.harnesses()) {
      const history = await this.sessions.adapter(name).listSessions().catch(() => []);
      for (const s of history) if (s.cwd) seen.set(s.cwd, Math.max(seen.get(s.cwd) ?? 0, s.updatedAt));
    }
    return [...seen]
      .map(([path, lastUsed]) => ({ path, lastUsed: lastUsed || undefined }))
      .sort((a, b) => (b.lastUsed ?? 0) - (a.lastUsed ?? 0));
  }
}
```

- [ ] **Step 4: 运行，确认通过**

Run: `bun test packages/agent/test/e2e.test.ts`
Expected: 10 pass, 0 fail

- [ ] **Step 5: Commit**

```bash
git add packages/agent
git commit -m "feat(agent): Agent wiring with peer authorization, request routing and broadcast"
```

---

### Task 14: agent — CLI

**Files:**
- Create: `packages/agent/src/cli.ts`

CLI 只是对已测试组件的薄封装，用 Step 2 的手动冒烟验证。

- [ ] **Step 1: 实现**

`packages/agent/src/cli.ts`：
```ts
#!/usr/bin/env bun
import { existsSync } from "node:fs";
import { join } from "node:path";
import * as qrcode from "qrcode-terminal";
import { deviceIdOf, generateIdentity, ready } from "@harelay/protocol";
import { FakeAdapter } from "./adapters/fake";
import { Agent } from "./agent";
import { runPairing } from "./pair";
import {
  defaultConfig, homeDir, loadConfig, loadIdentity, loadPeers, saveConfig, saveIdentity, savePeers,
} from "./store";

const USAGE = `usage: harelay <command>
  init [--relay <ws-url>] [--name <name>]   create identity and config
  pair [--web <https-url>]                  show a one-time pairing QR code (5 min)
  start                                     connect to the relay and serve sessions
  peers                                     list paired devices
  unpair <id-prefix|name>                   revoke a paired device
env: HARELAY_HOME (default ~/.harelay)`;

await ready;
const [cmd, ...rest] = process.argv.slice(2);
const flag = (name: string) => {
  const i = rest.indexOf(`--${name}`);
  return i >= 0 ? rest[i + 1] : undefined;
};
const home = homeDir();

switch (cmd) {
  case "init": {
    if (!loadIdentity(home)) saveIdentity(home, generateIdentity());
    const prev = existsSync(join(home, "config.json")) ? loadConfig(home) : defaultConfig();
    const cfg = { ...prev, relay: flag("relay") ?? prev.relay, name: flag("name") ?? prev.name };
    saveConfig(home, cfg);
    console.log(`initialized ${home}\n  device: ${deviceIdOf(loadIdentity(home)!)}\n  relay:  ${cfg.relay}\n  name:   ${cfg.name}`);
    break;
  }
  case "pair": {
    const r = await runPairing(home, {
      webBase: flag("web"),
      onUrl: (url) => {
        qrcode.generate(url, { small: true });
        console.log(`\nscan the QR code, or open this link on your phone:\n${url}\n\nwaiting up to 5 minutes...`);
      },
    });
    console.log(`paired with ${r.name} (${r.id.slice(0, 8)})`);
    process.exit(0);
  }
  case "start": {
    const agent = new Agent(home, [new FakeAdapter()]);
    console.log(`agent "${agent.config.name}" connecting to ${agent.config.relay} ...`);
    await agent.start();
    console.log("online");
    const shutdown = async () => {
      await agent.stop();
      process.exit(0);
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    break;
  }
  case "peers": {
    const peers = loadPeers(home);
    if (!peers.length) console.log("no paired devices");
    for (const p of peers) console.log(`${p.id.slice(0, 12)}  ${p.name}  ${new Date(p.pairedAt).toISOString()}`);
    break;
  }
  case "unpair": {
    const key = rest[0];
    if (!key) {
      console.error("usage: harelay unpair <id-prefix|name>");
      process.exit(2);
    }
    const peers = loadPeers(home);
    const hit = peers.filter((p) => p.name === key || p.id.startsWith(key));
    if (hit.length !== 1) {
      console.error(hit.length ? `ambiguous: ${hit.map((p) => p.name).join(", ")}` : `no device matches ${key}`);
      process.exit(1);
    }
    savePeers(home, peers.filter((p) => p !== hit[0]));
    console.log(`unpaired ${hit[0].name}`);
    break;
  }
  default:
    console.log(USAGE);
    process.exit(cmd && cmd !== "help" ? 2 : 0);
}
```

- [ ] **Step 2: 手动冒烟**

终端 1：
```bash
bun run relay
```
Expected: 输出 `harelay relay listening on ws://127.0.0.1:8787/ws`

终端 2：
```bash
export HARELAY_HOME=$(mktemp -d)/h
bun run agent init --name smoke
bun run agent pair
```
Expected: `init` 打印 device、relay、name；`pair` 打印二维码和形如 `http://127.0.0.1:8787/pair#...` 的链接，并开始等待。此时还没有 PWA（计划 3 才做），按 Ctrl-C 退出即可。

```bash
bun run agent start
```
Expected: 输出 `agent "smoke" connecting to ws://127.0.0.1:8787/ws ...`，然后是 `relay ...: online` 和 `online`。按 Ctrl-C 后进程正常退出。

```bash
bun run agent peers
bun run agent unpair nobody; echo "exit=$?"
```
Expected: 输出 `no paired devices`，以及 `no device matches nobody`、`exit=1`。

最后检查监听地址：
```bash
lsof -nP -iTCP:8787 -sTCP:LISTEN
```
Expected: 只有一行，地址为 `127.0.0.1:8787`。

- [ ] **Step 3: Commit**

```bash
git add packages/agent
git commit -m "feat(agent): harelay CLI (init, pair, start, peers, unpair)"
```

---

### Task 15: 全量验证

- [ ] **Step 1: 全部测试**

Run: `bun test`
Expected: 60 pass, 0 fail（protocol 19、relay 15、agent 单元 16、e2e 10）

- [ ] **Step 2: 类型检查**

Run: `bun run typecheck`
Expected: 退出码 0，没有输出

- [ ] **Step 3: 暴露面检查**

Run: `grep -rnE "0\.0\.0\.0|\[::\]|hostname:" packages --include=*.ts | grep -v test`
Expected: 只出现 `packages/relay/src/server.ts` 中的 `hostname: "127.0.0.1"`（默认值）和 `hostname: o.hostname`，以及 `main.ts` 中的 `process.env.HOST ?? "127.0.0.1"`；没有任何通配地址。

- [ ] **Step 4: Commit（如有修正）**

```bash
git add -A
git commit -m "test: core pipeline verification fixes"
```
