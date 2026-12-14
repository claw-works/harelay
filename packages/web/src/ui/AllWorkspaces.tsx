import { GroupSection } from "./Groups";
import { useState } from "preact/hooks";
import { store } from "../app";
import { sessionKey, sessionTitle, type AgentView } from "../lib/store";
import { Automations } from "./Automations";
import { WorkspaceSearch } from "./HistorySearch";
import { WorkspaceSection } from "./Section";
import { BotRow, LibrarySection, SessionRow, useRelativeTimes } from "./desktop/SideList";
import { dialog, workspaceSessions } from "./desktop/state";

/** The same indexes as each machine's sidebar, with the owner kept on every row and action. */
export function AllWorkspaces({ agent, touch = false }: { agent: AgentView; touch?: boolean }) {
  useRelativeTimes();
  const byId = store.agents.value;
  const agents = Object.values(byId);
  const tab = store.openTabs.value[store.activeTab.value];
  const active = !touch && tab?.kind === "session" ? sessionKey(tab.agentId, tab.sid) : undefined;
  const query = store.search.value.trim().toLowerCase();
  const matches = (...fields: (string | undefined)[]) => !query || fields.some(f => f?.toLowerCase().includes(query));
  const bots = agents.flatMap(a => a.bots.map(bot => ({ agent: a, bot })));
  const mainChats = new Set(bots.filter(({ bot }) => bot.mainSessionId).map(({ agent, bot }) => sessionKey(agent.id, bot.mainSessionId!)));
  const sessions = workspaceSessions(agents).filter(s => !s.automation);
  const approvals = new Set(sessions.filter(s => s.botId && s.state === "waiting_approval").map(s => sessionKey(s.agentId, s.botId!)));
  const shownBots = bots.filter(({ agent, bot }) => matches(agent.name, bot.name, bot.harness))
    .sort((x, y) => x.bot.name.localeCompare(y.bot.name) || x.agent.name.localeCompare(y.agent.name));
  const shownSessions = sessions.filter(s => {
    if (mainChats.has(sessionKey(s.agentId, s.sid))) return false;
    if (!query) return true;
    const owner = byId[s.agentId];
    return matches(owner.name, sessionTitle(s), s.harness, s.cwd,
      owner.projects.find(p => p.id === s.projectId)?.name, owner.bots.find(b => b.id === s.botId)?.name);
  }).sort((x, y) => y.updatedAt - x.updatedAt);

  const [botLimit, setBotLimit] = useState(6);
  const [sessionLimit, setSessionLimit] = useState(30);
  const waiting = agents.some(a => !a.confirmed && (a.relayStatus === "connecting" || a.reachable));
  return (
    <WorkspaceSearch agent={agent} agents={agents} touch={touch} placeholder="搜索会话、Bot 或正文">
      <WorkspaceSection name="sessions" query={query} count={shownSessions.length}>
        {shownSessions.slice(0, sessionLimit).map(s => {
          const key = sessionKey(s.agentId, s.sid);
          return <SessionRow key={key} a={byId[s.agentId]} s={s} active={active === key} touch={touch} showAgent />;
        })}
        {!shownSessions.length && <div class="dk-hint">{query ? "没有匹配的会话" : waiting ? "正在加载会话…" : "暂无会话"}</div>}
        {sessionLimit < shownSessions.length && <button class="dk-row show-more" onClick={() => setSessionLimit(sessionLimit + 30)}>显示更多会话</button>}
      </WorkspaceSection>
      <WorkspaceSection name="bots" query={query} count={shownBots.length} addLabel="新建 Bot" onAdd={() => { dialog.value = { kind: "bot" }; }}>
        {shownBots.slice(0, botLimit).map(({ agent: a, bot }) => (
          <BotRow key={sessionKey(a.id, bot.id)} a={a} bot={bot} active={!!bot.mainSessionId && active === sessionKey(a.id, bot.mainSessionId)}
            alert={approvals.has(sessionKey(a.id, bot.id))} touch={touch} showAgent />
        ))}
        {!shownBots.length && <div class="dk-hint">{query ? "没有匹配的 Bot" : waiting ? "正在加载 Bot…" : "暂无 Bot"}</div>}
        {botLimit < shownBots.length && <button class="dk-row show-more" onClick={() => setBotLimit(botLimit + 12)}>显示更多 Bot</button>}
      </WorkspaceSection>
      <Automations agents={agents} query={query} touch={touch} />
      <GroupSection agents={agents} query={query}/>
      <LibrarySection agents={agents} query={query} />
    </WorkspaceSearch>
  );
}
