# 工作机与编码工具配置

每台工作机可以配置不同的工具和模型。启动后，日志中的 `harnesses:` 会列出可用工具。下面的 Bedrock 配置按需使用，模型是否可调用取决于区域、账号权限和额度。[启动工作机](../README.md#启动工作机)

## 工作机配置

可以在 `~/.harelay/config.json`（或 `$HARELAY_HOME/config.json`）中补充项目候选目录、Claude 可执行路径和自定义 ACP 工具。以下是可合并到现有配置的示例。保留 `init` 写入的域名、工作机名称与私有 relay 登记设置。修改后重启 agent。

```json
{
  "projects": ["/home/me/projects/app"],
  "claude": { "executable": "/home/me/.local/bin/claude" },
  "acp": { "myagent": { "command": "my-agent", "args": ["acp"] } }
}
```

`projects` 中的目录会出现在「添加项目」的候选列表。源码版 Claude 默认使用 Agent SDK 附带的 CLI，可执行文件版默认从 `PATH` 找 `claude`。`claude.executable` 可以指定其他路径。Codex 使用 `codex app-server`，Kiro 使用 `kiro-cli acp`。自定义 ACP 名称须避开 `claude`、`codex` 和 `fake`。

## GitHub Copilot CLI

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

## OpenCode

安装 OpenCode CLI，让启动工作机的服务用户能在 `PATH` 中找到 `opencode`，然后重启工作机。网页「新建会话」选择 `opencode` 即可使用。模型和思考强度取自工作机的 OpenCode 配置。终端会话结束后，从同一项目的「⋯ → 续接外部会话 → opencode」载入历史并接着聊。

```sh
npm install -g opencode-ai
opencode --version
opencode models
```

**使用 Amazon Bedrock**　在工作机的 `~/.config/opencode/opencode.json` 中配置模型和区域。下面的示例适用于通过 EC2 实例角色访问 Bedrock 的工作机。OpenCode 1.19.6 通过 `profile` 启用 AWS 凭据链。如果工作机使用命名的 AWS profile，填入对应名称。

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

## Qwen Code

在工作机安装官方 CLI，以运行工作机服务的用户启动 `qwen`，通过 `/auth` 配置模型提供商。也可以沿用已有的 `~/.qwen/settings.json`。使用其他配置目录时，让工作机继承 `QWEN_HOME`。下面的命令可检验当前用户能否调用模型。

```sh
npm install -g @qwen-code/qwen-code
qwen --version
qwen -p '只回复 OK'
```

重启工作机后，在「新建会话」选 `qwen`。标题栏的「会话操作 → 模型」支持在同一对话里切换 Qwen Code 已配置的模型。工具审批通过网页处理。要接着聊一段终端对话，先退出原终端会话，再从对应项目的「⋯ → 续接外部会话 → qwen」选择记录。列表显示最近 200 个本项目会话。

**使用 Bedrock**　Qwen Code 0.30.5 支持 OpenAI 兼容端点。使用 LiteLLM 时，给它配置工作机的 AWS 角色和 `bedrock/converse/qwen.qwen3-coder-next` 等模型，再把 `modelProviders.openai` 条目的 `baseUrl` 指向本机网关的 `/v1`，`id` 填网关的模型别名，`envKey` 指定本地网关密钥的变量名。设置 `security.auth.selectedType` 为 `openai`，`model.name` 为默认别名。AWS 临时凭据由网关通过 AWS 凭据链取得。

[Qwen Code 认证说明](https://github.com/QwenLM/qwen-code/blob/v0.30.5/docs/users/configuration/auth.md) · [Qwen Code 模型配置](https://github.com/QwenLM/qwen-code/blob/v0.30.5/docs/users/configuration/model-providers.md) · [LiteLLM Bedrock 配置](https://docs.litellm.ai/docs/providers/bedrock)

## DeepSeek Harness（DSH）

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

## Pi 和 Amazon Bedrock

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
