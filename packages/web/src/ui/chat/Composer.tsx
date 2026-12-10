import { signal, type Signal } from "@preact/signals";
import { useLayoutEffect, useMemo, useRef } from "preact/hooks";
import { getNet, getQueue, run, store } from "../../app";
import { shouldSend } from "../../lib/desktop";
import { sessionKey } from "../../lib/store";

interface Draft { text: Signal<string>; sending: Signal<boolean>; revision: number }
const drafts = new Map<string, Draft>();
function getDraft(key: string): Draft {
  const existing = drafts.get(key);
  if (existing) return existing;
  let text = "";
  try { text = sessionStorage.getItem(key) ?? ""; } catch { /* Storage may be disabled. */ }
  const draft = { text: signal(text), sending: signal(false), revision: 0 };
  drafts.set(key, draft);
  return draft;
}

/** `enterToSend`: Enter sends and Shift+Enter breaks the line (desktop); otherwise Ctrl/Cmd+Enter sends (phone). */
export function Composer(props: { agentId: string; sid: string; enterToSend?: boolean }) {
  const { agentId, sid } = props;
  const key = sessionKey(agentId, sid);
  const s = store.sessions.value[key];
  const a = store.agents.value[agentId];
  const draftKey = `harelay.draft.${key}`;
  const draft = useMemo(() => getDraft(draftKey), [draftKey]);
  const text = draft.text.value;
  const setText = (value: string) => {
    draft.revision++;
    draft.text.value = value;
    try {
      if (value) sessionStorage.setItem(draftKey, value);
      else sessionStorage.removeItem(draftKey);
    } catch { /* The in-memory draft still survives navigation in this tab. */ }
  };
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
  const canSend = !draft.sending.value && text.trim().length > 0 && (queueing || a.reachable);
  const send = async () => {
    const t = text.trim();
    if (!canSend || draft.sending.peek()) return;
    if (queueing) {
      queue.add(key, t);
      setText("");
      return;
    }
    const revision = draft.revision;
    draft.sending.value = true;
    try {
      const ok = await run(() => net.send(agentId, sid, t).then(() => true));
      // An acknowledgement can arrive after a tab switch or after the user edits the draft.
      if (ok && draft.revision === revision) setText("");
    } finally {
      draft.sending.value = false;
    }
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
      <button onClick={send} disabled={!canSend}>{draft.sending.value ? "发送中…" : queueing ? "排队" : "发送"}</button>
      {!idle && <button class="ghost" onClick={() => run(() => net.interrupt(agentId, sid))}>中断</button>}
    </div>
  );
}
