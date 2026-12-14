# Claude 会话控制权租约（control lease）

同一个 Claude Code 对话可能同时在终端和 harelay 里打开。两边都往同一份记录里写，就会出现两个控制者互相抢的情况。控制权租约规定：**任何时候只有一个进程控制这个对话，另一方只读。harelay 不会结束对方的进程。**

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

- 不启动 Claude 进程。`sync` 不唤醒会话，直接读取对话记录文件（`adapter.readHistory`），回复中带 `readOnly: {pid, by, entrypoint}`。
- `send` 返回错误 `read_only`：“终端持有控制权；点“接管”后再发”。
- “续接外部会话”会建立一条休眠记录并以只读方式打开，不再报 `resume_failed`。

租约所有者进程已退出，或者 pid 已被复用（`procStart` 不一致）时，按无人持有处理。

## 租约文件

`$HARELAY_HOME/lease/<Claude 会话 id>.json`，默认目录为 `~/.harelay/lease/`：

```json
{"owner_pid": 241105, "owner_procStart": "13125355", "by": "harelay", "since": 1797259758476}
```

文件先写到临时文件再 rename，写入是原子的。harelay 只在点击“接管”时写入租约，在“交还”时把它转给终端进程，或在没有终端时删除。没有租约时适用上游原有规则：对话已经在别的进程里运行，harelay 就不会续接。

命令行（`HARELAY_HOME` 必须与 `harelay start` 相同）：

```sh
harelay lease show <claude-session-id>              # 租约持有者，以及正在运行这个对话的 Claude 进程
harelay lease take <claude-session-id> [--pid N]    # 把控制权交给终端里的 Claude（默认取唯一一个 entrypoint=cli 的进程）
harelay lease release <claude-session-id>           # 清除租约
harelay lease takeover <claude-session-id>          # 不经网页做「接管」：正在运行的 harelay start 接管，并通知终端
harelay lease handback <claude-session-id>          # 不经网页做「交还」：把控制权交还终端，并通知它
```

`takeover` / `handback` 用于网页还没更新的情况，例如 relay 上的旧网页没有「接管」按钮。命令会先找到这个 `HARELAY_HOME` 下正在运行的 `harelay start`：优先读 `harelay start` 写入的 `$HARELAY_HOME/agent.pid`；旧版本没有这个文件，就扫描 `/proc` 中 `harelay start` 进程的命令行和 `HARELAY_HOME`。随后把租约写成 `by:"harelay"`、所有者为该 agent 的 pid（带 procStart），并像网页一样通过消息通道通知终端。通知失败会恢复原租约并以非零状态退出。正在运行的 agent 每次发送和同步都会重新读取租约文件，不需要重启：

- 被接管后的第一次发送会按最新对话记录续接。之前只读期间的旧缓冲会被丢弃。
- 交还后的第一次同步会让 harelay 自己空闲的 Claude 进程休眠，页面变回只读。正在运行的一轮不受影响。

注意：`lease take --pid <harelay 的 pid>` 会把 harelay 记成“终端”所有者，harelay 反而只读。要让 harelay 接管，请用 `lease takeover`。

终端执行 `lease take` 后，harelay 在下次发送或同步时发现自己已变成只读，返回 `read_only`，并向所有客户端广播 `control` 消息。

## 接管与交还

**接管**（网页「接管」，协议消息 `{t:"takeover", sid}`）：

1. harelay 用自己的 pid 写入租约。
2. 通过 Claude Code 的跨会话消息通道（见下文）通知每个仍在运行这个对话的外部 Claude 进程：
   `控制权已由 harelay 网页端接管（会话 <sid>）。请停止修改文件、启动程序或操作角色，只做只读观察，直到收到交还通知。`
   **任何一条通知没有送达，接管都会失败**：harelay 恢复原来的租约，并返回“未能通知终端，未接管：…”。
3. harelay 关闭自己可能已经过时的进程，按最新的对话记录重新续接。这一步只对租约持有者跳过 `assertClaudeSessionAvailable`。终端进程继续运行。
4. 所有连接的客户端收到 `{t:"control", sid, leased:true}`。

接管可以重复执行。harelay 已经持有租约时（例如第二个浏览器也点了「接管」），这次操作直接成功，不会再发通知。

**交还**（网页「交还终端」，协议消息 `{t:"handback", sid}`）：harelay 先让自己的 Claude 进程休眠。只剩一个终端进程时把租约转给它，否则删除租约。然后发送：
`harelay 网页端已交还控制权（会话 <sid>）。你可以恢复正常工作。`
最后广播 `{t:"control", sid, readOnly:{…}}`。harelay 不持有租约时，交还不做任何事。会话正在运行一轮时，接管和交还都会返回 `busy`。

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

- 会话由其他进程控制时，输入框上方显示「只读 · 终端 Claude（PID n）正在控制这个会话」和「接管」按钮，发送按钮禁用，输入框提示「只读：点“接管”后再发」。
- harelay 持有租约时显示「harelay 已接管，终端 Claude 只读」和「交还终端」按钮。
- 收到 `control` 广播后，所有打开该会话的客户端都会同步更新横幅。只读状态切换时会重新加载记录，因为来源在对话记录文件和实时缓冲之间切换了。

协议改动（`packages/protocol/src/messages.ts`）：

- 新增 `ControlOwner {pid, by, since?, entrypoint?}`。
- `sync_reply` 新增 `readOnly?`、`leased?`。
- 新增广播 `{t:"control", sid, readOnly?, leased?}`。
- 新增请求 `takeover`、`handback`。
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
3. 在网页发送消息，应提示“终端持有控制权；点“接管”后再发”。
4. 点「接管」。终端里的 Claude 会收到接管通知，开始一轮回复。`HARELAY_HOME=/tmp/harelay-lease/home /tmp/harelay-lease/harelay lease show <id>` 显示 `lease: harelay pid …`。用第二个浏览器打开同一会话，横幅应同时变化。之后可以从网页发送消息。
5. 点「交还终端」。终端收到交还通知，网页恢复只读，`lease show` 显示 `lease: terminal pid …`。
6. 也可以在终端执行 `harelay lease take <id>`，网页下次发送时得到 `read_only`。

结束后停止临时的 relay 和工作机，并删除 `/tmp/harelay-lease`。
