import type { Project, SessionInfo } from "@harelay/protocol";
import { useEffect, useState } from "preact/hooks";
import { getNet } from "../../../app";
import { relativeTime } from "../../../lib/desktop";
import { RequestError } from "../../../lib/net";
import { agentReady, type AgentView } from "../../../lib/store";
import { HarnessIcon } from "../icons";
import { agentSessions, dialog, openSession } from "../state";
import { Dialog, useAction } from "./Dialog";

/** Mounted for one machine, project and harness. Only the chosen session needs a transcript. */
function HistoryList(props: {
  a: AgentView; project: Project; harness: string; busy: boolean;
  onPick: (item: SessionInfo, known: boolean) => void;
}) {
  const { a, project, harness } = props;
  const [items, setItems] = useState<SessionInfo[] | null>(null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let current = true;
    getNet().loadHistory(a.id, harness, project.path).then(
      (rows) => { if (current) setItems(rows); },
      (e) => { if (current) setError(e instanceof Error ? e.message : String(e)); },
    );
    return () => { current = false; };
  }, [a.id, harness, project.path, attempt]);

  if (error) return <div class="dk-field">
    <div class="dk-err" role="alert">读取会话列表失败。{error}</div>
    <div><button type="button" class="dk-btn ghost" onClick={() => { setError(""); setAttempt(attempt + 1); }}>重试</button></div>
  </div>;
  if (!items) return <div class="dk-hint" role="status">正在读取会话列表…</div>;
  if (!items.length) return <div class="dk-hint" role="status">{harness} 没有返回这个项目的历史会话。</div>;
  const known = new Set(agentSessions(a).filter((s) => s.harness === harness).map((s) => s.resumeId));
  return <div class="dk-field">
    <span>最近会话</span>
    <div class="dk-pick">
      {items.map((item) => {
        const managed = known.has(item.id);
        const cwd = item.cwd || project.path;
        const title = item.title || item.id;
        return <button type="button" class="dk-row" key={item.id} disabled={props.busy}
          title={`${title}\n${cwd}`} onClick={() => props.onPick(item, managed)}>
          <HarnessIcon harness={harness} />
          <span class="name">{title}</span>
          {cwd !== project.path && <span class="meta mono" title={cwd}>{cwd}</span>}
          {item.updatedAt > 0 && <span class="time">{relativeTime(item.updatedAt)}</span>}
          {managed && <span class="meta">已接入</span>}
        </button>;
      })}
    </div>
  </div>;
}

export function ResumeSession(props: { a: AgentView; project: Project; onClose: () => void }) {
  const { a, project, onClose } = props;
  const [pick, setPick] = useState("claude");
  const harness = a.harnesses.includes(pick) ? pick : a.harnesses[0];
  const { busy, err, setErr, go } = useAction();
  const ready = agentReady(a);

  const resume = async (item: SessionInfo, known: boolean) => {
    if (busy || !ready || !harness) return;
    const opened = dialog.peek();
    await go(async () => {
      const sid = await getNet().startSession(a.id, harness, item.cwd || project.path, { resumeId: item.id, projectId: known ? undefined : project.id })
        .catch((e) => {
          if (e instanceof RequestError && e.code === "resume_unsupported") throw new Error(`当前工作机上的 ${harness} 版本不支持续接历史会话。`);
          throw e;
        });
      // The user can dismiss the dialog while the harness replays its history.
      if (dialog.peek() !== opened) return;
      openSession(a.id, sid, true);
      onClose();
    });
  };

  return <Dialog title="续接外部会话" wide onClose={onClose} footer={<>
    {busy && <span class="dk-hint" role="status">正在续接会话…</span>}
    <button type="button" class="dk-btn ghost" onClick={onClose}>关闭</button>
  </>}>
    <div class="dk-field"><span>{project.name}</span><div class="mono sub wrap">{project.path}</div></div>
    {ready && harness && <>
      <label class="dk-field"><span>harness</span>
        <select value={harness} disabled={busy} onChange={(e) => { setPick(e.currentTarget.value); setErr(""); }}>
          {a.harnesses.map((h) => <option key={h} value={h}>{h}</option>)}
        </select>
      </label>
      <HistoryList key={harness} a={a} project={project} harness={harness} busy={busy} onPick={resume} />
    </>}
    {!ready && <div class="dk-hint" role="status">等待工作机上线…</div>}
    {ready && !harness && <div class="dk-hint" role="status">工作机上没有可用的 harness。</div>}
    {err && <div class="dk-err" role="alert">{err}</div>}
  </Dialog>;
}
