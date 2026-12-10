import { getNet, run, store } from "../../app";
import { sessionTitle, type AgentView } from "../../lib/store";
import { relativeTime } from "../../lib/desktop";
import { Composer } from "../chat/Composer";
import { SessionControls } from "../chat/SessionControls";
import { SessionPlaceholder, Transcript, useSessionSync } from "../chat/Transcript";
import { StateBadge } from "../parts";
import { BotAvatar, HarnessGlyph, StatusIcon } from "./icons";
import { agentSessions, dialog, kbd, listedSession, openSession } from "./state";

/** Breadcrumb, transcript and composer of one session; mounted per tab, so becoming active syncs it once. */
export function SessionPane(props: { agentId: string; sid: string }) {
  const { agentId, sid } = props;
  useSessionSync(agentId, sid);
  const s = listedSession(agentId, sid); // the transcript and composer follow the events themselves
  const a = store.agents.value[agentId];
  if (!s || !a) return <div class="dk-pane"><SessionPlaceholder agentId={agentId} /></div>;
  const project = a.projects.find((p) => p.id === s.projectId);
  const bot = a.bots.find((b) => b.id === s.botId);

  const resume = async () => {
    if (!s.resumeId) return;
    // the agent knows this resumeId and wakes the same session; it answers with the same sid
    const next = await run(() => getNet().startSession(agentId, s.harness, s.cwd, { resumeId: s.resumeId }));
    if (next) openSession(agentId, next);
  };

  return (
    <div class="dk-pane">
      <div class="dk-crumb">
        <span class="dk-crumb-h">{s.harness}</span>
        <span class="dk-path mono" title={s.cwd}><bdi>{s.cwd}</bdi></span>
        {project?.branch && <span class="mono">· {project.branch}</span>}
        {bot && <span class="dk-crumb-bot"><BotAvatar bot={bot} />{bot.name}</span>}
        <span class="grow" />
        <SessionControls agentId={agentId} sid={sid} />
        <StateBadge state={s.state} />
      </div>
      <div class="dk-scroll">
        <Transcript agentId={agentId} sid={sid} />
        {s.state === "dead" && (
          <div class="dk-resume">
            <button class="dk-btn" onClick={resume} disabled={!s.resumeId || !a.reachable}>续接这个会话</button>
          </div>
        )}
      </div>
      <Composer agentId={agentId} sid={sid} enterToSend />
    </div>
  );
}

/** Shown when no tab is open: the latest sessions and a way to start one. */
export function EmptyPane(props: { agent: AgentView }) {
  const recent = agentSessions(props.agent).sort((x, y) => y.updatedAt - x.updatedAt).slice(0, 5);
  return (
    <div class="dk-pane dk-empty">
      <div class="dk-empty-in">
        <div class="dk-empty-h">{props.agent.name}</div>
        <button class="dk-btn" onClick={() => { dialog.value = { kind: "new" }; }}>新建会话 <kbd>{kbd("N", true)}</kbd></button>
        {recent.length > 0 && (
          <>
            <div class="dk-sec"><span class="dk-sec-t">最近</span></div>
            {recent.map((s) => {
              const bot = props.agent.bots.find((b) => b.id === s.botId);
              return (
                <button key={s.sid} class="dk-row" onClick={() => openSession(s.agentId, s.sid)}>
                  {bot ? <BotAvatar bot={bot} /> : <HarnessGlyph harness={s.harness} />}
                  <span class="name">{sessionTitle(s)}<span class="meta"> · {s.harness}</span></span>
                  <span class="time">{relativeTime(s.updatedAt)}</span>
                  <StatusIcon state={s.state} />
                </button>
              );
            })}
          </>
        )}
      </div>
    </div>
  );
}
