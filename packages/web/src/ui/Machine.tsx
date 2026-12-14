import { WorkspaceSearch } from "./HistorySearch";
import { AllWorkspaces } from "./AllWorkspaces";
import { InboxLink } from "./Inbox";
import { batch } from "@preact/signals";
import { useEffect } from "preact/hooks";
import { deleteAgent, getNet, run, store } from "../app";
import { agentReady, type AgentView } from "../lib/store";
import { navigate } from "../router";
import { ActionSheet, sheet } from "./desktop/ContextMenu";
import { Dialogs } from "./desktop/dialogs/Host";
import { Icon } from "./desktop/icons";
import { SideList } from "./desktop/SideList";
import { dialog } from "./desktop/state";
import { useHomeShortcut } from "./HomeShortcut";
import { Bar, Banner, agentStatus } from "./parts";

const machinePath = (id: string) => `/m/${encodeURIComponent(id)}`;

/** Dialogs (full screen here) and the action sheet. While one is open the back button closes it, not the page. */
function Overlays(props: { a: AgentView }) {
  const open = dialog.value !== null || sheet.value !== null;
  useEffect(() => {
    if (!open) return;
    history.pushState({ modal: true }, ""); // navigate() replaces this entry, so leaving from a dialog leaves no trace
    const pop = () => batch(() => { dialog.value = null; sheet.value = null; });
    addEventListener("popstate", pop);
    return () => {
      removeEventListener("popstate", pop);
      if (history.state?.modal) history.back(); // closed by 取消 / Esc / done: drop the entry
    };
  }, [open]);
  return <><ActionSheet /><Dialogs a={props.a} key={props.a.id} /></>;
}

/** A work machine on the phone: the sidebar's grouped list at touch size, a switcher in the title, a floating new-session button. */
export function Machine(props: { agentId?: string }) {
  const shortcut = useHomeShortcut();
  const all = props.agentId === undefined;
  const a = store.agents.value[props.agentId ?? store.activeAgentId.value ?? ""];
  const ready = agentReady(a);
  useEffect(() => { if (a && !all) store.setActiveAgent(a.id); }, [a?.id, all]); // the wide layout opens the same machine
  useEffect(() => { if (ready && !all) void run(() => getNet().refresh(a.id)); }, [a?.id, ready, all]);

  if (!a) {
    return (<><Bar title={all ? "全部" : "工作机"} back="/" /><main><div class="empty">{all ? "还没有添加工作机。" : "找不到这台工作机。"}</div></main></>);
  }
  const st = agentStatus(a);
  const title = all ? "全部" : a.name;
  const agents = Object.values(store.agents.value).sort((x, y) => x.name.localeCompare(y.name));

  const switcher = () => {
    sheet.value = {
      title: "切换工作机",
      items: [
        { label: "全部", icon: <Icon name="monitor" />, onSelect: () => navigate("/all") },
        ...agents.map((x) => ({ label: x.name, icon: <span class={`dot ${agentStatus(x).cls}`} />, onSelect: () => navigate(machinePath(x.id)) })),
        "sep",
        { label: "工作机文件库", onSelect: () => {dialog.value={kind:"library",agentId:all?undefined:a.id};} },
        { label: "添加工作机", onSelect: () => navigate("/") },
      ],
    };
  };
  const more = () => {
    sheet.value = {
      title: a.name,
      items: [
        { label:"工作机文件库",onSelect:()=>{dialog.value={kind:"library",agentId:a.id};} },
        ...(shortcut.available ? [{ label: "添加到主屏幕", onSelect: shortcut.add }] : []),
        {
          label: "移除这台工作机", danger: true, onSelect: () => {
            if (!confirm(`从当前客户端移除「${a.name}」？工作机上的配对记录需要用 harelay unpair 另行删除。`)) return;
            deleteAgent(a.id);
            navigate("/");
          },
        },
      ],
    };
  };

  return (
    <div class="mb">
      <header class="bar">
        {(all || agents.length > 1) && (
          <a class="back" href="/" onClick={(e) => { e.preventDefault(); navigate("/"); }} aria-label="返回工作机列表">‹</a>
        )}
        <button class="mb-title" aria-haspopup="menu" aria-label={`${title}，切换工作机`} onClick={switcher}>
          <h1>{title}</h1>
          <Icon name="chevron" size={14} />
        </button>
        {!all && <span class={`dot ${st.cls}`} role="img" aria-label={st.text} title={st.text} />}
        <InboxLink />
        {!all && <button class="dk-icon" aria-label="更多" aria-haspopup="menu" onClick={more}>⋯</button>}
      </header>
      <Banner />
      {shortcut.help}
      <main class="mb-main">
        {!all && st.cls !== "on" && <div class="sub">{st.text}</div>}
        {all ? <AllWorkspaces agent={a} touch /> : <WorkspaceSearch agent={a} key={a.id} touch>
          <SideList a={a} touch />
        </WorkspaceSearch>}
      </main>
      <button class="mb-fab" onClick={() => { dialog.value = { kind: "new" }; }}><Icon name="plus" size={16} />新建会话</button>
      <Overlays a={a} />
    </div>
  );
}
