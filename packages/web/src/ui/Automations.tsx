import type { AgentToPhone, TaskAction, TaskSummary } from "@harelay/protocol";
import { createPortal } from "preact/compat";
import { useEffect, useState } from "preact/hooks";
import { getNet, run, store } from "../app";
import { RequestError } from "../lib/net";
import { agentReady, type AgentView } from "../lib/store";
import { Dialog, useAction } from "./desktop/dialogs/Dialog";
import { menuOn, More, type MenuItem } from "./desktop/ContextMenu";
import { dialog, openSession } from "./desktop/state";
import { WorkspaceSection } from "./Section";

export const taskStatus = {
  ready: "就绪",
  running: "执行中",
  completed: "已完成",
  interrupted: "已中断",
  failed: "失败",
};

function taskState(task: TaskSummary) {
  if (task.paused) return task.status === "running" ? "执行中 · 已暂停调度" : "已暂停";
  return task.queued ? "已排队" : taskStatus[task.status];
}

function TaskRow({ agent, task, touch, showAgent, active }: {
  agent: AgentView; task: TaskSummary; touch: boolean; showAgent: boolean; active: boolean;
}) {
  const online = agentReady(agent);
  const open = (newTab = false) => void run(async () => {
    if (!agent.live.some(s => s.sid === task.id)) {
      if (!online) throw Error("工作机离线，重新连接后可打开任务会话。");
      const request = task.paused === undefined
        ? { t: "history_open" as const, sid: task.id }
        : { t: "task_open" as const, id: task.id };
      try {
        const reply = await getNet().request(agent.id, request);
        if (reply.t !== "history_opened" || reply.session.sid !== task.id) throw Error("工作机未返回任务会话");
        store.ensureSession(agent.id, reply.session);
      } catch (e) {
        if (request.t === "history_open" && e instanceof RequestError && e.code === "no_session")
          throw Error("更新工作机后，可在任务首次运行前打开会话。");
        throw e;
      }
    }
    openSession(agent.id, task.id, newTab);
  });
  const act = (action: TaskAction) => void run(() => getNet().actOnTask(agent.id, task.id, action));
  const show = (rename: boolean) => { dialog.value = { kind: "task", agentId: agent.id, id: task.id, rename }; };
  const items = (): MenuItem[] => [
    { label: "详情", onSelect: () => show(false) },
    ...(!touch ? [{ label: "在新标签打开", onSelect: () => open(true) }] : []),
    "sep",
    { label: "立即运行", disabled: !online || !!task.paused || !!task.queued || task.status === "running", onSelect: () => act("run") },
    { label: task.paused ? "启动任务" : task.paused === undefined ? "暂停任务（需更新工作机）" : "暂停任务",
      disabled: !online || task.paused === undefined, onSelect: () => act(task.paused ? "resume" : "pause") },
    { label: "重命名", onSelect: () => show(true) },
    "sep",
    { label: "删除", danger: true, disabled: !online || task.status === "running", onSelect: () => {
      if (confirm(`删除自动化任务「${task.name}」？`)) act("delete");
    } },
  ];
  const row = (
    <button class={`dk-row ${showAgent ? "with-source" : ""} ${active ? "on" : ""}`}
      title={touch ? task.name : `${task.name}\n右键查看任务操作`} aria-haspopup="menu"
      onClick={e => open(e.metaKey || e.ctrlKey)}
      onAuxClick={e => { if (e.button === 1) { e.preventDefault(); open(true); } }}
      {...menuOn(touch, task.name, items)}>
      <span class="name">{task.name}{showAgent && <small class="meta source">{agent.name}</small>}</span>
      <small class="meta">{taskState(task)}</small>
    </button>
  );
  return touch ? <div class="dk-prow">{row}<More title={task.name} items={items} touch /></div> : row;
}

export function Automations({ agents, query, touch }: { agents: AgentView[]; query: string; touch: boolean }) {
  const [creating, create] = useState(false);
  const [limit, setLimit] = useState(8);
  const capable = agents.filter((a) => a.tasks !== undefined);
  const rows = capable
    .flatMap((agent) => agent.tasks!.map((task) => ({ agent, task })))
    .filter(
      ({ agent, task }) => !query || [agent.name, task.name].some((s) => s.toLowerCase().includes(query)),
    );
  const tab = store.openTabs.value[store.activeTab.value];
  const online = capable.filter(agentReady);
  return (
    <>
      <WorkspaceSection name="automations" query={query} count={rows.length}
        onAdd={online.length ? () => create(true) : undefined} addLabel="新建自动化">
        {rows.slice(0, limit).map(({ agent, task }) => (
          <TaskRow key={agent.id + task.id} agent={agent} task={task} touch={touch} showAgent={agents.length > 1}
            active={!touch && tab?.kind === "session" && agent.id === tab.agentId && task.id === tab.sid} />
        ))}
        {rows.length > limit && (
          <button class="dk-row show-more" onClick={() => setLimit(limit + 12)}>
            显示更多任务
          </button>
        )}
        {!rows.length && (
          <div class="dk-hint">
            {query
              ? "没有匹配的任务"
              : capable.length
                ? "暂无自动化任务"
                : agents.some((a) => a.confirmed && agentReady(a))
                  ? "更新工作机后可管理自动化"
                  : "等待工作机连接"}
          </div>
        )}
      </WorkspaceSection>
      {creating && createPortal(<NewTask agents={capable} onClose={() => create(false)} />, document.body)}
    </>
  );
}

export function TaskDetail({ agent, task, rename, onClose }: {
  agent: AgentView; task: TaskSummary; rename: boolean; onClose: () => void;
}) {
  const [response, setResponse] = useState<Extract<AgentToPhone, { t: "task_detail" }> | null>(null);
  const detail = response?.task;
  const [draft, setDraft] = useState(task.name);
  const [error, setError] = useState("");
  const { go, busy, err } = useAction();
  const online = agentReady(agent);
  useEffect(() => {
    let current = true;
    if (!online) setResponse(null);
    setError("");
    if (online)
      void getNet()
        .request(agent.id, { t: "task_get", id: task.id })
        .then((r) => {
          if (r.t !== "task_detail") throw Error("无法读取任务");
          if (current) {
            setResponse(r);
            setError("");
          }
        })
        .catch((e) => {
          if (current) setError(String(e));
        });
    return () => {
      current = false;
    };
  }, [agent.id, task.id, task.status, task.nextAt, task.queued, online]);
  if (rename) {
    const cancel = () => { if (!busy) onClose(); };
    const canSave = online && response?.canRename && !busy && !!draft.trim();
    const save = () => {
      if (!canSave) return;
      void go(async () => {
        await getNet().renameTask(agent.id, task.id, draft.trim());
        onClose();
      });
    };
    return (
      <Dialog key="rename" title="重命名任务" onClose={cancel} dismissOnBackdrop={false} onSubmit={save} footer={
        <>
          <button type="button" class="dk-btn ghost" onClick={cancel} disabled={busy}>取消</button>
          <button class="dk-btn" disabled={!canSave}>保存</button>
        </>
      }>
        <label class="dk-field">
          <span>任务名称</span>
          <input required maxLength={80} value={draft} onInput={(e) => setDraft(e.currentTarget.value)} />
        </label>
        {!online ? <p role="status">工作机离线，重新连接后可保存。</p>
          : response && !response.canRename ? <p role="status">更新并重启这台工作机上的 harelay 后可重命名。</p>
          : !response && !error && <p role="status">正在读取任务…</p>}
        {(err || error) && <div class="dk-err" role="alert">{err || error}</div>}
      </Dialog>
    );
  }
  return (
    <Dialog
      title={task.name}
      onClose={onClose}
      footer={<button type="button" class="dk-btn ghost" onClick={onClose}>关闭</button>}
    >
      <div class="sub">{agent.name} · {taskState(task)}</div>
      {detail ? (
        <>
          <p class="task-body">{detail.prompt}</p>
          <div>
            {detail.everyMinutes ? `每 ${detail.everyMinutes} 分钟` : detail.startAt ? "单次运行" : "手动运行"}
            {!task.paused && task.nextAt !== null && ` · 下次 ${new Date(task.nextAt).toLocaleString()}`}
          </div>
        </>
      ) : (
        online && !error && <p role="status">正在读取任务…</p>
      )}
      {!online && <p>工作机离线</p>}
      {(err || error) && (
        <div class="dk-err" role="alert">
          {err || error}
        </div>
      )}
    </Dialog>
  );
}

function NewTask({ agents, onClose }: { agents: AgentView[]; onClose: () => void }) {
  const [creationId] = useState(() => crypto.randomUUID());
  const [worker, setWorker] = useState(agents.find(agentReady)?.id ?? "");
  const agent = agents.find((a) => a.id === worker);
  const [project, setProject] = useState(""),
    [harness, setHarness] = useState("");
  const [name, setName] = useState(""),
    [prompt, setPrompt] = useState("");
  const [schedule, setSchedule] = useState("manual"),
    [time, setTime] = useState(""),
    [minutes, setMinutes] = useState("60");
  const { go, busy, err } = useAction();
  const projectId = project || agent?.projects[0]?.id,
    engine = harness || agent?.harnesses[0];
  const submit = () =>
    void go(async () => {
      if (!agent || !projectId || !engine) return;
      await getNet().createTask(agent.id, {
        creationId,
        name,
        prompt,
        projectId,
        harness: engine,
        at: schedule === "once" || (schedule === "repeat" && time) ? new Date(time).toISOString() : undefined,
        everyMinutes: schedule === "repeat" ? Number(minutes) : undefined,
      });
      onClose();
    });
  return (
    <Dialog
      title="新建自动化"
      onClose={onClose}
      dismissOnBackdrop={false}
      onSubmit={submit}
      footer={
        <>
          <button type="button" class="dk-btn ghost" onClick={onClose}>
            取消
          </button>
          <button class="dk-btn" disabled={busy || !agentReady(agent) || !projectId || !engine}>
            创建
          </button>
        </>
      }
    >
      <label class="dk-field">
        <span>工作机</span>
        <select
          value={worker}
          onChange={(e) => {
            setWorker(e.currentTarget.value);
            setProject("");
            setHarness("");
          }}
        >
          {agents.map((a) => (
            <option key={a.id} value={a.id} disabled={!agentReady(a)}>
              {a.name}
            </option>
          ))}
        </select>
      </label>
      <label class="dk-field">
        <span>项目</span>
        <select value={projectId} onChange={(e) => setProject(e.currentTarget.value)}>
          {agent?.projects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
      </label>
      {!projectId && <p class="sub">请先在工作机上添加项目。</p>}
      <label class="dk-field">
        <span>Harness</span>
        <select value={engine} onChange={(e) => setHarness(e.currentTarget.value)}>
          {agent?.harnesses.map((h) => (
            <option key={h}>{h}</option>
          ))}
        </select>
      </label>
      <label class="dk-field">
        <span>任务名称</span>
        <input required maxLength={80} value={name} onInput={(e) => setName(e.currentTarget.value)} />
      </label>
      <label class="dk-field">
        <span>任务指令</span>
        <textarea required value={prompt} onInput={(e) => setPrompt(e.currentTarget.value)} />
      </label>
      <label class="dk-field">
        <span>运行方式</span>
        <select value={schedule} onChange={(e) => setSchedule(e.currentTarget.value)}>
          <option value="manual">手动</option>
          <option value="once">指定时间</option>
          <option value="repeat">固定间隔</option>
        </select>
      </label>
      {schedule === "repeat" && (
        <label class="dk-field">
          <span>间隔（分钟）</span>
          <input
            required
            type="number"
            min="1"
            max="525600"
            value={minutes}
            onInput={(e) => setMinutes(e.currentTarget.value)}
          />
        </label>
      )}
      {schedule !== "manual" && (
        <label class="dk-field">
          <span>{schedule === "once" ? "执行时间" : "首次执行时间（可选）"} · 本地时间</span>
          <input
            type="datetime-local"
            required={schedule === "once"}
            value={time}
            onInput={(e) => setTime(e.currentTarget.value)}
          />
        </label>
      )}
      {err && (
        <div class="dk-err" role="alert">
          {err}
        </div>
      )}
    </Dialog>
  );
}
