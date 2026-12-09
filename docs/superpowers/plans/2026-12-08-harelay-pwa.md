# harelay 手机 PWA 实现计划（计划 3/3，先于计划 2 执行）

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 做出可以在电脑浏览器（localhost）上走完配对、新建会话、对话、审批、中断、续接、多台机器全流程的手机 PWA，对接现有的 relay 和 agent（FakeAdapter）。

**Architecture:** 新包 `packages/web`。`src/lib/*` 是纯 TS 逻辑（存储、事件→消息转换、signals 状态、网络层），不依赖 DOM，用 `bun test` 连真实 relay 和 agent 测试；`src/ui/*` 是 Preact 组件，用类型检查、vite build 和浏览器手动走查验证。另外有三处配合改动：relay ping/pong、agent 的 `pair_rejected` 回复、relay 静态资源的安全头和缓存头。

**Tech Stack:** bun 1.3、TypeScript 7、Preact 11、`@preact/signals`、Vite（`@preact/preset-vite`）、`@harelay/protocol`。

**规格：** `docs/superpowers/specs/2026-12-08-harelay-design.md` §7、§7.1、§11

**运行环境提示（每个任务都适用）：**
- 只用 bun，不用 npm。这台机器的 HTTP 代理会拦截 loopback 的 fetch：跑测试用 `bun run test`（脚本里设置了 NO_PROXY），单个文件用 `NO_PROXY=127.0.0.1,localhost no_proxy=127.0.0.1,localhost bun test <file>`。
- 8787 端口被别的进程占用，本地运行一律用 8799。
- TS 7 不能通过布尔别名或循环后的属性做类型收窄，遇到这类报错就做最小修改。

---

## 文件结构

```
packages/protocol/src/messages.ts       # 改：ping/pong 帧、pair_rejected 错误码
packages/protocol/src/relay-client.ts   # 改：心跳
packages/protocol/test/relay-client.test.ts
packages/relay/src/server.ts            # 改：响应 ping；静态资源加安全头和缓存头
packages/relay/test/relay.test.ts
packages/agent/src/pair.ts              # 改：拒绝时回复 pair_rejected
packages/agent/test/e2e.test.ts
packages/web/
  package.json  tsconfig.json  vite.config.ts  index.html
  public/manifest.webmanifest  public/icon.svg
  src/lib/storage.ts      # localStorage：身份、已配对 agent
  src/lib/transcript.ts   # 事件流 → 显示项
  src/lib/store.ts        # signals 状态与事件归并
  src/lib/net.ts          # relay 连接、请求/应答、配对、同步
  src/app.ts              # 浏览器端单例（store、net、错误横幅）
  src/router.ts
  src/main.tsx
  src/styles.css
  src/ui/{App,Home,Pair,Machine,Session,parts}.tsx
  test/{storage,transcript,store,net}.test.ts
tsconfig.json                           # 改：包含 web 的 lib 和 test
package.json                            # 改：typecheck、dev、serve 脚本
README.md                               # 改：PWA 运行说明
```

---

### Task 1: protocol + relay — ping/pong 心跳

**Files:**
- Modify: `packages/protocol/src/messages.ts`, `packages/protocol/src/relay-client.ts`, `packages/relay/src/server.ts`
- Test: `packages/protocol/test/relay-client.test.ts`, `packages/relay/test/relay.test.ts`

- [ ] **Step 1: 写失败的测试**

在 `packages/relay/test/relay.test.ts` 末尾追加（`authed` 辅助函数文件里已有）：
```ts
test("authenticated ping gets a pong", async () => {
  const r = relay();
  const a = await authed(r.url);
  a.ws.send(JSON.stringify({ t: "ping" }));
  expect(await a.next()).toEqual({ t: "pong" });
});
```

在 `packages/protocol/test/relay-client.test.ts` 末尾追加：
```ts
function fakeRelay(answerPings: boolean) {
  let upgrades = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(req, srv) { upgrades++; return srv.upgrade(req, { data: {} }) ? undefined : new Response("no", { status: 400 }); },
    websocket: {
      data: {} as Record<string, never>,
      open(ws) { ws.send(JSON.stringify({ t: "challenge", nonce: "n" })); },
      message(ws, raw) {
        const m = JSON.parse(String(raw));
        if (m.t === "auth") ws.send(JSON.stringify({ t: "auth_ok" }));
        else if (m.t === "ping" && answerPings) ws.send(JSON.stringify({ t: "pong" }));
      },
    },
  });
  return { url: `ws://127.0.0.1:${server.port}/ws`, upgrades: () => upgrades, stop: () => server.stop(true) };
}

test("heartbeat keeps a healthy connection", async () => {
  const s = fakeRelay(true);
  const c = new RelayClient({ url: s.url, identity: generateIdentity(), onEnvelope: () => {}, pingIntervalMs: 50, pongTimeoutMs: 100, maxBackoffMs: 50 });
  c.start();
  await c.online();
  await Bun.sleep(400);
  expect(c.status).toBe("online");
  expect(s.upgrades()).toBe(1);
  c.stop();
  s.stop();
});

test("missing pongs make the client reconnect", async () => {
  const s = fakeRelay(false);
  const statuses: string[] = [];
  const c = new RelayClient({
    url: s.url, identity: generateIdentity(), onEnvelope: () => {}, onStatus: (x) => statuses.push(x),
    pingIntervalMs: 50, pongTimeoutMs: 100, maxBackoffMs: 50,
  });
  c.start();
  await c.online();
  await Bun.sleep(600);
  expect(statuses).toContain("offline");
  expect(s.upgrades()).toBeGreaterThanOrEqual(2);
  c.stop();
  s.stop();
});
```
如果这个测试文件顶部还没有 import `generateIdentity` 和 `RelayClient`，补上（从 `../src/identity` 和 `../src/relay-client` 导入，同时确保 `await ready` 已执行，参照文件里现有的写法）。

- [ ] **Step 2: 运行，确认失败**

Run: `bun run test packages/relay/test/relay.test.ts packages/protocol/test/relay-client.test.ts`
Expected: ping 测试失败（收到的是 `{t:"error"}`）；两个心跳测试有类型错误或失败（`pingIntervalMs` 选项不存在）。

- [ ] **Step 3: 实现**

`packages/protocol/src/messages.ts`：
```ts
export type ClientToRelay =
  | { t: "auth"; deviceId: DeviceId; sig: string }
  | { t: "env"; to: DeviceId; box: string }
  | { t: "ping" };

export type RelayToClient =
  | { t: "challenge"; nonce: string }
  | { t: "auth_ok" }
  | { t: "env"; from: DeviceId; box: string }
  | { t: "peer_offline"; to: DeviceId }
  | { t: "pong" }
  | { t: "error"; message: string };
```
同时把 `"pair_rejected"` 加进 `ErrorCode` 联合类型（Task 2 会用到）。

`packages/relay/src/server.ts`：在已认证分支里，`if (m.t !== "env" ...)` 之前插入：
```ts
        if (m.t === "ping") return send(ws, { t: "pong" });
```

`packages/protocol/src/relay-client.ts`：
1. `RelayClientOptions` 增加：
```ts
  /** Send an app-level ping this often once online (browsers can't send protocol pings). */
  pingIntervalMs?: number;
  /** Drop the socket and reconnect when no pong arrives within this window. */
  pongTimeoutMs?: number;
```
2. 类里增加字段和方法：
```ts
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private pongTimer: ReturnType<typeof setTimeout> | null = null;

  private startHeartbeat(ws: WebSocket) {
    this.stopHeartbeat();
    this.pingTimer = setInterval(() => {
      if (this.ws !== ws) return this.stopHeartbeat();
      try { ws.send(JSON.stringify({ t: "ping" } satisfies ClientToRelay)); } catch {}
      if (!this.pongTimer) this.pongTimer = setTimeout(() => this.dropSocket(ws), this.o.pongTimeoutMs ?? 10_000);
    }, this.o.pingIntervalMs ?? 20_000);
  }

  private stopHeartbeat() {
    if (this.pingTimer) clearInterval(this.pingTimer);
    if (this.pongTimer) clearTimeout(this.pongTimer);
    this.pingTimer = null;
    this.pongTimer = null;
  }

  /** A silently dead network may never deliver onclose; give up on the socket ourselves. */
  private dropSocket(ws: WebSocket) {
    if (this.ws !== ws) return;
    this.stopHeartbeat();
    this.ws = null;
    try { ws.close(); } catch {}
    this.setStatus("offline");
    this.scheduleReconnect();
  }
```
3. `onmessage` 里：`auth_ok` 分支在 `this.setStatus("online")` 之后加 `this.startHeartbeat(ws);`；新增分支：
```ts
        } else if (m.t === "pong") {
          if (this.pongTimer) clearTimeout(this.pongTimer);
          this.pongTimer = null;
```
4. `onclose` 里，在 `this.ws = null;` 之前加 `this.stopHeartbeat();`；`stop()` 里也加 `this.stopHeartbeat();`。

- [ ] **Step 4: 运行，确认通过**

Run: `bun run test`
Expected: 全部通过（原有 115 + 新增 3 = 118 pass, 0 fail）

- [ ] **Step 5: Commit**

```bash
git add packages/protocol/src/messages.ts packages/protocol/src/relay-client.ts packages/relay/src/server.ts packages/protocol/test/relay-client.test.ts packages/relay/test/relay.test.ts
git commit -m "feat: app-level ping/pong heartbeat between clients and relay"
```

---

### Task 2: agent — 拒绝配对时回复 pair_rejected

**Files:**
- Modify: `packages/agent/src/pair.ts`
- Test: `packages/agent/test/e2e.test.ts`

- [ ] **Step 1: 写失败的测试**

在 `packages/agent/test/e2e.test.ts` 里找到测试 confirm 返回 false 的那条配对用例，在其断言末尾追加：
```ts
  const rej = await p.waitFor((m) => m.msg.t === "error");
  expect(rej.msg).toMatchObject({ t: "error", code: "pair_rejected" });
```
（变量名按该用例里实际的 PhoneSim 变量调整。如果该用例原本断言"手机什么都没收到"（例如 `expectSilence(() => true)` 或 `inbox` 为空），改成只断言没有 `pair_ok`：`expect(p.inbox.some((m) => m.msg.t === "pair_ok")).toBe(false)`。）

- [ ] **Step 2: 运行，确认失败**

Run: `bun run test packages/agent/test/e2e.test.ts`
Expected: 该用例失败，提示 `waitFor timed out`

- [ ] **Step 3: 实现**

`packages/agent/src/pair.ts` 中，把
```ts
            if (!(await (opts.confirm ?? (async () => true))({ id: from, name }))) throw new Error("pairing rejected on this computer");
```
改为
```ts
            if (!(await (opts.confirm ?? (async () => true))({ id: from, name }))) {
              const rejected: AgentToPhone = { t: "error", code: "pair_rejected", message: "pairing was rejected on the computer" };
              relay.send(from, crypto.seal(from, rejected));
              throw new Error("pairing rejected on this computer");
            }
```
并把 catch 分支改成先等消息发出去再关闭：
```ts
          } catch (e) {
            setTimeout(() => relay.stop(), 200); // let a pair_rejected reply flush
            return reject(e);
          }
```

- [ ] **Step 4: 运行，确认通过**

Run: `bun run test`
Expected: 0 fail

- [ ] **Step 5: Commit**

```bash
git add packages/agent/src/pair.ts packages/agent/test/e2e.test.ts
git commit -m "feat(agent): tell the phone when pairing is rejected on the computer"
```

---

### Task 3: relay — 静态资源安全头与缓存头

**Files:**
- Modify: `packages/relay/src/server.ts`（`serveStatic`）
- Test: `packages/relay/test/relay.test.ts`

- [ ] **Step 1: 写失败的测试**

在 `packages/relay/test/relay.test.ts` 末尾追加（`relay()`、`mkdtempSync`、`writeFileSync`、`join`、`tmpdir` 已在文件里导入；`mkdirSync` 若未导入，从 `node:fs` 补上）：
```ts
test("static responses carry security and cache headers", async () => {
  const dir = mkdtempSync(join(tmpdir(), "harelay-hdr-"));
  writeFileSync(join(dir, "index.html"), "INDEX");
  writeFileSync(join(dir, "a.txt"), "A");
  mkdirSync(join(dir, "assets"));
  writeFileSync(join(dir, "assets", "app-123.js"), "JS");
  const r = relay({ staticDir: dir });
  const http = `http://127.0.0.1:${r.port}`;

  const a = await fetch(`${http}/a.txt`);
  expect(a.headers.get("x-content-type-options")).toBe("nosniff");
  expect(a.headers.get("content-security-policy")).toContain("default-src 'self'");
  expect(a.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  expect(a.headers.get("cache-control")).toBe("no-cache");
  expect(a.headers.get("content-type")).toContain("text/plain");

  const js = await fetch(`${http}/assets/app-123.js`);
  expect(js.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
  expect(js.headers.get("content-type")).toContain("javascript");

  const spa = await fetch(`${http}/m/whatever`);
  expect(await spa.text()).toBe("INDEX");
  expect(spa.headers.get("cache-control")).toBe("no-cache");
  expect(spa.headers.get("content-type")).toContain("text/html");
  expect(spa.headers.get("x-content-type-options")).toBe("nosniff");
});
```

- [ ] **Step 2: 运行，确认失败**

Run: `bun run test packages/relay/test/relay.test.ts`
Expected: 新用例失败（`x-content-type-options` 为 null）

- [ ] **Step 3: 实现**

在 `packages/relay/src/server.ts` 的 `serveStatic` 上方加：
```ts
const SECURITY_HEADERS: Record<string, string> = {
  "Content-Security-Policy":
    "default-src 'self'; connect-src 'self' ws: wss:; style-src 'self' 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};

/** Hashed build output under /assets/ never changes; everything else must revalidate. */
function staticResponse(body: Blob | string, pathname: string, status = 200): Response {
  const headers = new Headers(SECURITY_HEADERS);
  headers.set("Cache-Control", pathname.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-cache");
  if (body instanceof Blob && body.type) headers.set("Content-Type", body.type);
  return new Response(body, { status, headers });
}
```
然后把 `serveStatic` 里的返回值全部换成 `staticResponse`：
```ts
async function serveStatic(root: string | null, pathname: string): Promise<Response> {
  if (!root) return staticResponse("not found", pathname, 404);
  let rel: string;
  try { rel = decodeURIComponent(pathname); } catch { return staticResponse("bad path", pathname, 400); }
  if (rel.includes("\0")) return staticResponse("bad path", pathname, 400);
  const p = resolve(join(root, rel));
  if (p.startsWith(root + sep)) {
    try {
      const f = Bun.file(p);
      if (await f.exists()) return staticResponse(f, pathname);
    } catch { /* e.g. ENAMETOOLONG: fall through to the index fallback */ }
  }
  const index = Bun.file(join(root, "index.html")); // SPA fallback (also catches traversal attempts)
  return (await index.exists()) ? staticResponse(index, "/index.html") : staticResponse("not found", pathname, 404);
}
```

- [ ] **Step 4: 运行，确认通过**

Run: `bun run test`
Expected: 0 fail（原有的静态文件测试也要继续通过）

- [ ] **Step 5: Commit**

```bash
git add packages/relay/src/server.ts packages/relay/test/relay.test.ts
git commit -m "feat(relay): CSP, nosniff and cache headers on static responses"
```

---

### Task 4: web — 脚手架

**Files:**
- Create: `packages/web/package.json`, `packages/web/tsconfig.json`, `packages/web/vite.config.ts`, `packages/web/index.html`, `packages/web/public/manifest.webmanifest`, `packages/web/public/icon.svg`, `packages/web/src/main.tsx`（占位）
- Modify: `tsconfig.json`, `package.json`, `.gitignore`

- [ ] **Step 1: 写配置**

`packages/web/package.json`：
```json
{
  "name": "@harelay/web",
  "private": true,
  "type": "module",
  "scripts": {
    "dev": "vite",
    "build": "vite build"
  },
  "dependencies": {
    "@harelay/protocol": "workspace:*",
    "@preact/signals": "^2.11.4",
    "@preact/signals-core": "^1.14.5",
    "preact": "^11.3.0"
  },
  "devDependencies": {
    "@harelay/agent": "workspace:*",
    "@harelay/relay": "workspace:*",
    "@preact/preset-vite": "^2.10.6",
    "vite": "^8.4.2"
  }
}
```

`packages/web/tsconfig.json`（UI 代码用 DOM 类型；`src/lib` 与测试由根 tsconfig 用 bun 类型再检查一遍）：
```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "ESNext",
    "moduleResolution": "bundler",
    "strict": true,
    "skipLibCheck": true,
    "noEmit": true,
    "jsx": "react-jsx",
    "jsxImportSource": "preact",
    "lib": ["ES2022", "DOM", "DOM.Iterable"],
    "types": ["vite/client"]
  },
  "include": ["src"]
}
```

`packages/web/vite.config.ts`：
```ts
import { defineConfig } from "vite";
import preact from "@preact/preset-vite";

export default defineConfig({
  plugins: [preact()],
  build: { target: "es2022", outDir: "dist", emptyOutDir: true },
  server: { host: "127.0.0.1", port: 5173, strictPort: true },
  preview: { host: "127.0.0.1", port: 4173, strictPort: true },
});
```

`packages/web/index.html`：
```html
<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
    <meta name="theme-color" content="#0f1216" />
    <link rel="manifest" href="/manifest.webmanifest" />
    <link rel="icon" href="/icon.svg" type="image/svg+xml" />
    <title>harelay</title>
  </head>
  <body>
    <div id="app"></div>
    <script type="module" src="/src/main.tsx"></script>
  </body>
</html>
```

`packages/web/public/manifest.webmanifest`：
```json
{
  "name": "harelay",
  "short_name": "harelay",
  "start_url": "/",
  "display": "standalone",
  "background_color": "#0f1216",
  "theme_color": "#0f1216",
  "icons": [{ "src": "/icon.svg", "sizes": "any", "type": "image/svg+xml" }]
}
```

`packages/web/public/icon.svg`：
```svg
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#0f1216"/><path d="M14 40l12-16 10 12 6-8 8 12" fill="none" stroke="#6ee7b7" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/></svg>
```

`packages/web/src/main.tsx`（Task 9 会替换）：
```tsx
import { render } from "preact";

render(<p>harelay</p>, document.getElementById("app")!);
```

- [ ] **Step 2: 改根配置**

`tsconfig.json` 的 `include` 改为：
```json
  "include": ["packages/*/src", "packages/*/test"],
  "exclude": ["packages/web/src/ui", "packages/web/src/app.ts", "packages/web/src/router.ts", "packages/web/src/main.tsx", "packages/web/vite.config.ts"]
```
（根配置用 bun 类型检查 `packages/web/src/lib` 和 `packages/web/test`；DOM 相关文件由 `packages/web/tsconfig.json` 检查。）

根 `package.json` 的 `scripts` 改为：
```json
    "test": "NO_PROXY=127.0.0.1,localhost no_proxy=127.0.0.1,localhost bun test",
    "typecheck": "tsc --noEmit -p . && tsc --noEmit -p packages/web",
    "relay": "bun packages/relay/src/main.ts",
    "agent": "bun packages/agent/src/cli.ts",
    "dev": "bun scripts/dev.ts",
    "serve": "bun run --cwd packages/web build && STATIC_DIR=packages/web/dist PORT=${PORT:-8799} bun packages/relay/src/main.ts"
```

新建 `scripts/dev.ts`：
```ts
// Runs the relay (127.0.0.1:8799) and the Vite dev server (127.0.0.1:5173) together.
const port = process.env.PORT ?? "8799";
const procs = [
  Bun.spawn(["bun", "packages/relay/src/main.ts"], { env: { ...process.env, PORT: port }, stdout: "inherit", stderr: "inherit" }),
  Bun.spawn(["bun", "run", "dev"], { cwd: "packages/web", stdout: "inherit", stderr: "inherit" }),
];
console.log(`relay ws://127.0.0.1:${port}/ws  ·  web http://127.0.0.1:5173`);
console.log(`pair with: bun run agent pair --web http://127.0.0.1:5173`);
const stop = () => { for (const p of procs) p.kill(); process.exit(0); };
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
await Promise.race(procs.map((p) => p.exited));
stop();
```
并在根 `tsconfig.json` 的 `include` 里追加 `"scripts"`。

`.gitignore` 追加 `.playwright-mcp/`（浏览器走查工具的输出目录）；`dist/` 规则已覆盖 `packages/web/dist/`。

- [ ] **Step 3: 安装并验证构建**

Run: `bun install`（镜像源较慢，可能要几分钟）
Run: `bun run --cwd packages/web build`
Expected: 输出 `dist/index.html` 和 `dist/assets/*.js`，没有报错
Run: `bun run typecheck`
Expected: 退出码 0

- [ ] **Step 4: Commit**

```bash
git add packages/web package.json tsconfig.json .gitignore scripts/dev.ts bun.lock
git commit -m "chore(web): scaffold Preact + Vite PWA package"
```

---

### Task 5: web — storage

**Files:**
- Create: `packages/web/src/lib/storage.ts`
- Test: `packages/web/test/storage.test.ts`

- [ ] **Step 1: 写失败的测试**

`packages/web/test/storage.test.ts`：
```ts
import { expect, test } from "bun:test";
import { deviceIdOf, ready } from "@harelay/protocol";
import { loadAgents, loadOrCreateIdentity, memoryKV, removeAgent, saveAgent } from "../src/lib/storage";

await ready;

test("identity is created once and then reused", () => {
  const kv = memoryKV();
  const a = loadOrCreateIdentity(kv);
  const b = loadOrCreateIdentity(kv);
  expect(deviceIdOf(b)).toBe(deviceIdOf(a));
});

test("corrupted identity is replaced instead of crashing", () => {
  const kv = memoryKV();
  kv.setItem("harelay.identity", "{not json");
  expect(deviceIdOf(loadOrCreateIdentity(kv))).toHaveLength(43);
});

test("agents: save, replace by id, remove, and ignore garbage", () => {
  const kv = memoryKV();
  expect(loadAgents(kv)).toEqual([]);
  saveAgent(kv, { id: "a", name: "box", relay: "ws://r/ws", pairedAt: 1 });
  saveAgent(kv, { id: "a", name: "box2", relay: "ws://r/ws", pairedAt: 2 });
  saveAgent(kv, { id: "b", name: "other", relay: "ws://r/ws", pairedAt: 3 });
  expect(loadAgents(kv).map((a) => a.name)).toEqual(["box2", "other"]);
  removeAgent(kv, "a");
  expect(loadAgents(kv).map((a) => a.id)).toEqual(["b"]);
  kv.setItem("harelay.agents", JSON.stringify([{ id: 5 }, { id: "c", name: "ok", relay: "ws://r/ws", pairedAt: 1 }]));
  expect(loadAgents(kv).map((a) => a.id)).toEqual(["c"]);
  kv.setItem("harelay.agents", "nope");
  expect(loadAgents(kv)).toEqual([]);
});
```

- [ ] **Step 2: 运行，确认失败**

Run: `bun run test packages/web/test/storage.test.ts`
Expected: FAIL，提示 `Cannot find module '../src/lib/storage'`

- [ ] **Step 3: 实现**

`packages/web/src/lib/storage.ts`：
```ts
import { generateIdentity, identityFromJson, identityToJson, type DeviceId, type Identity } from "@harelay/protocol";

/** The subset of Web Storage we use; localStorage in the browser, memoryKV() in tests. */
export interface KV {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface SavedAgent { id: DeviceId; name: string; relay: string; pairedAt: number }

const ID_KEY = "harelay.identity";
const AGENTS_KEY = "harelay.agents";

/** A corrupted identity is replaced (pairings must be redone) rather than bricking the app. */
export function loadOrCreateIdentity(kv: KV): Identity {
  const raw = kv.getItem(ID_KEY);
  if (raw) {
    try { return identityFromJson(JSON.parse(raw)); } catch { /* fall through */ }
  }
  const id = generateIdentity();
  kv.setItem(ID_KEY, JSON.stringify(identityToJson(id)));
  return id;
}

const isSavedAgent = (a: any): a is SavedAgent =>
  !!a && typeof a.id === "string" && typeof a.name === "string" && typeof a.relay === "string" && typeof a.pairedAt === "number";

export function loadAgents(kv: KV): SavedAgent[] {
  try {
    const list = JSON.parse(kv.getItem(AGENTS_KEY) ?? "[]");
    return Array.isArray(list) ? list.filter(isSavedAgent) : [];
  } catch {
    return [];
  }
}

export function saveAgent(kv: KV, a: SavedAgent): void {
  kv.setItem(AGENTS_KEY, JSON.stringify([...loadAgents(kv).filter((x) => x.id !== a.id), a]));
}

export function removeAgent(kv: KV, id: DeviceId): void {
  kv.setItem(AGENTS_KEY, JSON.stringify(loadAgents(kv).filter((x) => x.id !== id)));
}

export function memoryKV(): KV {
  const m = new Map<string, string>();
  return {
    getItem: (k) => m.get(k) ?? null,
    setItem: (k, v) => { m.set(k, v); },
    removeItem: (k) => { m.delete(k); },
  };
}
```

注意 `saveAgent` 替换同 id 时会把它移到列表末尾；测试里 `["box2", "other"]` 的顺序依赖这一点（先保存 a，再替换 a，再保存 b）。

- [ ] **Step 4: 运行，确认通过**

Run: `bun run test packages/web/test/storage.test.ts`
Expected: 3 pass

- [ ] **Step 5: Commit**

```bash
git add packages/web/src/lib/storage.ts packages/web/test/storage.test.ts
git commit -m "feat(web): local storage for identity and paired agents"
```

---

### Task 6: web — transcript

**Files:**
- Create: `packages/web/src/lib/transcript.ts`
- Test: `packages/web/test/transcript.test.ts`

- [ ] **Step 1: 写失败的测试**

`packages/web/test/transcript.test.ts`：
```ts
import { expect, test } from "bun:test";
import type { HarnessEvent } from "@harelay/protocol";
import { buildTranscript, formatInput, isTruncatedInput } from "../src/lib/transcript";

const seq = (evs: HarnessEvent[]) => evs.map((ev, i) => ({ seq: i + 1, ev }));

test("user text, streamed deltas and the final text block merge into one assistant item", () => {
  const items = buildTranscript(seq([
    { k: "user_text", text: "hi" },
    { k: "session_state", state: "running" },
    { k: "text_delta", text: "echo: " },
    { k: "text_delta", text: "hi" },
    { k: "text", text: "echo: hi" },
    { k: "turn_end", status: "completed" },
    { k: "session_state", state: "idle" },
  ]));
  expect(items.map((i) => i.kind)).toEqual(["user", "assistant"]);
  expect(items[1]).toMatchObject({ kind: "assistant", text: "echo: hi" });
});

test("a text block without deltas is its own item; deltas after a tool start a new item", () => {
  const items = buildTranscript(seq([
    { k: "text", text: "one" },
    { k: "tool_call", callId: "c1", tool: "Bash", input: { command: "ls" } },
    { k: "tool_result", callId: "c1", ok: true, output: "a\nb" },
    { k: "text_delta", text: "two" },
  ]));
  expect(items.map((i) => i.kind)).toEqual(["assistant", "tool", "assistant"]);
  expect(items[1]).toMatchObject({ tool: "Bash", result: { ok: true, output: "a\nb" } });
  expect(items[2]).toMatchObject({ text: "two" });
});

test("approval lifecycle: pending, resolved, expired by turn_end or death", () => {
  const items = buildTranscript(seq([
    { k: "approval_request", approvalId: "a1", tool: "Bash", input: { command: "rm" } },
    { k: "approval_resolved", approvalId: "a1", decision: "deny" },
    { k: "approval_request", approvalId: "a2", tool: "Bash", input: {} },
    { k: "turn_end", status: "interrupted" },
    { k: "approval_request", approvalId: "a3", tool: "Bash", input: {} },
    { k: "session_state", state: "dead" },
  ]));
  const approvals = items.filter((i) => i.kind === "approval");
  expect(approvals.map((a) => (a as any).status)).toEqual(["deny", "expired", "expired"]);
  const notices = items.filter((i) => i.kind === "notice").map((n) => (n as any).text);
  expect(notices).toEqual(["已中断", "会话已结束，可以续接"]);
});

test("failed turns and errors become error notices", () => {
  const items = buildTranscript(seq([
    { k: "turn_end", status: "failed", error: "boom" },
    { k: "error", message: "pipe closed" },
  ]));
  expect(items).toMatchObject([
    { kind: "notice", tone: "error", text: "本轮失败：boom" },
    { kind: "notice", tone: "error", text: "pipe closed" },
  ]);
});

test("item keys are unique and stable per seq", () => {
  const items = buildTranscript(seq([{ k: "user_text", text: "a" }, { k: "user_text", text: "b" }]));
  expect(items.map((i) => i.key)).toEqual(["1", "2"]);
});

test("input helpers", () => {
  expect(isTruncatedInput({ truncated: true, preview: "{..." })).toBe(true);
  expect(isTruncatedInput({ command: "ls" })).toBe(false);
  expect(formatInput({ truncated: true, preview: "{\"a\":1" })).toBe("{\"a\":1…");
  expect(formatInput({ command: "ls" })).toBe('{\n  "command": "ls"\n}');
  expect(formatInput(undefined)).toBe("");
});
```

- [ ] **Step 2: 运行，确认失败**

Run: `bun run test packages/web/test/transcript.test.ts`
Expected: FAIL，提示找不到模块

- [ ] **Step 3: 实现**

`packages/web/src/lib/transcript.ts`：
```ts
import type { Decision, SeqEvent } from "@harelay/protocol";

export type ApprovalStatus = "pending" | Decision | "expired";

export type Item =
  | { kind: "user"; key: string; text: string }
  | { kind: "assistant"; key: string; text: string }
  | { kind: "tool"; key: string; callId: string; tool: string; input: unknown; result?: { ok: boolean; output: string } }
  | { kind: "approval"; key: string; approvalId: string; tool: string; input: unknown; reason?: string; status: ApprovalStatus }
  | { kind: "notice"; key: string; tone: "info" | "error"; text: string };

type Assistant = Extract<Item, { kind: "assistant" }>;
type Tool = Extract<Item, { kind: "tool" }>;
type Approval = Extract<Item, { kind: "approval" }>;

/** Folds the raw event stream into display items. Pure; call it again whenever events change. */
export function buildTranscript(events: SeqEvent[]): Item[] {
  const items: Item[] = [];
  const tools = new Map<string, Tool>();
  const approvals = new Map<string, Approval>();
  let streaming: Assistant | null = null; // assistant block being built from deltas
  const expirePending = () => {
    for (const a of approvals.values()) if (a.status === "pending") a.status = "expired";
  };

  for (const { seq, ev } of events) {
    const key = String(seq);
    switch (ev.k) {
      case "user_text":
        streaming = null;
        items.push({ kind: "user", key, text: ev.text });
        break;
      case "text_delta":
        if (!streaming) {
          streaming = { kind: "assistant", key, text: "" };
          items.push(streaming);
        }
        streaming.text += ev.text;
        break;
      case "text":
        // a full block after streamed deltas replaces them; otherwise it is a new block
        if (streaming) streaming.text = ev.text;
        else items.push({ kind: "assistant", key, text: ev.text });
        streaming = null;
        break;
      case "tool_call": {
        streaming = null;
        const t: Tool = { kind: "tool", key, callId: ev.callId, tool: ev.tool, input: ev.input };
        tools.set(ev.callId, t);
        items.push(t);
        break;
      }
      case "tool_result": {
        const t = tools.get(ev.callId);
        const result = { ok: ev.ok, output: ev.output };
        if (t) t.result = result;
        else items.push({ kind: "tool", key, callId: ev.callId, tool: "工具", input: undefined, result });
        break;
      }
      case "approval_request": {
        streaming = null;
        const a: Approval = { kind: "approval", key, approvalId: ev.approvalId, tool: ev.tool, input: ev.input, reason: ev.reason, status: "pending" };
        approvals.set(ev.approvalId, a);
        items.push(a);
        break;
      }
      case "approval_resolved": {
        const a = approvals.get(ev.approvalId);
        if (a) a.status = ev.decision;
        break;
      }
      case "turn_end":
        streaming = null;
        expirePending();
        if (ev.status === "interrupted") items.push({ kind: "notice", key, tone: "info", text: "已中断" });
        else if (ev.status === "failed") items.push({ kind: "notice", key, tone: "error", text: `本轮失败：${ev.error ?? "未知错误"}` });
        break;
      case "session_state":
        if (ev.state === "dead") {
          streaming = null;
          expirePending();
          items.push({ kind: "notice", key, tone: "error", text: "会话已结束，可以续接" });
        }
        break;
      case "error":
        items.push({ kind: "notice", key, tone: "error", text: ev.message });
        break;
    }
  }
  return items;
}

/** The agent replaces oversized inputs with {truncated, preview}; the UI must say so before approval. */
export function isTruncatedInput(input: unknown): input is { truncated: true; preview: string } {
  return !!input && typeof input === "object" && (input as { truncated?: unknown }).truncated === true;
}

export function formatInput(input: unknown): string {
  if (input === undefined) return "";
  if (isTruncatedInput(input)) return `${input.preview}…`;
  try { return JSON.stringify(input, null, 2); } catch { return String(input); }
}
```

- [ ] **Step 4: 运行，确认通过**

Run: `bun run test packages/web/test/transcript.test.ts`
Expected: 6 pass

- [ ] **Step 5: Commit**

```bash
git add packages/web/src/lib/transcript.ts packages/web/test/transcript.test.ts
git commit -m "feat(web): fold harness events into display items"
```

---

### Task 7: web — store

**Files:**
- Create: `packages/web/src/lib/store.ts`
- Test: `packages/web/test/store.test.ts`

- [ ] **Step 1: 写失败的测试**

`packages/web/test/store.test.ts`：
```ts
import { expect, test } from "bun:test";
import type { AgentToPhone, HarnessEvent } from "@harelay/protocol";
import { createStore, sessionKey } from "../src/lib/store";

const agent = { id: "A", name: "box", relay: "ws://r/ws", pairedAt: 1 };
const ev = (sid: string, seq: number, e: HarnessEvent): Extract<AgentToPhone, { t: "event" }> => ({ t: "event", sid, seq, ev: e });
const info = (live: { sid: string; state: "idle" | "running" | "waiting_approval" | "dead"; resumeId?: string }[]): Extract<AgentToPhone, { t: "agent_info" }> => ({
  t: "agent_info", reqId: "r", agentName: "box-renamed", harnesses: ["fake"],
  liveSessions: live.map((l) => ({ harness: "fake", cwd: "/tmp", ...l })),
});

function setup() {
  const s = createStore();
  s.addAgent(agent);
  return s;
}

test("agent_info updates the agent and creates sessions it lists", () => {
  const s = setup();
  s.applyAgentInfo("A", info([{ sid: "s1", state: "idle", resumeId: "R1" }]));
  expect(s.agents.value.A).toMatchObject({ name: "box-renamed", harnesses: ["fake"], reachable: true });
  expect(s.sessions.value[sessionKey("A", "s1")]).toMatchObject({ state: "idle", resumeId: "R1", lastSeq: 0, events: [] });
});

test("sessions the agent no longer lists are marked dead", () => {
  const s = setup();
  s.applyAgentInfo("A", info([{ sid: "s1", state: "idle" }]));
  s.applyAgentInfo("A", info([]));
  expect(s.sessions.value[sessionKey("A", "s1")].state).toBe("dead");
});

test("events apply in order; duplicates ignored; gaps reported", () => {
  const s = setup();
  s.applyAgentInfo("A", info([{ sid: "s1", state: "idle" }]));
  expect(s.applyEvent("A", ev("s1", 1, { k: "session_state", state: "running" }))).toBe("ok");
  expect(s.applyEvent("A", ev("s1", 1, { k: "session_state", state: "running" }))).toBe("dup");
  expect(s.applyEvent("A", ev("s1", 3, { k: "text", text: "x" }))).toBe("gap");
  expect(s.applyEvent("A", ev("nope", 1, { k: "text", text: "x" }))).toBe("unknown");
  const sv = s.sessions.value[sessionKey("A", "s1")];
  expect(sv.lastSeq).toBe(1);
  expect(sv.state).toBe("running");
});

test("pending approvals follow requests, resolutions, turn_end and death", () => {
  const s = setup();
  s.applyAgentInfo("A", info([{ sid: "s1", state: "idle" }]));
  const k = sessionKey("A", "s1");
  s.applyEvent("A", ev("s1", 1, { k: "approval_request", approvalId: "a1", tool: "Bash", input: {} }));
  s.applyEvent("A", ev("s1", 2, { k: "approval_request", approvalId: "a2", tool: "Bash", input: {} }));
  expect(s.sessions.value[k].pending.map((p) => p.approvalId)).toEqual(["a1", "a2"]);
  s.applyEvent("A", ev("s1", 3, { k: "approval_resolved", approvalId: "a1", decision: "allow" }));
  expect(s.sessions.value[k].pending.map((p) => p.approvalId)).toEqual(["a2"]);
  s.applyEvent("A", ev("s1", 4, { k: "turn_end", status: "completed" }));
  expect(s.sessions.value[k].pending).toEqual([]);
  s.applyEvent("A", ev("s1", 5, { k: "approval_request", approvalId: "a3", tool: "Bash", input: {} }));
  s.applyEvent("A", ev("s1", 6, { k: "session_state", state: "dead" }));
  expect(s.sessions.value[k]).toMatchObject({ pending: [], state: "dead" });
});

test("sync appends after lastSeq, or replaces everything when truncated", () => {
  const s = setup();
  s.applyAgentInfo("A", info([{ sid: "s1", state: "idle" }]));
  const k = sessionKey("A", "s1");
  s.applyEvent("A", ev("s1", 1, { k: "user_text", text: "a" }));
  s.applySync("A", {
    t: "sync_reply", reqId: "r", sid: "s1", truncated: false, pendingApprovals: [],
    events: [{ seq: 1, ev: { k: "user_text", text: "a" } }, { seq: 2, ev: { k: "session_state", state: "running" } }],
  });
  expect(s.sessions.value[k]).toMatchObject({ lastSeq: 2, state: "running" });
  expect(s.sessions.value[k].events.map((e) => e.seq)).toEqual([1, 2]);
  s.applySync("A", {
    t: "sync_reply", reqId: "r", sid: "s1", truncated: true,
    pendingApprovals: [{ approvalId: "p", tool: "Bash", input: {} }],
    events: [{ seq: 50, ev: { k: "text", text: "late" } }],
  });
  expect(s.sessions.value[k].events.map((e) => e.seq)).toEqual([50]);
  expect(s.sessions.value[k]).toMatchObject({ lastSeq: 50, pending: [{ approvalId: "p" }] });
});

test("relay status fans out to its agents; removeAgent drops its sessions", () => {
  const s = setup();
  s.addAgent({ id: "B", name: "b", relay: "ws://other/ws", pairedAt: 1 });
  s.applyAgentInfo("A", info([{ sid: "s1", state: "idle" }]));
  s.setRelayStatus("ws://r/ws", "online");
  expect(s.agents.value.A.relayStatus).toBe("online");
  expect(s.agents.value.B.relayStatus).toBe("offline");
  s.setRelayStatus("ws://r/ws", "offline");
  expect(s.agents.value.A.reachable).toBe(false);
  s.removeAgent("A");
  expect(s.agents.value.A).toBeUndefined();
  expect(s.sessions.value[sessionKey("A", "s1")]).toBeUndefined();
});

test("events are capped per session", () => {
  const s = setup();
  s.applyAgentInfo("A", info([{ sid: "s1", state: "idle" }]));
  for (let i = 1; i <= 3005; i++) s.applyEvent("A", ev("s1", i, { k: "text", text: String(i) }));
  const sv = s.sessions.value[sessionKey("A", "s1")];
  expect(sv.events).toHaveLength(3000);
  expect(sv.events[0].seq).toBe(6);
  expect(sv.lastSeq).toBe(3005);
});
```

- [ ] **Step 2: 运行，确认失败**

Run: `bun run test packages/web/test/store.test.ts`
Expected: FAIL，提示找不到模块

- [ ] **Step 3: 实现**

`packages/web/src/lib/store.ts`：
```ts
import { signal } from "@preact/signals-core";
import type {
  AgentToPhone, DeviceId, LiveSession, PendingApproval, RelayStatus, SeqEvent, SessionInfo, SessionState,
} from "@harelay/protocol";
import type { SavedAgent } from "./storage";

export interface AgentView extends SavedAgent {
  relayStatus: RelayStatus;
  /** The agent answered recently (relay online is not enough: the computer may be off). */
  reachable: boolean;
  harnesses: string[];
  live: LiveSession[];
  projects: { path: string; lastUsed?: number }[];
  history: Record<string, SessionInfo[]>;
}

export interface SessionView {
  agentId: DeviceId;
  sid: string;
  harness: string;
  cwd: string;
  state: SessionState;
  resumeId?: string;
  events: SeqEvent[];
  lastSeq: number;
  pending: PendingApproval[];
}

export const MAX_EVENTS = 3000;
export const sessionKey = (agentId: string, sid: string) => `${agentId}/${sid}`;

type AgentInfo = Extract<AgentToPhone, { t: "agent_info" }>;
type EventMsg = Extract<AgentToPhone, { t: "event" }>;
type SyncReply = Extract<AgentToPhone, { t: "sync_reply" }>;

function reduce(s: SessionView, evs: SeqEvent[]): SessionView {
  if (!evs.length) return s;
  let state = s.state;
  let pending = s.pending;
  for (const { ev } of evs) {
    if (ev.k === "session_state") state = ev.state;
    else if (ev.k === "approval_request") pending = [...pending, { approvalId: ev.approvalId, tool: ev.tool, input: ev.input, reason: ev.reason }];
    else if (ev.k === "approval_resolved") pending = pending.filter((p) => p.approvalId !== ev.approvalId);
    else if (ev.k === "turn_end") pending = [];
    if (state === "dead") pending = [];
  }
  return { ...s, state, pending, events: [...s.events, ...evs].slice(-MAX_EVENTS), lastSeq: evs[evs.length - 1].seq };
}

export function createStore() {
  const agents = signal<Record<string, AgentView>>({});
  const sessions = signal<Record<string, SessionView>>({});

  const patchAgent = (id: string, p: Partial<AgentView>) => {
    const a = agents.value[id];
    if (a) agents.value = { ...agents.value, [id]: { ...a, ...p } };
  };
  const putSession = (s: SessionView) => {
    sessions.value = { ...sessions.value, [sessionKey(s.agentId, s.sid)]: s };
  };

  return {
    agents,
    sessions,

    addAgent(a: SavedAgent) {
      if (agents.value[a.id]) return patchAgent(a.id, a);
      agents.value = {
        ...agents.value,
        [a.id]: { ...a, relayStatus: "offline", reachable: false, harnesses: [], live: [], projects: [], history: {} },
      };
    },

    removeAgent(id: DeviceId) {
      const { [id]: _gone, ...rest } = agents.value;
      agents.value = rest;
      sessions.value = Object.fromEntries(Object.entries(sessions.value).filter(([, s]) => s.agentId !== id));
    },

    setRelayStatus(relay: string, status: RelayStatus) {
      const next = { ...agents.value };
      for (const [id, a] of Object.entries(next)) {
        if (a.relay === relay) next[id] = { ...a, relayStatus: status, reachable: status === "online" ? a.reachable : false };
      }
      agents.value = next;
    },

    setReachable(id: DeviceId, reachable: boolean) {
      if (agents.value[id]?.reachable !== reachable) patchAgent(id, { reachable });
    },

    /** Creates the session view if missing and refreshes its metadata. */
    ensureSession(agentId: DeviceId, l: { sid: string; harness: string; cwd: string; state?: SessionState; resumeId?: string }) {
      const k = sessionKey(agentId, l.sid);
      const s = sessions.value[k];
      putSession({
        agentId, sid: l.sid, harness: l.harness, cwd: l.cwd,
        state: l.state ?? s?.state ?? "idle",
        resumeId: l.resumeId ?? s?.resumeId,
        events: s?.events ?? [], lastSeq: s?.lastSeq ?? 0, pending: s?.pending ?? [],
      });
    },

    applyAgentInfo(id: DeviceId, info: AgentInfo) {
      patchAgent(id, { name: info.agentName, harnesses: info.harnesses, live: info.liveSessions, reachable: true });
      for (const l of info.liveSessions) this.ensureSession(id, l);
      for (const s of Object.values(sessions.value)) {
        // the agent restarted or closed it: nothing more will arrive for this sid
        if (s.agentId === id && s.state !== "dead" && !info.liveSessions.some((l) => l.sid === s.sid)) {
          putSession({ ...s, state: "dead", pending: [] });
        }
      }
    },

    applyProjects(id: DeviceId, projects: AgentView["projects"]) {
      patchAgent(id, { projects });
    },

    applyHistory(id: DeviceId, harness: string, items: SessionInfo[]) {
      const a = agents.value[id];
      if (a) patchAgent(id, { history: { ...a.history, [harness]: items } });
    },

    forgetSession(agentId: DeviceId, sid: string) {
      const { [sessionKey(agentId, sid)]: _gone, ...rest } = sessions.value;
      sessions.value = rest;
    },

    /** "gap" means events were missed and the caller should sync; "unknown" means refresh first. */
    applyEvent(agentId: DeviceId, m: EventMsg): "ok" | "dup" | "gap" | "unknown" {
      const s = sessions.value[sessionKey(agentId, m.sid)];
      if (!s) return "unknown";
      if (m.seq <= s.lastSeq) return "dup";
      if (m.seq !== s.lastSeq + 1) return "gap";
      putSession(reduce(s, [{ seq: m.seq, ev: m.ev }]));
      return "ok";
    },

    applySync(agentId: DeviceId, r: SyncReply) {
      const s = sessions.value[sessionKey(agentId, r.sid)];
      if (!s) return;
      const base: SessionView = r.truncated ? { ...s, events: [], lastSeq: 0 } : s;
      const fresh = r.truncated ? r.events : r.events.filter((e) => e.seq > s.lastSeq);
      putSession({ ...reduce(base, fresh), pending: r.pendingApprovals });
    },
  };
}

export type Store = ReturnType<typeof createStore>;
```

注意：`applyAgentInfo` 里调用 `this.ensureSession`，所以调用方必须以 `store.applyAgentInfo(...)` 的方式调用（不要把方法解构出来单独调用）。

- [ ] **Step 4: 运行，确认通过**

Run: `bun run test packages/web/test/store.test.ts`
Expected: 7 pass

- [ ] **Step 5: Commit**

```bash
git add packages/web/src/lib/store.ts packages/web/test/store.test.ts
git commit -m "feat(web): signals store with ordered event folding and sync"
```

---

### Task 8: web — net（连接、请求、配对、同步）

**Files:**
- Create: `packages/web/src/lib/net.ts`
- Test: `packages/web/test/net.test.ts`

- [ ] **Step 1: 写失败的测试**

`packages/web/test/net.test.ts`：
```ts
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodePairFragment, generateIdentity, ready } from "@harelay/protocol";
import { createRelay } from "@harelay/relay";
import { Agent } from "@harelay/agent/src/agent";
import { FakeAdapter } from "@harelay/agent/src/adapters/fake";
import { runPairing } from "@harelay/agent/src/pair";
import { saveConfig, saveIdentity } from "@harelay/agent/src/store";
import { createStore, sessionKey, type Store } from "../src/lib/store";
import { Net, RequestError } from "../src/lib/net";

await ready;

let relay: ReturnType<typeof createRelay>;
const cleanup: (() => unknown)[] = [];
beforeAll(() => { relay = createRelay({ port: 0, authPerMinPerIp: 1000 }); });
afterAll(async () => {
  for (const f of cleanup.reverse()) await f();
  relay.stop();
});

function phone() {
  const store = createStore();
  const net = new Net(generateIdentity(), store, { requestTimeoutMs: 2000, heartbeatMs: 60_000, maxBackoffMs: 100 });
  net.start();
  cleanup.push(() => net.stop());
  return { store, net };
}

async function until(pred: () => boolean, ms = 3000) {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(10)) if (pred()) return;
  throw new Error("condition not met in time");
}

async function pairedAgent(nets: Net[], name: string, confirm?: () => Promise<boolean>) {
  const home = join(mkdtempSync(join(tmpdir(), "harelay-web-")), "home");
  saveIdentity(home, generateIdentity());
  saveConfig(home, { relay: relay.url, name, projects: [tmpdir()] });
  let agentId = "";
  for (const net of nets) {
    let gotUrl!: (u: string) => void;
    const url = new Promise<string>((r) => (gotUrl = r));
    const done = runPairing(home, { onUrl: gotUrl, confirm });
    done.catch(() => {}); // awaited below on success; on rejection net.pair throws first
    const payload = decodePairFragment(new URL(await url).hash)!;
    agentId = payload.agentId;
    const saved = await net.pair(payload, "test-phone");
    expect(saved).toMatchObject({ id: agentId, name, relay: relay.url });
    await done;
  }
  const agent = new Agent(home, [new FakeAdapter()], () => {});
  cleanup.push(() => agent.stop());
  await agent.start();
  return { agent, agentId };
}

const session = (store: Store, agentId: string, sid: string) => store.sessions.value[sessionKey(agentId, sid)];
const texts = (store: Store, agentId: string, sid: string) =>
  (session(store, agentId, sid)?.events ?? []).flatMap((e) => (e.ev.k === "text" ? [e.ev.text] : []));

test("pair, refresh, start a session, chat", async () => {
  const { store, net } = phone();
  const { agentId } = await pairedAgent([net], "box-1");
  await net.refresh(agentId);
  expect(store.agents.value[agentId]).toMatchObject({ name: "box-1", harnesses: ["fake"], reachable: true, relayStatus: "online" });
  const sid = await net.startSession(agentId, "fake", tmpdir());
  await net.send(agentId, sid, "hi");
  await until(() => texts(store, agentId, sid).includes("echo: hi") && session(store, agentId, sid).state === "idle");
});

test("projects and history load into the store", async () => {
  const { store, net } = phone();
  const { agentId } = await pairedAgent([net], "box-lists");
  await net.loadProjects(agentId);
  await net.loadHistory(agentId, "fake");
  expect(store.agents.value[agentId].projects).toEqual([{ path: tmpdir(), lastUsed: 1 }]);
  expect(store.agents.value[agentId].history.fake?.[0]?.id).toBe("fake-history-1");
});

test("approvals flow through the store", async () => {
  const { store, net } = phone();
  const { agentId } = await pairedAgent([net], "box-approve");
  const sid = await net.startSession(agentId, "fake", tmpdir());
  await net.send(agentId, sid, "approve ls");
  await until(() => session(store, agentId, sid).pending.length === 1);
  await net.approve(agentId, sid, session(store, agentId, sid).pending[0].approvalId, "allow");
  await until(() => session(store, agentId, sid).state === "idle");
  expect(session(store, agentId, sid).pending).toEqual([]);
  expect(session(store, agentId, sid).events.some((e) => e.ev.k === "tool_result" && e.ev.ok)).toBe(true);
});

test("errors from the agent reject with their code", async () => {
  const { net } = phone();
  const { agentId } = await pairedAgent([net], "box-errors");
  await expect(net.startSession(agentId, "fake", "/no/such/dir")).rejects.toMatchObject({ code: "bad_cwd" });
  await expect(net.send(agentId, "nope", "x")).rejects.toBeInstanceOf(RequestError);
});

test("a phone that was offline catches up on reconnect, including sessions started elsewhere", async () => {
  const p1 = phone();
  const p2 = phone();
  const { agentId } = await pairedAgent([p1.net, p2.net], "box-multi");
  const sid = await p1.net.startSession(agentId, "fake", tmpdir());
  p1.net.stop();
  await p2.net.refresh(agentId);
  await p2.net.send(agentId, sid, "while you were away");
  await until(() => texts(p2.store, agentId, sid).includes("echo: while you were away"));
  p1.net.start();
  await until(() => texts(p1.store, agentId, sid).includes("echo: while you were away"));
  // p2 never started this session itself; it learned it from agent_info and syncs it
  expect(session(p2.store, agentId, sid).harness).toBe("fake");
});

test("rejected pairing rejects with pair_rejected", async () => {
  const { net } = phone();
  await expect(pairedAgent([net], "box-reject", async () => false)).rejects.toMatchObject({ code: "pair_rejected" });
});

test("expired pair payload is refused locally", async () => {
  const { net } = phone();
  await expect(net.pair({ relay: relay.url, agentId: "x", token: "t", exp: Date.now() - 1 }, "p")).rejects.toMatchObject({ code: "bad_request" });
});

test("requests to an offline agent fail fast", async () => {
  const { net, store } = phone();
  const { agentId, agent } = await pairedAgent([net], "box-off");
  await agent.stop();
  await expect(net.refresh(agentId)).rejects.toMatchObject({ code: "offline" });
  expect(store.agents.value[agentId].reachable).toBe(false);
});
```

- [ ] **Step 2: 运行，确认失败**

Run: `bun run test packages/web/test/net.test.ts`
Expected: FAIL，提示 `Cannot find module '../src/lib/net'`

- [ ] **Step 3: 实现**

`packages/web/src/lib/net.ts`：
```ts
import {
  PeerCrypto, RelayClient, deviceIdOf,
  type AgentToPhone, type Decision, type DeviceId, type ErrorCode, type Identity, type PairPayload, type PhoneToAgent,
} from "@harelay/protocol";
import { sessionKey, type Store } from "./store";
import type { SavedAgent } from "./storage";

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
export type Req = DistributiveOmit<Extract<PhoneToAgent, { reqId: string }>, "reqId">;

export class RequestError extends Error {
  constructor(readonly code: ErrorCode | "timeout" | "offline", message: string) {
    super(message);
  }
}

interface Pending {
  agentId: DeviceId;
  resolve: (m: AgentToPhone) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface NetOptions { requestTimeoutMs?: number; heartbeatMs?: number; maxBackoffMs?: number }

/** One RelayClient per relay URL, one PeerCrypto for the phone; requests, events, pairing and resync. */
export class Net {
  readonly deviceId: DeviceId;
  private crypto: PeerCrypto;
  private relays = new Map<string, RelayClient>();
  private agentRelay = new Map<DeviceId, string>();
  private pending = new Map<string, Pending>();
  private pairWaiters = new Map<DeviceId, { resolve: (agentName: string) => void; reject: (e: Error) => void }>();
  private syncing = new Set<string>();
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private n = 0;

  constructor(private identity: Identity, private store: Store, private opts: NetOptions = {}) {
    this.deviceId = deviceIdOf(identity);
    this.crypto = new PeerCrypto(identity, "phone");
  }

  start() {
    this.running = true;
    for (const r of this.relays.values()) r.start();
    this.heartbeat = setInterval(() => {
      for (const id of this.agentRelay.keys()) this.refresh(id).catch(() => {});
    }, this.opts.heartbeatMs ?? 15_000); // implemented later as a serial round, see spec §7
  }

  stop() {
    this.running = false;
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
    for (const r of this.relays.values()) r.stop();
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new RequestError("offline", "已断开"));
      this.pending.delete(id);
    }
  }

  addAgent(a: SavedAgent) {
    this.store.addAgent(a);
    this.agentRelay.set(a.id, a.relay);
    this.relayFor(a.relay);
  }

  removeAgent(id: DeviceId) {
    const url = this.agentRelay.get(id);
    this.agentRelay.delete(id);
    this.store.removeAgent(id);
    if (url && ![...this.agentRelay.values()].includes(url)) {
      this.relays.get(url)?.stop();
      this.relays.delete(url);
    }
  }

  // ---- requests ----

  request(agentId: DeviceId, msg: Req, timeoutMs = this.opts.requestTimeoutMs ?? 15_000): Promise<AgentToPhone> {
    const url = this.agentRelay.get(agentId);
    if (!url) return Promise.reject(new RequestError("bad_request", "未知的电脑"));
    const relay = this.relayFor(url);
    const reqId = `q${++this.n}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(reqId);
        reject(new RequestError("timeout", "请求超时：请检查电脑是否在线，以及手机和电脑的时钟是否准确"));
      }, timeoutMs);
      this.pending.set(reqId, { agentId, resolve, reject, timer });
      if (!relay.send(agentId, this.crypto.seal(agentId, { ...msg, reqId } as PhoneToAgent))) {
        clearTimeout(timer);
        this.pending.delete(reqId);
        reject(new RequestError("offline", "还没有连上 relay"));
      }
    });
  }

  async refresh(agentId: DeviceId): Promise<void> {
    const r = await this.request(agentId, { t: "hello" });
    if (r.t === "agent_info") this.store.applyAgentInfo(agentId, r);
  }

  async loadProjects(agentId: DeviceId): Promise<void> {
    const r = await this.request(agentId, { t: "list_projects" });
    if (r.t === "projects") this.store.applyProjects(agentId, r.items);
  }

  async loadHistory(agentId: DeviceId, harness: string): Promise<void> {
    const r = await this.request(agentId, { t: "list_sessions", harness });
    if (r.t === "sessions") this.store.applyHistory(agentId, harness, r.items);
  }

  async startSession(agentId: DeviceId, harness: string, cwd: string, resumeId?: string): Promise<string> {
    const r = await this.request(agentId, { t: "start_session", harness, cwd, resumeId });
    if (r.t !== "session_started") throw new RequestError("internal", "意外的回复");
    this.store.ensureSession(agentId, { sid: r.sid, harness: r.harness, cwd: r.cwd, resumeId: r.resumeId });
    await this.sync(agentId, r.sid);
    return r.sid;
  }

  async send(agentId: DeviceId, sid: string, text: string) { await this.request(agentId, { t: "send", sid, text }); }
  async interrupt(agentId: DeviceId, sid: string) { await this.request(agentId, { t: "interrupt", sid }); }
  async approve(agentId: DeviceId, sid: string, approvalId: string, decision: Decision) {
    await this.request(agentId, { t: "approval_response", sid, approvalId, decision });
  }
  async closeSession(agentId: DeviceId, sid: string) {
    await this.request(agentId, { t: "close_session", sid });
    this.store.forgetSession(agentId, sid);
  }

  async sync(agentId: DeviceId, sid: string): Promise<void> {
    const k = sessionKey(agentId, sid);
    if (this.syncing.has(k)) return;
    this.syncing.add(k);
    try {
      const lastSeq = this.store.sessions.value[k]?.lastSeq ?? 0;
      const r = await this.request(agentId, { t: "sync", sid, lastSeq });
      if (r.t === "sync_reply") this.store.applySync(agentId, r);
    } finally {
      this.syncing.delete(k);
    }
  }

  // ---- pairing ----

  /** Sends pair_request and waits without a timeout (a human confirms on the computer). */
  async pair(p: PairPayload, phoneName: string, signal?: AbortSignal): Promise<SavedAgent> {
    if (Date.now() > p.exp) throw new RequestError("bad_request", "配对链接已过期，请在电脑上重新运行 harelay pair");
    const relay = this.relayFor(p.relay);
    const aborted = new Promise<never>((_, reject) => {
      signal?.addEventListener("abort", () => reject(new RequestError("bad_request", "已取消")), { once: true });
    });
    aborted.catch(() => {}); // only observed through the races below
    await Promise.race([relay.online(), aborted]);
    const agentName = await Promise.race([
      new Promise<string>((resolve, reject) => {
        this.pairWaiters.set(p.agentId, { resolve, reject });
        if (!relay.send(p.agentId, this.crypto.seal(p.agentId, { t: "pair_request", token: p.token, name: phoneName }))) {
          this.pairWaiters.delete(p.agentId);
          reject(new RequestError("offline", "还没有连上 relay"));
        }
      }),
      aborted,
    ]).finally(() => this.pairWaiters.delete(p.agentId));
    const saved: SavedAgent = { id: p.agentId, name: agentName, relay: p.relay, pairedAt: Date.now() };
    this.addAgent(saved);
    return saved;
  }

  // ---- inbound ----

  private relayFor(url: string): RelayClient {
    let r = this.relays.get(url);
    if (r) return r;
    r = new RelayClient({
      url,
      identity: this.identity,
      maxBackoffMs: this.opts.maxBackoffMs,
      onEnvelope: (from, box) => this.onEnvelope(from, box),
      onPeerOffline: (to) => this.onPeerOffline(to),
      onStatus: (s) => {
        this.store.setRelayStatus(url, s);
        if (s === "online") void this.resync(url);
      },
    });
    this.relays.set(url, r);
    if (this.running) r.start();
    return r;
  }

  /** After (re)connecting: hello every agent on this relay, then sync its sessions one at a time. */
  private async resync(url: string) {
    for (const [id, u] of this.agentRelay) {
      if (u !== url) continue;
      try { await this.refresh(id); } catch { continue; }
      for (const s of Object.values(this.store.sessions.value)) {
        if (s.agentId === id && s.state !== "dead") await this.sync(id, s.sid).catch(() => {});
      }
    }
  }

  private onPeerOffline(to: DeviceId) {
    this.store.setReachable(to, false);
    for (const [reqId, p] of this.pending) {
      if (p.agentId !== to) continue;
      clearTimeout(p.timer);
      this.pending.delete(reqId);
      p.reject(new RequestError("offline", "电脑不在线"));
    }
    this.pairWaiters.get(to)?.reject(new RequestError("offline", "电脑不在线，请确认 harelay pair 仍在运行"));
  }

  private onEnvelope(from: DeviceId, box: string) {
    if (!this.agentRelay.has(from) && !this.pairWaiters.has(from)) return; // only known agents
    const m = this.crypto.open<AgentToPhone>(from, box);
    if (!m || typeof m.t !== "string") return;

    if (m.t === "pair_ok" || (m.t === "error" && m.code === "pair_rejected")) {
      const w = this.pairWaiters.get(from);
      if (!w) return;
      if (m.t === "pair_ok") w.resolve(m.agentName);
      else w.reject(new RequestError("pair_rejected", "电脑上拒绝了这次配对"));
      return;
    }
    if (!this.agentRelay.has(from)) return;
    this.store.setReachable(from, true);

    if ("reqId" in m && typeof m.reqId === "string") {
      const p = this.pending.get(m.reqId);
      if (!p || p.agentId !== from) return;
      clearTimeout(p.timer);
      this.pending.delete(m.reqId);
      if (m.t === "error") p.reject(new RequestError(m.code, m.message));
      else p.resolve(m);
      return;
    }
    if (m.t === "event") {
      const r = this.store.applyEvent(from, m);
      if (r === "gap") this.sync(from, m.sid).catch(() => {});
      else if (r === "unknown") this.refresh(from).then(() => this.sync(from, m.sid)).catch(() => {});
    }
  }
}
```

说明：
- `error` 回复如果带了 reqId，会走 pending 分支并 reject；不带 reqId 的错误（比如 agent 拒绝了格式错误的请求）目前直接忽略。
- `pair()` 先 `addAgent` 再返回，调用方负责 `saveAgent(localStorage, saved)`。

- [ ] **Step 4: 运行，确认通过**

Run: `bun run test packages/web/test/net.test.ts`
Expected: 8 pass。如果"offline 后追上"用例偶发超时，检查 `resync` 是否在 `p1.net.start()` 之后被触发（onStatus online），不要靠加 sleep 解决。

- [ ] **Step 5: Commit**

```bash
git add packages/web/src/lib/net.ts packages/web/test/net.test.ts
git commit -m "feat(web): network layer with requests, pairing, events and resync"
```

---

### Task 9: web — 应用单例、路由、入口、样式

**Files:**
- Create: `packages/web/src/app.ts`, `packages/web/src/router.ts`, `packages/web/src/styles.css`
- Modify: `packages/web/src/main.tsx`

本任务和 Task 10 都是 DOM 代码，不写单元测试，用类型检查和构建验证，最后在 Task 11 用浏览器走查。

- [ ] **Step 1: 实现**

`packages/web/src/app.ts`：
```ts
import { signal } from "@preact/signals";
import { createStore } from "./lib/store";
import { Net, RequestError } from "./lib/net";
import { loadAgents, loadOrCreateIdentity, removeAgent as forgetAgent, saveAgent, type SavedAgent } from "./lib/storage";

export const store = createStore();
export const banner = signal<{ tone: "error" | "info"; text: string } | null>(null);

let net: Net;
export const getNet = () => net;

export function initApp() {
  net = new Net(loadOrCreateIdentity(localStorage), store);
  for (const a of loadAgents(localStorage)) net.addAgent(a);
  net.start();
}

export function rememberAgent(a: SavedAgent) { saveAgent(localStorage, a); }
export function deleteAgent(id: string) {
  net.removeAgent(id);
  forgetAgent(localStorage, id);
}

/** Runs an action and turns failures into the top banner. */
export async function run<T>(fn: () => Promise<T>): Promise<T | undefined> {
  try {
    return await fn();
  } catch (e) {
    banner.value = { tone: "error", text: e instanceof RequestError || e instanceof Error ? e.message : String(e) };
    return undefined;
  }
}

export const shortId = (id: string) => id.slice(0, 12);
```

`packages/web/src/router.ts`：
```ts
import { signal } from "@preact/signals";

export const path = signal(location.pathname);

export function navigate(to: string) {
  if (to !== location.pathname + location.hash) history.pushState(null, "", to);
  path.value = location.pathname;
}

addEventListener("popstate", () => { path.value = location.pathname; });

/** match("/s/:a/:b", "/s/x/y") -> { a: "x", b: "y" } */
export function match(pattern: string, p: string): Record<string, string> | null {
  const a = pattern.split("/"), b = p.split("/");
  if (a.length !== b.length) return null;
  const out: Record<string, string> = {};
  for (let i = 0; i < a.length; i++) {
    if (a[i].startsWith(":")) out[a[i].slice(1)] = decodeURIComponent(b[i]);
    else if (a[i] !== b[i]) return null;
  }
  return out;
}
```

`packages/web/src/main.tsx`：
```tsx
import { render } from "preact";
import { ready } from "@harelay/protocol";
import { initApp } from "./app";
import { App } from "./ui/App";
import "./styles.css";

await ready;
initApp();
render(<App />, document.getElementById("app")!);
```

`packages/web/src/styles.css`：
```css
:root {
  color-scheme: dark;
  --bg: #0f1216; --panel: #171b21; --line: #262c35; --text: #e6e9ee; --dim: #8b94a3;
  --accent: #6ee7b7; --warn: #fbbf24; --bad: #f87171; --radius: 12px;
  font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Noto Sans SC", system-ui, sans-serif;
  font-size: 16px; background: var(--bg); color: var(--text);
}
* { box-sizing: border-box; }
body { margin: 0; min-height: 100dvh; }
#app { max-width: 720px; margin: 0 auto; min-height: 100dvh; display: flex; flex-direction: column;
  padding: env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left); }
a { color: var(--accent); text-decoration: none; }
button { font: inherit; color: var(--bg); background: var(--accent); border: 0; border-radius: 10px; padding: 10px 14px; min-height: 44px; }
button.ghost { background: transparent; color: var(--text); border: 1px solid var(--line); }
button.danger { background: var(--bad); }
button:disabled { opacity: .4; }
input, textarea, select { font: inherit; color: var(--text); background: var(--panel); border: 1px solid var(--line);
  border-radius: 10px; padding: 10px 12px; width: 100%; }
textarea { resize: none; }
header.bar { position: sticky; top: 0; z-index: 2; display: flex; align-items: center; gap: 10px; padding: 12px 16px;
  background: color-mix(in srgb, var(--bg) 92%, transparent); border-bottom: 1px solid var(--line); backdrop-filter: blur(8px); }
header.bar h1 { font-size: 17px; margin: 0; flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
header.bar .back { font-size: 22px; padding: 0 4px; }
main { flex: 1; padding: 16px; display: flex; flex-direction: column; gap: 16px; }
.banner { margin: 8px 16px 0; padding: 10px 12px; border-radius: 10px; display: flex; gap: 8px; align-items: start; }
.banner.error { background: color-mix(in srgb, var(--bad) 18%, var(--panel)); }
.banner.info { background: var(--panel); }
.banner span { flex: 1; }
.card { background: var(--panel); border: 1px solid var(--line); border-radius: var(--radius); padding: 14px; }
.list { display: flex; flex-direction: column; gap: 8px; }
.row { display: flex; align-items: center; gap: 10px; padding: 12px 14px; background: var(--panel);
  border: 1px solid var(--line); border-radius: var(--radius); color: var(--text); }
.row .grow { flex: 1; min-width: 0; }
.row .title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sub { color: var(--dim); font-size: 13px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.section-title { color: var(--dim); font-size: 13px; margin: 4px 2px; }
.dot { width: 9px; height: 9px; border-radius: 50%; background: var(--dim); flex: none; }
.dot.on { background: var(--accent); } .dot.warn { background: var(--warn); } .dot.bad { background: var(--bad); }
.badge { font-size: 12px; padding: 2px 8px; border-radius: 999px; border: 1px solid var(--line); color: var(--dim); white-space: nowrap; }
.badge.warn { color: var(--warn); border-color: var(--warn); }
.badge.on { color: var(--accent); border-color: var(--accent); }
.badge.bad { color: var(--bad); border-color: var(--bad); }
.row.highlight { border-color: var(--warn); }
.empty { color: var(--dim); text-align: center; padding: 32px 8px; line-height: 1.7; }
.mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 13px; }
.kv { display: grid; grid-template-columns: auto 1fr; gap: 6px 12px; font-size: 14px; }
.kv dt { color: var(--dim); } .kv dd { margin: 0; overflow-wrap: anywhere; }
.actions { display: flex; gap: 8px; flex-wrap: wrap; }
.actions > * { flex: 1; }
.tabs { display: flex; gap: 6px; overflow-x: auto; }
.tabs button { flex: none; }
/* transcript */
.transcript { display: flex; flex-direction: column; gap: 10px; padding-bottom: 8px; }
.msg { max-width: 92%; padding: 10px 12px; border-radius: 14px; white-space: pre-wrap; overflow-wrap: anywhere; line-height: 1.5; }
.msg.user { align-self: flex-end; background: color-mix(in srgb, var(--accent) 22%, var(--panel)); }
.msg.assistant { align-self: flex-start; background: var(--panel); border: 1px solid var(--line); }
.notice { align-self: center; font-size: 13px; color: var(--dim); }
.notice.error { color: var(--bad); }
details.tool { background: var(--panel); border: 1px solid var(--line); border-radius: 10px; padding: 8px 12px; }
details.tool summary { cursor: pointer; display: flex; gap: 8px; align-items: center; }
details.tool pre { margin: 8px 0 0; max-height: 280px; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; }
.approval { border: 1px solid var(--warn); border-radius: var(--radius); padding: 12px; background: color-mix(in srgb, var(--warn) 8%, var(--panel)); display: flex; flex-direction: column; gap: 10px; }
.approval pre { margin: 0; max-height: 240px; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; }
.approval .truncated { color: var(--bad); font-weight: 600; }
.approval.done { border-color: var(--line); background: var(--panel); opacity: .75; }
.composer { position: sticky; bottom: 0; display: flex; gap: 8px; align-items: end; padding: 10px 16px calc(10px + env(safe-area-inset-bottom));
  background: var(--bg); border-top: 1px solid var(--line); }
.composer textarea { min-height: 44px; max-height: 160px; }
```

- [ ] **Step 2: 临时 App 组件以便构建**

为了让本任务能单独构建，先创建一个最小的 `packages/web/src/ui/App.tsx`（Task 10 会整体替换）：
```tsx
export function App() {
  return <main>harelay</main>;
}
```

- [ ] **Step 3: 验证**

Run: `bun run typecheck`
Expected: 退出码 0
Run: `bun run --cwd packages/web build`
Expected: 构建成功

- [ ] **Step 4: Commit**

```bash
git add packages/web/src/app.ts packages/web/src/router.ts packages/web/src/main.tsx packages/web/src/styles.css packages/web/src/ui/App.tsx
git commit -m "feat(web): app singleton, router, entry and styles"
```

---

### Task 10: web — 页面组件

**Files:**
- Create: `packages/web/src/ui/parts.tsx`, `packages/web/src/ui/Home.tsx`, `packages/web/src/ui/Pair.tsx`, `packages/web/src/ui/Machine.tsx`, `packages/web/src/ui/Session.tsx`
- Modify: `packages/web/src/ui/App.tsx`

- [ ] **Step 1: 公共部件**

`packages/web/src/ui/parts.tsx`：
```tsx
import type { ComponentChildren } from "preact";
import type { SessionState } from "@harelay/protocol";
import { banner } from "../app";
import { navigate } from "../router";
import type { AgentView } from "../lib/store";

export function Bar(props: { title: string; back?: string; children?: ComponentChildren }) {
  return (
    <header class="bar">
      {props.back !== undefined && (
        <a class="back" href={props.back} onClick={(e) => { e.preventDefault(); navigate(props.back!); }} aria-label="返回">‹</a>
      )}
      <h1>{props.title}</h1>
      {props.children}
    </header>
  );
}

export function Banner() {
  const b = banner.value;
  if (!b) return null;
  return (
    <div class={`banner ${b.tone}`} role="alert">
      <span>{b.text}</span>
      <a href="#" onClick={(e) => { e.preventDefault(); banner.value = null; }} aria-label="关闭">✕</a>
    </div>
  );
}

export function Link(props: { href: string; class?: string; children: ComponentChildren }) {
  return (
    <a class={props.class} href={props.href} onClick={(e) => { e.preventDefault(); navigate(props.href); }}>
      {props.children}
    </a>
  );
}

export function agentStatus(a: AgentView): { cls: string; text: string } {
  if (a.relayStatus !== "online") return { cls: "", text: a.relayStatus === "connecting" ? "连接 relay 中" : "relay 未连接" };
  return a.reachable ? { cls: "on", text: "在线" } : { cls: "bad", text: "电脑离线" };
}

const STATE_TEXT: Record<SessionState, [string, string]> = {
  idle: ["空闲", "on"],
  running: ["运行中", ""],
  waiting_approval: ["等待审批", "warn"],
  dead: ["已结束", "bad"],
};

export function StateBadge(props: { state: SessionState }) {
  const [text, cls] = STATE_TEXT[props.state];
  return <span class={`badge ${cls}`}>{text}</span>;
}

export const baseName = (p: string) => p.split("/").filter(Boolean).pop() ?? p;
```

- [ ] **Step 2: 首页**

`packages/web/src/ui/Home.tsx`：
```tsx
import { useState } from "preact/hooks";
import { banner, store } from "../app";
import { navigate } from "../router";
import { Bar, Banner, Link, StateBadge, agentStatus, baseName } from "./parts";

export function Home() {
  const agents = Object.values(store.agents.value).sort((a, b) => a.name.localeCompare(b.name));
  const sessions = Object.values(store.sessions.value)
    .filter((s) => s.state !== "dead" && store.agents.value[s.agentId])
    .sort((a, b) => Number(b.state === "waiting_approval") - Number(a.state === "waiting_approval"));
  const [link, setLink] = useState("");

  const openLink = () => {
    try {
      const u = new URL(link.trim());
      if (u.pathname.endsWith("/pair") && u.hash.length > 1) return navigate(`/pair${u.hash}`);
    } catch { /* fall through */ }
    banner.value = { tone: "error", text: "这不是有效的配对链接" };
  };

  return (
    <>
      <Bar title="harelay" />
      <Banner />
      <main>
        <div class="section-title">电脑</div>
        {agents.length === 0 ? (
          <div class="empty">
            还没有配对的电脑。<br />
            在电脑上运行 <span class="mono">harelay pair</span>，<br />扫码，或把链接粘贴到下面。
          </div>
        ) : (
          <div class="list">
            {agents.map((a) => {
              const st = agentStatus(a);
              const live = Object.values(store.sessions.value).filter((s) => s.agentId === a.id && s.state !== "dead").length;
              return (
                <Link class="row" href={`/m/${encodeURIComponent(a.id)}`} key={a.id}>
                  <span class={`dot ${st.cls}`} />
                  <span class="grow">
                    <div class="title">{a.name}</div>
                    <div class="sub">{st.text}{live ? ` · ${live} 个会话` : ""}</div>
                  </span>
                  <span>›</span>
                </Link>
              );
            })}
          </div>
        )}

        {sessions.length > 0 && (
          <>
            <div class="section-title">活跃会话</div>
            <div class="list">
              {sessions.map((s) => (
                <Link
                  class={`row ${s.state === "waiting_approval" ? "highlight" : ""}`}
                  href={`/s/${encodeURIComponent(s.agentId)}/${encodeURIComponent(s.sid)}`}
                  key={`${s.agentId}/${s.sid}`}
                >
                  <span class="grow">
                    <div class="title">{baseName(s.cwd)}</div>
                    <div class="sub">{store.agents.value[s.agentId]?.name} · {s.harness}</div>
                  </span>
                  <StateBadge state={s.state} />
                </Link>
              ))}
            </div>
          </>
        )}

        <div class="section-title">粘贴配对链接</div>
        <div class="actions">
          <input value={link} onInput={(e) => setLink(e.currentTarget.value)} placeholder="http://…/pair#…" />
          <button class="ghost" style={{ flex: "none" }} onClick={openLink} disabled={!link.trim()}>打开</button>
        </div>
      </main>
    </>
  );
}
```

- [ ] **Step 3: 配对页**

`packages/web/src/ui/Pair.tsx`：
```tsx
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { decodePairFragment } from "@harelay/protocol";
import { getNet, rememberAgent, shortId, store } from "../app";
import { RequestError } from "../lib/net";
import { navigate } from "../router";
import { Bar, Banner } from "./parts";

type Phase = "ready" | "waiting" | "error";

export function Pair() {
  const payload = useMemo(() => decodePairFragment(location.hash), []);
  const [name, setName] = useState("我的手机");
  const [phase, setPhase] = useState<Phase>("ready");
  const [error, setError] = useState("");
  const abort = useRef<AbortController | null>(null);
  useEffect(() => () => abort.current?.abort(), []);

  if (!payload) {
    return (
      <>
        <Bar title="配对" back="/" />
        <main><div class="empty">配对链接无效。请在电脑上重新运行 <span class="mono">harelay pair</span>。</div></main>
      </>
    );
  }
  const already = store.agents.value[payload.agentId];
  const myId = shortId(getNet().deviceId);

  const start = async () => {
    abort.current = new AbortController();
    setPhase("waiting");
    setError("");
    try {
      const saved = await getNet().pair(payload, name.trim() || "我的手机", abort.current.signal);
      rememberAgent(saved);
      history.replaceState(null, "", "/"); // drop the token from history
      navigate(`/m/${encodeURIComponent(saved.id)}`);
    } catch (e) {
      setPhase("error");
      setError(e instanceof RequestError || e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <>
      <Bar title="配对新电脑" back="/" />
      <Banner />
      <main>
        <div class="card">
          <dl class="kv">
            <dt>relay</dt><dd class="mono">{new URL(payload.relay).host}</dd>
            <dt>电脑 ID</dt><dd class="mono">{shortId(payload.agentId)}</dd>
            <dt>本机 ID</dt><dd class="mono">{myId}</dd>
          </dl>
        </div>
        <div class="sub" style={{ whiteSpace: "normal" }}>
          配对后，电脑终端会显示一个确认提示，里面的设备 ID 应该是 <span class="mono">{myId}</span>。核对一致后再在电脑上输入 y。
        </div>
        {already && <div class="sub">这台电脑已经配对过（{already.name}），再次配对会更新它。</div>}
        <label class="sub" for="phone-name">本机名称（显示在电脑上）</label>
        <input id="phone-name" value={name} onInput={(e) => setName(e.currentTarget.value)} maxLength={64} disabled={phase === "waiting"} />
        {phase === "waiting" ? (
          <div class="actions">
            <div class="sub" style={{ alignSelf: "center" }}>等待电脑上确认…</div>
            <button class="ghost" onClick={() => { abort.current?.abort(); setPhase("ready"); }}>取消</button>
          </div>
        ) : (
          <button onClick={start}>配对</button>
        )}
        {phase === "error" && <div class="banner error"><span>{error}</span></div>}
      </main>
    </>
  );
}
```

- [ ] **Step 4: 机器详情**

`packages/web/src/ui/Machine.tsx`：
```tsx
import { useEffect, useState } from "preact/hooks";
import { deleteAgent, getNet, run, store } from "../app";
import { navigate } from "../router";
import { Bar, Banner, Link, StateBadge, agentStatus, baseName } from "./parts";

export function Machine(props: { agentId: string }) {
  const a = store.agents.value[props.agentId];
  const [harness, setHarness] = useState<string>("");
  const [cwd, setCwd] = useState("");
  const [busy, setBusy] = useState(false);
  const net = getNet();

  useEffect(() => {
    if (!a) return;
    void run(async () => {
      await net.refresh(props.agentId);
      await net.loadProjects(props.agentId);
    });
  }, [props.agentId, a?.relayStatus]);

  const h = harness || a?.harnesses[0] || "";
  useEffect(() => {
    if (a && h) void run(() => net.loadHistory(props.agentId, h));
  }, [props.agentId, h, a?.reachable]);

  if (!a) {
    return (<><Bar title="电脑" back="/" /><main><div class="empty">找不到这台电脑。</div></main></>);
  }
  const st = agentStatus(a);
  const sessions = Object.values(store.sessions.value).filter((s) => s.agentId === a.id && s.state !== "dead");
  const projects = a.projects;
  const chosenCwd = cwd || projects[0]?.path || "";

  const start = async (resumeId?: string, resumeCwd?: string) => {
    setBusy(true);
    const sid = await run(() => net.startSession(a.id, h, resumeCwd ?? chosenCwd, resumeId));
    setBusy(false);
    if (sid) navigate(`/s/${encodeURIComponent(a.id)}/${encodeURIComponent(sid)}`);
  };

  return (
    <>
      <Bar title={a.name} back="/">
        <span class={`dot ${st.cls}`} title={st.text} />
      </Bar>
      <Banner />
      <main>
        <div class="sub">{st.text}</div>

        {sessions.length > 0 && (
          <>
            <div class="section-title">活跃会话</div>
            <div class="list">
              {sessions.map((s) => (
                <Link class="row" href={`/s/${encodeURIComponent(a.id)}/${encodeURIComponent(s.sid)}`} key={s.sid}>
                  <span class="grow">
                    <div class="title">{baseName(s.cwd)}</div>
                    <div class="sub">{s.harness} · {s.cwd}</div>
                  </span>
                  <StateBadge state={s.state} />
                </Link>
              ))}
            </div>
          </>
        )}

        <div class="section-title">新建会话</div>
        <div class="card list">
          {a.harnesses.length === 0 ? (
            <div class="sub">电脑上没有可用的 harness。</div>
          ) : (
            <>
              <select value={h} onChange={(e) => setHarness(e.currentTarget.value)} aria-label="harness">
                {a.harnesses.map((x) => <option value={x} key={x}>{x}</option>)}
              </select>
              <select value={chosenCwd} onChange={(e) => setCwd(e.currentTarget.value)} aria-label="项目">
                {projects.map((p) => <option value={p.path} key={p.path}>{p.path}</option>)}
              </select>
              <input placeholder="或输入绝对路径" value={cwd && !projects.some((p) => p.path === cwd) ? cwd : ""}
                onInput={(e) => setCwd(e.currentTarget.value)} />
              <button disabled={busy || !chosenCwd || !a.reachable} onClick={() => start()}>新建</button>
            </>
          )}
        </div>

        {a.harnesses.length > 1 && (
          <div class="tabs">
            {a.harnesses.map((x) => (
              <button key={x} class={x === h ? "" : "ghost"} onClick={() => setHarness(x)}>{x}</button>
            ))}
          </div>
        )}
        <div class="section-title">历史会话（{h || "—"}）</div>
        <div class="list">
          {(a.history[h] ?? []).length === 0 && <div class="sub">没有历史会话</div>}
          {(a.history[h] ?? []).map((s) => (
            <div class="row" key={s.id}>
              <span class="grow">
                <div class="title">{s.title || s.id}</div>
                <div class="sub">{s.cwd}{s.updatedAt ? ` · ${new Date(s.updatedAt).toLocaleString()}` : ""}</div>
              </span>
              <button class="ghost" disabled={busy || !a.reachable} onClick={() => start(s.id, s.cwd)}>续接</button>
            </div>
          ))}
        </div>

        <button class="danger" onClick={() => {
          if (confirm(`从这部手机移除「${a.name}」？电脑上的配对记录需要用 harelay unpair 另行删除。`)) {
            deleteAgent(a.id);
            navigate("/");
          }
        }}>移除这台电脑</button>
      </main>
    </>
  );
}
```

- [ ] **Step 5: 会话页**

`packages/web/src/ui/Session.tsx`：
```tsx
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { Decision } from "@harelay/protocol";
import { getNet, run, store } from "../app";
import { sessionKey } from "../lib/store";
import { buildTranscript, formatInput, isTruncatedInput, type Item } from "../lib/transcript";
import { navigate } from "../router";
import { Bar, Banner, StateBadge, baseName } from "./parts";

export function Session(props: { agentId: string; sid: string }) {
  const { agentId, sid } = props;
  const s = store.sessions.value[sessionKey(agentId, sid)];
  const a = store.agents.value[agentId];
  const net = getNet();
  const [text, setText] = useState("");
  const bottom = useRef<HTMLDivElement>(null);

  useEffect(() => {
    void run(async () => {
      if (!store.sessions.value[sessionKey(agentId, sid)]) await net.refresh(agentId);
      await net.sync(agentId, sid);
    });
  }, [agentId, sid]);

  const items = useMemo(() => buildTranscript(s?.events ?? []), [s?.events]);
  useEffect(() => { bottom.current?.scrollIntoView({ block: "end" }); }, [items.length, s?.lastSeq]);

  if (!s || !a) {
    return (<><Bar title="会话" back="/" /><Banner /><main><div class="empty">正在加载，或会话已不存在。</div></main></>);
  }

  const canSend = s.state === "idle" && a.reachable && text.trim().length > 0;
  const send = async () => {
    const t = text.trim();
    if (!t) return;
    setText("");
    const ok = await run(() => net.send(agentId, sid, t).then(() => true));
    if (!ok) setText(t);
  };
  const decide = (approvalId: string, d: Decision) => run(() => net.approve(agentId, sid, approvalId, d));
  const resume = async () => {
    if (!s.resumeId) return;
    const next = await run(() => net.startSession(agentId, s.harness, s.cwd, s.resumeId));
    if (next) navigate(`/s/${encodeURIComponent(agentId)}/${encodeURIComponent(next)}`);
  };

  return (
    <>
      <Bar title={baseName(s.cwd)} back={`/m/${encodeURIComponent(agentId)}`}>
        <StateBadge state={s.state} />
      </Bar>
      <Banner />
      <main>
        <div class="sub">{a.name} · {s.harness} · {s.cwd}</div>
        <div class="transcript">
          {items.length === 0 && <div class="empty">发一条消息开始吧。</div>}
          {items.map((it) => <ItemView key={it.key} item={it} onDecide={decide} />)}
        </div>
        {s.state === "dead" && (
          <div class="actions">
            <button onClick={resume} disabled={!s.resumeId || !a.reachable}>续接这个会话</button>
          </div>
        )}
        <div ref={bottom} />
      </main>
      {s.state !== "dead" && (
        <div class="composer">
          <textarea
            rows={1}
            value={text}
            placeholder={s.state === "idle" ? "输入消息" : "等待当前回合结束…"}
            onInput={(e) => setText(e.currentTarget.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void send(); } }}
          />
          {s.state === "idle" ? (
            <button onClick={send} disabled={!canSend}>发送</button>
          ) : (
            <button class="ghost" onClick={() => run(() => net.interrupt(agentId, sid))}>中断</button>
          )}
        </div>
      )}
    </>
  );
}

function ItemView(props: { item: Item; onDecide: (approvalId: string, d: Decision) => void }) {
  const it = props.item;
  switch (it.kind) {
    case "user":
      return <div class="msg user">{it.text}</div>;
    case "assistant":
      return <div class="msg assistant">{it.text}</div>;
    case "notice":
      return <div class={`notice ${it.tone}`}>{it.text}</div>;
    case "tool":
      return (
        <details class="tool">
          <summary>
            <span class="mono">{it.tool}</span>
            <span class={`badge ${it.result ? (it.result.ok ? "on" : "bad") : ""}`}>
              {it.result ? (it.result.ok ? "完成" : "失败") : "执行中"}
            </span>
          </summary>
          {it.input !== undefined && <pre class="mono">{formatInput(it.input)}</pre>}
          {it.result && <pre class="mono">{it.result.output}</pre>}
        </details>
      );
    case "approval": {
      const truncated = isTruncatedInput(it.input);
      const done = it.status !== "pending";
      return (
        <div class={`approval ${done ? "done" : ""}`}>
          <div><b>需要审批：</b><span class="mono">{it.tool}</span></div>
          {it.reason && <div class="sub" style={{ whiteSpace: "normal" }}>{it.reason}</div>}
          {truncated && <div class="truncated">内容过长，下面只显示了开头部分，完整内容请在电脑上查看后再决定。</div>}
          <pre class="mono">{formatInput(it.input)}</pre>
          {done ? (
            <div class="sub">{it.status === "allow" ? "已允许" : it.status === "deny" ? "已拒绝" : "已失效"}</div>
          ) : (
            <div class="actions">
              <button class="danger" onClick={() => props.onDecide(it.approvalId, "deny")}>拒绝</button>
              <button onClick={() => props.onDecide(it.approvalId, "allow")}>允许</button>
            </div>
          )}
        </div>
      );
    }
  }
}
```

- [ ] **Step 6: App 路由**

`packages/web/src/ui/App.tsx`：
```tsx
import { match, path } from "../router";
import { Home } from "./Home";
import { Machine } from "./Machine";
import { Pair } from "./Pair";
import { Session } from "./Session";

export function App() {
  const p = path.value;
  if (p === "/pair") return <Pair />;
  let m = match("/m/:agentId", p);
  if (m) return <Machine agentId={m.agentId} />;
  m = match("/s/:agentId/:sid", p);
  if (m) return <Session agentId={m.agentId} sid={m.sid} key={`${m.agentId}/${m.sid}`} />;
  return <Home />;
}
```

- [ ] **Step 7: 验证**

Run: `bun run typecheck`
Expected: 退出码 0
Run: `bun run --cwd packages/web build`
Expected: 构建成功
Run: `bun run test`
Expected: 0 fail

- [ ] **Step 8: Commit**

```bash
git add packages/web/src/ui
git commit -m "feat(web): home, pairing, machine and session pages"
```

---

### Task 11: 文档与浏览器走查

**Files:**
- Modify: `README.md`

- [ ] **Step 1: README**

在 README 的 Quick start 之后加一节（英文，与 README 其余部分一致）：
````markdown
## Try the phone UI locally

Everything below binds to 127.0.0.1 only.

```sh
bun install
bun run serve            # builds the PWA and serves it from the relay at http://127.0.0.1:8799

# in another terminal
export HARELAY_HOME=$(mktemp -d)/h
bun run agent init --relay ws://127.0.0.1:8799/ws --name mybox
bun run agent pair       # open the printed http://127.0.0.1:8799/pair#… link in your browser, then confirm with y
bun run agent start      # the fake harness ("fake") is available for testing
```

For UI development with hot reload, run `bun run dev` (relay on 8799 + Vite on 5173) and pair with
`bun run agent pair --web http://127.0.0.1:5173`.

To simulate two computers, repeat the agent steps in another terminal with a different `HARELAY_HOME`.
````

- [ ] **Step 2: 浏览器走查（由执行者用浏览器自动化完成，或人工完成）**

按 README 启动 `bun run serve`、两个 agent（不同 `HARELAY_HOME`，名字分别为 box-a、box-b），然后在桌面浏览器里依次验证并截图：
1. 打开配对链接 → 页面显示 relay、电脑 ID、本机 ID → 点"配对" → 在终端输入 y → 跳到机器详情，状态"在线"。
2. 首页能看到 box-a；用第二个 agent 的配对链接通过首页"粘贴配对链接"配对 box-b。
3. box-a 新建 fake 会话 → 发送 "hello" → 看到 `echo: hello`，状态回到"空闲"。
4. 发送 "approve ls" → 出现审批卡片 → 首页该会话高亮"等待审批" → 点"允许" → 工具结果"完成"。
5. 发送 "approve rm" → 点"拒绝" → 工具结果"失败"。
6. 发送 "crash" → 显示"会话已结束，可以续接" → 点"续接这个会话" → 进入新会话并能继续对话。
7. 停掉 box-a 的 agent（Ctrl-C）→ 页面状态变为"电脑离线"；重新 `start` → 30 秒内恢复"在线"。
8. 在电脑上配对时输入 n → 页面显示"电脑上拒绝了这次配对"。

每一步记录结果；任何一步失败都要先修复再提交。

- [ ] **Step 3: 最终验证**

Run: `bun run test`
Expected: 0 fail
Run: `bun run typecheck`
Expected: 退出码 0
Run: `grep -rnE "0\.0\.0\.0|\[::\]" packages scripts --include='*.ts' --include='*.tsx' | grep -v node_modules | grep -v /test/`
Expected: 没有输出

- [ ] **Step 4: Commit**

```bash
git add README.md
git commit -m "docs: how to try the phone UI locally"
```
