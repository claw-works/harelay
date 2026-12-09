import { useState } from "preact/hooks";
import { banner, store } from "../app";
import { navigate } from "../router";
import { sessionTitle } from "../lib/store";
import { Bar, Banner, Link, StateBadge, agentStatus } from "./parts";

export function Home() {
  const agents = Object.values(store.agents.value).sort((a, b) => a.name.localeCompare(b.name));
  const sessions = Object.values(store.sessions.value)
    .filter((s) => s.state !== "dead" && s.state !== "dormant" && store.agents.value[s.agentId]?.reachable)
    .sort((a, b) => Number(b.state === "waiting_approval") - Number(a.state === "waiting_approval"));
  const [link, setLink] = useState("");

  const openLink = () => {
    try {
      const u = new URL(link.trim());
      if (u.pathname.endsWith("/pair") && u.hash.length > 1) return navigate(`/pair${u.hash}`);
    } catch { /* fall through */ }
    banner.value = { tone: "error", text: "这不是有效的配对链接" };
  };

  return (
    <>
      <Bar title="harelay" />
      <Banner />
      <main>
        <div class="section-title">电脑</div>
        {agents.length === 0 ? (
          <div class="empty">
            还没有配对的电脑。<br />
            在电脑上运行 <span class="mono">harelay pair</span>，<br />扫码，或把链接粘贴到下面。
          </div>
        ) : (
          <div class="list">
            {agents.map((a) => {
              const st = agentStatus(a);
              const live = Object.values(store.sessions.value).filter((s) => s.agentId === a.id && s.state !== "dead").length;
              return (
                <Link class="row" href={`/m/${encodeURIComponent(a.id)}`} key={a.id}>
                  <span class={`dot ${st.cls}`} />
                  <span class="grow">
                    <div class="title">{a.name}</div>
                    <div class="sub">{st.text}{live ? ` · ${live} 个会话` : ""}</div>
                  </span>
                  <span>›</span>
                </Link>
              );
            })}
          </div>
        )}

        {sessions.length > 0 && (
          <>
            <div class="section-title">活跃会话</div>
            <div class="list">
              {sessions.map((s) => (
                <Link
                  class={`row ${s.state === "waiting_approval" ? "highlight" : ""}`}
                  href={`/s/${encodeURIComponent(s.agentId)}/${encodeURIComponent(s.sid)}`}
                  key={`${s.agentId}/${s.sid}`}
                >
                  <span class="grow">
                    <div class="title">{sessionTitle(s)}</div>
                    <div class="sub">{store.agents.value[s.agentId]?.name} · {s.harness}</div>
                  </span>
                  <StateBadge state={s.state} />
                </Link>
              ))}
            </div>
          </>
        )}

        <div class="section-title">粘贴配对链接</div>
        <div class="actions">
          <input aria-label="配对链接" value={link} onInput={(e) => setLink(e.currentTarget.value)} placeholder="http://…/pair#…" />
          <button class="ghost" style={{ flex: "none" }} onClick={openLink} disabled={!link.trim()}>打开</button>
        </div>
      </main>
    </>
  );
}
