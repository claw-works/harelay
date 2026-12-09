import type { ApprovalLevel, HarnessEvent } from "@harelay/protocol";

export const LEVEL_NAME: Record<ApprovalLevel, string> = { normal: "常规", read: "读取", trust: "会话信任", yolo: "yolo" };
export const YOLO_CONFIRM = "yolo 模式下，agent 可以不经确认运行任何命令、修改任何文件。确定开启？";

/** Whether a level change may go ahead: only turning yolo on asks. */
export const levelChangeOk = (from: ApprovalLevel, to: ApprovalLevel, ask: (msg: string) => boolean) =>
  to !== "yolo" || from === "yolo" || ask(YOLO_CONFIRM);

type Why = Extract<HarnessEvent, { k: "approval_auto" }>["why"];
const WHY_NAME: Record<Why, string> = { read: "读取", trust: "会话信任", session: "本会话", yolo: "yolo" };
export const autoLabel = (why: Why) => `自动允许（${WHY_NAME[why] ?? why}）`;
