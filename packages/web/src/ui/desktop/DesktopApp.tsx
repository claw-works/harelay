import { effect } from "@preact/signals";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { store } from "../../app";
import { rootKey, shortcut, tabKey, workspaceRoot } from "../../lib/desktop";
import { Banner } from "../parts";
import { ContextMenu } from "./ContextMenu";
import { EmptyPane, SessionPane } from "./SessionPane";
import { Sidebar } from "./Sidebar";
import { TabBar } from "./TabBar";
import { IS_MAC, agentSessions, dialog, listedSession, openPairLink } from "./state";
import { DiffPane } from "./workspace/DiffPane";
import { FilePane } from "./workspace/FilePane";
import { Panel } from "./workspace/Panel";
import { closeTabSafely, pruneDrafts, rightOpen, rightWidth, setRightOpen } from "./workspace/state";
import { BotEditor } from "./dialogs/BotEditor";
import { NewSession } from "./dialogs/NewSession";
import { ProjectAdd } from "./dialogs/ProjectAdd";
import { Rename } from "./dialogs/Rename";
import type { AgentView } from "../../lib/store";

const SIDE_KEY = "harelay.sidebar";

function Dialogs(props: { a: AgentView }) {
  const d = dialog.value;
  const close = () => { dialog.value = null; };
  if (!d) return null;
  if (d.kind === "new") return <NewSession a={props.a} target={d.target} onClose={close} />;
  if (d.kind === "project") return <ProjectAdd a={props.a} onClose={close} />;
  if (d.kind === "bot") return <BotEditor a={props.a} bot={d.bot} onClose={close} key={d.bot?.id} />;
  return <Rename req={d} onClose={close} />;
}

function NoComputer() {
  const [link, setLink] = useState("");
  const [bad, setBad] = useState(false);
  return (
    <div class="dk-none">
      <div class="dk-none-card">
        <h1>harelay</h1>
        <p>还没有添加工作机。工作机就是运行 Claude Code / Codex 的那台机器：在它上面运行 <span class="mono">harelay pair</span>，再把它给出的链接粘贴到这里。</p>
        <form class="dk-inline" onSubmit={(e) => { e.preventDefault(); setBad(!openPairLink(link)); }}>
          <input aria-label="配对链接" value={link} onInput={(e) => { setLink(e.currentTarget.value); setBad(false); }} placeholder="http://…/pair#…" />
          <button class="dk-btn" disabled={!link.trim()}>打开</button>
        </form>
        {bad && <div class="dk-err" role="alert">这不是有效的配对链接</div>}
      </div>
    </div>
  );
}

/** Three columns: sidebar, tabs (sessions, files, diffs), and the workspace pane. */
export function DesktopApp() {
  const agentId = store.activeAgentId.value;
  const a = agentId ? store.agents.value[agentId] : undefined;
  const right = rightOpen.value;
  const [side, setSide] = useState(() => localStorage.getItem(SIDE_KEY) !== "0");
  const showSide = (on: boolean) => { setSide(on); localStorage.setItem(SIDE_KEY, on ? "1" : "0"); };

  // the right column's width is set here, not in the render: dragging it must not re-render the app
  const el = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => effect(() => { el.current?.style.setProperty("--dk-right", rightOpen.value ? `${rightWidth.value}px` : "0px"); }), [!!a]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target;
      const editable = t instanceof HTMLElement && (t.isContentEditable || t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement);
      const sc = shortcut(e, IS_MAC && editable);
      if (!sc || dialog.value) return;
      e.preventDefault();
      if (sc === "search") { showSide(true); setTimeout(() => document.getElementById("dk-search")?.focus()); } // after the sidebar shows
      else if (sc === "new") dialog.value = { kind: "new" };
      else if (sc === "close") closeTabSafely(store.activeTab.value);
      else store.activateTab(sc.tab);
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, []);

  // tabs of sessions archived (here or elsewhere) or gone close once the agent's own index says so
  // file and diff tabs close once their project or bot is gone
  useEffect(() => {
    if (a?.confirmed) {
      const roots = new Set([...a.projects.map((p) => rootKey({ project: p.id })), ...a.bots.map((b) => rootKey({ bot: b.id }))]);
      store.pruneTabs(a.id, new Set(agentSessions(a).map((s) => s.sid)), roots);
      pruneDrafts(a.id, new Set((store.tabsByAgent.peek()[a.id]?.tabs ?? []).map(tabKey)));
    }
  }, [a?.confirmed, a?.live, a?.projects, a?.bots]);

  if (!a) return <div class="dk dk-solo"><NoComputer /><Banner /></div>;
  const tab = store.openTabs.value[store.activeTab.value];
  const session = right && tab?.kind === "session" ? listedSession(tab.agentId, tab.sid) : undefined;
  const root = right ? workspaceRoot({ projectFilter: store.projectFilter.value, tab, session }) : null;

  return (
    <div class="dk" ref={el} style={{ "--dk-side": side ? "260px" : "0px" }}>
      <Sidebar agent={a} hidden={!side} />
      <main class="dk-main">
        <TabBar side={side} onToggleSide={() => showSide(!side)} right={right} onToggleRight={() => setRightOpen(!right)} />
        {!tab ? <EmptyPane agent={a} />
          : tab.kind === "session" ? <SessionPane key={tabKey(tab)} agentId={tab.agentId} sid={tab.sid} />
          : tab.kind === "file" ? <FilePane key={tabKey(tab)} agentId={tab.agentId} root={tab.root} path={tab.path} />
          : <DiffPane key={tabKey(tab)} agentId={tab.agentId} root={tab.root} path={tab.path} />}
      </main>
      <aside class="dk-right" aria-label="右栏" hidden={!right}>
        {right && <Panel a={a} root={root} />}
      </aside>
      <ContextMenu />
      <Dialogs a={a} key={a.id} />
      <Banner />
    </div>
  );
}
