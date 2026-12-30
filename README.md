# harelay

harelay 让你在手机或电脑浏览器里使用自己工作机上的 AI 编码工具。你可以在浏览器里续接终端会话、处理工具审批、查看项目文件，也可以让多台工作机上的 Bot 协作。项目文件、会话和自动化任务保存在工作机上。

**Relay server** 提供网页并转发加密消息。**工作机 agent** 主动连接 relay，在本地项目目录里运行你选的编码工具（harness）。两者可以部署在同一台服务器。远程工作机只需能向 relay 发起出站连接。

支持 Claude Code、Codex、Kiro、Pi、GitHub Copilot CLI、OpenCode、Qwen Code 和 DeepSeek Harness（DSH），也可以配置自定义 ACP 工具。

[本机试用](#启动-relay-server) · [生产部署](#生产部署) · [使用手册](docs/usage.md) · [编码工具与 Bedrock 配置](docs/harnesses.md) · [安全模型](#安全模型)

## 启动 relay server

第一次试用可以把 relay、工作机和浏览器都放在本机。准备 Git、Bun 和 Node.js，下面的源码构建已在 Linux x86_64 上用 Bun 1.4.5、Node.js 22.23.5 验证。Vite 需要 Node.js 20.19+（20.x）或 22.12 及以上版本。

```sh
git clone https://github.com/claw-works/harelay.git
cd harelay
bun install --frozen-lockfile
bun run serve
```

用本机浏览器打开 <http://127.0.0.1:15478>。这个命令同时提供网页、配对页和 WebSocket。保持该终端运行。本机试用默认监听回环地址，采用开放登记模式。从手机或其他电脑访问，请按[生产部署](#生产部署)配置域名、HTTPS 和私有登记。

## 启动工作机

在第二个终端进入仓库根目录，用平时运行编码工具的系统用户执行以下命令。使用真实模型时，先在工作机准备好所选工具并完成登录或配置模型凭据。[编码工具配置](docs/harnesses.md)

```sh
bun run agent init --relay ws://127.0.0.1:15478/ws --name mybox
bun run agent start
```

看到 `online` 表示工作机已连接，`harnesses:` 列出检测到的工具。只想体验收发消息时，第二行可以换成 `HARELAY_FAKE=1 bun run agent start`，配对后新建会话选 `fake`，发送 `hello` 会收到 `echo: hello`。

`init` 默认将工作机身份和配置写入 `~/.harelay`。后续启动只需 `start`。每个工作机身份只运行一个 agent。自定义 `HARELAY_HOME` 时，启动、配对和管理命令都要使用同一个目录。

## 配对浏览器

保持前两个进程运行，在工作机的第三个终端进入仓库根目录，执行以下命令。

```sh
bun run agent pair
```

1. 在要配对的浏览器打开终端打印的完整链接，或用手机扫码。一次性链接有效期为 5 分钟。手机需要能访问链接中的 relay 域名。
2. 在网页给浏览器起名，点击「确认并配对」。核对工作机终端显示的名称和设备 ID 与网页一致，再输入 `y`。
3. 在网页上选择这台工作机，点「添加项目」，填入**工作机上已有目录的绝对路径**。从项目右侧的「⋯」新建会话，或选择「续接外部会话」。

每个浏览器单独配对。同一个浏览器可以连接多台工作机，手机也可把网页添加到主屏幕。浏览器经配对后可操作这台工作机上的项目和会话，只配对自己信任的设备。

会话续接、附件与文件库、定时任务、Bot 群和跨工作机转交都有具体操作示例。[使用手册](docs/usage.md) · [在浏览器和终端继续同一个 Claude 会话](docs/control-lease.md)

## 生产部署

生产环境使用可从浏览器和工作机访问的域名。以下用 `relay.example.com` 举例，请替换成你的域名。每个服务可以用 systemd 或 nohup 启动，分机部署时分别在对应主机上执行。

### 构建并安装可执行文件

在与目标机操作系统和 CPU 架构匹配的构建机上，从仓库根目录执行以下命令。

```sh
bun install --frozen-lockfile
bun run build
```

| 构建产物 | 安装位置和用途 |
| --- | --- |
| `dist/harelay-relay` | 放在 relay 主机。单文件内嵌网页，提供首页、`/pair` 和 `/ws` |
| `dist/harelay` | 放在每台工作机。用于登记、配对、运行会话和管理本机任务 |

也可以单独执行 `bun run build:relay` 或 `bun run build:agent`。运行构建产物无需安装 Bun。工作机还需提供所选 harness 的 CLI、凭据及其运行依赖。[工作机配置](docs/harnesses.md)

以下是同机安装示例。分机时只复制相应的二进制和服务文件。后续命令假定 `$HOME/.local/bin` 在执行用户的 `PATH` 中。

```sh
mkdir -p "$HOME/.local/bin"
install -m 755 dist/harelay-relay dist/harelay "$HOME/.local/bin/"
export PATH="$HOME/.local/bin:$PATH"
```

### 启动私有 relay

**systemd 用户服务（Linux）**。将需要的服务模板复制到对应主机。relay 模板已开启私有模式，在 relay 主机上设置对外的 WebSocket 地址后启动。

```sh
mkdir -p "$HOME/.config/systemd/user"
install -m 644 deploy/systemd/harelay-*.service "$HOME/.config/systemd/user/"
mkdir -p "$HOME/.config/systemd/user/harelay-relay.service.d"
cat > "$HOME/.config/systemd/user/harelay-relay.service.d/public-url.conf" <<'UNIT'
[Service]
Environment=HARELAY_PUBLIC_URL=wss://relay.example.com/ws
UNIT
systemctl --user daemon-reload
systemctl --user enable --now harelay-relay.service
```

**nohup**。在 relay 主机上可以用下面的命令后台运行，日志追加到用户目录。

```sh
HARELAY_PRIVATE=1 HARELAY_PUBLIC_URL=wss://relay.example.com/ws \
  nohup "$HOME/.local/bin/harelay-relay" >> "$HOME/harelay-relay.log" 2>&1 < /dev/null &
```

relay 默认监听 `127.0.0.1:15478`。将域名指向反向代理，让浏览器和工作机通过 HTTPS/WSS 访问。下面的 Caddy 示例假设代理和 relay 同机，且 80/443 端口可从公网访问。

```caddyfile
relay.example.com {
    reverse_proxy 127.0.0.1:15478
}
```

加载代理配置后，在浏览器打开 `https://relay.example.com` 应能看到首页。在 relay 主机也可以用 `curl --fail http://127.0.0.1:15478/pair` 检查配对页。`HOST`、`PORT` 可更改监听地址，`STATIC_DIR` 可指定其他网页目录。仅当所有连接均来自正确设置 `X-Forwarded-For` 的可信代理时，才设置 `TRUST_PROXY=1` 按客户端 IP 限流。

### 登记工作机

在 **relay 主机**用运行服务的系统用户签发接入码。

```sh
harelay-relay codes create
```

终端会打印包含 `--relay`、`--code` 和 `--name worker01` 的完整 `harelay init` 命令。通过私密渠道交给工作机用户。**在工作机上**把 `worker01` 改为要显示的名称，再执行这条命令。每个接入码为 20 个字符，30 分钟内可登记一台工作机。登记后用原身份重连即可。接入码用于登记工作机，浏览器随后用自己的配对链接连接。

relay 将登记记录和转发权限存放在 `~/.harelay-relay/admission.sqlite`。自定义 `HARELAY_RELAY_HOME` 时，服务和管理命令都要指向同一目录。管理员用 `harelay-relay workers list` 可查看每台已登记工作机的完整设备 ID 和名称。脚本可用 `harelay-relay workers list --ids-only` 每行读取一个 ID。撤销接入权限时使用 `harelay-relay workers revoke DEVICE_ID`。

私有 relay 在工作机登记和重连时接收工作机的显示名称。旧记录显示「未上报名称」，升级工作机并重启 agent 后会自动补齐。已登记的工作机也可以用原系统用户和状态目录运行新版 `harelay init --name 新名称` 更新名称，原设备 ID 和配对继续有效。

### 运行工作机并配对

看到 `initialized` 后，在工作机上选择一种启动方式。

**systemd 用户服务（Linux）**。在工作机上安装上文的 `deploy/systemd/harelay-agent.service` 模板后执行以下命令。

```sh
systemctl --user daemon-reload
systemctl --user enable --now harelay-agent.service
journalctl --user -u harelay-agent.service -n 30 --no-pager
```

如果日志的 `harnesses:` 缺少已安装的工具，检查服务用户的 `PATH` 是否包含该 CLI 及其运行依赖。可以用 `systemctl --user edit harelay-agent` 在 `[Service]` 中设置完整的 `Environment=PATH=…`，然后重启服务。开机自启且需在用户退出后继续运行时，可在对应主机执行 `loginctl enable-linger "$(id -un)"`，此操作可能需要管理员权限。

**nohup**。在工作机的交互式终端启动 agent 并记下本次启动的 PID。

```sh
nohup "$HOME/.local/bin/harelay" start >> "$HOME/harelay-agent.log" 2>&1 < /dev/null &
echo "harelay worker PID: $!"
tail -f "$HOME/harelay-agent.log"
```

看到 `online` 后按 Ctrl-C 退出日志查看。断开 SSH 后进程会继续运行。停机时，先用 `ps -p PID -o pid=,command=` 核对刚才记下的 PID，再用 `kill PID` 停止对应进程。使用 nohup 的服务需在主机重启后重新启动。

两种方式都在**工作机的交互式终端**生成浏览器配对链接，按上面的步骤在网页和终端各确认一次。

```sh
harelay pair
harelay peers
```

### 升级和备份

在独立终端构建新版本，等运行中的任务结束，再替换可执行文件并重启对应服务。工作机升级需保留 `~/.harelay` 和 harness 自己的配置、历史目录。relay 升级需保留 `~/.harelay-relay`。备份可在服务停止后复制状态目录，保留文件权限和文件库的硬链接关系。

把开放 relay 迁移到私有模式时，先更新 relay、网页和工作机，再开启私有登记。为每台原有工作机签发接入码，用原系统用户、原 `HARELAY_HOME` 和工作机名称执行生成的命令，再重启工作机服务，即可让已有身份使用私有 relay 重连。

## 开发和测试

在完成源码依赖安装后，开发网页时用以下命令启动 relay（15478）和支持热更新的 Vite（5173）。如果本机试用的 `bun run serve` 仍在运行，先在它的终端按 Ctrl-C 释放端口。

```sh
bun run dev
```

工作机仍按上文启动，并在另一个终端运行 `bun run agent pair --web http://127.0.0.1:5173`。`--web` 只选择网页地址，浏览器的 WebSocket 连接使用工作机 `init --relay` 中的地址。

```sh
bun run typecheck
bun run test
```

真实模型测试可用 `HARELAY_REAL=1 bun run test packages/agent/test/real.test.ts` 单独启用，会使用本机凭据并可能产生费用。网页、工作机、relay 和共享协议分别在 `packages/web`、`packages/agent`、`packages/relay` 和 `packages/protocol`。

## 安全模型

- 私有模式要求工作机持码登记。浏览器扫码后只能联系此次配对的临时连接，工作机终端确认并同步配对后才能转发常规消息。`harelay unpair` 同时撤销本地配对和私有 relay 上这台工作机到该浏览器的权限。relay 暂时不可用时，工作机会在下次连接时同步，也可在网络恢复后运行 `harelay init` 重试。
- 工作机和浏览器通过 Ed25519 身份验证，配对后的应用消息端到端加密。relay 可以看到设备 ID、通信时间与大小，也可以丢弃或延迟消息。协议没有前向保密性，设备私钥泄露会影响历史密文。
- 浏览器从托管网页的主机加载客户端代码，因此需要信任网页发布者。工作机私钥、已配对设备及项目记录保存在工作机状态目录中，备份时请保护其访问权限。
- 编码工具继承 agent 的用户权限、凭据和环境变量。仅在信任的项目上启动会话，项目内的 hooks 或工具配置可能执行命令。网页显示的审批取决于所选模式和工具自身的策略。Codex 默认使用 `on-request` 和 `workspace-write`，允许直接写入工作区。

## 许可

harelay 自有代码采用 MIT 许可证。第三方依赖和图标遵循各自的许可条款。工作机二进制包含 Claude Agent SDK 的 JavaScript。[MIT 许可证](LICENSE) · [图标来源与许可](packages/web/public/harness-icons/LICENSE.txt) · [Claude Agent SDK 适用条款](https://code.claude.com/docs/en/agent-sdk/overview#license-and-terms)
