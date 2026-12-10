# harelay

在手机或电脑浏览器里使用工作机上的 Claude Code、Codex 和 Kiro。**Relay server** 提供网页并转发加密消息，**工作机 agent** 在本地项目目录中运行编码工具（harness）。两个进程可以部署在同一台服务器，也可以分开部署。工作机只需能连出到 relay。

## 1. 启动 relay server

以下命令用 Bun 1.4.5 验证。要从源码在本机试用，在终端执行下面的命令。如果 relay 和工作机分开，两边分别准备源码和依赖。部署到服务器可直接使用文中「生产部署」提供的可执行文件构建步骤。

```sh
git clone https://github.com/claw-works/harelay.git
cd harelay
bun install --frozen-lockfile
bun run serve
```

打开 <http://127.0.0.1:15478> 应能看到网页。`serve` 构建网页，并在同一端口提供首页、配对页 `/pair` 和 WebSocket 端点 `/ws`。`bun run relay` 默认只启动 WebSocket，适用于单独托管网页的场景。

## 2. 启动工作机

在工作机上，用拥有项目目录和 harness 登录凭据的用户打开第二个终端，进入仓库根目录。选择客户端和工作机**都能访问**的 relay 地址。

| 使用场景 | 传给 `--relay` 的地址 |
| --- | --- |
| relay、agent 和浏览器都在本机 | `ws://127.0.0.1:15478/ws` |
| 手机、另一台电脑或远程工作机 | `wss://relay.example.com/ws`，替换成客户端可访问且配置了 HTTPS 的域名 |

```sh
bun run agent init --relay ws://127.0.0.1:15478/ws --name mybox
bun run agent start
```

首次 `init` 创建工作机身份和配置，之后启动只需 `start`。看到 `online` 表示已连接，`harnesses:` 后面会列出可用工具。使用真实模型前，先在同一用户下配置好对应工具的登录凭据。只想验证消息收发，可以用 `HARELAY_FAKE=1 bun run agent start` 启动，建会话时选 `fake`，发送 `hello` 会收到 `echo: hello`。

在其他设备上访问时，`127.0.0.1` 指向打开浏览器的设备。即使 relay 和 agent 部署在同一台服务器，配对链接也要使用客户端可以访问的地址。已有工作机可重新执行带新地址的 `init`，它会沿用原身份。重启 agent 后，用新地址生成配对链接。

## 3. 配对手机或电脑浏览器

保持 relay 和 agent 运行，在**工作机上**以同一用户打开交互式终端。进入仓库根目录执行下面的命令。

```sh
bun run agent pair
```

1. 手机扫描终端里的二维码，或在要配对的浏览器打开终端打印的完整链接。链接一次有效，5 分钟后过期。
2. 在网页上给客户端起名，点击「确认并配对」。核对终端显示的名称和设备 ID 与网页的「本机 ID」一致，然后在工作机终端输入 `y`。
3. 网页会进入这台工作机。点击「添加项目」，填入工作机上的项目绝对路径。用项目右侧的「⋯」新建会话或续接外部会话。

手机上可把 harelay 添加到主屏幕。打开工作机页面右上角的「⋯」，选择「添加到主屏幕」。首次配对前也可以从首页点同名按钮。Android 浏览器会弹出安装确认或显示菜单操作说明。iPhone 可在 Safari 的「分享」菜单中选择「添加到主屏幕」。如果从主屏幕打开后看到空的工作机列表，请在这个窗口扫码或粘贴新的配对链接。电脑端直接用浏览器打开网页即可。

要接着在终端里开的 Kiro 对话，选择原项目的「⋯」→「续接外部会话」→ `kiro`。列表按最近更新时间显示该目录的本地会话。选中后会回放历史，接下来发送的消息会保存在原会话里。内置 Kiro 适配器支持 Kiro CLI 3.10.1 的 V2 和 V3 会话。

```sh
bun run agent peers                 # 查看已配对的设备及 ID
bun run agent unpair '我的浏览器'      # 可使用唯一的名称或 ID 前缀，撤销立即生效
```

`init`、`start` 和 `pair` 共用 `~/.harelay`。如设置了 `HARELAY_HOME`，所有终端和后台服务都需要指向同一个目录。每个工作机身份只运行一个 `start` 进程。

## 生产部署（可执行文件）

### 构建和分发

在与目标机操作系统和 CPU 架构匹配的构建机上执行。以下命令已用 Bun 1.4.5 在 Linux x86_64 验证，relay 构建使用 `bun build --asset` 内嵌网页。

```sh
bun install --frozen-lockfile
bun run build
```

| 构建产物 | 复制到哪里 | 用途 |
| --- | --- | --- |
| `dist/harelay-relay` | relay 主机 | 同一个可执行文件提供网页、配对页和 WebSocket |
| `dist/harelay` | 每台工作机 | 提供 `init`、`start`、`pair`、`peers` 和 `unpair` |

也可单独运行 `bun run build:relay` 或 `bun run build:agent`。目标机运行 harelay 只需对应的可执行文件，无需复制源码、网页目录或安装 Bun。工作机按需安装 `claude`、`codex`、`kiro-cli` 并完成登录，确保 agent 的 `PATH` 包含这些命令及其运行依赖。

下面以同一台 Linux 服务器承担两个角色为例。将构建产物和仓库中的 `deploy/systemd/` 复制到服务器后，从包含 `dist/` 和 `deploy/` 的目录执行。分机部署时，在各自主机只安装和启用对应的文件。

```sh
install -d "$HOME/.local/bin" "$HOME/.config/systemd/user"
install -m 755 dist/harelay-relay dist/harelay "$HOME/.local/bin/"
install -m 644 deploy/systemd/harelay-*.service "$HOME/.config/systemd/user/"
systemctl --user daemon-reload
systemctl --user enable --now harelay-relay.service
curl --fail http://127.0.0.1:15478/pair
```

### 让浏览器通过 HTTPS 访问 relay

将域名解析到 relay 的反向代理，允许访问 80/443。下面的 Caddy 配置假设代理和 relay 同机。将域名替换为自己的域名，加载配置后，Caddy 会申请 TLS 证书并转发网页和 WebSocket。

```caddyfile
relay.example.com {
    reverse_proxy 127.0.0.1:15478
}
```

用浏览器打开 `https://relay.example.com` 验证网页。relay 默认监听 `127.0.0.1:15478`，可通过 `HOST` 和 `PORT` 更改。只有 relay 接受的连接全部来自设置 `X-Forwarded-For` 的可信代理时，才应设置 `TRUST_PROXY=1`，使限流按客户端 IP 计算。`STATIC_DIR` 可指定替代内置网页的静态目录。

### 启动工作机服务并配对

在工作机上，以日常使用 harness 的用户初始化一次，将示例域名替换为实际域名。

```sh
"$HOME/.local/bin/harelay" init --relay wss://relay.example.com/ws --name mybox
```

每台工作机只选一种启动方式。使用 systemd 时执行下面的命令。手动通过 SSH 启动可跳到「用 nohup 在后台运行工作机」。

```sh
systemctl --user daemon-reload
systemctl --user enable --now harelay-agent.service
journalctl --user -u harelay-agent.service -n 30 --no-pager
"$HOME/.local/bin/harelay" pair
```

在网页和工作机上完成第 3 节的确认即可。若日志中的 `harnesses:` 缺少预期工具，用 `command -v claude`、`command -v codex` 或 `command -v kiro-cli` 找到安装目录。将该目录加入 `harelay-agent.service` 的 `Environment=PATH=…`，执行 `systemctl --user daemon-reload` 和 `systemctl --user restart harelay-agent.service`。有自定义 `HARELAY_HOME` 时也要在此服务中设置它。

需要开机后自动运行且退出 SSH 后继续服务时，在相应主机执行 `loginctl enable-linger "$(id -un)"`（可能需要管理员权限）。升级时保留工作机的 `~/.harelay` 和 harness 自身的配置、历史目录，重新构建并安装二进制，在会话空闲时重启对应服务。

### 用 nohup 在后台运行工作机

完成上面的 `init` 后，在工作机终端运行以下命令。示例沿用前面的安装路径。如果二进制放在 `~/harelay/dist/`，启动和配对时都将程序路径改为 `"$HOME/harelay/dist/harelay"`。

```sh
nohup "$HOME/.local/bin/harelay" start \
  >> "$HOME/harelay-agent.log" 2>&1 < /dev/null &
echo "$!" > "${HARELAY_HOME:-$HOME/.harelay}/agent.pid"
```

断开 SSH 后 agent 会继续运行。用 `tail -f "$HOME/harelay-agent.log"` 查看日志，按 Ctrl-C 退出日志查看。看到 `online` 后，可以在交互式终端运行 `"$HOME/.local/bin/harelay" pair` 配对。

需要停止这次启动的 agent 时，执行以下命令。服务器重启后需要重新运行启动命令。

```sh
kill "$(cat "${HARELAY_HOME:-$HOME/.harelay}/agent.pid")" && rm "${HARELAY_HOME:-$HOME/.harelay}/agent.pid"
```

## 工作机配置

可以在 `~/.harelay/config.json`（或 `$HARELAY_HOME/config.json`）中补充项目候选目录、Claude 可执行路径和自定义 ACP 工具。下面是示例，保留自己初始化时写入的域名和名称。修改后重启 agent。

```json
{
  "relay": "wss://relay.example.com/ws",
  "name": "mybox",
  "projects": ["/home/me/projects/app"],
  "claude": { "executable": "/home/me/.local/bin/claude" },
  "acp": { "myagent": { "command": "my-agent", "args": ["acp"] } }
}
```

`projects` 中的目录会出现在「添加项目」的候选列表。源码版 Claude 默认使用 Agent SDK 附带的 CLI，可执行文件版默认从 `PATH` 找 `claude`。`claude.executable` 可以指定其他路径。Codex 使用 `codex app-server`，Kiro 使用 `kiro-cli acp`。自定义 ACP 名称须避开 `claude`、`codex` 和 `fake`。

## 开发和测试

```sh
bun run dev          # relay 在 15478，支持热更新的 Vite 网页在 5173
# 工作机仍按第 2 节启动，在另一个终端为开发网页配对
bun run agent pair --web http://127.0.0.1:5173

bun run typecheck
bun run test
```

`--web` 只设置配对网页的地址。浏览器仍然连接 `init --relay` 配置的 WebSocket 地址。需要使用真实模型验证时，运行 `HARELAY_REAL=1 bun run test packages/agent/test/real.test.ts`，可能产生模型调用费用。

代码按角色放在 `packages/relay`、`packages/agent`、`packages/web`。设备身份、加密协议和 relay 客户端在 `packages/protocol`。

## 安全模型

- 工作机和浏览器通过 Ed25519 身份验证，配对后的应用消息端到端加密。relay 可以看到设备 ID、通信时间与大小，也可以丢弃或延迟消息。协议没有前向保密性，设备私钥泄露会影响历史密文。
- 浏览器从托管网页的主机加载客户端代码，因此需要信任网页发布者。工作机私钥、已配对设备及项目记录保存在工作机状态目录中，备份时请保护其访问权限。
- 编码工具继承 agent 的用户权限、凭据和环境变量。仅在信任的项目上启动会话，项目内的 hooks 或工具配置可能执行命令。网页显示的审批取决于所选模式和工具自身的策略。Codex 默认使用 `on-request` 和 `workspace-write`，允许直接写入工作区。
