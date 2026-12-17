import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { MAX_FILE_EDIT_BYTES, type WsRoot } from "@harelay/protocol";
import { getNet, store } from "../../../app";
import { langOf, tabKey } from "../../../lib/desktop";
import { highlight } from "../../../lib/highlight";
import { RequestError } from "../../../lib/net";
import { agentReady } from "../../../lib/store";
import { ZoomPicture } from "../../ZoomPicture";
import { workspaceFileLinks } from "../../worker-file-links";
import { PlainTextLinks } from "../../PlainTextLinks";
import { TextFilePreview } from "../../TextFilePreview";
import { confirmDiscard, discardDraft, drafts, refreshGit, rootName, setDirty } from "./state";

type File = { content: string; hash: string; size: number } | { imageSrc: string } | { audio: Blob } | "loading" | { error: string; retry?: boolean };
/** Never a real sha256: a save based on it asks about the conflict instead of overwriting. */
const UNKNOWN_HASH = "0".repeat(64);
const inflight = new Set<string>(); // tabKeys being saved, across remounts
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Highlighted, line-numbered source; file text only ever reaches the DOM as text or as hljs's escaped HTML. */
export function Code(props: { content: string; path: string }) {
  const { content, path } = props;
  const html = useMemo(() => highlight(content, langOf(path)), [content, path]);
  const lines = content.split("\n").length - (content.endsWith("\n") ? 1 : 0);
  const nums = useMemo(() => Array.from({ length: Math.max(1, lines) }, (_, i) => i + 1).join("\n"), [lines]);
  return (
    <div class="dk-code-wrap">
      <pre class="dk-ln" aria-hidden="true">{nums}</pre>
      {html === null ? <pre class="dk-code"><PlainTextLinks text={content} /></pre>
        : <pre class="dk-code hljs"><code dangerouslySetInnerHTML={{ __html: html }} /></pre>}
    </div>
  );
}

export function AudioPreview({ audio, path }: { audio: Blob; path: string }) {
  const ref = useRef<HTMLAudioElement>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const player = ref.current!;
    const url = URL.createObjectURL(audio);
    setFailed(false);
    player.src = url;
    return () => {
      player.pause();
      player.removeAttribute("src");
      player.load();
      URL.revokeObjectURL(url);
    };
  }, [audio]);
  return (
    <div class="dk-file-audio">
      <audio ref={ref} controls preload="metadata" aria-label={path} onError={() => setFailed(true)} />
      {failed && <p role="alert">无法播放此音频。文件可能已损坏，或当前浏览器不支持它的编码。</p>}
    </div>
  );
}

/** A file tab: view with highlighting, or edit in a textarea and save with ⌘S / Ctrl+S; edits survive switching tabs. */
export function FilePane(props: { agentId: string; root: WsRoot; path: string; previewOnly?: boolean }) {
  const { agentId, root, path, previewOnly } = props;
  const key = tabKey({ kind: "file", agentId, root, path });
  const [file, setFile] = useState<File>("loading");
  const [text, setText] = useState(() => previewOnly ? undefined : drafts.get(key)?.text);
  const [conflict, setConflict] = useState(false);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState("");
  const reading = useRef<AbortController | null>(null);

  const load = async () => {
    reading.current?.abort();
    const controller = new AbortController();
    reading.current = controller;
    setFile("loading");
    try {
      const r = await getNet().fsRead(agentId, root, path, controller.signal);
      if (controller.signal.aborted) return;
      if (r.imageSrc) setFile({ imageSrc: r.imageSrc });
      else if (r.audio) setFile({ audio: r.audio });
      else if (r.content !== undefined) setFile({ content: r.content, hash: r.hash, size: r.size });
      else setFile({ error: "无法预览此文件格式" });
    } catch (e) {
      if (!controller.signal.aborted) setFile({ error: message(e), retry: !(e instanceof RequestError && e.code === "too_large") });
    }
  };
  const a = store.agents.value[agentId], ready = agentReady(a);
  useEffect(() => {
    if (ready) void load();
    return () => reading.current?.abort();
  }, [ready]);

  const loaded = typeof file === "object" && "content" in file ? file : undefined;
  const edit = (next: string) => {
    let d = drafts.get(key);
    if (!d) { // its save finished while this pane was remounted: keep typing on a fresh draft
      d = loaded ? { text: next, baseHash: loaded.hash, orig: loaded.content } : { text: next, baseHash: UNKNOWN_HASH, orig: "" };
      drafts.set(key, d);
    }
    d.text = next;
    setText(next);
    setDirty(key, next !== d.orig);
  };
  const startEdit = () => {
    if (!loaded || loaded.size > MAX_FILE_EDIT_BYTES) return;
    drafts.set(key, { text: loaded.content, baseHash: loaded.hash, orig: loaded.content });
    setText(loaded.content);
    setErr("");
  };
  const stopEdit = () => { discardDraft(key); setText(undefined); setConflict(false); setErr(""); };
  const cancel = () => { if (confirmDiscard(key)) stopEdit(); };
  const reload = () => { stopEdit(); void load(); };

  const save = async (overwrite = false) => {
    const d = drafts.get(key);
    if (!d || inflight.has(key)) return;
    const sent = d.text; // typing goes on while the request is out
    const size = new TextEncoder().encode(sent).length;
    if (size > MAX_FILE_EDIT_BYTES) { setErr("文件超过 512 KiB，不能保存"); return; }
    inflight.add(key);
    setSaving(true);
    setErr("");
    try {
      const r = await getNet().fsWrite(agentId, root, path, sent, overwrite ? undefined : d.baseHash);
      setFile({ content: sent, hash: r.hash, size });
      if (drafts.get(key) === d && d.text !== sent) { // typed during the save: still editing, now based on what was saved
        d.baseHash = r.hash;
        d.orig = sent;
        setDirty(key, true);
        setConflict(false);
      } else if (drafts.get(key) === d) stopEdit();
      void refreshGit(agentId, root);
    } catch (e) {
      if (e instanceof RequestError && e.code === "conflict") setConflict(true);
      else setErr(message(e));
    } finally {
      inflight.delete(key);
      setSaving(false);
    }
  };

  const editing = text !== undefined;
  // ⌘S / Ctrl+S anywhere while editing, so the browser's "save page" never opens
  const saveRef = useRef(save);
  saveRef.current = save;
  useEffect(() => {
    if (!editing) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "s") { e.preventDefault(); void saveRef.current(); }
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [editing]);

  const onKeyDown = (e: KeyboardEvent) => {
    const t = e.currentTarget as HTMLTextAreaElement;
    if (e.key === "Escape") t.blur(); // the way out for keyboard users, since Tab indents
    else if (e.key === "Tab" && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey && !e.isComposing) {
      e.preventDefault();
      // insertText keeps undo working and fires input itself
      if (!document.execCommand("insertText", false, "  ")) { t.setRangeText("  ", t.selectionStart, t.selectionEnd, "end"); edit(t.value); }
    }
  };
  return (
    <div class="dk-pane">
      {!previewOnly && <div class="dk-crumb">
        <span class="dk-crumb-h">{rootName(a, root)}</span>
        <span>/</span>
        <span class="dk-path mono" title={path}><bdi>{path}</bdi></span>
        <span class="grow" />
        {editing ? (
          <>
            <button class="dk-btn ghost sm" onClick={cancel} disabled={saving}>取消</button>
            <button class="dk-btn sm" onClick={() => void save()} disabled={saving}>{saving ? "保存中…" : "保存"}</button>
          </>
        ) : loaded && (loaded.size <= MAX_FILE_EDIT_BYTES
          ? <button class="dk-btn ghost sm" onClick={startEdit}>编辑</button>
          : <span class="sub">只读 · 编辑上限 512 KiB</span>)}
      </div>}
      {conflict && (
        <div class="dk-ws-alert" role="alert">
          <span class="grow">文件在别处被改过</span>
          <button class="dk-btn ghost sm" onClick={reload} disabled={saving}>重新加载</button>
          <button class="dk-btn danger sm" onClick={() => void save(true)} disabled={saving}>仍然覆盖</button>
        </div>
      )}
      {err && <div class="dk-ws-alert dk-err" role="alert">{err}</div>}
      {editing ? <textarea class="dk-editor" spellcheck={false} aria-label={`编辑 ${path}`} value={text}
          onInput={(e) => edit(e.currentTarget.value)} onKeyDown={onKeyDown} />
        : file === "loading" ? <div class="empty">{ready ? "加载中…" : "等待连接工作机…"}</div>
        : "audio" in file ? <AudioPreview audio={file.audio} path={path} />
        : "imageSrc" in file && previewOnly ? <ZoomPicture src={file.imageSrc} alt={path}
            onError={() => setFile({ error: "浏览器无法解码这张图片", retry: true })} />
        : "imageSrc" in file ? <div class="dk-file-image">
            <img src={file.imageSrc} alt={path} onError={() => setFile({ error: "浏览器无法解码这张图片", retry: true })} />
          </div>
        : loaded ? <TextFilePreview fileLinks={workspaceFileLinks(agentId, root, "project" in root ? a?.projects.find(p => p.id === root.project)?.path : undefined, path.split("/").slice(0, -1).join("/"))} path={path} content={loaded.content} size={loaded.size}>
            <div class="dk-scroll dk-code-scroll">{loaded.size > MAX_FILE_EDIT_BYTES
              ? <pre class="dk-code"><PlainTextLinks text={loaded.content} /></pre>
              : <Code content={loaded.content} path={path} />}</div>
          </TextFilePreview>
        : (
          <div class="empty">
            {"error" in file ? file.error : ""}
            {"error" in file && file.retry && <div><button class="dk-btn ghost sm" disabled={!ready} onClick={() => void load()}>重试</button></div>}
          </div>
        )}
    </div>
  );
}
