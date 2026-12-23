# harelay

在手机或电脑浏览器里使用工作机上的 Claude Code、Codex、Kiro、Pi、GitHub Copilot CLI、OpenCode、Qwen Code 和 DeepSeek Harness（DSH）。**Relay server** 提供网页并转发加密消息，**工作机 agent** 在本地项目目录中运行编码工具（harness）。两个进程可以部署在同一台服务器，也可以分开部署。工作机只需能连出到 relay。

## 1. 启动 relay server

以下命令用 Bun 1.4.5 验证。要从源码在本机试用，在终端执行下面的命令。如果 relay 和工作机分开，两边分别准备源码和依赖。部署到服务器可直接使用文中「生产部署」提供的可执行文件构建步骤。

```sh
git clone https://github.com/claw-works/harelay.git
cd harelay
bun install --frozen-lockfile
bun run serve
```

本机试用默认采用开放模式，持有设备密钥的客户端都可以连接 relay。公网部署请使用后面的私有模式。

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

以上命令适用于开放模式。私有 relay 的管理员先在服务器上运行 `harelay-relay codes create`，将输出的整段命令交给工作机用户。源码版签发命令为 `bun run relay codes create`，工作机把输出中的 `harelay init` 换成 `bun run agent init` 即可。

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

要继续 Claude Code 的终端会话，从原项目的「⋯ → 续接外部会话 → claude」选中它。原终端仍在运行时，网页里的「发给终端」会把文字或文件库路径送进同一个 Claude 进程。你随时可以回到终端接着输入，工具审批也在那里处理。需要支持本地会话消息通道的 Claude Code。没有可用通道或同一会话有多个进程时，网页会显示原因并提供历史查看。详见[终端消息与送达回执](docs/control-lease.md)。

普通会话空闲 30 分钟后会休眠，下次发送消息时自动唤醒。Claude 报告仍有会话定时任务或正在执行的后台任务时，harelay 会保留这个进程。

要接着在终端里开的 Kiro 对话，选择原项目的「⋯」→「续接外部会话」→ `kiro`。列表按最近更新时间显示该目录的本地会话。选中后会回放历史，接下来发送的消息会保存在原会话里。内置 Kiro 适配器支持 Kiro CLI 3.10.1 的 V2 和 V3 会话。

```sh
bun run agent peers                 # 查看已配对设备的 ID、名称、配对时间和最后活动时间（UTC）
bun run agent unpair '我的浏览器'      # 可使用唯一的名称或 ID 前缀，撤销立即生效
```

`last active` 显示工作机最近一次确认配对或收到该客户端请求的时间，精确到秒。浏览器的后台刷新也会更新它。升级前已配对的设备会先显示 `unknown`，下次与工作机通信后即显示时间。

`init`、`start` 和 `pair` 共用 `~/.harelay`。如设置了 `HARELAY_HOME`，所有终端和后台服务都需要指向同一个目录。每个工作机身份只运行一个 `start` 进程。

### 配对后怎么用

在新建会话、会话标题栏的「会话操作」以及 Bot 的默认设置中，可以选择「思考强度」。Codex、Claude Code、Kiro、Pi 和 OpenCode 的档位由工作机上的 harness 按模型提供。Kiro 的 V2、V3 会话均支持切换。使用 Kiro 时先选支持调节的具体模型（如 Claude Opus），即可看到档位。选「默认」可恢复默认强度。设置随会话保存，并同步到打开该会话的客户端。当前回合运行或等待审批时修改强度，将在下一条消息生效。工作机升级并重新上线后即可使用。

- **项目文件**　手机上点项目右侧「⋯ → 项目文件」，或在项目会话标题栏点「会话操作 → 项目文件」。展开目录，点文件全屏预览。点左上角返回或用系统返回键可回到原来的文件树。电脑上从项目会话右栏的「文件」进入。每个 Bot 都有独立的家目录（默认在工作机的 `~/.harelay/bots/<Bot ID>/`）。手机和电脑都能从 Bot 旁边的「⋯ → Bot 文件」进入，也可以在关联会话的「会话操作」里打开。两端都支持预览 UTF-8 文本、PNG、JPEG、GIF 和 WebP 图片，以及播放 MP3、WAV、FLAC、Ogg、M4A、AAC 和 WebM 音频。可播放的编码取决于浏览器。单个文件最多预览 2 MiB，电脑还可以直接编辑和保存 512 KiB 以内的文本。项目文件、Bot 文件和文件库的文本预览都可以点「下载」保存原文件，或在「原文」和「Markdown 预览」之间切换。512 KiB 以内的 `.md` 和 `.markdown` 文件默认显示 Markdown，其余文本默认显示原文。

- **资料库和会话附件**　在主列表展开「文件库」，选择「用户上传」或「产出物」。电脑会打开独立标签，可在右栏的文件树选目录或文件，中央窗口显示目录内容或文件预览。手机上点目录逐层进入，点文件全屏预览，返回上一级即可继续浏览。在「全部」视图可在文件库标题下切换工作机。在会话输入框点文件图标也可打开附件选择器。可以多选，也可以在桌面把文件拖入输入框。会话中上传的原件保存在这台工作机的资料库，选「完成」后随消息发送。已上传的文件可以直接点「引用」。工作机把文件的本机路径交给 harness；如果沙箱只能读取工作目录，harness 可以用 `fetch_attachment` 取得该会话附件的副本。图片按钮和粘贴图片仍可给支持视觉的模型直接发送图片。点击会话贴图可放大查看。工作机保留最近 128 张发送给模型的图片，浏览器点开时才读取大图。只保存了缩略图的记录也可以放大。

- **项目产出**　让 Bot 或自动化「把最终文件发布到项目产出」，harness 可以调用 `publish_file` 发布工作目录里的文件。文件卡随发布那一轮的消息一起滚动，点击文件名可预览，旁边的「下载」可以保存原件。会话附件也可直接预览。Markdown 中的网页链接可直接打开，项目内的文件链接可打开工作机文件预览。在标题栏的「会话操作 → 会话产出」可查看和下载本会话历次发布的文件。项目右侧「⋯ → 项目产出」列出版本、来源会话或任务和发布时间；同一台工作机上的其他会话可通过附件按钮选择「项目产出」再引用。Bot 私聊等没有项目的产出在文件库的「未归档产出」里，可以手动归入项目。

选中目录或文件后，电脑标题栏提供「复制路径」「新建文件夹」「删除」等操作，手机上从标题旁的「⋯」操作。在「用户上传」点「上传」可选择文件，也可以从本机把多个文件或整个文件夹拖到主区域。松开前会显示目标目录。拖入文件夹会保留层级和浏览器交付的隐藏项，已有的同名目录会合并。点「找不到隐藏文件夹？」可查看本机选择器的操作方法，例如 macOS 的 ⌘ + Shift + . 或 Linux 的 Ctrl + H。「⋯ → 移动到…」可移动文件或整个目录，进入目标目录后点「移到这里」。两个分类共用文件夹，只能删除空文件夹。文件预览支持 2 MiB 以内的 UTF-8 文本、Markdown、基础图片和音频，其他格式和较大文件可以下载。

默认存储根目录为 `~/.harelay/library/`。设置了 `HARELAY_HOME` 时使用 `$HARELAY_HOME/library/`。其中 `files/` 是网页可管理的目录树，上传资料和项目产出共用这棵树。已有文件在升级后出现在根目录。会话保留独立的稳定原件路径，目录移动或改名后仍能读取附件。目录中的文件与原件使用硬链接，备份时请保留硬链接关系（例如 `rsync -aH`）。文件夹操作逐级检查目录，拒绝绝对路径、`..` 和符号链接。

文件沿加密 relay 分块传输，工作机用 SHA-256 校验原件。在同一浏览器里重新选择同一文件或点击「重试上传」，会从工作机已确认的位置继续；未完成的上传保留七天。文件库上传、会话文件附件和产出文件默认每个最多 1 GiB（1,073,741,824 字节）。可在目标工作机的 `$HARELAY_HOME/config.json` 中设置 `libraryMaxBytes`（正整数字节数），重启 agent 后生效。备份工作机时应一并备份 `library/` 的文件与 `queue.sqlite` 的索引和引用。移除库里的版本后，已有会话的下载仍然有效；在附件窗口的「本会话引用」中移除最后一个引用后，已从库移除的原件会释放磁盘空间。

- **排队与撤回**　会话忙时可以继续发文字和图片。看到「工作机已接收」后就能关闭网页。工作机会按顺序发送，轮到之前可以撤回。如果工作机重启时刚好在发送，先核对会话记录，再从队列点「重试」或「撤回」。
- **工作机详情**　选中一台工作机，手机点标题栏「⋯ → 工作机详情」，电脑点侧栏底部的齿轮进入。可以核对运行中 agent 的 Git 版本、最近连上 relay 的时间、支持的功能，以及各 harness 的可用性和最近一次启动结果。工作机终端可以用 `harelay --version` 核对安装版本。
- **会话与 Bot 状态**　绿点表示运行中、唤醒中或等待审批，灰点表示当前没有活跃任务，或工作机未连接。Bot 汇总这台工作机上关联会话的状态。把鼠标移到圆点上可查看具体状态。
- **消息**　点铃铛旁的「消息」可以看到各台工作机的待审批请求、任务失败和此浏览器最近收到的系统通知。通知摘要和图片说明支持 Markdown。点消息可看完整结果并复制代码块。点待审批请求会进入对应会话的审批卡。
- **系统通知**　在「消息」中展开「系统通知」，给需要提醒的工作机点「开启通知」，允许浏览器通知，再点「测试通知」确认。关闭网页后仍可收到审批和任务失败提醒，点通知可以回到对应会话。iPhone 和 iPad 需要从主屏幕图标打开。工作机需能通过 HTTPS 访问浏览器的推送服务，订阅和密钥存放在工作机的 `HARELAY_HOME/push.sqlite` 中。
- **交给另一个 Agent**　在会话顶部点「交接」，选择同一工作机上的另一个 harness。核对并编辑最近要求、回复、工作区改动、近期提交和已记录的测试结果，点「创建会话并发送」。接手的 Agent 会在原目录开始一个新会话。
- **手机审查改动**　在项目会话顶部点「改动」，选文件和具体一行，写下意见，再点「发到当前会话」。消息会带上路径、修改前或修改后的行号及附近代码。
- **查找历史正文**　在工作机顶部搜索框输入关键词即可筛选会话、项目和 Bot。按回车或点框内的「查正文」，正文匹配片段会出现在同一列表。点开片段可读该条消息并回到原会话。工作机按批搜索已接入 harelay 的未归档会话。Claude 和 Codex 会按需补建旧会话索引；升级前的 Kiro 或其他 ACP 会话可在打开回放后搜索。

### 把一项任务转交给另一台工作机

用同一个浏览器配对两台工作机，更新并重启两台 agent。在来源会话打开「会话操作 → 跨工作机转交」，选目标工作机和已登记的本地项目。可以指定 harness 新建会话，也可以直接选择目标项目的已有会话。浏览器会记住这两个项目的对应关系。填好任务名称、编辑交接摘要和验收标准后点「转交任务」。

也可以在来源会话里说「把 macOS 兼容性测试交给 aws-mac 的 harelay 项目」。harness 可调用 `prepare_transfer` 准备任务名称、指令和提交，返回一个可预览的草稿链接。用已配对的浏览器打开，核对目标后点「转交任务」。草稿正文保存在来源工作机，链接只含记录编号。

Git 项目的转交卡会记录来源会话的完整 HEAD。若目标项目缺少该提交，先在来源推送，再在目标项目执行 `git fetch`。工作机会为任务准备检出指定提交的独立 Git worktree。新建的会话直接在此目录启动。选择已有会话时，原会话会收到工作目录、提交号和任务要求，按原审批设置在该目录执行。目标项目原有的分支和本地修改会保留。来源的未提交改动只在预览中提示。

工作目录保存在目标工作机 `HARELAY_HOME` 同级的 `.harelay-worktrees/` 下，任务结束后可用 `git worktree list` 查看。没有指定 Git 提交时，已有会话使用自己的工作目录，新会话使用目标项目目录。

目标工作机确认落盘后会接手执行，忙碌的会话会先排队，此时可以关闭网页。配对双方的浏览器打开来源会话时会把最新回执写回来源工作机。任务成功完成后，卡片会从会话底部自动隐藏。在会话顶部打开「会话操作 → 转交记录」，可查看历次结果或打开接手会话。未收到确认时可在原卡点「重试转交」，重复投递同一编号只执行一次。

如果旧版目标工作机提示「已有会话检出的提交与任务不同」，可以在原转交卡点「在独立新会话接手」。浏览器会先核对目标回执。尚未接收的任务会沿用原编号、项目、harness 和提交，在新会话中运行。要继续使用当初选定的会话，可更新并重启目标工作机，再点「重试转交」。

### 让不同工作机的 Bot 在群里协作

1. 更新 relay 和参与的工作机 agent，并重启各自的服务。用同一浏览器配对这些工作机，在每台工作机上登记项目并创建 Bot。
2. 打开「全部」或某台工作机，在「群」旁点「＋」。为群起名，选一台常在线的托管工作机。每位成员选一个 Bot 和它在本机工作的项目。选好平时跟你对话的「对接 Bot」，点「创建群」。
3. 直接发消息给对接 Bot，或在「接收成员」中选另一位。比如「请把 macOS 构建检查交给 Mac 上的 Bot，拿到结果后告诉我」。成员可以继续分工，执行结果会回到群里，也会送回委派这项任务的 Bot。点「群进度」中的「停止任务」可以叫停该项工作。
4. 打开「消息」里的「群待决定」或回到群页，答复问题、允许一次工具调用或拒绝。在「成员会话」里可查看配对工作机上的执行细节。群记录支持关键词搜索、更早记录和来源跳转。浏览器和成员 Bot 都可以分享单个不超过 2 MiB 的附件。

**谁能处理群消息？** 这一版面向一位操作者。凡是已与托管机配对的浏览器，都代表这位操作者，可以看群记录、处理待办和单次工具审批。手机处理后电脑会同步，记录保留实际发言的设备 ID。添加远端成员时，浏览器也要与成员工作机配对授权。私有 relay 只在两台工作机相互授权后转发群通信。移除成员后，托管机停止向它提供群记录和新任务。

**记录存在哪里？** 托管工作机在 `$HARELAY_HOME/groups/<群编号>/` 下保存 SQLite 群记录和附件，默认状态目录为 `~/.harelay`。relay 转发端到端加密的数据。成员接到任务时取得近期群消息、笔记和决定，也可以按需搜索历史。每位 Bot 在每个群有自己的会话，具体工具调用和项目文件保留在成员工作机。Git 项目首次运行时从本机当前提交创建该成员专用的 worktree。普通目录中的群任务由同一工作机按目录串行执行。

**关掉浏览器后呢？** 已送达托管机的任务由工作机继续执行。浏览器缓存最近读过的群，可在离线时把消息和附件加入待发队列，下次打开并连上托管机后补发。托管机离线时，成员工作机会暂存回执。成员工作机执行中重启，任务会标记中断，可以查看记录后重新安排。

**如何跨会话共享结论？** 群内可用 `group_note` 记笔记、`group_search` 搜群记录。成员也可用 `group_delegate` 分工、`group_question` 请你决定，用 `group_share_file` 和 `group_fetch_file` 收发附件。同一工作机上的同项目会话可用 `project_note` 和 `project_search` 保存、查询项目笔记，查询结果带来源会话编号。项目笔记存于本机 `$HARELAY_HOME/project-notes.sqlite`，需要向其他工作机分享时由成员明确发到群里。

### 让 harness 执行自动化任务

在项目会话或 Bot 主聊天里直接告诉助手要做什么、什么时候做。例如「每隔一小时运行本项目的单元测试，把失败的用例汇总到消息通知」，或「北京时间明天上午 9 点总结本项目最近的提交，只执行一次」。也可以先说「定义一个手动任务，叫作发布摘要，内容是总结上次发布以来的改动」，之后再说「运行发布摘要」。

工作机通过随会话启动的 MCP 服务向 harness 提供 `define_task`、`list_tasks`、`run_task`、`pause_task`、`resume_task` 和 `delete_task`。同一会话内按任务名创建或更新。支持手动、指定时间单次运行，以及固定分钟间隔重复。指定时间带 UTC 偏移；间隔任务可以另设首次运行时间。

在创建任务的会话里说「暂停发布摘要」或「恢复发布摘要」，助手会按名称调用对应工具。也可以在任务提示词中写「若检查失败，暂停本任务并汇报原因」。任务专属会话可省略工具的 `name` 参数，暂停自己的后续调度后继续完成本次汇报。

从工作机终端启动的 agent 可用本地 CLI 管理同一 `HARELAY_HOME` 的任务。按完整名称操作，遇到同名任务可先列出任务，再指定 ID。

```sh
harelay tasks pause "发布摘要"
harelay tasks list
harelay tasks resume --id '从列表复制的任务ID'
```

打开「全部」或某台工作机，在「自动化」中新建任务时可选择工作机、项目和 harness。点任务名直接打开它的专属会话，首次运行前也可以打开。每次执行都沿用这个会话。助手创建的任务在首次打开或执行时继承来源会话的工作目录、harness、模型、思考强度及审批设置。归档来源会话后任务继续运行。

电脑上右键点击任务，手机上长按任务或点右侧「⋯」，即可查看详情、立即运行、暂停、启动、重命名或删除。改名后的执行结果使用新名称，历史通知保留原名。

「暂停任务」取消排队并暂停后续调度，正在执行的一次会继续完成。「启动任务」恢复调度，周期任务从下一个计划时间继续，已到期且尚未执行的单次任务会运行一次。手动任务可用「立即运行」执行。

点击标题栏铃铛，在「消息」里查看执行结果和待审批请求。通知保留每次执行的时间、状态及助手回复，删除任务后仍可查看。启用系统通知的浏览器也会收到提醒。工作机保持运行即可关闭网页。工作机关机期间错过的多个周期合并执行一次，执行中途重启会标记中断，可在任务里手动重试。

每台需要执行任务的工作机都要更新并重启 agent。任务存在这台工作机的 `HARELAY_HOME/automations.sqlite` 中。

工作机队列和正文索引保存在该工作机的 `HARELAY_HOME` 中，默认是 `~/.harelay`。已有部署需要更新网页，并在需要这些功能的工作机上更新和重启 agent，原有配对可以继续使用。

### 把图片发到收件箱

可以在会话里说「把 `reports/chart.png` 和 `reports/summary.webp` 发到我的收件箱」。harness 调用 `harelay_automation` 的 `send_images` 工具，传入 `paths` 数组和可选的 `caption`。普通会话立即生成图片消息，自动化任务的图片随本次执行结果一起送达。点铃铛打开消息，可以翻看多张图片、点图查看原始尺寸或保存图片。

图片须位于当前会话的工作目录内。支持 PNG、JPEG、WebP 和 GIF，每张最多 12 MiB，每条消息最多 8 张、合计最多 24 MiB。工作机会保存发送时的副本。浏览器在查看时通过已配对的端到端加密 relay 连接分块取图，加载图片时需要工作机在线。工作机最多保留 256 MiB 图片副本，空间用满后优先回收最早已送达的副本，消息保留文件名和过期提示。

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
# 把 relay.example.com 改为浏览器和工作机都能访问的实际域名
mkdir -p "$HOME/.config/systemd/user/harelay-relay.service.d"
cat > "$HOME/.config/systemd/user/harelay-relay.service.d/private.conf" <<'EOF'
[Service]
Environment=HARELAY_PRIVATE=1 HARELAY_PUBLIC_URL=wss://relay.example.com/ws
EOF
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

### 在 relay 上签发工作机接入码

用运行 relay 的系统用户执行下面的命令。签发和撤销都通过服务器本地终端操作。

```sh
"$HOME/.local/bin/harelay-relay" codes create
```

终端会打印到期时间和以下两行。将两行一起发给工作机用户，使用终端生成的实际接入码。每个码有 20 个字符，30 分钟内可以登记一台工作机。

```sh
# 请把末尾的 worker01 改成这台工作机的名称，例如 office-linux。这个名称会显示在工作机列表里。
harelay init --relay wss://relay.example.com/ws --code ABCDEFGHJKLMNPQRSTUV --name worker01
```

管理员签发并交付接入码即完成批准。工作机用自己的密钥兑换，relay 只保存码的摘要。首次兑换成功后，工作机用原身份重连即可。若兑换时断线，用同一个工作机状态目录重试原命令即可。另一台工作机需要单独领码。请通过私密渠道交付这段命令。

```sh
harelay-relay workers list                 # 列出已登记工作机的完整设备 ID
harelay-relay workers revoke DEVICE_ID   # 替换成实际 ID，撤销该机及其浏览器转发权限
```

登记记录和转发权限保存在 `~/.harelay-relay/admission.sqlite`。设置 `HARELAY_RELAY_HOME` 可以更换目录，后台服务和管理命令须使用同一目录。备份时停止 relay 后复制整个目录，或用 SQLite 在线备份。已有开放 relay 迁移到私有模式时，先升级 relay、工作机和配对网页，然后开启私有模式。给每台已有工作机签发一个码，以原系统用户和原 `HARELAY_HOME` 执行输出的命令，保留原工作机名称。这样会登记原身份，并把已有的浏览器配对同步到 relay。

### 启动工作机服务并配对

在工作机上，以日常使用 harness 的用户执行管理员发来的命令。确保 `harelay` 在 `PATH` 中，或将命令开头改为 `"$HOME/.local/bin/harelay"`。看到 `initialized` 后启动工作机。

每台工作机只选一种启动方式。使用 systemd 时执行下面的命令。手动通过 SSH 启动可跳到「用 nohup 在后台运行工作机」。

```sh
systemctl --user daemon-reload
systemctl --user enable --now harelay-agent.service
journalctl --user -u harelay-agent.service -n 30 --no-pager
"$HOME/.local/bin/harelay" pair
```

在网页和工作机上完成第 3 节的确认即可。若日志中的 `harnesses:` 缺少预期工具，用 `command -v claude`、`command -v codex` 或 `command -v kiro-cli` 找到安装目录。将该目录加入 `harelay-agent.service` 的 `Environment=PATH=…`，执行 `systemctl --user daemon-reload` 和 `systemctl --user restart harelay-agent.service`。有自定义 `HARELAY_HOME` 时也要在此服务中设置它。

需要开机后自动运行且退出 SSH 后继续服务时，在相应主机执行 `loginctl enable-linger "$(id -un)"`（可能需要管理员权限）。升级时保留工作机的 `~/.harelay` 和 harness 自身的配置、历史目录，重新构建并安装二进制，在会话空闲时重启对应服务。

### 用 nohup 在后台运行私有 relay

采用 nohup 部署时，在 relay 主机替换域名后执行。运行管理命令时使用同一系统用户。重启服务器后需重新执行启动命令。

```sh
HARELAY_PRIVATE=1 HARELAY_PUBLIC_URL=wss://relay.example.com/ws \
  nohup "$HOME/.local/bin/harelay-relay" >> "$HOME/harelay-relay.log" 2>&1 < /dev/null &
```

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

### 在工作机使用 GitHub Copilot CLI

工作机安装 GitHub 官方 CLI 并确保服务用户的 `PATH` 包含 `copilot`。使用 GitHub 托管的模型时运行 `copilot login`。harelay 通过 `copilot --acp` 接入。在网页「新建会话」选择 `copilot`，或在项目的「⋯ → 续接外部会话」选择同一工作目录下的终端历史。

```sh
npm install -g @github/copilot
copilot --version
```

**改用 Amazon Bedrock**　下面的例子使用 Copilot CLI 1.0.128 和 `us-east-1` 区域。Claude 使用 Anthropic Messages API，GPT 使用 OpenAI Responses API。推理由 AWS 计费。工作机需要可调用所选模型并可使用 Bedrock 短期 API 密钥的 AWS 身份。使用实例角色时，AWS 工具会从默认凭据链取得临时凭据。

```sh
python3 -m venv "$HOME/.local/share/harelay/copilot-bedrock-venv"
"$HOME/.local/share/harelay/copilot-bedrock-venv/bin/pip" install aws-bedrock-token-generator
```

在 Copilot 的 `~/.copilot/providers.json` 中加入下列 provider 和模型。已有其他 provider 时，分别追加到对应数组。Copilot 的 `apiKeyCommand` 在每次请求前生成短期密钥。

```json
{
  "providers": [{
    "name": "bedrock",
    "type": "anthropic",
    "baseUrl": "https://bedrock-runtime.us-east-1.amazonaws.com/anthropic",
    "apiKeyCommand": "\"$HOME/.local/share/harelay/copilot-bedrock-venv/bin/python\" -c 'from aws_bedrock_token_generator import provide_token; print(provide_token(region=\"us-east-1\"))'"
  }, {
    "name": "bedrock-openai",
    "type": "openai",
    "baseUrl": "https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1",
    "wireApi": "responses",
    "apiKeyCommand": "\"$HOME/.local/share/harelay/copilot-bedrock-venv/bin/python\" -c 'from aws_bedrock_token_generator import provide_token; print(provide_token(region=\"us-east-1\"))'"
  }],
  "models": [{
    "id": "claude-sonnet-4.6",
    "provider": "bedrock",
    "modelId": "claude-sonnet-4.6",
    "wireModel": "us.anthropic.claude-sonnet-4-6"
  }, {
    "id": "claude-opus-5.5",
    "provider": "bedrock",
    "modelId": "claude-opus-5.5",
    "wireModel": "global.anthropic.claude-opus-5-5"
  }, {
    "id": "gpt-6.2-astra",
    "provider": "bedrock-openai",
    "modelId": "gpt-6.2-astra",
    "wireModel": "global.openai.gpt-6.2-astra"
  }, {
    "id": "gpt-6.2-sol",
    "provider": "bedrock-openai",
    "modelId": "gpt-6.2-sol",
    "wireModel": "global.openai.gpt-6.2-sol"
  }, {
    "id": "gpt-6.3-astra",
    "provider": "bedrock-openai",
    "modelId": "gpt-6.3-astra",
    "wireModel": "global.openai.gpt-6.3-astra"
  }]
}
```

```sh
copilot config model bedrock/claude-sonnet-4.6
COPILOT_OFFLINE=true copilot -p 'Reply with OK.'
```

可在 `models` 中为工作机有权调用的其他 Bedrock 模型追加条目。更新后重启工作机，在「新建会话 → copilot → 模型」选择。已有会话可以在标题栏的「会话操作 → 模型」切换，下一条消息会使用所选模型。

仅使用 Bedrock 时，让工作机启动进程继承 `COPILOT_OFFLINE=true`。systemd 用户服务可通过 `systemctl --user edit harelay-agent` 在 `[Service]` 下加入 `Environment=COPILOT_OFFLINE=true`，重启工作机服务后生效。使用 nohup 时在 `nohup harelay start` 前加上该环境变量。这个开关会关闭 Copilot 的 GitHub 登录、内置 GitHub MCP 和云端功能；配置的 Bedrock 端点仍可联网。

[GitHub 自定义模型说明](https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-llm-models) · [Amazon Bedrock Messages API](https://docs.aws.amazon.com/bedrock/latest/userguide/inference-messages-api.html) · [Amazon Bedrock Responses API](https://docs.aws.amazon.com/bedrock/latest/userguide/inference-responses-api.html)

### 在工作机使用 OpenCode

安装 OpenCode CLI，让启动工作机的服务用户能在 `PATH` 中找到 `opencode`，然后重启工作机。网页「新建会话」选择 `opencode` 即可使用。模型和思考强度取自工作机的 OpenCode 配置。终端会话结束后，从同一项目的「⋯ → 续接外部会话 → opencode」载入历史并接着聊。

```sh
npm install -g opencode-ai
opencode --version
opencode models
```

**使用 Amazon Bedrock**　在工作机的 `~/.config/opencode/opencode.json` 中配置模型和区域。下面的示例适用于这台使用 EC2 实例角色的工作机。OpenCode 1.19.6 通过 `profile` 启用 AWS 凭据链。如果工作机使用命名的 AWS profile，填入对应名称。

```json
{
  "$schema": "https://opencode.ai/config.json",
  "model": "amazon-bedrock/us.anthropic.claude-sonnet-4-6",
  "enabled_providers": ["amazon-bedrock"],
  "provider": {
    "amazon-bedrock": {
      "options": { "region": "us-east-1", "profile": "default" }
    }
  }
}
```

可用 `opencode models amazon-bedrock` 查看模型 ID。在网页的「会话操作」里可以切换模型，并为支持的模型调整思考强度。没有自定义权限规则时，harelay 启动的 OpenCode 会为工具操作申请审批。已有原生权限规则时，OpenCode 由这些规则决定哪些操作需要交给网页审批。

[OpenCode ACP 文档](https://opencode.ai/docs/acp/) · [OpenCode 模型提供商](https://opencode.ai/docs/providers/#amazon-bedrock)

### 在工作机使用 Qwen Code

在工作机安装官方 CLI，以运行工作机服务的用户启动 `qwen`，通过 `/auth` 配置模型提供商。也可以沿用已有的 `~/.qwen/settings.json`。使用其他配置目录时，让工作机继承 `QWEN_HOME`。下面的命令可检验当前用户能否调用模型。

```sh
npm install -g @qwen-code/qwen-code
qwen --version
qwen -p '只回复 OK'
```

重启工作机后，在「新建会话」选 `qwen`。标题栏的「会话操作 → 模型」支持在同一对话里切换 Qwen Code 已配置的模型。工具审批通过网页处理。要接着聊一段终端对话，先退出原终端会话，再从对应项目的「⋯ → 续接外部会话 → qwen」选择记录。列表显示最近 200 个本项目会话。

**使用 Bedrock**　Qwen Code 0.30.5 支持 OpenAI 兼容端点。使用 LiteLLM 时，给它配置工作机的 AWS 角色和 `bedrock/converse/qwen.qwen3-coder-next` 等模型，再把 `modelProviders.openai` 条目的 `baseUrl` 指向本机网关的 `/v1`，`id` 填网关的模型别名，`envKey` 指定本地网关密钥的变量名。设置 `security.auth.selectedType` 为 `openai`，`model.name` 为默认别名。AWS 临时凭据由网关通过 AWS 凭据链取得。

[Qwen Code 认证说明](https://github.com/QwenLM/qwen-code/blob/v0.30.5/docs/users/configuration/auth.md) · [Qwen Code 模型配置](https://github.com/QwenLM/qwen-code/blob/v0.30.5/docs/users/configuration/model-providers.md) · [LiteLLM Bedrock 配置](https://docs.litellm.ai/docs/providers/bedrock)

### 在工作机使用 DeepSeek Harness（DSH）

harelay 使用官方 `dsh acp` 接口。以工作机服务用户安装 DSH，确认服务的 `PATH` 能找到 `dsh`。下列命令按已验证的版本固定安装，需要 Node.js 24.22.3 以上的 24.x，或 26.13.1 以上的版本。

```sh
npm install -g @deepseek-ai/dsh@0.3.0-rc.3
dsh --version
dsh acp --help
```

使用官方 DeepSeek 服务时，给工作机进程配置 `DEEPSEEK_API_KEY`。已有 AWS 工作机角色时，也可以使用 DSH 自带的 Bedrock 提供商。在 `~/.dsh/profiles/acp/cordis.patch.yml` 加入下列配置，已有同名条目时合并配置。在 `~/.dsh/.env` 设置 `AWS_PROFILE=default`（或自己的 AWS profile）和 `AWS_REGION=us-east-1`，让 DSH 识别 Bedrock 路由并使用 AWS 凭据链。

```yaml
- id: llm-pi-ai
  config:
    providers:
      amazon-bedrock:
        baseURL: https://bedrock-runtime.us-east-1.amazonaws.com
        models:
          - id: deepseek.v3.2
            name: DeepSeek V3.2 (Bedrock)
            contextWindow: 131072
            maxTokens: 4096
          - id: qwen.qwen3-coder-next
            name: Qwen3 Coder Next (Bedrock)
            contextWindow: 131072
            maxTokens: 4096
          - id: global.openai.gpt-6.3-astra
            name: GPT-6.3 Astra (Global)
            contextWindow: 1050000
            input: [text, image]
            reasoningEfforts: {low: low, medium: medium, high: high, xhigh: xhigh, max: max}
          - id: global.openai.gpt-6.2-astra
          - id: global.openai.gpt-6.2-sol
          - id: global.anthropic.claude-fable-5-2
          - id: global.anthropic.claude-opus-5-5
          - id: global.anthropic.claude-sonnet-5-5
- id: acp
  config:
    provider: amazon-bedrock
    model: deepseek.v3.2
```

第一次安装 DSH 后，重启工作机，在「新建会话」选择 `dsh` 和模型。只更新上述模型列表时，刷新网页并新建 DSH 会话即可读取新配置。会话内可在「会话操作 → 模型」切换，并调整当前模型支持的思考强度。DSH 需要授权时会把请求送到浏览器。

要让终端命令 `dsh headless` 使用相同的模型列表，把同一段 `llm-pi-ai` 配置合并到 `~/.dsh/profiles/headless/cordis.patch.yml`。下面用 `agent-default-model` 将终端的默认模型设为 Opus 5.5。

```yaml
- id: agent-default-model
  config:
    provider: amazon-bedrock
    model: global.anthropic.claude-opus-5-5
```

**通过 Bedrock Mantle 使用 GPT‑6.3 Astra**　网页中的 `GPT-6.3 Astra (Global)` 使用 Runtime 的跨区域推理配置。要使用 Mantle 在 `us-east-1` 的区域额度，可复用工作机上的 LiteLLM 网关。在网关的 `model_list` 中追加以下条目，然后重载网关。网关使用自己的 AWS 凭据链签名。

```yaml
- model_name: openai.gpt-6.3-astra
  litellm_params:
    model: bedrock_mantle/openai.gpt-6.3-astra
    aws_region_name: us-east-1
  model_info:
    mode: responses
    supported_endpoints: [/v1/responses]
    use_openai_responses_path: true
    supports_reasoning: true
```

在 DSH 的 `llm-pi-ai.config.providers` 下加入以下条目，与 `amazon-bedrock` 同级。将 `baseURL` 中的端口改为本机网关端口，在工作机用户的 `~/.dsh/.env` 设置 `MANTLE_GATEWAY_KEY` 为本机网关密钥，并将文件权限设为 `0600`。刷新网页后，在「新建会话 → dsh → 模型」选择 **GPT-6.3 Astra (Mantle)**。该条目将请求发往 `https://bedrock-mantle.us-east-1.api.aws/openai/v1/responses`。

```yaml
bedrock-mantle:
  displayName: Bedrock Mantle
  api: openai-responses
  apiKeyEnv: MANTLE_GATEWAY_KEY
  baseURL: http://127.0.0.1:18475/v1
  models:
    - id: openai.gpt-6.3-astra
      name: GPT-6.3 Astra (Mantle)
      contextWindow: 1050000
      input: [text, image]
      reasoningEfforts: {low: low, medium: medium, high: high, xhigh: xhigh, max: max}
```

[AWS 的 GPT‑6.3 Astra 模型与端点说明](https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-openai-gpt-6-3-astra.html)

终端的 DSH 会话可从项目的「⋯ → 续接外部会话 → dsh」打开。请先退出持有该会话的终端，并确保两端使用同一个 `DSH_HOME` 和项目目录。DSH 负责恢复模型上下文。使用默认 v4 JSONL 存储时，网页还会显示最近 100 条用户和助手文本，支持原生 Zstandard 压缩记录。自定义存储后端的旧消息预览取决于其是否保留默认格式。

[DSH ACP 协议](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.3/packages/acp/acp/README.md) · [DSH 提供商配置](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.3/packages/llm/llm-pi-ai/README.md)

### 在工作机使用 Pi 和 Amazon Bedrock

工作机需要 Node.js 22.19 或更高版本。在运行 agent 的系统用户下安装 Pi，确保服务的 `PATH` 包含 `node` 和 `pi` 所在目录，然后重启 agent。已有 `config.acp.pi` 的工作机继续使用原来的 ACP 配置。

```sh
npm install --global --prefix "$HOME/.local" @earendil-works/pi-coding-agent@1.10.0
"$HOME/.local/bin/pi" --version
```

Pi 使用工作机上的 AWS 凭据。可在 Pi 终端运行 `/login`，选择 Amazon Bedrock 和已有的 AWS profile，也可在工作机服务环境中设置 `AWS_PROFILE`、`AWS_REGION`。EC2 实例角色可以通过 AWS SDK 的默认凭据链提供短期凭据。以下命令用默认 profile、美国东部区域和 Sonnet 4.6 做一次实际调用，可换成已授权的 profile、区域及模型 ID。

```sh
AWS_PROFILE=default AWS_REGION=us-east-1 pi --no-session --no-tools \
  --provider amazon-bedrock --model us.anthropic.claude-sonnet-4-6 -p 'Reply with OK.'
```

在网页「新建会话」中选择 `pi` 和带有 **Bedrock** 标识的模型。会话中可通过「会话操作 → 模型」切换，Bot 和自动化也能使用 Pi。模型菜单来自工作机的 Pi 模型目录，实际调用权限由 AWS IAM 决定。提示 `bedrock:InvokeModelWithResponseStream` 被拒绝时，请核对当前调用身份对所选模型或推理配置及其路由目标的权限。

在工作机的 `~/.pi/agent/settings.json` 中可设置默认模型，也可以用 `enabledModels` 指定网页菜单中的模型及顺序。下面的例子默认使用 Global Fable 5.2，并允许切换到 Global Opus 5.5。省略 `enabledModels` 或所有条目均未匹配时，网页显示完整模型目录。单独切换某个会话的模型只影响那个会话。

```json
{
  "defaultProvider": "amazon-bedrock",
  "defaultModel": "global.anthropic.claude-fable-5-2",
  "enabledModels": [
    "amazon-bedrock/global.anthropic.claude-fable-5-2",
    "amazon-bedrock/global.anthropic.claude-opus-5-5"
  ]
}
```

**通过 Bedrock Mantle 使用 GPT‑6.3 Astra**　Pi 可以直连 `us-east-1` 的 Mantle Responses API。下面的配置复用本文 Copilot 一节安装的 `aws-bedrock-token-generator`。若装在其他 Python 环境，请替换 `apiKey` 命令中的解释器路径。Pi 在每次请求时执行这条命令，用工作机的 AWS 身份生成短期密钥。

把 `bedrock-mantle` 合并到工作机用户的 `~/.pi/agent/models.json` 的 `providers` 中。

```json
{
  "providers": {
    "bedrock-mantle": {
      "baseUrl": "https://bedrock-mantle.us-east-1.api.aws/openai/v1",
      "api": "openai-responses",
      "apiKey": "!\"$HOME/.local/share/harelay/copilot-bedrock-venv/bin/python\" -I -c 'from aws_bedrock_token_generator import provide_token; print(provide_token(region=\"us-east-1\"))'",
      "models": [{
        "id": "openai.gpt-6.3-astra",
        "name": "GPT-6.3 Astra (Mantle)",
        "input": ["text", "image"],
        "reasoning": true,
        "thinkingLevelMap": {"off": null, "minimal": null, "xhigh": "xhigh", "max": "max"},
        "contextWindow": 1050000,
        "maxTokens": 130000,
        "cost": {
          "input": 8.8, "output": 44, "cacheRead": 0.44, "cacheWrite": 11,
          "tiers": [{"inputTokensAbove": 272000, "input": 17.6, "output": 66, "cacheRead": 0.88, "cacheWrite": 22}]
        }
      }]
    }
  }
}
```

如果 `settings.json` 已设置 `enabledModels`，在数组中追加 `bedrock-mantle/openai.gpt-6.3-astra`。刷新网页，在「新建会话 → pi → 模型」选择 **GPT-6.3 Astra (Mantle)**。终端可用同一个模型 ID 实测。

```sh
pi --no-session --no-tools --model bedrock-mantle/openai.gpt-6.3-astra -p '只回复 OK'
```

[AWS 的 GPT‑6.3 Astra 端点、模型限制与区域定价](https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-openai-gpt-6-3-astra.html)

选「项目 ⋯ → 续接外部会话 → pi」可继续相同目录中的 Pi 终端会话。网页使用 Pi 的内置工具、harelay 的会话 MCP 工具和 harelay 的审批设置。适配器从工作机安装的 npm 包加载 Pi SDK。需要指定安装位置时可设置 `config.json` 的 `pi.executable` 为该包的 `pi` 命令路径。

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

- 私有模式要求工作机持码登记。浏览器扫码后只能联系此次配对的临时连接，工作机终端确认并同步配对后才能转发常规消息。`harelay unpair` 同时撤销本地配对和私有 relay 上这台工作机到该浏览器的权限。relay 暂时不可用时，工作机会在下次连接时同步，也可在网络恢复后运行 `harelay init` 重试。

- 工作机和浏览器通过 Ed25519 身份验证，配对后的应用消息端到端加密。relay 可以看到设备 ID、通信时间与大小，也可以丢弃或延迟消息。协议没有前向保密性，设备私钥泄露会影响历史密文。
- 浏览器从托管网页的主机加载客户端代码，因此需要信任网页发布者。工作机私钥、已配对设备及项目记录保存在工作机状态目录中，备份时请保护其访问权限。
- 编码工具继承 agent 的用户权限、凭据和环境变量。仅在信任的项目上启动会话，项目内的 hooks 或工具配置可能执行命令。网页显示的审批取决于所选模式和工具自身的策略。Codex 默认使用 `on-request` 和 `workspace-write`，允许直接写入工作区。
