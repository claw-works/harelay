import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { APPROVAL_LEVELS, type ApprovalLevel, type Bot, type Project, type SessionRecord } from "@harelay/protocol";
import { HarelayError } from "./errors";
import { botHomeId, clashesWithHome, hasGitSegment, realpathPlain } from "./paths";
import { writePrivate } from "./store";

export interface RegistryOptions { home: string; debounceMs?: number; /** Timed (debounced) write failures; explicit flush() throws instead. */ onError?: (e: unknown) => void }

type Kind = "projects" | "bots" | "sessions";
export const MAX_PROJECTS = 200, MAX_BOTS = 50;
const PALETTE = ["#4f8cff", "#e5484d", "#30a46c", "#f5a524", "#8e4ec6", "#12a594", "#e93d82", "#ff7a3d"];
const bad = (m: string) => new HarelayError("bad_request", m);
const notFound = (m: string) => new HarelayError("not_found", m);
const isStr = (v: unknown) => typeof v === "string";
const VALID: Record<Kind, (v: any) => boolean> = {
  projects: (v) => isStr(v?.id) && isStr(v?.path),
  bots: (v) => isStr(v?.id) && isStr(v?.name),
  sessions: (v) => isStr(v?.id) && isStr(v?.harness) && isStr(v?.cwd),
};

function str(v: unknown, what: string, max: number, required = true): string | undefined {
  if (v === undefined && !required) return undefined;
  if (typeof v !== "string" || (required && !v.trim())) throw bad(`${what}必须是非空字符串`);
  if ([...v].length > max) throw bad(`${what}不能超过 ${max} 字`);
  return v;
}
function color(v: unknown): string | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== "string" || !/^#[0-9a-f]{6}$/i.test(v)) throw bad("颜色格式必须是 #rrggbb");
  return v;
}

/** A model id; "" means the harness default. */
export function checkModel(v: unknown): string | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== "string" || [...v].length > 200) throw bad("模型 id 必须是不超过 200 字的字符串");
  return v;
}
export function checkApproval(v: unknown): ApprovalLevel | undefined {
  if (v === undefined) return undefined;
  if (!APPROVAL_LEVELS.includes(v as ApprovalLevel)) throw bad("审批档位必须是 normal、read、trust、yolo 之一");
  return v as ApprovalLevel;
}

export class Registry {
  private data: { projects: Project[]; bots: Bot[]; sessions: SessionRecord[] };
  private dirty = new Set<Kind>();
  private timer?: ReturnType<typeof setTimeout>;
  private cbs: (() => void)[] = [];
  private debounceMs: number;
  private home: string;
  private onError: (e: unknown) => void;

  constructor(o: RegistryOptions) {
    this.home = o.home;
    this.debounceMs = o.debounceMs ?? 500;
    this.onError = o.onError ?? ((e) => console.error(`registry write failed: ${e instanceof Error ? e.message : String(e)}`));
    this.data = { projects: this.load("projects"), bots: this.load("bots"), sessions: this.load("sessions") };
  }

  private load<T>(kind: Kind): T[] {
    const p = join(this.home, `${kind}.json`);
    let text: string;
    try {
      text = readFileSync(p, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw e; // unreadable is not corrupt: starting empty would overwrite it on the next write
    }
    try {
      const v = JSON.parse(text);
      if (Array.isArray(v)) return v.filter(VALID[kind]) as T[];
    } catch { /* fall through to corrupt handling */ }
    try { renameSync(p, `${p}.corrupt-${Date.now()}`); } catch { /* keep going with empty */ }
    return [];
  }

  private changed(kind: Kind) {
    this.dirty.add(kind);
    for (const cb of this.cbs) cb();
    if (this.timer) return;
    this.timer = setTimeout(() => { try { this.flush(); } catch (e) { this.onError(e); } }, this.debounceMs);
    (this.timer as { unref?: () => void }).unref?.();
  }

  flush(): void {
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
    for (const k of this.dirty) {
      writePrivate(this.home, `${k}.json`, this.data[k]);
      this.dirty.delete(k); // a failed kind stays dirty for the next attempt
    }
  }

  onChange(cb: () => void): void { this.cbs.push(cb); }

  projects(): Project[] { return this.data.projects.map((x) => ({ ...x })); }
  bots(): Bot[] { return this.data.bots.map((x) => ({ ...x })); }
  sessions(): SessionRecord[] { return this.data.sessions.map((x) => ({ ...x })); }

  /** Realpath of a project dir. With create, a missing dir (and its parents) is made once the would-be path passes the same checks. */
  private realProjectPath(path: unknown, create = false): string {
    if (typeof path !== "string" || path.length > 4096 || !isAbsolute(path)) throw bad("项目路径必须是绝对路径");
    if (create && !existsSync(path)) this.createProjectDir(path);
    if (!existsSync(path)) throw new HarelayError("not_found", `目录不存在: ${path}`); // stat only: never opens a FIFO
    let real: string;
    try {
      real = realpathPlain(path);
      if (!statSync(real).isDirectory()) throw 0;
    } catch { throw bad(`项目路径不是目录: ${path}`); }
    this.checkProjectDir(real);
    return real;
  }

  private checkProjectDir(real: string) {
    let h = this.home;
    try { h = realpathPlain(this.home); } catch { /* home not created yet */ }
    const isBotHome = (p: string) => { const id = botHomeId(h, p); return this.data.bots.some((b) => b.id === id); };
    if (hasGitSegment(real)) throw bad("项目目录不能是 .git 目录或其中的目录");
    if (clashesWithHome(h, real, isBotHome)) throw bad("项目目录不能是 harelay 配置目录、它的上级目录或其中的目录（Bot 家目录除外）");
  }

  private createProjectDir(path: string) {
    const target = resolve(path); // drops "." / ".." segments
    let base = dirname(target);
    while (!existsSync(base)) base = dirname(base);
    let realBase: string;
    try { realBase = realpathPlain(base); } catch { throw bad(`无法创建目录: ${path}`); }
    if (!statSync(realBase).isDirectory()) throw bad(`无法创建目录，路径上有同名文件: ${base}`);
    this.checkProjectDir(join(realBase, relative(base, target))); // refuse before anything is created
    try { mkdirSync(target, { recursive: true, mode: 0o755 }); }
    catch (e) { throw bad(`没有权限创建目录或创建失败: ${path}（${(e as NodeJS.ErrnoException).code ?? "error"}）`); }
  }

  addProject(input: { path: string; name?: string; color?: string; create?: boolean }): Project {
    if (this.data.projects.length >= MAX_PROJECTS) throw bad(`项目最多 ${MAX_PROJECTS} 个`);
    const real = this.realProjectPath(input.path, input.create === true);
    for (const p of this.data.projects) {
      try { if (realpathPlain(p.path) === real) throw bad("该目录已经添加过了"); } catch (e) { if (e instanceof HarelayError) throw e; }
    }
    const name = str(input.name, "项目名", 60, false) || basename(real);
    const p: Project = {
      id: crypto.randomUUID(), name: [...name].slice(0, 60).join(""), path: input.path,
      color: color(input.color) ?? PALETTE[this.data.projects.length % PALETTE.length], createdAt: Date.now(),
    };
    this.data.projects.push(p);
    this.changed("projects");
    return { ...p };
  }

  updateProject(id: string, patch: { name?: string; color?: string }): Project {
    const p = this.data.projects.find((x) => x.id === id);
    if (!p) throw notFound("项目不存在");
    const name = patch.name === undefined ? undefined : str(patch.name, "项目名", 60), c = color(patch.color);
    if (name !== undefined) p.name = name;
    if (c !== undefined) p.color = c;
    this.changed("projects");
    return { ...p };
  }

  removeProject(id: string): void {
    const i = this.data.projects.findIndex((x) => x.id === id);
    if (i < 0) throw notFound("项目不存在");
    this.data.projects.splice(i, 1);
    this.changed("projects");
  }

  botHome(id: string): string { return join(this.home, "bots", id); }

  private checkBot(f: Partial<Omit<Bot, "id" | "createdAt">>, harnesses: string[]) {
    const name = f.name === undefined ? undefined : str(f.name, "Bot 名", 40);
    const avatar = str(f.avatar, "头像", 8, false);
    const instructions = str(f.instructions, "人设指令", 8000, false);
    const c = color(f.color);
    if (f.harness !== undefined && (typeof f.harness !== "string" || !harnesses.includes(f.harness))) throw bad(`未知的 harness: ${String(f.harness)}`);
    return { name, avatar, instructions, color: c, harness: f.harness, model: checkModel(f.model), approval: checkApproval(f.approval) };
  }

  addBot(input: { name: string; avatar: string; color: string; harness: string; instructions: string; model?: string; effort?: string; approval?: ApprovalLevel }, harnesses: string[]): Bot {
    if (this.data.bots.length >= MAX_BOTS) throw bad(`Bot 最多 ${MAX_BOTS} 个`);
    for (const k of ["name", "avatar", "color", "harness", "instructions"] as const) if (input[k] === undefined) throw bad(`缺少 ${k}`);
    const v = this.checkBot(input, harnesses);
    const b: Bot = { id: crypto.randomUUID(), name: v.name!, avatar: v.avatar!, color: v.color!, harness: v.harness!, instructions: v.instructions!, createdAt: Date.now(),
      ...(input.effort ? { effort: input.effort } : {}), ...(v.model ? { model: v.model } : {}), ...(v.approval ? { approval: v.approval } : {}) };
    const h = this.botHome(b.id);
    mkdirSync(h, { recursive: true, mode: 0o700 });
    chmodSync(h, 0o700);
    this.data.bots.push(b);
    this.changed("bots");
    return { ...b };
  }

  /** model "" clears the bot's default model. */
  updateBot(id: string, patch: Partial<Pick<Bot, "name" | "avatar" | "color" | "harness" | "instructions" | "mainSessionId" | "model" | "effort" | "approval">>, harnesses: string[]): Bot {
    const b = this.data.bots.find((x) => x.id === id);
    if (!b) throw notFound("Bot 不存在");
    const v = this.checkBot(patch, harnesses);
    if (patch.effort) b.effort = patch.effort;
    else if (patch.effort === "" || (v.model !== undefined && v.model !== (b.model ?? "")) || (v.harness && v.harness !== b.harness)) delete b.effort;
    for (const k of ["name", "avatar", "color", "harness", "instructions"] as const) if (v[k] !== undefined) b[k] = v[k]!;
    if (v.approval !== undefined) b.approval = v.approval;
    if (v.model === "") delete b.model;
    else if (v.model !== undefined) b.model = v.model;
    if (patch.mainSessionId !== undefined) b.mainSessionId = patch.mainSessionId;
    this.changed("bots");
    return { ...b };
  }

  removeBot(id: string): void {
    const i = this.data.bots.findIndex((x) => x.id === id);
    if (i < 0) throw notFound("Bot 不存在");
    this.data.bots.splice(i, 1); // home dir is kept on purpose: it may hold the bot's output
    this.changed("bots");
  }

  upsertSession(r: SessionRecord): void {
    const i = this.data.sessions.findIndex((x) => x.id === r.id);
    r = { ...r };
    if (i < 0) this.data.sessions.push(r); else this.data.sessions[i] = r;
    this.changed("sessions");
  }

  patchSession(id: string, patch: Partial<SessionRecord>): SessionRecord {
    const r = this.data.sessions.find((x) => x.id === id);
    if (!r) throw notFound("会话不存在");
    Object.assign(r, patch, { id });
    this.changed("sessions");
    return { ...r };
  }

  session(id: string): SessionRecord | undefined {
    const r = this.data.sessions.find((x) => x.id === id);
    return r && { ...r };
  }
}
