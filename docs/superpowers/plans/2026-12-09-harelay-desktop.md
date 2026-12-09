# harelay 第 2 期：PC 端三栏界面 实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 窗口宽度 ≥ 1024px 时，提供参考 IDE 风格的 PC 端界面。左栏有搜索、项目、Bot、按"需要你 / 运行中 / 空闲"分组的会话，以及电脑切换器；中栏有多标签聊天、新建会话和 Bot 编辑对话框；右栏在第 3 期实现，这一期先占位并可以收起。窄屏继续使用现有页面。

**Architecture:** 纯逻辑（会话分组、搜索过滤、标签页状态、快捷键映射）放在 `src/lib/desktop.ts` 里，用 bun test 测试。聊天相关的组件（消息流、审批卡片、输入框）从 `ui/Session.tsx` 抽到 `ui/chat/*`，手机页和 PC 页共用。PC 端组件放在 `ui/desktop/*`。App 在入口处根据 `matchMedia("(min-width: 1024px)")` 选择用哪一套界面，并监听断点变化。

**Tech Stack:** Preact 11、`@preact/signals`、现有的 `lib/*`（store、net、storage、transcript、inline-md）。

**规格：** `docs/superpowers/specs/2026-12-09-harelay-workspace-design.md` §4

**视觉参考：** `.superpowers/refs/1.png`（左栏按状态分组的会话、标签栏、右栏文件）和 `.superpowers/refs/2.png`（Bots、项目）。这两张图里有用户的私人信息，**不要**把它们或其中的内容提交进仓库。用户选的是布局 B：左栏顶部是项目列表（只用来筛选），下面是 Bots，然后是按状态分组的会话。风格沿用现有的深色主题（`styles.css` 中的 CSS 变量）。

**运行环境提示：** 只用 bun。`bun run test`（设置了 NO_PROXY）、`bun run typecheck`、`bun run --cwd packages/web build`。relay 默认端口 15478。用浏览器验证时用 Playwright MCP 工具，截图只能放在仓库的 `.playwright-mcp/` 目录下（已经 gitignore）。

---

## 文件结构

```
packages/web/src/lib/desktop.ts        # 新：groupSessions、filterSessions、tabs 状态与持久化、relativeTime
packages/web/src/lib/store.ts          # 改：activeAgentId、openTabs、activeTab、projectFilter、search（signals）
packages/web/src/ui/chat/{Transcript,ApprovalCard,Composer,ToolItem}.tsx  # 新：从 Session.tsx 抽出
packages/web/src/ui/Session.tsx        # 改：改用 ui/chat/*
packages/web/src/ui/desktop/DesktopApp.tsx      # 三栏外壳 + 快捷键
packages/web/src/ui/desktop/Sidebar.tsx         # 搜索、项目、Bots、会话分组、电脑切换器
packages/web/src/ui/desktop/TabBar.tsx
packages/web/src/ui/desktop/SessionPane.tsx     # 面包屑 + Transcript + Composer
packages/web/src/ui/desktop/dialogs/{NewSession,ProjectAdd,BotEditor,Rename}.tsx
packages/web/src/ui/desktop/ContextMenu.tsx
packages/web/src/ui/App.tsx            # 改：按断点选择 DesktopApp 或现有路由
packages/web/src/styles.css            # 改：桌面布局样式（.dk- 前缀）
packages/agent/src/registry.ts         # 改：项目最多 200 个，Bot 最多 50 个
packages/web/test/desktop.test.ts
```

---

### Task 1: 纯逻辑与 store 状态

**Files:** Create `lib/desktop.ts`、`test/desktop.test.ts`；Modify `lib/store.ts`、`lib/storage.ts`（缓存里加入 openTabs 和 activeTab）

```ts
export type Group = "needs" | "running" | "idle";
export function groupOf(state: SessionState): Group        // waiting_approval→needs; running→running; 其余→idle
export function filterSessions(sessions: SessionView[], o: { projectId?: string; search?: string; projects: Project[]; bots: Bot[] }): SessionView[]
  // 按 projectId 过滤；search 不区分大小写，同时匹配 title、项目名、Bot 名；结果按 updatedAt 倒序
export function groupSessions(sessions: SessionView[]): Record<Group, SessionView[]>
export type Tab = { kind: "session"; agentId: string; sid: string }   // 第 3 期再加 file / diff
export function openTab(tabs: Tab[], t: Tab): { tabs: Tab[]; active: number }   // 已存在就激活，否则追加到末尾
export function closeTab(tabs: Tab[], active: number, index: number): { tabs: Tab[]; active: number }  // 关闭后激活右边相邻的，没有就激活左边
export function relativeTime(ms: number, now = Date.now()): string               // "刚刚" "3分" "2时" "5天" "3周"
export function shortcut(e: { key: string; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean }): "search" | "new" | "close" | { tab: number } | null
```

- store 新增 signals：`activeAgentId`（默认取第一个已配对的电脑，记在 localStorage `harelay.activeAgent`）、`openTabs`、`activeTab`、`projectFilter`、`search`。
- `openTabs` 和 `activeTab` 按电脑持久化，写进现有的 cache（`saveCache` 已经预留了 openTabs）。
- `SessionView` 需要带 `updatedAt`；如果现在没有，从 index 里补上。
- 测试：分组、过滤（项目、搜索、排序）、打开和关闭标签的各种边界情况、relativeTime、快捷键映射（⌘K、⌘N、⌘W、⌘1–9；Ctrl 等同于 ⌘，方便非 macOS 系统）。

Commit：`feat(web): desktop view-model helpers and tab state`

---

### Task 2: 抽出聊天组件

**Files:** Create `ui/chat/*`；Modify `ui/Session.tsx`

- 从 `Session.tsx` 中把 `ItemView`（工具条目、审批卡片、消息、Markdown 渲染）、消息流和输入框抽成组件：
  - `<Transcript agentId sid />`：渲染消息，处理"贴底才自动滚动"，以及审批卡片的可点击状态；
  - `<Composer agentId sid enterToSend? />`：PC 端 Enter 发送、Shift+Enter 换行；手机端保持现有行为（Ctrl/⌘+Enter 发送）；运行中时按钮变成"中断"；会话是 dormant 时照常可以发送；
  - `<ApprovalCard />`、`<ToolItem />`。
- 新增"唤醒中"状态：会话是 dormant 时发送消息，或者打开一个 dormant 会话触发 sync 时，在消息流底部显示"正在唤醒 <harness>…"，直到状态变化或收到第一个事件为止。状态放在一个按 sid 记录的 signal 里，由 net 的 `sync` 和 `send` 设置。
- 手机页 `Session.tsx` 改为组合这些组件，外观和行为不变。现有测试和构建都要通过。

Commit：`refactor(web): shared chat components; waking indicator`

---

### Task 3: PC 端外壳、左栏、标签栏、会话面板

**Files:** Create `ui/desktop/{DesktopApp,Sidebar,TabBar,SessionPane,ContextMenu}.tsx`；Modify `ui/App.tsx`、`styles.css`

- **App**：在 `matchMedia("(min-width: 1024px)")` 为真时渲染 `<DesktopApp/>`，并监听 change 事件。`/pair#…` 路由在两种布局下都使用现有的 Pair 页（配对成功后回到 `/`）。
- **DesktopApp**：CSS grid 三栏 `260px 1fr var(--dk-right, 0px)`；第 3 期之前右栏宽度为 0，留一个可以展开的按钮占位。全局监听 `keydown`，调用 `shortcut()`：搜索时聚焦搜索框，新建时打开新建会话对话框，关闭时关闭当前标签，数字键切换到对应的标签。
- **Sidebar**（自上而下，参考布局 B）：
  1. 搜索框（绑定 `search` signal）；
  2. "项目"小节：标题右侧有"＋"（打开 ProjectAdd）；每行是色点、名称、分支，点击切换 `projectFilter`，选中的项目高亮；右键菜单有"改名""改颜色""移除"；
  3. "Bots"小节：标题右侧有"＋"（打开 BotEditor）；每行是头像（emoji 加底色圆角方块）和名称；有会话在等审批时显示红点。点击调用 `net.openBot()`，然后打开对应的会话标签；右键菜单有"编辑""删除"；
  4. 会话分组：每组的标题带数量。"需要你"用醒目的颜色；"空闲"可以折叠，折叠状态记在 localStorage。每行显示状态图标（运行中转圈、等审批红点、dormant 灰点、dead 红点、idle 绿点）、Bot 头像或 harness 名、标题、项目名、`relativeTime(updatedAt)`。单击在当前标签打开（会话已在某个标签里时直接激活那个标签），中键或 ⌘ 加单击在新标签打开。右键菜单有"在新标签打开""改名""归档"；
  5. 底部：电脑切换器，显示当前电脑的名称和在线状态点；点击弹出下拉框，列出所有已配对的电脑，选一个就切换 `activeAgentId`，最后一项是"配对新电脑…"（粘贴配对链接）。旁边是设置按钮，这一期先只放一个"移除这台电脑"。
- **TabBar**：每个标签显示状态图标、标题（超长时截断）和关闭按钮；当前标签高亮；标签多到放不下时横向滚动；最右边的"＋"打开新建会话对话框。没有标签时，中栏显示一个空状态：列出最近的 5 个会话，加上"新建会话"按钮。
- **SessionPane**：面包屑显示 harness · cwd · 分支（如果会话属于某个项目，分支从项目取），Bot 参与时再显示 Bot 头像和名字；下面是 `<Transcript/>` 和 `<Composer enterToSend/>`。标签变成当前标签时，触发一次 `net.sync`。
- **ContextMenu**：一个简单的绝对定位菜单，点外面或按 Esc 关闭。
- 样式：所有新 class 都用 `dk-` 前缀；左栏用比主区稍深的底色；运行中的转圈图标用 CSS 动画。可访问性方面，列表项要可以用键盘聚焦并用 Enter 打开，图标按钮要带 `aria-label`。

Commit：`feat(web): desktop shell with sidebar, tabs and session pane`

---

### Task 4: 对话框

**Files:** Create `ui/desktop/dialogs/{NewSession,ProjectAdd,BotEditor,Rename}.tsx`；Modify `packages/agent/src/registry.ts`（数量上限）

- **共用的 Dialog 外壳**：模态框加遮罩，Esc 关闭，打开时自动聚焦第一个输入框，焦点限制在对话框内。
- **NewSession**：
  - 目标：下拉框，列出项目（"项目 · 名称"）和 Bot 的家目录（"Bot · 名称"）。默认取当前的 `projectFilter`，没有就取第一个项目。
  - harness：下拉框，列出 `agent.harnesses`；目标是 Bot 时默认用 Bot 的 harness。
  - "以 Bot 身份参与"：只在目标是项目时显示，选项是"无"加上所有 Bot。
  - 确认后调用 `net.startSession(agentId, harness, undefined, { projectId | botId })`，打开新标签；按钮在等待期间显示"启动中…"。
- **ProjectAdd**：
  - 上半部分：现有 `dirs`（`list_projects` 返回的历史目录）中还没注册为项目的，最多 20 个，点击即添加；
  - 下半部分：路径输入框，加上可选的名称和颜色（8 个预设色块）；
  - 调用 `net.addProject`，错误显示在对话框里，不用全局横幅。
- **BotEditor**（新建和编辑共用）：
  - 名称；头像从 24 个预设 emoji 里选；底色从 8 个预设色块里选；默认 harness；人设指令（textarea，显示 0/8000 字数）。
  - 编辑模式下有"删除 Bot"按钮，需要二次确认，确认文案里要说明"会归档它的主聊天和家目录里的会话"。
- **Rename**：改会话、项目的名字。
- **agent 端**：registry 的 `addProject` 在已有 200 个项目时拒绝，`addBot` 在已有 50 个 Bot 时拒绝，都返回 `bad_request`，并加上测试。

Commit：`feat(web): desktop dialogs for sessions, projects and bots; registry limits`

---

### Task 5: 浏览器走查（控制器执行）

在 1440×900 的窗口里，用真实的 harness：

1. 配对（复用 Pair 页）→ 界面进入 PC 布局；
2. 添加项目（从候选目录里点一个，再手动输入一个）；
3. 新建 Bot（选头像，写人设指令"你是一个只用中文、回答简短的助手"），打开它的主聊天，确认回答风格符合人设；
4. 在项目里以这个 Bot 身份新建一个 Codex 会话；
5. 用 Claude 触发一次审批，在"需要你"分组里找到它并点允许；
6. 改名、归档；按项目筛选；搜索；⌘1、⌘2 切换标签，⌘W 关闭标签；
7. 重启 agent，刷新页面：标签页恢复，会话显示为休眠；在休眠的会话里发消息，能看到"正在唤醒"，随后收到回复；
8. 把窗口缩到 800px 宽，确认切换回手机布局，并且功能正常。
