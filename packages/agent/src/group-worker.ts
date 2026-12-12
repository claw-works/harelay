import { openPrivateDatabase } from "./store";
import { groupId, memberInfo } from "./groups";
import { publicKeyOf, type GroupMember, type GroupPost, type GroupState } from "@harelay/protocol";
import { HarelayError } from "./errors";

export interface Binding {
  member: string;
  room: string;
  host: string;
  bot: string;
  project: string;
  sid: string;
}
export interface GroupResult {
  id: string;
  state: GroupState;
  text: string;
  sid: string;
}
export type GroupOperation = {
  id: string;
  post?: GroupPost;
  search?: string;
  approval?: { job: string; question: string; request: string; text: string; resolved?: "allow" | "deny" };
  chunk?: { hash: string; offset: number; size?: number; data?: string };
};
export class GroupWorkerStore {
  readonly db;
  constructor(home: string) {
    this.db = openPrivateDatabase(home, "group-worker.sqlite");
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS bindings(member TEXT PRIMARY KEY, room TEXT NOT NULL, host TEXT NOT NULL,
        bot TEXT NOT NULL,project TEXT NOT NULL,sid TEXT NOT NULL UNIQUE, UNIQUE(host,room,bot));
      CREATE TABLE IF NOT EXISTS runs(member TEXT NOT NULL,id TEXT NOT NULL,sid TEXT NOT NULL,state TEXT NOT NULL,
        text TEXT NOT NULL DEFAULT '',acked INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(member,id));
      CREATE TABLE IF NOT EXISTS operations(id TEXT PRIMARY KEY,member TEXT NOT NULL, command TEXT NOT NULL,
        answer TEXT, at INTEGER NOT NULL);`);
  }
  recover() {
    this.db.run(
      "UPDATE runs SET state='interrupted',text='工作机重启，请核对会话后再安排任务。' WHERE state='running'",
    );
  }
  bind(host: string, room: string, m: GroupMember) {
    memberInfo(m);
    groupId(room);
    if (typeof host !== "string" || !publicKeyOf(host)) throw new HarelayError("bad_request", "托管机身份无效");
    const old = this.binding(m.id);
    if (old) {
      if (old.host !== host || old.room !== room || old.bot !== m.bot || old.project !== m.project)
        throw new HarelayError("conflict", "成员编号已使用");
      return;
    }
    return this.db
      .transaction(() => {
        const stale = this.db
          .query<Binding, [string, string, string]>("SELECT * FROM bindings WHERE host=? AND room=? AND bot=?")
          .get(host, room, m.bot);
        if (stale) this.remove(stale);
        this.db.run("INSERT INTO bindings VALUES(?,?,?,?,?,?)", [
          m.id,
          room,
          host,
          m.bot,
          m.project,
          crypto.randomUUID(),
        ]);
        return stale;
      })
      .immediate();
  }
  binding(member: string) {
    return this.db.query<Binding, [string]>("SELECT * FROM bindings WHERE member=?").get(member);
  }
  forSession(sid: string) {
    return this.db.query<Binding, [string]>("SELECT * FROM bindings WHERE sid=?").get(sid);
  }
  all() {
    return this.db.query<Binding, []>("SELECT * FROM bindings").all();
  }
  latest(member: string) {
    return this.db
      .query<GroupResult, [string]>(
        "SELECT id,state,text,sid FROM runs WHERE member=? AND acked=0 ORDER BY (state='running'),rowid LIMIT 1",
      )
      .get(member);
  }
  enqueue(sid: string, cmd: Omit<GroupOperation, "id">) {
    const b = this.forSession(sid);
    if (!b) throw new HarelayError("forbidden", "此会话未加入群");
    const id = crypto.randomUUID();
    const parent = this.db
      .query<{ id: string }, [string]>("SELECT id FROM runs WHERE sid=? AND state='running'")
      .get(sid)?.id;
    const op: GroupOperation = cmd.post ? { id, post: { ...cmd.post, id, parent } } : { ...cmd, id };
    this.db.run("DELETE FROM operations WHERE answer IS NOT NULL AND at<?", [Date.now() - 7 * 86400000]);
    this.db.run("INSERT INTO operations VALUES(?,?,?,NULL,?)", [id, b.member, JSON.stringify(op), Date.now()]);
    return id;
  }
  async answer(id: string) {
    for (let i = 0; i < 80; i++) {
      const row = this.db
        .query<{ answer: string | null }, [string]>("SELECT answer FROM operations WHERE id=?")
        .get(id);
      if (row?.answer) {
        this.db.run("DELETE FROM operations WHERE id=?", [id]);
        return JSON.parse(row.answer);
      }
      await Bun.sleep(250);
    }
    return { status: "待托管机确认", id };
  }
  operation(member: string): GroupOperation | undefined {
    const row = this.db
      .query<{ command: string }, [string]>(
        "SELECT command FROM operations WHERE member=? AND answer IS NULL ORDER BY rowid LIMIT 1",
      )
      .get(member);
    return row ? JSON.parse(row.command) : undefined;
  }
  operationReply(member: string, id: string, answer: unknown) {
    return this.db.run("UPDATE operations SET answer=?,command='{}' WHERE member=? AND id=? AND answer IS NULL", [
      JSON.stringify(answer),
      member,
      id,
    ]).changes;
  }
  remove(b: Binding) {
    this.db
      .transaction(() => {
        this.db.run("DELETE FROM bindings WHERE member=?", [b.member]);
        this.db.run("UPDATE operations SET answer=? WHERE member=? AND answer IS NULL", [
          JSON.stringify({ error: "已离群" }),
          b.member,
        ]);
      })
      .immediate();
  }
  record(b: Binding, id: string, state: GroupState, text = "") {
    this.db.run(
      `INSERT INTO runs(member,id,sid,state,text) VALUES(?,?,?,?,?) ON CONFLICT(member,id) DO UPDATE SET
      state=excluded.state,text=excluded.text WHERE runs.state='running'`,
      [b.member, groupId(id), b.sid, state, text.slice(-6000)],
    );
  }
  ack(member: string, id: string) {
    this.db.run("UPDATE runs SET acked=1 WHERE member=? AND id=? AND state!='running'", [member, id]);
  }
  seen(member: string, id: string) {
    return !!this.db.query("SELECT 1 FROM runs WHERE member=? AND id=?").get(member, id);
  }
}
