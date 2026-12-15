import type { AttentionNotice } from "@harelay/protocol";
import { imagePreviews } from "@harelay/protocol";
import { existsSync, mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type {
  AgentToPhone, ApprovalKind, ControlOwner, TerminalWait, ApprovalLevel, ChatImage, Decision, HarnessEvent, IndexSession, ModelInfo, PendingApproval, SeqEvent, SessionRecord, SessionState,
} from "@harelay/protocol";
import type { AutomationServer, HarnessAdapter, HarnessSession, ModelContext, TerminalActivity, TranscriptFollow } from "./adapters/types";
import { clampEvent } from "./clamp";
import { FORCE_TAKEOVER_NOTICE, HANDBACK_NOTICE, INTERJECT_DONE_NOTICE, INTERJECT_NOTICE, QUEUED_NOTICE, TAKEOVER_NOTICE } from "./control-lease";
import { HarelayError, withTimeout } from "./errors";
import { clashesWithHome, realpathPlain } from "./paths";
import { selectedModel } from "@harelay/protocol";
import { checkApproval, checkModel, Registry } from "./registry";
import { RingBuffer } from "./ring-buffer";

export { HarelayError };

const DEFAULT_TITLE = "新会话";
const READ_ONLY = "终端 Claude 正在控制这个会话";

/** dispatch found the terminal mid-turn: send() goes back to waiting. */
class TerminalBusy extends Error {}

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
  /** Whether the last control check found the session read-only (undefined = not checked in this Live yet). */
  readOnly?: boolean;
  /** Resolved when a running turn ends (turn_end, death or close). */
  settle?: (() => void)[];
}

/**
 * The native transcript followed while another process may write it: "ro" (it drives the session) keeps the
 * transcript's events in `ring` under the Live's epoch and pushes new ones live; "lease" (harelay holds the lease)
 * only watches for a human typing into the terminal.
 */
interface Follow { mode: "ro" | "lease"; epoch: string; ring: RingBuffer<HarnessEvent>; loaded: boolean; early: HarnessEvent[][]; ready: Promise<void>; close: () => void }

export interface SessionManagerOptions {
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
  /** A web message waits this long for a busy terminal before clients hear "still busy" (it keeps waiting). */
  terminalWait?: { pollMs?: number; timeoutMs?: number };
  /**
   * After an interjected web turn ends, harelay waits this long for the next web message (the durable queue sends it
   * right after the turn) before it hands control back to the terminal.
   */
  interjectGraceMs?: number;
}

type SessionUpdate = { title?: string; archived?: boolean; model?: string; effort?: string; approval?: ApprovalLevel };

export interface StartOptions { handoffId?: string; resumeId?: string; projectId?: string; botId?: string; instructions?: string; sid?: string; model?: string; effort?: string; approval?: ApprovalLevel }

/** One page of a session's events; readOnly: another process drives it (events come from its transcript). */
export type SyncResult = { events: SeqEvent[]; truncated: boolean; pendingApprovals: PendingApproval[]; epoch: string; hasEarlier?: boolean; readOnly?: ControlOwner; leased?: boolean; interjecting?: boolean; waitingForTerminal?: TerminalWait };

export interface SendOptions { /** Take control now even while the terminal is mid-turn (it is not interrupted). */ force?: boolean }

export class SessionManager {
  private sessions = new Map<string, Live>();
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
  private terminalWait: { pollMs: number; timeoutMs: number };
  private follows = new Map<string, Follow>();
  /** Web messages waiting for the terminal's turn to end, by sid; `noticed`: the terminal was warned already. */
  private waits = new Map<string, TerminalWait & { turn: () => Promise<void>; cancel: (e: Error) => void }>();
  private noticed = new Set<string>();
  /**
   * Sessions harelay took over only for web turns while the terminal's subagents run: control goes back to the
   * terminal by itself once those turns are done (endInterjection).
   */
  private interjecting = new Set<string>();
  private interjectTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private interjectGraceMs: number;
  /** send() calls in flight per session (an interjection lasts while one is). */
  private sending = new Map<string, number>();

  constructor(o: SessionManagerOptions) {
    this.adapters = new Map(o.adapters.map((a) => [a.name, a]));
    this.reg = o.registry ?? new Registry({ home: mkdtempSync(join(tmpdir(), "harelay-sm-")) });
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
    this.terminalWait = { pollMs: 1000, timeoutMs: 10 * 60_000, ...o.terminalWait };
    this.interjectGraceMs = o.interjectGraceMs ?? 1500;
    for (const r of this.reg.sessions()) if (!r.archived) this.sessions.set(r.id, this.dormant(r.id));
    this.reaper = setInterval(() => this.reap(), Math.min(60_000, this.idleMs));
    (this.reaper as { unref?: () => void }).unref?.();
  }

  private dormant(sid: string): Live {
    return { sid, session: null, epoch: crypto.randomUUID().slice(0, 8), ring: new RingBuffer(this.bufferSize), pending: new Map(), allowKeys: new Set(), state: "dormant", idleSince: Date.now() };
  }

  private reap() {
    // Contested sessions: notice a terminal that exited or a lease changed from a shell without waiting for a request.
    for (const sid of this.follows.keys()) if (!this.waits.has(sid)) void this.control(this.reg.session(sid)).catch(this.onError);
    const cutoff = Date.now() - this.idleMs;
    for (const l of this.sessions.values()) {
      if (l.state !== "idle" || l.pending.size || l.idleSince >= cutoff || this.controls.has(l.sid) || this.waking.has(l.sid)) continue;
      if (l.session && !l.session.keepAliveWhileIdle) void this.toDormant(l).catch(this.onError);
    }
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
      const f = this.follows.get(l.sid), ro = f?.mode === "ro" && f.epoch === l.epoch ? f.ring : undefined;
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
    return l.ring.since(0).events.map(e => e.ev);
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
      // Another process drives it: open it read-only instead of failing (the phone shows "接管").
      const rec = this.reg.session(sid);
      if (!(this.leased(rec) && await this.owner(rec))) await this.wake(sid);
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
        if (!(this.leased(known) && await this.owner(known))) await this.wake(known.id);
        return { sid: known.id };
      }
    }
    if (!(await this.isAvailable(a))) {
      throw new HarelayError("harness_unavailable", `${harness} is not installed or not usable`);
    }
    const realCwd = this.checkCwd(cwd);
    await this.checkEffort(harness, model, opts.effort, { cwd: realCwd, resumeId: opts.resumeId });
    const now = Date.now();
    const rec: SessionRecord = {
      id: crypto.randomUUID(), harness, cwd, projectId, botId, ...(opts.handoffId ? {handoffId: opts.handoffId} : {}), title: DEFAULT_TITLE, resumeId, createdAt: now, updatedAt: now,
      ...(model ? { model } : {}), ...(opts.effort ? { effort: opts.effort } : {}), ...(approval ? { approval } : {}),
    };
    if (this.leased(rec) && await this.owner(rec)) {
      // A terminal still runs this conversation: list it dormant and read-only until the user takes it over.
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
    try {
      return await withTimeout(
        a.start({ cwd, nativeDefaultModel: rec.nativeDefaultModel, ...(this.automationServer && { automation: this.automationServer(rec.id, cwd, rec.projectId) }), resumeId: rec.resumeId, instructions, model: rec.model, effort: rec.effort, approval: rec.approval }, start.signal), this.timeouts.startMs, "harness_unavailable", `${a.name} did not start in time`,
        (late) => void late.close().catch(this.onError),
      );
    } catch (error) {
      start.abort();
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
    const cwd = this.checkCwd(rec.cwd); // the directory may have been swapped for a symlink since the session was created
    if (this.leased(rec) && await this.owner(rec)) throw new HarelayError("read_only", READ_ONLY);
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
    if (effort !== undefined) await this.checkEffort(rec.harness, model ?? rec.model, effort, rec);
    if (title !== undefined) this.reg.patchSession(sid, { title, titleLocked: true });
    if (model !== undefined || effort !== undefined || approval !== undefined)
      await this.reconfigure(sid, rec, model, approval, effort);
    if (archived === true && !rec.archived) {
      const l = this.sessions.get(sid);
      this.sessions.delete(sid);
      this.follows.get(sid)?.close();
      this.follows.delete(sid);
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

  /**
   * Sends a turn. When a terminal Claude drives the conversation, harelay takes it over first (last one to type
   * wins): at once when the terminal is idle (or with force), else the message waits — in submit order — until the
   * terminal's running turn ends. Nothing is ever interrupted.
   */
  async send(sid: string, text: string, images: ChatImage[] = [], onDispatch?: () => void, opts: SendOptions = {}): Promise<void> {
    if (typeof text !== "string") throw new HarelayError("bad_request", "text must be a string");
    // Harnesses without control leases skip every await, so a close() right after send() still sees the wake.
    if (!this.leased(this.reg.session(sid))) return this.inOrder(sid, () => this.dispatch(sid, text, images, onDispatch, opts));
    this.sending.set(sid, (this.sending.get(sid) ?? 0) + 1);
    try {
      for (;;) {
        await this.awaitTerminal(sid, !!opts.force);
        try {
          return await this.inOrder(sid, () => this.dispatch(sid, text, images, onDispatch, opts));
        } catch (e) {
          if (!(e instanceof TerminalBusy)) throw e;
        }
      }
    } finally {
      const n = (this.sending.get(sid) ?? 1) - 1;
      if (n > 0) this.sending.set(sid, n);
      else this.sending.delete(sid);
      if (this.interjecting.has(sid)) this.scheduleInterjectEnd(sid);
    }
  }

  /** What the terminal is doing; a failed check counts as "subagent" (an interjection hands control back anyway). */
  private async activity(a: HarnessAdapter, resumeId: string): Promise<TerminalActivity> {
    if (!a.controlBusy) return false;
    return a.controlBusy(resumeId).catch(() => "subagent" as const);
  }

  /**
   * Waits while the terminal that drives sid is mid-turn. All senders of a session share one wait and are let go in
   * the order they arrived (each by the same number of hops, so send() reaches inOrder in submit order).
   */
  private async awaitTerminal(sid: string, force: boolean) {
    if (force) return;
    for (;;) {
      const existing = this.waits.get(sid);
      if (existing) return existing.turn();
      const rec = this.reg.session(sid);
      if (!this.leased(rec)) return;
      const a = this.adapter(rec.harness);
      // Only the terminal's main turn makes a web message wait; running subagents are interjected (see dispatch).
      if (!(await this.owner(rec)) || (await this.activity(a, rec.resumeId)) !== "turn") return;
      if (!this.waits.has(sid)) this.startWait(sid, rec, a);
    }
  }

  /**
   * Warns the busy terminal (fails closed: undelivered = read_only for every waiting sender), tells every client the
   * message is queued, then polls until the terminal's turn ends, harelay got the lease some other way (强制接管), or
   * the terminal is gone. After timeoutMs clients hear "still busy"; the message keeps waiting. interrupt() cancels.
   */
  private startWait(sid: string, rec: SessionRecord & { resumeId: string }, a: HarnessAdapter) {
    const turns: { ok: () => void; fail: (e: unknown) => void }[] = [];
    let cancel!: (e: Error) => void;
    const cancelled = new Promise<never>((_, fail) => (cancel = fail));
    cancelled.catch(() => {});
    const w: TerminalWait & { turn: () => Promise<void>; cancel: (e: Error) => void } = {
      since: Date.now(), cancel, turn: () => new Promise<void>((ok, fail) => turns.push({ ok, fail })),
    };
    const announce = (owner?: ControlOwner) => {
      const { since, stillBusy } = w;
      try { this.broadcast({ t: "control", sid, ...(owner ? { readOnly: owner } : {}), waitingForTerminal: { since, ...(stillBusy ? { stillBusy } : {}) } }); } catch (e) { this.onError(e); }
    };
    this.waits.set(sid, w);
    void (async () => {
      if (!this.noticed.has(sid)) {
        try { await a.notifyControl?.(rec.resumeId, QUEUED_NOTICE(sid)); } catch (e) { throw new HarelayError("read_only", `未能通知终端，消息没有排队：${msg(e)}`); }
        this.noticed.add(sid);
      }
      announce(await this.owner(rec));
      for (;;) {
        await Promise.race([Bun.sleep(this.terminalWait.pollMs), cancelled]);
        const owner = await this.owner(rec);
        if (!owner || (await this.activity(a, rec.resumeId)) !== "turn") return;
        if (!w.stillBusy && Date.now() - w.since >= this.terminalWait.timeoutMs) { w.stillBusy = true; announce(owner); }
      }
    })().then(() => {
      if (this.waits.get(sid) === w) this.waits.delete(sid);
      for (const t of turns.splice(0)) t.ok();
    }, async (e) => {
      if (this.waits.get(sid) === w) this.waits.delete(sid);
      this.noticed.delete(sid); // a later takeover tells the terminal again
      for (const t of turns.splice(0)) t.fail(e);
      const { readOnly } = await this.control(rec).catch(() => ({ readOnly: undefined }));
      try { this.broadcast({ t: "control", sid, ...(readOnly ? { readOnly } : {}) }); } catch (x) { this.onError(x); }
    });
  }

  /**
   * harelay takes the conversation from the terminal for a send: the lease, then a notice (fail closed: an
   * undelivered notice leaves the lease alone and the send fails read_only), then a fresh harness on the latest
   * transcript. Runs inside inOrder.
   */
  private async autoTakeover(sid: string, rec: SessionRecord & { resumeId: string }, mode: "normal" | "interject" | "force") {
    const a = this.adapter(rec.harness);
    if (!a.takeControl) throw new HarelayError("read_only", READ_ONLY);
    const notice = mode === "force" ? FORCE_TAKEOVER_NOTICE(sid) : mode === "interject" ? INTERJECT_NOTICE(sid) : this.noticed.has(sid) ? undefined : TAKEOVER_NOTICE(sid);
    try {
      await a.takeControl(rec.resumeId, notice);
    } catch (e) {
      throw new HarelayError("read_only", e instanceof HarelayError && e.code === "internal" ? e.message : `${READ_ONLY}：${msg(e)}`);
    }
    this.noticed.delete(sid);
    if (mode === "interject") this.interjecting.add(sid);
    else this.interjecting.delete(sid);
    await this.restartFromTranscript(sid);
    await this.control(rec);
  }

  /** Our ring (and any idle harness) predate the other side's turns: drop them so the next wake replays the transcript. */
  private async restartFromTranscript(sid: string) {
    const l = this.get(sid);
    await this.waking.get(sid)?.catch(() => {});
    await this.toDormant(l);
    if (this.sessions.get(sid) === l) this.sessions.set(sid, { ...this.dormant(sid), control: l.control, readOnly: false });
  }

  private async dispatch(sid: string, text: string, images: ChatImage[], onDispatch?: () => void, opts: SendOptions = {}) {
    // Checked on every send: a terminal can take the lease back while harelay's own harness is still up.
    const rec0 = this.reg.session(sid);
    if (this.leased(rec0) && await this.owner(rec0)) {
      const a = this.adapter(rec0.harness);
      // Main turn running: wait for it. Main turn idle but subagents at work: interject (control comes back by itself).
      const why = opts.force ? false : await this.activity(a, rec0.resumeId);
      if (why === "turn") throw new TerminalBusy();
      await this.autoTakeover(sid, rec0, opts.force ? "force" : why === "subagent" ? "interject" : "normal");
    } else if (opts.force && this.leased(rec0) && this.interjecting.has(sid)) {
      await this.forceDuringInterjection(sid, rec0);
    }
    const waking = this.waking.get(sid);
    if (waking) await waking;
    else if (this.get(sid).state === "dormant") await this.wake(sid);
    const l = this.alive(sid);
    if (l.state !== "idle") throw new HarelayError("busy", "a turn is already running; wait or interrupt");
    if (images.length && !l.session!.supportsImages) throw new HarelayError("bad_request", "当前 harness 不支持图片输入");
    const rec = this.reg.session(sid);
    if (l.activeSettings && rec) {
      await l.session!.configure?.({ model: rec.model, effort: rec.effort, approval: rec.approval });
      l.activeSettings = undefined;
    }
    if (rec?.lastFailure) this.reg.patchSession(sid, {lastFailure: undefined});
    onDispatch?.();
    this.emit(l, { k: "user_text", text, ...imagePreviews(images.map(({ preview }) => ({ preview }))) });
    this.setState(l, "running");
    try {
      l.session!.send(text, images);
    } catch (e) {
      this.emit(l, { k: "turn_end", status: "failed", error: e instanceof Error ? e.message : String(e) });
      this.setState(l, "idle");
    }
  }

  async interrupt(sid: string): Promise<void> {
    const w = this.waits.get(sid);
    if (w) return w.cancel(new HarelayError("bad_request", "已取消：排队的消息没有发送"));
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

  /**
   * The live process outside harelay that controls this session's native conversation, if harelay doesn't hold its
   * lease; undefined = harelay may start and send. A failed check counts as free (the adapter's own start guard remains).
   */
  private async owner(rec: SessionRecord | undefined): Promise<ControlOwner | undefined> {
    return (await this.control(rec)).readOnly;
  }

  /** readOnly: who else drives it; leased: harelay holds the lease. Every change is broadcast to all clients. */
  /** The session's harness can be driven by another process too (it has control leases). */
  private leased(rec: SessionRecord | undefined): rec is SessionRecord & { resumeId: string } {
    return !!rec?.resumeId && !!this.adapters.get(rec.harness)?.controlOwner;
  }

  private async control(rec: SessionRecord | undefined): Promise<{ readOnly?: ControlOwner; leased?: boolean; interjecting?: boolean }> {
    if (!this.leased(rec)) return {};
    const a = this.adapters.get(rec.harness)!;
    let c: { readOnly?: ControlOwner; leased?: boolean; interjecting?: boolean };
    try {
      const readOnly = await a.controlOwner!(rec.resumeId), leased = await a.holdsControl?.(rec.resumeId);
      c = { ...(readOnly ? { readOnly } : {}), ...(leased ? { leased } : {}) };
    } catch (e) { this.onError(e); return {}; }
    if (!c.leased) this.interjecting.delete(rec.id); // the lease moved some other way: nothing to hand back
    else if (this.interjecting.has(rec.id)) c.interjecting = true;
    let l = this.sessions.get(rec.id);
    if (l) l = await this.followControl(l, !!c.readOnly);
    if (l) this.follow(l, rec, c.readOnly ? "ro" : c.leased ? "lease" : undefined);
    const key = JSON.stringify([c.readOnly?.pid, c.readOnly?.by, !!c.leased, !!c.interjecting]);
    if (l && l.control !== key) {
      // The first look only records the state: clients learn it from their sync reply.
      const announce = l.control !== undefined || !!c.readOnly || !!c.leased;
      l.control = key;
      const w = this.waits.get(rec.id);
      if (announce) {
        try { this.broadcast({ t: "control", sid: rec.id, ...c, ...(w && c.readOnly ? { waitingForTerminal: { since: w.since, ...(w.stillBusy ? { stillBusy: true } : {}) } } : {}) }); } catch (e) { this.onError(e); }
        // The index (epoch, lastSeq) changed with it; older clients only learn that from index_changed.
        try { this.onStateChange?.(rec.id); } catch (e) { this.onError(e); }
      }
    }
    return c;
  }

  /**
   * Starts, keeps or stops following the session's transcript. "ro": its events are the read-only view (one ring for
   * the Live's epoch, so index and sync agree) and new ones are pushed to clients as they are written. "lease": a
   * human typing into the terminal hands control back to it (autoTakeback).
   */
  private follow(l: Live, rec: SessionRecord & { resumeId: string }, mode: Follow["mode"] | undefined) {
    const sid = rec.id, old = this.follows.get(sid);
    if (old && old.mode === mode && (mode === "lease" || old.epoch === l.epoch)) return;
    if (old) { this.follows.delete(sid); old.close(); }
    const a = this.adapters.get(rec.harness);
    if (!mode || !a?.followTranscript) return;
    const f: Follow = { mode, epoch: l.epoch, ring: new RingBuffer(this.bufferSize), loaded: false, early: [], ready: Promise.resolve(), close: () => {} };
    const push = (evs: HarnessEvent[]) => {
      for (const raw of evs) {
        const ev = clampEvent(raw), seq = f.ring.push(ev);
        try { this.broadcast({ t: "event", sid, seq, ev, epoch: f.epoch }); } catch (e) { this.onError(e); }
      }
    };
    this.follows.set(sid, f);
    f.ready = a.followTranscript(rec.cwd, rec.resumeId, {
      history: mode === "ro",
      onEvents: (evs) => {
        if (this.follows.get(sid) !== f || mode !== "ro") return;
        if (f.loaded) push(evs); else f.early.push(evs);
      },
      onHuman: () => { if (this.follows.get(sid) === f && mode === "lease") void this.autoTakeback(sid).catch(this.onError); },
      onError: this.onError,
    }).then((h: TranscriptFollow) => {
      if (this.follows.get(sid) !== f) return h.close();
      f.close = h.close;
      for (const ev of h.history) f.ring.push(clampEvent(ev));
      f.loaded = true;
      for (const evs of f.early.splice(0)) push(evs);
    }, (e) => {
      if (this.follows.get(sid) === f) this.follows.delete(sid);
      throw e;
    });
    f.ready.catch(() => {});
  }

  /**
   * A human typed into the terminal while harelay held the lease: the terminal owns the conversation again. A turn
   * of ours that is running is never cut short: control moves once it ends. No notice: the human is there.
   */
  private autoTakeback(sid: string): Promise<void> {
    this.interjecting.delete(sid); // the human is at the terminal: no "interjection over" notice
    return this.inOrder(sid, async () => {
      const rec = this.reg.session(sid);
      if (!this.leased(rec)) return;
      const a = this.adapter(rec.harness);
      if (!a.yieldControl || !(await a.holdsControl?.(rec.resumeId))) return;
      const l0 = this.sessions.get(sid);
      if (l0) await this.settled(l0);
      if (!(await a.holdsControl?.(rec.resumeId))) return;
      await this.waking.get(sid)?.catch(() => {});
      const l = this.sessions.get(sid);
      if (l?.state === "running" || l?.state === "waiting_approval") return this.autoTakeback(sid);
      if (l) await this.toDormant(l).catch(this.onError);
      await a.yieldControl(rec.resumeId);
      await this.control(rec);
    });
  }

  /** Resolves once l has no running turn. */
  private settled(l: Live): Promise<void> {
    if (l.state !== "running" && l.state !== "waiting_approval") return Promise.resolve();
    return new Promise((r) => (l.settle ??= []).push(r));
  }

  /**
   * Catches up with a lease changed behind our back (`harelay lease takeover|handback` from a shell, or a terminal's
   * `lease take`): read-only -> ours drops the ring that missed the other side's turns, so the next wake replays the
   * transcript; ours -> read-only puts an idle harness of ours to sleep. A running turn is left alone.
   */
  private async followControl(l: Live, readOnly: boolean): Promise<Live> {
    const was = l.readOnly;
    if (was === readOnly) return l;
    // A running turn is left alone; turn_end checks again.
    if (l.state === "running" || l.state === "waiting_approval") return l;
    // The first look at a Live that has shown nothing yet only records it.
    if (was === undefined && (!readOnly || (!l.session && l.ring.lastSeq === 0))) { l.readOnly = readOnly; return l; }
    await this.waking.get(l.sid)?.catch(() => {});
    await this.toDormant(l).catch(this.onError);
    if (this.sessions.get(l.sid) !== l || l.session) return l;
    // Either way the view's source changes (live ring <-> transcript): a new epoch makes every client reload.
    const fresh = { ...this.dormant(l.sid), control: l.control, readOnly };
    this.sessions.set(l.sid, fresh);
    return fresh;
  }

  /**
   * Makes harelay the controller of a session another process drives. Nothing is stopped: the other process keeps
   * running and is told (over its cross-session socket) to stay read-only. Idempotent: when harelay already holds the
   * lease nothing is sent again. Harelay restarts its own harness so it resumes the latest transcript.
   */
  takeover(sid: string): Promise<void> {
    return this.inOrder(sid, async () => {
      this.get(sid);
      const rec = this.reg.session(sid);
      if (!rec?.resumeId) throw new HarelayError("bad_request", "这个会话还没有原生会话记录，无需接管");
      const a = this.adapter(rec.harness);
      if (!a.takeControl) throw new HarelayError("bad_request", `${rec.harness} 不支持接管`);
      const was = await this.owner(rec), l = this.get(sid);
      if (was && l.session && l.state !== "idle" && l.state !== "dead") throw new HarelayError("busy", "a turn is already running; wait or interrupt");
      const interjected = this.interjecting.delete(sid);
      // 强制接管 keeps the lease (no handback after the turn) and asks the terminal to stop its subagents.
      if (!(await a.takeControl(rec.resumeId, FORCE_TAKEOVER_NOTICE(sid))) && interjected) await a.notifyControl?.(rec.resumeId, FORCE_TAKEOVER_NOTICE(sid));
      this.noticed.delete(sid);
      if (was) await this.restartFromTranscript(sid);
      await this.control(rec);
      await this.wake(sid);
    });
  }

  /** 强制接管 while interjecting: harelay keeps the lease after all and asks the terminal to stop its subagents. */
  private async forceDuringInterjection(sid: string, rec: SessionRecord & { resumeId: string }) {
    if (!this.interjecting.delete(sid)) return;
    const a = this.adapter(rec.harness);
    try { await a.notifyControl?.(rec.resumeId, FORCE_TAKEOVER_NOTICE(sid)); } catch (e) { this.onError(e); }
    await this.control(rec);
  }

  private scheduleInterjectEnd(sid: string) {
    clearTimeout(this.interjectTimers.get(sid));
    const t = setTimeout(() => {
      if (this.interjectTimers.get(sid) === t) this.interjectTimers.delete(sid);
      void this.endInterjection(sid).catch(this.onError);
    }, this.interjectGraceMs);
    (t as { unref?: () => void }).unref?.();
    this.interjectTimers.set(sid, t);
  }

  /**
   * The interjected web turns are done (none running, none being sent): harelay's harness goes dormant and the lease
   * goes back to the terminal, with a notice, so the terminal handles its subagents' results with full control. A
   * turn or send still in flight reschedules this when it ends.
   */
  private endInterjection(sid: string): Promise<void> {
    return this.inOrder(sid, async () => {
      if (!this.interjecting.has(sid)) return;
      const l = this.sessions.get(sid);
      if (l && (l.state === "running" || l.state === "waiting_approval")) return;
      if ((this.sending.get(sid) ?? 0) > 0) return;
      this.interjecting.delete(sid);
      const rec = this.reg.session(sid);
      if (!this.leased(rec)) return;
      const a = this.adapter(rec.harness);
      if (!a.releaseControl || !(await a.holdsControl?.(rec.resumeId))) { await this.control(rec); return; }
      await this.waking.get(sid)?.catch(() => {});
      if (l) await this.toDormant(l).catch(this.onError);
      try { await a.releaseControl(rec.resumeId, INTERJECT_DONE_NOTICE(sid)); } catch (e) { this.onError(e); } finally { await this.control(rec); }
    });
  }

  /** Gives control back to the other live process: tells it so and puts harelay's own harness to sleep. */
  handback(sid: string): Promise<void> {
    return this.inOrder(sid, async () => {
      const l = this.get(sid), rec = this.reg.session(sid);
      if (!rec?.resumeId) throw new HarelayError("bad_request", "这个会话还没有原生会话记录");
      const a = this.adapter(rec.harness);
      if (!a.releaseControl) throw new HarelayError("bad_request", `${rec.harness} 不支持交还`);
      this.interjecting.delete(sid);
      if (!(await a.holdsControl?.(rec.resumeId))) return; // nothing to hand back (a second client, or never taken)
      if (l.state === "running" || l.state === "waiting_approval") throw new HarelayError("busy", "a turn is already running; wait or interrupt");
      await this.waking.get(sid)?.catch(() => {});
      await this.toDormant(l);
      try { await a.releaseControl(rec.resumeId, HANDBACK_NOTICE(sid)); } finally { await this.control(rec); }
    });
  }

  async sync(sid: string, lastSeq: number, maxBytes = 512 * 1024, page: { limit?: number; before?: number } = {}): Promise<SyncResult> {
    const rec = this.reg.session(sid), { readOnly: owner, leased, interjecting } = this.leased(rec) ? await this.control(rec) : {};
    const d = this.get(sid); // after control(): catching up with a lease change may have replaced the Live
    if (owner && rec?.resumeId) {
      // Read-only: show the native transcript without starting a harness, under the Live's own epoch (the one the
      // index reports: older web clients reset a view whose epoch differs from the index's). Entering read-only always
      // starts a new Live, so these seqs never mix with a live ring's.
      const w = this.waits.get(sid), waiting = w ? { waitingForTerminal: { since: w.since, ...(w.stillBusy ? { stillBusy: true } : {}) } } : {};
      const f = this.follows.get(sid);
      if (f?.mode === "ro" && f.epoch === d.epoch && await f.ready.then(() => true, () => false) && this.follows.get(sid) === f)
        return { ...this.slice(f.ring, [], d.epoch, lastSeq, maxBytes, page), readOnly: owner, ...waiting };
      const ring = new RingBuffer<HarnessEvent>(this.bufferSize);
      for (const ev of (await this.adapter(rec.harness).readHistory?.(rec.cwd, rec.resumeId)) ?? []) ring.push(clampEvent(ev));
      return { ...this.slice(ring, [], d.epoch, lastSeq, maxBytes, page), readOnly: owner, ...waiting };
    }
    // Only an empty ring needs the harness's replay; otherwise reading must not respawn a closed harness.
    if (d.state === "dormant" && d.ring.lastSeq === 0) {
      // A paged reader will receive the requested suffix after wake. Keep replay out of the live stream.
      if (page.limit) d.bufferingPage = true;
      try { await this.wake(sid); } finally { d.bufferingPage = false; }
    } else if (d.bufferingPage) {
      await this.waking.get(sid);
    }
    const l = this.get(sid);
    return { ...this.slice(l.ring, [...l.pending.values()], l.epoch, lastSeq, maxBytes, page), ...(leased ? { leased } : {}), ...(interjecting ? { interjecting } : {}) };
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
    for (const w of this.waits.values()) w.cancel(new HarelayError("no_session", "工作机正在停止"));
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
    if (state !== "running" && state !== "waiting_approval" && l.settle) for (const r of l.settle.splice(0)) r();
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
        const ev = clampEvent(raw);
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
          if (this.follows.has(l.sid) && !this.controls.has(l.sid)) void this.control(this.reg.session(l.sid)).catch(this.onError);
          if (this.interjecting.has(l.sid)) this.scheduleInterjectEnd(l.sid);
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
