import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HarelayError } from "../src/errors";
import { MAX_BOTS, MAX_PROJECTS, Registry } from "../src/registry";
import * as store from "../src/store";

let root: string, home: string, proj: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "reg-")));
  home = join(root, "home"); proj = join(root, "proj");
  mkdirSync(home); mkdirSync(proj);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const rec = (id: string) => ({ id, harness: "fake", cwd: proj, title: "t", createdAt: 1, updatedAt: 1 });
const code = (f: () => unknown) => { try { f(); } catch (e) { return e instanceof HarelayError ? e.code : "other"; } return "none"; };

test("CRUD round-trips across reload", () => {
  const r = new Registry({ home, debounceMs: 0 });
  const p = r.addProject({ path: proj });
  expect(p.name).toBe("proj");
  expect(p.color).toMatch(/^#[0-9a-f]{6}$/i);
  r.updateProject(p.id, { name: "X", color: "#AABBCC" });
  const b = r.addBot({ name: "B", avatar: "🤖", color: "#112233", harness: "fake", instructions: "hi" }, ["fake"]);
  r.updateBot(b.id, { name: "B2" }, ["fake"]);
  r.upsertSession(rec("s1"));
  r.patchSession("s1", { title: "new" });
  r.flush();
  const r2 = new Registry({ home });
  expect(r2.projects()[0]).toMatchObject({ name: "X", color: "#AABBCC" });
  expect(r2.bots()[0].name).toBe("B2");
  expect(r2.session("s1")?.title).toBe("new");
  r2.removeProject(p.id); r2.removeBot(b.id);
  expect(r2.projects()).toEqual([]); expect(r2.bots()).toEqual([]);
});

test("project path validation", () => {
  const r = new Registry({ home });
  const file = join(root, "f"); writeFileSync(file, "x");
  const link = join(root, "link"); symlinkSync(proj, link);
  for (const path of ["rel/dir", file, home, root, 5 as any]) expect(code(() => r.addProject({ path }))).toBe("bad_request");
  expect(code(() => r.addProject({ path: join(root, "nope") }))).toBe("not_found"); // the UI offers to create it
  const p = r.addProject({ path: proj });
  expect(p.path).toBe(proj);
  expect(code(() => r.addProject({ path: proj }))).toBe("bad_request");
  expect(code(() => r.addProject({ path: link }))).toBe("bad_request");
});

test("field validation and not_found", () => {
  const r = new Registry({ home });
  expect(code(() => r.addProject({ path: proj, name: "x".repeat(61) }))).toBe("bad_request");
  expect(code(() => r.addProject({ path: proj, color: "red" }))).toBe("bad_request");
  const ok = { name: "B", avatar: "🤖", color: "#112233", harness: "fake", instructions: "" };
  expect(code(() => r.addBot({ ...ok, name: "" }, ["fake"]))).toBe("bad_request");
  expect(code(() => r.addBot({ ...ok, name: "x".repeat(41) }, ["fake"]))).toBe("bad_request");
  expect(code(() => r.addBot({ ...ok, avatar: "123456789" }, ["fake"]))).toBe("bad_request");
  expect(code(() => r.addBot({ ...ok, harness: "zzz" }, ["fake"]))).toBe("bad_request");
  expect(code(() => r.addBot({ ...ok, instructions: "x".repeat(8001) }, ["fake"]))).toBe("bad_request");
  expect(code(() => r.updateProject("nope", {}))).toBe("not_found");
  expect(code(() => r.updateBot("nope", {}, ["fake"]))).toBe("not_found");
  expect(code(() => r.removeBot("nope"))).toBe("not_found");
  expect(code(() => r.patchSession("nope", {}))).toBe("not_found");
});

test("bot home is 0700 and survives removal", () => {
  const r = new Registry({ home });
  const b = r.addBot({ name: "B", avatar: "🤖", color: "#112233", harness: "fake", instructions: "" }, ["fake"]);
  expect(r.botHome(b.id)).toBe(join(home, "bots", b.id));
  expect(statSync(r.botHome(b.id)).mode & 0o777).toBe(0o700);
  r.removeBot(b.id);
  expect(statSync(r.botHome(b.id)).isDirectory()).toBe(true);
});

test("corrupt file is treated as empty and kept aside", () => {
  writeFileSync(join(home, "sessions.json"), "{not json");
  const r = new Registry({ home });
  expect(r.sessions()).toEqual([]);
  expect(readdirSync(home).some((f) => f.startsWith("sessions.json.corrupt-"))).toBe(true);
});

test("writes are debounced; flush writes immediately; onChange fires", async () => {
  const spy = spyOn(store, "writePrivate");
  const r = new Registry({ home, debounceMs: 20 });
  const mine = () => spy.mock.calls.filter((c) => c[0] === home).length; // other tests' registries may flush meanwhile
  let n = 0; r.onChange(() => n++);
  r.upsertSession(rec("s1"));
  for (let i = 0; i < 10; i++) r.patchSession("s1", { title: `t${i}` });
  expect(n).toBe(11);
  expect(mine()).toBe(0);
  await Bun.sleep(60);
  expect(mine()).toBe(1);
  r.patchSession("s1", { title: "z" });
  r.flush();
  expect(mine()).toBe(2);
  await Bun.sleep(60);
  expect(mine()).toBe(2);
  expect(new Registry({ home }).session("s1")?.title).toBe("z");
  spy.mockRestore();
});

test("project path rule: /, home, ancestors and inside home are rejected, except a registered bot's home", () => {
  const r = new Registry({ home });
  const b = r.addBot({ name: "B", avatar: "🤖", color: "#112233", harness: "fake", instructions: "" }, ["fake"]);
  for (const d of [join(home, "bots", "unknown"), join(home, "other")]) mkdirSync(d, { recursive: true });
  const link = join(root, "home-link"); symlinkSync(home, link);
  for (const path of ["/", root, home, join(home, "bots"), join(home, "other"), join(home, "bots", "unknown"), link]) {
    expect(code(() => r.addProject({ path }))).toBe("bad_request");
  }
  expect(r.addProject({ path: r.botHome(b.id) }).path).toBe(r.botHome(b.id));
});

test("a failed timed flush is logged and retried; an explicit flush throws", async () => {
  const errors: unknown[] = [];
  const real = store.writePrivate;
  let failNext = true; // only this test's home fails: other tests' registries may flush meanwhile
  const spy = spyOn(store, "writePrivate").mockImplementation((...a: Parameters<typeof real>) => {
    if (a[0] === home && failNext) { failNext = false; throw new Error("EROFS"); }
    return real(...a);
  });
  const r = new Registry({ home, debounceMs: 10, onError: (e) => errors.push(e) });
  r.upsertSession(rec("s1"));
  await Bun.sleep(40);
  expect(errors.map((e) => (e as Error).message)).toEqual(["EROFS"]);
  r.flush(); // the dirty set survived the failure
  expect(new Registry({ home }).session("s1")?.id).toBe("s1");
  failNext = true;
  r.patchSession("s1", { title: "x" });
  expect(() => r.flush()).toThrow("EROFS");
  spy.mockRestore();
});

test("load drops malformed entries", () => {
  writeFileSync(join(home, "sessions.json"), JSON.stringify([rec("ok"), { id: 1, harness: "fake", cwd: proj }, { id: "x", cwd: proj }, "str", null]));
  writeFileSync(join(home, "projects.json"), JSON.stringify([{ id: "p", path: proj, name: "n", color: "#000000", createdAt: 1 }, { id: "q" }]));
  writeFileSync(join(home, "bots.json"), JSON.stringify([{ id: "b", name: "B" }, { name: "nameless" }]));
  const r = new Registry({ home });
  expect(r.sessions().map((s) => s.id)).toEqual(["ok"]);
  expect(r.projects().map((p) => p.id)).toEqual(["p"]);
  expect(r.bots().map((b) => b.id)).toEqual(["b"]);
});

test.skipIf(process.getuid?.() === 0)("an unreadable file is an error and is not renamed aside", () => {
  const p = join(home, "sessions.json");
  writeFileSync(p, "[]");
  chmodSync(p, 0o000);
  try {
    expect(() => new Registry({ home })).toThrow();
    expect(readdirSync(home).some((f) => f.includes("corrupt"))).toBe(false);
  } finally { chmodSync(p, 0o600); }
});

test("getters return copies", () => {
  const r = new Registry({ home });
  r.upsertSession(rec("s1"));
  r.sessions()[0].title = "hacked";
  r.session("s1")!.title = "hacked";
  r.sessions().length = 0;
  expect(r.session("s1")?.title).toBe("t");
});

test("at most MAX_PROJECTS projects and MAX_BOTS bots", () => {
  const r = new Registry({ home, debounceMs: 60_000 });
  for (let i = 0; i < MAX_PROJECTS; i++) { const d = join(root, `p${i}`); mkdirSync(d); r.addProject({ path: d }); }
  const extra = join(root, "extra"); mkdirSync(extra);
  expect(code(() => r.addProject({ path: extra }))).toBe("bad_request");
  const ok = { name: "B", avatar: "🤖", color: "#112233", harness: "fake", instructions: "" };
  for (let i = 0; i < MAX_BOTS; i++) r.addBot(ok, ["fake"]);
  expect(code(() => r.addBot(ok, ["fake"]))).toBe("bad_request");
  expect(r.projects().length).toBe(MAX_PROJECTS);
  expect(r.bots().length).toBe(MAX_BOTS);
});

test("project path inside a git dir is rejected", () => {
  const r = new Registry({ home });
  mkdirSync(join(proj, ".git/objects"), { recursive: true });
  for (const path of [join(proj, ".git"), join(proj, ".git/objects")]) expect(code(() => r.addProject({ path }))).toBe("bad_request");
  expect(code(() => r.addProject({ path: proj }))).toBe("none");
});

test.skipIf(process.platform === "win32")("a FIFO project path is rejected without blocking", () => {
  const r = new Registry({ home });
  const ff = join(root, "ff");
  Bun.spawnSync(["mkfifo", ff]);
  symlinkSync(ff, join(root, "lf"));
  for (const path of [ff, join(root, "lf")]) expect(code(() => r.addProject({ path }))).toBe("bad_request");
});

test("create: makes a missing project directory (and parents), but never where a project couldn't live", () => {
  const r = new Registry({ home, debounceMs: 0 });
  const want = join(root, "new/deep/app");
  const p = r.addProject({ path: want, create: true });
  expect(statSync(want).isDirectory()).toBe(true);
  expect(p.name).toBe("app");
  expect(code(() => r.addProject({ path: join(root, "x/../y"), create: true }))).toBe("none"); // normalised, created as root/y
  expect(statSync(join(root, "y")).isDirectory()).toBe(true);
  // forbidden targets are refused before anything is created
  for (const path of [join(home, "sub"), join(proj, ".git/hooks/x"), join(root, "a/.git")]) {
    expect(code(() => r.addProject({ path, create: true }))).toBe("bad_request");
  }
  expect(() => statSync(join(home, "sub"))).toThrow();
  expect(() => statSync(join(root, "a"))).toThrow();
  // a file in the way, and no permission
  writeFileSync(join(root, "f"), "x");
  expect(code(() => r.addProject({ path: join(root, "f/sub"), create: true }))).toBe("bad_request");
  if (process.getuid?.() !== 0) {
    mkdirSync(join(root, "ro")); chmodSync(join(root, "ro"), 0o500);
    expect(code(() => r.addProject({ path: join(root, "ro/sub"), create: true }))).toBe("bad_request");
    chmodSync(join(root, "ro"), 0o700);
  }
});

test("bot default model and approval: validated, persisted, model \"\" clears", () => {
  const r = new Registry({ home, debounceMs: 0 });
  const ok = { name: "B", avatar: "🤖", color: "#112233", harness: "fake", instructions: "" };
  expect(code(() => r.addBot({ ...ok, approval: "all" as never }, ["fake"]))).toBe("bad_request");
  expect(code(() => r.addBot({ ...ok, model: "m".repeat(201) }, ["fake"]))).toBe("bad_request");
  expect(code(() => r.addBot({ ...ok, model: 3 as never }, ["fake"]))).toBe("bad_request");
  const b = r.addBot({ ...ok, model: "m".repeat(200), approval: "trust" }, ["fake"]);
  expect(code(() => r.updateBot(b.id, { approval: "YOLO" as never }, ["fake"]))).toBe("bad_request");
  r.updateBot(b.id, { approval: "yolo" }, ["fake"]);
  r.flush();
  expect(new Registry({ home }).bots()[0]).toMatchObject({ model: "m".repeat(200), approval: "yolo" });
  r.updateBot(b.id, { model: "" }, ["fake"]);
  expect(r.bots()[0].model).toBeUndefined();
  expect(r.addBot({ ...ok, model: "" }, ["fake"])).not.toHaveProperty("model");
});
