import type { ApprovalKind, ApprovalLevel, HarnessEvent } from "@harelay/protocol";

export const LEVEL_NAME: Record<ApprovalLevel, string> = { normal: "常规", read: "读取", trust: "会话信任", yolo: "yolo" };
export const YOLO_CONFIRM = "yolo 模式下，agent 可以不经确认运行任何命令、修改任何文件。确定开启？";

/** The level to keep after picking `to`: only turning yolo on asks, and a "no" stays on `from`. */
export const pickLevel = (from: ApprovalLevel, to: ApprovalLevel, ask: (msg: string) => boolean): ApprovalLevel =>
  to !== "yolo" || from === "yolo" || ask(YOLO_CONFIRM) ? to : from;

const KIND_NAME: Record<ApprovalKind, string> = { read: "读取", edit: "编辑", exec: "命令", other: "其它" };
/**
 * What "allow for this session" would cover, for its button; undefined without a key (older agents cannot do it).
 * Claude remembers the tool itself; Codex and ACP remember a kind of action.
 */
export function scopeLabel(tool: string, kind?: ApprovalKind, key?: string): string | undefined {
  if (!key) return undefined;
  return key === tool ? tool : (kind && KIND_NAME[kind]) || key;
}

type Why = Extract<HarnessEvent, { k: "approval_auto" }>["why"];
const WHY_NAME: Record<Why, string> = { read: "读取", trust: "会话信任", session: "本会话", yolo: "yolo" };
export const autoLabel = (why: Why) => `自动允许（${WHY_NAME[why] ?? why}）`;
