# harelay 设计

日期：2026-12-08
状态：已批准（MVP）

## 1. 目标

让用户在手机上控制运行在自己电脑上的 coding harness（首批：Claude Code、Codex、Kiro CLI）。

- 手机端为结构化聊天界面：发 prompt、看流式回复、批准/拒绝工具调用、中断。
- 可在手机上选择 harness 和项目目录发起新会话，或续接已有的历史会话（resume）。
- 通过云端 relay 中转，手机无需与电脑处于同一网络。
- 提供公共 relay，同时支持自托管；relay 不被信任：手机 ↔ agent 端到端加密。
- 无账号体系：设备密钥即身份。
- 多宿主机：一部手机可同时管理多台电脑（每台运行一个 agent），在一个界面里看到所有机器上的会话。
- 通用：新增 harness 只需实现一个 adapter；凡是支持 ACP（Agent Client Protocol）的 harness，只需添加配置，不用写代码。

### 非目标（v1 不做）

- 推送通知
- agent 之间的互通或会话迁移
- 按项目维度的多 agent 协作（多个 harness 围绕同一项目协同工作）——下一期实现，本期协议与 adapter 设计不为它预留额外抽象
- 实时接管电脑上已打开的 TUI 窗口
- 原始终端（PTY）模式
- 账号、多端同步历史（历史以 harness 本地存储为准）
- 前向保密（见 §5.4 已知限制）
- 原生 App

## 2. 架构

```
 手机 PWA  ──wss──▶  Relay（公共/自托管） ◀──wss──  本地 Agent（harelay CLI）
   │                 无状态，只转发密文                │
   └─────────── E2E：crypto_kx + XChaCha20-Poly1305 ──┘
                                                      ├─ ClaudeAdapter → @anthropic-ai/claude-agent-sdk
                                                      ├─ CodexAdapter  → codex app-server（stdio JSON-RPC）
                                                      └─ AcpAdapter    → kiro-cli acp（及其他 ACP agent）

 一部手机 ↔ N 个 agent（N 台宿主机），每个 agent 可连不同的 relay。
```

技术栈：bun + TypeScript，bun workspaces monorepo。

| 包 | 职责 | 主要依赖 |
|---|---|---|
| `packages/protocol` | 消息类型、加密信封、配对载荷编解码；三端共用 | `libsodium-wrappers-sumo` |
| `packages/relay` | WebSocket 认证与路由；托管 PWA 静态文件 | `Bun.serve`（无其他依赖） |
| `packages/agent` | 用户电脑上的 CLI 与守护进程；管理 harness 会话 | `@anthropic-ai/claude-agent-sdk`、`qrcode-terminal`；`codex`、`kiro-cli` 二进制由用户自行安装 |
| `packages/web` | 手机 PWA | Preact + Vite |

## 3. 身份与配对

### 3.1 设备身份

- 每个设备（agent 或手机）首次运行时生成 Ed25519 密钥对。
- `deviceId` = Ed25519 公钥的 base64url（32 字节），即公钥本身。接收方可直接从 `deviceId` 推出对端公钥。
- 加密所用 X25519 密钥由 Ed25519 密钥派生（`crypto_sign_ed25519_pk_to_curve25519` / `_sk_to_curve25519`）。
- 存储：
  - agent：`$HARELAY_HOME/identity.json`（默认 `~/.harelay`，权限 0600；可通过 `HARELAY_HOME` 在一台电脑上跑多个 agent 做测试）
  - 手机：localStorage（与 IndexedDB 一样，同源的任意 JS 都能读取，安全性相同，但写法更简单）

### 3.2 relay 连接认证

1. 客户端连接 `wss://<relay>/ws`。
2. relay 发送 `{t:"challenge", nonce}`（32 字节随机）。
3. 客户端回复 `{t:"auth", deviceId, sig}`，`sig` = Ed25519 签名(`"harelay-auth-v1:" + nonce`)。
4. relay 验签成功后，把该 socket 登记到 `deviceId` 名下；失败则关闭连接。

已知限制：签名内容不包含 relay 地址，恶意 relay A 可以把 relay B 的 challenge 转给客户端签名，从而以该客户端身份登录 B。影响仅限路由和元数据，消息内容仍是端到端加密的。如需防御，可把 relay URL 纳入签名内容。

relay 认证只证明"连接者持有该私钥"，用于路由寻址和限流；**授权完全在端点完成**（§3.4）。

### 3.3 配对

1. 用户在电脑上运行 `harelay pair`。agent 生成一次性 `pairToken`（32 字节随机，5 分钟过期，仅可使用一次），在终端打印二维码，内容为：
   `https://<relay>/pair#<base64url(JSON{relay, agentId, token, exp})>`
   使用 URL fragment，载荷不会发给 relay 服务器。手机用系统相机扫码即可打开 PWA，PWA 内无需扫码库。
2. PWA 读取 fragment，连接 relay，向 `agentId` 发送加密消息 `pair_request {token, name}`（加密方式同 §4.1；agent 从信封的 `from` 推出手机公钥后解密）。
3. agent 校验 token 存在、未过期、未使用，并在电脑终端提示 `Pair device "<name>" (<id 前缀>)? [y/N]`，用户确认后：将手机加入 `$HARELAY_HOME/peers.json`，作废 token，回复 `pair_ok {agentName}`。
4. PWA 在本地保存该 agent（`agentId`、relay URL、名称）。一部手机可配对多个 agent，一个 agent 也可配对多部手机。

吊销：`harelay unpair <deviceId|name>`，从 `peers.json` 删除。之后来自该设备的消息一律丢弃。

### 3.4 授权

agent 只处理满足以下条件的消息：
- `from` 在 `peers.json` 中（`pair_request` 例外，但必须带有效 token）；
- 解密并通过认证成功（这同时证明了发送方确实持有 `from` 对应的私钥，relay 无法伪造）；
- 通过防重放检查（§4.2）。

不满足的消息静默丢弃，只在本地日志中记录，不回复任何错误详情。

## 4. 协议

### 4.1 信封（relay 可见部分）

```ts
type Envelope = { to: DeviceId; from: DeviceId; box: string /* base64url */ }
```
relay 只读 `to`，并将 `from` 改写为该 socket 已认证的 `deviceId`（防止冒用）。

`box` = `nonce(24B) || XChaCha20-Poly1305(key, nonce, plaintextJSON)`，其中 `key` 为对应方向的会话密钥，由 `crypto_kx_client_session_keys` / `crypto_kx_server_session_keys` 基于双方静态 X25519 密钥派生（agent 作为 server 端，手机作为 client 端）。

### 4.2 防重放

明文统一包含 `{id: string /* 随机 16B */, ts: number /* ms */, ...}`。接收方：
- 拒绝 `|now - ts| > 5 分钟` 的消息；
- 在内存中保存 10 分钟内见过的 `id`，拒绝重复。

shortcut：已见 `id` 不持久化，进程重启后 5 分钟内存在被重放的窗口。如需更强保证，可升级为持久化 id 集或改用 Noise 会话。

### 4.3 应用消息（明文部分）

手机 → agent：

| t | 字段 | 说明 |
|---|---|---|
| `pair_request` | token, name | 配对 |
| `hello` | — | 连接后的首条消息，agent 回 `agent_info` |
| `list_projects` | — | 列出可选项目目录 |
| `list_sessions` | harness, cwd? | 列出历史会话 |
| `start_session` | harness, cwd, resumeId? | 新建或续接会话 |
| `send` | sid, text | 用户输入 |
| `interrupt` | sid | 中断当前回合 |
| `approval_response` | sid, approvalId, decision: `allow`\|`deny`, message? | 审批 |
| `sync` | sid, lastSeq | 重连补发 |
| `close_session` | sid | 结束会话进程 |

agent → 手机：

| t | 字段 |
|---|---|
| `pair_ok` | agentName |
| `agent_info` | agentName, harnesses: 可用的 harness 列表, liveSessions: {sid, harness, cwd, state, resumeId?, lastSeq}[]（lastSeq 用于手机发现自己落后的会话） |
| `projects` | items: {path, lastUsed?}[] |
| `sessions` | harness, items: {id, title, cwd, updatedAt}[] |
| `session_started` | sid, harness, cwd, resumeId?（仅回显请求中的 resumeId；新会话的 resumeId 由 harness 异步产生，经 `agent_info.liveSessions[].resumeId` 获取） |
| `ok` | reqId（send / interrupt / approval_response / close_session 的成功应答） |
| `event` | sid, seq, ev: HarnessEvent |
| `sync_reply` | sid, events: {seq, ev}[], pendingApprovals, truncated: boolean |
| `error` | reqId?, code, message |

所有请求都带 `reqId`（≤128 字符，`sid` 同样），响应原样带回，供手机端匹配。错误码：`bad_request` `bad_cwd` `busy` `harness_unavailable` `no_session` `session_dead` `no_approval` `resume_unsupported` `pair_rejected` `internal`。`pair_rejected` 不带 reqId，由配对进程在通过 token 校验之后的任何失败（被拒绝、超时、保存失败）时发出。

事件大小上限（agent 侧统一裁剪）：`tool_result.output` 8KB，各类 text 64KB，错误信息 4KB；`tool_call` / `approval_request` 的 input 序列化后超过 16KB 时，替换为 `{truncated, preview}`。`sync_reply` 最多 512KB，只保留能装下的最新事件，并置 `truncated: true`。待审批项总量超过预算一半时，返回的副本中 input 缩为 1KB 预览。

流量控制：agent 会把同一会话中连续的 `text_delta` 合并后再发送（50ms 内或累计 4096 字符刷新一次）。

`projects` 的来源 = `$HARELAY_HOME/config.json` 中的 `projects[]`，加上 harness 历史会话中出现过的 cwd，按最近使用时间排序。`start_session` 的 `cwd` 必须是绝对路径、真实存在且是目录，否则返回 `error`。v1 不限制 cwd 只能在 `projects` 内，因为已配对的手机本来就等同于本机用户。

### 4.4 统一事件 `HarnessEvent`

```ts
type HarnessEvent =
  | { k: "user_text"; text: string }                       // 回显用户输入（含历史加载）
  | { k: "text_delta"; text: string }                      // 助手流式文本
  | { k: "text"; text: string }                            // 助手完整文本块
  | { k: "tool_call"; callId: string; tool: string; input: unknown }
  | { k: "tool_result"; callId: string; ok: boolean; output: string /* 截断至 8KB */ }
  | { k: "approval_request"; approvalId: string; tool: string; input: unknown; reason?: string }
  | { k: "approval_resolved"; approvalId: string; decision: "allow" | "deny" }
  | { k: "turn_end"; status: "completed" | "interrupted" | "failed"; error?: string }
  | { k: "session_state"; state: "idle" | "running" | "waiting_approval" | "dead" }
  | { k: "error"; message: string }
```

## 5. Agent

### 5.1 HarnessAdapter 接口

```ts
interface HarnessAdapter {
  readonly name: string                               // "claude" | "codex" | "kiro" | 配置中的 ACP agent 名
  available(): Promise<boolean>                       // 检测 harness 是否已安装、可用
  listSessions(cwd?: string): Promise<SessionInfo[]>
  start(opts: { cwd: string; resumeId?: string }): Promise<HarnessSession>
}
interface HarnessSession {
  readonly resumeId: Promise<string>                  // harness 自己的会话 id，用于之后 resume
  send(text: string): void
  interrupt(): Promise<void>
  respondApproval(approvalId: string, decision: "allow" | "deny", message?: string): void
  close(): Promise<void>
  events: AsyncIterable<HarnessEvent>
}
```

### 5.2 ClaudeAdapter

- 使用 `query({ prompt: AsyncIterable<SDKUserMessage>, options })` 的流式输入模式，使会话进程跨回合常驻；`send()` 向这个输入队列推入一条用户消息。
- options：`cwd`、`resume`、`includePartialMessages: true`、`permissionMode: "default"`、`canUseTool`。
- `canUseTool`：发出 `approval_request`，返回一个 Promise，等手机回复后 resolve 为 `{behavior:"allow", updatedInput: input}` 或 `{behavior:"deny", message}`。不设超时。
  - `AskUserQuestion`：v1 直接 deny，message 为"请直接在回复文本中提问，用户会在聊天中回答"。shortcut：手机端没有选项卡 UI；如需要，后续新增 `question` 事件。
- 消息映射：`stream_event` 中的文本增量 → `text_delta`；`assistant` 消息的 text 块 → `text`，tool_use 块 → `tool_call`；`user` 消息的 tool_result 块 → `tool_result`；`result` → `turn_end`。
- `interrupt()` → `q.interrupt()`。
- 历史：`listSessions({dir, limit: 50})`、`getSessionMessages(id, {dir})`，用于在 resume 时加载历史并转成事件。

### 5.3 CodexAdapter

- 每个 agent 进程启动一个 `codex app-server` 子进程（stdio JSON-RPC），先 `initialize`，所有 Codex 会话复用这一个进程。
- `start`：调用 `thread/start` 或 `thread/resume`，两者都强制带上 `approvalPolicy: "on-request"`、`sandbox: "workspace-write"`、`approvalsReviewer: "user"`（续接别处创建的线程时也一样）。在这个配置下，Codex 在项目目录**内**写文件不会请求审批，只有越出沙箱的操作（写项目外文件、访问网络等）才会发到手机。手机拒绝时回复 `decline`（跳过该命令、回合继续）；因中断、关闭或回合结束而作废的审批回复 `cancel`。带 `grantRoot` 的文件审批（会话级写权限）直接拒绝。不支持的 server 请求回复 -32601。`send` → `turn/start {threadId, input:[{type:"text", text}]}`；`interrupt` → `turn/interrupt`。
- 服务端发来的审批请求（命令执行、文件修改两类）→ 挂起该 JSON-RPC 请求，发出 `approval_request`，收到手机决定后再回复 JSON-RPC。
- 通知映射：agent 消息增量 → `text_delta`；item started/completed → `tool_call` / `tool_result`；turn completed → `turn_end`。
- 历史：`thread/list`、`thread/read`。
- **协议类型**：`codex app-server generate-ts` 会生成 806 个文件，不提交；只手写用到的少量类型（`packages/agent/src/adapters/codex-types.ts`），字段名以生成结果为准（实现时可以在临时目录里重新生成来对照）。app-server 标注为 experimental，升级 Codex 后要重新核对。

### 5.4 AcpAdapter（Kiro CLI 及其他 ACP agent）

- 每个 ACP harness 对应一个子进程（由配置中的 `command` + `args` 启动，Kiro 为 `kiro-cli acp`），一个子进程承载该 harness 的所有会话。不引入 `@agentclientprotocol/sdk`（新版 API 较重），与 Codex 共用自写的 stdio JSON-RPC 客户端（`util/jsonrpc.ts`）。
- 启动后调用 `initialize`，记录 `agentCapabilities`（尤其是 `loadSession`）。
- `start`：调用 `session/new {cwd, mcpServers: []}`；带 `resumeId` 时调用 `session/load {sessionId, cwd, mcpServers: []}`。若 agent 不支持 `loadSession`，返回 `error{code:"resume_unsupported"}`。
- `send` → `session/prompt {sessionId, prompt:[{type:"text", text}]}`，响应中的 `stopReason` 映射为 `turn_end`。
- `interrupt` → `session/cancel` 通知。
- `session/update` 通知映射：`agent_message_chunk` → `text_delta`；`user_message_chunk` → `user_text`（session/load 回放历史时使用）；`tool_call` → `tool_call`；`tool_call_update`（status 为 completed/failed）→ `tool_result`；其余类型（plan、usage 等）v1 忽略。
- `session/request_permission`（agent → client 请求）：挂起请求，发出 `approval_request`。手机回复 `allow` 时选择第一个 `kind = allow_once` 的选项，回复 `deny` 时选择第一个 `kind = reject_once` 的选项，找不到则回 `outcome: cancelled`。v1 不暴露 `allow_always`。
- ACP 的文件系统和终端能力（`fs/*`、`terminal/*`）在 `initialize` 中声明为不支持，由 agent 自己读写文件、执行命令。
- 历史列表：若 agent 声明支持 `session/list`，就调用它；否则返回空列表（`listCommand` 回退方案未实现，Kiro 3.8 原生支持 `session/list`）。两者都没有时，`listSessions` 返回空列表，只是无法续接历史。
- 配置（`$HARELAY_HOME/config.json` 中的 `acp` 字段），内置默认值：
  ```json
  { "acp": { "kiro": { "command": "kiro-cli", "args": ["acp"] } } }
  ```
  用户可以在这里追加其他 ACP agent，不需要改代码。手机回复"允许"时只会选择 `allow_once` 选项，没有就回复 cancelled；"拒绝"依次尝试 `reject_once`、`reject_always`、cancelled。`available()` 的判断方式为：`command` 在 PATH 中存在，且不在最近一次启动失败后的 30 秒退避期内；`initialize` 在后台预热，不阻塞判断（Kiro 冷启动的 initialize 可能超过 5 秒）。真正的启动错误在 `start` / `listSessions` 时暴露。

### 5.5 会话管理

- `SessionManager` 持有 `sid → { adapter session, ring buffer, pendingApprovals }`。`sid` 是 agent 生成的 uuid，与 harness 自身的 `resumeId` 不同。
- ring buffer 保存每个会话最近 2000 条 `{seq, ev}`，`seq` 从 1 开始单调递增。
- 事件广播给已配对手机：agent 每次连上 relay 时，把全部已配对设备加入广播名单；收到 `peer_offline` 时移出；之后该设备再发来任何消息时重新加入。手机 PWA 每次重连 relay 后要向每个 agent 发送 `hello`。
- `sync {sid, lastSeq}`：若缓冲区仍包含 `lastSeq+1`，补发增量；否则 `truncated: true`，返回整个缓冲区，手机端据此重建视图。
- agent 重启后内存会话全部丢失，手机端可通过 `list_sessions` + `start_session{resumeId}` 续接。

已知限制：静态-静态密钥交换没有前向保密。agent 或手机的私钥泄露后，录下的历史密文可以被解密。v2 如有需要，可改为 Noise IK/XX 握手。

### 5.5.1 实测结论（2026-12-08，本机）

- Claude Agent SDK 0.3.337 自带的 CLI 会沿用环境里的 Bedrock 配置，可以直接用；SDK 会加载用户设置（权限规则、hooks），因此被用户规则放行的工具不会触发 `canUseTool`。在 Claude Code 内部启动子进程时，要清除 `CLAUDE_CODE_SESSION_ID` 等会话变量。
- Claude 会话会加载目标项目的 `.claude/settings*.json`（包括 hooks 和放行规则），行为与 `claude -p` 一致，不会弹出"信任此工作区"提示。这是有意接受的风险：只应在自己信任的项目目录里通过手机发起会话。
- `ExitPlanMode` 作为普通审批卡片发到手机（允许即按计划继续），不强制拒绝，否则模型会被困在计划模式里；`AskUserQuestion` 仍然拒绝，并提示模型改用文字提问。Claude 子 agent 的文本不显示，只显示它的工具调用和结果。
- Codex app-server 使用不带 `jsonrpc` 字段的 JSON-RPC；审批走 `item/commandExecution/requestApproval` 和 `item/fileChange/requestApproval`，回复 `{decision: "accept" | "decline"}`。
- Kiro 3.8 ACP 需要 `jsonrpc: "2.0"`；会发出大量 `_kiro/*` 私有通知（忽略即可）；是否请求审批取决于用户的 Kiro 配置。

### 5.6 CLI

```
harelay init [--relay <url>]   # 生成身份，写入 config（默认 ws://127.0.0.1:15478/ws，公共 relay 上线后再改默认值）
harelay pair [--web <url>]     # 打印配对二维码，等待配对完成；--web 指定 PWA 地址（默认由 relay URL 推出，开发时可用 http://127.0.0.1:5173）
harelay start                  # 前台运行：连接 relay，服务会话（注册 claude、codex 和配置里的 ACP harness；设置 HARELAY_FAKE=1 时额外提供 fake，用于演示和测试）
harelay peers                  # 列出已配对设备
harelay unpair <id|name>
```

配置：`$HARELAY_HOME/config.json` = `{ relay: string, name: string /* 默认为 hostname */, projects: string[] /* 在手机上置顶的项目 */, claude?: { executable?: string }, acp?: Record<string, {command, args?}> }`。

会话的项目目录不能是 `$HARELAY_HOME` 或它的上级目录（否则 harness 可能在不经审批的情况下改写 `peers.json`）。

多宿主机：每台电脑各自运行 `harelay init` / `pair` / `start`，各有独立的身份；agent 之间互不感知，也不通信。

## 6. Relay

- `Bun.serve`：`/ws` 为 WebSocket 入口；设置 `STATIC_DIR`（计划 3 中指向 `packages/web/dist`）时，其余路径托管该目录的静态文件，未匹配的路径回退到 `index.html`；未设置时返回 404。
- 状态只有内存中的 `Map<DeviceId, Set<WebSocket>>`，不落盘、不存储消息。
- 路由：收到 `Envelope` 后，若 `to` 在线则转发给它的所有 socket，否则回复 `{t:"peer_offline", to}`。
- 限制：单消息 ≤ 1 MB；每个连接按令牌桶限流，200 条/秒，突发上限 400（桶空即断开）；每个 IP 每分钟 ≤ 30 次认证尝试；认证需在 10 秒内完成。
- 监听地址默认 `127.0.0.1:15478`（可用 `HOST` / `PORT` 覆盖），TLS 由前置的 Caddy/nginx 终止。示例 `Caddyfile` 和 `Dockerfile` 待部署到公网时再提供（未排期）。
- 心跳：`idleTimeout: 60`，Bun 在超时前自动 ping，无响应即断开。
- 部署在反向代理后面时设置 `TRUST_PROXY=1`，此时以 `X-Forwarded-For` 最右侧的 IP 做限流；每个设备最多保持 4 条 socket，超出时关闭最旧的一条；发送缓冲超过 2MB 即断开。
- 已知限制：PWA 由 relay 提供。如果 relay 运营方本身是恶意的，它可以下发篡改过的 JS，窃取手机私钥，端到端加密在这种情况下就失效了。所以 relay 运营方实际上必须被信任，"relay 不可信"只对中转链路成立。缓解方式：自托管 PWA，或者把 PWA 与 relay 分开部署到可信的源（PWA 可以连接任意 relay），后续还可以加入子资源完整性校验或打包成原生 App。
- 客户端存活检测（已实现）：浏览器 WebSocket 无法发送协议层 ping，所以 relay 帧里加了 `{t:"ping"}` / `{t:"pong"}`（只在认证之后有效）。RelayClient 每 20 秒发一次 ping，10 秒内收不到 pong 就丢弃 socket 并重连。

## 7. 手机 PWA

页面：
1. **首页（多机汇总）**：已配对的所有电脑及其在线状态；下方汇总所有在线机器上的活跃会话，每条标注"机器名 · harness · 项目"，等待审批的会话置顶并高亮。
2. **配对页**（`/pair#...`）：确认 agent 名称后完成配对。页面上显示本机设备 ID 的前 12 位，方便与电脑终端的 y/N 提示核对；等待 `pair_ok` 时不设短超时（电脑上要等人确认），但允许用户取消。
3. **机器详情**（单个 agent）：活跃会话、按 harness 分组的历史会话，以及"新建会话"（选 harness + 项目）。
4. **会话页**：消息流（文本、可折叠的工具调用/结果）、审批卡片（允许/拒绝）、输入框、中断按钮。

- 提供 PWA manifest；Service Worker 在上真机时再做（见 §7.1）。
- 审批卡片：收到 `approval_resolved` 后卡片变灰，显示"已允许/已拒绝"；收到 `turn_end`，或 `session_state` 变为 `dead` 时，未处理的卡片显示"已失效"（agent 此时会丢弃待审批项，但不会逐条发送 resolved）。只有 `sync_reply.pendingApprovals` / store 中仍待处理的审批才显示可点击的按钮；如果这些审批对应的请求事件已经不在本地记录里，就把它们追加在消息流末尾。
- 会话忙时（state 不是 idle）禁用发送按钮。agent 对忙碌中的会话会返回 `error{code:"busy"}`。
- 追赶机制：每次 `hello`（重连后，以及每 15 秒的心跳，各 agent 依次进行）都会拿 `liveSessions[].lastSeq` 和本地对比，只对落后的会话串行 `sync`；收到不认识的 sid 的事件时也触发一次 `hello`。`hello` 超时视为电脑离线。
- 每个已配对的 agent 都单独维护连接状态。连接按 relay URL 复用：同一 relay 上的多个 agent 共用一条 WebSocket（信封里的 `to` 区分目标），不同 relay 各开一条连接。重连采用指数退避（1s→30s），重连后对每个打开的会话发送 `sync`。
- 连上后对每个 agent 发送 `hello`，用返回的 `agent_info.liveSessions` 生成首页的汇总列表。
- 已知限制：iOS 上通过相机打开的是 Safari，与"添加到主屏幕"后的 PWA 存储隔离。v1 文档会说明：先添加到主屏幕，再在 PWA 内粘贴配对链接（配对页提供粘贴入口）。

### 7.1 实现要点（计划 3）

- `packages/web`：Preact 11 + `@preact/signals` + Vite；直接复用 `@harelay/protocol`。界面使用中文。
- 模块：`storage`（localStorage 保存身份和已配对 agent）、`net`（每个 relay URL 一个 RelayClient，全局一个 PeerCrypto；`request()` 15 秒超时；每次重连后对每个 agent 发 `hello`，再逐个会话串行 `sync`）、`store`（signals 状态；发现 seq 缺口时触发 sync）、`transcript`（把事件流转换成要显示的消息）、`router`（`/`、`/pair`、`/m/:agentId`、`/s/:agentId/:sid`）、`ui/*`。
- 本地运行（仅监听 127.0.0.1）：`bun run dev` 同时启动 relay 和 Vite 开发服务器；`bun run serve` 先构建，再由 relay 通过 `STATIC_DIR` 托管。
- 配合改动：relay 帧新增 `{t:"ping"}`/`{t:"pong"}`，RelayClient 每 20 秒 ping 一次，10 秒收不到 pong 就重连；电脑端拒绝配对时回复 `error{code:"pair_rejected"}`；静态响应加 CSP（`default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self' ws: wss:; img-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`）、`X-Content-Type-Options: nosniff` 和缓存头（index.html 设 `no-cache`，`/assets/*` 中成功返回的文件设 `immutable`；错误响应一律 `no-cache`；`/assets/` 下不存在的文件返回 404，不回退到 index.html）。
- 本期不做：Service Worker 离线缓存、`deploy/` 示例文件、推送、多语言。

## 8. 故障处理

| 情况 | 行为 |
|---|---|
| relay 断开 | 两端按指数退避重连；agent 上的会话照常运行，事件进入 ring buffer |
| 对端离线 | relay 回 `peer_offline`；手机显示"电脑离线" |
| harness 进程崩溃 | 发出 `error` + `session_state: dead`；手机提供"续接"（使用已知的 `resumeId`） |
| `codex app-server` 或 ACP 子进程退出 | 该 harness 的所有会话标记为 dead；下次 `start_session` 时重新拉起子进程 |
| harness 未安装 | Codex/ACP：命令不在 PATH 时 `agent_info.harnesses` 中不包含它；Claude 只要 SDK 能加载就列出；凭证或登录问题在 `start_session` 或第一轮时以错误暴露 |
| 解密、认证或防重放失败 | 静默丢弃，记入本地日志 |
| 配对被拒绝/过期 | 配对进程回复 `pair_rejected`，手机显示原因；手机端最长等到链接过期后 30 秒 |
| 请求超时 | 显示提示（可能是电脑离线或时钟不准）；`hello` 超时时把电脑标为离线 |
| 审批等待中手机断线 | 审批保持挂起；重连后由 `sync_reply.pendingApprovals` 恢复卡片 |

## 9. 测试

- `protocol`（`bun test`）：加解密往返；篡改 box、错误 from、过期 ts、重复 id 均被拒绝；配对载荷编解码。
- `relay`：在进程内启动 relay 和两个模拟客户端，验证认证成功/失败、路由、`peer_offline`、`from` 改写、消息大小和速率限制。
- `agent`：用 `FakeAdapter`（脚本化事件）跑通完整链路"模拟手机 ↔ relay ↔ agent"：配对、未配对设备被拒、start/send/事件流、审批挂起与恢复、sync 补发与 truncated。
- 适配器映射：录制 Claude SDK 消息、Codex app-server 通知和 Kiro ACP `session/update` 作为 JSON 夹具，测试其到 `HarnessEvent` 的映射；ACP 审批选项映射（allow_once/reject_once/找不到时回 cancelled）。
- 多机：同一 relay 上启动两个 agent，验证一部模拟手机能同时配对两者、消息不串、其中一台离线不影响另一台。
- 真实冒烟（自动，默认跳过）：`HARELAY_REAL=1 bun run test packages/agent/test/real.test.ts` 对每个可用的真实 harness 跑一轮"回复 OK"。
- 端到端冒烟（手动，在开发机上）：真实的 `claude`、`codex` 和 `kiro-cli`，用手机浏览器完成一次配对、对话、审批、中断和续接。多机部分：在同一台电脑上用两个不同的 `HARELAY_HOME` 启动两个 agent，模拟两台宿主机。

## 10. 目录结构

```
harelay/
  package.json            # bun workspaces
  packages/
    protocol/src/{sodium,identity,replay,channel,messages,pairing,relay-client,index}.ts
    relay/src/{server,ratelimit,main}.ts
    agent/src/{cli,store,errors,clamp,ring-buffer,session-manager,pair,agent}.ts
    agent/src/util/{async-queue,jsonrpc,env}.ts
    agent/src/adapters/{types,index,fake,claude,claude-map,codex,codex-map,codex-types,acp,acp-map}.ts
    web/src/...
  deploy/{Caddyfile,Dockerfile}  # 未排期
```

## 11. 后续计划的输入（来自计划 1 的最终审查）

计划 2（真实适配器）必须处理：
- （推迟）`resumeId` 产生后主动推给手机。目前手机通过每 15 秒的 `hello` 中的 `liveSessions[].resumeId` 获取，足够支撑续接。
- 历史回放（`session/load`、`getSessionMessages`）和 harness 主动发起的回合（如压缩上下文）：明确它们是否改变 session state。
- 适配器在交给 `clampEvent` 前要保证字段类型正确（`text`、`output` 必须是字符串），否则整个会话会被标为 dead。
- 适配器处理不了的 server 请求（Codex `requestUserInput`、MCP elicitation；Claude `AskUserQuestion`；ACP `fs/*`、`terminal/*`）必须立即拒绝，不能挂起不回复。（Claude `ExitPlanMode` 改为普通审批卡片，见 §5.5.1。）
- 审批只有允许/拒绝两种：v1 不暴露"本会话内始终允许"和 `allow_always`，后续如需支持要在协议里加字段。
- 工具调用的中间更新（ACP `tool_call_update`、Codex 进度通知）v1 忽略；推理、计划、用量类事件同样忽略。
- `initialize` 握手结果已缓存；历史列表未缓存（手机按项目、按 harness 拉取，数量有限）。
- `adapter.start` 和 `listSessions` 要加超时。
- Codex/ACP 共用一个子进程时，子进程退出要让所有会话的 `events` 抛错，下次 `start` 时重新拉起。

计划 3（PWA）必须处理：
- 直接复用 `@harelay/protocol`：先 `await ready`；每个 relay URL 共用一个 `RelayClient`；全局只用一个 `PeerCrypto("phone")`。
- relay 帧增加 `{t:"ping"}` / `{t:"pong"}`，用于客户端存活检测。
- 请求有 15 秒超时；relay 断线时立即失败；不做自动重试，改为：`agent_info.liveSessions[].lastSeq` 让手机在每次 hello 时发现落后的会话并 sync（重连后、心跳每 15 秒）；检测到 `seq` 有缺口时触发 `sync`。
- 重连后逐个会话串行 `sync`，避免触发 relay 的 2MB 发送缓冲上限。
- 时钟偏差超过 5 分钟时所有消息都会被丢弃；目前只在请求超时的提示文案里说明可能是时钟问题。
- （已实现）配对失败时 agent 回复 `pair_rejected`；手机端配对最长等到链接过期后 30 秒。
- relay 的静态文件响应加上 CSP、`X-Content-Type-Options` 和缓存头。
- （未排期）示例 `deploy/Caddyfile` 和 `Dockerfile`。
