# harelay 真实适配器实现计划（计划 2/3）

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让 `harelay start` 能驱动真实的 Claude Code（Agent SDK）、Codex（`codex app-server`）和 Kiro（`kiro-cli acp`，通用 ACP 适配器），在手机 PWA 上完成对话、审批、中断和续接。

**Architecture:** 三个适配器都实现现有的 `HarnessAdapter` / `HarnessSession` 接口（`packages/agent/src/adapters/types.ts`，必须遵守里面的契约注释）。Codex 和 ACP 共用一个 stdio JSON-RPC 客户端。每个适配器分两层：纯函数映射（原始消息 → `HarnessEvent[]`，用脱敏后的真实夹具测试）和会话外壳（进程、审批、中断，用假的子进程或注入的 query 函数测试）。另有一个默认跳过的真实冒烟测试。

**Tech Stack:** bun 1.3、TypeScript 7、`@anthropic-ai/claude-agent-sdk` 0.3.337、Codex app-server（experimental）、ACP v1。

**规格：** `docs/superpowers/specs/2026-12-08-harelay-design.md` §5.1–5.5.1、§8、§11（计划 2 部分）

**真实探测数据：** `/tmp/harelay-p2/fixtures/{claude,claude-approval,codex,kiro,kiro-approval}.jsonl`，探测脚本在 `/tmp/harelay-p2/*-probe.ts`（可以直接参考写法）。Codex 完整类型生成在 `/tmp/harelay-plan2/codex-ts/`（只用来对照，不要拷进仓库）。

**运行环境提示：**
- 只用 bun。测试用 `bun run test`（脚本里设置了 NO_PROXY；这台机器的 HTTP 代理会拦截发往 127.0.0.1 的 fetch）。外网访问（安装依赖）要保留代理环境变量。
- 本机的 Claude 和 Codex 都通过 Bedrock 调用，凭证已经配好；Kiro 已经登录。
- 在 Claude Code 内部启动子进程时，必须清除 `CLAUDE_CODE_SESSION_ID`、`CLAUDE_CODE_CHILD_SESSION`、`CLAUDE_CODE_SESSION_ATTENDED`、`CLAUDE_CODE_MESSAGING_*`、`CLAUDE_CODE_ENTRYPOINT`、`CLAUDE_CODE_CHILD_NOTES_DIR`、`CLAUDE_CODE_EXECPATH`（见 Task 1 的 `childEnv`）。
- relay 默认端口 15478。

**夹具隐私规则（重要）：** 提交进仓库的夹具必须从 `/tmp/harelay-p2/fixtures` 中筛选，并且要脱敏：
- 只保留映射需要的消息类型。Claude 保留 `stream_event`、`assistant`、`user`、`result`，丢弃所有 `system`；Codex 保留 `item/*`、`turn/*`、`error` 和审批请求；Kiro 只保留 `session/update` 中的 `agent_message_chunk`、`user_message_chunk`、`tool_call`、`tool_call_update`，以及 `session/request_permission`。
- 路径 `/tmp/harelay-p2/cwd` 替换为 `/work`。
- 删除 usage、模型名、account、rateLimits、`_meta` 等字段。
- 提交前检查 fixture 里没有个人信息（用户名、邮箱、本机绝对路径），有就替换成占位值。

---

## 文件结构

```
packages/agent/src/util/env.ts               # childEnv()：清除嵌套会话变量后的环境
packages/agent/src/util/jsonrpc.ts           # StdioRpc：子进程 + 按行 JSON-RPC
packages/agent/src/session-manager.ts        # 改：start/listSessions 超时
packages/agent/src/agent.ts                  # 改：projects() 里 listSessions 超时
packages/agent/src/adapters/claude-map.ts    # SDK 消息 / 历史消息 → HarnessEvent[]
packages/agent/src/adapters/claude.ts        # ClaudeAdapter / ClaudeSession
packages/agent/src/adapters/codex-types.ts   # 手写的少量 Codex 协议类型
packages/agent/src/adapters/codex-map.ts     # Codex 通知 / 历史条目 → HarnessEvent[]
packages/agent/src/adapters/codex.ts         # CodexAdapter / CodexSession
packages/agent/src/adapters/acp-map.ts       # ACP session/update → HarnessEvent[]
packages/agent/src/adapters/acp.ts           # AcpAdapter / AcpSession
packages/agent/src/adapters/index.ts         # buildAdapters(config)
packages/agent/src/store.ts                  # 改：Config 增加 claude?、acp?
packages/agent/src/cli.ts                    # 改：start 使用 buildAdapters
packages/agent/test/fixtures/*.jsonl         # 脱敏夹具
packages/agent/test/fixtures/fake-rpc.ts     # 可编程的假 JSON-RPC 子进程
packages/agent/test/{jsonrpc,claude-map,claude,codex-map,codex,acp-map,acp,adapters-index}.test.ts
packages/agent/test/real.test.ts             # HARELAY_REAL=1 时才跑的真实冒烟
README.md                                    # 改：真实 harness 的使用说明
```

---

### Task 1: childEnv 与 StdioRpc

**Files:** Create `util/env.ts`、`util/jsonrpc.ts`、`test/fixtures/fake-rpc.ts`、`test/jsonrpc.test.ts`

`util/env.ts`：
```ts
const NESTED = /^CLAUDE_CODE_(SESSION_ID|CHILD_SESSION|SESSION_ATTENDED|MESSAGING_|ENTRYPOINT|CHILD_NOTES_DIR|EXECPATH)/;

/** Environment for harness child processes, without the variables that mark a nested Claude Code session. */
export function childEnv(base: Record<string, string | undefined> = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) if (v !== undefined && !NESTED.test(k)) out[k] = v;
  return out;
}
```

`util/jsonrpc.ts`：
```ts
type Json = any;
export class RpcError extends Error {
  constructor(readonly code: number, message: string, readonly data?: unknown) { super(message); }
}
export interface StdioRpcOptions {
  command: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  /** ACP needs "jsonrpc":"2.0"; Codex app-server omits it. */
  jsonrpc2?: boolean;
  onNotification?: (method: string, params: Json) => void;
  /** Server→client requests. Throw RpcError to reply with an error; unknown methods should throw RpcError(-32601). */
  onRequest?: (method: string, params: Json, id: number | string) => Promise<Json>;
  onExit?: (code: number | null, stderrTail: string) => void;
}

/** One child process speaking newline-delimited JSON-RPC on stdio. */
export class StdioRpc {
  private proc: ReturnType<typeof Bun.spawn>;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: Json) => void; reject: (e: Error) => void; timer?: ReturnType<typeof setTimeout> }>();
  private stderrTail = "";
  private closed = false;
  readonly exited: Promise<number | null>;

  constructor(private o: StdioRpcOptions) {
    this.proc = Bun.spawn([o.command, ...(o.args ?? [])], { cwd: o.cwd, env: o.env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    void this.readStdout();
    void this.readStderr();
    this.exited = this.proc.exited.then((code) => {
      this.closed = true;
      for (const p of this.pending.values()) { if (p.timer) clearTimeout(p.timer); p.reject(new Error(`${o.command} exited (${code}): ${this.stderrTail.slice(-300)}`)); }
      this.pending.clear();
      o.onExit?.(code, this.stderrTail);
      return code;
    });
  }

  get alive() { return !this.closed; }

  request(method: string, params: Json, timeoutMs = 60_000): Promise<Json> {
    if (this.closed) return Promise.reject(new Error(`${this.o.command} is not running`));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = timeoutMs > 0 ? setTimeout(() => { this.pending.delete(id); reject(new Error(`${method} timed out after ${timeoutMs}ms`)); }, timeoutMs) : undefined;
      this.pending.set(id, { resolve, reject, timer });
      this.write({ id, method, params });
    });
  }

  notify(method: string, params?: Json) { if (!this.closed) this.write(params === undefined ? { method } : { method, params }); }

  close() { this.closed = true; try { this.proc.kill(); } catch {} }

  private write(m: Json) {
    if (this.o.jsonrpc2) m.jsonrpc = "2.0";
    const stdin = this.proc.stdin as import("bun").FileSink;
    stdin.write(JSON.stringify(m) + "\n");
    stdin.flush();
  }

  private async readStdout() {
    const reader = (this.proc.stdout as ReadableStream<Uint8Array>).getReader();
    const dec = new TextDecoder();
    let buf = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      buf += dec.decode(value, { stream: true });
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (line) this.handleLine(line);
      }
    }
  }

  private async readStderr() {
    const reader = (this.proc.stderr as ReadableStream<Uint8Array>).getReader();
    const dec = new TextDecoder();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      this.stderrTail = (this.stderrTail + dec.decode(value, { stream: true })).slice(-4000);
    }
  }

  private handleLine(line: string) {
    let m: Json;
    try { m = JSON.parse(line); } catch { return; } // tolerate log lines on stdout
    if (!m || typeof m !== "object") return;
    if (m.method !== undefined && m.id !== undefined) {
      const reply = (body: Json) => this.write({ id: m.id, ...body });
      (this.o.onRequest ?? (async () => { throw new RpcError(-32601, "method not found"); }))(m.method, m.params, m.id)
        .then((result) => reply({ result: result ?? null }))
        .catch((e) => reply({ error: { code: e instanceof RpcError ? e.code : -32603, message: e instanceof Error ? e.message : String(e) } }));
    } else if (m.method !== undefined) {
      try { this.o.onNotification?.(m.method, m.params); } catch {}
    } else if (m.id !== undefined) {
      const p = this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id);
      if (p.timer) clearTimeout(p.timer);
      if (m.error) p.reject(new RpcError(m.error.code ?? -32603, m.error.message ?? "error", m.error.data));
      else p.resolve(m.result);
    }
  }
}
```

`test/fixtures/fake-rpc.ts`：一个用 bun 运行的假服务端，从 argv[2] 读一个 JSON "脚本"，格式为 `{ jsonrpc2: boolean, on: { [method]: Step[] } }`。每个 Step 可以是：
- `{ reply: any }`：回复当前请求；
- `{ error: {code, message} }`：返回错误；
- `{ notify: {method, params} }`：发一条通知；
- `{ request: {method, params}, expectResult?: true }`：向客户端发请求，等客户端回复后，把回复作为通知 `fake/answered {method, result|error}` 发回来，供测试断言；
- `{ exit: code }`：退出进程。

Step 按顺序执行，参数里的字符串 `"$params.x"` 用请求参数替换（只需支持一层，满足 Codex 和 ACP 测试即可）。另外允许先在 stdout 打印一行非 JSON 的 "log line"。这个脚本也供 Task 4、5 使用；如果它变得比预期复杂，就保持在 120 行以内，只实现测试需要的功能。

`test/jsonrpc.test.ts` 用例：
- 请求和响应能匹配（包括多个并发请求按 id 匹配），`jsonrpc2` 为 true 时发出的消息带 `"jsonrpc":"2.0"`（让假服务端回显收到的原始行来断言）；
- stdout 上的非 JSON 行被忽略；
- 服务端发来的请求交给 `onRequest`，返回值作为 result；抛出 `RpcError(-32601)` 时回复 error；
- 通知交给 `onNotification`；
- 请求超时会 reject；
- 子进程退出后：所有挂起的请求 reject，错误信息包含 stderr 末尾内容；之后的 `request` 立即 reject；`onExit` 被调用；
- `childEnv` 去掉 `CLAUDE_CODE_SESSION_ID`、`CLAUDE_CODE_MESSAGING_SOCKET`，保留 `CLAUDE_CODE_USE_BEDROCK`、`PATH`。

Commit：`feat(agent): stdio JSON-RPC client and child process env`

---

### Task 2: SessionManager 超时

**Files:** Modify `session-manager.ts`、`agent.ts`，Test `session-manager.test.ts`、`e2e.test.ts`

- `SessionManager` 构造函数增加最后一个可选参数 `timeouts = { startMs: 90_000, listMs: 15_000 }`。`doStart` 里调用 `withTimeout(a.start(...), startMs, "harness_unavailable", "<harness> did not start in time")`，`listSessions` 包装后暴露为 `sessions.listSessions(harness, cwd?)`（同样带超时），`Agent` 改用它，`projects()` 里也用它（超时的 harness 跳过）。
- `withTimeout` 放在 `errors.ts`，超时后抛 `HarelayError(code, message)`。注意：超时后迟到的 session 必须关掉（`.then(s => s.close())`），避免留下孤儿进程。
- 测试：一个 `start` 永不 resolve 的假 adapter → 得到 `harness_unavailable`，并且迟到的 session 会被 close；`listSessions` 超时 → `projects()` 仍然返回其他 harness 的结果。

Commit：`feat(agent): timeouts for harness start and history listing`

---

### Task 3: Claude 适配器

**Files:** Create `adapters/claude-map.ts`、`adapters/claude.ts`、`test/fixtures/claude-*.jsonl`、`test/claude-map.test.ts`、`test/claude.test.ts`；Modify `packages/agent/package.json`（加 `"@anthropic-ai/claude-agent-sdk": "^0.3.337"`）

**依赖：** `bun add @anthropic-ai/claude-agent-sdk@^0.3.337 --cwd packages/agent`（镜像源很慢，可能要十几分钟，放后台跑）。所有 SDK 的类型名和选项名都以 `node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts` 为准：`query`、`listSessions`、`getSessionMessages`、`SDKMessage`、`SDKUserMessage`、`CanUseTool`、`Options`（`cwd`、`resume`、`env`、`includePartialMessages`、`permissionMode`、`canUseTool`、`abortController`、`pathToClaudeCodeExecutable`）。

**映射 `claude-map.ts`（纯函数）：**
- `mapSdkMessage(m): HarnessEvent[]`
  - `stream_event`，且 `event.type === "content_block_delta"`、`event.delta.type === "text_delta"` → `text_delta { text }`；其他 stream_event 返回 `[]`。
  - `assistant` → 遍历 `message.content`：`text` 块 → `text`；`tool_use` 块 → `tool_call { callId: id, tool: name, input }`；thinking 等其他块忽略。
  - `user` → 遍历 `message.content`（必须是数组）：`tool_result` 块 → `tool_result { callId: tool_use_id, ok: !is_error, output }`。`output` 取值：字符串原样使用；数组则拼接其中 `type === "text"` 的 `.text`，其他块写 `[<type>]`。用户输入的文本不映射（SessionManager 自己会回显）。
  - `result` → `turn_end`：`subtype === "success"` 时 `status: "completed"`；否则 `status: "failed"`，`error` 取 `result.errors` 或 `subtype`。调用方可以传 `interrupted: true` 覆盖成 `status: "interrupted"`。
  - 其他类型（system 等）→ `[]`。
- `mapHistoryMessage(sm): HarnessEvent[]`（输入是 `getSessionMessages` 返回的 SessionMessage）：
  - `user`：`message.content` 是字符串 → `user_text`；是数组 → 其中的 text 块合并为一个 `user_text`，`tool_result` 块按上面规则映射成 `tool_result`。
  - `assistant`：映射方式同 live 的 assistant。
  - `system` → `[]`。
- 所有字符串字段都用 `String()` 兜底，保证交给 clamp 的是字符串。

**会话 `claude.ts`：**
```ts
export interface ClaudeOptions { executable?: string } // config.claude.executable；默认用 SDK 自带的 CLI
export interface ClaudeDeps { query?: typeof query; listSessions?: typeof listSessions; getSessionMessages?: typeof getSessionMessages } // 测试注入
export class ClaudeAdapter implements HarnessAdapter { readonly name = "claude"; ... }
```
- `available()`：返回 true（SDK 已随包安装；凭证问题在 start 或第一轮时以 error 事件暴露）。
- `listSessions(cwd?)`：调用 `listSessions({ dir: cwd, limit: 50 })`，映射为 `{ id: sessionId, title: customTitle || summary || firstPrompt || sessionId, cwd: s.cwd ?? cwd ?? "", updatedAt: lastModified }`。
- `start({cwd, resumeId})`：
  1. `input = new AsyncQueue<SDKUserMessage>()`，`abort = new AbortController()`。
  2. 如果有 resumeId：先 `getSessionMessages(resumeId, { dir: cwd })`，逐条 `mapHistoryMessage` 后 push 进 `events`（失败时 push 一个 error 事件，但不中断启动）。
  3. `q = query({ prompt: input, options: { cwd, resume: resumeId, env: childEnv(), includePartialMessages: true, permissionMode: "default", canUseTool, abortController: abort, pathToClaudeCodeExecutable: opts.executable } })`。
  4. `resumeId`：如果传入了就直接 resolve；否则在第一条带 `session_id` 的消息到达时 resolve。如果进程在那之前就结束，用 reject 或保持 pending 都可以（SessionManager 已经处理了 rejection）。
  5. 后台 pump：`for await (const m of q) for (const ev of mapSdkMessage(m, { interrupted })) events.push(ev)`；收到 result 后把 `interrupted` 复位为 false；循环正常结束 → `events.end()`；抛错 → `events.fail(e)`。
- `send(text)`：`input.push({ type: "user", message: { role: "user", content: text }, parent_tool_use_id: null } as SDKUserMessage)`。这里不能抛异常。
- `canUseTool(toolName, toolInput, opts)`：
  - `toolName === "AskUserQuestion"` → 返回 `{ behavior: "deny", message: "当前客户端不支持选项式提问，请直接在回复文字里提出问题，用户会在聊天里回答。" }`（规格 §5.2 中的 shortcut）。
  - 其他情况：`approvalId = opts.toolUseID`。push `approval_request { approvalId, tool: toolName, input: toolInput, reason: opts.decisionReason }`，然后等待 `pending.get(approvalId)` 被 resolve。`allow` → `{ behavior: "allow", updatedInput: toolInput }`；`deny` → `{ behavior: "deny", message: message || "用户在手机上拒绝了这个操作" }`。如果 `opts.signal` 触发 abort → 按 deny 处理，并从 pending 中删除。
- `respondApproval(id, decision, message)`：找到 pending 就 resolve，找不到就忽略。
- `interrupt()`：设置 `interrupted = true`；把所有 pending 审批以 deny("已中断") resolve；然后 `await q.interrupt()`。之后 SDK 会发出 result，被映射成 `turn_end interrupted`，满足契约。
- `close()`：`input.end()`，`abort.abort()`，然后 `events.end()`。
- 测试 `claude.test.ts`：注入一个假的 `query`。它返回一个 async generator，从脱敏夹具里逐条 yield 消息；遇到夹具里的 `{__canUseTool: ...}` 标记行时，调用 `options.canUseTool` 并等它返回。这个对象还要提供 `interrupt()` 方法：调用后 generator 立刻 yield 一条 `{type:"result", subtype:"error_during_execution"}`。覆盖以下用例：
  - 普通对话：`text_delta…`、`text "OK"`、`turn_end completed`；`resumeId` resolve 成夹具里的 session_id。
  - 审批 allow：出现 `approval_request`，`approvalId` 等于 toolUseID；`respondApproval(allow)` 之后 `canUseTool` 返回 allow，且 `updatedInput` 和原始输入相同。
  - 审批 deny：返回 deny，并带上 message。
  - `AskUserQuestion` 被直接 deny，不产生 `approval_request`。
  - 审批挂起时调用 `interrupt()`：`canUseTool` 返回 deny，随后出现 `turn_end interrupted`。
  - 续接（resume）：注入的 `getSessionMessages` 返回历史，history 事件先于 live 事件；传给 `query` 的 options 里 `resume` 正确；`resumeId` 立即 resolve。
  - generator 抛错 → `events` 抛错（SessionManager 会把会话标为 dead）。
  - 传给 `query` 的 env 里没有 `CLAUDE_CODE_SESSION_ID`。
- `claude-map.test.ts`：直接用脱敏夹具逐条映射，断言事件序列（文本拼接、tool_call/tool_result 的 callId 能配对、result 映射正确），另外覆盖历史消息映射。

Commit：`feat(agent): Claude Code adapter via the Agent SDK`

---

### Task 4: Codex 适配器

**Files:** Create `adapters/codex-types.ts`、`adapters/codex-map.ts`、`adapters/codex.ts`、`test/fixtures/codex.jsonl`、`test/codex-map.test.ts`、`test/codex.test.ts`

**`codex-types.ts`**：只手写用到的类型，字段名对照 `/tmp/harelay-plan2/codex-ts`。需要 `ThreadItem` 中的 `agentMessage`、`userMessage`、`commandExecution`、`fileChange` 四种，加上一个兜底类型 `{type: string; id: string}`；还有 `Turn { id; status: "completed"|"interrupted"|"failed"|"inProgress"; error: {message: string} | null; items }`、`Thread { id; cwd; name; preview; createdAt; updatedAt; turns }`、`CommandExecutionRequestApprovalParams`（`threadId, turnId, itemId, approvalId?, command?, cwd?, reason?`）、`FileChangeRequestApprovalParams`（`threadId, turnId, itemId, reason?`）。

**映射 `codex-map.ts`：**
- `mapCodexNotification(method, params): { threadId?: string; events: HarnessEvent[]; turnId?: string }`：
  - `turn/started` → 记录 turnId，不产生事件；
  - `item/agentMessage/delta` → `text_delta { text: delta }`；
  - `item/completed`，type 为 `agentMessage` → `text { text }`；
  - `item/started`，type 为 `commandExecution` → `tool_call { callId: id, tool: "Bash", input: { command, cwd } }`；`item/completed` 同类型 → `tool_result { callId, ok: status === "completed" && (exitCode ?? 0) === 0, output: aggregatedOutput ?? \`exit code ${exitCode}\` }`；
  - `fileChange` → 类似处理，`tool: "Edit"`，`input: item.changes`，完成时 `ok: status === "completed"`；
  - 其他 item 类型（mcpToolCall、webSearch、dynamicToolCall、imageGeneration 等）→ 开始时 `tool_call { tool: type, input: item }`，完成时 `tool_result { ok: status !== "failed", output: "" }`；`reasoning`、`plan`、`userMessage`、`contextCompaction`、`hookPrompt`、`sleep`、`subAgentActivity` 这几类忽略；
  - `turn/completed` → `turn_end`：status 为 completed/interrupted 时直接用，其余情况为 failed，`error` 取 `turn.error?.message`；
  - `error` → `params.willRetry` 为真时忽略，否则产生 `error { message: params.error?.message ?? "codex error" }`；
  - 其余（`thread/*`、`hook/*`、`mcpServer/*`、`account/*`、`thread/tokenUsage/updated` 等）→ 没有事件。
  - threadId 取 `params.threadId`。
- `mapCodexHistory(thread): HarnessEvent[]`：遍历 `turns[].items`，`userMessage` → `user_text`（拼接 content 中的 text），`agentMessage` → `text`，`commandExecution` 和 `fileChange` → `tool_call` 加 `tool_result`。

**`codex.ts`：**
- `CodexAdapter`（name `"codex"`，可选 `command`，默认 `"codex"`）：维护一个共享的 `StdioRpc`，按需懒启动（`codex app-server`，`env: childEnv()`，`jsonrpc2: false`）。启动后先 `initialize { clientInfo: { name: "harelay", title: null, version: "0.1.0" }, capabilities: null }`，再发 `notify("initialized")`。会话按 threadId 存在 `Map<threadId, CodexSession>` 里。子进程退出时，让所有会话的 `events.fail(new Error("codex app-server exited"))`，清空 map，并把 rpc 置空，这样下次 start 会重新拉起。
- `available()`：`Bun.which(command) !== null`。
- `listSessions(cwd?)`：`thread/list { cwd, limit: 50 }`（不传 cwd 时省略该字段），映射为 `{ id, title: name || preview || id, cwd: thread.cwd ?? environments?.[0]?.cwd ?? "", updatedAt: updatedAt * 1000 }`。秒和毫秒的换算要对照实际数据确认：探测数据里 `startedAtMs` 是毫秒，`updatedAt` 是秒；如果实际是毫秒，就不乘 1000。
- `start({cwd, resumeId})`：
  - 新会话：调用 `thread/start { cwd, approvalPolicy: "on-request", sandbox: "workspace-write" }`，从 `result.thread.id` 拿到 threadId；
  - 续接：调用 `thread/resume { threadId: resumeId, cwd }`，再调用 `thread/read { threadId, includeTurns: true }`，用 `mapCodexHistory` 生成历史事件先 push；`thread/read` 失败时 push 一个 error 事件，然后继续；
  - 两种情况下 `resumeId` 都立即 resolve 为 threadId。
- `onNotification` 按 threadId 分发给对应会话：会话记录 `currentTurnId`，把事件 push 进 `events`。
- `onRequest`：
  - `item/commandExecution/requestApproval` 和 `item/fileChange/requestApproval`：找到对应会话，`approvalId = params.approvalId ?? params.itemId`；push `approval_request`（命令审批 `tool: "Bash"`，`input: { command, cwd }`；文件审批 `tool: "Edit"`，`input: { reason, grantRoot }`），`reason` 取 `params.reason`；等待用户决定后返回 `{ decision: "accept" }` 或 `{ decision: "decline" }`；
  - 其他请求，包括 `item/permissions/requestApproval`、`item/tool/requestUserInput`、`mcpServer/elicitation/request`、`item/tool/call`、`account/*`、`attestation/*`、`applyPatchApproval`、`execCommandApproval`：立即抛 `RpcError(-32601, "not supported by harelay")`，并给对应会话 push 一个 error 事件，内容为 `"Codex 请求了 harelay 不支持的操作：<method>，已拒绝"`（找得到会话时才 push）。
- `send(text)`：调用 `turn/start { threadId, input: [{ type: "text", text, text_elements: [] }] }`；如果 reject，push `turn_end { status: "failed", error }`。这个方法不能抛异常。
- `interrupt()`：把挂起的审批全部以 decline 回复；有 `currentTurnId` 时调用 `turn/interrupt { threadId, turnId }`。之后 Codex 发出的 `turn/completed`（interrupted）会产生 `turn_end`；如果没有进行中的回合，就直接 push `turn_end interrupted`。
- `close()`：把挂起的审批以 decline 回复，`events.end()`，从 map 中移除。最后一个会话关闭后，不主动杀掉 app-server 进程（复用），由 `CodexAdapter.shutdown()` 关闭（Agent.stop 时调用，见 Task 6）。

测试：
- `codex-map.test.ts`：用脱敏夹具，断言 OK 回合和命令回合的完整事件序列、`turn_end` 的状态，以及历史映射。
- `codex.test.ts`：用 `fake-rpc.ts` 脚本扮演 `codex app-server`（`CodexAdapter` 接受 `command`/`args` 覆盖，用来指向 `bun test/fixtures/fake-rpc.ts <script>`）。覆盖以下用例：
  - 正常启动并完成一轮：`initialize` → `thread/start` → `turn/start` → delta、completed → `turn_end`；
  - 审批 accept 和 decline 都会回到假服务端（通过 `fake/answered` 断言）；
  - 不支持的请求得到 -32601，并且会话里出现 error 事件；
  - 有进行中的回合时 `interrupt` 会发出 `turn/interrupt`；
  - `resume` 会调用 `thread/resume` 和 `thread/read`，历史事件排在前面；
  - 子进程退出 → 会话 `events` 抛错；之后的 start 会重新拉起子进程；
  - 两个 thread 的通知不会串到对方。

Commit：`feat(agent): Codex adapter via codex app-server`

---

### Task 5: 通用 ACP 适配器（Kiro）

**Files:** Create `adapters/acp-map.ts`、`adapters/acp.ts`、`test/fixtures/kiro.jsonl`、`test/acp-map.test.ts`、`test/acp.test.ts`

**映射 `acp-map.ts`：**
- `mapAcpUpdate(update): HarnessEvent[]`：
  - `agent_message_chunk`，且 `content.type` 为 text → `text_delta`；
  - `user_message_chunk` → `user_text`（只在 `session/load` 回放历史时出现）；
  - `tool_call` → `tool_call { callId: toolCallId, tool: title || kind || "tool", input: rawInput ?? null }`；
  - `tool_call_update`，status 为 completed → `tool_result { ok: true, output }`，status 为 failed → `tool_result { ok: false, output }`。`output` 取 content 中 `{type:"content", content:{type:"text", text}}` 的文本拼接；没有就用 `JSON.stringify(rawOutput ?? "")`。其他 status 不产生事件。
  - 其余（plan、`available_commands_update`、`session_info_update`、`config_option_update`、`usage_update` 等）→ `[]`。
- `stopReasonToTurnEnd(stopReason)`：`end_turn`、`max_tokens`、`max_turn_requests` → completed；`cancelled` → interrupted；`refusal` 及其他 → failed，`error` 为 `stopReason`。

**`acp.ts`：**
- `AcpAdapter(name, { command, args })`：每个 adapter 一个共享的 `StdioRpc`，按需懒启动（`jsonrpc2: true`，`env: childEnv()`）。启动后发 `initialize { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: "harelay", version: "0.1.0" } }`，并缓存 `agentCapabilities`。会话按 sessionId 存在 Map 里。子进程退出时的处理方式和 Codex 一样。
- `available()`：`Bun.which(command)` 存在，并且 initialize 成功（结果缓存；失败时缓存 30 秒后再重试）。
- `listSessions(cwd?)`：如果 `agentCapabilities.sessionCapabilities?.list` 存在，调用 `session/list { cwd }`（不传 cwd 时发 `{}`），映射为 `{ id: sessionId, title: title || sessionId, cwd, updatedAt: Date.parse(updatedAt) || 0 }`；否则返回 `[]`。
- `start({cwd, resumeId})`：
  - 新会话：`session/new { cwd, mcpServers: [] }`，从结果拿 `sessionId`（Kiro 的结果里也有 `_meta.id`，以 `sessionId` 字段为准；如果实际只有 `_meta.id`，就兼容取它，并把这一点写进注释）；
  - 续接：先检查 `agentCapabilities.loadSession`，不支持就抛 `HarelayError("resume_unsupported", ...)`；支持就调用 `session/load { sessionId: resumeId, cwd, mcpServers: [] }`，等待期间收到的 `session/update` 会被映射成历史事件；
  - `resumeId` 都立即 resolve 为 sessionId。
- `onNotification("session/update")`：按 `params.sessionId` 分发，push `mapAcpUpdate(params.update)` 的结果。其他方法（包括 `_kiro/*`）忽略。
- `onRequest`：
  - `session/request_permission`：`approvalId = params.toolCall?.toolCallId ?? String(rpcId)`。push `approval_request { tool: toolCall.title || toolCall.kind || "tool", input: toolCall.rawInput ?? null, reason: params.title }`，等待用户决定。allow 时只选 `kind === "allow_once"` 的选项（v1 从不选 `allow_always`，见规格 §5.4/§11），没有就回复 cancelled；deny 时选第一个 `reject_once`，没有就选 `reject_always`；都找不到时返回 `{ outcome: { outcome: "cancelled" } }`。否则返回 `{ outcome: { outcome: "selected", optionId } }`。
  - `fs/*`、`terminal/*` 以及其他请求 → `RpcError(-32601)`。
- `send(text)`：调用 `session/prompt { sessionId, prompt: [{ type: "text", text }] }`，超时设为 0（回合可能很长）。resolve 时 push `stopReasonToTurnEnd(result.stopReason)`；reject 时 push `turn_end failed`。这个方法不能抛异常。
- `interrupt()`：`notify("session/cancel", { sessionId })`，并把挂起的审批以 cancelled 回复（ACP 要求这样做）。之后 prompt 会以 `cancelled` 结束，产生 `turn_end interrupted`。如果当前没有进行中的 prompt，就直接 push `turn_end interrupted`。
- `close()`：如果 `sessionCapabilities.close` 存在，发 `session/close { sessionId }`（失败忽略）；把挂起的审批以 cancelled 回复；`events.end()`。`AcpAdapter.shutdown()` 关闭子进程。

测试：
- `acp-map.test.ts`：用脱敏的 Kiro 夹具，覆盖 OK 回合和 touch 回合（`tool_call` 与 `tool_result` 配对）、stopReason 映射、`user_message_chunk`。
- `acp.test.ts`：用 `fake-rpc.ts` 扮演 ACP agent，覆盖：
  - 发出的消息都带 `jsonrpc: "2.0"`；
  - initialize 之后能 new、prompt，结果是 `turn_end completed`；
  - 审批 allow 选中 `allow_once`，deny 选中 `reject_once`，选项都没有时回复 cancelled；
  - `interrupt` 发出 `session/cancel`，挂起的审批被 cancelled，结果是 `turn_end interrupted`；
  - 不支持 loadSession 时续接得到 `resume_unsupported`；
  - `session/load` 期间回放的历史事件排在前面；
  - `fs/read_text_file` 请求得到 -32601；
  - `_kiro/*` 通知被忽略；
  - 不同 sessionId 的事件不会串；
  - 子进程退出 → 会话抛错，之后能重新拉起。

Commit：`feat(agent): generic ACP adapter (Kiro)`

---

### Task 6: 组装、配置、CLI、真实冒烟

**Files:** Create `adapters/index.ts`、`test/adapters-index.test.ts`、`test/real.test.ts`；Modify `store.ts`、`cli.ts`、`agent.ts`、`README.md`

- `store.ts` 的 `Config` 增加 `claude?: { executable?: string }`、`acp?: Record<string, { command: string; args?: string[] }>`。
- `adapters/index.ts`：
```ts
export const DEFAULT_ACP = { kiro: { command: "kiro-cli", args: ["acp"] } };
export function buildAdapters(config: Config, env = process.env): HarnessAdapter[] {
  const acp = { ...DEFAULT_ACP, ...(config.acp ?? {}) };
  const list: HarnessAdapter[] = [new ClaudeAdapter(config.claude ?? {}), new CodexAdapter(), ...Object.entries(acp).map(([name, c]) => new AcpAdapter(name, c))];
  if (env.HARELAY_FAKE === "1") list.push(new FakeAdapter());
  return list;
}
```
  名字冲突时（ACP 配置里用了 `claude` 或 `codex` 这样的名字），启动时抛出明确的错误。
- 给 `HarnessAdapter` 增加可选方法 `shutdown?(): Promise<void>`，`Agent.stop()` 在 `closeAll()` 之后逐个调用（Codex 和 ACP 用它关闭子进程）。
- `cli.ts start`：改用 `buildAdapters(agent config)`，启动时打印可用的 harness，例如 `harnesses: claude, codex, kiro`。
- `adapters-index.test.ts`：默认只有 claude、codex、kiro 三个；设置 `HARELAY_FAKE=1` 后多出 fake；配置里自定义的 ACP 能被加入；名字冲突会抛错。
- `real.test.ts`：没设 `HARELAY_REAL=1` 时整个 `describe.skip`。对每个可用的真实 harness（每个都单独跳过不可用的）在临时目录 cwd 里跑：start，发送 "Reply with exactly the word OK and nothing else."，等到 `turn_end` 且是 completed（超时 120s），断言拼接后的文本里包含 "OK"，然后 close；最后对所有 adapter 调用 shutdown。
- README：新增 "Real harnesses" 一节，说明默认注册的三个 harness、如何在 `$HARELAY_HOME/config.json` 中添加 ACP agent 和指定 claude 可执行文件、用 `HARELAY_FAKE=1` 启用演示用的 harness、用 `HARELAY_REAL=1 bun run test packages/agent/test/real.test.ts` 跑真实冒烟测试（会消耗少量 token），以及审批行为取决于各 harness 自己的权限配置（例如用户规则放行的工具不会触发手机审批）。同时更新 PWA 小节里关于 fake 的说明。

Commit：`feat(agent): register real harness adapters; real smoke test`

---

### Task 7: 端到端走查（控制器执行）

1. `bun run test`、`bun run typecheck` 全部通过；`HARELAY_REAL=1 bun run test packages/agent/test/real.test.ts` 三个 harness 都通过。
2. `bun run serve` 加上 `bun run agent start`（不设 `HARELAY_FAKE`），在浏览器中配对后，对 claude、codex、kiro 分别在一个临时项目目录里做以下事情：
   - 新建会话，问一个问题，确认收到流式回复；
   - 让它创建一个文件（如果触发审批，就点允许），确认文件已创建；
   - 中断一个长回合；
   - 关闭会话后从历史续接，确认历史消息显示出来。
3. 记录每个 harness 的结果和发现的问题，修复后再合并。
