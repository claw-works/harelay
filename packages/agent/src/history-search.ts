import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { openPrivateDatabase } from "./store";
import type { HarnessEvent, HistoryHit, SessionRecord } from "@harelay/protocol";
import { HarelayError } from "./errors";
import type { HarnessAdapter } from "./adapters/types";

interface Message {
  id: number;
  sid: string;
  role: "user" | "assistant";
  body: string;
}

/** The worker indexes message bodies only. Replay and live delivery of the same text share a result. */
export class HistorySearch {
  private db: Database;
  private partial = new Map<string, string>();
  private importing = new Map<string, Promise<void>>();
  constructor(home: string) {
    this.db = openPrivateDatabase(home, "history.sqlite");
    this.db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS bodies (
        id INTEGER PRIMARY KEY, sid TEXT NOT NULL, role TEXT NOT NULL, digest TEXT NOT NULL, body TEXT NOT NULL,
        UNIQUE(sid,role,digest));
      CREATE TABLE IF NOT EXISTS imported (sid TEXT PRIMARY KEY, resume TEXT NOT NULL);`);
  }
  private put(sid: string, role: Message["role"], body: string) {
    if (!body.trim()) return;
    const digest = createHash("sha256").update(body).digest("hex");
    this.db.run("INSERT OR IGNORE INTO bodies(sid,role,digest,body) VALUES(?,?,?,?)", [sid, role, digest, body]);
  }
  record(sid: string, ev: HarnessEvent, partial = this.partial) {
    if (ev.k === "text_delta") {
      const next = (partial.get(sid) ?? "") + ev.text;
      if (next.length >= 65536) {
        this.put(sid, "assistant", next);
        partial.delete(sid);
      } else partial.set(sid, next);
      return;
    }
    const pending = partial.get(sid);
    if (pending && ev.k !== "text") this.put(sid, "assistant", pending);
    partial.delete(sid);
    if (ev.k === "user_text" || ev.k === "text")
      this.put(sid, ev.k === "user_text" ? "user" : "assistant", ev.text);
  }
  private async backfill(s: SessionRecord, adapter: HarnessAdapter | undefined) {
    if (!s.resumeId || !adapter?.readHistory) return;
    const resume = s.resumeId;
    if (this.db.query("SELECT 1 FROM imported WHERE sid=? AND resume=?").get(s.id, resume)) return;
    let task = this.importing.get(s.id);
    if (!task) {
      task = adapter
        .readHistory(s.cwd, resume)
        .then((events) => {
          const partial = new Map<string, string>();
          this.db.transaction(() => {
            for (const ev of events) this.record(s.id, ev, partial);
            this.record(s.id, { k: "turn_end", status: "completed" }, partial);
            this.db.run("INSERT OR REPLACE INTO imported VALUES(?,?)", [s.id, resume]);
          })();
        })
        .finally(() => this.importing.delete(s.id));
      this.importing.set(s.id, task);
    }
    await task;
  }
  async search(
    records: SessionRecord[],
    adapters: HarnessAdapter[],
    query: string,
    offset: number,
    before?: number,
  ) {
    if (
      typeof query !== "string" ||
      !query.trim() ||
      query.length > 160 ||
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      (before !== undefined && (!Number.isSafeInteger(before) || before < 1))
    )
      throw new HarelayError("bad_request", "请输入 1 至 160 字的搜索词");
    const list = records
      .filter((s) => !s.archived)
      .sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
    const hits: HistoryHit[] = [];
    let unavailable = 0;
    const page = list.slice(offset, offset + 6);
    for (const [i, s] of page.entries()) {
      const adapter = adapters.find((a) => a.name === s.harness);
      try {
        await this.backfill(s, adapter);
      } catch {
        unavailable++;
      }
      const rows = this.db
        .query<Message & { pos: number }, [string, string, number]>(
          `SELECT id,sid,role,body,instr(lower(body),lower(?1)) AS pos
        FROM bodies WHERE sid=?2 AND pos>0 AND id<?3 ORDER BY id DESC LIMIT 21`,
        )
        .all(query.trim(), s.id, (i === 0 ? before : undefined) ?? Number.MAX_SAFE_INTEGER);
      for (const r of rows.slice(0, 20)) {
        // SQLite counts Unicode characters, as opposed to JavaScript UTF-16 code units.
        const chars = Array.from(r.body);
        hits.push({
          sid: s.id,
          id: r.id,
          title: s.title,
          role: r.role,
          snippet: chars.slice(Math.max(0, r.pos - 65), r.pos + 150).join(""),
        });
      }
      if (rows.length > 20) return { hits, unavailable, next: offset + i, before: rows[19].id };
      if (
        s.resumeId &&
        !adapter?.readHistory &&
        !this.db.query("SELECT 1 FROM bodies WHERE sid=? LIMIT 1").get(s.id)
      )
        unavailable++;
    }
    return { hits, unavailable, next: offset + page.length < list.length ? offset + page.length : undefined };
  }
  message(sid: string, id: number, query: string) {
    if (!Number.isSafeInteger(id) || typeof query !== "string" || query.length > 160)
      throw new HarelayError("bad_request", "无效的消息");
    const row = this.db.query<Message, [string, number]>("SELECT * FROM bodies WHERE sid=? AND id=?").get(sid, id);
    if (!row) throw new HarelayError("not_found", "找不到这条消息");
    const pos = Math.max(0, row.body.toLowerCase().indexOf(query.toLowerCase()));
    const start = Math.max(0, pos - 8000);
    return { text: row.body.slice(start, start + 24000), truncated: start > 0 || row.body.length > 24000 };
  }
}
