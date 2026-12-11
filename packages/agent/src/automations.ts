import type { AutomationTask, HarnessEvent, SessionState } from "@harelay/protocol";
import { HarelayError } from "./errors";
import { openPrivateDatabase } from "./store";

export interface TaskDefinition {
  name: string;
  prompt: string;
  at?: string;
  everyMinutes?: number;
}
type TaskKey = { sid: string; name: string };
const fields = "name, prompt, startAt, everyMinutes, nextAt, queued, status, lastAt, detail";
const due = "status != 'running' AND (queued = 1 OR nextAt <= ?)";
const bad = (message: string) => new HarelayError("bad_request", message);

/** The worker and its session-scoped stdio tools share the database. Only the worker claims deliveries. */
export class Automations {
  private db;
  constructor(home: string) {
    this.db = openPrivateDatabase(home, "automations.sqlite");
    this.db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS tasks (
        sid TEXT NOT NULL, name TEXT NOT NULL, prompt TEXT NOT NULL, startAt INTEGER, everyMinutes INTEGER,
        nextAt INTEGER, queued INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'ready',
        lastAt INTEGER, detail TEXT NOT NULL DEFAULT '', PRIMARY KEY(sid,name));`);
  }
  close() {
    this.db.close();
  }
  list(sid: string) {
    return this.db
      .query<AutomationTask, [string]>(`SELECT ${fields} FROM tasks WHERE sid=? ORDER BY name`)
      .all(sid);
  }
  define(sid: string, spec: TaskDefinition, now = Date.now()) {
    if (typeof spec.name !== "string" || !spec.name.trim() || /[\r\n]/.test(spec.name) || spec.name.length > 80)
      throw bad("任务名须为 1–80 个字符");
    if (typeof spec.prompt !== "string" || !spec.prompt.trim() || Buffer.byteLength(spec.prompt) > 8000)
      throw bad("任务提示不能为空且最多 8000 字节");
    const every = spec.everyMinutes ?? null;
    if (every !== null && (!Number.isSafeInteger(every) || every < 1 || every > 525600))
      throw bad("间隔须为 1–525600 个整分钟");
    const start = spec.at === undefined ? null : Date.parse(spec.at);
    if (
      start !== null &&
      (typeof spec.at !== "string" ||
        !/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d)$/i.test(spec.at!) ||
        !Number.isFinite(start))
    ) {
      throw bad("at 须为带时区的 ISO 日期时间");
    }
    const name = spec.name.trim();
    this.db
      .transaction(() => {
        const old = this.db
          .query<AutomationTask, [string, string]>("SELECT * FROM tasks WHERE sid=? AND name=?")
          .get(sid, name);
        if (old?.prompt === spec.prompt && old.startAt === start && old.everyMinutes === every) return;
        if (old?.status === "running") throw new HarelayError("busy", "任务正在执行");
        if (!old && (this.list(sid).length >= 24 || this.db.query("SELECT 1 FROM tasks LIMIT 1 OFFSET 255").get()))
          throw bad("工作机最多 256 个任务，每个会话最多 24 个");
        this.db.run(
          `INSERT INTO tasks(sid,name,prompt,startAt,everyMinutes,nextAt) VALUES(?,?,?,?,?,?)
        ON CONFLICT(sid,name) DO UPDATE SET prompt=excluded.prompt,startAt=excluded.startAt,everyMinutes=excluded.everyMinutes,
        nextAt=excluded.nextAt,queued=0,status='ready',lastAt=NULL,detail=''`,
          [sid, name, spec.prompt, start, every, start ?? (every === null ? null : now + every * 60_000)],
        );
      })
      .immediate();
  }
  action(sid: string, name: string, action: "run" | "delete") {
    if (typeof name !== "string") throw bad("任务名无效");
    if (action !== "delete" && action !== "run") throw bad("未知任务操作");
    const result =
      action === "delete"
        ? this.db.run("DELETE FROM tasks WHERE sid=? AND name=? AND status!='running'", [sid, name])
        : this.db.run("UPDATE tasks SET queued=1 WHERE sid=? AND name=? AND status!='running'", [sid, name]);
    if (!result.changes) throw new HarelayError("conflict", "任务正在执行或已删除");
  }
  archive(sid: string) {
    this.db.run("DELETE FROM tasks WHERE sid=?", [sid]);
  }
  recover() {
    this.db.run(
      "UPDATE tasks SET status='interrupted',detail='工作机已重启，请核对会话记录' WHERE status='running'",
    );
  }
  pending(now: number) {
    return this.db
      .query<TaskKey, [number]>(`SELECT sid,name FROM tasks WHERE ${due} ORDER BY coalesce(lastAt,0),rowid`)
      .all(now);
  }
  claim({ sid, name }: TaskKey, now: number) {
    // Consume a scheduled occurrence before dispatch. Missed intervals coalesce, and a manual run keeps a future schedule.
    return this.db
      .query<{ prompt: string }, [number, number, number, string, string, number]>(
        `UPDATE tasks SET status='running',
      queued=0,lastAt=?,detail='',nextAt=CASE WHEN nextAt<=? THEN
        CASE WHEN everyMinutes IS NOT NULL THEN nextAt+(1+(?-nextAt)/(everyMinutes*60000))*(everyMinutes*60000) END
        ELSE nextAt END WHERE sid=? AND name=? AND ${due} RETURNING prompt`,
      )
      .get(now, now, now, sid, name, now);
  }
  finish({ sid, name }: TaskKey, state: "completed" | "interrupted" | "failed", detail: string) {
    this.db.run("UPDATE tasks SET status=?,detail=? WHERE sid=? AND name=? AND status='running'", [
      state,
      detail.slice(0, 500),
      sid,
      name,
    ]);
  }
}

interface Host {
  state(sid: string): SessionState | undefined;
  wake(sid: string): Promise<void>;
  send(sid: string, prompt: string): Promise<void>;
}

export class AutomationScheduler {
  private timer?: ReturnType<typeof setInterval>;
  private launching = new Map<string, Promise<void>>();
  private active = new Map<string, TaskKey>();
  constructor(
    private tasks: Automations,
    private host: Host,
    private log: (message: string) => void,
  ) {}
  start() {
    if (this.timer) return;
    this.tasks.recover();
    this.timer = setInterval(() => this.tick(), 2000);
    this.timer.unref();
    this.tick();
  }
  async stop() {
    clearInterval(this.timer);
    this.timer = undefined;
    await Promise.all(this.launching.values());
    this.active.clear();
    this.tasks.recover();
  }
  tick() {
    if (!this.timer) return;
    try {
      for (const key of this.tasks.pending(Date.now())) {
        if (this.launching.has(key.sid) || this.active.has(key.sid)) continue;
        const p = this.dispatch(key)
          .catch((e) => this.log(`automation: ${e}`))
          .finally(() => this.launching.delete(key.sid));
        this.launching.set(key.sid, p);
      }
    } catch (e) {
      this.log(`automation: ${e}`);
    }
  }
  private async dispatch(key: TaskKey) {
    const { sid } = key;
    const state = this.host.state(sid);
    if (!state) return this.tasks.archive(sid);
    if (state === "running" || state === "waiting_approval") return;
    try {
      // A wake can replay old turn_end events. Bind the task only after replay and immediately before send.
      if (state !== "idle") await this.host.wake(sid);
    } catch (e) {
      if (this.timer && this.tasks.claim(key, Date.now())) this.tasks.finish(key, "failed", String(e));
      return;
    }
    if (!this.timer || this.host.state(sid) !== "idle") return;
    const claimed = this.tasks.claim(key, Date.now());
    if (!claimed) return;
    this.active.set(sid, key);
    try {
      await this.host.send(sid, `[自动化 · ${key.name}]\n${claimed.prompt}`);
    } catch (e) {
      this.finish(sid, "failed", String(e));
    }
  }
  archive(sid: string) {
    this.active.delete(sid);
    this.tasks.archive(sid);
  }
  record(sid: string, ev: HarnessEvent) {
    if (ev.k === "turn_end") this.finish(sid, ev.status, ev.error ?? "");
    if (ev.k === "session_state" && ev.state === "dead") this.finish(sid, "failed", "工具进程已退出");
  }
  private finish(sid: string, status: "completed" | "interrupted" | "failed", detail: string) {
    const key = this.active.get(sid);
    if (!key) return;
    this.tasks.finish(key, status, detail);
    this.active.delete(sid);
  }
}
