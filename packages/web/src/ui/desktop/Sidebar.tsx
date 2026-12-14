import { WorkspaceSearch } from "../HistorySearch";
import { AllWorkspaces } from "../AllWorkspaces";
import { deleteAgent, store } from "../../app";
import type { AgentView } from "../../lib/store";
import { agentStatus } from "../parts";
import { navigate } from "../../router";
import { openMenuAt } from "./ContextMenu";
import { Icon } from "./icons";
import { SideList } from "./SideList";
import { dialog, openPairLink } from "./state";

export function Sidebar(props: { agent: AgentView; hidden?: boolean; all: boolean }) {
  const a = props.agent;
  const tab = store.openTabs.value[store.activeTab.value];
  const activeSid = tab?.kind === "session" ? tab.sid : undefined;
  const st = agentStatus(a);

  const machineMenu = (el: Element) => openMenuAt(el, [
    { label: "全部", icon: <Icon name="monitor" />, onSelect: () => navigate("/all") },
    ...Object.values(store.agents.value).map((x) => ({
      label: x.name, icon: <span class={`dot ${agentStatus(x).cls}`} />, onSelect: () => {
        store.setActiveAgent(x.id);
        if (props.all) navigate("/");
      },
    })),
    "sep",
    { label: "工作机文件库", onSelect: () => {dialog.value={kind:"library",agentId:props.all?undefined:a.id};} },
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
    {label:"工作机文件库",onSelect:()=>{dialog.value={kind:"library",agentId:a.id};}},
    {
      label: "移除这台工作机", danger: true, onSelect: () => {
        if (confirm(`从当前客户端移除「${a.name}」？工作机上的配对记录需要用 harelay unpair 另行删除。`)) deleteAgent(a.id);
      },
    },
  ], true);

  return (
    <nav class="dk-side" aria-label="侧栏" hidden={props.hidden}>
      {props.all ? <AllWorkspaces agent={a} /> : <WorkspaceSearch agent={a} key={a.id}>
        <SideList a={a} activeSid={activeSid} />
      </WorkspaceSearch>}

      <div class="dk-foot">
        <button class="dk-row dk-machine" aria-haspopup="menu" onClick={(e) => machineMenu(e.currentTarget)} title={props.all ? "切换工作机" : st.text}>
          <Icon name="monitor" />
          <span class="name">{props.all ? "全部" : a.name}</span>
          {!props.all && <span class={`dot ${st.cls}`} aria-label={st.text} />}
          <Icon name="chevron" size={12} />
        </button>
        {!props.all && <button class="dk-icon" aria-label="设置" title="设置" aria-haspopup="menu" onClick={(e) => settingsMenu(e.currentTarget)}><Icon name="gear" size={15} /></button>}
      </div>
    </nav>
  );
}
