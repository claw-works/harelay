# Claude 会话控制权租约（control lease）

同一个 Claude Code 对话可能同时在终端和 harelay 里打开。两边都往同一份记录里写，就会出现两个控制者互相抢的情况。控制权租约规定：**任何时候只有一个进程控制这个对话，另一方只读。harelay 不会结束对方的进程，也不会中断任何一方正在运行的一轮。**

控制权跟着“最后一个输入的人”走，不需要手动接管或交还：

- 在网页发消息，harelay 自动接管（终端正在运行一轮时，消息先排队，等这一轮结束）。终端主线空闲、但它的子代理还在运行时，harelay 只“插播”这一轮，结束后自动交还（见“后台工作”）。
- 在终端里输入，harelay 发现对话记录里出现了新的人工输入，自动把控制权还给终端（harelay 自己正在运行的一轮会先跑完）。

「强制接管」/「交还终端」按钮和 `harelay lease takeover|handback` 仍然保留，作为手动操作。

## 谁是控制者

控制者是一个**进程**，不是某个浏览器。

| 控制者 | 含义 |
| --- | --- |
| harelay | harelay 工作机进程（`harelay start`）。它启动的 Claude CLI 归它所有。 |
| 终端 | 终端里运行这个对话的 Claude CLI（`~/.claude/sessions/<pid>.json` 中 `sessionId` 相同）。 |

连到同一个 harelay 会话的所有手机和电脑浏览器共用 harelay 的那个进程。它们都能看到实时输出，发送按顺序处理，一轮运行时另一端的发送会得到 `busy`。

判断规则（`SessionManager` 每次启动、发送和同步前都会检查）：

1. `~/.claude/sessions/` 里有这个对话的存活进程，且它不在 harelay 自己创建的进程组中。存活的判断依据是 pid 存在，且 `procStart` 与 `/proc/<pid>/stat` 第 22 列一致。
2. harelay 自己没有持有租约。

两条同时满足时，harelay 对这个会话只读：

- 不启动 Claude 进程。`sync` 不唤醒会话，显示对话记录文件的内容，回复中带 `readOnly: {pid, by, entrypoint}`。
- 只读期间 harelay 实时跟踪对话记录文件（见“实时同步”），新消息作为普通 `event` 推给所有客户端。
- `send` 会自动接管（见下文）。只有通知送不到终端时才返回 `read_only`。
- “续接外部会话”会建立一条休眠记录并以只读方式打开，不再报 `resume_failed`。

租约所有者进程已退出，或者 pid 已被复用（`procStart` 不一致）时，按无人持有处理。

## 租约文件

`$HARELAY_HOME/lease/<Claude 会话 id>.json`，默认目录为 `~/.harelay/lease/`：

```json
{"owner_pid": 241105, "owner_procStart": "13125355", "by": "harelay", "since": 1797259758476}
```

文件先写到临时文件再 rename，写入是原子的。harelay 在接管（自动或手动）时写入租约；在交还或终端有人输入时把它转给终端进程，没有可辨认的终端时删除。没有租约时适用上游原有规则：对话已经在别的进程里运行，harelay 就不会续接。

命令行（`HARELAY_HOME` 必须与 `harelay start` 相同）：

```sh
harelay lease show <claude-session-id>              # 租约持有者，以及正在运行这个对话的 Claude 进程
harelay lease take <claude-session-id> [--pid N]    # 把控制权交给终端里的 Claude（默认取唯一一个 entrypoint=cli 的进程）
harelay lease release <claude-session-id>           # 清除租约
harelay lease takeover <claude-session-id> [--force] # 不经网页做「接管」：正在运行的 harelay start 接管，并通知终端
harelay lease handback <claude-session-id>          # 不经网页做「交还」：把控制权交还终端，并通知它
```

`lease takeover` 在终端正在运行一轮时（`~/.claude/sessions/<pid>.json` 的 `status` 为 `busy`），或者终端还有子代理在运行时（见“后台工作”），会拒绝并以 1 退出，提示加 `--force`。命令行接管不会自动交还，所以子代理在运行时也要 `--force`。`--force` 立即接管，同样不会中断终端，发的是强制接管通知（要求终端先用 TaskStop 停止子代理）。

`takeover` / `handback` 用于网页还没更新的情况，例如 relay 上的旧网页没有「接管」按钮。命令会先找到这个 `HARELAY_HOME` 下正在运行的 `harelay start`：优先读 `harelay start` 写入的 `$HARELAY_HOME/agent.pid`；旧版本没有这个文件，就扫描 `/proc` 中 `harelay start` 进程的命令行和 `HARELAY_HOME`。随后把租约写成 `by:"harelay"`、所有者为该 agent 的 pid（带 procStart），并像网页一样通过消息通道通知终端。通知失败会恢复原租约并以非零状态退出。正在运行的 agent 每次发送和同步都会重新读取租约文件，不需要重启：

- 被接管后的第一次发送会按最新对话记录续接。之前只读期间的旧缓冲会被丢弃。
- 交还后的第一次同步会让 harelay 自己空闲的 Claude 进程休眠，页面变回只读。正在运行的一轮不受影响。

注意：`lease take --pid <harelay 的 pid>` 会把 harelay 记成“终端”所有者，harelay 反而只读。要让 harelay 接管，请用 `lease takeover`。

终端执行 `lease take` 后，harelay 在下次发送或同步时发现自己已变成只读，返回 `read_only`，并向所有客户端广播 `control` 消息。

## 自动接管：网页发消息

`SessionManager.send()` 发现终端 Claude 控制着这个对话（租约在终端，或者没有租约但有存活的终端进程）时：

1. **终端空闲**（记录的 `status` 不是 `busy`，或者 CLI 太旧没有这个字段，并且没有子代理在运行；后台任务不算）：立即接管。先写租约，再通过消息通道发送接管通知。**通知送不到就失败**：恢复原租约，这次发送返回 `read_only`，错误信息里带原因（“未能通知终端，未接管：…”）。成功后 harelay 按最新的对话记录续接自己的 Claude 进程，再发送这条消息。所有客户端收到 `{t:"control", sid, leased:true}`。
2. **终端正在运行一轮**：不打断它。harelay 立即发一条排队通知（`QUEUED_NOTICE`：“harelay 网页端有一条消息在排队……这一轮结束后控制权交给 harelay”），送不到同样返回 `read_only`。消息留在队列里，所有客户端收到 `{t:"control", sid, readOnly, waitingForTerminal:{since}}`，网页显示「排队中：等终端这一轮结束」。harelay 每秒查看一次终端状态，终端变为空闲后再写租约（不再发第二条通知）、续接并发送。
   - 超过上限（`terminalWait.timeoutMs`，默认 10 分钟）终端还在忙：广播 `waitingForTerminal:{since, stillBusy:true}`，网页显示“仍在忙”。消息继续排队，**不会自动中断**。
   - 排队期间点「强制接管」或在 shell 执行 `lease takeover --force`，租约立即转给 harelay，排队的消息随即发出。
   - 排队期间 `interrupt`（网页「取消排队」）取消这条消息，发送返回 `bad_request`，客户端收到不带 `waitingForTerminal` 的 `control`。
3. **终端主线空闲，但子代理还在运行**：不等，插播（见“后台工作”）。
4. `send` 带 `force:true`（协议 `send` / `send_image` / `send_images` 的新字段）时，即使终端正在忙也立即接管，发强制接管通知。终端不会被中断，只是被告知控制权已转移。

排队等待只看主线这一轮：这一轮结束时如果子代理还在运行，排队的消息随即按插播处理（先发过排队通知，这时再发一条插播通知）。

顺序：同一会话的多条网页消息共用一次等待，按提交顺序放行。网页的持久队列（`enqueue`）本来就一条一条发，排在后面的消息显示在输入框上方的队列里。终端里在网页消息之前提交的输入（包括终端自己排队的 `queued` 输入）会先跑完，因为终端在处理完它们之前一直是 `busy`。

限制：网页消息排队时，如果终端里又有人输入，Claude Code 会直接运行那条输入，harelay 无法让它排到网页消息后面，只会继续等到终端空闲。

## 后台工作：子代理与后台任务

终端 Claude 的主线一轮结束后（`status` 变为 `idle`），进程里可能还有后台工作在运行。harelay 把它分成两类：

| 类别 | 包括 | harelay 怎么对待 |
| --- | --- | --- |
| 后台任务 | `run_in_background` 的 Bash、超时后转入后台的 Bash、Monitor、定时唤醒 / cron | 当作只读，**不影响接管**，也不算忙。它们的完成通知送到终端，终端 Claude 只做只读汇报（接管通知里写明了） |
| 子代理 | `Agent` / `Task` 工具，前台或后台 | 会写文件，和主线同等对待：主线空闲但子代理在运行时，网页发消息走**插播** |

### 插播

终端主线空闲、子代理还在运行时，网页发消息不排队：

1. harelay 写租约，发插播通知：`harelay 网页端插播一轮（会话 <sid>），完成后自动交还控制权给你。你的子代理照常继续工作。` 这条通知只是告知，不限制子代理。送不到同样返回 `read_only`。
2. 广播 `{t:"control", sid, leased:true, interjecting:true}`，`sync_reply` 也带 `interjecting:true`。网页显示「harelay 正在插播 · 终端的子代理仍在运行，这一轮结束后自动交还终端」。
3. 运行这一轮。网页队列里已经排在它后面的消息接着运行：这一轮结束后 harelay 等 `interjectGraceMs`（默认 1.5 秒）。队列会在这段时间里发下一条，没有新的发送时才交还。
4. 交还：harelay 的 Claude 进程休眠，租约转回终端进程（和「交还终端」一样），发 `harelay 网页端的插播已结束（会话 <sid>），控制权已交还给你，你可以恢复正常工作。`，广播 `readOnly`。

交还是自动的，因为子代理随时可能结束，它的结果要由完全掌握控制权的终端处理。子代理在插播期间结束时，完成通知照常进入终端（Claude Code 自己的行为），harelay 不做特别处理，只在这一轮结束后交还。

插播期间终端里有人输入：照常自动交还（harelay 这一轮先跑完），不再发“插播已结束”通知，因为人就在终端前。

插播期间点「强制接管」或带 `force` 发送：插播结束，harelay 保留租约，不再自动交还，并发强制接管通知。

**冲突**：插播这一轮和终端子代理可能同时改同一批文件。harelay 不加锁也不合并，冲突由两边的 AI 自己处理。

### 强制接管

强制接管（网页按钮、`force:true`、`lease takeover --force`）立即取得租约并保留，不自动交还。通知文本：
`控制权已由 harelay 网页端强制接管（会话 <sid>）。请先用 TaskStop 停止你正在运行的子代理（Agent / Task 工具启动的），再做别的；后台任务（后台 Bash、Monitor 等）不用停，它们的结果只做只读汇报。之后请停止修改文件、启动程序或操作角色，只做只读观察，直到收到交还通知，或终端里有人输入新消息（那时控制权自动回到终端）。`
后台任务不会被要求停止。

### 怎么判断子代理在运行

`~/.claude/sessions/<pid>.json` 里没有后台工作的字段（Claude Code 2.1.346 只有 `status`），所以从对话记录推断。规则按 2.1.346 实际写出的字段整理，实现见 `packages/agent/src/adapters/claude-subagents.ts`：

- **启动**：assistant 记录里名为 `Agent` / `Task` 的 `tool_use`。前台子代理在它的 `tool_result` 到达前算运行中。后台子代理的 `tool_result` 带 `toolUseResult: {isAsync: true, status: "async_launched", agentId}`，之后一直算运行中，直到收到结束标记。
- **结束**：`<task-notification>` 里的 `<task-id>`（agent id）或 `<tool-use-id>` 对得上，且 `<status>` 是结束状态（completed / failed / killed / stopped 等）。主线空闲时它是一条 `user` 记录（`origin.kind: "task-notification"`）；主线忙时只出现在 `attachment {type:"queued_command", prompt}` 和 `queue-operation` 的 `enqueue` 里，这三处都读。`TaskStop` 的成功结果，以及 `attachment {type:"task_status", taskType:"local_agent"}` 带结束状态，也算结束。
- **重新运行**：对已结束的子代理 `SendMessage`，它会继续运行并再通知一次。`task_status` 为 `running` 时也重新记为运行中。
- **最近活动**：`isSidechain: true` 的记录，以及子代理记录文件 `<项目目录>/<sessionId>/subagents/agent-<id>.jsonl`，在最近 20 秒（`subagentQuietMs`）内写过，就算运行中。
- **范围**：子代理在进程内运行，只算终端这个进程启动（记录里的 `startedAt`）之后的启动。harelay 自己 SDK 进程的记录（`entrypoint` 为 `sdk-ts` / `sdk-py`）不算。
- **不确定就算运行中**：异步结果里没有 id、状态不认识、记录文件读不出来，都算子代理在运行。这样最多多一次插播，而插播结束后控制权会自动回到终端。
- 后台 Bash（`backgroundTaskId`）、Monitor（`taskId`）及其事件通知（没有 `<status>`）一律忽略。

记录文件只读一次，之后每次检查只读新增的行（126 MB 的记录首次约 0.7 秒，之后每次几毫秒）。

## 自动交还：终端里有人输入

harelay 持有租约时会跟踪这个对话的记录文件。出现一条新的人工输入（规则见下文）后：

1. 如果 harelay 自己的一轮正在运行（或在等审批），先让它跑完，**不会中断**。
2. 让 harelay 自己的 Claude 进程休眠（dormant）。
3. 租约转给这个对话唯一的 `entrypoint: "cli"` 终端进程（没有就取唯一的外部进程；都分不出来就删除租约）。
4. 广播 `{t:"control", sid, readOnly:{…}}`，网页切换成只读并重新加载记录。

不给终端发通知，因为人就在终端前。

终端里人工输入的那条消息由终端自己的 Claude 立即运行，Claude Code 没有办法让它等 harelay 的这一轮结束。所以两边可能短时间同时写记录，harelay 只保证自己不再开始新的一轮。

### 对话记录文件和人工输入的判断规则

文件位置与 SDK 的 `getSessionMessages` 相同：`$CLAUDE_CONFIG_DIR/projects/<编码后的 cwd>/<sessionId>.jsonl`（默认 `~/.claude/projects/`）。编码方式是把 cwd 中所有非字母数字字符换成 `-`，超过 200 个字符时截断并加上哈希后缀。找不到时扫描所有项目目录。实现见 `packages/agent/src/adapters/claude-transcript.ts`。

规则依据 Claude Code 2.1.329 到 2.1.346 实际写出的记录字段整理（只看字段，不看内容）。一条记录算“人工输入”需要同时满足：

- `type === "user"`，`sessionId` 是这个对话；
- `origin.kind === "human"`（终端里输入的提示词带 `promptSource: "typed"`；终端忙时输入、排队后执行的带 `promptSource: "queued"`）；
- 不是 `isMeta`、`isCompactSummary`、`isVisibleInTranscriptOnly`、`isSidechain`，没有 `toolUseResult`，内容里没有 `tool_result`；
- `entrypoint` 不是 `sdk-ts` / `sdk-py`（harelay 自己的 SDK 进程）；
- 文本不以 `<cross-session-message`、`<task-notification`、`<system-reminder` 等注入包装开头（兜底）。

被排除的情况和它们的特征：

| 记录 | 特征 |
| --- | --- |
| 接管、交还、排队通知和其他跨会话消息 | `origin.kind: "peer"`，`isMeta: true` |
| 后台任务、子代理完成通知 | `origin.kind: "task-notification"`，`promptSource: "system"`；主线忙时是 `attachment` / `queue-operation`，不是 `user` 记录。harelay 持有租约时它们也不会触发交还，终端 Claude 按通知要求只读处理 |
| `/loop` 重新触发 | 没有 `origin`，`wakeupSource: "loop_wakeup"`，带 `scheduledTaskId`；正文那条是 `isMeta` |
| ScheduleWakeup 唤醒 | `isMeta`，`wakeupSource: "schedule_wakeup"` |
| skill 正文、提醒等注入内容 | `isMeta`，没有 `origin` |
| 工具结果 | `toolUseResult`，没有 `origin` |
| 压缩摘要 | `isCompactSummary` / `isVisibleInTranscriptOnly` |
| harelay 自己发的消息 | `entrypoint: "sdk-ts"`，`promptSource: "sdk"`，没有 `origin` |

## 实时同步

- **终端控制时**：harelay 先读一次历史（`getSessionMessages`），之后每秒检查记录文件有没有追加内容，把新的主线 `user` / `assistant` 记录（不含 `isMeta`、`isSidechain`，按 uuid 去重）用同一个历史映射函数转换成事件，推给所有客户端。事件的 `epoch` 和索引中的 `epoch` 相同，`seq` 接在历史后面，旧版网页也能直接显示。Claude Code 只在一个内容块完成后才写入记录，所以看不到逐字输出，每段文字和工具调用完成后才出现。
- **harelay 控制时**：终端的界面不会自动刷新。这是 Claude Code 的限制：它只在启动或续接时读取记录文件。终端用户之后在终端里继续对话时，Claude 的上下文中已经包含网页端的这些轮次（它们在同一份记录里）。harelay 不会把每一轮的摘要发给终端：发给空闲终端的跨会话消息会让终端立刻开始一轮，既消耗额度，又会和 harelay 同时写记录。

## 手动接管与交还

**强制接管**（网页「强制接管」，协议消息 `{t:"takeover", sid}`）：

1. harelay 用自己的 pid 写入租约。终端即使正在运行一轮也立即接管，但不会中断它。
2. 通过 Claude Code 的跨会话消息通道（见下文）通知每个仍在运行这个对话的外部 Claude 进程，发的是强制接管通知（见“后台工作 → 强制接管”，要求先用 TaskStop 停止子代理）。网页发消息自动接管时（终端空闲、没有子代理）发的是普通接管通知：
   `控制权已由 harelay 网页端接管（会话 <sid>）。请停止修改文件、启动程序或操作角色，只做只读观察，直到收到交还通知，或终端里有人输入新消息（那时控制权自动回到终端）。后台任务（后台 Bash、Monitor 等）可以继续运行，它们的结果只做只读汇报，不要据此修改文件或开始新的操作。`
   **任何一条通知没有送达，接管都会失败**：harelay 恢复原来的租约，并返回“未能通知终端，未接管：…”。
3. harelay 关闭自己可能已经过时的进程，按最新的对话记录重新续接。这一步只对租约持有者跳过 `assertClaudeSessionAvailable`。终端进程继续运行。
4. 所有连接的客户端收到 `{t:"control", sid, leased:true}`。

接管可以重复执行。harelay 已经持有租约时（例如第二个浏览器也点了「强制接管」），这次操作直接成功，不会再发通知；插播期间除外：这时会补发强制接管通知，并取消自动交还。

**交还**（网页「交还终端」，协议消息 `{t:"handback", sid}`）：harelay 先让自己的 Claude 进程休眠。只剩一个终端进程时把租约转给它，否则删除租约。然后发送：
`harelay 网页端已交还控制权（会话 <sid>）。你可以恢复正常工作。`
最后广播 `{t:"control", sid, readOnly:{…}}`。harelay 不持有租约时，交还不做任何事。harelay 的一轮正在运行时，接管和交还都会返回 `busy`。

### 跨会话消息通道（Claude Code 2.1.x 内部协议）

这部分没有公开文档。下面的内容是从 SDK 0.3.337 自带的 CLI 中读出的，并用 Claude Code 2.1.346 实测验证过。

- 每个运行中的 Claude CLI 都监听 `~/.claude/sessions/<pid>.json` 中 `messagingSocketPath` 指向的 Unix socket，例如 `/run/user/1000/cc-socks/<pid>.sock`。
- 认证密钥文件为 `~/.claude/sessions/<pid>.<sha256(socket 绝对路径)>.key`，内容为 `{"peerToken":"<32 位十六进制>", "procStart":…}`。
- 通信使用逐行 JSON。第一行是 `{"type":"auth","token":"<peerToken>"}`，下一行是消息：
  `{"type":"user","message":{"content":"<文本>"},"session_id":"<会话 id>","from":"harelay","msg_id":"<uuid>","priority":"next"}`。
  `session_id` 与接收方不一致时消息会被丢弃。接收方把文本作为一条 meta 提示放进下一轮；空闲时会立刻开始一轮。
- socket 上没有回执。harelay 能确认的只有连接成功和写入完成。

实现位于 `packages/agent/src/adapters/claude-peer.ts`（`ClaudeNotifier` 接口，测试中可以替换）。通知只是建议，终端里的模型收到后应当停手，但没有任何机制强制它。

## 网页端

- 会话由终端控制时，输入框上方显示「终端 Claude（PID n）正在控制 · 发送会自动接管」和「强制接管」按钮。输入框可以正常发送。
- 消息排队时显示「排队中：等终端这一轮结束」（超时后显示“仍在忙”），以及「取消排队」和「强制接管」按钮。排在后面的网页消息照常列在队列里。
- harelay 持有租约时显示「harelay 正在控制 · 终端里有人输入会自动交还」和「交还终端」按钮；插播期间显示「harelay 正在插播 · 终端的子代理仍在运行，这一轮结束后自动交还终端」。
- 收到 `control` 广播后，所有打开该会话的客户端都会同步更新横幅。只读状态切换时会重新加载记录，因为来源在对话记录文件和实时缓冲之间切换了。

### 旧版网页（relay 上已部署的版本）

旧版网页不认识 `control`、`readOnly`、`waitingForTerminal`，会忽略这些字段，但仍然能用：

- 只读视图的 `sync_reply.epoch` 与索引中这个会话的 `epoch` 相同。之前用的 `<epoch>-ro` 会让旧版网页每次刷新索引时都认为 epoch 变了，于是清空记录、回到“正在加载会话记录…”，并且常常不会再次同步，页面就一直停在加载中。现在进入或离开只读都会换一个新的 Live 和新的 epoch，只读记录和实时缓冲的 seq 不会混在一起。
- 只读期间索引里的 `lastSeq` 是对话记录的事件数，旧版网页能据此发现自己落后并重新同步。实时跟踪到的新消息作为普通 `event` 推送，`seq` 连续，旧版网页直接追加。
- 控制权变化会触发 `index_changed`，旧版网页会重新拉取索引，通过新的 epoch 重新加载记录。
- 旧版网页发消息同样会自动接管或排队。旧版网页没有排队横幅，消息在它的队列里显示为“发送中”，直到终端这一轮结束。

协议改动（`packages/protocol/src/messages.ts`）：

- 新增 `ControlOwner {pid, by, since?, entrypoint?}`、`TerminalWait {since, stillBusy?}`。
- `sync_reply` 新增 `readOnly?`、`leased?`、`interjecting?`、`waitingForTerminal?`。
- 新增广播 `{t:"control", sid, readOnly?, leased?, interjecting?, waitingForTerminal?}`。旧版网页忽略 `interjecting`，只看到 `leased`，交还后照常变回只读。
- 新增请求 `takeover`、`handback`；`send` / `send_image` / `send_images` 新增 `force?`。
- 新增错误码 `read_only`。

## 本地验证

不要影响正在运行的 harelay：使用另一个端口、另一个 `HARELAY_HOME`，二进制也构建到临时目录。

```sh
cd ~/src/harelay && git checkout control-lease && bun install --frozen-lockfile
bun run test                                    # 全部测试
bun build --compile --define HARELAY_STANDALONE=true packages/agent/src/cli.ts --outfile /tmp/harelay-lease/harelay

# 终端 A：本地 relay 和网页，端口 15479
PORT=15479 bun run serve
# 终端 B：临时工作机
export HARELAY_HOME=/tmp/harelay-lease/home
/tmp/harelay-lease/harelay init --relay ws://127.0.0.1:15479/ws --name lease-test
/tmp/harelay-lease/harelay start
# 终端 C：配对浏览器（打开打印出的链接）
HARELAY_HOME=/tmp/harelay-lease/home /tmp/harelay-lease/harelay pair --web http://127.0.0.1:15479
```

然后：

1. 在一个临时目录（如 `/tmp/lease-scratch`）运行 `claude`，随便聊一句。会话 id 可以从 `cat ~/.claude/sessions/<pid>.json` 中读到，`ls -t ~/.claude/sessions` 能找到最新的文件。
2. 在网页添加项目 `/tmp/lease-scratch`，选「⋯ → 续接外部会话 → claude」并选中这个对话。页面应显示只读横幅和历史记录，`harelay start` 不应启动新的 Claude 进程（用 `pstree -p <harelay pid>` 确认）。
3. 在终端里继续聊一句，网页应实时出现这条输入和回复（每段完成后出现）。
4. 终端正在回复时在网页发一条消息：网页显示「排队中：等终端这一轮结束」，终端收到排队通知。终端这一轮结束后，`HARELAY_HOME=/tmp/harelay-lease/home /tmp/harelay-lease/harelay lease show <id>` 显示 `lease: harelay pid …`，网页消息开始运行。用第二个浏览器打开同一会话，横幅应同时变化。
5. 终端空闲时在网页发消息：立即接管，终端收到接管通知。
6. 在终端里让 Claude 启动一个后台子代理（例如“用 Agent 工具在后台花两分钟数一下这个目录的文件”），主线结束后在网页发消息：立即插播，终端收到插播通知，网页显示「正在插播」；这一轮结束约 1.5 秒后 `lease show` 显示 `lease: terminal pid …`，终端收到“插播已结束”。只启动后台 Bash（`run_in_background`）时，网页发消息照常接管，不自动交还。
7. harelay 控制时在终端里输入一句：harelay 当前这一轮跑完后休眠，网页变回只读，`lease show` 显示 `lease: terminal pid …`。
8. 「强制接管」、「交还终端」和 `harelay lease takeover [--force] | handback <id>` 仍可手动使用。

结束后停止临时的 relay 和工作机，并删除 `/tmp/harelay-lease`。
