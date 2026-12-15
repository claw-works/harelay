import { store } from "../app";
import { activityLabel, isActive, sessionActivity, type Activity } from "../lib/activity";
import { agentReady, sessionKey, type SessionView } from "../lib/store";

export function ActivityDot({ state }: { state: Activity }) {
  return <span class={isActive(state) ? "dot on" : "dot"} role="img" aria-label={activityLabel[state]} title={activityLabel[state]} />;
}

export function SessionDot({ session }: { session: SessionView }) {
  const { agentId, sid } = session;
  const state = agentReady(store.agents.value[agentId])
    ? sessionActivity(session, !!store.waking.value[sessionKey(agentId, sid)]) : "offline";
  return <ActivityDot state={state} />;
}
