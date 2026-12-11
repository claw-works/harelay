import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { navigate } from "../router";
import { getNet, run, store } from "../app";
import { sessionKey, sessionTitle } from "../lib/store";
import { Review } from "./chat/Review";
import { Composer } from "./chat/Composer";
import { SessionControls } from "./chat/SessionControls";
import { SessionPlaceholder, Transcript, useSessionSync } from "./chat/Transcript";
import { Bar, Banner, StateBadge } from "./parts";

export function Session(props: { agentId: string; sid: string }) {
  const { agentId, sid } = props;
  const s = store.sessions.value[sessionKey(agentId, sid)];
  const a = store.agents.value[agentId];
  useSessionSync(agentId, sid);

  const frame = useRef<HTMLDivElement>(null);
  const [review,setReview] = useState(false);
  const loaded = !!s && !!a;
  useLayoutEffect(() => {
    const el = frame.current, viewport = window.visualViewport;
    if (!el || !viewport) return;
    // Some mobile browsers pan or shrink only the visual viewport when the IME opens.
    const fit = () => {
      el.style.height = viewport.scale === 1 ? `${viewport.height}px` : "";
      el.style.top = viewport.scale === 1 ? `${viewport.offsetTop}px` : "";
    };
    fit();
    viewport.addEventListener("resize", fit);
    viewport.addEventListener("scroll", fit);
    return () => {
      viewport.removeEventListener("resize", fit);
      viewport.removeEventListener("scroll", fit);
    };
  }, [loaded]);

  if (!s || !a) {
    return (<><Bar title="会话" back={history.state?.fromAll ? "/all" : "/"} /><Banner /><main><SessionPlaceholder agentId={agentId} /></main></>);
  }

  const projectId = s.projectId ?? a.projects.find(p => p.path === s.cwd)?.id;
  const root = projectId ? {project:projectId} : s.botId ? {bot:s.botId} : undefined;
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
          {root && <button class="ghost" disabled={!a.reachable} onClick={()=>setReview(true)}>改动</button>}
          <StateBadge state={s.state} />
        </Bar>
        <SessionControls agentId={agentId} sid={sid} />
      </div>
      {review && root && <Review session={s} root={root} onClose={()=>setReview(false)}/>}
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
      <Composer agentId={agentId} sid={sid} />
    </div>
  );
}
