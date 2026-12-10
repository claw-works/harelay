import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { getNet, getQueue, run, store } from "../../app";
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
  const input = useRef<HTMLTextAreaElement>(null);
  const visible = !!s && !!a && s.state !== "dead";
  useLayoutEffect(() => {
    const field = input.current;
    if (!field || CSS.supports("field-sizing", "content")) return;
    // Older browsers need to remeasure both after edits and when the same draft wraps at a new width.
    let width = field.offsetWidth;
    const fit = () => {
      field.style.height = "auto";
      const borders = field.offsetHeight - field.clientHeight;
      field.style.height = `${field.scrollHeight + borders}px`;
    };
    fit();
    const observer = new ResizeObserver(() => {
      if (width === field.offsetWidth) return;
      width = field.offsetWidth;
      fit();
    });
    observer.observe(field);
    return () => observer.disconnect();
  }, [visible, text]);
  if (!visible) return null;
  const net = getNet();
  const queue = getQueue();
  const queued = queue.queued.value[key] ?? [];
  const stalled = !!queue.stalled.value[key];
  // sending to a dormant session wakes it on the computer
  const idle = s.state === "idle" || s.state === "dormant";
  // while a turn runs, or others wait before it, a message joins the queue
  const queueing = !idle || queued.length > 0;
  const canSend = text.trim().length > 0 && (queueing || a.reachable);
  const send = async () => {
    const t = text.trim();
    if (!canSend) return;
    setText("");
    if (queueing) return queue.add(key, t);
    const ok = await run(() => net.send(agentId, sid, t).then(() => true));
    if (!ok) setText(t);
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (shouldSend(e, !!props.enterToSend)) { e.preventDefault(); void send(); }
  };
  return (
    <div class="composer">
      {queued.length > 0 && (
        <div class="queue" role="group" aria-label="排队的消息">
          <div class="sub">{stalled ? "排队的消息没有发出" : `排队 ${queued.length} 条，本回合结束后依次发送`}
            {stalled && <button class="ghost" onClick={() => queue.retry(key)}>重试</button>}
          </div>
          {queued.map((q, i) => (
            <div key={i} class="queue-item">
              <span>{q}</span>
              <button class="ghost" aria-label={`取消排队：${q.slice(0, 40)}`} onClick={() => queue.remove(key, i)}>✕</button>
            </div>
          ))}
        </div>
      )}
      <textarea
        ref={input}
        rows={1}
        aria-label="消息"
        value={text}
        placeholder={idle ? "输入消息" : "正在工作，现在发送会排队"}
        onInput={(e) => setText(e.currentTarget.value)}
        onKeyDown={onKeyDown}
      />
      <button onClick={send} disabled={!canSend}>{queueing ? "排队" : "发送"}</button>
      {!idle && <button class="ghost" onClick={() => run(() => net.interrupt(agentId, sid))}>中断</button>}
    </div>
  );
}
