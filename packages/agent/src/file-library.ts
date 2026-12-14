import type { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  fchmodSync,
  lstatSync,
  fstatSync,
  fsyncSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";
import {
  ATTACHMENT_MARK,
  DEFAULT_LIBRARY_LIMIT,
  LIBRARY_CHUNK,
  type LibraryFile,
  type LibraryKind,
  type LibraryOperation,
} from "@harelay/protocol";
import { hasGitSegment, isWithin, realpathPlain } from "./paths";
import { checkDirectory, LibraryFolders, libraryName as filename } from "./library-folders";
import { HarelayError } from "./errors";

const invalid = (s: string) => new HarelayError("bad_request", s);
const missing = () => new HarelayError("not_found", "文件不存在或已移除");
const columns = "id,name,size,hash,kind,created,version,project,sid";
type Row = LibraryFile & { owner: string; received: number; ready: number; removed: number };
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
function transferFile(fd: number, size: number, target?: number) {
  const hash = createHash("sha256");
  const buf = Buffer.alloc(LIBRARY_CHUNK);
  for (let offset = 0; offset < size;) {
    const n = readSync(fd, buf, 0, Math.min(buf.length, size - offset), offset);
    if (!n) throw invalid("文件在读取时发生变化");
    hash.update(buf.subarray(0, n));
    if (target !== undefined) writeAll(target, buf.subarray(0, n), offset);
    offset += n;
  }
  return hash.digest("hex");
}
function writeAll(fd: number, bytes: Buffer, offset: number) {
  let pos = 0;
  while (pos < bytes.length) pos += writeSync(fd, bytes, pos, bytes.length - pos, offset + pos);
}

export class FileLibrary {
  readonly limit: number;
  readonly dir: string;
  private folders: LibraryFolders;
  private collectedAt = 0;
  constructor(
    private db: Database,
    home: string,
    limit = DEFAULT_LIBRARY_LIMIT,
  ) {
    if (!Number.isSafeInteger(limit) || limit <= 0) throw Error("libraryMaxBytes 必须是正整数");
    this.limit = limit;
    this.dir = join(realpathPlain(home), "library");
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    checkDirectory(this.dir);
    this.db.exec(`PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS library_files(
        id TEXT PRIMARY KEY, name TEXT NOT NULL, size INTEGER NOT NULL, hash TEXT NOT NULL, kind TEXT NOT NULL,
        created INTEGER NOT NULL, version INTEGER NOT NULL DEFAULT 0, project TEXT, sid TEXT,
        owner TEXT, received INTEGER NOT NULL DEFAULT 0, ready INTEGER NOT NULL DEFAULT 0, removed INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS library_scope ON library_files(kind, project, name, version);
      CREATE TABLE IF NOT EXISTS library_refs(sid TEXT NOT NULL, file TEXT NOT NULL, PRIMARY KEY(sid,file));
      CREATE INDEX IF NOT EXISTS library_ref_file ON library_refs(file);`);
    this.folders = new LibraryFolders(db, this.dir, (f) => this.path(f));
  }
  browse(folder: string, after?: string, kind?: LibraryKind, project?: string | null) {
    return this.db.transaction(() => this.folders.browse(folder, after, kind, project)).immediate();
  }
  manage(op: LibraryOperation) {
    this.db.transaction(() => this.folders.manage(op)).immediate();
  }
  private recordDir(id: string) {
    if (!uuid.test(id)) throw invalid("无效的文件编号");
    return join(checkDirectory(this.dir), id);
  }
  private path(f: Pick<Row, "id" | "name">) {
    const p = join(checkDirectory(this.recordDir(f.id)), filename(f.name));
    if (!lstatSync(p).isFile()) throw invalid("文件库只支持普通文件");
    return p;
  }
  private open(f: Row, write = false) {
    const fd = openSync(
      this.path(f),
      (write ? constants.O_RDWR : constants.O_RDONLY) | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const st = fstatSync(fd);
    if (!st.isFile() || (!f.ready && st.nlink !== 1)) {
      closeSync(fd);
      throw invalid("文件库原件已改变");
    }
    return fd;
  }
  private row(id: string) {
    const f = this.db.query<Row, [string]>("SELECT * FROM library_files WHERE id=?").get(id);
    if (!f) throw missing();
    return f;
  }
  private meta(id: string) {
    return this.db.query<LibraryFile, [string]>(`SELECT ${columns} FROM library_files WHERE id=?`).get(id)!;
  }
  private ownsRef(sid: string, id: string) {
    return !!this.db.query("SELECT 1 FROM library_refs WHERE sid=? AND file=?").get(sid, id);
  }
  private readable(id: string, sid?: string) {
    const f = this.row(id);
    if (!f.ready || (f.removed && !(sid && this.ownsRef(sid, id)))) throw missing();
    return f;
  }
  private size(n: number) {
    if (!Number.isSafeInteger(n) || n < 0 || n > this.limit)
      throw new HarelayError("too_large", `单个文件最多 ${this.limit} 字节`);
  }
  private version(kind: LibraryKind, project: string | null, name: string) {
    return this.db
      .query<{ n: number }, [LibraryKind, string | null, string]>(
        "SELECT coalesce(max(version),0)+1 n FROM library_files WHERE kind=? AND project IS ? AND name=?",
      )
      .get(kind, project, name)!.n;
  }
  begin(owner: string, id: string, name: string, size: number, hash: string) {
    if (typeof id !== "string" || !uuid.test(id) || typeof hash !== "string" || !/^[0-9a-f]{64}$/.test(hash))
      throw invalid("无效上传编号或摘要");
    filename(name);
    this.size(size);
    if (Date.now() - this.collectedAt > 86400_000) this.collect();
    return this.db
      .transaction(() => {
        const old = this.db.query<Row, [string]>("SELECT * FROM library_files WHERE id=?").get(id);
        if (old) {
          if (
            old.owner !== owner ||
            old.name !== name ||
            old.size !== size ||
            old.hash !== hash ||
            old.removed
          )
            throw new HarelayError("conflict", "上传编号与文件不匹配");
          return old.received;
        }
        this.db.run(
          "INSERT INTO library_files(id,name,size,hash,kind,created,owner) VALUES(?,?,?,?,'upload',?,?)",
          [id, name, size, hash, Date.now(), owner],
        );
        const dir = this.recordDir(id);
        try {
          mkdirSync(dir, { mode: 0o700 });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "EEXIST")
            throw new HarelayError("conflict", "上传编号已占用，请重新开始上传");
          throw error;
        }
        closeSync(openSync(join(checkDirectory(dir), name), "wx", 0o600));
        return 0;
      })
      .immediate();
  }
  chunk(owner: string, id: string, offset: number, data: string) {
    return this.db
      .transaction(() => {
        const f = this.row(id);
        if (owner !== f.owner || f.removed) throw missing();
        if (
          !Number.isSafeInteger(offset) ||
          offset < 0 ||
          offset % LIBRARY_CHUNK ||
          offset >= f.size ||
          offset > f.received ||
          typeof data !== "string" ||
          data.length > (4 * LIBRARY_CHUNK) / 3
        )
          throw invalid("无效的文件分块");
        const bytes = Buffer.from(data, "base64");
        if (bytes.length !== Math.min(LIBRARY_CHUNK, f.size - offset)) throw invalid("文件分块不完整");
        if (offset < f.received || f.ready) return f.received;
        const fd = this.open(f, true);
        try {
          writeAll(fd, bytes, offset);
        } finally {
          closeSync(fd);
        }
        const next = offset + bytes.length;
        this.db.run("UPDATE library_files SET received=?,created=? WHERE id=?", [next, Date.now(), id]);
        return next;
      })
      .immediate();
  }
  finish(owner: string, id: string, folder = "") {
    const f = this.row(id);
    if (f.owner !== owner || f.removed) throw missing();
    if (f.ready) {
      this.folders.flush(id);
      return this.meta(id);
    }
    if (f.received !== f.size) throw invalid("文件尚未上传完成");
    const fd = this.open(f);
    let hash: string;
    try {
      hash = transferFile(fd, f.size);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (hash !== f.hash) {
      this.db.run("UPDATE library_files SET received=0 WHERE id=? AND ready=0", [id]);
      throw invalid("文件校验失败，请重试");
    }
    const file = this.db
      .transaction(() => {
        if (this.row(id).ready) return this.meta(id);
        const fd = this.open(f);
        try {
          fchmodSync(fd, 0o400);
        } finally {
          closeSync(fd);
        }
        this.db.run("UPDATE library_files SET ready=1,created=?,version=? WHERE id=? AND ready=0", [
          Date.now(),
          this.version("upload", null, f.name),
          id,
        ]);
        this.folders.reserve(id, folder);
        return this.meta(id);
      })
      .immediate();
    this.folders.flush(id);
    return file;
  }
  list(kind: LibraryKind | "references", project?: string | null, sid?: string, before?: number) {
    const predicates = ["ready=1", "rowid<?"];
    const params: (number | string | null)[] = [before ?? Number.MAX_SAFE_INTEGER];
    if (before !== undefined && (!Number.isSafeInteger(before) || before < 1)) throw invalid("无效页码");
    if (kind !== "references") {
      if (kind !== "upload" && kind !== "output") throw invalid("无效文件分类");
      predicates.push("kind=?");
      params.push(kind);
      if (project !== undefined) {
        predicates.push("project IS ?");
        params.push(project);
      }
      if (sid) {
        predicates.push("sid=?");
        params.push(sid);
      }
    } else if (!sid) throw invalid("缺少会话编号");
    if (sid) {
      predicates.push("EXISTS(SELECT 1 FROM library_refs WHERE file=library_files.id AND sid=?)");
      params.push(sid);
    } else predicates.push("removed=0");
    const rows = this.db
      .query<LibraryFile & { cursor: number }, (number | string | null)[]>(
        `SELECT rowid cursor,${columns} FROM library_files WHERE ${predicates.join(" AND ")} ORDER BY rowid DESC LIMIT 41`,
      )
      .all(...params);
    const page = rows.slice(0, 40);
    return {
      files: page.map(({ cursor, ...file }) => ({ ...file, path: this.path(file) })),
      ...(rows.length > 40 && { next: page[39].cursor }),
    };
  }
  read(id: string, offset: number, sid?: string) {
    const f = this.readable(id, sid);
    if (sid && !this.ownsRef(sid, id)) throw missing();
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      offset >= Math.max(1, f.size) ||
      offset % LIBRARY_CHUNK
    )
      throw invalid("无效下载位置");
    const bytes = Buffer.alloc(Math.min(LIBRARY_CHUNK, f.size - offset));
    const fd = this.open(f);
    try {
      if (readSync(fd, bytes, 0, bytes.length, offset) !== bytes.length) throw invalid("文件不完整");
    } finally {
      closeSync(fd);
    }
    return bytes.toString("base64");
  }
  detach(id: string, sid: string) {
    this.db.run("DELETE FROM library_refs WHERE sid=? AND file=?", [sid, id]);
    this.collect();
  }
  remove(id: string) {
    this.db
      .transaction(() => {
        const f = this.row(id);
        if (!f.ready) throw missing();
        this.folders.flush(id);
        this.db.run("UPDATE library_files SET removed=1 WHERE id=?", [id]);
      })
      .immediate();
    this.collect();
  }
  collect() {
    this.collectedAt = Date.now();
    this.db
      .transaction(() => {
        const hidden = this.db
          .query<LibraryFile, []>(
            "SELECT id,name FROM library_files JOIN library_labels ON file=id WHERE removed=1",
          )
          .all();
        for (const file of hidden) this.folders.unlink(file);
      })
      .immediate();
    // Commit alias removal before unlinking its original. Both phases can then run again after a crash.
    this.db
      .transaction(() => {
        const stale = this.db
          .query<{ id: string }, [number]>(
            `SELECT id FROM library_files WHERE
        (ready=0 AND created<?) OR (removed=1
          AND NOT EXISTS(SELECT 1 FROM library_labels WHERE file=library_files.id)
          AND NOT EXISTS(SELECT 1 FROM library_refs WHERE file=library_files.id))`,
          )
          .all(Date.now() - 7 * 86400_000);
        for (const { id } of stale) {
          rmSync(this.recordDir(id), { recursive: true, force: true });
          this.db.run("DELETE FROM library_files WHERE id=?", [id]);
        }
      })
      .immediate();
  }
  assign(id: string, project: string) {
    this.db
      .transaction(() => {
        const f = this.readable(id);
        if (f.kind !== "output") throw invalid("只能归档产出文件");
        if (f.project !== project)
          this.db.run("UPDATE library_files SET project=?,version=? WHERE id=?", [
            project,
            this.version("output", project, f.name),
            id,
          ]);
      })
      .immediate();
  }
  // Called inside the same SQLite transaction as the durable queue insertion.
  attach(sid: string, text: string, ids: string[]) {
    if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string")) throw invalid("附件编号无效");
    const files = [...new Set(ids)].map((id) => {
      const f = this.readable(id, sid);
      this.db.run("INSERT OR IGNORE INTO library_refs VALUES(?,?)", [sid, id]);
      return { id, name: f.name, size: f.size, hash: f.hash, path: this.path(f) };
    });
    return files.length ? text + ATTACHMENT_MARK + JSON.stringify(files) : text;
  }
  fetch(sid: string, cwd: string, id: string) {
    if (realpathPlain(cwd) !== resolve(cwd)) throw invalid("会话工作目录已更改");
    if (!this.ownsRef(sid, id)) throw missing();
    const f = this.readable(id, sid);
    const path = join(mkdtempSync(join(cwd, ".harelay-attachment-")), f.name);
    copyFileSync(this.path(f), path, constants.COPYFILE_EXCL);
    chmodSync(path, 0o600);
    return { path, size: f.size };
  }
  publish(cwd: string, sid: string, project: string | null, input: string) {
    if (typeof input !== "string" || !input.trim()) throw invalid("请提供文件路径");
    const root = realpathPlain(cwd),
      real = realpathPlain(resolve(root, input));
    if (root !== resolve(cwd) || !isWithin(root, real) || hasGitSegment(real) || isWithin(this.dir, real))
      throw invalid("请选择会话工作目录中的产出文件");
    const name = filename(basename(real));
    const fd = openSync(real, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    const id = randomUUID(),
      dir = this.recordDir(id);
    let created = false;
    try {
      const st = fstatSync(fd),
        current = realpathPlain(real),
        link = statSync(current);
      if (
        !st.isFile() ||
        st.ino !== link.ino ||
        st.dev !== link.dev ||
        !isWithin(root, current) ||
        hasGitSegment(current)
      )
        throw invalid("产出文件路径已改变");
      this.size(st.size);
      mkdirSync(dir, { mode: 0o700 });
      created = true;
      const dest = openSync(join(checkDirectory(dir), name), "wx", 0o400);
      let hash: string;
      try {
        hash = transferFile(fd, st.size, dest);
        fsyncSync(dest);
      } finally {
        closeSync(dest);
      }
      const after = fstatSync(fd);
      if (after.size !== st.size || after.ctimeMs !== st.ctimeMs)
        throw invalid("文件正在写入，请完成后再发布");
      const file = this.db
        .transaction(() => {
          const last = this.db
            .query<LibraryFile, [string, string | null, string]>(
              `SELECT ${columns} FROM library_files
          WHERE kind='output' AND removed=0 AND sid=? AND project IS ? AND name=? ORDER BY rowid DESC LIMIT 1`,
            )
            .get(sid, project, name);
          if (last?.hash === hash) {
            rmSync(dir, { recursive: true });
            return last;
          }
          this.db.run(
            `INSERT INTO library_files(id,name,size,hash,kind,created,version,project,sid,received,ready)
          VALUES(?,?,?,?,'output',?,?,?,?,?,1)`,
            [
              id,
              name,
              st.size,
              hash,
              Date.now(),
              this.version("output", project, name),
              project,
              sid,
              st.size,
            ],
          );
          this.db.run("INSERT INTO library_refs VALUES(?,?)", [sid, id]);
          this.folders.reserve(id, "");
          return this.meta(id);
        })
        .immediate();
      created = false; // The committed snapshot must survive a failure to materialize its directory entry.
      this.folders.flush(file.id);
      return file;
    } catch (e) {
      if (created) rmSync(this.recordDir(id), { recursive: true, force: true });
      throw e;
    } finally {
      closeSync(fd);
    }
  }
}
