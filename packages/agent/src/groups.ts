import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  publicKeyOf,
  type GroupEntry,
  type GroupInfo,
  type GroupMember,
  type GroupPost,
  type GroupState,
} from "@harelay/protocol";
import { HarelayError } from "./errors";
import { openPrivateDatabase } from "./store";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export function groupId(v: string) {
  if (typeof v !== "string" || !uuid.test(v))
    throw new HarelayError("bad_request", "无效的群或记录编号");
  return v;
}
export function groupText(v: string, max: number) {
  if (typeof v !== "string" || !v.trim() || v.length > max)
    throw new HarelayError("bad_request", "群信息为空或太长");
  return v.trim();
}
export function memberInfo(m: GroupMember): GroupMember {
  if (!m || typeof m.worker !== "string" || !publicKeyOf(m.worker))
    throw new HarelayError("bad_request", "工作机身份无效");
  return {
    id: groupId(m.id),
    worker: m.worker,
    bot: groupId(m.bot),
    project: groupId(m.project),
    name: groupText(m.name, 60),
  };
}
function groupInfo(v: GroupInfo): GroupInfo {
  if (!Array.isArray(v?.members) || !v.members.length || v.members.length > 16)
    throw new HarelayError("bad_request", "每群可有 1 至 16 个 Bot");
  const members = v.members.map(memberInfo);
  if (
    new Set(members.map((m) => m.id)).size !== members.length ||
    new Set(members.map((m) => m.worker + "/" + m.bot)).size !==
      members.length ||
    !members.some((m) => m.id === v.lead)
  )
    throw new HarelayError("bad_request", "成员重复或对接 Bot 无效");
  return {
    id: groupId(v.id),
    name: groupText(v.name, 80),
    lead: v.lead,
    members,
  };
}
const PAGE = 16,
  FILE_LIMIT = 2 * 1024 * 1024,
  CHUNK = 192 * 1024;
type Stored = Omit<GroupEntry, "file"> & { file: string | null };
const decode = ({ file, ...row }: Stored): GroupEntry =>
  file ? { ...row, file: JSON.parse(file) } : row;
const conflict = (s: string) => new HarelayError("conflict", s);
export class GroupRoom {
  private db;
  constructor(readonly dir: string) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.db = openPrivateDatabase(dir, "group.sqlite");
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS config(id INTEGER PRIMARY KEY, info TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1);
      CREATE TRIGGER IF NOT EXISTS config_changed AFTER UPDATE OF info ON config BEGIN UPDATE config SET revision=revision+1; END;
      CREATE TABLE IF NOT EXISTS entries(seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, at INTEGER NOT NULL,
        author TEXT NOT NULL,device TEXT NOT NULL,kind TEXT NOT NULL,text TEXT NOT NULL,target TEXT,parent TEXT,
        state TEXT,sid TEXT,file TEXT,spec TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS by_member ON entries(target,state,seq);
      CREATE TRIGGER IF NOT EXISTS entry_added AFTER INSERT ON entries BEGIN UPDATE config SET revision=revision+1; END;
      CREATE TRIGGER IF NOT EXISTS entry_updated AFTER UPDATE OF state ON entries BEGIN UPDATE config SET revision=revision+1; END;
      CREATE VIRTUAL TABLE IF NOT EXISTS search USING fts5(text, tokenize='trigram');
      CREATE TRIGGER IF NOT EXISTS entries_search AFTER INSERT ON entries BEGIN INSERT INTO search(rowid,text) VALUES(new.seq,new.text); END;`);
  }
  close() {
    this.db.close();
  }
  get info(): GroupInfo {
    const r = this.db
      .query<{ info: string }, []>("SELECT info FROM config WHERE id=1")
      .get();
    if (!r) throw new HarelayError("not_found", "群不存在");
    return JSON.parse(r.info);
  }
  configure(input: GroupInfo, create = false) {
    const info = groupInfo(input),
      spec = JSON.stringify(info);
    if (create) {
      this.db.run("INSERT OR IGNORE INTO config(id,info) VALUES(1,?)", [spec]);
      if (JSON.stringify(this.info) !== spec) throw conflict("群编号已存在");
    } else this.db.run("UPDATE config SET info=? WHERE id=1", [spec]);
  }
  member(id: string) {
    const m = this.info.members.find((m) => m.id === id);
    if (!m) throw new HarelayError("not_found", "Bot 已离群");
    return m;
  }
  change(m: GroupMember, action: "add" | "remove" | "lead") {
    const info = this.info;
    if (action === "add") {
      const member = memberInfo(m),
        old = info.members.find((x) => x.id === member.id);
      if (old && JSON.stringify(old) === JSON.stringify(member)) return;
      this.configure({ ...info, members: [...info.members, member] });
    } else if (action === "lead") {
      this.configure({ ...info, lead: this.member(m.id).id });
    } else if (action === "remove") {
      if (info.lead === m.id) throw conflict("请先更换对接 Bot");
      this.db
        .transaction(() => {
          this.configure({
            ...info,
            members: info.members.filter((x) => x.id !== m.id),
          });
          this.db.run(
            "UPDATE entries SET state='interrupted' WHERE target=? AND state IN ('running','queued')",
            [m.id],
          );
        })
        .immediate();
    } else throw conflict("未知的成员操作");
  }
  private rows(sql: string, params: (number | string)[]) {
    return this.db
      .query<Stored, (number | string)[]>(
        `SELECT seq,id,at,author,device,kind,text,target,parent,state,sid,file FROM entries ${sql}`,
      )
      .all(...params)
      .map(decode);
  }
  revision() {
    return this.db
      .query<{ revision: number }, []>("SELECT revision FROM config WHERE id=1")
      .get()!.revision;
  }
  pending() {
    return this.db
      .query<{ n: number }, []>(
        "SELECT count(*) AS n FROM entries WHERE state='open'",
      )
      .get()!.n;
  }
  page(before = Number.MAX_SAFE_INTEGER, search = "") {
    if (
      !Number.isSafeInteger(before) ||
      before < 1 ||
      typeof search !== "string" ||
      search.length > 200
    )
      throw conflict("查询条件无效");
    const term = search.trim();
    let rows: GroupEntry[];
    if (Array.from(term).length >= 3)
      rows = this.rows(
        "WHERE seq<? AND seq IN (SELECT rowid FROM search WHERE search MATCH ?) ORDER BY seq DESC LIMIT ?",
        [before, '"' + term.replaceAll('"', '""') + '"', PAGE + 1],
      );
    else if (term)
      rows = this.rows(
        "WHERE seq<? AND instr(lower(text),lower(?))>0 ORDER BY seq DESC LIMIT ?",
        [before, term, PAGE + 1],
      );
    else
      rows = this.rows("WHERE seq<? ORDER BY seq DESC LIMIT ?", [
        before,
        PAGE + 1,
      ]);
    const open = this.rows(
      "WHERE state IN ('open','running','queued') ORDER BY seq LIMIT 32",
      [],
    ).map((r) => ({ ...r, text: r.text.slice(0, 220) }));
    return {
      info: this.info,
      entries: rows.slice(0, PAGE).reverse(),
      open,
      more: rows.length > PAGE,
    };
  }
  post(device: string, author: string, p: GroupPost) {
    const id = groupId(p.id),
      text = groupText(p.text, 6000);
    if (
      !["message", "task", "note", "decision", "question", "reply"].includes(
        p.kind,
      )
    )
      throw conflict("无效消息类型");
    const spec = JSON.stringify([
      author,
      device,
      p.kind,
      text,
      p.target || "",
      p.parent || "",
      p.file?.hash || "",
      p.file?.name || "",
    ]);
    return this.db
      .transaction(() => {
        const old = this.db
          .query<{ spec: string }, [string]>(
            "SELECT spec FROM entries WHERE id=?",
          )
          .get(id);
        if (old) {
          if (old.spec !== spec) throw conflict("消息编号已被使用");
          return;
        }
        if (p.target && !["task", "message"].includes(p.kind))
          throw conflict("该消息类型不接受接手成员");
        if (author !== "human" && p.kind === "task") {
          const parent =
            p.parent &&
            this.rows("WHERE id=? AND target=?", [
              groupId(p.parent),
              author,
            ])[0];
          if (!parent || !p.target || p.target === author)
            throw conflict("请在分配给自己的任务中指定另一位成员");
          const chain = this.db
            .query<{ n: number }, [string]>(
              `WITH RECURSIVE ancestors(id,parent,depth) AS (
          SELECT id,parent,1 FROM entries WHERE id=? UNION ALL
          SELECT e.id,e.parent,a.depth+1 FROM entries e JOIN ancestors a ON a.parent=e.id WHERE a.depth<5
        ) SELECT max(depth) AS n FROM ancestors`,
            )
            .get(parent.id);
          if (
            (chain?.n ?? 0) >= 4 ||
            this.db
              .query<{ n: number }, [string]>(
                "SELECT count(*) AS n FROM entries WHERE parent=? AND kind='task'",
              )
              .get(parent.id)!.n >= 8
          )
            throw conflict("本次任务的分工已达上限，请交给操作者确认");
        }
        let target = p.target ? this.member(p.target).id : null;
        if (p.kind === "task" || p.kind === "message")
          target ??= this.info.lead;
        if (p.kind === "decision" && p.parent) {
          const question = this.rows("WHERE id=? AND kind='question'", [
            groupId(p.parent),
          ])[0];
          if (!question || question.state !== "open")
            throw conflict("这个问题已处理");
          this.db.run("UPDATE entries SET state='completed' WHERE id=?", [
            p.parent,
          ]);
          target =
            this.info.members.find((m) => m.id === question.author)?.id ?? null;
        }
        let file = null;
        if (p.file) {
          const path = this.filePath(p.file.hash);
          if (!existsSync(path) || statSync(path).size !== p.file.size)
            throw conflict("附件尚未上传完成");
          file = JSON.stringify({
            hash: p.file.hash,
            name: groupText(p.file.name, 160),
            size: p.file.size,
          });
        }
        const state = p.kind === "question" ? "open" : target ? "queued" : null;
        this.db.run(
          "INSERT INTO entries(id,at,author,device,kind,text,target,parent,state,file,spec) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
          [
            id,
            Date.now(),
            author,
            device,
            p.kind,
            text,
            target,
            p.parent ?? null,
            state,
            file,
            spec,
          ],
        );
      })
      .immediate();
  }
  next(member: string) {
    const item = this.rows(
      "WHERE target=? AND state IN ('queued','running') ORDER BY seq LIMIT 1",
      [member],
    )[0];
    if (!item) return;
    const history = this.rows("WHERE seq<? ORDER BY seq DESC LIMIT 20", [
      item.seq,
    ]).reverse();
    const notes = this.rows(
      "WHERE seq<? AND kind IN ('note','decision') ORDER BY seq DESC LIMIT 8",
      [item.seq],
    ).reverse();
    const info = this.info;
    const format = (e: GroupEntry) =>
      `#${e.seq} ${e.author === "human" ? "操作者" : (info.members.find((m) => m.id === e.author)?.name ?? "Bot")}: ${e.text.slice(0, 1500)}`;
    return {
      id: item.id,
      text: [
        `群：${this.info.name}；本次身份：${this.member(member).name}`,
        "群成员（委派时用成员编号）：",
        ...this.info.members.map((m) => m.name + " " + m.id),
        "最近的群笔记和决定：",
        ...notes.map(format),
        "最近的群消息：",
        ...history.map(format),
        "本次请求：" + item.text,
        "请在群里回复。需要分工、请人决定或记录结论时使用群工具。",
      ].join("\n"),
    };
  }
  receipt(
    member: GroupMember,
    id: string,
    state: GroupState,
    text: string,
    sid?: string,
  ) {
    if (
      !["running", "completed", "failed", "interrupted"].includes(state) ||
      typeof text !== "string" ||
      text.length > 6000 ||
      (sid && !uuid.test(sid))
    )
      throw conflict("无效的群任务回执");
    return this.db
      .transaction(() => {
        const updated = this.db.run(
          "UPDATE entries SET state=?,sid=coalesce(?,sid) WHERE id=? AND target=? AND state IN ('queued','running') AND state!=?",
          [state, sid ?? null, groupId(id), member.id, state],
        );
        if (!updated.changes || state === "running") return !!updated.changes;
        this.post(member.worker, member.id, {
          id: crypto.randomUUID(),
          kind: "reply",
          parent: id,
          text: text.trim() || state,
        });
        return true;
      })
      .immediate();
  }
  private filePath(hash: string) {
    if (typeof hash !== "string" || !/^[0-9a-f]{64}$/.test(hash))
      throw conflict("附件编号无效");
    return join(this.dir, "attachments", hash);
  }
  chunk(hash: string, offset: number, data?: string, size?: number) {
    const path = this.filePath(hash);
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      offset >= FILE_LIMIT ||
      offset % CHUNK
    )
      throw conflict("附件分块位置无效");
    if (data === undefined) {
      if (!existsSync(path)) throw new HarelayError("not_found", "附件不存在");
      return readFileSync(path)
        .subarray(offset, offset + CHUNK)
        .toString("base64");
    }
    if (
      !Number.isSafeInteger(size) ||
      size! <= 0 ||
      size! > FILE_LIMIT ||
      offset >= size! ||
      typeof data !== "string" ||
      data.length > (4 * CHUNK) / 3 + 4
    )
      throw conflict("附件最大 2 MiB");
    if (existsSync(path)) return "";
    const buf = Buffer.from(data, "base64");
    if (buf.length !== Math.min(CHUNK, size! - offset))
      throw conflict("附件数据不完整");
    mkdirSync(join(this.dir, "attachments"), { recursive: true, mode: 0o700 });
    const part = path + ".part";
    const length = existsSync(part) ? statSync(part).size : 0;
    if (offset > length) throw conflict("请从头重传附件");
    if (offset === length || offset === 0)
      writeFileSync(part, buf, { flag: offset ? "a" : "w", mode: 0o600 });
    if (statSync(part).size === size) {
      if (
        createHash("sha256").update(readFileSync(part)).digest("hex") !== hash
      )
        throw conflict("附件校验失败");
      renameSync(part, path);
    }
    return "";
  }
}

export class GroupCatalog {
  readonly rooms = new Map<string, GroupRoom>();
  private dir: string;
  constructor(home: string) {
    this.dir = join(home, "groups");
    if (existsSync(this.dir))
      for (const id of readdirSync(this.dir)) {
        if (uuid.test(id) && existsSync(join(this.dir, id, "group.sqlite")))
          this.rooms.set(id, new GroupRoom(join(this.dir, id)));
      }
  }
  get(id: string) {
    const room = this.rooms.get(groupId(id));
    if (!room) throw new HarelayError("not_found", "找不到群");
    return room;
  }
  create(input: GroupInfo) {
    const info = groupInfo(input);
    if (!this.rooms.has(info.id) && this.rooms.size >= 64)
      throw conflict("工作机最多托管 64 个群");
    const room =
      this.rooms.get(info.id) ?? new GroupRoom(join(this.dir, info.id));
    room.configure(info, true);
    this.rooms.set(info.id, room);
    return room;
  }
  close() {
    for (const room of this.rooms.values()) room.close();
  }
}
