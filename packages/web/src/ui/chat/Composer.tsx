import { useState } from "preact/hooks";
import { getNet, run, store } from "../../app";
import { shouldSend } from "../../lib/desktop";
import { sessionKey } from "../../lib/store";

/** Unsent text by sessionKey: the desktop pane remounts on every tab switch. */
const drafts = new Map<string, string>();

/** `enterToSend`: Enter sends and Shift+Enter breaks the line (desktop); otherwise Ctrl/Cmd+Enter sends (phone). */
export function Composer(props: { agentId: string; sid: string; enterToSend?: boolean }) {
  const { agentId, sid } = props;
  const key = sessionKey(agentId, sid);
  const s = store.sessions.value[key];
  const a = store.agents.value[agentId];
  const [text, setTextState] = useState(() => drafts.get(key) ?? "");
  const setText = (t: string) => { setTextState(t); if (t) drafts.set(key, t); else drafts.delete(key); };
  if (!s || !a || s.state === "dead") return null;
  const net = getNet();
  // sending to a dormant session wakes it on the computer
  const idle = s.state === "idle" || s.state === "dormant";
  const canSend = idle && a.reachable && text.trim().length > 0;
  const send = async () => {
    const t = text.trim();
    if (!canSend) return;
    setText("");
    const ok = await run(() => net.send(agentId, sid, t).then(() => true));
    if (!ok) setText(t);
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (shouldSend(e, !!props.enterToSend)) { e.preventDefault(); void send(); }
  };
  return (
    <div class="composer">
      <textarea
        rows={1}
        aria-label="消息"
        value={text}
        placeholder={idle ? "输入消息" : "等待当前回合结束…"}
        onInput={(e) => setText(e.currentTarget.value)}
        onKeyDown={onKeyDown}
      />
      {idle ? (
        <button onClick={send} disabled={!canSend}>发送</button>
      ) : (
        <button class="ghost" onClick={() => run(() => net.interrupt(agentId, sid))}>中断</button>
      )}
    </div>
  );
}
