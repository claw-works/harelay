import { useEffect, useState } from "preact/hooks";
import type { Bot, Project } from "@harelay/protocol";
import { getNet, run, store } from "../../app";
import { filterSessions, relativeTime, sideGroups } from "../../lib/desktop";
import { longPress } from "../../lib/mobile";
import { agentReady, baseName, sessionKey, sessionTitle, type AgentView, type SessionView } from "../../lib/store";
import { agentStatus } from "../parts";
import { openMenu, openMenuAt, sheet, type MenuItem } from "./ContextMenu";
import { BotAvatar, HarnessIcon, Icon, StatusIcon } from "./icons";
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
function projectMenu(a: AgentView, p: Project): MenuItem[] {
  const net = getNet();
  const edit = () => { dialog.value = { kind: "text", title: "编辑项目", label: "名称", value: p.name, color: p.color, maxLength: 60, onSubmit: (name, color) => net.updateProject(a.id, p.id, { name: name.trim(), color }) }; };
  return [
    { label: "新建会话", onSelect: () => { dialog.value = { kind: "new", target: `p:${p.id}` }; } },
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

// One press at a time, so one tracker serves every row (and survives the row re-rendering mid-press).
let onLong: (() => void) | undefined;
const press = longPress(() => onLong?.());

/** How a row opens its menu: right click on the desktop; long press (or right click) as a sheet on a touch screen. */
function menuOn(touch: boolean, title: string, items: () => MenuItem[]) {
  if (!touch) return { onContextMenu: (e: MouseEvent) => openMenu(e, items()) };
  const show = () => { sheet.value = { title, items: items() }; };
  return {
    onContextMenu: (e: MouseEvent) => { e.preventDefault(); show(); },
    onPointerDown: (e: PointerEvent) => { if (e.pointerType !== "mouse") { onLong = show; press.down(e.clientX, e.clientY); } },
    onPointerMove: (e: PointerEvent) => press.move(e.clientX, e.clientY),
    onPointerUp: press.cancel,
    onPointerCancel: press.cancel,
    onClickCapture: (e: MouseEvent) => { if (press.takeFired()) { e.preventDefault(); e.stopPropagation(); } },
  };
}

function More(props: { title: string; items: () => MenuItem[]; touch: boolean }) {
  return (
    <button class="dk-icon dk-more" aria-label={`${props.title} 的操作`} aria-haspopup="menu"
      onClick={(e) => {
        const items = props.items();
        if (props.touch) sheet.value = { title: props.title, items };
        else openMenuAt(e.currentTarget, items);
      }}>⋯</button>
  );
}

export function Section(props: { title: string; count?: number; tone?: string; onAdd?: () => void; addLabel?: string; collapsed?: boolean; onToggle?: () => void }) {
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
      <StatusIcon state={s.state} waking={!!store.waking.value[sessionKey(s.agentId, s.sid)]} />
    </button>
  );
  return touch ? <div class="dk-prow">{row}<More title={title} items={items} touch /></div> : row;
}

function Source({ agent, detail }: { agent: AgentView; detail?: string }) {
  return <small class="meta source">{agent.name}{!agentReady(agent) && ` · ${agentStatus(agent).text}`}{detail && ` · ${detail}`}</small>;
}

export function BotRow(props: { a: AgentView; bot: Bot; active: boolean; alert: boolean; touch: boolean; showAgent?: boolean }) {
  const { a, bot: b, touch, alert } = props;
  const items = () => botMenu(a, b);
  const offline = !agentReady(a);
  const cachedChat = offline && b.mainSessionId ? listedSession(a.id, b.mainSessionId) : undefined;
  const open = async () => {
    const sid = cachedChat?.sid ?? await run(() => getNet().openBot(a.id, b.id));
    if (sid) openSession(a.id, sid);
  };
  const row = (
    <button class={`dk-row ${props.showAgent ? "with-source" : ""} ${props.active ? "on" : ""}`}
      disabled={offline && !cachedChat} onClick={() => void open()} {...menuOn(touch, b.name, items)}
      aria-label={`${b.name}${props.showAgent ? ` · ${a.name}` : ""}${alert ? "（有待审批）" : ""}`}>
      <BotAvatar bot={b} alert={alert} />
      <span class="name">{b.name}{props.showAgent && <Source agent={a} detail={b.harness} />}</span>
      {!props.showAgent && <span class="meta">{b.harness}</span>}
    </button>
  );
  return touch ? <div class="dk-prow">{row}<More title={b.name} items={items} touch /></div> : row;
}

export function useRelativeTimes() {
  const [, tick] = useState(0);
  useEffect(() => { const t = setInterval(() => tick(n => n + 1), 60_000); return () => clearInterval(t); }, []);
}

/**
 * The session list of a work machine: 待审批 / 运行中 across projects, then projects (collapsible, each with its own
 * new session), Bots and 其它目录. `touch`: phone rows, with ⋯ buttons and long press opening an action sheet.
 */
export function SideList(props: { a: AgentView; activeSid?: string; touch?: boolean }) {
  const { a, activeSid } = props;
  const touch = !!props.touch;
  const [shut, setShut] = useState(loadShut);
  useRelativeTimes();

  const all = agentSessions(a);
  const query = store.search.value.trim().toLowerCase();
  const searching = !!query;
  const shown = filterSessions(all, { search: store.search.value, projects: a.projects, bots: a.bots });
  const groups = sideGroups(shown, a.projects, a.bots);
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
        const items = () => projectMenu(a, p);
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

      {(!searching || bots.length > 0) && <Section title="Bots" onAdd={() => { dialog.value = { kind: "bot" }; }} addLabel="新建 Bot" />}
      {!searching && a.bots.length === 0 && <div class="dk-hint">Bot 是带人设的常驻助手</div>}
      {bots.map((b) => {
        const alert = all.some((s) => s.botId === b.id && s.state === "waiting_approval");
        const main = activeSid !== undefined && activeSid === b.mainSessionId;
        return <BotRow key={b.id} a={a} bot={b} alert={alert} active={main} touch={touch} />;
      })}

      {groups.other.length > 0 && (
        <div role="group" aria-label="其它目录">
          <Section title="其它目录" count={groups.other.length} collapsed={isShut(OTHER)} onToggle={() => toggle(OTHER)} />
          {!isShut(OTHER) && groups.other.map((s) => row(s))}
        </div>
      )}
      {searching && !shown.length && !projects.length && !bots.length && <div class="dk-hint">没有匹配的会话、项目或 Bot</div>}
    </>
  );
}
