import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import type { HistoryHit } from "@harelay/protocol";
import { getNet, store } from "../app";
import { agentReady, type AgentView } from "../lib/store";
import { navigate } from "../router";
import { Dialog } from "./desktop/dialogs/Dialog";
import { Icon } from "./desktop/icons";
import { kbd, openSession, wide } from "./desktop/state";

/** The list filters as the user types. A form submission sends that same query to the selected worker. */
export function WorkspaceSearch(props: {
  agent: AgentView;
  touch?: boolean;
  agents?: AgentView[];
  placeholder?: string;
  children?: ComponentChildren;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [submitted, setSubmitted] = useState("");
  const [scope, setScope] = useState(props.agent.id);
  const searchAgent = props.agents?.find(a => a.id === scope) ?? props.agent;
  const text = store.search.value;
  return (
    <>
      <form
        class="dk-search"
        role="search"
        onSubmit={(e) => {
          e.preventDefault();
          if (!text.trim()) return;
          setSubmitted(text.trim());
          if (props.touch) input.current?.blur();
        }}
      >
        <Icon name="search" />
        <input
          ref={input}
          id="dk-search"
          type="search"
          aria-label="搜索"
          enterKeyHint="search"
          placeholder={props.placeholder ?? (props.agents ? "搜索工作机、会话或正文" : "搜索会话、项目、Bot 或正文")}
          value={text}
          onInput={(e) => {
            setSubmitted("");
            store.search.value = e.currentTarget.value;
          }}
          onKeyDown={(e) => {
            if (e.key === "Escape" && !e.isComposing) {
              setSubmitted("");
              store.search.value = "";
              e.currentTarget.blur();
            }
          }}
        />
        {text.trim() ? (
          <button type="submit" class="body-search-submit" aria-label="搜索对话正文" title="搜索对话正文">
            查正文
          </button>
        ) : (
          !props.touch && <kbd>{kbd("K")}</kbd>
        )}
      </form>
      {props.agents && props.agents.length > 1 && text.trim() && (
        <label class="search-scope">
          正文搜索工作机
          <select value={searchAgent.id} onChange={(e) => setScope(e.currentTarget.value)}>
            {props.agents.map((a) => (
              <option value={a.id} key={a.id}>
                {a.name}
              </option>
            ))}
          </select>
        </label>
      )}
      {(props.children || submitted) && (
        <div class={props.touch ? "mb-search-list" : "dk-side-scroll"}>
          {submitted && submitted === text.trim() && (
            <HistoryResults key={searchAgent.id + "/" + submitted} agent={searchAgent} query={submitted} />
          )}
          {props.children}
        </div>
      )}
    </>
  );
}

interface Cursor {
  offset: number;
  before?: number;
}
function HistoryResults({ agent, query }: { agent: AgentView; query: string }) {
  const agentId = agent.id;
  const [hits, setHits] = useState<HistoryHit[]>([]);
  const [next, setNext] = useState<Cursor | null>(null);
  const [busy, loading] = useState(true),
    [error, setError] = useState("");
  const [missing, setMissing] = useState(0);
  const [detail, show] = useState<{ hit: HistoryHit; text: string; truncated: boolean } | null>(null);
  const version = useRef(0);
  const available = agentReady(agent) && !!agent.historySearch;
  const search = async (start: Cursor) => {
    const token = ++version.current;
    let cursor: Cursor | null = start;
    loading(true);
    setError("");
    try {
      while (cursor && token === version.current) {
        const r = await getNet().request(agentId, { t: "search_history", query, ...cursor }, 100_000);
        if (token !== version.current) return;
        if (r.t !== "search_hits") throw Error("工作机未返回搜索结果");
        setHits((old) => [...old, ...r.hits]);
        setMissing((old) => old + r.unavailable);
        cursor = r.next === undefined ? null : { offset: r.next, before: r.before };
        setNext(cursor);
        if (r.hits.length) break;
      }
    } catch (e) {
      if (token === version.current) {
        setNext(cursor);
        setError(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (token === version.current) loading(false);
    }
  };
  useEffect(() => {
    setHits([]);
    setNext(null);
    setMissing(0);
    setError("");
    show(null);
    loading(false);
    if (available && query.length <= 160) void search({ offset: 0 });
    return () => {
      version.current++;
    };
  }, [agentId, query, available]);

  const open = async (hit: HistoryHit) => {
    const token = ++version.current;
    setError("");
    loading(true);
    try {
      const r = await getNet().request(agentId, { t: "history_message", sid: hit.sid, id: hit.id, query });
      if (r.t !== "message_text") throw Error("工作机未返回消息正文");
      if (token === version.current) show({ hit, text: r.text, truncated: r.truncated });
    } catch (e) {
      if (token === version.current) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (token === version.current) loading(false);
    }
  };
  const closeDetail = () => {
    version.current++;
    loading(false);
    show(null);
    setError("");
  };
  const openChat = async (sid: string) => {
    const token = ++version.current;
    setError("");
    loading(true);
    try {
      const r = await getNet().request(agentId, { t: "history_open", sid });
      if (token !== version.current) return;
      if (r.t !== "history_opened") throw Error("工作机未返回会话信息");
      store.ensureSession(agentId, r.session);
      store.setActiveAgent(agentId);
      show(null);
      openSession(agentId, sid, true);
    } catch (e) {
      if (token === version.current) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (token === version.current) loading(false);
    }
  };
  return (
    <section class="body-results" aria-label="对话正文">
      <h2>对话正文</h2>
      {!agentReady(agent) ? (
        <p>工作机上线后可以搜索正文。</p>
      ) : !agent.historySearch ? (
        <p>请更新这台工作机以启用正文搜索。</p>
      ) : query.length > 160 ? (
        <p>正文搜索词最多 160 个字符。</p>
      ) : (
        <>
          {hits.map((h) => (
            <button type="button" key={h.id} class="body-hit" onClick={() => void open(h)}>
              <small>
                {h.title} · {h.role === "user" ? "你" : "Agent"}
              </small>
              <span>{h.snippet}</span>
            </button>
          ))}
          {busy && !detail && <p role="status">正在读取工作机历史…</p>}
          {error && !detail && <p role="alert">{error}</p>}
          {!busy && !error && !hits.length && <p>没有匹配的正文</p>}
          {missing > 0 && <p>部分会话的历史未完整读取。ACP 会话可在打开回放后搜索。</p>}
          {next && (
            <button class="ghost" disabled={busy} onClick={() => void search(next)}>
              {error ? "重试" : "继续搜索"}
            </button>
          )}
        </>
      )}
      {detail && (
        <Dialog
          title={detail.hit.title}
          wide
          onClose={closeDetail}
          footer={
            <>
              <button class="ghost" type="button" onClick={closeDetail}>
                返回结果
              </button>
              <button type="button" disabled={busy} onClick={() => void openChat(detail.hit.sid)}>
                打开会话
              </button>
            </>
          }
        >
          <small>{detail.hit.role === "user" ? "你" : "Agent"}</small>
          <pre class="body-message">{detail.text}</pre>
          {detail.truncated && <p>已显示命中位置附近的正文。</p>}
          {error && <p role="alert">{error}</p>}
        </Dialog>
      )}
    </section>
  );
}

/** Old bookmarks land on the same search field used by the rest of the workspace. */
export function HistorySearchPage() {
  useEffect(() => {
    const id = store.activeAgentId.peek();
    if (wide.peek()) localStorage.setItem("harelay.sidebar", "1");
    navigate(!wide.peek() && id ? `/m/${encodeURIComponent(id)}` : "/", true);
    requestAnimationFrame(() => document.getElementById("dk-search")?.focus());
  }, []);
  return null;
}
