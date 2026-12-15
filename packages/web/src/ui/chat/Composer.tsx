import { createPortal } from "preact/compat";
import { ChatPicture } from "./ChatPicture";
import { LibraryDialog } from "../FileLibrary";
import { useFileUploads } from "../LibraryTransfer";
import { type FileRef, fileSize } from "../../lib/file-library";
import { signal, type Signal } from "@preact/signals";
import { isChatImage, MAX_IMAGES_PER_MESSAGE, type ChatImage } from "@harelay/protocol";
import { useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { getNet, getQueue, run, store } from "../../app";
import { shouldSend } from "../../lib/desktop";
import { fitChatImages, prepareChatImage } from "../../lib/chat-image";
import { sessionKey } from "../../lib/store";
import { Icon } from "../desktop/icons";

interface Draft {
  files: Signal<FileRef[]>; text: Signal<string>; images: Signal<ChatImage[]>; sending: Signal<boolean>;
  submission?: string; preparing: Signal<number>; pending: Promise<void>; imageNote: Signal<string>; revision: number;
}
const drafts = new Map<string, Draft>();
function getDraft(key: string): Draft {
  const existing = drafts.get(key);
  if (existing) return existing;
  let text = "";
  try { text = sessionStorage.getItem(key) ?? ""; } catch { /* Storage may be disabled. */ }
  let images: ChatImage[] = [];
  try {
    const saved: unknown = JSON.parse(sessionStorage.getItem(key + ".image") ?? "null");
    if (isChatImage(saved)) images = [saved]; // drafts from the single-image composer
    else if (Array.isArray(saved) && saved.length <= MAX_IMAGES_PER_MESSAGE && saved.every(isChatImage)) images = saved;
  } catch { /* Ignore a missing or damaged attachment. */ }
  let files: FileRef[] = [];
  try {
    const saved=JSON.parse(sessionStorage.getItem(key+".files")??"[]");
    if(Array.isArray(saved)) files=saved.filter(f=>f && typeof f.name==="string" && typeof f.id==="string" && Number.isSafeInteger(f.size));
  } catch {}
  const draft: Draft = { files:signal(files), text: signal(text), images: signal(images), sending: signal(false),
    preparing: signal(0), pending: Promise.resolve(), imageNote: signal(""), revision: 0 };
  try { draft.submission = sessionStorage.getItem(key + ".submission") ?? undefined; } catch {}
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
  const images = draft.images.value;
  const resetSubmission = () => {
    draft.submission = undefined;
    try { sessionStorage.removeItem(draftKey + ".submission"); } catch {}
  };
  const setText = (value: string) => {
    resetSubmission();
    draft.revision++;
    draft.text.value = value;
    try {
      if (value) sessionStorage.setItem(draftKey, value);
      else sessionStorage.removeItem(draftKey);
    } catch { /* The in-memory draft still survives navigation in this tab. */ }
  };
  const [library,setLibrary]=useState(false);
  const files=draft.files.value;
  const setFiles=(items:FileRef[])=>{
    draft.files.value=items; draft.revision++;resetSubmission();
    try {if(items.length) sessionStorage.setItem(draftKey+".files",JSON.stringify(items)); else sessionStorage.removeItem(draftKey+".files");} catch {}
  };
  const addFile=(f:FileRef)=>{
    if (!draft.files.peek().some(old=>old.id===f.id)) setFiles([...draft.files.peek(),{id:f.id,name:f.name,size:f.size}]);
  };
  const uploads=useFileUploads(a,addFile);
  const input = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const setImages = (value: ChatImage[]) => {
    resetSubmission();
    draft.images.value = value;
    draft.imageNote.value = "";
    try {
      if (value.length) sessionStorage.setItem(draftKey + ".image", JSON.stringify(value));
      else sessionStorage.removeItem(draftKey + ".image");
    } catch {
      // Avoid restoring an older set of attachments if the updated draft exceeds storage quota.
      try { sessionStorage.removeItem(draftKey + ".image"); } catch { /* Storage may be disabled. */ }
      draft.imageNote.value = "浏览器无法保存图片草稿，刷新前请先发送。";
    }
  };
  const attach = (files: File[]) => {
    if (!files.length) return;
    if (s?.readOnly) {
      if (a?.libraryLimit) void uploads.upload(files);
      else draft.imageNote.value = "当前终端只支持文字，更新工作机后可通过文件库发送图片。";
      return;
    }
    if (draft.images.peek().length + draft.preparing.peek() + files.length > MAX_IMAGES_PER_MESSAGE) {
      draft.imageNote.value = `每条消息最多可以附 ${MAX_IMAGES_PER_MESSAGE} 张图片。`;
      return;
    }
    draft.preparing.value += files.length;
    // Serialize batches so a second paste while decoding appends in the order it was received.
    draft.pending = draft.pending.then(async () => {
      try {
        const added: ChatImage[] = [];
        for (const file of files) added.push(await prepareChatImage(file));
        setImages(await fitChatImages([...draft.images.peek(), ...added]));
      } catch (e) { draft.imageNote.value = e instanceof Error ? e.message : "无法读取图片"; }
      finally { draft.preparing.value -= files.length; }
    });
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
  if (!s || !a) return null;
  const net = getNet();
  const queue = getQueue();
  const queued = queue.queued.value[key] ?? [];
  const remote = a.live.find(l => l.sid === sid)?.queue ?? [];
  const workerQueue = remote.length ? (
    <div class="queue" role="group" aria-label="工作机队列">
        <div class="sub">工作机已接收 · {remote.length} 条</div>
        {remote.map(q => <div key={q.id} class="queue-item">
          <span>{q.imageCount ? `[${q.imageCount} 张图片] ` : ""}{q.text}{q.terminal && q.state === "sending" && " · 等待原终端回执"}{q.state === "failed" && ` · ${q.error}`}</span>
          {q.state === "failed" && <button class="ghost" disabled={!a.reachable || !visible} onClick={() => run(() => net.editQueue(agentId, sid, q.id, true, s.readOnly?.terminal))}>{q.terminal ? (s.readOnly ? "核对后重发" : "续接并重发") : "重试"}</button>}
          <button class="ghost" disabled={q.state === "sending" || !a.reachable} onClick={() => run(() => net.editQueue(agentId, sid, q.id, false))}>撤回</button>
        </div>)}
      </div>
  ) : null;
  if (!visible) return workerQueue ? <div class="composer">{workerQueue}</div> : null;
  const stalled = !!queue.stalled.value[key];
  // sending to a dormant session wakes it on the computer
  const idle = s.state === "idle" || s.state === "dormant";
  // while a turn runs, or others wait before it, a message joins the queue
  const queueing = !idle || queued.length > 0 || remote.length > 0;
  const readOnly = s.readOnly;
  // Pin the displayed terminal even if it exits before the worker receives the message.
  const canSend = (!readOnly || (!!readOnly.terminal && !!a.workerQueue && !images.length)) && !uploads.busy && (!files.length || !!a.libraryLimit) && !draft.preparing.value && !draft.sending.value && (!!text.trim() || images.length > 0 || files.length > 0) && (a.reachable || (!a.workerQueue && queueing));
  const send = async () => {
    const t = text.trim();
    if (!canSend || draft.sending.peek() || draft.preparing.peek()) return;
    if (queueing && !a.workerQueue) {
      queue.add(key, t, images);
      setText("");
      setImages([]);
      return;
    }
    const revision = draft.revision;
    draft.sending.value = true;
    const submit = async () => {
      if (a.workerQueue) {
        draft.submission ??= Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, "0")).join("");
        try { sessionStorage.setItem(draftKey + ".submission", draft.submission); } catch {}
        await net.enqueue(agentId, sid, draft.submission, t, images, files.map(f=>f.id), readOnly?.terminal);
      } else await net.send(agentId, sid, t, images);
      return true;
    };
    draft.pending = run(submit).then(ok => {
      // A paste arriving before the acknowledgement appends to the next draft.
      if (ok && draft.revision === revision) {setText("");setFiles([]);}
      if (ok) setImages([]);
    }).finally(() => { draft.sending.value = false; });
    await draft.pending;
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (shouldSend(e, !!props.enterToSend)) { e.preventDefault(); void send(); }
  };
  return (
    <div class="composer" onDragOver={e=>{if(a.libraryLimit && e.dataTransfer?.types.includes("Files"))e.preventDefault();}}
      onDrop={e=>{if(a.libraryLimit && e.dataTransfer?.files.length){e.preventDefault();if(!draft.sending.value)void uploads.upload(Array.from(e.dataTransfer.files));}}}>
      {library && createPortal(<LibraryDialog agent={a} sid={sid} onAttach={addFile} onClose={()=>setLibrary(false)} />,document.body)}
      {files.length>0 && <div class="lib-chips" aria-label="待发送的文件">{files.map(f=><button key={f.id} type="button" class="ghost" title={"移除 "+f.name}
        disabled={draft.sending.value} onClick={()=>setFiles(files.filter(x=>x.id!==f.id))}>{f.name} · {fileSize(f.size)} ×</button>)}</div>}
      {uploads.note && <div class="lib-chips sub" role="status">{uploads.note}{uploads.retry && <button type="button" onClick={uploads.retry}>重试上传</button>}</div>}
      {readOnly && <div class="control-banner" role="status">
        <span>{readOnly.terminal ? "消息发往原 Claude 终端，工具审批请在终端处理。" : readOnly.reason ?? "当前终端只能查看。请检查工作机和 Claude Code 版本。"}</span>
        {!!images.length && <span>请移除图片草稿，再通过文件附件发送。</span>}
      </div>}
      {workerQueue}
      {queued.length > 0 && (
        <div class="queue" role="group" aria-label="排队的消息">
          <div class="sub">{stalled ? "排队的消息没有发出" : `排队 ${queued.length} 条，本回合结束后依次发送`}
            {stalled && <button class="ghost" onClick={() => queue.retry(key)}>重试</button>}
          </div>
          {queued.map((q, i) => (
            <div key={i} class="queue-item">
              <span>{q.images?.length ? `[${q.images.length} 张图片] ` : ""}{q.text}</span>
              <button class="ghost" aria-label={`取消排队：${q.text.slice(0, 40) || "图片"}`} onClick={() => queue.remove(key, i)}>✕</button>
            </div>
          ))}
        </div>
      )}
      {images.length > 0 && <div class="attachments" role="group" aria-label="待发送的图片">
        {images.map((image, i) => <div class="attachment" key={i}>
          <ChatPicture agentId={agentId} sid={sid} image={image} alt={`待发送的图片 ${i + 1}`} />
          <button type="button" class="ghost" aria-label={`移除第 ${i + 1} 张图片`} disabled={!!draft.preparing.value || draft.sending.value}
            onClick={() => setImages(images.filter((_, index) => index !== i))}>✕</button>
        </div>)}
      </div>}
      {(!!draft.preparing.value || draft.imageNote.value) && <div class="attachment-note sub" role="status">
        {draft.preparing.value ? "正在处理图片…" : draft.imageNote.value}
      </div>}
      <input hidden multiple type="file" ref={picker} accept="image/*" onChange={(e) => {
        const files = Array.from(e.currentTarget.files ?? []);
        e.currentTarget.value = "";
        void attach(files);
      }} />
      <div class="composer-entry">
        <textarea
          ref={input}
          rows={1}
          aria-label="消息"
          value={text}
          placeholder={readOnly ? (readOnly.terminal ? "给原终端发消息" : "当前会话只能查看") : idle ? "输入消息" : "正在工作，现在发送会排队"}
          onInput={(e) => setText(e.currentTarget.value)}
          onKeyDown={onKeyDown}
          onPaste={paste}
        />
        <div class="composer-attachments">
          <button type="button" class="ghost attach-image" aria-label="上传图片" title="上传图片" disabled={draft.sending.value}
            onClick={() => picker.current?.click()}><Icon name="image" size={20} /></button>
          {!!a.libraryLimit && <button type="button" class="ghost attach-image" disabled={draft.sending.value} aria-label="添加文件附件" title="添加文件附件"
            onClick={() => setLibrary(true)}><Icon name="file" size={19} /></button>}
        </div>
        <div class="composer-actions">
          {!idle && !readOnly && <button class="ghost composer-interrupt" onClick={() => run(() => net.interrupt(agentId, sid))}>中断</button>}
          <button class="composer-send" onClick={send} disabled={!canSend}>{draft.sending.value ? "发送中…" : readOnly?.terminal ? "发给终端" : queueing ? "排队" : "发送"}</button>
        </div>
      </div>
    </div>
  );
}
