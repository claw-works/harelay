import type { AutomationTask, HarnessEvent, SessionRecord, SessionState, TaskReceipt, TaskSummary } from "@harelay/protocol";
import { HarelayError } from "./errors";
import { openPrivateDatabase } from "./store";

export interface TaskDefinition {
  name: string;
  prompt: string;
  at?: string;
  everyMinutes?: number;
}
type TaskKey = { sid: string; name: string; runSid?: string };
type Context = Pick<SessionRecord, "harness" | "cwd" | "projectId" | "botId" | "approval" | "model">;
type Delivery = TaskKey & { runSid: string; context: string | null };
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
    this.db.transaction(() => {
      if (!this.db.query("SELECT name FROM pragma_table_info('tasks') WHERE name='runSid'").get()) {
        this.db.exec("ALTER TABLE tasks ADD COLUMN runSid TEXT; ALTER TABLE tasks ADD COLUMN context TEXT;");
      }
      this.db.exec(`UPDATE tasks SET runSid=lower(hex(randomblob(16))) WHERE runSid IS NULL;
        CREATE UNIQUE INDEX IF NOT EXISTS task_sessions ON tasks(runSid);
        CREATE TABLE IF NOT EXISTS results(id INTEGER PRIMARY KEY AUTOINCREMENT, taskId TEXT NOT NULL,
          name TEXT NOT NULL, at INTEGER NOT NULL, status TEXT NOT NULL, body TEXT NOT NULL);`);
    }).immediate();
  }
  close() {
    this.db.close();
  }
  list(sid: string) {
    return this.db
      .query<AutomationTask, [string]>(`SELECT ${fields} FROM tasks WHERE sid=? ORDER BY name`)
      .all(sid);
  }
  catalog(): TaskSummary[] {
    return this.db.query<TaskSummary, []>("SELECT runSid AS id,name,status,nextAt,queued FROM tasks ORDER BY name,runSid").all();
  }
  get(id: string) {
    const row = this.db.query<AutomationTask & Delivery, [string]>(`SELECT ${fields},sid,runSid,context FROM tasks WHERE runSid=?`).get(id);
    if (!row) throw new HarelayError("not_found", "任务已删除");
    return row;
  }
  receipts(before = Number.MAX_SAFE_INTEGER) {
    return this.db.query<TaskReceipt, [number]>(`SELECT id,taskId,name,at,status,substr(body,1,140) AS preview
      FROM results WHERE id < ? ORDER BY id DESC LIMIT 20`).all(before);
  }
  output(id: number) {
    const row = this.db.query<{body: string}, [number]>("SELECT body FROM results WHERE id=?").get(id);
    if (!row) throw new HarelayError("not_found", "找不到这条执行结果");
    return row.body;
  }
  version() {
    return this.db.query<{data_version: number}, []>("PRAGMA data_version").get()!.data_version;
  }
  define(sid: string, spec: TaskDefinition, now = Date.now(), context?: Context) {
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
          `INSERT INTO tasks(sid,name,prompt,startAt,everyMinutes,nextAt,runSid,context) VALUES(?,?,?,?,?,?,?,?)
        ON CONFLICT(sid,name) DO UPDATE SET prompt=excluded.prompt,startAt=excluded.startAt,everyMinutes=excluded.everyMinutes,
        nextAt=excluded.nextAt,queued=0,status='ready',lastAt=NULL,detail=''`,
          [sid, name, spec.prompt, start, every, start ?? (every === null ? null : now + every * 60_000), crypto.randomUUID(), context ? JSON.stringify(context) : null],
        );
      })
      .immediate();
  }
  action(sid: string, name: string, action: "run" | "delete", runSid: string | null = null) {
    if (typeof name !== "string") throw bad("任务名无效");
    if (action !== "delete" && action !== "run") throw bad("未知任务操作");
    const result =
      action === "delete"
        ? this.db.run("DELETE FROM tasks WHERE sid=? AND name=? AND runSid=coalesce(?,runSid) AND status!='running'", [sid, name, runSid])
        : this.db.run("UPDATE tasks SET queued=1 WHERE sid=? AND name=? AND runSid=coalesce(?,runSid) AND status!='running'", [sid, name, runSid]);
    if (!result.changes) throw new HarelayError("conflict", "任务正在执行或已删除");
  }
  removeSession(runSid: string) {
    this.db.run("DELETE FROM tasks WHERE runSid=?", [runSid]);
  }
  recover() {
    return this.db.transaction(() => {
      const running = this.db.query<Delivery, []>("SELECT sid,name,runSid FROM tasks WHERE status='running'").all();
      for (const task of running) this.finish(task, "interrupted", "工作机重启，执行已中断。");
      return running.map(task => task.runSid);
    }).immediate();
  }
  pending(now: number) {
    return this.db
      .query<Delivery, [number]>(`SELECT sid,name,runSid,context FROM tasks WHERE ${due} ORDER BY coalesce(lastAt,0),rowid`)
      .all(now);
  }
  claim({ sid, name, runSid }: TaskKey, now: number) {
    // Consume a scheduled occurrence before dispatch. Missed intervals coalesce, and a manual run keeps a future schedule.
    return this.db
      .query<{ prompt: string }, [number, number, number, string, string, string | null, number]>(
        `UPDATE tasks SET status='running',
      queued=0,lastAt=?,detail='',nextAt=CASE WHEN nextAt<=? THEN
        CASE WHEN everyMinutes IS NOT NULL THEN nextAt+(1+(?-nextAt)/(everyMinutes*60000))*(everyMinutes*60000) END
        ELSE nextAt END WHERE sid=? AND name=? AND runSid=coalesce(?,runSid) AND ${due} RETURNING prompt`,
      )
      .get(now, now, now, sid, name, runSid ?? null, now);
  }
  finish({ sid, name }: TaskKey, state: "completed" | "interrupted" | "failed", detail: string) {
    return this.db.transaction(() => {
      const row = this.db.query<{runSid: string}, [string,string,string,string]>(
        "UPDATE tasks SET status=?,detail=? WHERE sid=? AND name=? AND status='running' RETURNING runSid"
      ).get(state, detail.slice(0,500), sid, name);
      if (!row) return false;
      this.db.run("INSERT INTO results(taskId,name,at,status,body) VALUES(?,?,?,?,?)",
        [row.runSid, name, Date.now(), state, detail]);
      return true;
    }).immediate();
  }
}

interface Host {
  prepare(runSid: string, name: string, sourceSid: string, context?: Context): void;
  state(sid: string): SessionState | undefined;
  wake(sid: string): Promise<void>;
  send(sid: string, prompt: string): Promise<void>;
}

export class AutomationScheduler {
  private timer?: ReturnType<typeof setInterval>;
  private launching = new Map<string, Promise<void>>();
  private active = new Map<string, {key: Delivery; text: string; delta: string}>();
  private version?: number;
  constructor(
    private tasks: Automations,
    private host: Host,
    private log: (message: string) => void,
    private changed: () => void = () => {},
    private notify: (sid: string) => void = () => {},
  ) {}
  start() {
    if (this.timer) return;
    this.version = this.tasks.version();
    for (const sid of this.tasks.recover()) this.notify(sid);
    this.timer = setInterval(() => this.tick(), 2000);
    this.timer.unref();
    this.tick();
  }
  async stop() {
    clearInterval(this.timer);
    this.timer = undefined;
    await Promise.all(this.launching.values());
    for (const sid of this.active.keys()) this.finish(sid, "interrupted", "工作机停止，执行已中断。");
  }
  tick() {
    if (!this.timer) return;
    try {
      const version = this.tasks.version();
      if (version !== this.version) {
        this.version = version;
        this.changed();
      }
      for (const key of this.tasks.pending(Date.now())) {
        if (this.launching.has(key.runSid) || this.active.has(key.runSid)) continue;
        const p = this.dispatch(key)
          .catch((e) => this.log(`automation: ${e}`))
          .finally(() => this.launching.delete(key.runSid));
        this.launching.set(key.runSid, p);
      }
    } catch (e) {
      this.log(`automation: ${e}`);
    }
  }
  private async dispatch(key: Delivery) {
    const sid = key.runSid;
    try {
      this.host.prepare(sid, key.name, key.sid, key.context ? JSON.parse(key.context) : undefined);
      const state = this.host.state(sid);
      if (state === "running" || state === "waiting_approval") return;
      // A wake can replay old turn_end events. Bind the task only after replay and immediately before send.
      if (state !== "idle") await this.host.wake(sid);
      if (this.host.state(sid) === "dead") throw Error("工具进程已退出");
    } catch (e) {
      if (this.timer && this.tasks.claim(key, Date.now()) && this.tasks.finish(key, "failed", String(e))) this.notify(sid);
      return;
    }
    if (!this.timer || this.host.state(sid) !== "idle") return;
    const claimed = this.tasks.claim(key, Date.now());
    if (!claimed) return;
    this.active.set(sid, { key, text: "", delta: "" });
    try {
      await this.host.send(sid, `[自动化 · ${key.name}]\n${claimed.prompt}`);
    } catch (e) {
      this.finish(sid, "failed", String(e));
    }
  }
  archive(sid: string) {
    this.finish(sid, "interrupted", "任务会话已归档。");
    this.tasks.removeSession(sid);
  }
  record(sid: string, ev: HarnessEvent) {
    const active = this.active.get(sid);
    if (!active) return;
    if (ev.k === "text_delta") active.delta = bounded(active.delta + ev.text);
    if (ev.k === "text") {
      active.text = bounded([active.text, ev.text].filter(Boolean).join("\n\n"));
      active.delta = "";
    }
    if (ev.k === "turn_end") this.finish(sid, ev.status, ev.error ?? "");
    if (ev.k === "session_state" && ev.state === "dead") this.finish(sid, "failed", "工具进程已退出");
  }
  private finish(sid: string, status: TaskReceipt["status"], detail: string) {
    const active = this.active.get(sid);
    if (!active) return;
    const body = [detail, active.text, active.delta].filter(Boolean).join("\n\n") ||
      (status === "completed" ? "执行完成，助手没有返回文本。" : status === "failed" ? "执行失败。" : "执行已中断。");
    if (this.tasks.finish(active.key, status, bounded(body))) this.notify(sid);
    this.active.delete(sid);
  }
}

function bounded(text: string) {
  return text.length > 64000 ? text.slice(0, 63980) + "\n…（结果过长，已截断）" : text;
}
