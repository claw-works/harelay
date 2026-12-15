// Runs in Node alongside the worker's npm installation of Pi. The adapter embeds this
// file as text so the standalone harelay executable does not depend on an SDK checkout.
import { createHash } from "node:crypto";
import { createInterface } from "node:readline";
import { existsSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

const {
  createAgentSession,
  createMcpExtension,
  DefaultResourceLoader,
  getAgentDir,
  ModelRuntime,
  resolveModelScopeWithDiagnostics,
  SessionManager,
  SettingsManager,
} = await import(pathToFileURL(process.argv[1]).href);

const cwd = process.cwd();
console.log = console.error;
console.info = console.error;
const settings = SettingsManager.create(cwd, getAgentDir());
const customDir = process.env.PI_CODING_AGENT_SESSION_DIR || settings.getSessionDir();
let runtime,
  session,
  originalDefault,
  lastAssistant,
  closing = false;
const pending = new Map();
const emit = (record) => process.stdout.write(JSON.stringify(record) + "\n");
const notify = (method, params) => emit({ method, params });
const modelKey = (model) => model && model.provider + "/" + model.id;
const sameCwd = (dir) => {
  try {
    return realpathSync(dir) === cwd;
  } catch {
    return false;
  }
};

function findModel(key) {
  const slash = key.indexOf("/");
  const model =
    slash < 0 ? runtime.getModel("amazon-bedrock", key) : runtime.getModel(key.slice(0, slash), key.slice(slash + 1));
  if (!model) throw Error("Pi 找不到模型 " + key + "，请检查模型 ID 或 Pi 的 models.json");
  return model;
}

function openHistory(id) {
  const path = SessionManager.findById(cwd, id, customDir);
  if (!path) throw Error("当前项目中找不到 Pi 会话 " + id);
  const manager = SessionManager.open(path, customDir);
  if (!sameCwd(manager.getCwd()) || manager.getSessionId() !== id) throw Error("Pi 会话与当前项目不匹配");
  return manager;
}

function textOf(content) {
  if (typeof content === "string") return content;
  return (content ?? [])
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("\n");
}

function history(manager) {
  for (const entry of manager.getBranch()) {
    if (entry.type !== "message") continue;
    const m = entry.message;
    if (m.role === "user") {
      const images = Array.isArray(m.content) ? m.content.filter((b) => b.type === "image").map(b =>
        typeof b.data === "string" && b.data.length && b.data.length <= 640 * 1024 ? { originalId: createHash("sha256").update(b.data).digest("hex") } : {}) : [];
      notify("event", {
        k: "user_text",
        text: textOf(m.content),
        ...(images.length === 1 ? { image: images[0] } : images.length ? { images } : {}),
      });
    } else if (m.role === "assistant") {
      for (const b of m.content) {
        if (b.type === "text" && b.text) notify("event", { k: "text", text: b.text });
        if (b.type === "toolCall") notify("event", { k: "tool_call", callId: b.id, tool: b.name, input: b.arguments });
      }
      if (m.errorMessage) notify("event", { k: "error", message: m.errorMessage });
    } else if (m.role === "toolResult") {
      notify("event", { k: "tool_result", callId: m.toolCallId, ok: !m.isError, output: textOf(m.content) });
    }
  }
}

function permissions(pi) {
  pi.on("tool_call", async (event, ctx) => {
    if (JSON.stringify(event.input).length > 4 * 1024 * 1024)
      return { block: true, reason: "工具调用内容过大，请分成几次执行" };
    const signal = ctx.signal,
      id = event.toolCallId;
    const denied = { block: true, reason: "工具调用已取消" };
    if (closing || signal?.aborted) return denied;
    return new Promise((resolve) => {
      const abort = () => finish(denied);
      const finish = (value) => {
        signal?.removeEventListener("abort", abort);
        pending.delete(id);
        resolve(value);
      };
      signal?.addEventListener("abort", abort, { once: true });
      pending.set(id, (result) =>
        finish(
          result?.decision === "allow"
            ? undefined
            : { block: true, reason: result?.message || "操作者拒绝了这次工具调用" },
        ),
      );
      emit({ id, method: "approve", params: { tool: event.toolName, input: event.input } });
    });
  });
}

function setEffort(effort) {
  if (effort === undefined) return;
  if (effort && !session.getAvailableThinkingLevels().includes(effort)) throw Error("Pi 当前模型不支持这个思考强度");
  const model = session.model;
  const preferred = settings.getModelThinkingLevel(model.provider, model.id) ?? settings.getDefaultThinkingLevel() ?? "medium";
  session.setThinkingLevel(effort || preferred, { persist: false });
}

async function start(params) {
  const manager = params.resumeId ? openHistory(params.resumeId) : SessionManager.create(cwd, customDir);
  const extensions = [permissions];
  if (params.automation)
    extensions.push(
      createMcpExtension({
        loadConfig: () => ({
          errors: [],
          servers: [
            {
              name: "harelay_automation",
              source: "harelay",
              scope: "extension",
              config: { ...params.automation, type: "stdio", exposure: "direct" },
            },
          ],
        }),
      }),
    );
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir: getAgentDir(),
    settingsManager: settings,
    noExtensions: true,
    extensionFactories: extensions,
    ...(params.instructions && { appendSystemPromptOverride: (lines) => [...lines, params.instructions] }),
  });
  await loader.reload();
  const configured =
    settings.getDefaultModel() && settings.getDefaultProvider()
      ? runtime.getModel(settings.getDefaultProvider(), settings.getDefaultModel())
      : undefined;
  const selected = params.model && findModel(params.model);
  const created = await createAgentSession({
    cwd,
    resourceLoader: loader,
    settingsManager: settings,
    modelRuntime: runtime,
    sessionManager: manager,
  });
  session = created.session;
  originalDefault = configured ?? session.model;
  if (selected && modelKey(selected) !== modelKey(session.model)) await session.setModel(selected, { persist: false });
  setEffort(params.effort);
  await session.bindExtensions({});
  if (params.resumeId) history(manager);
  if (!selected && created.modelFallbackMessage) notify("event", { k: "error", message: created.modelFallbackMessage });
  session.subscribe((e) => {
    if (e.type === "message_update" && e.assistantMessageEvent.type === "text_delta")
      notify("event", { k: "text_delta", text: e.assistantMessageEvent.delta });
    if (e.type === "message_end" && e.message.role === "assistant") {
      lastAssistant = e.message;
      const text = textOf(e.message.content);
      if (text) notify("event", { k: "text", text });
    }
    if (e.type === "tool_execution_start")
      notify("event", { k: "tool_call", callId: e.toolCallId, tool: e.toolName, input: e.args });
    if (e.type === "tool_execution_end")
      notify("event", { k: "tool_result", callId: e.toolCallId, ok: !e.isError, output: textOf(e.result?.content) });
    if (e.type === "message_end" && e.message.role === "user" && existsSync(manager.getSessionFile()))
      notify("session", manager.getSessionId());
  });
  return { images: session.model?.input.includes("image") ?? false, id: params.resumeId };
}

async function pickerModels() {
  const patterns = settings.getEnabledModels();
  if (patterns?.length) {
    const { scopedModels } = await resolveModelScopeWithDiagnostics(patterns, runtime);
    if (scopedModels.length) return scopedModels.map(({ model }) => model);
  }

  const available = await runtime.getAvailable();
  const models = [
    ...new Map([...runtime.getModels("amazon-bedrock"), ...available].map((m) => [modelKey(m), m])).values(),
  ];
  const preferred = settings.getDefaultProvider() + "/" + settings.getDefaultModel();
  const geo = (process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || "").split("-")[0];
  function rank(model) {
    if (modelKey(model) === preferred) return 0;
    if (model.provider !== "amazon-bedrock") return 3;
    if (model.id.startsWith("arn:") || model.id.startsWith("global.") || (geo && model.id.startsWith(geo + ".")))
      return 1;
    return /^(us|eu|apac|au|jp|ca|in)\./.test(model.id) ? 4 : 2;
  }
  return models.sort((a, b) => rank(a) - rank(b));
}

async function command(method, p) {
  if (method === "list") {
    const rows = p.cwd ? await SessionManager.list(cwd, customDir) : await SessionManager.listAll(customDir);
    return rows
      .filter((s) => !p.cwd || sameCwd(s.cwd))
      .slice(0, 100)
      .map((s) => ({
        id: s.id,
        cwd: s.cwd,
        title: (s.name || s.firstMessage || s.id).slice(0, 160),
        updatedAt: s.modified.getTime(),
      }));
  }
  if (method === "history") {
    history(openHistory(p.id));
    return;
  }
  runtime ??= await ModelRuntime.create();
  if (method === "models") {
    const models = await pickerModels();
    const preferred = settings.getDefaultProvider() + "/" + settings.getDefaultModel();
    // Use the same model capability table as this installation of Pi.
    let getLevels;
    try {
      const ai = await import(import.meta.resolve("@earendil-works/pi-ai/compat", pathToFileURL(process.argv[1]).href));
      getLevels = ai.getSupportedThinkingLevels;
    } catch { /* Older Pi installs still provide a model picker. */ }
    return models.map((m) => ({
      id: modelKey(m),
      ...(modelKey(m) === preferred && { isDefault: true }),
      ...(getLevels && m.reasoning && { efforts: getLevels(m) }),
      name: m.provider === "amazon-bedrock" ? "Bedrock · " + m.id : m.name + " · " + m.provider,
    }));
  }
  if (method === "start") return start(p);
  if (method === "model") {
    const model = p.changeModel ? (p.model ? findModel(p.model) : originalDefault) : session.model;
    if (!model) throw Error("Pi 未配置默认模型");
    if (p.changeModel) await session.setModel(model, { persist: false });
    setEffort(p.effort);
    return { images: model.input.includes("image") };
  }
  if (method === "abort") {
    await session.abort();
    return;
  }
  if (method === "prompt") {
    lastAssistant = undefined;
    await session.prompt(p.text, { images: p.images, expandPromptTemplates: false });
    if (session.sessionFile && existsSync(session.sessionFile)) notify("session", session.sessionId);
    if (lastAssistant?.stopReason === "error") throw Error(lastAssistant.errorMessage || "Pi 模型请求失败");
    return { status: lastAssistant?.stopReason === "aborted" ? "interrupted" : "completed" };
  }
  throw Error("Unknown Pi worker command");
}

async function shutdown() {
  if (closing) return;
  closing = true;
  for (const answer of pending.values()) answer({ decision: "deny" });
  try {
    await session?.abort();
  } finally {
    session?.dispose();
    process.exit(0);
  }
}

const lines = createInterface({ input: process.stdin, terminal: false, crlfDelay: Infinity });
lines.on("line", (line) => {
  let r;
  try {
    r = JSON.parse(line);
  } catch {
    return;
  }
  if (!r.method) {
    pending.get(r.id)?.(r.result);
    return;
  }
  void command(r.method, r.params ?? {}).then(
    (result) => emit({ id: r.id, result: result ?? null }),
    (e) => emit({ id: r.id, error: { code: -1, message: e instanceof Error ? e.message : String(e) } }),
  );
});
lines.on("close", shutdown);
process.on("SIGTERM", shutdown);
