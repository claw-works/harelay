import type { HarnessEvent, SessionRecord } from "@harelay/protocol";

export function handoffText(source: SessionRecord, events: HarnessEvent[], git: string) {
  const requests: string[] = [],
    replies: string[] = [],
    tests: string[] = [];
  const commands = new Map<string, string>();
  let stream = "";
  const flush = () => {
    if (stream) replies.push(stream);
    stream = "";
  };
  for (const ev of events) {
    if (ev.k === "text_delta") {
      stream = (stream + ev.text).slice(-6000);
      continue;
    }
    if (ev.k === "text") {
      stream = "";
      replies.push(ev.text);
      continue;
    }
    flush();
    if (ev.k === "user_text" && ev.text) requests.push(ev.text);
    if (ev.k === "tool_call") {
      const cmd = (ev.input as { command?: unknown } | null)?.command;
      const command = typeof cmd === "string" ? cmd : Array.isArray(cmd) ? cmd.join(" ") : "";
      if (/\b(test|pytest|vitest|jest|typecheck|build)\b/i.test(command)) commands.set(ev.callId, command);
    }
    if (ev.k === "tool_result" && commands.has(ev.callId))
      tests.push(
        `${ev.ok ? "成功" : "失败"} · ${commands.get(ev.callId)!.slice(0, 300)}\n${ev.output.slice(-350)}`,
      );
  }
  flush();
  return [
    `接手 ${source.harness} 会话「${source.title}」\n目录：${source.cwd}`,
    "目标与最近要求\n" +
      (requests
        .slice(-3)
        .map((t) => t.slice(0, 1400))
        .join("\n") || source.title),
    "最近的回复\n" +
      (replies
        .slice(-2)
        .map((t) => t.slice(-2500))
        .join("\n") || "暂无"),
    git,
    "已记录的测试和构建\n" + (tests.slice(-4).join("\n") || "暂无"),
    "待跟进\n" + (source.lastFailure || "请结合上述要求和当前改动核对剩余工作。"),
  ]
    .filter(Boolean)
    .join("\n\n");
}
