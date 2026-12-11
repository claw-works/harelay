import type { AutomationTask } from "@harelay/protocol";
import { useEffect, useRef, useState } from "preact/hooks";
import { getNet } from "../../app";
import { Dialog } from "../desktop/dialogs/Dialog";

const statusText = {
  ready: "已就绪",
  running: "执行中",
  completed: "已完成",
  interrupted: "已中断",
  failed: "失败",
};
const time = (t: number) => new Date(t).toLocaleString();

export function AutomationsDialog({
  agentId,
  sid,
  onClose,
}: {
  agentId: string;
  sid: string;
  onClose: () => void;
}) {
  const [tasks, setTasks] = useState<AutomationTask[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const version = useRef(0);
  const changing = useRef(false);
  const load = async (change?: { name: string; action: "run" | "delete" }) => {
    const current = ++version.current;
    if (change) {
      changing.current = true;
      setBusy(true);
    }
    try {
      const r = await getNet().request(
        agentId,
        change ? { t: "automation_action", sid, ...change } : { t: "automation_list", sid },
      );
      if (r.t !== "automations") throw Error("工作机没有返回任务列表");
      if (current === version.current) {
        setTasks(r.tasks);
        setError("");
      }
    } catch (e) {
      if (current === version.current) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (current === version.current && change) {
        changing.current = false;
        setBusy(false);
      }
    }
  };
  useEffect(() => {
    let mounted = true;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      if (!document.hidden && !changing.current) await load();
      if (mounted) timer = setTimeout(poll, 4000);
    };
    void poll();
    return () => {
      mounted = false;
      clearTimeout(timer);
      version.current++;
    };
  }, [agentId, sid]);
  return (
    <Dialog
      title="自动化任务"
      wide
      onClose={onClose}
      footer={
        <button class="dk-btn ghost" type="button" onClick={onClose}>
          关闭
        </button>
      }
    >
      {error && (
        <div class="dk-err" role="alert">
          {error}
        </div>
      )}
      {!tasks && !error && <p role="status">正在读取任务…</p>}
      {tasks?.length === 0 && (
        <p>
          可以对当前助手说「每隔一小时汇总一次本项目的测试结果」。任务会在这台工作机上运行，结果出现在本会话里。
        </p>
      )}
      {tasks?.map((t) => (
        <article key={t.name} class="automation-task">
          <strong>{t.name}</strong>
          <p>{t.prompt}</p>
          <small>
            {t.everyMinutes ? `每 ${t.everyMinutes} 分钟` : t.startAt !== null ? "单次" : "手动执行"}
            {t.nextAt !== null && ` · 下次 ${time(t.nextAt)}`}
          </small>
          <small>
            {t.queued ? "已排队" : statusText[t.status]}
            {t.lastAt !== null && ` · 最近启动 ${time(t.lastAt)}`}
            {t.detail && ` · ${t.detail}`}
          </small>
          <div class="actions">
            <button
              type="button"
              class="dk-btn ghost"
              disabled={busy || !!t.queued || t.status === "running"}
              onClick={() => void load({ name: t.name, action: "run" })}
            >
              立即运行
            </button>
            <button
              type="button"
              class="dk-btn ghost"
              disabled={busy || t.status === "running"}
              onClick={() => {
                if (confirm(`删除自动化任务「${t.name}」？`)) void load({ name: t.name, action: "delete" });
              }}
            >
              删除
            </button>
          </div>
        </article>
      ))}
    </Dialog>
  );
}
