import type { AttentionNotice } from "@harelay/protocol";
import { imagePreviews } from "@harelay/protocol";
import { existsSync, mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type {
  AgentToPhone, HarnessStartResult, ApprovalKind, ControlOwner, ImagePreview, TerminalTarget, ApprovalLevel, ChatImage, Decision, HarnessEvent, IndexSession, ModelInfo, PendingApproval, SeqEvent, SessionRecord, SessionState,
} from "@harelay/protocol";
import type { AutomationServer, HarnessAdapter, HarnessSession, ModelContext } from "./adapters/types";
import type { ChatPictures } from "./chat-pictures";
import { clampEvent } from "./clamp";
import { HarelayError, withTimeout } from "./errors";
import { clashesWithHome, realpathPlain } from "./paths";
import { selectedModel } from "@harelay/protocol";
import { checkApproval, checkModel, Registry } from "./registry";
import { RingBuffer } from "./ring-buffer";

export { HarelayError };

const DEFAULT_TITLE = "新会话";
const READ_ONLY = "终端 Claude 正在控制这个会话";

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));
/** Kinds each level lets through without asking (spec §2). */
const AUTO: Record<ApprovalLevel, ApprovalKind[]> = { normal: [], read: ["read"], trust: ["read", "edit"], yolo: ["read", "edit", "exec", "other"] };
const RANK: Record<string, number> = { normal: 0, read: 1, trust: 2, yolo: 3 };
/** Allowances are per kind and key: allowing an in-project Edit must not cover an Edit classed "other" (outside). */
const allowKey = (p: { kind?: ApprovalKind; key?: string }) => `${p.kind}\0${p.key}`;

interface Live {
  sid: string;
  session: HarnessSession | null; // null while dormant
  closing?: Promise<void>;
  /** Names this ring of events; fixed for the life of the Live (seqs are only comparable within one epoch). */
  epoch: string;
  ring: RingBuffer<HarnessEvent>;
  pending: Map<string, PendingApproval>;
  /** kind+key pairs the user allowed for this session ("本会话都允许"); memory only, gone once the harness closes or dies. */
  allowKeys: Set<string>;
  state: SessionState;
  idleSince: number;
  /** Model settings still in use by a running turn after the user has selected a new effort. */
  activeSettings?: Pick<SessionRecord, "model" | "effort">;
  replaying?: boolean;
  bufferingPage?: boolean;
  flushDeltas?: () => void;
  /** The control state last announced to clients (JSON), so a change is broadcast once. */
  control?: string;
}
interface Follow { epoch: string; ring: RingBuffer<HarnessEvent>; ready: Promise<void>; close: () => void }

export interface SessionManagerOptions {
  onHarnessStart?: (name: string, result: HarnessStartResult) => void;
  pictures?: () => ChatPictures;
  adapters: HarnessAdapter[];
  broadcast: (m: AgentToPhone) => void;
  /** Defaults to a throwaway registry in a temp dir (tests). */
  registry?: Registry;
  bufferSize?: number;
  onError?: (e: unknown) => void;
  coalesceMs?: number;
  timeouts?: { startMs?: number; listMs?: number; availableMs?: number };
  /** A session cwd may not be one of these, an ancestor of one, or inside one (unless isAllowedInside says so). */
  forbiddenRoots?: string[];
  /** Gets the realpath of a cwd inside a forbidden root; true lets it through (e.g. a registered bot's home). */
  isAllowedInside?: (realCwd: string) => boolean;
  /** Bot persona for a session; called whenever its harness is (re)started. */
  automationServer?: (sid: string, cwd: string, projectId?: string) => AutomationServer;
  resolveInstructions?: (rec: SessionRecord) => string | undefined;
  /** An idle session's harness is closed (back to dormant) after this long. */
  idleMs?: number;
  /** Called whenever a session's state value actually changes. */
  onStateChange?: (sid: string) => void;
  onAttention?: (notice: AttentionNotice) => void;
  onArchive?: (sid: string) => void;
  onRecord?: (sid:string,ev:HarnessEvent) => void;
  pendingReceipts?: (sid: string) => string[];
  onTerminalReceipt?: (sid: string, id: string) => void;
  receiptTimeoutMs?: number;
}

type SessionUpdate = { title?: string; archived?: boolean; model?: string; effort?: string; approval?: ApprovalLevel };

export interface StartOptions { handoffId?: string; resumeId?: string; projectId?: string; botId?: string; instructions?: string; sid?: string; model?: string; effort?: string; approval?: ApprovalLevel }

/** One page of a session's events; readOnly: another process drives it (events come from its transcript). */
export type SyncResult = { events: SeqEvent[]; truncated: boolean; pendingApprovals: PendingApproval[]; epoch: string; hasEarlier?: boolean; readOnly?: ControlOwner; };

export class SessionManager {
  private sessions = new Map<string, Live>();
  private pictures?: SessionManagerOptions["pictures"];
  private onHarnessStart?: SessionManagerOptions["onHarnessStart"];
  private adapters: Map<string, HarnessAdapter>;
  private reg: Registry;
  private broadcast: (m: AgentToPhone) => void;
  private bufferSize: number;
  private onError: (e: unknown) => void;
  private coalesceMs: number;
  private timeouts: { startMs: number; listMs: number; availableMs: number };
  private forbiddenRoots: string[];
  private isAllowedInside?: (realCwd: string) => boolean;
  private automationServer?: SessionManagerOptions["automationServer"];
  private resolveInstructions?: (rec: SessionRecord) => string | undefined;
  private idleMs: number;
  private onAttention?: SessionManagerOptions["onAttention"];
  private onArchive?: (sid: string) => void;
  private onRecord?: SessionManagerOptions["onRecord"];
  private onStateChange?: (sid: string) => void;
  private reaper: ReturnType<typeof setInterval>;
  private follows = new Map<string, Follow>();
  private receipts = new Map<string, {sid: string; received(): void; cancel(): void}>();
  private receiptTimeoutMs: number;
  private pendingReceipts?: SessionManagerOptions["pendingReceipts"];
  private onTerminalReceipt?: SessionManagerOptions["onTerminalReceipt"];
  private stopping = false;

  constructor(o: SessionManagerOptions) {
    this.onHarnessStart = o.onHarnessStart;
    this.adapters = new Map(o.adapters.map((a) => [a.name, a]));
    this.reg = o.registry ?? new Registry({ home: mkdtempSync(join(tmpdir(), "harelay-sm-")) });
    this.pictures = o.pictures;
    this.broadcast = o.broadcast;
    this.bufferSize = o.bufferSize ?? 2000;
    this.onError = o.onError ?? (() => {});
    this.coalesceMs = o.coalesceMs ?? 50;
    this.timeouts = { startMs: 90_000, listMs: 15_000, availableMs: 5_000, ...o.timeouts };
    this.forbiddenRoots = o.forbiddenRoots ?? [];
    this.isAllowedInside = o.isAllowedInside;
    this.automationServer = o.automationServer;
    this.resolveInstructions = o.resolveInstructions;
    this.idleMs = o.idleMs ?? 30 * 60_000;
    this.onAttention = o.onAttention;
    this.onArchive = o.onArchive;
    this.onRecord = o.onRecord;
    this.onStateChange = o.onStateChange;
    this.receiptTimeoutMs = o.receiptTimeoutMs ?? 30_000;
    this.pendingReceipts = o.pendingReceipts;
    this.onTerminalReceipt = o.onTerminalReceipt;
    for (const r of this.reg.sessions()) if (!r.archived) this.sessions.set(r.id, this.dormant(r.id));
    this.reaper = setInterval(() => this.reap(), Math.min(60_000, this.idleMs));
    (this.reaper as { unref?: () => void }).unref?.();
  }

  private dormant(sid: string): Live {
    return { sid, session: null, epoch: crypto.randomUUID().slice(0, 8), ring: new RingBuffer(this.bufferSize), pending: new Map(), allowKeys: new Set(), state: "dormant", idleSince: Date.now() };
  }

  private reap() {
    // Refresh browser routing when the native process exits or its address changes.
    for (const sid of this.follows.keys()) void this.refreshControl(sid).catch(this.onError);
    const cutoff = Date.now() - this.idleMs;
    for (const l of this.sessions.values()) {
      if (l.state !== "idle" || l.pending.size || l.idleSince >= cutoff || this.controls.has(l.sid) || this.waking.has(l.sid)) continue;
      if (l.session && !l.session.keepAliveWhileIdle) void this.toDormant(l).catch(this.onError);
    }
    const idle = new Set([...this.sessions.values()].filter((l) => l.session && l.state === "idle").map((l) => this.reg.session(l.sid)?.harness));
    for (const name of idle) if (name) void this.drainOutdated(name).catch(this.onError);
  }

  /**
   * When the harness was updated under its shared process, closes that harness's idle sessions (back to dormant,
   * woken by their next message) so the adapter can replace the process. `current` is the session about to send:
   * it goes dormant too even though its dispatch holds the order lock. True when the harness is outdated.
   */
  private async drainOutdated(harness: string, current?: string): Promise<boolean> {
    const a = this.adapters.get(harness);
    if (!a?.outdated || !(await a.outdated().catch(() => false))) return false;
    const idle = [...this.sessions.values()].filter((l) => l.session && l.state === "idle" && !l.pending.size && this.reg.session(l.sid)?.harness === harness
      && (l.sid === current || (!this.controls.has(l.sid) && !this.waking.has(l.sid) && !l.session.keepAliveWhileIdle)));
    await Promise.all(idle.map((l) => this.toDormant(l).catch(this.onError)));
    return true;
  }

  async harnesses(): Promise<string[]> {
    const all = [...this.adapters.values()];
    const ok = await Promise.all(all.map((a) => this.isAvailable(a)));
    return all.filter((_, i) => ok[i]).map((a) => a.name);
  }

  /** A hung harness must not stall hello or start. */
  private isAvailable(a: HarnessAdapter): Promise<boolean> {
    return withTimeout(a.available(), this.timeouts.availableMs, "harness_unavailable", `${a.name} availability check timed out`).catch(() => false);
  }

  listSessions(harness: string, cwd?: string) {
    return withTimeout(this.adapter(harness).listSessions(cwd), this.timeouts.listMs, "harness_unavailable", `${harness} did not list sessions in time`);
  }

  /** The harness's model list, clamped; [] when it can't tell. */
  async models(harness: string, context?: ModelContext): Promise<ModelInfo[]> {
    const a = this.adapter(harness);
    const list = await withTimeout(Promise.resolve(a.models?.(context) ?? []), this.timeouts.listMs, "harness_unavailable", "").catch(() => []);
    const models: ModelInfo[] = [];
    let bytes = 0;
    for (const m of Array.isArray(list) ? list : []) {
      if (typeof m?.id !== "string" || !m.id || m.id.length > 200) continue;
      const efforts = Array.isArray(m.efforts) ? [...new Set(m.efforts.filter(
        (v) => typeof v === "string" && /^[a-z0-9_-]{1,32}$/.test(v)
      ))].slice(0, 32) : [];
      const model: ModelInfo = { id: m.id, name: typeof m.name === "string" && m.name ? m.name.slice(0,200) : m.id,
        ...(efforts.length && { efforts }), ...((context?.nativeDefaultModel ? m.id === context.nativeDefaultModel : m.isDefault === true) && { isDefault: true }) };
      bytes += Buffer.byteLength(JSON.stringify(model)) + 1;
      if (bytes > 192 * 1024) break;
      models.push(model);
      if (models.length === 512) break;
    }
    return models;
  }

  async checkEffort(harness: string, model: string | undefined, effort: unknown, context?: ModelContext) {
    if (effort === undefined || effort === "") return;
    if (typeof effort !== "string" || !/^[a-z0-9_-]{1,32}$/.test(effort) ||
        !selectedModel(await this.models(harness, context), model)?.efforts?.includes(effort))
      throw new HarelayError("bad_request", "当前模型不支持这个思考强度，请重新选择");
  }

  adapter(name: string): HarnessAdapter {
    const a = this.adapters.get(name);
    if (!a) throw new HarelayError("harness_unavailable", `unknown harness: ${name}`);
    return a;
  }

  /** Every unarchived session, dormant ones included. */
  index(): IndexSession[] {
    return [...this.sessions.values()].flatMap((l) => {
      const r = this.reg.session(l.sid);
      if (!r) return [];
      const { id, ...rest } = r;
      const approvals = [...l.pending.values()].slice(0, 20).map(p => ({
        id: p.approvalId, tool: p.tool.slice(0,80), summary: (p.reason || JSON.stringify(p.input) || "").slice(0,180),
      }));
      const f = this.follows.get(l.sid), ro = f && f.epoch === l.epoch ? f.ring : undefined;
      return [{ ...rest, ...(approvals.length ? { approvals } : {}), sid: id, state: l.state, lastSeq: (ro ?? l.ring).lastSeq, epoch: l.epoch }];
    });
  }

  prepare(runSid: string, name: string, sourceSid: string, context?: Pick<SessionRecord, "harness" | "cwd" | "projectId" | "botId" | "approval" | "model" | "effort" | "nativeDefaultModel">, groupMember?: string) {
    if (this.sessions.has(runSid)) return;
    const source = context ?? this.reg.session(sourceSid);
    if (!source) throw new HarelayError("no_session", "找不到任务的工作目录和模型配置");
    const { harness, cwd, projectId, botId, effort, approval } = source;
    const model = source.model ?? (effort ? source.nativeDefaultModel : undefined);
    const now = Date.now();
    this.reg.upsertSession({ id: runSid, title: name, titleLocked: true, ...(groupMember ? {groupMember} : {automation:true as const}),
      harness, cwd, projectId, botId, model, effort, approval, createdAt: now, updatedAt: now });
    this.reg.flush();
    this.sessions.set(runSid, this.dormant(runSid));
  }

  state(sid: string) { return this.sessions.get(sid)?.state; }

  async handoffEvents(sid: string) {
    const l = this.get(sid);
    if (!l.ring.lastSeq && l.state === "dormant") await this.sync(sid,0,undefined,{limit:1});
    return (this.follows.get(sid)?.ring ?? l.ring).since(0).events.map(e => e.ev);
  }

  live(): IndexSession[] { return this.index(); }

  private starting = new Map<string, Promise<{ sid: string }>>();

  start(harness: string, cwd: string, opts: StartOptions = {}): Promise<{ sid: string }> {
    const { resumeId } = opts;
    if (typeof resumeId !== "string" || !resumeId) return this.doStart(harness, cwd, opts);
    const key = `${harness}\0${resumeId}`;
    let p = this.starting.get(key);
    if (!p) {
      p = this.doStart(harness, cwd, opts).finally(() => this.starting.delete(key));
      this.starting.set(key, p);
    }
    return p;
  }

  private async doStart(harness: string, cwd: string, opts: StartOptions): Promise<{ sid: string }> {
    const { resumeId, projectId, botId, sid } = opts;
    if (sid !== undefined) {
      // Another process drives it: open its native transcript and keep the original writer.
      const rec = this.reg.session(sid);
      if (!(await this.owner(rec))) await this.wake(sid);
      return { sid };
    }
    const a = this.adapter(harness);
    if (resumeId !== undefined && (typeof resumeId !== "string" || !/^[\w.:-]{1,256}$/.test(resumeId) || resumeId.includes(".."))) {
      throw new HarelayError("bad_request", "resumeId must be 1-256 chars of letters, digits, _ . : - and no '..'");
    }
    for (const v of [projectId, botId]) {
      if (v !== undefined && (typeof v !== "string" || v.length > 128)) throw new HarelayError("bad_request", "projectId and botId must be strings up to 128 chars");
    }
    const model = checkModel(opts.model) || undefined, approval = checkApproval(opts.approval);
    if (resumeId) {
      // Same harness session as one we already have a record of (archived too): that record is the session.
      const known = this.reg.sessions().find((r) => r.harness === harness && r.resumeId === resumeId);
      if (known) {
        if (known.archived) await this.update(known.id, { archived: false });
        if (!(await this.owner(known))) await this.wake(known.id);
        return { sid: known.id };
      }
    }
    if (!(await this.isAvailable(a))) {
      this.onHarnessStart?.(harness, { at: Date.now(), result: "unavailable" });
      throw new HarelayError("harness_unavailable", `${harness} is not installed or not usable`);
    }
    const realCwd = this.checkCwd(cwd);
    await this.checkEffort(harness, model, opts.effort, { cwd: realCwd, resumeId: opts.resumeId });
    const now = Date.now();
    const rec: SessionRecord = {
      id: crypto.randomUUID(), harness, cwd, projectId, botId, ...(opts.handoffId ? {handoffId: opts.handoffId} : {}), title: DEFAULT_TITLE, resumeId, createdAt: now, updatedAt: now,
      ...(model ? { model } : {}), ...(opts.effort ? { effort: opts.effort } : {}), ...(approval ? { approval } : {}),
    };
    if (await this.owner(rec)) {
      // A terminal still runs this conversation: register the transcript without launching an SDK process.
      this.reg.upsertSession(rec);
      this.sessions.set(rec.id, this.dormant(rec.id));
      return { sid: rec.id };
    }
    const session = await this.launch(a, rec, realCwd, opts.instructions);
    // Recorded only once the harness is up, so a failed start leaves nothing behind.
    this.reg.upsertSession(rec);
    const live: Live = { ...this.dormant(rec.id), state: "idle" };
    this.sessions.set(live.sid, live);
    await this.attach(live, session);
    return { sid: live.sid };
  }

  /** Returns the realpath that was checked; launch there, so a symlink swapped in afterwards can't redirect the harness. */
  private checkCwd(cwd: unknown): string {
    if (typeof cwd !== "string" || !isAbsolute(cwd) || !existsSync(cwd) || !statSync(cwd).isDirectory()) {
      throw new HarelayError("bad_cwd", `not an existing absolute directory: ${String(cwd)}`);
    }
    const real = (p: string) => { try { return realpathPlain(p); } catch { return resolve(p); } };
    const c = real(cwd);
    for (const r of this.forbiddenRoots.map(real)) {
      if (clashesWithHome(r, c, this.isAllowedInside)) throw new HarelayError("bad_cwd", "项目目录不能是 harelay 配置目录、它的上级目录或其中的目录（Bot 家目录除外）");
    }
    return c;
  }

  private async launch(a: HarnessAdapter, rec: SessionRecord, cwd: string, instructions = this.resolveInstructions?.(rec)): Promise<HarnessSession> {
    const start = new AbortController();
    const timeout = `${a.name} did not start in time`;
    try {
      const session = await withTimeout(
        a.start({ cwd, nativeDefaultModel: rec.nativeDefaultModel, ...(this.automationServer && { automation: this.automationServer(rec.id, cwd, rec.projectId) }), resumeId: rec.resumeId, instructions, model: rec.model, effort: rec.effort, approval: rec.approval }, start.signal), this.timeouts.startMs, "harness_unavailable", timeout,
        (late) => void late.close().catch(this.onError),
      );
      this.onHarnessStart?.(a.name, { at: Date.now(), result: "started" });
      return session;
    } catch (error) {
      start.abort();
      this.onHarnessStart?.(a.name, { at: Date.now(), result: msg(error) === timeout ? "timeout" : "failed",
        ...(error instanceof HarelayError && { code: error.code }) });
      throw error;
    }
  }

  private async attach(l: Live, session: HarnessSession) {
    l.session = session;
    l.activeSettings = undefined;
    if (session.nativeDefaultModel && session.nativeDefaultModel.length <= 200 && session.nativeDefaultModel !== this.reg.session(l.sid)?.nativeDefaultModel)
      this.reg.patchSession(l.sid, { nativeDefaultModel: session.nativeDefaultModel });
    session.resumeId.then((id) => {
      const r = this.reg.session(l.sid);
      if (r && id !== r.resumeId) this.reg.patchSession(l.sid, { resumeId: id });
    }, () => {});
    // The ring already holds this session's history (dead or closed earlier in this process): don't append the replay again.
    l.replaying = l.ring.lastSeq > 0;
    let ended = false;
    void this.pump(l, session).then(() => (ended = true));
    // Adapters queue their replay before start() resolves; the pump drains it in microtasks, so it is in the ring by now.
    await new Promise((r) => setImmediate(r));
    l.replaying = false;
    l.flushDeltas?.();
    l.bufferingPage = false;
    if (!ended && l.session === session && this.sessions.get(l.sid) === l && (l.state === "dormant" || l.state === "dead")) this.setState(l, "idle");
  }

  private waking = new Map<string, Promise<void>>();

  /** Starts the harness behind a dormant or dead session; concurrent callers share one start. */
  wake(sid: string): Promise<void> {
    const l = this.get(sid);
    if (l.state !== "dormant" && l.state !== "dead") return Promise.resolve();
    let p = this.waking.get(sid);
    if (!p) {
      p = this.doWake(l).finally(() => this.waking.delete(sid));
      this.waking.set(sid, p);
    }
    return p;
  }

  private async doWake(l: Live): Promise<void> {
    const rec = this.reg.session(l.sid);
    if (!rec) throw new HarelayError("no_session", `no session ${l.sid}`);
    const cwd = this.checkCwd(rec.cwd);
    if (await this.owner(rec)) throw new HarelayError("read_only", READ_ONLY);
    if (this.follows.has(l.sid)) {
      this.stopFollowing(l.sid);
      l.epoch = crypto.randomUUID().slice(0, 8);
      l.ring = new RingBuffer(this.bufferSize);
      l.control = undefined;
    }
    let session: HarnessSession;
    try {
      await l.closing;
      // A dead harness (or a failed close) can still own launcher descendants.
      if (l.session) await l.session.close();
      if (this.sessions.get(l.sid) !== l) throw new HarelayError("no_session", `no live session ${l.sid}`);
      session = await this.launch(this.adapter(rec.harness), rec, cwd);
    } catch (e) {
      throw new HarelayError("resume_failed", msg(e));
    }
    if (this.sessions.get(l.sid) !== l) { // archived while starting
      await session.close();
      throw new HarelayError("no_session", `no live session ${l.sid}`);
    }
    await this.attach(l, session);
  }

  /** Closes the harness process; the session stays listed as dormant. */
  private async toDormant(l: Live) {
    if (l.closing) return l.closing;
    const s = l.session;
    if (!s) return;
    l.flushDeltas?.();
    l.session = null;
    l.pending.clear();
    l.allowKeys.clear();
    l.closing = Promise.resolve().then(() => s.close()).catch(error => {
      l.session = s; // keep ownership so the next wake retries cleanup before launching
      throw error;
    }).finally(() => { l.closing = undefined; });
    this.setState(l, "dormant");
    await l.closing;
  }

  private controls = new Map<string, Promise<void>>();

  update(sid: string, patch: SessionUpdate): Promise<void> {
    return this.inOrder(sid, () => this.applyUpdate(sid, patch));
  }

  // Settings and turn dispatch must agree on one order, even when two clients send requests.
  private inOrder(sid: string, run: () => Promise<void>) {
    const previous = this.controls.get(sid);
    const next = previous ? previous.catch(() => {}).then(run) : run();
    this.controls.set(sid, next);
    return next.finally(() => { if (this.controls.get(sid) === next) this.controls.delete(sid); });
  }

  /** Rename (locks the title), archive / unarchive, and/or change model ("" = harness default) and approval level. */
  private async applyUpdate(sid: string, p: SessionUpdate): Promise<void> {
    const { archived } = p;
    const title = typeof p.title === "string" ? p.title.trim() : p.title;
    if (title !== undefined && (typeof title !== "string" || !title || [...title].length > 80)) throw new HarelayError("bad_request", "title must be 1-80 chars");
    if (archived !== undefined && typeof archived !== "boolean") throw new HarelayError("bad_request", "archived must be a boolean");
    const model = checkModel(p.model), approval = checkApproval(p.approval);
    const rec = this.reg.session(sid);
    if (!rec) throw new HarelayError("no_session", `no session ${sid}`);
    const effort = p.effort !== undefined ? p.effort : (model !== undefined && model !== (rec.model ?? "") && rec.effort ? "" : undefined);
    if (model !== undefined || effort !== undefined || approval !== undefined) {
      const owner = this.owner(rec);
      if (owner && await owner) throw new HarelayError("read_only", "请在原终端调整模型和审批设置");
    }
    if (effort !== undefined) await this.checkEffort(rec.harness, model ?? rec.model, effort, rec);
    if (title !== undefined) this.reg.patchSession(sid, { title, titleLocked: true });
    if (model !== undefined || effort !== undefined || approval !== undefined)
      await this.reconfigure(sid, rec, model, approval, effort);
    if (archived === true && !rec.archived) {
      const l = this.sessions.get(sid);
      this.sessions.delete(sid);
      this.cancelReceipts(sid);
      this.stopFollowing(sid);
      if (l) {
        try { await this.toDormant(l); } catch (error) { this.sessions.set(sid, l); throw error; }
      }
      this.onArchive?.(sid);
      this.reg.patchSession(sid, { archived: true });
    } else if (archived === false && rec.archived) {
      this.reg.patchSession(sid, { archived: false });
      this.sessions.set(sid, this.dormant(sid));
    }
  }

  /**
   * The level is read from the record on every request; the harness hears about changes for its native mode.
   * Normally the harness goes first and the record follows only if it agreed. A lowered level is recorded at once
   * (agent-side auto-allow tightens immediately) and, if the harness can't follow, the harness is closed so the
   * next wake starts it with the stored level.
   */
  private async reconfigure(sid: string, rec: SessionRecord, model: string | undefined, approval: ApprovalLevel | undefined, effort?: string) {
    const patch = { ...(model !== undefined ? { model: model || undefined } : {}), ...(approval ? { approval } : {}), ...(effort !== undefined ? { effort } : {}) };
    const waking = this.waking.get(sid);
    if (waking) await waking;
    const next = { model: rec.model, effort: rec.effort, approval: rec.approval, ...patch };
    const lowered = approval !== undefined && RANK[approval] < (RANK[rec.approval ?? "normal"] ?? 0);
    const l = this.sessions.get(sid);
    if (lowered) {
      this.reg.patchSession(sid, patch);
      l?.allowKeys.clear();
    }
    try {
      const busy = l?.state === "running" || l?.state === "waiting_approval";
      if (busy && (effort !== undefined || l.activeSettings)) {
        const active = l.activeSettings ?? { model: rec.model, effort: rec.effort };
        if (approval !== undefined) await l.session?.configure?.({ ...active, approval });
        l.activeSettings = active;
      } else if (l) {
        await l.session?.configure?.(next);
        l.activeSettings = undefined;
      }
    } catch (e) {
      if (!lowered) throw e;
      if (l) await this.toDormant(l).catch(() => {});
      return;
    }
    if (!lowered) this.reg.patchSession(sid, patch);
  }

  async send(sid: string, text: string, images: ChatImage[] = [], onDispatch?: () => void): Promise<void> {
    if (typeof text !== "string") throw new HarelayError("bad_request", "text must be a string");
    return this.inOrder(sid, () => this.dispatch(sid, text, images, onDispatch));
  }

  private async dispatch(sid: string, text: string, images: ChatImage[], onDispatch?: () => void) {
    const owner = this.owner(this.reg.session(sid));
    if (owner && await owner) throw new HarelayError("read_only", READ_ONLY);
    const waking = this.waking.get(sid);
    if (waking) await waking;
    else if (this.get(sid).state === "dormant") await this.wake(sid);
    let l = this.alive(sid);
    const harness = this.reg.session(sid)?.harness;
    if (l.state === "idle" && harness && await this.drainOutdated(harness, sid)) {
      await this.wake(sid); // on the replaced process once no other session holds the old one
      l = this.alive(sid);
    }
    if (l.state !== "idle") throw new HarelayError("busy", "a turn is already running; wait or interrupt");
    if (images.length && !l.session!.supportsImages) throw new HarelayError("bad_request", "当前 harness 不支持图片输入");
    const rec = this.reg.session(sid);
    if (l.activeSettings && rec) {
      await l.session!.configure?.({ model: rec.model, effort: rec.effort, approval: rec.approval });
      l.activeSettings = undefined;
    }
    if (rec?.lastFailure) this.reg.patchSession(sid, {lastFailure: undefined});
    let previews: ImagePreview[] = images.map(({ preview }) => ({ preview }));
    if (images.length && this.pictures) {
      try { previews = this.pictures().save(sid, images); } catch (e) { this.onError(e); }
    }
    onDispatch?.();
    this.emit(l, { k: "user_text", text, ...imagePreviews(previews) });
    this.setState(l, "running");
    try {
      l.session!.send(text, images);
    } catch (e) {
      this.emit(l, { k: "turn_end", status: "failed", error: e instanceof Error ? e.message : String(e) });
      this.setState(l, "idle");
    }
  }

  async interrupt(sid: string): Promise<void> {
    const l = this.alive(sid);
    if (l.state === "idle") return;
    await l.session!.interrupt();
  }

  /** scope "session": also auto-allow this request's key for the rest of the session. */
  approve(sid: string, approvalId: string, decision: Decision, message?: string, scope?: "session"): void {
    if (decision !== "allow" && decision !== "deny") throw new HarelayError("bad_request", "decision must be allow or deny");
    if (scope !== undefined && (scope !== "session" || decision !== "allow")) throw new HarelayError("bad_request", 'scope must be "session", and only with allow');
    if (typeof approvalId !== "string") throw new HarelayError("bad_request", "approvalId must be a string");
    if (message !== undefined && typeof message !== "string") throw new HarelayError("bad_request", "message must be a string");
    const l = this.alive(sid);
    const p = l.pending.get(approvalId);
    if (!p) throw new HarelayError("no_approval", `no pending approval ${approvalId}`);
    if (scope && p.key) l.allowKeys.add(allowKey(p));
    l.session!.respondApproval(approvalId, decision, message?.slice(0, 4096));
    l.pending.delete(approvalId);
    this.emit(l, { k: "approval_resolved", approvalId, decision });
    if (l.pending.size === 0) this.setState(l, "running");
  }

  private owner(rec?: SessionRecord) {
    if (rec?.resumeId) return this.adapter(rec.harness).controlOwner?.(rec.resumeId);
  }

  async terminalOwner(sid: string) {
    this.get(sid);
    return this.owner(this.reg.session(sid));
  }

  private async refreshControl(sid: string) {
    const l = this.sessions.get(sid);
    if (!l) return;
    const owner = await this.terminalOwner(sid);
    if (this.sessions.get(sid) !== l) return;
    const key = JSON.stringify(owner ?? null);
    if (l.control !== key) {
      const announce = l.control !== undefined || !!owner;
      l.control = key;
      if (announce) this.broadcast({t: "control", sid, ...(owner && {readOnly: owner})});
    }
    return owner;
  }

  private stopFollowing(sid: string) {
    const f = this.follows.get(sid);
    this.follows.delete(sid);
    f?.close();
  }

  private fromHarness(sid: string, raw: HarnessEvent) {
    const ev = clampEvent(raw);
    return ev.k === "user_text" && this.pictures ? this.pictures().restore(sid, ev) : ev;
  }

  private follow(l: Live, rec: SessionRecord) {
    const old = this.follows.get(l.sid);
    if (old) return old;
    const a = this.adapter(rec.harness);
    if (!a.followTranscript || !rec.resumeId) return;
    const f: Follow = {epoch: l.epoch, ring: new RingBuffer(this.bufferSize), ready: Promise.resolve(), close() {}};
    this.follows.set(l.sid, f);
    const early: HarnessEvent[] = [];
    let loaded = false;
    const push = (raw: HarnessEvent) => {
      const ev = this.fromHarness(l.sid, raw), seq = f.ring.push(ev);
      this.broadcast({t: "event", sid: l.sid, seq, ev, epoch: f.epoch});
    };
    f.ready = a.followTranscript(rec.cwd, rec.resumeId, {
      history: true, pendingReceipts: this.pendingReceipts?.(l.sid), onHuman() {}, onError: this.onError,
      onEvents: evs => {
        if (this.follows.get(l.sid) !== f) return;
        for (const ev of evs) { if (loaded) push(ev); else early.push(ev); }
      },
      onReceipt: id => {
        if (this.follows.get(l.sid) !== f) return;
        this.onTerminalReceipt?.(l.sid, id);
        const wait = this.receipts.get(id);
        if (wait?.sid === l.sid) wait.received();
      },
    }).then(h => {
      if (this.follows.get(l.sid) !== f) { h.close(); return; }
      f.close = h.close;
      for (const ev of h.history) f.ring.push(this.fromHarness(l.sid, ev));
      loaded = true;
      early.forEach(push);
    }).catch(error => {
      if (this.follows.get(l.sid) === f) this.stopFollowing(l.sid);
      throw error;
    });
    return f;
  }

  async recoverTerminal(sid: string) {
    const l = this.get(sid), rec = this.reg.session(sid)!;
    if (!l.session && !this.waking.has(sid)) await this.follow(l, rec)?.ready;
  }

  async sendTerminal(sid: string, target: TerminalTarget, text: string, messageId: string) {
    const l = this.get(sid), rec = this.reg.session(sid)!;
    const a = this.adapter(rec.harness);
    if (!rec.resumeId || !a.sendTerminal) throw new HarelayError("bad_request", "会话不支持发送到终端");
    if (l.session || this.waking.has(sid)) throw new HarelayError("conflict", "工作机正在处理会话，请刷新后重试");
    const f = this.follow(l, rec);
    if (!f) throw new HarelayError("read_only", "无法跟随终端记录");
    const dispatch = new AbortController();
    const uncertain = "终端送达未确认，请核对会话记录后再决定是否重发。";
    let received!: () => void, cancel!: () => void;
    const receipt = new Promise<void>((ok, fail) => {
      received = ok;
      cancel = () => {
        const error = new HarelayError("conflict", uncertain);
        fail(error);
        dispatch.abort(error);
      };
    });
    this.receipts.set(messageId, {sid, received, cancel});
    const timer = setTimeout(cancel, this.receiptTimeoutMs);
    try {
      await Promise.all([receipt, f.ready.then(() => {
        if (dispatch.signal.aborted || this.stopping || this.sessions.get(sid) !== l || this.follows.get(sid) !== f)
          throw new HarelayError("no_session", "工作机或会话已关闭");
        return a.sendTerminal!(rec.resumeId!, target, text, messageId, dispatch.signal);
      })]);
    } finally {
      clearTimeout(timer);
      this.receipts.delete(messageId);
      if (!this.stopping) void this.refreshControl(sid).catch(this.onError);
    }
  }

  private cancelReceipts(sid?: string) {
    for (const w of this.receipts.values()) if (sid === undefined || w.sid === sid) w.cancel();
  }

  stopTerminalDelivery() { this.stopping = true; this.cancelReceipts(); }

  async sync(sid: string, lastSeq: number, maxBytes = 512 * 1024, page: { limit?: number; before?: number } = {}): Promise<SyncResult> {
    const l = this.get(sid), rec = this.reg.session(sid)!;
    const owner = await this.refreshControl(sid);
    if (this.sessions.get(sid) !== l) throw new HarelayError("no_session", "会话已关闭");
    if (owner && l.session && (l.state === "idle" || l.state === "dead")) await this.toDormant(l);
    if (rec.resumeId && !l.session && !this.waking.has(sid) && (owner || this.follows.has(sid) || !l.ring.lastSeq)) {
      if (!this.follows.has(sid) && l.ring.lastSeq) l.epoch = crypto.randomUUID().slice(0,8);
      const f = this.follow(l, rec);
      if (f) {
        await f.ready;
        if (this.follows.get(sid) === f) return { ...this.slice(f.ring, [], f.epoch, lastSeq, maxBytes, page), ...(owner && {readOnly: owner}) };
      }
    }
    if (l.state === "dormant" && !l.ring.lastSeq && !owner) {
      if (page.limit) l.bufferingPage = true;
      try { await this.wake(sid); } finally { l.bufferingPage = false; }
    } else if (this.waking.has(sid)) await this.waking.get(sid);
    const live = this.get(sid);
    return { ...this.slice(live.ring, [...live.pending.values()], live.epoch, lastSeq, maxBytes, page), ...(owner && {readOnly: owner}) };
  }

  private slice(ring: RingBuffer<HarnessEvent>, pending: PendingApproval[], epoch: string, lastSeq: number, maxBytes: number, page: { limit?: number; before?: number }) {
    const r = ring.since(Math.floor(Number(lastSeq) || 0), page.before, page.limit);
    let pendingApprovals = page.before === undefined ? pending : [];
    if (Buffer.byteLength(JSON.stringify(pendingApprovals)) > maxBytes / 2) {
      pendingApprovals = pendingApprovals.map((p) => ({
        ...p, input: { truncated: true, preview: (JSON.stringify(p.input) ?? "").slice(0, 1024) },
      }));
    }
    let truncated = r.truncated, used = Buffer.byteLength(JSON.stringify(pendingApprovals)), from = r.events.length;
    while (from > 0) {
      const n = Buffer.byteLength(JSON.stringify(r.events[from - 1]));
      if (used + n > maxBytes) break;
      // Keep small pages cheap but allow one large event so a cursor can always advance.
      if (page.limit && from < r.events.length && used + n > 96 * 1024) break;
      used += n;
      from--;
    }
    if (from > 0) truncated = true;
    const events = r.events.slice(from);
    return { events, truncated, pendingApprovals, epoch,
      ...(page.limit && { hasEarlier: events.length > 0 && events[0].seq > ring.firstSeq }) };
  }

  /** Closes the harness process; the session goes back to dormant (archive is what hides it). */
  async close(sid: string): Promise<void> {
    await this.waking.get(sid)?.catch(() => {}); // else the wake would finish after us and leave it running
    await this.toDormant(this.get(sid));
  }

  async closeAll(): Promise<void> {
    clearInterval(this.reaper);
    for (const f of this.follows.values()) f.close();
    this.follows.clear();
    this.stopTerminalDelivery();
    await Promise.allSettled([...this.sessions.values()].map((l) => this.toDormant(l)));
  }

  private get(sid: string): Live {
    const l = this.sessions.get(sid);
    if (!l) throw new HarelayError("no_session", `no live session ${sid}`);
    return l;
  }

  private alive(sid: string): Live {
    const l = this.get(sid);
    if (l.state === "dead" || l.state === "dormant") throw new HarelayError("session_dead", `session ${sid} has no running harness; resume it`);
    return l;
  }

  private emit(l: Live, ev: HarnessEvent, clamped = false) {
    if (!clamped) ev = clampEvent(ev);
    if (ev.k === "user_text") {
      const r = this.reg.session(l.sid);
      const title = [...ev.text.replace(/\s+/g, " ").trim()].slice(0, 40).join("") || ev.files?.[0]?.name?.slice(0,40) || (ev.image || ev.images?.length ? "图片" : "");
      if (r && !r.titleLocked && r.title === DEFAULT_TITLE && title) this.reg.patchSession(l.sid, { title });
    }
    if (ev.k === "turn_end" && ev.status === "failed" && this.reg.session(l.sid))
      this.reg.patchSession(l.sid, { lastFailure: (ev.error || "本轮执行失败").slice(0,240) });
    try {
      if (ev.k === "approval_request" && l.pending.has(ev.approvalId))
        this.onAttention?.({kind:"approval", sid:l.sid, approvalId:ev.approvalId});
      else if (ev.k === "turn_end" && ev.status === "failed" && (l.state === "running" || l.state === "waiting_approval"))
        this.onAttention?.({kind:"failure", sid:l.sid});
    } catch(e) { this.onError(e); }
    try { this.onRecord?.(l.sid,ev); } catch(e) { this.onError(e); }
    const seq = l.ring.push(ev);
    if (l.bufferingPage && ev.k !== "session_state" && ev.k !== "approval_request" && ev.k !== "approval_resolved") return;
    try {
      this.broadcast({ t: "event", sid: l.sid, seq, ev, epoch: l.epoch });
    } catch (e) {
      this.onError(e); // a broken transport must not change session state
    }
  }

  private setState(l: Live, state: SessionState) {
    if (l.state === state) return;
    l.state = state;
    if (state === "idle") l.idleSince = Date.now();
    this.emit(l, { k: "session_state", state });
    try { this.onStateChange?.(l.sid); } catch (e) { this.onError(e); }
  }

  /** Why the agent may answer this request itself, or undefined to ask the phone. */
  private autoAllow(l: Live, ev: Extract<HarnessEvent, { k: "approval_request" }>): "read" | "trust" | "yolo" | "session" | undefined {
    const level = this.reg.session(l.sid)?.approval ?? "normal";
    if (level !== "normal" && (AUTO[level] ?? []).includes(ev.kind)) return level;
    if (l.allowKeys.has(allowKey(ev))) return "session";
    return undefined;
  }

  private async pump(l: Live, session: HarnessSession) {
    // Consecutive text_deltas are merged so a streaming reply stays far below the relay's frame rate limit.
    let buf = "", timer: ReturnType<typeof setTimeout> | undefined;
    const flush = () => {
      clearTimeout(timer);
      timer = undefined;
      if (buf) this.emit(l, { k: "text_delta", text: buf });
      buf = "";
    };
    l.flushDeltas = flush;
    try {
      for await (const raw of session.events) {
        if (l.session !== session) break; // closed back to dormant
        if (l.replaying) continue;
        const ev = this.fromHarness(l.sid, raw);
        if (ev.k === "text_delta") {
          buf += ev.text;
          if (buf.length > 4096) flush();
          else timer ??= setTimeout(flush, this.coalesceMs);
          continue;
        }
        flush();
        if (ev.k === "approval_request") {
          const why = this.autoAllow(l, ev);
          if (why) {
            this.emit(l, { k: "approval_auto", approvalId: ev.approvalId, tool: ev.tool, input: ev.input, why }, true);
            session.respondApproval(ev.approvalId, "allow");
            continue;
          }
          l.pending.set(ev.approvalId, { approvalId: ev.approvalId, tool: ev.tool, input: ev.input, reason: ev.reason, kind: ev.kind, key: ev.key });
        }
        this.emit(l, ev, true);
        if (ev.k === "approval_request") this.setState(l, "waiting_approval");
        else if (ev.k === "turn_end") {
          l.pending.clear();
          this.setState(l, "idle");
          if (this.sessions.get(l.sid) === l) this.reg.patchSession(l.sid, { updatedAt: Date.now() });
          // The lease may have moved during the turn (a shell's lease take): follow it now that the turn is over.
        }
      }
    } catch (e) {
      flush();
      if (l.session === session) this.emit(l, { k: "error", message: e instanceof Error ? e.message : String(e) });
    }
    flush();
    if (l.session !== session) return; // closed on purpose, not a crash
    l.pending.clear();
    l.allowKeys.clear();
    if (l.state === "running" || l.state === "waiting_approval") {
      this.reg.patchSession(l.sid, { lastFailure: "工具进程已退出，本轮未完成" });
      try { this.onAttention?.({kind:"failure", sid:l.sid}); } catch(e) { this.onError(e); }
    }
    this.setState(l, "dead");
  }
}
