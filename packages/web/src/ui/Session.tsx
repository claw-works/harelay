import { useViewportFrame } from "./useViewportFrame";
import { navigate } from "../router";
import { getNet, run, store } from "../app";
import { sessionKey, sessionTitle } from "../lib/store";
import { InboxLink } from "./Inbox";
import { Composer } from "./chat/Composer";
import { SessionControls } from "./chat/SessionControls";
import { SessionPlaceholder, Transcript, useSessionSync } from "./chat/Transcript";
import { Bar, Banner, StateBadge } from "./parts";

export function Session(props: { agentId: string; sid: string }) {
  const { agentId, sid } = props;
  const s = store.sessions.value[sessionKey(agentId, sid)];
  const a = store.agents.value[agentId];
  useSessionSync(agentId, sid);

  const frame = useViewportFrame(!!s && !!a);
  if (!s || !a) {
    return (<><Bar title="会话" back={history.state?.fromAll ? "/all" : "/"} /><Banner /><main><SessionPlaceholder agentId={agentId} /></main></>);
  }

  const resume = async () => {
    if (!s.resumeId) return;
    // the agent knows this resumeId and wakes the same session; it answers with the same sid
    const next = await run(() => getNet().startSession(agentId, s.harness, s.cwd, { resumeId: s.resumeId }));
    if (next) navigate(`/s/${encodeURIComponent(agentId)}/${encodeURIComponent(next)}`);
  };

  return (
    <div class="phone-session" ref={frame}>
      <div class="session-toolbar">
        <Bar title={sessionTitle(s)} back={history.state?.fromAll ? "/all" : `/m/${encodeURIComponent(agentId)}`}>
          {s.state !== "idle" && !(s.readOnly && s.state === "dormant") && <StateBadge state={s.state} />}
          <InboxLink compact />
          <SessionControls key={sid} agentId={agentId} sid={sid} mobile />
        </Bar>
      </div>
      <Banner />
      <main class="session">
        <div class="sub wrap">{a.name} · {s.harness} · {s.cwd}</div>
        <Transcript agentId={agentId} sid={sid} />
        {s.state === "dead" && (
          <div class="actions">
            <button onClick={resume} disabled={!s.resumeId || !a.reachable}>续接这个会话</button>
          </div>
        )}
      </main>
      <Composer key={sessionKey(agentId,sid)} agentId={agentId} sid={sid} />
    </div>
  );
}
