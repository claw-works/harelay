import { signal } from "@preact/signals";
import { useEffect, useState } from "preact/hooks";
import type { IndexSession } from "@harelay/protocol";
import { store } from "../app";
import { receivedNotices, type ReceivedNotice } from "../lib/notification-history";
import { agentReady, baseName, type AgentView } from "../lib/store";
import { navigate } from "../router";
import { Icon } from "./desktop/icons";
import { openSession, wide } from "./desktop/state";
import { PushSettings } from "./PushSettings";
import { Bar, Link } from "./parts";

export const approvalFocus = signal<{ agentId: string; sid: string; id: string } | null>(null);

interface Message {
  key: string;
  agent: AgentView;
  session?: IndexSession;
  approvalId?: string;
  title: string;
  detail?: string;
  at: number;
}

function approvals(agents: AgentView[]): Message[] {
  return agents
    .flatMap((agent) =>
      agent.live.flatMap((session) => {
        const pending = session.approvals ?? [];
        if (!pending.length && session.state !== "waiting_approval") return [];
        return (pending.length ? pending : [{ id: "", tool: "请求审批", summary: "" }]).map((p) => ({
          key: `${agent.id}/${session.sid}/${p.id}`,
          agent,
          session,
          approvalId: p.id,
          title: p.tool,
          detail: p.summary,
          at: session.updatedAt,
        }));
      }),
    )
    .sort((a, b) => b.at - a.at);
}

function notifications(agents: AgentView[], pending: Message[], history: ReceivedNotice[]): Message[] {
  const rows: Message[] = [];
  const latestFailures = new Set<string>();
  for (const n of history) {
    const agent = agents.find((a) => a.id === n.agentId);
    if (!agent || n.at < agent.pairedAt) continue;
    const session = agent.live.find((s) => s.sid === n.sid);
    if (
      n.kind === "approval" &&
      pending.some(
        (p) =>
          p.agent.id === agent.id && p.session?.sid === n.sid && (!p.approvalId || p.approvalId === n.approvalId),
      )
    )
      continue;
    const key = agent.id + "/" + n.sid;
    const latest = n.kind === "failure" && !latestFailures.has(key);
    if (latest) latestFailures.add(key);
    rows.push({
      key: n.id,
      agent,
      session,
      at: n.at,
      title: n.kind === "failure" ? "任务失败" : n.kind === "approval" ? "审批提醒" : "测试通知",
      detail: latest ? session?.lastFailure : undefined,
    });
  }
  for (const agent of agents)
    for (const session of agent.live) {
      const key = agent.id + "/" + session.sid;
      if (session.lastFailure && !latestFailures.has(key))
        rows.push({
          key,
          agent,
          session,
          title: "任务失败",
          detail: session.lastFailure,
          at: session.updatedAt,
        });
    }
  return rows.sort((a, b) => b.at - a.at);
}

function MessageRow({ message: m }: { message: Message }) {
  const s = m.session;
  const project = s && (m.agent.projects.find((p) => p.id === s.projectId)?.name ?? baseName(s.cwd));
  const content = (
    <>
      <span class="message-line">
        <strong>{m.title}</strong>
        <time dateTime={new Date(m.at).toISOString()}>
          {new Date(m.at).toLocaleString(undefined, {
            month: "numeric",
            day: "numeric",
            hour: "2-digit",
            minute: "2-digit",
          })}
        </time>
      </span>
      {m.detail && <span>{m.detail}</span>}
      <small>{[m.agent.name, project, s?.title].filter(Boolean).join(" · ")}</small>
    </>
  );
  if (!s) return <div class="work-result message-row">{content}</div>;
  return (
    <button
      class="work-result message-row"
      onClick={() => {
        store.setActiveAgent(m.agent.id);
        approvalFocus.value = m.approvalId ? { agentId: m.agent.id, sid: s.sid, id: m.approvalId } : null;
        if (wide.value) navigate("/");
        openSession(m.agent.id, s.sid, true);
      }}
    >
      {content}
    </button>
  );
}

export function InboxLink({ compact = false }: { compact?: boolean }) {
  const count = approvals(Object.values(store.agents.value)).length;
  return (
    <Link href="/inbox" label="消息" class={compact ? "inbox-link compact" : "inbox-link"}>
      <Icon name="bell" size={17} />
      {!compact && "消息"}{count > 0 && <b aria-label={`${count} 项待审批`}>{count}</b>}
    </Link>
  );
}

export function Inbox() {
  const [history, setHistory] = useState<ReceivedNotice[]>([]);
  useEffect(() => {
    let revision = 0;
    const load = () => {
      const version = ++revision;
      void receivedNotices()
        .then((rows) => {
          if (version === revision) setHistory(rows);
        })
        .catch(() => {});
    };
    const notice = (e: MessageEvent) => {
      if (e.origin === location.origin && e.data?.t === "inbox_changed") load();
    };
    load();
    navigator.serviceWorker?.addEventListener("message", notice);
    window.addEventListener("focus", load);
    return () => {
      revision++;
      navigator.serviceWorker?.removeEventListener("message", notice);
      window.removeEventListener("focus", load);
    };
  }, []);
  const agents = Object.values(store.agents.value);
  const offline = agents.filter((a) => !agentReady(a));
  const pending = approvals(agents),
    notices = notifications(agents, pending, history);
  return (
    <>
      <Bar title="消息" back="/" />
      <main class="work-list message-list">
        {pending.length > 0 && (
          <section aria-label="待审批">
            <h2>待审批</h2>
            {pending.map((m) => (
              <MessageRow message={m} key={m.key} />
            ))}
          </section>
        )}
        {notices.length > 0 && (
          <section aria-label="通知">
            <h2>通知</h2>
            {notices.map((m) => (
              <MessageRow message={m} key={m.key} />
            ))}
          </section>
        )}
        {!pending.length && !notices.length && <p class="empty">暂无消息</p>}
        {!!offline.length && <p class="sub wrap">等待工作机更新：{offline.map((a) => a.name).join("、")}</p>}
        <PushSettings agents={agents} />
      </main>
    </>
  );
}
