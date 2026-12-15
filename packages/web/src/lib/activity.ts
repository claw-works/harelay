import type { SessionState } from "@harelay/protocol";
import { sessionKey, type SessionView } from "./store";

export type Activity = SessionState | "waking" | "offline" | "terminal";
export const activityLabel: Record<Activity, string> = {
  idle: "空闲", running: "运行中", waiting_approval: "等待审批", dead: "已结束",
  dormant: "休眠", waking: "唤醒中", offline: "工作机未连接", terminal: "原终端控制中",
};

// A bot can be busy in a project while its main chat is idle. Surface approvals first.
const priority: Partial<Record<Activity, number>> = { waking: 1, running: 2, waiting_approval: 3 };
export const isActive = (state: Activity) => !!priority[state];

export function sessionActivity(s: Pick<SessionView, "state" | "readOnly">, waking: boolean): Activity {
  if (s.state === "dormant" && s.readOnly) return "terminal";
  return s.state === "dormant" && waking ? "waking" : s.state;
}

export function botActivities(sessions: SessionView[], waking: Record<string, true>) {
  const byBot = new Map<string, Activity>();
  for (const s of sessions) {
    if (!s.botId) continue;
    const state = sessionActivity(s, !!waking[sessionKey(s.agentId, s.sid)]);
    const key = sessionKey(s.agentId, s.botId);
    if ((priority[state] ?? 0) > (priority[byBot.get(key) ?? "idle"] ?? 0)) byBot.set(key, state);
  }
  return byBot;
}
