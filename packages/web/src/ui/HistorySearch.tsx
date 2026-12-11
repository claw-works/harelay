import { useEffect, useRef, useState } from "preact/hooks";
import type { HistoryHit } from "@harelay/protocol";
import { getNet, store } from "../app";
import { agentReady } from "../lib/store";
import { navigate } from "../router";
import { openSession, wide } from "./desktop/state";
import { Bar } from "./parts";

export function HistorySearchPage() {
  const agents = Object.values(store.agents.value);
  const [agentId, choose] = useState(store.activeAgentId.peek() ?? "");
  const [input, type] = useState(""),
    [query, setQuery] = useState("");
  const [hits, setHits] = useState<HistoryHit[]>([]);
  const [next, setNext] = useState<{ offset: number; before?: number } | null>(null);
  const [busy, loading] = useState(false),
    [error, setError] = useState("");
  const [missing, setMissing] = useState(0);
  const [detail, show] = useState<{ hit: HistoryHit; text: string; truncated: boolean } | null>(null);
  const version = useRef(0);
  useEffect(
    () => () => {
      version.current++;
    },
    [],
  );
  const reset = () => {
    version.current++;
    setHits([]);
    setMissing(0);
    setNext(null);
    setQuery("");
    show(null);
    setError("");
    loading(false);
  };
  const search = async (more: boolean) => {
    const text = more ? query : input.trim();
    if (!text || !agentId) return;
    const token = ++version.current;
    if (!more) {
      setHits([]);
      setMissing(0);
      setQuery(text);
    }
    setError("");
    show(null);
    loading(true);
    let cursor = more ? next : { offset: 0 };
    try {
      while (cursor && version.current === token) {
        const r = await getNet().request(agentId, { t: "search_history", query: text, ...cursor }, 100_000);
        if (version.current !== token) return;
        if (r.t !== "search_hits") throw Error("工作机不支持正文搜索");
        setHits((old) => [...old, ...r.hits]);
        setMissing((old) => old + r.unavailable);
        cursor = r.next === undefined ? null : { offset: r.next, before: r.before };
        setNext(cursor);
        if (r.hits.length) break;
      }
    } catch (e) {
      if (version.current === token) {
        setNext(cursor);
        setError(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (version.current === token) loading(false);
    }
  };
  const open = async (hit: HistoryHit) => {
    const token = ++version.current;
    setError("");
    loading(true);
    try {
      const r = await getNet().request(agentId, { t: "history_message", sid: hit.sid, id: hit.id, query });
      if (token === version.current && r.t === "message_text") show({ hit, text: r.text, truncated: r.truncated });
    } catch (e) {
      if (token === version.current) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (token === version.current) loading(false);
    }
  };
  const openChat = async (sid: string) => {
    const token = ++version.current;
    loading(true);
    setError("");
    try {
      const r = await getNet().request(agentId, { t: "history_open", sid });
      if (token !== version.current) return;
      if (r.t !== "history_opened") throw Error("工作机未返回会话信息");
      store.ensureSession(agentId, r.session);
      store.setActiveAgent(agentId);
      if (wide.value) navigate("/");
      openSession(agentId, sid, true);
    } catch (e) {
      if (token === version.current) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (token === version.current) loading(false);
    }
  };
  const agent = store.agents.value[agentId];
  return (
    <>
      <Bar title="搜索对话正文" back="/" />
      <main class="work-list">
        <form
          class="search-history"
          onSubmit={(e) => {
            e.preventDefault();
            void search(false);
          }}
        >
          <select
            aria-label="工作机"
            value={agentId}
            onChange={(e) => {
              reset();
              choose(e.currentTarget.value);
            }}
          >
            {agents.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </select>
          <input
            type="search"
            aria-label="搜索对话正文"
            placeholder="输入对话中的文字"
            maxLength={160}
            value={input}
            onInput={(e) => type(e.currentTarget.value)}
          />
          <button disabled={!agentReady(agent) || !agent?.historySearch || !input.trim()}>搜索</button>
        </form>
        {busy && <p role="status">正在读取工作机历史…</p>}
        {error && <p role="alert">{error}</p>}
        {!agentReady(agent) && <p class="sub">工作机上线后可以搜索。</p>}
        {agentReady(agent) && !agent?.historySearch && (
          <p class="sub">请更新这台工作机的 harelay 并重启，以启用正文搜索。</p>
        )}
        {detail ? (
          <article class="search-detail">
            <button class="ghost" onClick={() => show(null)}>
              ‹ 搜索结果
            </button>
            <h3>{detail.hit.title}</h3>
            <small>{detail.hit.role === "user" ? "你" : "Agent"}</small>
            <pre>{detail.text}</pre>
            {detail.truncated && <p>已显示命中位置附近的正文。</p>}
            <button disabled={busy} onClick={() => void openChat(detail.hit.sid)}>
              打开会话
            </button>
          </article>
        ) : (
          <>
            {hits.map((h) => (
              <button class="work-result" key={h.id} onClick={() => void open(h)}>
                <small>
                  {h.title} · {h.role === "user" ? "你" : "Agent"}
                </small>
                <span>{h.snippet}</span>
              </button>
            ))}
            {query && !busy && !hits.length && !error && <p class="empty">没有找到“{query}”</p>}
            {!!missing && <p class="sub">{missing} 个会话的历史未完整读取。ACP 历史可在打开会话回放后搜索。</p>}
            {next && !busy && (
              <button class="ghost" onClick={() => void search(true)}>
                继续搜索
              </button>
            )}
          </>
        )}
      </main>
    </>
  );
}
