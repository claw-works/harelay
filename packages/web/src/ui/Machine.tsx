import { useEffect, useState } from "preact/hooks";
import { deleteAgent, getNet, run, store } from "../app";
import { historyKey, sessionTitle } from "../lib/store";
import { navigate } from "../router";
import { Bar, Banner, Link, StateBadge, agentStatus, baseName } from "./parts";

export function Machine(props: { agentId: string }) {
  const a = store.agents.value[props.agentId];
  const [harness, setHarness] = useState<string>("");
  const [selected, setSelected] = useState("");
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const net = getNet();

  const ready = a?.relayStatus === "online" && a.reachable;
  useEffect(() => {
    if (!ready) return;
    void run(async () => {
      await net.refresh(props.agentId);
      await net.loadProjects(props.agentId);
    });
  }, [props.agentId, ready]);

  const h = harness || a?.harnesses[0] || "";
  const fallback = selected || a?.dirs[0]?.path || "";
  const chosenCwd = typed.trim() || fallback;
  // History follows typing only after a pause; clearing the box (picking a project) applies at once.
  const [typedSettled, setTypedSettled] = useState("");
  useEffect(() => {
    if (!typed.trim()) return setTypedSettled("");
    const t = setTimeout(() => setTypedSettled(typed.trim()), 600);
    return () => clearTimeout(t);
  }, [typed]);
  const historyCwd = typedSettled || fallback;
  useEffect(() => {
    if (ready && h && historyCwd) void run(() => net.loadHistory(props.agentId, h, historyCwd));
  }, [props.agentId, h, historyCwd, ready]);

  if (!a) {
    return (<><Bar title="工作机" back="/" /><main><div class="empty">找不到这台工作机。</div></main></>);
  }
  const st = agentStatus(a);
  const sessions = Object.values(store.sessions.value).filter((s) => s.agentId === a.id && s.state !== "dead");
  const projects = a.dirs;
  const history = (a.history[historyKey(h, historyCwd)] ?? []).slice(0, 20);

  const start = async (resumeId?: string, resumeCwd?: string) => {
    setBusy(true);
    const sid = await run(() => net.startSession(a.id, h, resumeCwd ?? chosenCwd, { resumeId })).finally(() => setBusy(false));
    if (sid) navigate(`/s/${encodeURIComponent(a.id)}/${encodeURIComponent(sid)}`);
  };

  return (
    <>
      <Bar title={a.name} back="/">
        <span class={`dot ${st.cls}`} title={st.text} />
      </Bar>
      <Banner />
      <main>
        <div class="sub">{st.text}</div>

        {sessions.length > 0 && (
          <>
            <div class="section-title">会话</div>
            <div class="list">
              {sessions.map((s) => (
                <Link class="row" href={`/s/${encodeURIComponent(a.id)}/${encodeURIComponent(s.sid)}`} key={s.sid}>
                  <span class="grow">
                    <div class="title">{sessionTitle(s)}</div>
                    <div class="sub">{s.harness} · {s.cwd}</div>
                  </span>
                  <StateBadge state={s.state} />
                </Link>
              ))}
            </div>
          </>
        )}

        <div class="section-title">新建会话</div>
        <div class="card list">
          {a.harnesses.length === 0 ? (
            <div class="sub">工作机上没有可用的 harness。</div>
          ) : (
            <>
              <select value={h} onChange={(e) => setHarness(e.currentTarget.value)} aria-label="harness 类型">
                {a.harnesses.map((x) => <option value={x} key={x}>{x}</option>)}
              </select>
              <select value={typed.trim() ? "" : selected || projects[0]?.path || ""} onChange={(e) => { setSelected(e.currentTarget.value); setTyped(""); }} aria-label="项目">
                {projects.map((p) => <option value={p.path} key={p.path}>{p.path}</option>)}
              </select>
              <input aria-label="自定义路径" placeholder="或输入绝对路径" value={typed}
                onInput={(e) => setTyped(e.currentTarget.value)} />
              <button disabled={busy || !chosenCwd || !a.reachable} onClick={() => start()}>{busy ? "启动中…" : "新建"}</button>
            </>
          )}
        </div>

        {a.harnesses.length > 1 && (
          <div class="tabs">
            {a.harnesses.map((x) => (
              <button key={x} class={x === h ? "" : "ghost"} onClick={() => setHarness(x)}>{x}</button>
            ))}
          </div>
        )}
        <div class="section-title">历史会话（{h || "—"} · {baseName(historyCwd) || "—"}）</div>
        <div class="list">
          {history.length === 0 && <div class="sub">没有历史会话</div>}
          {history.map((s) => (
            <div class="row" key={s.id}>
              <span class="grow">
                <div class="title">{s.title || s.id}</div>
                <div class="sub">{s.cwd}{s.updatedAt ? ` · ${new Date(s.updatedAt).toLocaleString()}` : ""}</div>
              </span>
              <button class="ghost" disabled={busy || !a.reachable} onClick={() => start(s.id, s.cwd)}>{busy ? "启动中…" : "续接"}</button>
            </div>
          ))}
        </div>

        <button class="danger" onClick={() => {
          if (confirm(`从这部手机移除「${a.name}」？工作机上的配对记录需要用 harelay unpair 另行删除。`)) {
            deleteAgent(a.id);
            navigate("/");
          }
        }}>移除这台工作机</button>
      </main>
    </>
  );
}
