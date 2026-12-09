import { useEffect, useState } from "preact/hooks";
import type { Bot } from "@harelay/protocol";
import { deleteAgent, getNet, run, store } from "../../app";
import { filterSessions, groupSessions, relativeTime, type Group } from "../../lib/desktop";
import { sessionKey, sessionTitle, type AgentView, type SessionView } from "../../lib/store";
import { agentStatus } from "../parts";
import { openMenu, openMenuAt } from "./ContextMenu";
import { BotAvatar, HarnessGlyph, Icon, StatusIcon } from "./icons";
import { agentSessions, dialog, kbd, openPairLink, openSession } from "./state";

const IDLE_KEY = "harelay.dk.idleCollapsed";
export const BOT_DELETE = (name: string) => `删除 Bot「${name}」？会归档它的主聊天和家目录里的会话（家目录里的文件保留）。`;

function Section(props: { title: string; count?: number; tone?: string; onAdd?: () => void; addLabel?: string; collapsed?: boolean; onToggle?: () => void }) {
  return (
    <div class={`dk-sec ${props.tone ?? ""}`}>
      {props.onToggle ? (
        <button class="dk-sec-t" aria-expanded={!props.collapsed} onClick={props.onToggle}>
          {props.title}{props.count !== undefined && <span class="n">{props.count}</span>}
          <span class={`dk-caret ${props.collapsed ? "shut" : ""}`}><Icon name="chevron" size={12} /></span>
        </button>
      ) : (
        <span class="dk-sec-t">{props.title}{props.count !== undefined && <span class="n">{props.count}</span>}</span>
      )}
      {props.onAdd && <button class="dk-icon sm" aria-label={props.addLabel} title={props.addLabel} onClick={props.onAdd}><Icon name="plus" size={13} /></button>}
    </div>
  );
}

function SessionRow(props: { a: AgentView; s: SessionView; active: boolean }) {
  const { a, s } = props;
  const bot = a.bots.find((b) => b.id === s.botId);
  const project = s.projectId ? a.projects.find((p) => p.id === s.projectId)?.name ?? "已移除的项目" : undefined;
  const title = sessionTitle(s);
  const net = getNet();
  const rename = () => {
    dialog.value = { kind: "text", title: "重命名会话", label: "标题", value: title, maxLength: 80, onSubmit: (v) => net.updateSession(a.id, s.sid, { title: v.trim() }) };
  };
  return (
    <button
      class={`dk-row dk-srow ${props.active ? "on" : ""}`}
      onClick={(e) => openSession(a.id, s.sid, e.metaKey || e.ctrlKey)}
      onAuxClick={(e) => { if (e.button === 1) { e.preventDefault(); openSession(a.id, s.sid, true); } }}
      onContextMenu={(e) => openMenu(e, [
        { label: "在新标签打开", onSelect: () => openSession(a.id, s.sid, true) },
        { label: "改名", onSelect: rename },
        "sep",
        { label: "归档", danger: true, onSelect: () => void run(() => net.updateSession(a.id, s.sid, { archived: true })) }, // its tab is pruned with the new index
      ])}
      title={`${title}${project ? ` · ${project}` : ""}`}
    >
      {bot ? <BotAvatar bot={bot} /> : <HarnessGlyph harness={s.harness} />}
      <span class="name">{title}{project && <span class="meta"> · {project}</span>}</span>
      <span class="time">{relativeTime(s.updatedAt)}</span>
      <StatusIcon state={s.state} waking={!!store.waking.value[sessionKey(s.agentId, s.sid)]} />
    </button>
  );
}

export function Sidebar(props: { agent: AgentView; hidden?: boolean }) {
  const a = props.agent;
  const net = getNet();
  const [idleShut, setIdleShut] = useState(() => localStorage.getItem(IDLE_KEY) === "1");
  const [, tick] = useState(0);
  useEffect(() => { const t = setInterval(() => tick((n) => n + 1), 60_000); return () => clearInterval(t); }, []); // relative times

  // a filter on a project removed elsewhere would hide every session
  const filter = a.projects.some((p) => p.id === store.projectFilter.value) ? store.projectFilter.value : null;
  useEffect(() => { if (!filter && store.projectFilter.value) store.projectFilter.value = null; }, [filter]);
  const all = agentSessions(a);
  const groups = groupSessions(filterSessions(all, { projectId: filter, search: store.search.value, projects: a.projects, bots: a.bots }));
  const tab = store.openTabs.value[store.activeTab.value];
  const activeSid = tab?.kind === "session" ? tab.sid : undefined;
  const st = agentStatus(a);

  const toggleIdle = () => { setIdleShut(!idleShut); localStorage.setItem(IDLE_KEY, idleShut ? "0" : "1"); };
  const openBot = async (b: Bot) => {
    const sid = await run(() => net.openBot(a.id, b.id));
    if (sid) openSession(a.id, sid);
  };
  const projectMenu = (e: MouseEvent, p: AgentView["projects"][number]) => {
    const edit = () => { dialog.value = { kind: "text", title: "编辑项目", label: "名称", value: p.name, color: p.color, maxLength: 60, onSubmit: (name, color) => net.updateProject(a.id, p.id, { name: name.trim(), color }) }; };
    openMenu(e, [
      { label: "改名", onSelect: edit },
      { label: "改颜色", onSelect: edit },
      "sep",
      {
        label: "移除", danger: true, onSelect: () => {
          if (!confirm(`移除项目「${p.name}」？只删除记录，不动目录里的文件。`)) return;
          if (store.projectFilter.value === p.id) store.projectFilter.value = null;
          void run(() => net.removeProject(a.id, p.id));
        },
      },
    ]);
  };
  const botMenu = (e: MouseEvent, b: Bot) => openMenu(e, [
    { label: "编辑", onSelect: () => { dialog.value = { kind: "bot", bot: b }; } },
    "sep",
    {
      label: "删除", danger: true, onSelect: () => {
        if (confirm(BOT_DELETE(b.name))) void run(() => net.removeBot(a.id, b.id));
      },
    },
  ]);
  const machineMenu = (el: Element) => openMenuAt(el, [
    ...Object.values(store.agents.value).map((x) => ({
      label: x.name, icon: <span class={`dot ${agentStatus(x).cls}`} />, onSelect: () => store.setActiveAgent(x.id),
    })),
    "sep",
    {
      label: "配对新电脑…", onSelect: () => {
        dialog.value = {
          kind: "text", title: "配对新电脑", label: "配对链接", value: "", placeholder: "http://…/pair#…",
          onSubmit: async (v) => { if (!openPairLink(v)) throw new Error("这不是有效的配对链接"); },
        };
      },
    },
  ], true);
  const settingsMenu = (el: Element) => openMenuAt(el, [
    {
      label: "移除这台电脑", danger: true, onSelect: () => {
        if (confirm(`从这个浏览器移除「${a.name}」？电脑上的配对记录需要用 harelay unpair 另行删除。`)) deleteAgent(a.id);
      },
    },
  ], true);

  const GROUPS: [Group, string, string][] = [["needs", "需要你", "needs"], ["running", "运行中", "running"], ["idle", "空闲", ""]];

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
        <Section title="项目" onAdd={() => { dialog.value = { kind: "project" }; }} addLabel="添加项目" />
        {a.projects.length === 0 && <div class="dk-hint">添加项目后可按项目筛选会话</div>}
        {a.projects.map((p) => (
          <button key={p.id} class={`dk-row ${filter === p.id ? "on" : ""}`} aria-pressed={filter === p.id}
            onClick={() => { store.projectFilter.value = filter === p.id ? null : p.id; }}
            onContextMenu={(e) => projectMenu(e, p)} title={p.path}>
            <span class="dk-pdot" style={{ background: p.color }} />
            <span class="name">{p.name}</span>
            {p.branch && <span class="meta mono">{p.branch}</span>}
          </button>
        ))}

        <Section title="Bots" onAdd={() => { dialog.value = { kind: "bot" }; }} addLabel="新建 Bot" />
        {a.bots.length === 0 && <div class="dk-hint">Bot 是带人设的常驻助手</div>}
        {a.bots.map((b) => {
          const alert = all.some((s) => s.botId === b.id && s.state === "waiting_approval");
          const main = activeSid !== undefined && activeSid === b.mainSessionId;
          return (
            <button key={b.id} class={`dk-row ${main ? "on" : ""}`} onClick={() => void openBot(b)} onContextMenu={(e) => botMenu(e, b)}
              aria-label={`${b.name}${alert ? "（有待审批）" : ""}`}>
              <BotAvatar bot={b} alert={alert} />
              <span class="name">{b.name}</span>
              <span class="meta">{b.harness}</span>
            </button>
          );
        })}

        {GROUPS.map(([g, title, tone]) => {
          const list = groups[g];
          if (g !== "idle" && list.length === 0) return null;
          const shut = g === "idle" && idleShut;
          return (
            <div key={g} role="group" aria-label={title}>
              <Section title={title} count={list.length} tone={tone} collapsed={shut} onToggle={g === "idle" ? toggleIdle : undefined} />
              {!shut && list.map((s) => <SessionRow key={s.sid} a={a} s={s} active={activeSid === s.sid} />)}
              {!shut && g === "idle" && list.length === 0 && (
                <div class="dk-hint">{store.search.value || filter ? "没有匹配的会话" : "还没有会话"}</div>
              )}
            </div>
          );
        })}
      </div>

      <div class="dk-foot">
        <button class="dk-row dk-machine" aria-haspopup="menu" onClick={(e) => machineMenu(e.currentTarget)} title={st.text}>
          <Icon name="monitor" />
          <span class="name">{a.name}</span>
          <span class={`dot ${st.cls}`} aria-label={st.text} />
          <Icon name="chevron" size={12} />
        </button>
        <button class="dk-icon" aria-label="设置" title="设置" aria-haspopup="menu" onClick={(e) => settingsMenu(e.currentTarget)}><Icon name="gear" size={15} /></button>
      </div>
    </nav>
  );
}
