# harelay 第 1 期：数据模型与会话保持 实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 项目、Bot、会话索引都持久化在 agent 端；会话 id 永久不变，agent 重启后会话处于 dormant 状态，打开或发消息时按需唤醒；Bot 有家目录、主聊天和人设指令；手机和浏览器通过 `list_index` / `index_changed` 同步，并在本地缓存。

**Architecture:** 新增 `registry.ts`，负责三个 JSON 文件的读写和校验。SessionManager 改为选项对象构造，会话 id 来自 registry 中的 `SessionRecord`，新增 `dormant` 状态和按需唤醒。HarnessAdapter 的 `start` 增加 `instructions`，三个适配器各自注入。Agent 新增 registry 相关的请求处理和广播。网页端 store 和 net 改为以 index 为准，并按电脑缓存到 localStorage。现有手机页面要继续可用。

**Tech Stack:** bun 1.3、TypeScript 7、现有的 `@harelay/protocol`、`@harelay/agent`、`@harelay/web`。

**规格：** `docs/superpowers/specs/2026-12-09-harelay-workspace-design.md` §3

**运行环境提示：** 只用 bun。测试用 `bun run test`（设置了 NO_PROXY）；类型检查用 `bun run typecheck`；网页构建用 `bun run --cwd packages/web build`。relay 默认端口 15478。TS 7 不能通过布尔别名做类型收窄。每个任务一次提交，只 stage 改动的文件。

---

## 文件结构

```
packages/protocol/src/messages.ts          # 改：SessionState 加 dormant；新增 Project/Bot/SessionRecord/IndexSession 类型与消息
packages/agent/src/registry.ts             # 新：projects/bots/sessions 三个 JSON 的读写、校验、防抖写盘
packages/agent/src/session-manager.ts      # 改：选项对象构造；持久 id；dormant；按需唤醒；标题；归档
packages/agent/src/adapters/types.ts       # 改：start opts 加 instructions?
packages/agent/src/adapters/{claude,codex,acp,fake}.ts  # 改：注入 instructions
packages/agent/src/agent.ts                # 改：新请求处理、index_changed 广播、branch、bot 家目录
packages/agent/test/{registry,session-persist,instructions}.test.ts
packages/agent/test/e2e.test.ts            # 改：重启保持、registry 请求
packages/web/src/lib/{store,net,storage}.ts  # 改：index、缓存
packages/web/src/ui/{parts,Home,Machine,Session}.tsx  # 改：dormant 显示、兼容 index
packages/web/test/{store,net}.test.ts
```

---

### Task 1: 协议类型

**Files:** Modify `packages/protocol/src/messages.ts`

在 `messages.ts` 中：

```ts
export type SessionState = "idle" | "running" | "waiting_approval" | "dead" | "dormant";

export interface Project { id: string; name: string; path: string; color: string; createdAt: number }
export interface Bot { id: string; name: string; avatar: string; color: string; harness: string; instructions: string; mainSessionId?: string; createdAt: number }
export interface SessionRecord { id: string; harness: string; cwd: string; projectId?: string; botId?: string; title: string; titleLocked?: boolean; resumeId?: string; createdAt: number; updatedAt: number; archived?: boolean }
export interface IndexSession extends SessionRecord { state: SessionState; lastSeq: number }
export interface Index { projects: (Project & { branch?: string })[]; bots: Bot[]; sessions: IndexSession[] }
```

`PhoneToAgent` 增加以下变体（都带 `reqId: string`）：
```ts
| { t: "list_index"; reqId: string }
| { t: "project_add"; reqId: string; path: string; name?: string; color?: string }
| { t: "project_update"; reqId: string; id: string; name?: string; color?: string }
| { t: "project_remove"; reqId: string; id: string }
| { t: "bot_add"; reqId: string; name: string; avatar: string; color: string; harness: string; instructions: string }
| { t: "bot_update"; reqId: string; id: string; name?: string; avatar?: string; color?: string; harness?: string; instructions?: string }
| { t: "bot_remove"; reqId: string; id: string }
| { t: "bot_open"; reqId: string; id: string }
| { t: "session_update"; reqId: string; sid: string; title?: string; archived?: boolean }
```
`start_session` 增加 `projectId?: string; botId?: string`，并把 `cwd` 改为可选（有 projectId 或 botId 时可以不传）。

`AgentToPhone` 增加：
```ts
| { t: "index"; reqId: string; index: Index }
| { t: "index_changed" }
```
`agent_info.liveSessions` 的类型改为 `IndexSession[]`（`LiveSession` 类型改为 `IndexSession` 的别名，避免破坏现有导入）。

`ErrorCode` 增加 `"resume_failed" | "not_found"`。

运行 `bun run typecheck`，修复这些类型变动带来的编译错误（预计只在 `session-manager.ts` 的 `live()` 和网页端的 store 里，临时给出最小兼容实现，后续任务会补全），然后跑 `bun run test` 确认全部通过。

Commit：`feat(protocol): index, project, bot and session-record messages; dormant state`

---

### Task 2: registry

**Files:** Create `packages/agent/src/registry.ts`、`packages/agent/test/registry.test.ts`

```ts
export interface RegistryOptions { home: string; debounceMs?: number /* 默认 500 */ }
export class Registry {
  constructor(o: RegistryOptions)                // 同步读取 projects.json / bots.json / sessions.json，文件缺失或损坏时视为空（损坏时把原文件改名为 *.corrupt-<ts> 保留）
  projects(): Project[]; bots(): Bot[]; sessions(): SessionRecord[]
  addProject(input: { path: string; name?: string; color?: string }): Project   // 校验见下
  updateProject(id, patch: { name?; color? }): Project
  removeProject(id): void
  addBot(input: { name; avatar; color; harness; instructions }, harnesses: string[]): Bot  // 同时创建 botHome(id)，0700
  updateBot(id, patch, harnesses: string[]): Bot
  removeBot(id): void                            // 保留家目录
  botHome(id): string                            // join(home, "bots", id)
  upsertSession(r: SessionRecord): void          // 按 id 覆盖
  patchSession(id, patch: Partial<SessionRecord>): SessionRecord
  session(id): SessionRecord | undefined
  flush(): void                                  // 立即写盘（Agent.stop 时调用）
  onChange(cb: () => void): void                 // 任何变更后（写盘前）回调
}
```

校验（全部抛 `HarelayError("bad_request", 中文说明)`，找不到时抛 `HarelayError("not_found", ...)`）：
- `path`：必须是字符串且为绝对路径、已存在的目录；用 `realpathSync` 解析后，不能等于 `realpath(home)`，也不能是它的上级；同一个 realpath 只能注册一次。保存的 `path` 是用户输入的原样路径。
- `name`：项目名默认取目录名，不超过 60 字；Bot 名必填，不超过 40 字。
- `color`：`/^#[0-9a-f]{6}$/i`；项目不传时从固定色板里轮流取。
- `avatar`：不超过 8 个字符（emoji）。
- `harness`：必须在传入的 `harnesses` 列表中。
- `instructions`：不超过 8000 字。

写盘用 `store.ts` 现有的 `writePrivate`（把它导出），防抖 `debounceMs`。`sessions.json` 只写 `SessionRecord`，不写 state。

测试 `registry.test.ts`：
- 各类 CRUD 能往返；重新 `new Registry({home})` 后数据还在；
- 路径校验：相对路径、不存在、是文件、等于 home、是 home 的上级、重复（包括通过符号链接指向同一个目录）都被拒；
- 删除 Bot 后家目录保留；家目录权限是 0700；
- 文件损坏时视为空，并且保留 `.corrupt-*` 文件；
- 防抖：连续 10 次 `patchSession` 只写一次（用 `debounceMs: 20` 并 spy `writePrivate`，或者检查 mtime 次数）；`flush` 立即写盘；
- `onChange` 被调用。

Commit：`feat(agent): persistent registry for projects, bots and session records`

---

### Task 3: SessionManager 持久化与 dormant

**Files:** Modify `packages/agent/src/session-manager.ts`、所有构造 SessionManager 的地方（`agent.ts` 和测试）；Create `packages/agent/test/session-persist.test.ts`

1. **构造函数改为选项对象**：
```ts
export interface SessionManagerOptions {
  adapters: HarnessAdapter[];
  broadcast: (m: AgentToPhone) => void;
  registry?: Registry;            // 不传时使用内存中的临时 registry（测试用；见下）
  bufferSize?: number; onError?: (e: unknown) => void; coalesceMs?: number;
  timeouts?: { startMs?: number; listMs?: number; availableMs?: number };
  forbiddenRoots?: string[];
  allowedRoots?: string[];        // forbiddenRoots 的例外（Bot 家目录所在的 $HARELAY_HOME/bots）
}
constructor(o: SessionManagerOptions)
```
没有传 registry 时，用 `new Registry({ home: mkdtempSync(...) })` 生成一个临时目录里的 registry，这样现有测试只需要改构造方式。更新所有调用点和测试。

2. **持久 id**：`start(harness, cwd, opts: { resumeId?, projectId?, botId?, instructions?, sid? })`。
   - 不带 `sid` 时新建：生成 `SessionRecord`（`title: "新会话"`），`registry.upsertSession`，然后启动 harness。
   - 拿到 `resumeId` 后用 `patchSession` 写入。
   - 第一条 `user_text` 到来、且 `titleLocked` 不为真时，把 `title` 设为前 40 个字符（去掉换行）。
   - 每个 `turn_end` 时更新 `updatedAt`。

   原来的 `start(harness, cwd, resumeId?)` 签名要改，同时更新 `agent.ts` 里的调用。

3. **启动时加载**：构造时，对每个未归档的 `SessionRecord` 建立一个 `Live`：`state: "dormant"`，`session: null`，ring 为空。`live()` 改名为 `index()`，返回 `IndexSession[]`（registry 中所有未归档的会话，加上内存里的 state 和 lastSeq）。保留一个 `live()` 别名，返回同样的数据，供现有调用点使用。

4. **按需唤醒** `wake(sid): Promise<void>`：
   - 状态是 dormant 时，调用 `adapter.start({ cwd, resumeId, instructions })`，其中 `instructions` 来自 Bot；Bot 的查找通过构造选项里的 `resolveInstructions?: (rec: SessionRecord) => string | undefined` 回调，由 Agent 提供。
   - 成功后挂上 session，启动 pump，状态改为 idle；历史事件由 pump 正常写入 ring。
   - 失败时抛 `HarelayError("resume_failed", message)`，状态保持 dormant。
   - 用 `Map<sid, Promise>` 去重：并发调用共享同一个 promise。
   - 状态是 dead 时同样可以唤醒（替代原来的"续接"流程）：会话 id 不变，ring 保留旧事件，新的 pump 接在后面继续写。
   - 记录里没有 `resumeId` 时，不传 `resumeId`，按新会话启动。
5. `sync(sid, …)`、`send(sid, …)` 遇到 dormant 或 dead 的会话时先 `await wake(sid)`。因此 `sync` 和 `send` 都要改为 async，同步更新 `agent.ts` 中的调用。`approve` 和 `interrupt` 遇到 dormant 时抛 `session_dead`。
6. **归档** `update(sid, { title?, archived? })`：
   - 改标题时同时设置 `titleLocked: true`；
   - 归档时先 close 会话（如果有进程），再从内存移除，最后 `patchSession({ archived: true })`；
   - 取消归档（`archived: false`）时重新以 dormant 状态加入内存。
7. 以前"续接时把同 resumeId 的 dead 会话丢掉"的逻辑删掉：现在同一个会话 id 就是同一个 harness 会话，续接已有记录时直接 `wake`。`start_session` 请求带 `resumeId` 时，先在 registry 里找有没有相同 harness、相同 resumeId 的记录：有就 `wake` 那一条并返回它的 sid；没有才新建（从 harness 自己的历史里续接、但 harelay 还没有记录的会话）。

测试 `session-persist.test.ts`（用 FakeAdapter；`FakeAdapter.start` 带 resumeId 时要 push 一条 `user_text "[history]"` 模拟历史回放，在本任务里一并修改 fake.ts）：
- 新建会话后，registry 里有记录，标题由第一条消息生成；
- 用同一个 home 新建 SessionManager（模拟重启），会话是 dormant，sid 不变；
- 对 dormant 会话 `send` 会唤醒，adapter 收到的 resumeId 正确，回复正常，sid 不变；
- `sync` 会唤醒，历史事件出现在结果中；
- 并发的 `sync` 和 `send` 只调用一次 `adapter.start`；
- 唤醒失败时得到 `resume_failed`，状态保持 dormant；
- 归档后从 `index()` 消失，重启后也不出现；取消归档后变成 dormant；
- 改名后 `titleLocked` 为真，之后的消息不再改标题；
- `start_session` 带已有的 resumeId 时复用同一条记录。

Commit：`feat(agent): persistent session ids, dormant sessions with on-demand wake`

---

### Task 4: 人设指令注入

**Files:** Modify `adapters/types.ts`、`claude.ts`、`codex.ts`、`acp.ts`、`fake.ts`；Create `test/instructions.test.ts`

- `HarnessAdapter.start(opts: { cwd: string; resumeId?: string; instructions?: string })`。
- **Claude**：`instructions` 不为空时，传 `systemPrompt: { type: "preset", preset: "claude_code", append: instructions }`。先在 `node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts` 中确认 `systemPrompt` 的类型；如果 preset 的写法不同，以 d.ts 为准，并在提交说明里写清楚。
- **Codex**：在 `/tmp/harelay-plan2/codex-ts/v2/ThreadStartParams.ts` 中查找开发者指令字段（`developerInstructions`、`baseInstructions` 之类）。找到就在 `thread/start` 和 `thread/resume` 中传入；找不到就用和 ACP 一样的前缀方式，并在代码注释里说明原因。如果那个目录已经不存在，先运行 `codex app-server generate-ts --out /tmp/harelay-plan2/codex-ts` 重新生成。
- **ACP**：会话的第一条 `send` 在文本前加上 `[角色设定]\n${instructions}\n[/角色设定]\n\n`。续接的会话不加（它的历史里已经有了）。
- **Fake**：记录收到的 `instructions`，供测试断言。
- 测试：分别断言 Claude（注入的 `query` 收到的 options）、Codex（fake-rpc 收到的 `thread/start` 参数，或者第一条消息的前缀）、ACP（第一条 prompt 的前缀；第二条不加前缀；续接时不加）。

Commit：`feat(agent): inject bot instructions into Claude, Codex and ACP sessions`

---

### Task 5: Agent 请求处理与广播

**Files:** Modify `agent.ts`；Test `e2e.test.ts`

- `Agent` 创建 `Registry({ home })`。SessionManager 的选项：
  - `registry`；
  - `forbiddenRoots: [home]`；
  - `allowedRoots: [join(home, "bots")]`，规则为：cwd 位于 allowedRoots 之内时，不受 forbiddenRoots 限制，但只允许正好是某个已注册 Bot 的家目录，由 Agent 在 `start_session` 里校验；
  - `resolveInstructions: rec => rec.botId ? registry.bots().find(b => b.id === rec.botId)?.instructions : undefined`。
- `registry.onChange` 去抖 200ms 后，broadcast `{ t: "index_changed" }`。SessionManager 的状态变化（会话 state 改变）也要触发，只在 state 值真的变化时触发。
- **请求处理**：
  - `list_index` → `{ t: "index", reqId, index }`。`index.projects` 带 `branch`：读取 `join(path, ".git/HEAD")`，匹配 `ref: refs/heads/(.+)`；读不到就省略。
  - `project_add`、`project_update`、`project_remove`、`bot_add`、`bot_update`、`bot_remove`、`session_update` → 调用 registry 或 SessionManager 的相应方法，然后回复 `index`。
  - `bot_open`：Bot 有 `mainSessionId` 且对应记录存在、没有归档时，返回那个会话（`session_started`，不唤醒，等打开时再 sync）；否则在 Bot 的家目录用 Bot 的 harness 新建会话，把 `mainSessionId` 写回 Bot，再返回。
  - `start_session`：
    - 带 `projectId` 时，cwd 默认用项目路径；
    - 带 `botId` 且不带 `projectId` 时，cwd 用 Bot 的家目录；
    - 带 `botId` 时，从 Bot 取 `instructions`，并在记录里写上 `botId`；
    - 显式传了 `cwd` 时以传入为准，但仍然要经过 forbiddenRoots 的校验。
  - `agent_info.liveSessions` 改为 `sessions.index()`。
- `Agent.stop()` 在 shutdown 之前调用 `registry.flush()`。
- e2e 新增用例：
  - 添加项目后其他手机收到 `index_changed`；`list_index` 返回项目和分支（在临时目录里 `git init` 并提交一次）；
  - `bot_add` 创建家目录；`bot_open` 两次返回同一个 sid；Bot 参与项目的会话 cwd 是项目路径、记录里有 botId、FakeAdapter 收到了 instructions；
  - **重启保持**：stop agent → 用同一个 home 新建 Agent → `list_index` 里会话是 dormant 且 sid 不变 → `send` 唤醒并得到回复；
  - 在 Bot 家目录之外的 `$HARELAY_HOME` 子目录开会话被拒；
  - `session_update` 归档后从 index 消失。

Commit：`feat(agent): index requests, project/bot management, persistent sessions over the wire`

---

### Task 6: 网页端 index 与缓存

**Files:** Modify `packages/web/src/lib/{store,net,storage}.ts`、`ui/parts.tsx`、`ui/Home.tsx`、`ui/Machine.tsx`、`ui/Session.tsx`；Test `web/test/{store,net}.test.ts`

- **store**：
  - 每个 agent 新增 `projects`、`bots`；`applyIndex(agentId, index)` 用 index 覆盖项目、Bot 和会话元数据，并沿用 `applyAgentInfo` 现有的语义（`ensureSession` 保留已有事件；返回 lastSeq 落后的 sid 列表）。
  - `applyAgentInfo` 改为调用 `applyIndex` 中处理会话的那部分，保持兼容。
  - `SessionView` 增加 `title`、`projectId?`、`botId?`。
- **net**：
  - `refresh()` 改为先发 `list_index`；agent 回复 `bad_request`（旧版 agent 不认识这个消息）时，退回到 `hello`。
  - 收到 `index_changed` 时去抖 300ms，再 refresh。
  - 新增方法：`addProject`、`updateProject`、`removeProject`、`addBot`、`updateBot`、`removeBot`、`openBot`（返回 sid）、`updateSession`；`startSession` 增加 `projectId` 和 `botId`。
- **缓存**（storage.ts）：
  - `saveCache(kv, agentId, { index, openTabs, activeTab })`、`loadCache(kv, agentId)`，键名 `harelay.cache.<agentId>`，上限 512 KB，超过就只保存 index。
  - net 每次 applyIndex 之后做防抖保存（这一期 `openTabs` 先存空数组，第 2 期再用上）。
  - 应用启动时，在 `addAgent` 之后从缓存恢复 index，标记为未确认，在线后再刷新。
- **现有手机页面的兼容**：
  - `StateBadge` 增加 `dormant: ["休眠", ""]`；
  - Session 页对 dormant 会话照常显示输入框，可以直接发送（会自动唤醒）；
  - dead 会话的"续接"按钮改为直接 `sync`（agent 端自动唤醒），不再调用 `startSession`；
  - 列表标题改为显示 `title`，不再只显示目录名；
  - Machine 页的会话列表显示 dormant 的会话。
- 测试：
  - store：applyIndex 覆盖项目、Bot 和会话；dormant 会话出现在 index 中；
  - net：`index_changed` 触发 refresh（去抖）；旧版 agent 退回 hello；
  - storage：缓存往返、超过上限的处理、损坏时返回 null；
  - net 用真实的 agent 和 relay 跑一遍：添加项目，另一部手机收到；重启 agent 后会话仍在、可以发消息。

Commit：`feat(web): index-based store with per-computer cache; dormant sessions in existing pages`

---

### Task 7: 走查（控制器执行）

1. `bun run test`、`bun run typecheck`、`bun run --cwd packages/web build` 全部通过；`HARELAY_REAL=1` 冒烟测试通过。
2. 用真实 harness 在浏览器里验证：用现有手机页面新建一个 Claude 会话并发消息 → 重启 agent → 刷新页面，会话仍在、显示"休眠" → 发消息，自动唤醒，回复里能记得上下文。
3. 通过 e2e 或 PhoneSim 脚本添加项目和 Bot，确认 `$HARELAY_HOME` 中三个 JSON 文件的内容。PC 端界面在第 2 期才做，这一期界面上看不到项目和 Bot 的管理入口。
