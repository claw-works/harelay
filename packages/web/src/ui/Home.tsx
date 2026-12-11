import { InboxLink } from "./Inbox";
import { useLayoutEffect, useState } from "preact/hooks";
import { banner, store } from "../app";
import { navigate } from "../router";
import { sessionTitle } from "../lib/store";
import { soleAgent } from "../lib/mobile";
import { pairPath, scanned } from "../lib/pairlink";
import { useHomeShortcut } from "./HomeShortcut";
import { QrScanner } from "./QrScanner";
import { Bar, Banner, Link, StateBadge, agentStatus } from "./parts";

/** Only opening the app at / goes straight in: 添加工作机 in the switcher (or any later visit) lands on this list. */
let entered = location.pathname !== "/";

export function Home() {
  const shortcut = useHomeShortcut();
  const agents = Object.values(store.agents.value).sort((a, b) => a.name.localeCompare(b.name));
  useLayoutEffect(() => {
    const id = entered ? null : soleAgent(agents.map((a) => a.id));
    entered = true;
    if (id) navigate(`/m/${encodeURIComponent(id)}`, true);
  }, []);
  const sessions = Object.values(store.sessions.value)
    .filter((s) => s.state !== "dead" && s.state !== "dormant" && store.agents.value[s.agentId]?.reachable)
    .sort((a, b) => Number(b.state === "waiting_approval") - Number(a.state === "waiting_approval"));
  const [link, setLink] = useState("");
  const [scan, setScan] = useState(false);
  const onScan = (text: string) => {
    const path = pairPath(text);
    if (!path) return false; // keep scanning
    setScan(false);
    scanned.auto = true;
    navigate(path);
    return true;
  };

  const openLink = () => {
    const path = pairPath(link);
    if (path) return navigate(path);
    banner.value = { tone: "error", text: "这不是有效的配对链接" };
  };

  return (
    <>
      <Bar title="harelay">
        <InboxLink />
        {shortcut.available && <button class="ghost" onClick={shortcut.add}>添加到主屏幕</button>}
      </Bar>
      <Banner />
      {shortcut.help}
      <main>
        <div class="section-title">工作机</div>
        {agents.length === 0 ? (
          <div class="empty">
            还没有添加工作机。<br />
            工作机就是运行 Claude Code / Codex 的那台机器：<br />在它上面运行 <span class="mono">harelay pair</span>，然后扫码或粘贴链接。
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

        <div class="section-title">添加工作机</div>
        <button onClick={() => setScan(true)}>扫码添加工作机</button>
        <div class="sub" style={{ whiteSpace: "normal" }}>在工作机上运行 <span class="mono">harelay pair</span>，扫它显示的二维码；也可以粘贴它给出的链接：</div>
        <div class="actions">
          <input aria-label="配对链接" value={link} onInput={(e) => setLink(e.currentTarget.value)} placeholder="http://…/pair#…" />
          <button class="ghost" style={{ flex: "none" }} onClick={openLink} disabled={!link.trim()}>打开</button>
        </div>
      </main>
      {scan && <QrScanner onResult={onScan} onClose={() => setScan(false)} />}
    </>
  );
}
