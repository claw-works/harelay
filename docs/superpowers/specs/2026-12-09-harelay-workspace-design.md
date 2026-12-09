# harelay 工作台设计：会话保持、项目、Bot、PC 端三栏界面、Workspace

日期：2026-12-09
状态：已批准
前置：`2026-12-08-harelay-design.md`（MVP 已合并）

## 1. 目标

- **会话保持**：刷新页面或重开浏览器后，会话列表、打开的标签页和聊天记录都还在；agent 重启后，之前的会话 id 不变，打开或发消息时自动续接同一个会话。
- **项目**：用户在界面上显式添加电脑上的目录作为项目；会话归属于项目。
- **Bot**：带人设的长期助手，有名字、头像、默认 harness 和人设指令，有自己的家目录和一个长期的"主聊天"；可以参与项目（在项目目录里开会话），但不归属于项目。
- **PC 端三栏界面**：左栏是导航（项目、Bot、按状态分组的会话），中栏是多标签的聊天和文件，右栏是 workspace（文件、变更）。
- **Workspace**：浏览项目或 Bot 目录的文件，可以简单编辑并保存，查看 git 变更和 diff。

手机端界面的重新设计放到之后单独做；这一版里窄屏继续使用现有的手机页面。

### 非目标

- git worktree、暂存、提交、回滚
- 定时任务（自动化）
- Bot 之间的协作（下一期的"按项目维度多 agent 协作"）
- 文件删除、重命名，以及在 workspace 里新建目录
- 文件监听（v1 用轮询）

## 2. 拆分与顺序

| 期 | 内容 | 依赖 |
|---|---|---|
| 1 | 数据模型与会话保持（以 agent 端为主，网页端只改 store 和 net） | — |
| 2 | PC 端三栏界面（暂时不含右栏） | 1 |
| 3 | Workspace 面板与文件、git 接口 | 1、2 |

每期一份实现计划，做完都能独立使用。

## 3. 第 1 期：数据模型与会话保持

### 3.1 存储（agent 端，`$HARELAY_HOME`，以 agent 为准）

所有文件都用现有的 `writePrivate` 写入：0600 权限，先写临时文件再改名，保证原子性。

```ts
// projects.json
interface Project { id: string; name: string; path: string; color: string; createdAt: number }
// bots.json
interface Bot { id: string; name: string; avatar: string /* emoji */; color: string; harness: string;
                instructions: string; mainSessionId?: string; createdAt: number }
// sessions.json
interface SessionRecord { id: string; harness: string; cwd: string; projectId?: string; botId?: string;
                          title: string; resumeId?: string; createdAt: number; updatedAt: number; archived?: boolean }
```

- `id` 都是 `crypto.randomUUID()`。
- `Project.path` 的校验：必须是绝对路径、真实存在的目录；经过 `realpath` 解析后，不能等于 `$HARELAY_HOME`，也不能是它的上级目录（与现有的 `forbiddenRoots` 相同）。同一个 `realpath` 只能注册一次。
- 删除项目只移除记录，不动目录里的文件；已有会话的 `projectId` 保留，界面上显示为"已移除的项目"。
- Bot 的家目录是 `$HARELAY_HOME/bots/<id>/`，权限 0700，创建 Bot 时一并建好。这个目录是 `$HARELAY_HOME` 的子目录，`forbiddenRoots` 检查需要为它开一个例外：在 Bot 自己的家目录里开会话是允许的。删除 Bot 时移除记录，保留目录（目录里可能有 Bot 的产出）。
- Bot 的字段限制：`name` 不超过 40 字，`instructions` 不超过 8000 字；`harness` 必须是已注册的 harness 名称。
- 会话索引在以下时机写盘：创建会话、拿到 `resumeId`、标题变化、归档、每个回合结束（更新 `updatedAt`）。写盘做 500ms 防抖。

### 3.2 会话生命周期

- `SessionManager` 的会话 id 改为使用 `SessionRecord.id`。新建会话时先写入索引，再启动 harness。
- agent 启动时读取 `sessions.json`，未归档的会话以 **`dormant`** 状态加入内存。这是 `SessionState` 新增的一个值，表示没有对应的 harness 进程。
- **按需唤醒**：对一个 `dormant` 会话发 `sync`、`send` 或 `start_session` 时，agent 用 `adapter.start({ cwd, resumeId })` 续接，状态变为 `idle`；续接时回放的历史事件进入 ring buffer，然后再处理这个请求。没有 `resumeId` 的 dormant 会话（创建后从没发过消息）直接以新会话启动。唤醒失败时返回 `error{code:"resume_failed"}`，会话保持 dormant。
- 同一个会话的唤醒有去重：并发的 `sync` 和 `send` 共享同一个正在进行的启动。
- `sync` 只有在该会话的事件缓冲区为空时（即 agent 重启后）才会唤醒；同一进程内因关闭或空闲回收而休眠的会话，缓冲区里已有完整记录，查看时不会重新拉起进程。
- `close_session` 让会话回到 dormant（关闭进程，保留在列表中）；只有归档才隐藏。空闲超过 30 分钟（没有运行中的回合、没有待审批项）的会话会被自动回收为 dormant。
- 每个会话的事件缓冲区有一个 `epoch`：agent 进程中每个会话只生成一次，休眠、唤醒都不变，永不为空；agent 重启后变化。手机发现 epoch 变化时清空本地事件，从 0 重新 sync（因为重启后序号从 1 开始）。
- 删除 Bot 时，归档所有 cwd 位于其家目录内的会话。
- `list_index` 最多返回最近更新的 300 个未归档会话。
- harness 进程崩溃（会话变成 `dead`）时，可以像现在一样手动"续接"；续接成功后沿用同一个会话 id。
- **标题**：取第一条 `user_text` 的前 40 个字符；没有的话用"新会话"。用户可以改名，改过之后不再自动更新。
- **归档**：设置 `archived`，从内存里移除；harness 进程先 close。归档后不在会话列表中显示，但可以按项目查看已归档的会话并恢复。

### 3.3 Bot 的人设指令

| harness | 注入方式 |
|---|---|
| claude | SDK `query` 的 `systemPrompt: { type: "preset", preset: "claude_code", append: instructions }`（选项名称以 `sdk.d.ts` 为准） |
| codex | `thread/start` 的开发者指令参数（字段名对照 `codex app-server generate-ts` 的输出确认；没有这个字段时，退回到和 ACP 一样的方式） |
| ACP | 会话的第一条用户消息前加一段 `[角色设定]\n<instructions>\n[/角色设定]\n\n` |

- Bot 的**主聊天**：harness 用 Bot 的 `harness`，cwd 是 Bot 的家目录，`botId` 是这个 Bot；创建后把会话 id 写进 `mainSessionId`。主聊天如果被归档，下次打开 Bot 时会新建一个主聊天。
- Bot **参与项目**：在项目里新建会话时选择这个 Bot，会话的 `cwd` 是项目路径，`projectId` 是这个项目，`botId` 是这个 Bot，人设指令照常注入。

### 3.4 协议增量

手机 → agent（都需要带 `reqId`）：

| t | 字段 | 应答 |
|---|---|---|
| `list_index` | — | `index {projects: (Project & {branch?})[], bots, sessions: (SessionRecord & {state, lastSeq})[]}`；`branch` 由 agent 读取项目的 `.git/HEAD` 得到 |
| `project_add` | path, name?, color? | `index` |
| `project_update` | id, name?, color? | `index` |
| `project_remove` | id | `index` |
| `bot_add` | name, avatar, color, harness, instructions | `index` |
| `bot_update` | id, 可改字段 | `index` |
| `bot_remove` | id | `index` |
| `bot_open` | id | `session_started`（主聊天，必要时新建） |
| `session_update` | sid, title?, archived? | `index` |
| `start_session` | 新增 projectId?, botId? | `session_started`；cwd 默认取 project.path 或 Bot 的家目录 |

agent → 手机：

- `index_changed {}`：广播通知。手机收到后发 `list_index` 拉取最新数据，做 300ms 去抖。
- `agent_info` 保留，但 `liveSessions` 改为 `list_index` 中 `sessions` 的同一份数据（包括 dormant）。

所有字符串都要做长度限制和类型校验，规则沿用现有 `SessionManager` 的写法。

### 3.5 网页端

- store 新增 `projects`、`bots` 和 `index`（会话记录加实时状态），以及 `openTabs: { kind: "session" | "file" | "diff", ... }[]` 和 `activeTab`。
- `localStorage` 按电脑分别缓存 index 和 openTabs（键名 `harelay.cache.<agentId>`），启动时先用缓存渲染，再用 `list_index` 覆盖。聊天事件不缓存，打开标签时再 `sync`。
- `Net`：新增上面这些请求；`refresh()` 改为调用 `list_index`；收到 `index_changed` 时触发去抖后的 `refresh`。

## 4. 第 2 期：PC 端三栏界面

宽度 ≥ 1024px 时使用 `ui/desktop/*`，窄屏继续使用现有页面。断点在加载时判断，窗口跨过断点时切换。

### 4.1 左栏（宽 260px，可收起）

自上而下：

1. 搜索框（⌘K 聚焦），实时过滤会话标题、项目名和 Bot 名。
2. **项目**：每行是色点、名称、git 分支（来自 `list_index` 返回的 `branch?` 字段，agent 读取 `.git/HEAD` 得到，读不到就省略）。点击切换"按项目筛选"；"＋"打开添加项目的对话框：上面是历史目录候选（现有的 `projects()` 列表），下面是手动输入路径的输入框。
3. **Bots**：头像（emoji 加底色）和名称；有会话在等审批时显示红点。点击执行 `bot_open`，"＋"打开 Bot 编辑对话框。
4. **会话**：分三组——"需要你"（`waiting_approval`）、"运行中"（`running`）、"空闲"（`idle`、`dormant`、`dead`；dormant 的图标显示为灰色，dead 显示为红色）。"空闲"组可以折叠。每一行显示 harness 图标（或 Bot 头像）、标题、项目名和相对时间；右键菜单有"改名""归档""在新标签打开"。
5. 底部：电脑切换器（名称加在线状态，下拉切换已配对的电脑，也可以从这里"配对新电脑"），以及设置。

### 4.2 中栏

- **标签栏**：显示打开的会话（以及第 3 期的文件标签和 diff 标签），带状态图标；可以关闭，"＋"新建会话。打开的标签会持久化。
- **面包屑**：harness · 路径 · 分支；如果是 Bot 参与的会话，再显示 Bot 头像和名字。
- **消息流**：复用现有的 transcript 和 ItemView。
- **输入框**：Enter 发送，Shift+Enter 换行；运行中时按钮变成"中断"；会话 dormant 时可以直接发消息（触发唤醒）。
- **新建会话对话框**：目标（项目列表或某个 Bot 的家目录）、harness、可选的"以某个 Bot 身份参与"（仅在目标是项目时显示），然后确认。
- **Bot 编辑对话框**：名称、头像（从预设 emoji 里选，加底色）、默认 harness、人设指令（多行文本）；删除需要二次确认。

### 4.3 快捷键

⌘K 搜索，⌘N 新建会话，⌘W 关闭当前标签，⌘1–9 切换到第 N 个标签，Esc 关闭对话框。

## 5. 第 3 期：Workspace 面板

### 5.1 界面

- 右栏宽 300px，可以拖动调整、可以收起，有"文件"和"变更"两个标签。作用对象是当前会话的根目录（项目路径，或 Bot 的家目录）；在左栏按项目筛选时，作用对象换成那个项目。
- **文件**：
  - 树状懒加载；默认隐藏 `.git`、`node_modules`、`dist`、`.DS_Store`，可以切换为显示隐藏文件。
  - 点击文件，在中栏打开文件标签。文本文件只读显示，带语法高亮（用一个轻量的高亮库，在计划里选定）；点"编辑"切到 `<textarea>` 编辑，⌘S 保存。
  - 二进制或超过 512 KB 的文件只显示"无法预览"（relay 单帧上限 1 MiB，加密和 base64 之后 512 KB 是安全上限）。
  - git 状态有变化的文件标注 M、A、?? 等。当前会话在运行时，每 5 秒轮询一次 `git_status`，空闲时 30 秒一次。
- **变更**：列出 `git status`，显示当前分支；点击某个文件，在中栏打开 diff 标签，显示统一 diff 并按增删着色。

### 5.2 协议

| t | 字段 | 应答 |
|---|---|---|
| `fs_list` | root, path | `fs_entries {entries: {name, kind: "file"\|"dir"\|"link", size?}[]}`，最多 2000 项 |
| `fs_read` | root, path | `fs_file {content?, hash, size, binary: boolean}` |
| `fs_write` | root, path, content, baseHash? | `fs_written {hash}` |
| `git_status` | root | `git_status {branch?, entries: {path, status}[]}`，最多 2000 项 |
| `git_diff` | root, path? | `git_diff {diff, truncated}`，截断到 256 KB |

`root` 的格式为 `{ project: id }` 或 `{ bot: id }`。

### 5.3 安全约束（agent 端强制执行）

- `root` 只能解析到已注册项目的 `path`，或 Bot 的家目录；不接受任意路径。
- `path` 必须是相对路径。先 `resolve(root, path)` 再取 `realpath`，结果必须等于 root 的 realpath 或在它之内；目标文件不存在时，检查它的父目录的 realpath。用这个办法防止 `..` 和符号链接逃逸。
- 拒绝写入：`$HARELAY_HOME` 及其内部（Bot 自己的家目录除外）、任何 `.git/` 路径段、root 之外的任何位置。
- 写入只能修改已有的文件，或者在已有目录里新建文件；不支持删除。写入后的内容不超过 512 KB；读取不超过 512 KB。
- 二进制判断：前 8000 字节里出现 NUL 字节即视为二进制。
- 防覆盖：`hash` 是 SHA-256。`baseHash` 和磁盘上当前内容的 hash 不一致时返回 `conflict`，由用户在界面上选择重新加载或强制覆盖（强制覆盖时不带 `baseHash`）。
- git 命令一律用 `Bun.spawn(["git", "-C", root, ...])` 以参数数组调用，不经过 shell，超时 10 秒。`git_diff` 的 path 也要先经过上面的路径校验。
- 错误码：`forbidden`、`not_found`、`conflict`、`too_large`、`not_git`、`bad_request`。

## 6. 测试

- **第 1 期**：
  - 各 registry 的 CRUD 与校验（路径、`forbiddenRoots`、Bot 家目录的例外）；
  - 会话索引持久化；agent 重启后变成 dormant，按需唤醒时并发去重；唤醒失败的处理；
  - 标题、归档；`index_changed` 广播到多部手机；
  - 人设指令注入（三种 harness 各一个单元测试）；
  - 网页端缓存和恢复。
- **第 2 期**：store 中会话分组、筛选和标签页状态的单元测试；最后用浏览器在真实 harness 上走一遍（添加项目、新建 Bot 并打开主聊天、Bot 参与项目、重启 agent 后会话保持、刷新后标签页恢复）。
- **第 3 期**：路径穿越、符号链接逃逸、写入 `.git` 和 `$HARELAY_HOME`、写冲突、大文件和二进制、非 git 目录；浏览器走查：打开文件、编辑保存、让 agent 改文件后看到 M 标记和 diff。
