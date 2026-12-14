import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { LIBRARY_CHUNK, splitAttachments } from "@harelay/protocol";
import { openPrivateDatabase } from "../src/store";
import { FileLibrary } from "../src/file-library";

test("interrupted transfers resume, old chat references survive removal, and project deliverables are snapshots", () => {
  const home = mkdtempSync(join(tmpdir(), "library-test-")),
    cwd = mkdtempSync(join(tmpdir(), "library-project-"));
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
    const report = join(cwd, "报告.pdf");
    writeFileSync(report, "first report");
    const f1 = library.publish(cwd, "session-1", "project", report);
    expect(library.publish(cwd, "session-1", "project", report).id).toBe(f1.id);
    writeFileSync(report, "revised report");
    const f2 = library.publish(cwd, "session-1", "project", report);
    expect(f2.version).toBe(2);
    library.attach("session-2", "read", [f1.id]);
    expect(readFileSync(library.fetch("session-2", cwd, f1.id).path, "utf8")).toBe("first report");
    expect(library.list("output", "project").files.map((f) => f.id)).toEqual([f2.id, f1.id]);
    const privateOutput = library.publish(cwd, "bot", null, report);
    library.assign(privateOutput.id, "project");
    expect(library.list("output", null).files).toEqual([]);
    symlinkSync(files[0].path, join(cwd, "outside"));
    expect(() => library.publish(cwd, "session-1", "project", "outside")).toThrow();
  } finally {
    db.close();
    rmSync(home, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});
