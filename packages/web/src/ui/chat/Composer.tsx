import { signal, type Signal } from "@preact/signals";
import { isChatImage, type ChatImage } from "@harelay/protocol";
import { useLayoutEffect, useMemo, useRef } from "preact/hooks";
import { getNet, getQueue, run, store } from "../../app";
import { shouldSend } from "../../lib/desktop";
import { prepareChatImage } from "../../lib/chat-image";
import { sessionKey } from "../../lib/store";
import { Icon } from "../desktop/icons";

interface Draft {
  text: Signal<string>; image: Signal<ChatImage | undefined>; sending: Signal<boolean>;
  preparing: Signal<boolean>; imageNote: Signal<string>; revision: number;
}
const drafts = new Map<string, Draft>();
function getDraft(key: string): Draft {
  const existing = drafts.get(key);
  if (existing) return existing;
  let text = "";
  try { text = sessionStorage.getItem(key) ?? ""; } catch { /* Storage may be disabled. */ }
  let image: ChatImage | undefined;
  try {
    const saved: unknown = JSON.parse(sessionStorage.getItem(key + ".image") ?? "null");
    if (isChatImage(saved)) image = saved;
  } catch { /* Ignore a missing or damaged attachment. */ }
  const draft: Draft = { text: signal(text), image: signal<ChatImage | undefined>(image), sending: signal(false),
    preparing: signal(false), imageNote: signal(""), revision: 0 };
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
  const image = draft.image.value;
  const setText = (value: string) => {
    draft.revision++;
    draft.text.value = value;
    try {
      if (value) sessionStorage.setItem(draftKey, value);
      else sessionStorage.removeItem(draftKey);
    } catch { /* The in-memory draft still survives navigation in this tab. */ }
  };
  const input = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const setImage = (value?: ChatImage) => {
    draft.image.value = value;
    draft.imageNote.value = "";
    try {
      sessionStorage.removeItem(draftKey + ".image");
      if (value) sessionStorage.setItem(draftKey + ".image", JSON.stringify(value));
    } catch { if (value) draft.imageNote.value = "浏览器空间不足，刷新前请先发送这张图片。"; }
  };
  const attach = async (files: File[]) => {
    if (!files.length || draft.preparing.peek()) return;
    if (files.length > 1) { draft.imageNote.value = "每条消息可以附一张图片。"; return; }
    draft.preparing.value = true;
    draft.imageNote.value = "";
    try { setImage(await prepareChatImage(files[0])); }
    catch (e) { draft.imageNote.value = e instanceof Error ? e.message : "无法读取图片"; }
    finally { draft.preparing.value = false; }
  };
  const paste = (e: ClipboardEvent) => {
    const data = e.clipboardData;
    if (!data) return;
    let files = Array.from(data.files).filter((f) => f.type.startsWith("image/"));
    if (!files.length) files = Array.from(data.items)
      .filter((item) => item.kind === "file" && item.type.startsWith("image/"))
      .map((item) => item.getAsFile()).filter((f): f is File => f !== null);
    if (!files.length) return;
    e.preventDefault();
    const plain = data.getData("text/plain");
    const field = input.current;
    if (plain && field) {
      field.setRangeText(plain, field.selectionStart, field.selectionEnd, "end");
      setText(field.value);
    }
    void attach(files);
  };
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
  const canSend = !draft.preparing.value && !draft.sending.value && (!!text.trim() || !!image) && (queueing || a.reachable);
  const send = async () => {
    const t = text.trim();
    if (!canSend || draft.sending.peek() || draft.preparing.peek()) return;
    if (queueing) {
      queue.add(key, t, image);
      setText("");
      setImage();
      return;
    }
    const revision = draft.revision;
    draft.sending.value = true;
    try {
      const ok = await run(() => net.send(agentId, sid, t, image).then(() => true));
      // An acknowledgement can arrive after a tab switch or after the user edits the draft.
      if (ok && draft.revision === revision) setText("");
      if (ok && draft.image.peek() === image) setImage();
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
              <span>{q.image ? "[图片] " : ""}{q.text}</span>
              <button class="ghost" aria-label={`取消排队：${q.text.slice(0, 40) || "图片"}`} onClick={() => queue.remove(key, i)}>✕</button>
            </div>
          ))}
        </div>
      )}
      {image && <div class="attachment">
        <img src={`data:image/jpeg;base64,${image.preview}`} alt="待发送的图片" />
        <button class="ghost" aria-label="移除图片" onClick={() => setImage()} disabled={draft.preparing.value}>移除</button>
      </div>}
      {(draft.preparing.value || draft.imageNote.value) && <div class="attachment-note sub" role="status">
        {draft.preparing.value ? "正在处理图片…" : draft.imageNote.value}
      </div>}
      <input hidden type="file" ref={picker} accept="image/*" onChange={(e) => {
        const files = Array.from(e.currentTarget.files ?? []);
        e.currentTarget.value = "";
        void attach(files);
      }} />
      <button type="button" class="ghost attach-image" aria-label="上传图片" title="上传图片" disabled={draft.preparing.value}
        onClick={() => picker.current?.click()}><Icon name="image" size={20} /></button>
      <textarea
        ref={input}
        rows={1}
        aria-label="消息"
        value={text}
        placeholder={idle ? "输入消息" : "正在工作，现在发送会排队"}
        onInput={(e) => setText(e.currentTarget.value)}
        onKeyDown={onKeyDown}
        onPaste={paste}
      />
      <button onClick={send} disabled={!canSend}>{draft.sending.value ? "发送中…" : queueing ? "排队" : "发送"}</button>
      {!idle && <button class="ghost" onClick={() => run(() => net.interrupt(agentId, sid))}>中断</button>}
    </div>
  );
}
