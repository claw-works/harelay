import type { TransferCard } from "@harelay/protocol";
import { createPortal } from "preact/compat";
import { useEffect, useState } from "preact/hooks";
import { getNet, run, store } from "../../app";
import { agentReady, sessionKey } from "../../lib/store";
import { finished, retryTransfer, transferChanged, transferHistorySession, transferLabels } from "../../lib/transfers";
import { Dialog } from "../desktop/dialogs/Dialog";
import { openSession } from "../desktop/state";

type Session = { agentId: string; sid: string };

export function TransferCards({ agentId, sid, showInline }: Session & { showInline: boolean }) {
  const key = sessionKey(agentId, sid);
  const history = transferHistorySession.value === key;
  useEffect(() => () => {
    if (transferHistorySession.peek() === key) transferHistorySession.value = null;
  }, [key]);
  if (!history) return showInline ? <TransferList agentId={agentId} sid={sid} /> : null;
  const close = () => { transferHistorySession.value = null; };
  return createPortal(
    <Dialog title="转交记录" wide onClose={close} footer={<button type="button" class="dk-btn ghost" onClick={close}>关闭</button>}>
      <TransferList agentId={agentId} sid={sid} onCloseHistory={close} />
    </Dialog>,
    document.body,
  );
}

/** The paired client copies receipts back to their source. Reading a card never dispatches a task. */
function TransferList({ agentId, sid, onCloseHistory }: Session & { onCloseHistory?: () => void }) {
  const agents = store.agents.value,
    source = agents[agentId];
  const supported = source?.transfers && agentReady(source);
  const changed = transferChanged.value;
  const [cards, setCards] = useState<TransferCard[]>();
  const [page, setPage] = useState(0);
  const [more, setMore] = useState(false);
  const [error, setError] = useState("");
  const [sending, setSending] = useState("");
  useEffect(() => {
    if (!supported) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      try {
        const net = getNet(),
          res = await net.request(agentId, { t: "transfer_list", sid, offset: page * 10 });
        if (!live || res.t !== "transfer_cards") return;
        setMore(res.more);
        setCards(res.cards);
        setError("");
        await Promise.all(
          res.cards
            .filter((c) => !finished(c) && agentReady(store.agents.peek()[c.targetAgent]))
            .map(async (c) => {
              const r = await net.request(c.targetAgent, { t: "transfer_status", id: c.id }).catch(() => null);
              if (!live || r?.t !== "transfer_receipt" || r.receipt.state === c.state) return;
              await net.request(agentId, { t: "transfer_note", id: c.id, receipt: r.receipt });
              if (live)
                setCards((previous) => previous?.map((card) => (card.id === c.id ? { ...card, ...r.receipt } : card)));
            }),
        );
        // New handoffs from another browser also appear in an already open source session.
        if (live) timer = setTimeout(refresh, res.cards.some((c) => !finished(c)) ? 5000 : 30000);
      } catch (e) {
        if (live) {
          setError(String(e));
          timer = setTimeout(refresh, 15000);
        }
      }
    };
    void refresh();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [agentId, sid, supported, changed, page]);
  const retry = (card: TransferCard, newSession = false) =>
    void run(async () => {
      setSending(card.id);
      try {
        await retryTransfer(getNet(), agentId, card.id, newSession);
      } finally {
        setSending("");
      }
    });
  const open = (card: TransferCard) =>
    void run(async () => {
      if (!card.sid) return;
      const r = await getNet().request(card.targetAgent, { t: "history_open", sid: card.sid });
      if (r.t !== "history_opened") throw Error("无法读取接手会话");
      store.ensureSession(card.targetAgent, r.session);
      onCloseHistory?.();
      openSession(card.targetAgent, card.sid, true);
    });
  if (onCloseHistory && !supported) return <p role="status">等待来源工作机连接…</p>;
  const visible = onCloseHistory ? cards : cards?.filter(c => c.state !== "completed");
  if (!visible?.length && !error && !onCloseHistory) return null;
  return (
    <section class="transfer-cards" aria-label={onCloseHistory ? "转交任务列表" : "当前转交任务"}>
      {onCloseHistory && !error && !visible?.length && <p role="status">{cards ? "暂无转交记录。" : "正在加载转交记录…"}</p>}
      {visible?.map((c) => (
        <details key={c.id} class="transfer-card">
          <summary tabIndex={0}>
            <strong>{c.title}</strong> · {transferLabels[c.state]}
          </summary>
          <p class="sub wrap">
            {agents[c.targetAgent]?.name || c.targetAgent} · {c.harness}
            {c.commit && " · " + c.commit.slice(0, 12)}
          </p>
          {c.result && <p class="transfer-result">{c.result}</p>}
          {c.sid && (
            <button type="button" class="ghost" disabled={!agentReady(agents[c.targetAgent])} onClick={() => open(c)}>
              打开接手会话
            </button>
          )}
          {c.state === "pending" && (
            <button type="button" class="ghost" disabled={!!sending || !agentReady(agents[c.targetAgent])} onClick={() => retry(c)}>
              重试转交
            </button>
          )}
          {c.state === "pending" && c.existingSid && c.commit && source.transferNewSession && (
            <button type="button" class="ghost" disabled={!!sending || !agentReady(agents[c.targetAgent])} onClick={() => retry(c, true)}>
              在独立新会话接手
            </button>
          )}
        </details>
      ))}
      {error && <p role="status">{error}</p>}
      {onCloseHistory && page > 0 && (
        <button type="button" class="ghost" onClick={() => setPage(page - 1)}>
          较新转交
        </button>
      )}
      {onCloseHistory && more && (
        <button type="button" class="ghost" onClick={() => setPage(page + 1)}>
          更早转交
        </button>
      )}
    </section>
  );
}
