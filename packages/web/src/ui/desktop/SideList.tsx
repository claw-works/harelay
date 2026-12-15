import { GroupSection } from "../Groups";
import { Section, WorkspaceSection } from "../Section";
import { useEffect, useState } from "preact/hooks";
import type { Bot, Project } from "@harelay/protocol";
import { getNet, run, store } from "../../app";
import { openProjectFiles } from "../../router";
import { libraryNames, filterSessions, relativeTime, sideGroups } from "../../lib/desktop";
import { agentReady, baseName, sessionKey, sessionTitle, type AgentView, type SessionView } from "../../lib/store";
import { Automations } from "../Automations";
import { activityLabel, botActivities, type Activity } from "../../lib/activity";
import { ActivityDot, SessionDot } from "../ActivityDot";
import { agentStatus } from "../parts";
import { menuOn, More, type MenuItem } from "./ContextMenu";
import { BotAvatar, HarnessIcon, Icon } from "./icons";
import { openLibrary } from "../library/navigation";
import { agentSessions, dialog, listedSession, openSession } from "./state";

/** Collapsed project ids (and OTHER), so a fresh project starts open. */
const SHUT_KEY = "harelay.dk.collapsed";
const OTHER = "_other";
function loadShut(): Set<string> {
  try { const v = JSON.parse(localStorage.getItem(SHUT_KEY) ?? "[]"); return new Set(Array.isArray(v) ? v.filter((x) => typeof x === "string") : []); } catch { return new Set(); }
}
export const BOT_DELETE = (name: string) => `删除 Bot「${name}」？会归档它的主聊天和家目录里的会话（家目录里的文件保留）。`;

// The menus, shared by both layouts: a context menu on the desktop, an action sheet on the phone.
function sessionMenu(a: AgentView, s: SessionView, touch: boolean): MenuItem[] {
  const net = getNet();
  const rename = () => {
    dialog.value = { kind: "text", title: "重命名会话", label: "标题", value: sessionTitle(s), maxLength: 80, onSubmit: (v) => net.updateSession(a.id, s.sid, { title: v.trim() }) };
  };
  return [
    ...(touch ? [] : [{ label: "在新标签打开", onSelect: () => openSession(a.id, s.sid, true) }]), // the phone has no tabs
    { label: "改名", onSelect: rename },
    "sep",
    { label: "归档", danger: true, onSelect: () => void run(() => net.updateSession(a.id, s.sid, { archived: true })) }, // its tab is pruned with the new index
  ];
}
function projectMenu(a: AgentView, p: Project, touch: boolean): MenuItem[] {
  const net = getNet();
  const edit = () => { dialog.value = { kind: "text", title: "编辑项目", label: "名称", value: p.name, color: p.color, maxLength: 60, onSubmit: (name, color) => net.updateProject(a.id, p.id, { name: name.trim(), color }) }; };
  return [
    { label: "新建会话", onSelect: () => { dialog.value = { kind: "new", target: `p:${p.id}` }; } },
    ...(touch ? [{ label: "项目文件", onSelect: () => openProjectFiles(a.id, { project: p.id }) }] : []),
    { label: "项目产出", onSelect: () => { dialog.value = { kind: "library", agentId: a.id, project: p.id }; } },
    { label: "续接外部会话", onSelect: () => { dialog.value = { kind: "resume", agentId: a.id, project: p }; } },
    "sep",
    { label: "改名", onSelect: edit },
    { label: "改颜色", onSelect: edit },
    "sep",
    {
      label: "移除", danger: true, onSelect: () => {
        if (!confirm(`移除项目「${p.name}」？只删除记录，不动目录里的文件。`)) return;
        void run(() => net.removeProject(a.id, p.id));
      },
    },
  ];
}
function botMenu(a: AgentView, b: Bot): MenuItem[] {
  return [
    { label: "Bot 文件", onSelect: () => openProjectFiles(a.id, { bot: b.id }) },
    { label: "在家目录新建会话", onSelect: () => { dialog.value = { kind: "new", agentId: a.id, target: `b:${b.id}` }; } },
    { label: "编辑", onSelect: () => { dialog.value = { kind: "bot", agentId: a.id, bot: b }; } },
    "sep",
    {
      label: "删除", danger: true, onSelect: () => {
        if (confirm(BOT_DELETE(b.name))) void run(() => getNet().removeBot(a.id, b.id));
      },
    },
  ];
}

/** `inProject`: listed under its project, which then need not be repeated. */
export function SessionRow(props: { a: AgentView; s: SessionView; active: boolean; inProject?: boolean; showAgent?: boolean; touch: boolean }) {
  const { a, s, touch } = props;
  const bot = a.bots.find((b) => b.id === s.botId);
  const title = sessionTitle(s);
  // a bot home's directory name is an opaque id
  const where = s.projectId ? a.projects.find((p) => p.id === s.projectId)?.name ?? "已移除的项目" : bot ? undefined : baseName(s.cwd);
  const project = props.inProject || where === title ? undefined : where;
  const items = () => sessionMenu(a, s, touch);
  const row = (
    <button
      class={`dk-row dk-srow ${props.showAgent ? "with-source" : ""} ${props.inProject ? "sub" : ""} ${props.active ? "on" : ""}`}
      onClick={(e) => openSession(a.id, s.sid, e.metaKey || e.ctrlKey)}
      onAuxClick={(e) => { if (e.button === 1) { e.preventDefault(); openSession(a.id, s.sid, true); } }}
      {...menuOn(touch, title, items)}
      title={`${title}${where ? ` · ${where}` : ""}\n${s.cwd}`}
    >
      <HarnessIcon harness={s.harness} />
      <span class="name">{title}{props.showAgent
        ? <Source agent={a} detail={project} />
        : project && <span class="meta"> · {project}</span>}</span>
      <span class="time">{relativeTime(s.updatedAt)}</span>
      <SessionDot session={s} />
    </button>
  );
  return touch ? <div class="dk-prow">{row}<More title={title} items={items} touch /></div> : row;
}

function Source({ agent, detail }: { agent: AgentView; detail?: string }) {
  return <small class="meta source">{agent.name}{!agentReady(agent) && ` · ${agentStatus(agent).text}`}{detail && ` · ${detail}`}</small>;
}

export function BotRow(props: { a: AgentView; bot: Bot; active: boolean; activity?: Activity; touch: boolean; showAgent?: boolean }) {
  const { a, bot: b, touch } = props;
  const items = () => botMenu(a, b);
  const offline = !agentReady(a);
  const state = offline ? "offline" : props.activity ?? "idle";
  const cachedChat = offline && b.mainSessionId ? listedSession(a.id, b.mainSessionId) : undefined;
  const open = async () => {
    const sid = cachedChat?.sid ?? await run(() => getNet().openBot(a.id, b.id));
    if (sid) openSession(a.id, sid);
  };
  const row = (
    <button class={`dk-row ${props.showAgent ? "with-source" : ""} ${props.active ? "on" : ""}`}
      disabled={offline && !cachedChat} onClick={() => void open()} {...menuOn(touch, b.name, items)}
      aria-label={`${b.name}${props.showAgent ? ` · ${a.name}` : ""} · ${activityLabel[state]}`}>
      <BotAvatar bot={b} />
      <span class="name">{b.name}{props.showAgent && <Source agent={a} detail={b.harness} />}</span>
      {!props.showAgent && <span class="meta">{b.harness}</span>}
      <ActivityDot state={state} />
    </button>
  );
  return <div class="dk-prow">{row}<More title={b.name} items={items} touch={touch} /></div>;
}

export function useRelativeTimes() {
  const [, tick] = useState(0);
  useEffect(() => { const t = setInterval(() => tick(n => n + 1), 60_000); return () => clearInterval(t); }, []);
}

export function LibrarySection({ agents, query }: { agents: AgentView[]; query: string }) {
  const current = agents.find(a => a.id === store.activeAgentId.value) ?? agents[0];
  const rows = (["upload","output"] as const).filter(category => current &&
    (!query || ("文件库 " + libraryNames[category] + " " + current.name).toLowerCase().includes(query)));
  const active = store.openTabs.value[store.activeTab.value];
  return <WorkspaceSection name="library" query={query} count={rows.length}>
    {rows.map(category => <button type="button" key={category}
      class={`dk-row ${active?.kind === "library" && active.agentId === current.id && active.category === category ? "on" : ""}`}
      onClick={() => openLibrary(current.id,category)}>
      <Icon name={category === "upload" ? "folder" : "file"} /><span class="name">{libraryNames[category]}</span>
    </button>)}
    {!rows.length && <div class="dk-hint">没有匹配的文件库</div>}
  </WorkspaceSection>;
}

/** A single machine keeps its project and activity groups inside the sessions section. */
export function SideList(props: { a: AgentView; activeSid?: string; touch?: boolean }) {
  const { a, activeSid } = props;
  const touch = !!props.touch;
  const [shut, setShut] = useState(loadShut);
  useRelativeTimes();

  const sessions = agentSessions(a);
  const activities = botActivities(sessions, store.waking.value);
  const all = sessions.filter(s => !s.automation);
  const query = store.search.value.trim().toLowerCase();
  const searching = !!query;
  const shown = filterSessions(all, { search: store.search.value, projects: a.projects, bots: a.bots });
  const groups = sideGroups(shown, a.projects, a.bots);
  const sessionCount = [groups.needs, groups.running, groups.other, ...Object.values(groups.byProject)]
    .reduce((total, rows) => total + rows.length, 0);
  const projects = searching ? a.projects.filter(p => p.name.toLowerCase().includes(query) || groups.byProject[p.id]?.length) : a.projects;
  const bots = searching ? a.bots.filter(b => b.name.toLowerCase().includes(query) || shown.some(s => s.sid === b.mainSessionId)) : a.bots;
  const isShut = (id: string) => !searching && shut.has(id); // a search shows every match

  const toggle = (id: string) => {
    const n = new Set(shut);
    if (!n.delete(id)) n.add(id);
    setShut(n);
    localStorage.setItem(SHUT_KEY, JSON.stringify([...n]));
  };
  const row = (s: SessionView, inProject?: boolean) => <SessionRow key={s.sid} a={a} s={s} inProject={inProject} active={activeSid === s.sid} touch={touch} />;

  return (
    <>
      <WorkspaceSection name="sessions" query={query} count={sessionCount}>
        {([["needs", "待审批"], ["running", "运行中"]] as const).map(([g, title]) => groups[g].length > 0 && (
          <div key={g} role="group" aria-label={title}>
            <Section title={title} count={groups[g].length} tone={g} />
            {groups[g].map((s) => row(s))}
          </div>
        ))}

        {(!searching || projects.length > 0) && <Section title="项目" onAdd={() => { dialog.value = { kind: "project" }; }} addLabel="添加项目" />}
        {!searching && a.projects.length === 0 && <div class="dk-hint">添加项目后，它的会话会列在它下面</div>}
        {projects.map((p) => {
          const list = groups.byProject[p.id] ?? [];
          const closed = isShut(p.id);
          const alert = all.some((s) => s.projectId === p.id && s.state === "waiting_approval");
          const items = () => projectMenu(a, p, touch);
          return (
            <div key={p.id} role="group" aria-label={p.name}>
              <div class="dk-prow">
                <button class="dk-row" aria-expanded={!closed} onClick={() => toggle(p.id)} {...menuOn(touch, p.name, items)} title={p.path}>
                  <span class={`dk-caret lead ${closed ? "shut" : ""}`}><Icon name="chevron" size={12} /></span>
                  <span class="dk-pdot" style={{ background: p.color }} />
                  <span class="name">{p.name}</span>
                  {alert && <span class="dot bad" aria-label="有待审批" />}
                  {closed && list.length > 0 && <span class="meta">{list.length}</span>}
                  {p.branch && <span class="meta mono">{p.branch}</span>}
                </button>
                <More title={p.name} items={items} touch={touch} />
              </div>
              {!closed && list.map((s) => row(s, true))}
            </div>
          );
        })}
        {groups.other.length > 0 && (
          <div role="group" aria-label="其它目录">
            <Section title="其它目录" count={groups.other.length} collapsed={isShut(OTHER)} onToggle={() => toggle(OTHER)} />
            {!isShut(OTHER) && groups.other.map((s) => row(s))}
          </div>
        )}
        {searching && !sessionCount && !projects.length && <div class="dk-hint">没有匹配的会话或项目</div>}
      </WorkspaceSection>

      <WorkspaceSection name="bots" query={query} count={bots.length} addLabel="新建 Bot" onAdd={() => { dialog.value = { kind: "bot" }; }}>
        {!bots.length && <div class="dk-hint">{searching ? "没有匹配的 Bot" : "Bot 是带人设的常驻助手"}</div>}
        {bots.map((b) => {
          const main = activeSid !== undefined && activeSid === b.mainSessionId;
          return <BotRow key={b.id} a={a} bot={b} activity={activities.get(sessionKey(a.id, b.id))} active={main} touch={touch} />;
        })}
      </WorkspaceSection>

      <Automations agents={[a]} query={query} touch={touch} />
      <GroupSection agents={[a]} query={query}/>
      <LibrarySection agents={[a]} query={query} />
    </>
  );
}
