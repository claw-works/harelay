import { InboxLink } from "../Inbox";
import { deleteAgent, store } from "../../app";
import type { AgentView } from "../../lib/store";
import { agentStatus } from "../parts";
import { openMenuAt } from "./ContextMenu";
import { Icon } from "./icons";
import { SideList } from "./SideList";
import { dialog, kbd, openPairLink } from "./state";

export function Sidebar(props: { agent: AgentView; hidden?: boolean }) {
  const a = props.agent;
  const tab = store.openTabs.value[store.activeTab.value];
  const activeSid = tab?.kind === "session" ? tab.sid : undefined;
  const st = agentStatus(a);

  const machineMenu = (el: Element) => openMenuAt(el, [
    ...Object.values(store.agents.value).map((x) => ({
      label: x.name, icon: <span class={`dot ${agentStatus(x).cls}`} />, onSelect: () => store.setActiveAgent(x.id),
    })),
    "sep",
    {
      label: "配对新工作机…", onSelect: () => {
        dialog.value = {
          kind: "text", title: "配对新工作机", label: "配对链接", value: "", placeholder: "http://…/pair#…",
          onSubmit: async (v) => { if (!openPairLink(v)) throw new Error("这不是有效的配对链接"); },
        };
      },
    },
  ], true);
  const settingsMenu = (el: Element) => openMenuAt(el, [
    {
      label: "移除这台工作机", danger: true, onSelect: () => {
        if (confirm(`从当前客户端移除「${a.name}」？工作机上的配对记录需要用 harelay unpair 另行删除。`)) deleteAgent(a.id);
      },
    },
  ], true);

  return (
    <nav class="dk-side" aria-label="侧栏" hidden={props.hidden}>
      <label class="dk-search">
        <Icon name="search" />
        <input id="dk-search" type="search" placeholder="搜索会话、项目、Bot" aria-label="搜索"
          value={store.search.value} onInput={(e) => { store.search.value = e.currentTarget.value; }}
          onKeyDown={(e) => { if (e.key === "Escape") { store.search.value = ""; e.currentTarget.blur(); } }} />
        <kbd>{kbd("K")}</kbd>
      </label>

      <div class="dk-side-scroll">
        <SideList a={a} activeSid={activeSid} />
      </div>

      <div class="dk-foot">
        <button class="dk-row dk-machine" aria-haspopup="menu" onClick={(e) => machineMenu(e.currentTarget)} title={st.text}>
          <Icon name="monitor" />
          <span class="name">{a.name}</span>
          <span class={`dot ${st.cls}`} aria-label={st.text} />
          <Icon name="chevron" size={12} />
        </button>
        <InboxLink />
        <button class="dk-icon" aria-label="设置" title="设置" aria-haspopup="menu" onClick={(e) => settingsMenu(e.currentTarget)}><Icon name="gear" size={15} /></button>
      </div>
    </nav>
  );
}
