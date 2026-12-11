import type { TransferCard } from "@harelay/protocol";
import { useEffect, useState } from "preact/hooks";
import { getNet, run, store } from "../../app";
import { agentReady } from "../../lib/store";
import { finished, retryTransfer, transferChanged, transferLabels } from "../../lib/transfers";
import { openSession } from "../desktop/state";

/** The paired client copies receipts back to their source. Reading a card never dispatches a task. */
export function TransferCards({ agentId, sid }: { agentId: string; sid: string }) {
  const agents = store.agents.value,
    source = agents[agentId];
  const supported = source?.transfers && agentReady(source);
  const changed = transferChanged.value;
  const [cards, setCards] = useState<TransferCard[]>([]);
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
                setCards((previous) => previous.map((card) => (card.id === c.id ? { ...card, ...r.receipt } : card)));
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
      openSession(card.targetAgent, card.sid, true);
    });
  if (!cards.length && !error && !page) return null;
  return (
    <section class="transfer-cards" aria-label="转交记录">
      {cards.map((c) => (
        <details key={c.id} class="transfer-card">
          <summary>
            <strong>{c.title}</strong> · {transferLabels[c.state]}
          </summary>
          <p class="sub wrap">
            {agents[c.targetAgent]?.name || c.targetAgent} · {c.harness}
            {c.commit && " · " + c.commit.slice(0, 12)}
          </p>
          {c.result && <p class="transfer-result">{c.result}</p>}
          {c.sid && (
            <button class="ghost" disabled={!agentReady(agents[c.targetAgent])} onClick={() => open(c)}>
              打开接手会话
            </button>
          )}
          {c.state === "pending" && (
            <button class="ghost" disabled={!!sending || !agentReady(agents[c.targetAgent])} onClick={() => retry(c)}>
              重试转交
            </button>
          )}
          {c.state === "pending" && c.existingSid && c.commit && source.transferNewSession && (
            <button class="ghost" disabled={!!sending || !agentReady(agents[c.targetAgent])} onClick={() => retry(c, true)}>
              在独立新会话接手
            </button>
          )}
        </details>
      ))}
      {error && <p role="status">{error}</p>}
      {page > 0 && (
        <button class="ghost" onClick={() => setPage(page - 1)}>
          较新转交
        </button>
      )}
      {more && (
        <button class="ghost" onClick={() => setPage(page + 1)}>
          更早转交
        </button>
      )}
    </section>
  );
}
