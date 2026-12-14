import type { Database } from "bun:sqlite";
import { openPrivateDatabase } from "./store";
import type { ChatImage, QueueEntry, SessionState, Transfer } from "@harelay/protocol";
import { HarelayError } from "./errors";

import { FileLibrary } from "./file-library";
import { Transfers } from "./transfers";

interface Row {
  id: string;
  sid: string;
  sender: string;
  text: string;
  images: string;
  state: string;
  error: string;
}
interface QueueHost {
  state(sid: string): SessionState | undefined;
  paired(id: string): boolean;
  send(sid: string, text: string, images: ChatImage[], onDispatch?: () => void): Promise<void>;
  changed(): void;
}

/** The durable sending marker makes an ambiguous delivery visible after a crash. Never automatically replay it. */
export class MessageQueue {
  private db: Database;
  readonly library: FileLibrary;
  readonly transfers: Transfers;
  private running = false;
  private again = new Set<string>();
  private drains = new Map<string, Promise<void>>();
  constructor(
    home: string,
    private host: QueueHost,
    libraryLimit?: number,
  ) {
    this.db = openPrivateDatabase(home, "queue.sqlite");
    this.db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY, sid TEXT NOT NULL, sender TEXT NOT NULL, text TEXT NOT NULL, images TEXT NOT NULL,
        imageCount INTEGER NOT NULL, state TEXT NOT NULL, error TEXT NOT NULL DEFAULT '', created INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS by_session ON messages(sid, state);
      UPDATE messages SET state='failed', error='工作机重启，无法确认是否已发送。请核对会话记录后重试。' WHERE state='sending';`);
    this.library = new FileLibrary(this.db,home,libraryLimit);
    this.library.collect();
    this.transfers = new Transfers(this.db);
  }
  start() {
    this.running = true;
    for (const sid of this.pending().keys()) {
      if (this.host.state(sid)) this.schedule(sid);
      else this.discardSession(sid);
    }
  }
  async stop() {
    this.running = false;
    await Promise.all(this.drains.values());
  }
  acceptTransfer(t: Transfer, sid: string, sender: string, worktree?: string) {
    return this.db.transaction(() => {
      const existing = this.transfers.existing("in", t);
      if (existing) return existing;
      if (this.db.query("SELECT 1 FROM messages WHERE id=?").get(t.id)) throw new HarelayError("conflict","转交编号已使用");
      const receipt = this.transfers.save("in", t, sid);
      const header = ["[跨工作机转交] " + t.title, t.commit && "目标 Git commit: " + t.commit].filter(Boolean);
      if (worktree) {
        header.push("本次任务的工作目录（独立 Git worktree）: " + JSON.stringify(worktree),
          "请在此目录核对 git rev-parse HEAD 与目标提交一致，再在此目录执行本次任务的命令、读写和测试。若无法访问该目录或版本不符，请停止并回报原因。");
      }
      this.add(sid,sender,t.id,header.join("\n") + "\n\n" + t.text,[]);
      return receipt;
    }).immediate();
  }
  discardSession(sid: string) {
    this.transfers.archive(sid);
    this.db.run("UPDATE messages SET state='done', text='', images='[]' WHERE sid=? AND state!='done'", [sid]);
    this.host.changed();
  }
  pending(): Map<string, QueueEntry[]> {
    const bySession = new Map<string, QueueEntry[]>();
    const rows = this.db
      .query<QueueEntry & { sid: string }, []>(
        `SELECT sid, id, substr(text,1,120) AS text, imageCount, state, error
      FROM messages WHERE state!='done' ORDER BY rowid`,
      )
      .all();
    for (const { sid, ...entry } of rows) {
      const entries = bySession.get(sid) ?? [];
      entries.push(entry);
      bySession.set(sid, entries);
    }
    return bySession;
  }
  entries(sid: string): QueueEntry[] {
    return this.db
      .query<QueueEntry, [string]>(
        `SELECT id, substr(text,1,120) AS text, imageCount, state, error
      FROM messages WHERE sid=? AND state!='done' ORDER BY rowid`,
      )
      .all(sid);
  }
  add(sid: string, sender: string, id: string, text: string, images: ChatImage[], files: string[] = []) {
    if (
      typeof id !== "string" ||
      !/^[\w-]{16,80}$/.test(id) ||
      !Array.isArray(files) ||
      typeof text !== "string" ||
      (!text.trim() && !images.length && !files.length)
    )
      throw new HarelayError("bad_request", "排队消息无效");
    const existing = this.db
      .query<Pick<Row, "sid" | "sender">, [string]>("SELECT sid,sender FROM messages WHERE id=?")
      .get(id);
    if (existing) {
      if (existing.sid !== sid || existing.sender !== sender) throw new HarelayError("conflict", "消息编号已使用");
      return;
    }
    if (!this.host.state(sid)) throw new HarelayError("no_session", "会话不存在");
    this.db.run("DELETE FROM messages WHERE state='done' AND created < ?", [Date.now() - 30 * 86400_000]);
    const count = this.db.query<{ n: number }, []>("SELECT count(*) AS n FROM messages WHERE state!='done'").get()!
      .n;
    if (count >= 128 || this.entries(sid).length >= 24) throw new HarelayError("busy", "工作机的消息队列已满");
    this.db.transaction(() => {
      const content = this.library.attach(sid, text, files);
      this.db.run(
        "INSERT INTO messages(id,sid,sender,text,images,imageCount,state,created) VALUES (?,?,?,?,?,?,'waiting',?)",
        [id, sid, sender, content, JSON.stringify(images), images.length, Date.now()],
      );
    }).immediate();
    this.host.changed();
    this.schedule(sid);
  }
  edit(sid: string, id: string, retry: boolean) {
    if (retry && this.db.query("SELECT 1 FROM transfers WHERE direction='in' AND sid=? AND id=?").get(sid,id))
      throw new HarelayError("conflict","请核对这次转交的记录，重新执行时从来源会话发起新转交。");
    const result = retry
      ? this.db.run("UPDATE messages SET state='waiting', error='' WHERE sid=? AND id=? AND state='failed'", [
          sid,
          id,
        ])
      : this.db.run(
          "UPDATE messages SET state='done', text='', images='[]' WHERE sid=? AND id=? AND state IN ('waiting','failed')",
          [sid, id],
        );
    if (!result.changes) throw new HarelayError("conflict", "消息状态已变化，请刷新队列");
    this.host.changed();
    if (!retry) this.transfers.queueFailed(id,"转交已从队列撤回。");
    this.schedule(sid);
  }
  schedule(sid: string) {
    if (!this.running) return;
    if (this.drains.has(sid)) {
      this.again.add(sid);
      return;
    }
    const task = Promise.resolve()
      .then(() => this.drain(sid))
      .finally(() => {
        this.drains.delete(sid);
        if (this.again.delete(sid)) this.schedule(sid);
      });
    this.drains.set(sid, task);
  }
  private async drain(sid: string) {
    while (this.running) {
      const row = this.db
        .query<Row, [string]>("SELECT * FROM messages WHERE sid=? AND state!='done' ORDER BY rowid LIMIT 1")
        .get(sid);
      if (!row || row.state !== "waiting") return;
      const state = this.host.state(sid);
      if (!state) {
        this.discardSession(sid);
        return;
      }
      if (state === "running" || state === "waiting_approval") return;
      this.db.run("UPDATE messages SET state='sending' WHERE id=?", [row.id]);
      try {
        if (!this.host.paired(row.sender)) throw Error("发送设备已解除配对");
        if (state !== "idle" && state !== "dormant") throw Error("会话已关闭，请先恢复会话");
        await this.host.send(sid, row.text, JSON.parse(row.images), () => this.transfers.begin(sid,row.id));
        this.db.run("UPDATE messages SET state='done', text='', images='[]' WHERE id=?", [row.id]);
      } catch (e) {
        const busy = e instanceof HarelayError && e.code === "busy";
        this.db.run("UPDATE messages SET state=?, error=? WHERE id=? AND state='sending'", [
          busy ? "waiting" : "failed",
          busy ? "" : String(e).slice(0, 300),
          row.id,
        ]);
        if (!busy) this.transfers.queueFailed(row.id,String(e));
        this.host.changed();
        return;
      }
      this.host.changed();
    }
  }
}
