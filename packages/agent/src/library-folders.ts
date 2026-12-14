import type { Database } from "bun:sqlite";
import {
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmdirSync,
  unlinkSync,
} from "node:fs";
import { extname, join } from "node:path";
import type { LibraryEntry, LibraryFile, LibraryKind, LibraryOperation } from "@harelay/protocol";
import { HarelayError } from "./errors";
import { isAncestorOrSelf } from "./paths";

const invalid = (message: string) => new HarelayError("bad_request", message);
export function libraryName(name: string) {
  if (
    typeof name !== "string" ||
    !name.trim() ||
    name === "." ||
    name === ".." ||
    /[\\/\u0000-\u001f\u007f]/.test(name) ||
    Buffer.byteLength(name) > 240
  )
    throw invalid("无效的文件或文件夹名称");
  return name;
}
export function checkDirectory(path: string) {
  if (!lstatSync(path).isDirectory() || realpathSync.native(path) !== path)
    throw invalid("文件库路径必须是普通目录");
  return path;
}
const exists = (p: string) => lstatSync(p, { throwIfNoEntry: false });
function sameFile(a: string, b: string) {
  const first = lstatSync(a, { bigint: true, throwIfNoEntry: false });
  const second = lstatSync(b, { bigint: true, throwIfNoEntry: false });
  return first?.isFile() && second?.isFile() && first.dev === second.dev && first.ino === second.ino;
}
function checkedRelative(folder: string) {
  if (typeof folder !== "string" || folder.length > 3000) throw invalid("文件夹路径无效");
  const names = folder === "" ? [] : folder.split("/");
  if (names.length > 100) throw invalid("文件夹层级过深");
  return names.map(libraryName);
}

// A snapshot keeps its immutable UUID path for sessions. The user-facing tree consists of
// ordinary directories and hard links; renaming a directory moves its entire subtree atomically.
export class LibraryFolders {
  constructor(
    private db: Database,
    private root: string,
    private snapshot: (f: Pick<LibraryFile, "id" | "name">) => string,
  ) {
    this.db.exec(`CREATE TABLE IF NOT EXISTS library_labels(
      file TEXT PRIMARY KEY, label TEXT, pendingFolder TEXT);
      CREATE INDEX IF NOT EXISTS library_label_name ON library_labels(label);
      INSERT OR IGNORE INTO library_labels(file,pendingFolder)
        SELECT id,'' FROM library_files WHERE ready=1 AND removed=0
          AND NOT EXISTS(SELECT 1 FROM library_labels WHERE file=id)`);
    const tree = join(checkDirectory(root), "files");
    if (!exists(tree)) {
      mkdirSync(tree, { mode: 0o700, recursive: true });
    }
    checkDirectory(tree);
  }
  private directory(folder: string) {
    let dir = checkDirectory(join(checkDirectory(this.root), "files"));
    for (const name of checkedRelative(folder)) dir = checkDirectory(join(dir, name));
    return dir;
  }
  // Called under SQLite's writer lock. Recover an already-created link on an interrupted commit.
  private link(file: Pick<LibraryFile, "id" | "name">, folder: string) {
    const dir = this.directory(folder);
    const original = this.snapshot(file);
    const ext = extname(file.name);
    for (let i = 1; ; i++) {
      const suffix = i === 1 ? "" : ` (${i})`;
      let label = file.name;
      if (suffix) {
        const ending = Buffer.byteLength(ext) <= 200 ? ext : "";
        const stem = Array.from(file.name.slice(0, file.name.length - ending.length));
        while (Buffer.byteLength(stem.join("") + suffix + ending) > 240) stem.pop();
        label = libraryName(stem.join("") + suffix + ending);
      }
      const target = join(dir, label);
      if (!sameFile(target, original)) {
        try {
          linkSync(original, target);
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === "EEXIST") continue;
          throw e;
        }
      }
      this.db.run("UPDATE library_labels SET label=?,pendingFolder=NULL WHERE file=?", [label, file.id]);
      return;
    }
  }
  // Record the destination in the same commit that makes the snapshot readable. A restart can
  // then finish the hard link even if the process exited between the filesystem and SQLite writes.
  reserve(id: string, folder: string) {
    this.directory(folder);
    this.db.run("INSERT INTO library_labels(file,pendingFolder) VALUES(?,?)", [id, folder]);
  }
  flush(id?: string) {
    this.db
      .transaction(() => {
        const sql = `SELECT id,name,pendingFolder FROM library_labels JOIN library_files ON file=id
        WHERE label IS NULL AND removed=0`;
        const query = this.db.query<{ id: string; name: string; pendingFolder: string }, string[]>(
          id ? sql + " AND id=?" : sql,
        );
        for (const row of query.all(...(id ? [id] : []))) this.link(row, row.pendingFolder);
      })
      .immediate();
  }
  browse(folder: string, after?: string, kind?: LibraryKind, project?: string | null) {
    if (kind !== undefined && kind !== "upload" && kind !== "output") throw invalid("未知文件分类");
    if (after !== undefined && typeof after !== "string") throw invalid("无效页码");
    if (project !== undefined && (kind !== "output" || (project !== null && typeof project !== "string")))
      throw invalid("无效的产出项目");
    const dir = this.directory(folder);
    const entries: LibraryEntry[] = [];
    this.flush();
    const names = readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() || e.isFile())
      .map((e) => ({ name: e.name, folder: e.isDirectory(), key: (e.isDirectory() ? "0" : "1") + e.name }))
      .filter((e) => after === undefined || e.key > after)
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    const findFile = this.db.query<
      LibraryFile,
      (string | null)[]
    >(`SELECT id,name,size,hash,kind,created,version,project,sid
      FROM library_files JOIN library_labels ON file=id WHERE label=? AND ready=1 AND removed=0
      ${kind ? "AND kind=?" : ""} ${project !== undefined ? "AND project IS ?" : ""}`);
    const filters = [...(kind ? [kind] : []), ...(project !== undefined ? [project] : [])];
    let cursor: string | undefined;
    for (const item of names) {
      try {
        libraryName(item.name);
      } catch {
        continue;
      }
      if (item.folder) entries.push({ type: "folder", name: item.name });
      else {
        const target = join(dir, item.name);
        const f = findFile.all(item.name, ...filters).find((file) => sameFile(target, this.snapshot(file)));
        if (!f) continue;
        entries.push({ type: "file", name: item.name, file: f });
      }
      if (entries.length === 41) return { path: dir, entries: entries.slice(0, 40), next: cursor };
      cursor = item.key;
    }
    return { path: dir, entries };
  }
  manage(op: LibraryOperation) {
    this.flush();
    const source = this.directory(op.folder);
    switch (op.action) {
      case "mkdir": {
        const name = libraryName(op.name);
        checkedRelative(op.folder ? op.folder + "/" + name : name);
        if (exists(join(source, name))) throw invalid("目标中已有同名文件或文件夹");
        mkdirSync(join(source, name), { mode: 0o700 });
        return;
      }
      case "rmdir":
        if (!op.folder) throw invalid("不能删除文件库根目录");
        if (readdirSync(source).length) throw invalid("请先移走文件夹中的内容");
        rmdirSync(source);
        return;
      case "move_folder":
      case "move_file": {
        const parent = this.directory(op.parent);
        let from = source;
        let name: string;
        if (op.action === "move_folder") {
          if (!op.folder || isAncestorOrSelf(source, parent)) throw invalid("不能移动根目录或移入自身");
          name = libraryName(op.name);
        } else {
          const record = this.db
            .query<{ id: string; name: string; label: string }, [string]>(
              "SELECT id,name,label FROM library_files JOIN library_labels ON file=id WHERE id=? AND removed=0 AND ready=1",
            )
            .get(op.id);
          if (!record) throw invalid("文件已移除");
          name = libraryName(record.label);
          from = join(source, name);
          if (!sameFile(from, this.snapshot(record))) throw invalid("文件位置已改变，请刷新");
        }
        const dest = join(parent, name);
        checkedRelative(op.parent ? op.parent + "/" + name : name);
        if (from === dest) return;
        if (exists(dest)) throw invalid("目标中已有同名文件或文件夹");
        renameSync(from, dest);
        return;
      }
      default:
        throw invalid("未知文件库操作");
    }
  }
  unlink(file: LibraryFile) {
    const row = this.db
      .query<{ label: string }, [string]>("SELECT label FROM library_labels WHERE file=?")
      .get(file.id);
    if (!row) return;
    const name = libraryName(row.label),
      original = this.snapshot(file);
    const stack = [this.directory("")];
    while (stack.length) {
      const dir = checkDirectory(stack.pop()!);
      const entry = join(dir, name);
      if (sameFile(entry, original)) {
        unlinkSync(entry);
        break;
      }
      for (const child of readdirSync(dir, { withFileTypes: true })) {
        if (child.isDirectory()) stack.push(join(dir, child.name));
      }
    }
    this.db.run("DELETE FROM library_labels WHERE file=?", [file.id]);
  }
}
