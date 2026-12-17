import { splitAttachments } from "@harelay/protocol";
import { SessionFileCard } from "../LibraryTransfer";
import { sessionOutputs } from "../FileLibrary";
import { TransferCards } from "./TransferCards";
import { approvalFocus } from "../Inbox";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { Decision, SeqEvent } from "@harelay/protocol";
import { banner, getNet, run, store, visibleTranscript } from "../../app";
import { sessionFileLinks } from "../worker-file-links";
import { Markdown, UserMessageText, type FileLinks } from "../../lib/markdown";
import { agentReady, sessionKey } from "../../lib/store";
import { scopeLabel } from "../../lib/approval";
import { buildTranscript, groupToolActivity, type Item } from "../../lib/transcript";
import { ApprovalCard } from "./ApprovalCard";
import { ChatPicture } from "./ChatPicture";
import { CopyButton } from "../CopyButton";
import { ToolGroupView, ToolItem } from "./ToolItem";

/** Fetches the session on first sight and syncs it whenever the computer becomes reachable (this also wakes a dormant one). */
export function useSessionSync(agentId: string, sid: string) {
  const a = store.agents.value[agentId];
  const ready = agentReady(a);
  const epoch = a?.live.find((session) => session.sid === sid)?.epoch;
  useEffect(() => {
    const key = sessionKey(agentId, sid);
    visibleTranscript.value = key;
    return () => { if (visibleTranscript.peek() === key) visibleTranscript.value = null; };
  }, [agentId, sid]);
  useEffect(() => {
    if (!ready) return;
    const net = getNet();
    void run(async () => {
      if (!store.sessions.value[sessionKey(agentId, sid)]) await net.refresh(agentId);
      if (store.sessions.value[sessionKey(agentId, sid)]) await net.sync(agentId, sid); // still unknown: archived or gone
    });
  }, [agentId, sid, ready, epoch]);
}

export function SessionPlaceholder({ agentId }: { agentId: string }) {
  const a = store.agents.value[agentId];
  const missing = !a || (a.confirmed && agentReady(a));
  return <div class="empty" role="status">{missing ? "找不到这个会话。" : "正在加载会话记录…"}</div>;
}

function ItemView(props: { agentId:string; sid:string; fileLinks: FileLinks; item: Item; pendingIds: Set<string>; busy: Set<string>; onDecide: (approvalId: string, d: Decision, scope?: "session") => void }) {
  const it = props.item;
  switch (it.kind) {
    case "user": {
      const {text,files}=it.files ? {text:it.text,files:it.files} : splitAttachments(it.text);
      return <div class="msg user">
        {it.images?.map((image, i) => <ChatPicture key={i} agentId={props.agentId} sid={props.sid}
          image={image} alt={`已发送的图片 ${i + 1}`} />)}
        {text && <UserMessageText text={text} fileLinks={props.fileLinks} />}{files.map(f=><SessionFileCard key={f.id} file={f} agentId={props.agentId} sid={props.sid}/>)}{text && <CopyButton text={text} label="复制整条" />}
      </div>;
    }
    case "assistant":
      return <div class="msg assistant"><Markdown fileLinks={props.fileLinks} text={it.text} /><CopyButton text={it.text} label="复制整条" /></div>;
    case "output":
      return it.file ? <SessionFileCard agentId={props.agentId} sid={props.sid} file={it.file} />
        : <button type="button" class="ghost" onClick={() => { sessionOutputs.value = sessionKey(props.agentId, props.sid); }}>查看会话产出</button>;
    case "notice":
      return <div class={`notice ${it.tone}`}>{it.text}</div>;
    case "auto":
      return <div class="auto-line mono" title={it.text}>{it.text}</div>;
    case "tool":
      return <ToolItem item={it} />;
    case "approval":
      return <ApprovalCard item={it} live={it.status === "pending" && props.pendingIds.has(it.approvalId)} busy={props.busy.has(it.approvalId)} onDecide={props.onDecide} />;
  }
}

/** The nearest scrollable ancestor, or the window (the phone page scrolls the document). */
function scrollerOf(el: HTMLElement | null): HTMLElement | Window {
  for (let p = el?.parentElement; p; p = p.parentElement) if (/(auto|scroll)/.test(getComputedStyle(p).overflowY)) return p;
  return window;
}
const nearBottom = (sc: HTMLElement | Window) =>
  sc instanceof Window ? innerHeight + scrollY >= document.documentElement.scrollHeight - 120 : sc.scrollHeight - sc.scrollTop - sc.clientHeight < 120;
const toBottom = (sc: HTMLElement | Window) =>
  sc instanceof Window ? scrollTo({ top: document.documentElement.scrollHeight }) : void (sc.scrollTop = sc.scrollHeight);

/** Messages, tool calls and approval cards of a loaded session; follows new output only while the reader is at the bottom. */
export function Transcript(props: { agentId: string; sid: string }) {
  const { agentId, sid } = props;
  const s = store.sessions.value[sessionKey(agentId, sid)];
  const waking = !!store.waking.value[sessionKey(agentId, sid)];
  const [history, setHistory] = useState<{ epoch: string; events: SeqEvent[]; hasEarlier: boolean } | null>(null);
  const [oldest, setOldest] = useState<{ epoch: string; seq: number } | null>(null);
  const [loading, setLoading] = useState(false);
  const page = history && history.epoch === s?.epoch ? history : null;
  const [busy, setBusy] = useState<Set<string>>(new Set());
  const root = useRef<HTMLDivElement>(null);
  const first = useRef(true);
  const sc = useRef<HTMLElement | Window | null>(null);
  // cached: walking the ancestors' computed styles on every streamed delta is costly; not before the root is mounted
  const scroller = () => (root.current ? (sc.current ??= scrollerOf(root.current)) : window);
  // render runs before the DOM updates, so this still measures the old layout
  const wasNear = useRef(true);
  if (!first.current) wasNear.current = nearBottom(scroller());

  const projects = store.agents.value[agentId]?.projects;
  const fileLinks = useMemo(() => sessionFileLinks(agentId, sid, text => { banner.value = { tone: "error", text }; }),
    [agentId, sid, s?.projectId, s?.botId, s?.cwd, projects]);
  const events = page?.events ?? s?.events;
  const items = useMemo(() => buildTranscript(events ?? [], sid), [events, sid]);
  useEffect(() => {
    if (page) return;
    if (!first.current && !wasNear.current) return;
    first.current = false;
    toBottom(scroller());
  }, [items.length, s?.lastSeq, waking, page]);

  const focus = approvalFocus.value;
  useEffect(() => {
    if (!focus || focus.agentId !== agentId || focus.sid !== sid) return;
    const card = root.current?.querySelector<HTMLElement>(`[data-approval-id="${CSS.escape(focus.id)}"]`);
    if (card) { card.scrollIntoView({block:"center"}); card.focus({preventScroll:true}); approvalFocus.value = null; }
  }, [focus, s?.pending, items]);
  if (!s) return null;
  const before = events?.[0]?.seq ?? 0;
  const earlier = async () => {
    setLoading(true);
    try {
      const result = await run(() => getNet().historyBefore(agentId, sid, s.epoch, before));
      if (result?.events.length) setHistory({ epoch: s.epoch, ...result });
      else if (result) setOldest({ epoch: s.epoch, seq: before });
    } finally { setLoading(false); }
  };
  const pendingIds = new Set(s.pending.map((p) => p.approvalId));
  // pending approvals whose request event is not in the local transcript still need an actionable card
  const known = new Set(items.flatMap((i) => (i.kind === "approval" ? [i.approvalId] : [])));
  const extra: Item[] = s.pending.filter((p) => !known.has(p.approvalId)).map((p) => ({
    kind: "approval", key: `pending-${p.approvalId}`, approvalId: p.approvalId, tool: p.tool, input: p.input, reason: p.reason, scope: scopeLabel(p.tool, p.kind, p.key), status: "pending",
  }));
  const decide = async (approvalId: string, d: Decision, scope?: "session") => {
    setBusy((b) => new Set(b).add(approvalId));
    try { await run(() => getNet().approve(agentId, sid, approvalId, d, scope)); }
    finally { setBusy((b) => { const n = new Set(b); n.delete(approvalId); return n; }); }
  };
  const renderItem = (it: Item) => <ItemView key={it.key} agentId={agentId} sid={sid} item={it} fileLinks={fileLinks} pendingIds={pendingIds} busy={busy} onDecide={decide} />;
  const ready = agentReady(store.agents.value[agentId]);
  const emptyNotice = () => {
    if (items.length || extra.length || waking) return null;
    if (page || before > 1) return "这段记录没有可显示的消息。";
    if (s.transcriptStatus === "error" && ready) {
      return <>会话记录加载失败。 <button class="ghost" onClick={() => run(() => getNet().sync(agentId, sid))}>重试</button></>;
    }
    if (s.transcriptStatus !== "ready") return ready ? "正在加载会话记录…" : "正在加载会话记录，等待工作机连接…";
    if (s.state === "running") return null;
    return "发一条消息开始吧。";
  };
  const notice = emptyNotice();

  return (
    <div class="transcript" ref={root}>
      {(page || before > 1) && (
        <div class="history-nav">
          {(page?.hasEarlier ?? before > 1) && !(oldest?.epoch === s.epoch && oldest.seq === before)
            ? <button class="ghost" disabled={loading} onClick={earlier}>{loading ? "加载中…" : "查看更早记录"}</button>
            : <span class="sub">已到可查看的最早记录</span>}
          {page && <button class="ghost" disabled={loading} onClick={() => { first.current = true; setHistory(null); }}>返回最新</button>}
        </div>
      )}
      {notice && <div class="empty" role="status">{notice}</div>}
      {groupToolActivity([...items, ...extra], pendingIds).map((row) =>
        row.kind === "tools"
          ? <ToolGroupView key={row.key} group={row} renderItem={renderItem} />
          : renderItem(row))}
      <TransferCards key={sessionKey(agentId, sid)} agentId={agentId} sid={sid} showInline={!page} />
      {waking && <div class="notice waking" role="status">正在唤醒 {s.harness}…</div>}
      {!waking && s.state === "running" && <div class="notice working" role="status">正在工作<span class="dots" aria-hidden="true" /></div>}
    </div>
  );
}
