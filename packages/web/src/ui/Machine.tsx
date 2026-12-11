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
  return <><ActionSheet /><Dialogs a={props.a} /></>;
}

/** A work machine on the phone: the sidebar's grouped list at touch size, a switcher in the title, a floating new-session button. */
export function Machine(props: { agentId: string }) {
  const shortcut = useHomeShortcut();
  const a = store.agents.value[props.agentId];
  const ready = agentReady(a);
  useEffect(() => { if (a) store.setActiveAgent(a.id); }, [a?.id]); // the wide layout opens the same machine
  useEffect(() => { if (ready) void run(() => getNet().refresh(props.agentId)); }, [props.agentId, ready]);

  if (!a) {
    return (<><Bar title="工作机" back="/" /><main><div class="empty">找不到这台工作机。</div></main></>);
  }
  const st = agentStatus(a);
  const agents = Object.values(store.agents.value).sort((x, y) => x.name.localeCompare(y.name));

  const switcher = () => {
    sheet.value = {
      title: "切换工作机",
      items: [
        ...agents.map((x) => ({ label: x.name, icon: <span class={`dot ${agentStatus(x).cls}`} />, onSelect: () => navigate(machinePath(x.id)) })),
        "sep",
        { label: "添加工作机", onSelect: () => navigate("/") },
      ],
    };
  };
  const more = () => {
    sheet.value = {
      title: a.name,
      items: [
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
        {agents.length > 1 && (
          <a class="back" href="/" onClick={(e) => { e.preventDefault(); navigate("/"); }} aria-label="返回工作机列表">‹</a>
        )}
        <button class="mb-title" aria-haspopup="menu" aria-label={`${a.name}，切换工作机`} onClick={switcher}>
          <h1>{a.name}</h1>
          <Icon name="chevron" size={14} />
        </button>
        <span class={`dot ${st.cls}`} role="img" aria-label={st.text} title={st.text} />
        <InboxLink />
        <button class="dk-icon" aria-label="更多" aria-haspopup="menu" onClick={more}>⋯</button>
      </header>
      <Banner />
      {shortcut.help}
      <main class="mb-main">
        {st.cls !== "on" && <div class="sub">{st.text}</div>}
        <label class="dk-search">
          <Icon name="search" />
          <input type="search" placeholder="搜索会话、项目、Bot" aria-label="搜索"
            value={store.search.value} onInput={(e) => { store.search.value = e.currentTarget.value; }} />
        </label>
        <SideList a={a} touch />
      </main>
      <button class="mb-fab" onClick={() => { dialog.value = { kind: "new" }; }}><Icon name="plus" size={16} />新建会话</button>
      <Overlays a={a} key={a.id} />
    </div>
  );
}
