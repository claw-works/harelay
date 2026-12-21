import type { AutomationTask, HarnessEvent, SessionRecord, SessionState, TaskReceipt, TaskSummary } from "@harelay/protocol";
import { INBOX_IMAGE_CHUNK_BYTES, MAX_IMAGES_PER_MESSAGE, MAX_INBOX_BATCH_BYTES, type InboxImage } from "@harelay/protocol";
import type { ImageFile } from "./inbox-images";
import { HarelayError } from "./errors";
import { openPrivateDatabase } from "./store";

export interface TaskDefinition {
  name: string;
  prompt: string;
  at?: string;
  everyMinutes?: number;
}
type TaskKey = { sid: string; name: string; runSid?: string };
type Context = Pick<SessionRecord, "harness" | "cwd" | "projectId" | "botId" | "approval" | "model" | "effort" | "nativeDefaultModel">;
type Delivery = TaskKey & { runSid: string; context: string | null };
const fields = "name, prompt, startAt, everyMinutes, nextAt, queued, paused, status, lastAt, detail";
const imageBudget = 256 * 1024 * 1024;
const due = "paused=0 AND status != 'running' AND (queued = 1 OR nextAt <= ?)";
const bad = (message: string) => new HarelayError("bad_request", message);

function taskName(name: string): string {
  if (typeof name !== "string" || !name.trim() || /[\r\n]/.test(name) || name.length > 80)
    throw bad("任务名须为 1–80 个字符");
  return name.trim();
}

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
      if (!this.db.query("SELECT name FROM pragma_table_info('tasks') WHERE name='paused'").get())
        this.db.exec("ALTER TABLE tasks ADD COLUMN paused INTEGER NOT NULL DEFAULT 0");
      this.db.exec(`UPDATE tasks SET runSid=lower(hex(randomblob(16))) WHERE runSid IS NULL;
        CREATE UNIQUE INDEX IF NOT EXISTS task_sessions ON tasks(runSid);
        CREATE TABLE IF NOT EXISTS results(id INTEGER PRIMARY KEY AUTOINCREMENT, taskId TEXT NOT NULL,
          name TEXT NOT NULL, at INTEGER NOT NULL, status TEXT NOT NULL, body TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS inbox_images(id INTEGER PRIMARY KEY, sid TEXT NOT NULL, resultId INTEGER,
          name TEXT NOT NULL, mimeType TEXT NOT NULL, size INTEGER NOT NULL, caption TEXT NOT NULL, data BLOB);
        CREATE INDEX IF NOT EXISTS inbox_image_result ON inbox_images(resultId, sid);
        CREATE INDEX IF NOT EXISTS inbox_image_size ON inbox_images(size) WHERE data IS NOT NULL;
        CREATE TABLE IF NOT EXISTS inbox_forwards(resultId INTEGER PRIMARY KEY, pending INTEGER NOT NULL);`);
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
    return this.db.query<TaskSummary, []>("SELECT runSid AS id,name,status,nextAt,queued,paused FROM tasks ORDER BY name,runSid").all();
  }
  get(id: string) {
    const row = this.db.query<AutomationTask & Delivery, [string]>(`SELECT ${fields},sid,runSid,context FROM tasks WHERE runSid=?`).get(id);
    if (!row) throw new HarelayError("not_found", "任务已删除");
    return row;
  }
  receipts(before = Number.MAX_SAFE_INTEGER) {
    return this.db.query<TaskReceipt, [number]>(`SELECT r.id,taskId,name,at,status,substr(body,1,140) AS preview,
      CASE WHEN f.resultId IS NULL THEN 'task' ELSE 'images' END AS kind,
      (SELECT count(*) FROM inbox_images i WHERE i.resultId=r.id) AS imageCount
      FROM results r LEFT JOIN inbox_forwards f ON f.resultId=r.id WHERE r.id < ? ORDER BY r.id DESC LIMIT 20`).all(before);
  }
  output(id: number) {
    const row = this.db.query<{body: string}, [number]>("SELECT body FROM results WHERE id=?").get(id);
    if (!row) throw new HarelayError("not_found", "找不到这条执行结果");
    return row.body;
  }
  sendImages(sid: string, files: ImageFile[], description: unknown) {
    const caption = description ?? "";
    if (typeof caption !== "string" || caption.length > 500) throw bad("图片说明最多 500 个字符");
    return this.db.transaction(() => {
      const running = this.db.query("SELECT 1 FROM tasks WHERE runSid=? AND status='running'").get(sid);
      const bytes = files.reduce((sum, f) => sum + f.bytes.length, 0);
      const staged = this.db.query<{n:number; bytes:number}, [string]>(
        "SELECT count(*) AS n, coalesce(sum(size),0) AS bytes FROM inbox_images WHERE resultId IS NULL AND sid=?"
      ).get(sid)!;
      if (!files.length || staged.n + files.length > MAX_IMAGES_PER_MESSAGE || staged.bytes + bytes > MAX_INBOX_BATCH_BYTES)
        throw bad("每条消息最多 8 张图片，合计最多 24 MiB");
      this.reserveImageSpace(bytes);
      let resultId: number | null = null;
      if (!running) {
        resultId = Number(this.db.run("INSERT INTO results(taskId,name,at,status,body) VALUES(?, '图片消息', ?, 'completed', ?)",
          [sid, Date.now(), caption]).lastInsertRowid);
        this.db.run("INSERT INTO inbox_forwards(resultId,pending) VALUES(?,1)", [resultId]);
      }
      const insert = this.db.query("INSERT INTO inbox_images(sid,resultId,name,mimeType,size,caption,data) VALUES(?,?,?,?,?,?,?)");
      for (const f of files) insert.run(sid, resultId, f.name, f.mimeType, f.bytes.length, running ? caption : "", f.bytes);
      return resultId;
    }).immediate();
  }

  private reserveImageSpace(incoming: number) {
    let used = this.db.query<{n:number}, []>("SELECT coalesce(sum(size),0) AS n FROM inbox_images WHERE data IS NOT NULL").get()!.n;
    if (used + incoming <= imageBudget) return;
    const oldest = this.db.query<{id:number; size:number}, []>(
      "SELECT id,size FROM inbox_images WHERE resultId IS NOT NULL AND data IS NOT NULL ORDER BY id"
    ).all();
    for (const row of oldest) {
      this.db.run("UPDATE inbox_images SET data=NULL WHERE id=?", [row.id]);
      used -= row.size;
      if (used + incoming <= imageBudget) return;
    }
    throw new HarelayError("too_large", "执行中的任务暂时占满了工作机图片空间");
  }

  takeImageNotices() {
    return this.db.query<{sid:string}, []>(`UPDATE inbox_forwards SET pending=0 WHERE pending=1
      RETURNING (SELECT taskId FROM results WHERE id=inbox_forwards.resultId) AS sid`).all().map(r => r.sid);
  }

  images(resultId: number): InboxImage[] {
    return this.db.query<Omit<InboxImage,"available"> & {available:number}, [number]>(
      "SELECT id,name,mimeType,size,caption,data IS NOT NULL AS available FROM inbox_images WHERE resultId=? ORDER BY id"
    ).all(resultId).map(row => ({...row, available: !!row.available}));
  }

  imageChunk(resultId: number, imageId: number, offset: number) {
    if (![resultId,imageId,offset].every(Number.isSafeInteger) || offset < 0 || offset % INBOX_IMAGE_CHUNK_BYTES)
      throw bad("图片请求无效");
    const row = this.db.query<{chunk:Uint8Array | null; size: number}, [number,number,number,number]>(
      "SELECT substr(data,?,?) AS chunk,size FROM inbox_images WHERE resultId=? AND id=?"
    ).get(offset + 1, INBOX_IMAGE_CHUNK_BYTES, resultId, imageId);
    if (!row || !row.chunk) throw new HarelayError("not_found", "图片已过期或不存在");
    if (offset >= row.size) throw bad("图片位置无效");
    return Buffer.from(row.chunk).toString("base64");
  }

  version() {
    return this.db.query<{data_version: number}, []>("PRAGMA data_version").get()!.data_version;
  }
  define(sid: string, spec: TaskDefinition, now = Date.now(), context?: Context) {
    const name = taskName(spec.name);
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
  rename(id: string, newName: string) {
    const name = taskName(newName);
    return this.db.transaction(() => {
      const task = this.get(id);
      if (task.name !== name) {
        if (this.db.query("SELECT 1 FROM tasks WHERE sid=? AND name=?").get(task.sid, name))
          throw new HarelayError("conflict", "这个会话已有同名任务");
        this.db.run("UPDATE tasks SET name=? WHERE runSid=?", [name, id]);
      }
      return name;
    }).immediate();
  }
  action(sid: string, name: string, action: "run" | "delete", runSid: string | null = null) {
    if (typeof name !== "string") throw bad("任务名无效");
    if (action !== "delete" && action !== "run") throw bad("未知任务操作");
    const result =
      action === "delete"
        ? this.db.run("DELETE FROM tasks WHERE sid=? AND name=? AND runSid=coalesce(?,runSid) AND status!='running'", [sid, name, runSid])
        : this.db.run("UPDATE tasks SET queued=1 WHERE sid=? AND name=? AND runSid=coalesce(?,runSid) AND paused=0 AND status!='running'", [sid, name, runSid]);
    if (!result.changes) throw new HarelayError("conflict", action === "run" ? "任务已暂停、正在执行或已删除" : "任务正在执行或已删除");
  }
  private taskIdByName(name: string, sid: string | null = null) {
    // Session tools can manage the task they are running in and the tasks they created.
    const matches = this.db.query<{ runSid: string }, [string, string | null]>(
      "SELECT runSid FROM tasks WHERE name=?1 AND (?2 IS NULL OR sid=?2 OR runSid=?2) LIMIT 2",
    ).all(taskName(name), sid);
    if (!matches.length) throw new HarelayError("not_found", "找不到指定名称的任务");
    if (matches.length > 1) throw new HarelayError("conflict", sid
      ? "当前任务与它创建的任务同名。操作当前任务时请省略名称，要操作其他任务请使用工作机命令和任务 ID。"
      : "有多个同名任务。用 harelay tasks list 查看 ID，再用 --id 指定任务。");
    return matches[0].runSid;
  }
  setPaused(target: string | { name: string; sessionId?: string }, paused: boolean, now = Date.now()) {
    return this.db.transaction(() => {
      const id = typeof target === "string" ? target : this.taskIdByName(target.name, target.sessionId);
      const task = this.get(id);
      if (!!task.paused !== paused) {
        let nextAt = task.nextAt;
        if (!paused && nextAt !== null && task.everyMinutes && nextAt < now) {
          const interval = task.everyMinutes * 60_000;
          nextAt += Math.ceil((now - nextAt) / interval) * interval;
        }
        this.db.run("UPDATE tasks SET paused=?,queued=0,nextAt=? WHERE runSid=?", [Number(paused), nextAt, id]);
      }
      return { id, name: task.name, paused };
    }).immediate();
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
  finish({ runSid }: { runSid: string }, state: "completed" | "interrupted" | "failed", detail: string) {
    return this.db.transaction(() => {
      const row = this.db.query<{name: string}, [string,string,string]>(
        "UPDATE tasks SET status=?,detail=? WHERE runSid=? AND status='running' RETURNING name"
      ).get(state, detail.slice(0,500), runSid);
      if (!row) return false;
      const result = this.db.run("INSERT INTO results(taskId,name,at,status,body) VALUES(?,?,?,?,?)",
        [runSid, row.name, Date.now(), state, detail]);
      this.db.run("UPDATE inbox_images SET resultId=? WHERE sid=? AND resultId IS NULL", [result.lastInsertRowid, runSid]);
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
