import { signal } from "@preact/signals";
import { store } from "../app";
import { agentReady, baseName } from "../lib/store";
import { navigate } from "../router";
import { openSession, wide } from "./desktop/state";
import { PushSettings } from "./PushSettings";
import { Bar, Link } from "./parts";

export const approvalFocus = signal<{ agentId: string; sid: string; id: string } | null>(null);

function items() {
  return Object.values(store.agents.value)
    .flatMap((a) =>
      a.live.flatMap((s) => {
        const project = a.projects.find((p) => p.id === s.projectId)?.name ?? baseName(s.cwd);
        const base = { agent: a, session: s, project };
        const approvals = (s.approvals ?? []).map((p) => ({
          ...base,
          id: p.id,
          detail: p.summary,
          label: p.tool,
        }));
        if (s.state === "waiting_approval" && !approvals.length)
          approvals.push({ ...base, id: "", detail: "", label: "等待审批" });
        if (s.lastFailure) approvals.push({ ...base, id: "", detail: s.lastFailure, label: "任务失败" });
        return approvals;
      }),
    )
    .sort((a, b) => Number(!!b.id) - Number(!!a.id) || b.session.updatedAt - a.session.updatedAt);
}

export function InboxLink() {
  const count = items().length;
  return (
    <span class="work-links">
      <Link href="/inbox" class="inbox-link">
        需要你{count > 0 && <b>{count}</b>}
      </Link>
      <Link href="/search" class="inbox-link">
        搜正文
      </Link>
    </span>
  );
}

export function Inbox() {
  const rows = items();
  const agents = Object.values(store.agents.value);
  const offline = agents.filter((a) => !agentReady(a));
  return (
    <>
      <Bar title="需要你" back="/" />
      <main class="work-list">
        <PushSettings agents={agents} />
        {rows.map(({ agent, session, id, project, label, detail }) => (
          <button
            class="work-result"
            key={agent.id + session.sid + id}
            onClick={() => {
              store.setActiveAgent(agent.id);
              approvalFocus.value = id ? { agentId: agent.id, sid: session.sid, id } : null;
              if (wide.value) navigate("/");
              openSession(agent.id, session.sid, true);
            }}
          >
            <small>
              {agent.name} · {project} · {session.title}
            </small>
            <strong>{label}</strong>
            {detail && <span>{detail}</span>}
          </button>
        ))}
        {!rows.length && <p class="empty">当前没有待处理事项</p>}
        {!!offline.length && <p class="sub wrap">等待工作机更新：{offline.map((a) => a.name).join("、")}</p>}
      </main>
    </>
  );
}
