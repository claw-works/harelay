# harelay：选模型与审批范围 实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development. Steps use checkbox (`- [ ]`) syntax.

**Goal:** 实现规格 `docs/superpowers/specs/2026-12-09-harelay-model-approval-design.md`：每个会话可选模型、四档审批（normal/read/trust/yolo）和"本会话都允许"。

**运行环境提示：** 只用 bun。`bun run test`（设置了 NO_PROXY）、`bun run typecheck`、`bun run --cwd packages/web build`。不要在 15478 端口启动服务。TS 7 不能通过布尔别名收窄。每个任务一次提交，只 stage 改动的文件，不要提交 `.superpowers/`、`.playwright-mcp/`。

## Task 1：协议与 agent 端

**Files:** `packages/protocol/src/messages.ts`；`packages/agent/src/{session-manager,agent,registry}.ts`；`packages/agent/src/adapters/{types,claude,codex,acp,fake}.ts`；测试 `packages/agent/test/{approval-policy,session-persist,claude,codex,acp,registry,e2e}.test.ts`

- [ ] 协议：`ApprovalLevel = "normal" | "read" | "trust" | "yolo"`；`ApprovalKind = "read" | "edit" | "exec" | "other"`；`approval_request` 加 `kind`、`key`；新事件 `approval_auto`；`SessionRecord`/`Bot` 加 `model?`、`approval?`；`start_session`/`session_update`/`bot_add`/`bot_update` 加 `model?`、`approval?`；`approval_response` 加 `scope?: "session"`；`list_models` → `models`。
- [ ] 适配器接口：`start` 参数加 `model?`、`approval?`；`HarnessSession.configure({model?, approval?})`；`HarnessAdapter.models()`。
- [ ] SessionManager：每个 Live 保存 `approval`、`allowKeys: Set<string>`；`approval_request` 先判定自动通过（规格 §3），命中则 `respondApproval(id,"allow")` 并广播 `approval_auto`；`approve(sid, id, decision, {scope})` 记住 key；`update(sid, {model, approval})` 写记录并调用 `session.configure`；`wake`/`start` 把 record 的 model/approval 传给适配器；休眠/唤醒清空 allowKeys。先写 `approval-policy.test.ts`（FakeAdapter 发出不同 kind/key 的审批请求）。
- [ ] Claude：工具名 → kind；`permissionMode` 映射（yolo 需 `allowDangerouslySkipPermissions: true`）；`configure` 调 `setPermissionMode`/`setModel`；`models()` 用 `supportedModels()` 并缓存。
- [ ] Codex：command/file-change → kind/key；`turn/start` 带 `approvalPolicy`、`sandboxPolicy`、`model`；`models()` 调 `model/list`。字段名以 `/tmp/harelay-plan2/codex-ts/v2/*.ts` 为准（不存在就 `codex app-server generate-ts --out /tmp/harelay-plan2/codex-ts`）。
- [ ] ACP：`toolCall.kind` → kind/key；从 `session/new`/`session/load` 的 `configOptions` 里取模型列表并缓存；`configure` 调 `session/set_config_option`（先用真实 `kiro-cli acp` 探测方法名和参数，探测脚本放 /tmp，不进仓库）。
- [ ] Agent：`list_models` 处理；`start_session` 取 Bot 默认值；`session_update`、`bot_*` 的新字段校验（模型 id ≤ 200，档位四选一）。
- [ ] Commit：`feat(agent): per-session model and approval levels`

## Task 2：网页端

**Files:** `packages/web/src/lib/{store,net,transcript}.ts`；`ui/chat/{ApprovalCard,Transcript}.tsx`；`ui/desktop/{SessionPane}.tsx`、`ui/desktop/dialogs/{NewSession,BotEditor}.tsx`；`ui/Session.tsx`（手机）；`styles.css`；测试 `packages/web/test/*`

- [ ] store/net：SessionView 带 `model`、`approval`；`net.listModels(agentId, harness)`（按 agent+harness 缓存）；`updateSession` 支持 model/approval；`startSession`、`addBot`/`updateBot` 带新字段；`approve(..., scope)`。
- [ ] transcript：`approval_auto` 变成一条 item（tool、input 摘要、why）；审批卡片三个按钮。
- [ ] 组件：一个共用的 `<SessionControls agentId sid />`（模型下拉 + 档位下拉，yolo 确认，yolo 红色），放在 PC 面包屑右侧和手机会话页顶部；NewSession、BotEditor 增加两项（yolo 也要确认）。
- [ ] 测试：transcript 对 `approval_auto` 的处理；yolo 确认逻辑抽成纯函数测试。
- [ ] Commit：`feat(web): model picker, approval levels and allow-for-session`

## Task 3：走查（控制器执行）

见规格 §6 的浏览器走查。
