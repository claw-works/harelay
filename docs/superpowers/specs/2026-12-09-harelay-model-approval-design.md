# harelay：选模型与审批范围

日期：2026-12-09
状态：已批准
前置：`2026-12-09-harelay-workspace-design.md`（已合并）

## 1. 目标

- **选模型**：每个会话可以选模型；新建会话和 Bot 编辑时可以设默认值；会话里随时可改，从下一条消息起生效。
- **审批范围**：四个档位，从严到宽：常规 < 读取 < 会话信任 < yolo；外加审批卡片上的"本会话都允许"按钮。档位和模型一样可以在新建会话、Bot 默认值、会话内设置。
- 三种 harness（Claude、Codex、Kiro/ACP）在界面上看到的是同一套档位和同一个模型下拉框。

### 非目标

- 只读模式（禁止一切写入）——以后作为单独选项再加。
- "本会话都允许"跨 agent 重启保留——只存在内存里。
- 推理强度（effort）等其它参数。

## 2. 档位语义

| 档位 | 含义 |
|---|---|
| 常规 `normal` | 和现在一样：harness 要审批的都交给用户 |
| 读取 `read` | 读文件、搜索、联网读取自动通过；修改和命令仍然询问 |
| 会话信任 `trust` | 读取 + 项目内的文件修改自动通过；命令和其它操作仍然询问 |
| yolo `yolo` | 全部自动通过 |

**本会话都允许**：审批卡片上的第三个按钮。点了之后，这个会话里同一"类"操作（`key`，见下）以后都自动通过。和档位叠加生效，存在 SessionManager 内存里，agent 重启或会话休眠后清空。

自动通过的操作照常出现在消息流里，标注"自动允许（读取 / 会话信任 / 本会话 / yolo）"。

## 3. 各 harness 的映射

审批请求事件增加两个字段，由适配器填写：

- `kind: "read" | "edit" | "exec" | "other"`
- `key: string`——"本会话都允许"按它归类

| harness | kind 的来源 | key | 原生设置 |
|---|---|---|---|
| Claude | 工具名：Read/Glob/Grep/LS/NotebookRead 且路径在项目内 → read；Edit/Write/MultiEdit/NotebookEdit 且路径在项目内 → edit；Bash → exec；WebSearch/WebFetch、项目外路径和其余 → other | 工具名 | `trust` → `permissionMode: "acceptEdits"`；`yolo` → `bypassPermissions`（加 `allowDangerouslySkipPermissions: true`）；其余 → `default`。会话中用 `setPermissionMode()` 切换 |
| Codex | 命令审批 → exec（联网审批 → other）；文件修改（含移动目标）都在项目内 → edit，否则 other | `command` / `network` / `file_change` | `yolo` → `approvalPolicy: "never"` + `sandboxPolicy: dangerFullAccess`；yolo 之后的回合传回 `on-request` + `workspaceWrite`；从未 yolo 时不覆盖 |
| ACP (Kiro) | `toolCall.kind`：read/search 且 locations 都在项目内 → read；edit/delete/move 且 locations 都在项目内 → edit；execute → exec；fetch、项目外和其余 → other | `toolCall.kind` | 没有原生档位，全部由 agent 自动应答（选 `allow_once`；yolo 也只用 allow_once，不写入 Kiro 的永久规则） |

读取只自动允许项目内读取；联网读取需要确认。"项目内"指每个路径（解析符号链接后）都在会话目录里，含 `..` 的路径、`.git`/`.claude`/`.kiro`/`.codex` 目录和 `.mcp.json` 不算；Codex 的文件移动也检查目标路径，联网命令审批归为 other（key `network`）。"本会话都允许"按 kind+key 记住。

**自动应答的位置**：SessionManager 收到适配器的 `approval_request` 时，先按"档位允许的 kind + 本会话允许的 key"判断。命中就直接调用 `respondApproval(id, "allow")`，并广播 `approval_auto` 事件，不发给手机；没命中才照现在的流程发给手机。

**模型**：

| harness | 列表 | 切换 |
|---|---|---|
| Claude | `Query.supportedModels()`（agent 启动后第一次用到时，开一个不发消息的 query 取一次，缓存） | 启动时 `model` 选项；会话中 `setModel()` |
| Codex | app-server 的 `model/list` | 每次 `turn/start` 传 `model` |
| ACP (Kiro) | `session/new` 返回的 `configOptions` 里 `category: "model"` 的那一项；缓存最近一次的结果，没有会话时列表可能为空 | `session/set_config_option {sessionId, configId, value}`（方法名以实际探测为准） |

模型值为空表示用 harness 自己的默认模型。

## 4. 数据与协议

- `SessionRecord` 增加 `model?: string`、`approval?: ApprovalLevel`（缺省视为 `normal`），持久化。
- `Bot` 增加 `model?: string`、`approval?: ApprovalLevel`，作为新会话的默认值。
- `start_session` 增加 `model?`、`approval?`；没传时，有 `botId` 就取 Bot 的默认值，否则为空和 `normal`。
- `session_update` 增加 `model?`、`approval?`：写入记录；会话有进程时立即调用适配器的 `configure()`，从下一回合生效。
- `bot_add` / `bot_update` 增加 `model?`、`approval?`。
- 新请求 `list_models {harness}` → `models {harness, items: {id, name}[]}`；失败返回空列表。
- `approval_response` 增加 `scope?: "session"`：允许并记住这个审批的 `key`。
- 事件：`approval_request` 增加 `kind`、`key`；新增 `approval_auto {approvalId, tool, input, why: "read" | "trust" | "session" | "yolo"}`。
- `HarnessAdapter.start` 的参数增加 `model?`、`approval?`；`HarnessSession` 增加 `configure(o: { model?: string; approval?: ApprovalLevel }): Promise<void>`；`HarnessAdapter` 增加 `models(): Promise<{id, name}[]>`。
- 所有新字段做类型和长度校验：模型 id 不超过 200 字，档位必须是四个值之一。

## 5. 界面

- **PC 会话面板**：面包屑右侧两个小下拉框——模型（"默认" + 列表）和审批档位。yolo 时档位下拉框显示为红色。
- **新建会话对话框**：增加模型和审批两项，默认取 Bot 的设置。
- **Bot 编辑对话框**：增加默认模型和默认审批。
- **手机会话页**：顶部栏下方一行，同样两个下拉框。
- **审批卡片**：按钮变成"拒绝 / 允许 / 本会话都允许"。
- **消息流**：`approval_auto` 显示为一行灰色小字："自动允许（会话信任）· Edit src/a.ts"。
- **yolo 确认**：选 yolo 时弹确认："yolo 模式下，agent 可以不经确认运行任何命令、修改任何文件。确定开启？"。新建会话、Bot 默认值、会话内切换都要确认。

## 6. 测试

- SessionManager：每个档位按 kind 自动通过或转发；"本会话都允许"之后同 key 自动通过、不同 key 仍转发；档位和 allow 集合在会话中途修改后对下一个请求生效；休眠后 allow 集合清空。
- 适配器：Claude 工具名到 kind 的映射、`permissionMode` 和 `setModel` 的调用；Codex `turn/start` 带上 `approvalPolicy`、`sandboxPolicy`、`model`；ACP 的 kind 映射和 `set_config_option`。
- 协议校验：非法档位、过长模型 id 被拒。
- 网页端：yolo 确认、审批卡片三个按钮、`approval_auto` 渲染。
- 浏览器走查：Claude 在"读取"档下读文件不弹审批、改文件弹审批；"本会话都允许"后同类命令不再弹；Codex yolo 下直接执行；切换模型后回复里模型变化（让它报出自己的模型名）。
