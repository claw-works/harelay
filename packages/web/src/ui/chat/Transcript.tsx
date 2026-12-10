import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { Decision } from "@harelay/protocol";
import { getNet, run, store } from "../../app";
import { isWebUrl, tokenize } from "../../lib/inline-md";
import { sessionKey } from "../../lib/store";
import { scopeLabel } from "../../lib/approval";
import { buildTranscript, type Item } from "../../lib/transcript";
import { ApprovalCard } from "./ApprovalCard";
import { ToolItem } from "./ToolItem";

/** Fetches the session on first sight and syncs it whenever the computer becomes reachable (this also wakes a dormant one). */
export function useSessionSync(agentId: string, sid: string) {
  const a = store.agents.value[agentId];
  const ready = a?.relayStatus === "online" && a.reachable;
  useEffect(() => {
    if (!ready) return;
    const net = getNet();
    void run(async () => {
      if (!store.sessions.value[sessionKey(agentId, sid)]) await net.refresh(agentId);
      if (store.sessions.value[sessionKey(agentId, sid)]) await net.sync(agentId, sid); // still unknown: archived or gone
    });
  }, [agentId, sid, ready]);
}

function Markdown(props: { text: string }) {
  return (
    <>
      {tokenize(props.text).map((t, i) =>
        t.t === "code" ? <code key={i}>{t.text}</code>
        : t.t === "bold" ? <strong key={i}>{t.text}</strong>
        : t.t === "pre" ? <pre key={i}><code>{t.text}</code></pre>
        : t.t === "link" ? (isWebUrl(t.href)
          ? <a key={i} class="md-link" href={t.href} title={t.href} target="_blank" rel="noopener noreferrer">{t.text}</a>
          : <span key={i} class="md-link" title={t.href}>{t.text}</span>)
        : t.text)}
    </>
  );
}

function ItemView(props: { item: Item; pendingIds: Set<string>; busy: Set<string>; onDecide: (approvalId: string, d: Decision, scope?: "session") => void }) {
  const it = props.item;
  switch (it.kind) {
    case "user":
      return <div class="msg user">{it.text}</div>;
    case "assistant":
      return <div class="msg assistant"><Markdown text={it.text} /></div>;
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
  const [busy, setBusy] = useState<Set<string>>(new Set());
  const root = useRef<HTMLDivElement>(null);
  const first = useRef(true);
  const sc = useRef<HTMLElement | Window | null>(null);
  // cached: walking the ancestors' computed styles on every streamed delta is costly; not before the root is mounted
  const scroller = () => (root.current ? (sc.current ??= scrollerOf(root.current)) : window);
  // render runs before the DOM updates, so this still measures the old layout
  const wasNear = useRef(true);
  if (!first.current) wasNear.current = nearBottom(scroller());

  const items = useMemo(() => buildTranscript(s?.events ?? []), [s?.events]);
  useEffect(() => {
    if (!first.current && !wasNear.current) return;
    first.current = false;
    toBottom(scroller());
  }, [items.length, s?.lastSeq, waking]);

  if (!s) return null;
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

  return (
    <div class="transcript" ref={root}>
      {items.length === 0 && <div class="empty">发一条消息开始吧。</div>}
      {[...items, ...extra].map((it) => <ItemView key={it.key} item={it} pendingIds={pendingIds} busy={busy} onDecide={decide} />)}
      {waking && <div class="notice waking" role="status">正在唤醒 {s.harness}…</div>}
      {!waking && s.state === "running" && <div class="notice working" role="status">正在工作<span class="dots" aria-hidden="true" /></div>}
    </div>
  );
}
