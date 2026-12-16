import { signal } from "@preact/signals";
import { useEffect, useId, useState } from "preact/hooks";
import type { InboxImage, IndexSession, TaskReceipt } from "@harelay/protocol";
import { getNet, store } from "../app";
import { receivedNotices, type ReceivedNotice } from "../lib/notification-history";
import { agentReady, baseName, type AgentView } from "../lib/store";
import { navigate } from "../router";
import { Icon } from "./desktop/icons";
import { openSession, wide } from "./desktop/state";
import { InboxImages } from "./InboxImages";
import { PushSettings } from "./PushSettings";
import { taskStatus } from "./Automations";
import { Dialog, useAction } from "./desktop/dialogs/Dialog";
import { Markdown } from "../lib/markdown";
import { Bar, Link } from "./parts";

export const approvalFocus = signal<{ agentId: string; sid: string; id: string } | null>(null);

interface Message {
  key: string;
  agent: AgentView;
  session?: IndexSession;
  result?: TaskReceipt;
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

function notifications(
  agents: AgentView[],
  pending: Message[],
  history: ReceivedNotice[],
  older: Record<string, TaskReceipt[]>,
): Message[] {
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
          p.agent.id === agent.id &&
          p.session?.sid === n.sid &&
          (!p.approvalId || p.approvalId === n.approvalId),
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
  for (const agent of agents) {
    const results = new Map([...(agent.results ?? []), ...(older[agent.id] ?? [])].map((r) => [r.id, r]));
    for (const result of results.values())
      rows.push({
        key: `${agent.id}/result/${result.id}`,
        agent,
        at: result.at,
        title: result.kind === "images" ? result.name : `${result.name} · ${taskStatus[result.status]}`,
        detail: result.preview,
        result,
        session: result.kind === "images" ? agent.live.find(s => s.sid === result.taskId) : undefined,
      });
    for (const session of agent.live) {
      const key = agent.id + "/" + session.sid;
      if (!session.automation && session.lastFailure && !latestFailures.has(key))
        rows.push({
          key,
          agent,
          session,
          title: "任务失败",
          detail: session.lastFailure,
          at: session.updatedAt,
        });
    }
  }
  return rows.sort((a, b) => b.at - a.at);
}

function MessageRow({ message: m }: { message: Message }) {
  const [reading, setReading] = useState(false);
  const s = m.session;
  const project = s && (m.agent.projects.find((p) => p.id === s.projectId)?.name ?? baseName(s.cwd));
  const sourceId = useId();
  const open = m.result ? () => setReading(true) : s ? () => {
    store.setActiveAgent(m.agent.id);
    approvalFocus.value = m.approvalId ? { agentId: m.agent.id, sid: s.sid, id: m.approvalId } : null;
    if (wide.value) navigate("/");
    openSession(m.agent.id, s.sid, true);
  } : undefined;

  return (
    <>
      <article class="work-result message-row" onClick={open && (e => {
        // Links and controls in Markdown have their own actions. Selecting text should keep the list open too.
        if (!(e.target instanceof Element) || e.target.closest("a,button,input") || window.getSelection()?.isCollapsed === false) return;
        e.currentTarget.querySelector<HTMLButtonElement>(".message-open")?.focus({ preventScroll: true });
        open();
      })}>
        <div class="message-line">
          {open ? <button type="button" class="message-open" aria-describedby={sourceId} onClick={open}>
            {m.title}
          </button> : <strong>{m.title}</strong>}
          <time dateTime={new Date(m.at).toISOString()}>
            {new Date(m.at).toLocaleString(undefined, {
              month: "numeric",
              day: "numeric",
              hour: "2-digit",
              minute: "2-digit",
            })}
          </time>
        </div>
        {m.detail && (m.approvalId !== undefined
          ? <span class="approval-summary">{m.detail}</span>
          : <Markdown text={m.detail} copyCode={false} />)}
        {!!m.result?.imageCount && <small>{m.result.imageCount} 张图片</small>}
        <small id={sourceId}>{[m.agent.name, project, s?.title].filter(Boolean).join(" · ")}</small>
      </article>
      {reading && m.result && <ResultDialog agent={m.agent} result={m.result} onClose={() => setReading(false)} />}
    </>
  );
}

function ResultDialog({
  agent,
  result,
  onClose,
}: {
  agent: AgentView;
  result: TaskReceipt;
  onClose: () => void;
}) {
  const [images, setImages] = useState<InboxImage[]>([]);
  const [body, setBody] = useState<string>(),
    [error, setError] = useState("");
  const online = agentReady(agent);
  useEffect(() => {
    let current = true;
    if (online)
      void getNet()
        .request(agent.id, { t: "task_result", id: result.id })
        .then((r) => {
          if (r.t !== "task_output") throw Error("工作机没有返回执行结果");
          if (current) {
            setBody(r.body);
            setImages(r.images ?? []);
            setError("");
          }
        })
        .catch((e) => {
          if (current) setError(String(e));
        });
    return () => {
      current = false;
    };
  }, [agent.id, result.id, online]);
  return (
    <Dialog
      title={result.name}
      wide
      onClose={onClose}
      footer={
        <button class="dk-btn ghost" onClick={onClose} type="button">
          关闭
        </button>
      }
    >
      <small class="sub">
        {agent.name} · {result.kind !== "images" && `${taskStatus[result.status]} · `}{new Date(result.at).toLocaleString()}
      </small>
      {body === undefined && !error && (
        <small role="status">{online ? "正在读取执行结果…" : "工作机离线，显示缓存摘要"}</small>
      )}
      {error && (
        <div class="dk-err" role="alert">
          {error}
        </div>
      )}
      {(body || result.preview) && <Markdown text={body ?? result.preview} copyCode={body !== undefined} />}
      {images.length > 0 && <InboxImages agentId={agent.id} resultId={result.id} images={images} online={online} />}
    </Dialog>
  );
}

function readKey(agent: AgentView) {
  return `harelay.results.read.${agent.id}.${agent.pairedAt}`;
}
function unread(agent: AgentView) {
  let last = 0;
  try {
    last = Number(localStorage.getItem(readKey(agent))) || 0;
  } catch {}
  return (agent.results ?? []).filter((r) => r.id > last).length;
}

export function InboxLink({ compact = false }: { compact?: boolean }) {
  const agents = Object.values(store.agents.value);
  const count = approvals(agents).length + agents.reduce((sum, a) => sum + unread(a) + (a.groups??[]).reduce((n,g)=>n+g.pending,0), 0);
  return (
    <Link href="/inbox" label="消息" class={compact ? "inbox-link compact" : "inbox-link"}>
      <Icon name="bell" size={17} />
      {!compact && "消息"}
      {count > 0 && <b aria-label={`${count} 条消息`}>{count}</b>}
    </Link>
  );
}

export function Inbox() {
  const [older, setOlder] = useState<Record<string, TaskReceipt[]>>({});
  const [exhausted, setExhausted] = useState<Record<string, boolean>>({});
  const { go, busy, err } = useAction();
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
  const latest = agents.map((a) => `${a.id}/${a.results?.[0]?.id ?? 0}`).join(",");
  useEffect(() => {
    try {
      for (const agent of agents)
        if (agent.results?.length) localStorage.setItem(readKey(agent), String(agent.results[0].id));
    } catch {
      /* Reading notifications also works without browser storage. */
    }
  }, [latest]);
  const more = (a: AgentView) =>
    void go(async () => {
      const before = (older[a.id]?.at(-1) ?? a.results?.at(-1))?.id;
      if (!before) return;
      const r = await getNet().request(a.id, { t: "task_results", before });
      if (r.t !== "task_receipts") throw Error("无法读取通知");
      setOlder((prev) => ({ ...prev, [a.id]: [...(prev[a.id] ?? []), ...r.results] }));
      if (r.results.length < 20) setExhausted((prev) => ({ ...prev, [a.id]: true }));
    });
  const offline = agents.filter((a) => !agentReady(a));
  const groupDecisions=agents.flatMap(a=>(a.groups??[]).filter(g=>g.pending).map(g=>({a,g})));
  const pending = approvals(agents),
    notices = notifications(agents, pending, history, older);
  return (
    <>
      <Bar title="消息" back="/" />
      <main class="work-list message-list">
        {groupDecisions.length>0&&<section aria-label="群待决定"><h2>群待决定</h2>{groupDecisions.map(({a,g})=><Link href={"/g/"+a.id+"/"+g.id}>{g.name} · {g.pending} 项待决定</Link>)}</section>}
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
        {agents
          .filter((a) => agentReady(a) && a.results?.length === 20 && !exhausted[a.id])
          .map((a) => (
            <button key={a.id} class="ghost" disabled={busy} onClick={() => more(a)}>
              查看更早结果 · {a.name}
            </button>
          ))}
        {err && (
          <p role="alert" class="dk-err">
            {err}
          </p>
        )}
        {!groupDecisions.length && !pending.length && !notices.length && <p class="empty">暂无消息</p>}
        {!!offline.length && <p class="sub wrap">等待工作机更新：{offline.map((a) => a.name).join("、")}</p>}
        <PushSettings agents={agents} />
      </main>
    </>
  );
}
