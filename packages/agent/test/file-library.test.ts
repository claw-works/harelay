import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { LIBRARY_CHUNK, splitAttachments } from "@harelay/protocol";
import { openPrivateDatabase } from "../src/store";
import { FileLibrary } from "../src/file-library";

test("the default file limit accepts exactly 1 GiB", () => {
  const home = mkdtempSync(join(tmpdir(), "library-limit-"));
  const db = openPrivateDatabase(home, "queue.sqlite");
  try {
    const library = new FileLibrary(db, home);
    const begin = (size: number) => library.begin("peer", randomUUID(), "large.bin", size, "0".repeat(64));
    expect(begin(1024 ** 3)).toBe(0);
    expect(() => begin(1024 ** 3 + 1)).toThrow("单个文件最多");
  } finally {
    db.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("interrupted transfers resume, old chat references survive removal, and project deliverables are snapshots", () => {
  const home = mkdtempSync(join(tmpdir(), "library-test-")),
    cwd = realpathSync(mkdtempSync(join(tmpdir(), "library-project-")));
  const db = openPrivateDatabase(home, "queue.sqlite");
  const library = new FileLibrary(db, home);
  const bytes = Buffer.alloc(LIBRARY_CHUNK + 9, 37),
    hash = createHash("sha256").update(bytes).digest("hex"),
    id = randomUUID();
  try {
    const start = () => library.begin("peer", id, "需求.docx", bytes.length, hash);
    expect(start()).toBe(0);
    expect(library.chunk("peer", id, 0, bytes.subarray(0, LIBRARY_CHUNK).toString("base64"))).toBe(
      LIBRARY_CHUNK,
    );
    expect(start()).toBe(LIBRARY_CHUNK);
    expect(() => library.finish("peer", id)).toThrow();
    expect(() =>
      library.chunk("other", id, LIBRARY_CHUNK, bytes.subarray(LIBRARY_CHUNK).toString("base64")),
    ).toThrow();
    library.chunk("peer", id, LIBRARY_CHUNK, bytes.subarray(LIBRARY_CHUNK).toString("base64"));
    expect(library.finish("peer", id).hash).toBe(hash);
    expect(library.finish("peer", id).version).toBe(1);
    const { files } = splitAttachments(library.attach("session-1", "review", [id]));
    expect(readFileSync(files[0].path)).toEqual(bytes);
    library.remove(id);
    expect(library.list("upload").files).toEqual([]);
    expect(() => library.read(id, 0)).toThrow();
    expect(library.read(id, LIBRARY_CHUNK, "session-1")).toBe(
      bytes.subarray(LIBRARY_CHUNK).toString("base64"),
    );
    expect(() => library.fetch("session-2", cwd, id)).toThrow();
    expect(library.list("references", undefined, "session-1").files.map((f) => f.id)).toEqual([id]);
    const report = join(cwd, "报告.pdf");
    writeFileSync(report, "first report");
    const f1 = library.publish(cwd, "session-1", "project", report);
    expect(library.publish(cwd, "session-1", "project", report).id).toBe(f1.id);
    writeFileSync(report, "revised report");
    const f2 = library.publish(cwd, "session-1", "project", report);
    expect(f2.version).toBe(2);
    expect(library.browse("", undefined, "upload").entries).toEqual([]);
    expect(library.browse("", undefined, "output").entries).toHaveLength(2);
    library.attach("session-2", "read", [f1.id]);
    expect(readFileSync(library.fetch("session-2", cwd, f1.id).path, "utf8")).toBe("first report");
    expect(library.list("output", "project").files.map((f) => f.id)).toEqual([f2.id, f1.id]);
    const privateOutput = library.publish(cwd, "bot", null, report);
    expect(library.browse("", undefined, "output", null).entries).toHaveLength(1);
    expect(library.browse("", undefined, "output", "project").entries).toHaveLength(2);
    library.assign(privateOutput.id, "project");
    expect(library.list("output", null).files).toEqual([]);
    symlinkSync(files[0].path, join(cwd, "outside"));
    expect(() => library.publish(cwd, "session-1", "project", "outside")).toThrow();
    library.detach(id, "session-1");
    expect(() => library.read(id, 0, "session-1")).toThrow();
  } finally {
    db.close();
    rmSync(home, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("checksum failures can retry, and an empty snapshot still requires a valid file reference", () => {
  const home = mkdtempSync(join(tmpdir(), "library-retry-")),
    db = openPrivateDatabase(home, "queue.sqlite");
  try {
    const library = new FileLibrary(db, home, 4),
      id = randomUUID(),
      hash = (s: string) => createHash("sha256").update(s).digest("hex");
    const start = () => library.begin("p", id, "a.txt", 4, hash("good"));
    expect(start()).toBe(0);
    library.chunk("p", id, 0, Buffer.from("oops").toString("base64"));
    expect(() => library.finish("p", id)).toThrow("校验失败");
    expect(start()).toBe(0);
    library.chunk("p", id, 0, Buffer.from("good").toString("base64"));
    expect(library.finish("p", id).hash).toBe(hash("good"));
    expect(() => library.begin("p", randomUUID(), "big", 5, hash("12345"))).toThrow();
    const empty = randomUUID();
    library.begin("p", empty, "empty.txt", 0, hash(""));
    library.finish("p", empty);
    expect(library.read(empty, 0)).toBe("");
    expect(() => library.read(empty, 0, "another-session")).toThrow();
    library.remove(empty);
    expect(() => library.read(empty, 0)).toThrow();
  } finally {
    db.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("folder changes preserve referenced originals, local paths, pagination and older files", () => {
  const home = mkdtempSync(join(tmpdir(), "library-folders-")),
    db = openPrivateDatabase(home, "queue.sqlite");
  try {
    const lib = new FileLibrary(db, home);
    const upload = (name: string, folder = "") => {
      const id = randomUUID(),
        bytes = Buffer.from(id);
      lib.begin("p", id, name, bytes.length, createHash("sha256").update(bytes).digest("hex"));
      lib.chunk("p", id, 0, bytes.toString("base64"));
      lib.finish("p", id, folder);
      return id;
    };
    lib.manage({ action: "mkdir", folder: "", name: "文档" });
    lib.manage({ action: "mkdir", folder: "文档", name: "草稿" });
    const id = upload("报告.txt", "文档/草稿");
    const oldPath = splitAttachments(lib.attach("s", "", [id])).files[0].path;
    // An interrupted link commit is recovered in its original folder without duplicating the file.
    db.run("UPDATE library_labels SET label=NULL,pendingFolder=? WHERE file=?", ["文档/草稿", id]);
    const doc = new FileLibrary(db, home).browse("文档/草稿");
    expect(doc.entries.map((e) => e.name)).toEqual(["报告.txt"]);
    expect(readFileSync(join(doc.path, "报告.txt"), "utf8")).toBe(id);
    lib.manage({ action: "move_folder", folder: "文档/草稿", parent: "", name: "归档" });
    expect(() => lib.manage({ action: "rmdir", folder: "归档" })).toThrow();
    const id2 = upload("报告.txt", "归档");
    const another = new FileLibrary(db, home);
    expect(another.browse("归档").entries.map((e) => e.name)).toEqual(["报告 (2).txt", "报告.txt"]);
    another.manage({ action: "move_file", folder: "归档", parent: "文档", id });
    expect(readFileSync(join(another.browse("文档").path, "报告.txt"), "utf8")).toBe(id);
    lib.remove(id);
    expect(another.browse("文档").entries).toHaveLength(0);
    expect(readFileSync(oldPath, "utf8")).toBe(id);
    lib.remove(id2);
    lib.manage({ action: "rmdir", folder: "归档" });
    // Original v1 installations have a UUID snapshot and SQLite row, with no label or tree link.
    const old = upload("旧资料.txt");
    db.run("DELETE FROM library_labels WHERE file=?", [old]);
    rmSync(join(lib.dir, "files", "旧资料.txt"));
    const upgraded = new FileLibrary(db, home);
    expect(upgraded.browse("").entries.map((e) => e.name)).toContain("旧资料.txt");
    for (let i = 0; i < 42; i++) upgraded.manage({ action: "mkdir", folder: "文档", name: "f" + i });
    const first = upgraded.browse("文档"),
      second = upgraded.browse("文档", first.next);
    expect(first.entries).toHaveLength(40);
    expect(second.entries).toHaveLength(2);
    expect(new Set([...first.entries, ...second.entries].map((e) => e.name)).size).toBe(42);
  } finally {
    db.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("library operations accept only real descendants and never replace an occupied destination", () => {
  const home = mkdtempSync(join(tmpdir(), "library-boundary-")),
    db = openPrivateDatabase(home, "queue.sqlite");
  try {
    const lib = new FileLibrary(db, home),
      root = lib.browse("").path;
    for (const folder of [home, "..", "x/../y", "x//y", "x\\y"]) {
      expect(() => lib.browse(folder)).toThrow();
      expect(() => lib.manage({ action: "mkdir", folder, name: "folder" })).toThrow();
    }
    lib.manage({ action: "mkdir", folder: "", name: "a" });
    lib.manage({ action: "mkdir", folder: "a", name: "b" });
    lib.manage({ action: "mkdir", folder: "", name: "taken" });
    for (const name of [".", "..", "a/b", "a\\b", ""]) {
      expect(() => lib.manage({ action: "mkdir", folder: "", name })).toThrow();
    }
    expect(() => lib.manage({ action: "move_folder", folder: "a", parent: "a/b", name: "c" })).toThrow();
    expect(() => lib.manage({ action: "move_folder", folder: "a", parent: "", name: "taken" })).toThrow();
    expect(() => lib.manage({ action: "rmdir", folder: "" })).toThrow();
    symlinkSync(home, join(root, "linked"));
    expect(lib.browse("").entries.map((e) => e.name)).not.toContain("linked");
    expect(() => lib.browse("linked")).toThrow();
    expect(() => lib.manage({ action: "move_folder", folder: "a", parent: "linked", name: "x" })).toThrow();
    const id = randomUUID(),
      hash = createHash("sha256").update("").digest("hex");
    lib.begin("p", id, "doc", 0, hash);
    expect(() => lib.finish("p", id, "linked")).toThrow();
    lib.finish("p", id, "a");
    const snap = join(lib.dir, id, "doc");
    rmSync(snap);
    symlinkSync(join(home, "queue.sqlite"), snap);
    expect(() => lib.read(id, 0)).toThrow();
    expect(() => lib.attach("s", "", [id])).toThrow();
  } finally {
    db.close();
    rmSync(home, { recursive: true, force: true });
  }
});
