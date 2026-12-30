import { isChatImage, MAX_IMAGES_PER_MESSAGE } from "@harelay/protocol";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  PeerCrypto, RelayClient,
  type HarnessStartResult, type TerminalTarget, type AgentToPhone, type Bot, type DeviceId, type Identity, type LibraryFile, type Index, type IndexSession, type PhoneToAgent, type Project, type Transfer, type TransferReceipt,
} from "@harelay/protocol";
import type { HarnessAdapter } from "./adapters/types";
import { HarelayError } from "./errors";
import { botHomeId, clashesWithHome, isAncestorOrSelf, realpathPlain } from "./paths";
import { Registry } from "./registry";
import { SessionManager } from "./session-manager";
import { BrowserPush } from "./browser-push";
import { HistorySearch } from "./history-search";
import { getTransferDraft } from "./transfer-draft";
import { checkTransfer } from "./transfers";
import { handoffText } from "./handoff";
import { MessageQueue } from "./message-queue";
import { GroupService } from "./group-service";
import { syncAdmission } from "./enrollment";
import { Workspace } from "./workspace";
import { agentVersion } from "./version";
import { writePrivate, loadConfig, loadIdentity, loadPeers, peersStamp, recordPeerActivity, type Config, type Peer } from "./store";

import { Automations, AutomationScheduler } from "./automations";
declare const HARELAY_STANDALONE: boolean;

const MAX_BOX = 1024 * 1024 - 4096;

export class Agent {
  readonly identity: Identity;
  readonly config: Config;
  readonly sessions: SessionManager;
  readonly registry: Registry;
  readonly workspace: Workspace;
  private push: BrowserPush;
  private history: HistorySearch;
  private queue: MessageQueue;
  private groups: GroupService;
  private tasks: Automations;
  private scheduler: AutomationScheduler;
  private crypto: PeerCrypto;
  private relay: RelayClient;
  private peers: Peer[] = [];
  private connectedAt = 0;
  private lastStarts = new Map<string, HarnessStartResult>();
  private stamp: string | null = null;
  private subscribers = new Set<DeviceId>();
  private indexTimer?: ReturnType<typeof setTimeout>;
  private receiving = new Map<string,{spec: string; promise: Promise<TransferReceipt>}>();
  private opening = new Map<string, Promise<string>>();

  constructor(private home: string, private adapters: HarnessAdapter[], private log: (msg: string) => void = console.error, timeouts?: { startMs: number; listMs: number }) {
    const id = loadIdentity(home);
    if (!id) throw new Error(`no identity in ${home}; run \`harelay init\` first`);
    this.identity = id;
    this.config = loadConfig(home);
    try {
      const rows = JSON.parse(readFileSync(join(home, "harness-starts.json"), "utf8"));
      for (const { name } of adapters) {
        const row = rows?.[name];
        if (row && Number.isFinite(row.at) && ["started", "unavailable", "timeout", "failed"].includes(row.result)) this.lastStarts.set(name, row);
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") this.log("无法读取上次的 harness 启动记录");
    }
    this.crypto = new PeerCrypto(id, "agent");
    this.registry = new Registry({ home, onError: (e) => this.log(`cannot save sessions/projects/bots: ${e instanceof Error ? e.message : String(e)}`) });
    this.push = new BrowserPush(home, this.config.relay, id => this.currentPeers().find(p => p.id === id)?.pairedAt, this.log);
    this.history = new HistorySearch(home);
    this.workspace = new Workspace({ home, registry: this.registry });
    const realHome = realpathSync(home);
    this.tasks = new Automations(home);
    const cli = typeof HARELAY_STANDALONE !== "undefined" && HARELAY_STANDALONE ? [] : [join(import.meta.dir, "cli.ts")];
    this.sessions = new SessionManager({
      onHarnessStart: (name, result) => {
        this.lastStarts.set(name, result);
        try { writePrivate(home, "harness-starts.json", Object.fromEntries(this.lastStarts)); }
        catch (e) { this.log("无法保存 harness 启动记录：" + String(e)); }
        this.indexChanged();
      },
      adapters, broadcast: (m) => this.broadcast(m), registry: this.registry, timeouts, forbiddenRoots: [home],
      isAllowedInside: (p) => { const id = botHomeId(realHome, p); return this.registry.bots().some((b) => b.id === id); },
      automationServer: (sid, cwd, projectId) => {
        const project = this.registry.projects().find(p => projectId ? p.id === projectId : p.path === cwd);
        return {command: process.execPath, args: [...cli, "automation-mcp", realHome, sid, cwd, ...(project ? [project.id] : [])]};
      },
      resolveInstructions: (rec) => (rec.botId ? this.registry.bots().find((b) => b.id === rec.botId)?.instructions : undefined),
      onAttention: notice => {
        if (notice.kind !== "failure" || !this.registry.session(notice.sid)?.automation) this.push.notify(notice);
      },
      pictures: () => this.queue.pictures,
      pendingReceipts: sid => this.queue.pendingReceipts(sid),
      onTerminalReceipt: (sid,id) => this.queue?.confirmTerminal(sid,id),
      onArchive: sid => { this.groups?.record(sid,{k:"turn_end",status:"interrupted"}); this.queue.discardSession(sid); this.scheduler.archive(sid); },
      onRecord: (sid,ev) => { this.groups?.record(sid,ev); this.queue.transfers.record(sid,ev); this.scheduler.record(sid,ev); this.history.record(sid,ev); },
      onStateChange: sid => { this.indexChanged(); this.queue.schedule(sid); },
      onError: (e) => this.log(`broadcast failed: ${e instanceof Error ? e.message : String(e)}`),
    });
    this.scheduler = new AutomationScheduler(this.tasks, this.sessions, this.log,
      () => this.tasksChanged(), sid => { this.indexChanged(); this.push.notify({kind:"automation", sid}); });
    this.queue = new MessageQueue(home, {
      state: sid => this.sessions.state(sid), paired: id => this.isPeer(id),
      recoverTerminal: sid => { void this.sessions.recoverTerminal(sid).catch(e => this.log(String(e))); },
      sendTerminal: (sid,target,text,id) => this.sessions.sendTerminal(sid,target,text,id),
      send: (sid,text,images,onDispatch) => this.sessions.send(sid,text,images,onDispatch), changed: () => this.indexChanged(),
    }, this.config.libraryMaxBytes);
    this.groups = new GroupService({
      home,identity:id,registry:this.registry,workspace:this.workspace,sessions:this.sessions,log:this.log,
      send:(to,box)=>{ this.relay.send(to,box,"group_env"); }, changed:()=>this.indexChanged(),
      routes:()=>syncAdmission(home,this.config.relay,id,{ requirePrivate: this.config.privateRelay ?? false, groupPeers: () => this.groups.peers() }).then(()=>{}),
    });
    this.registry.onChange(() => this.indexChanged());
    this.relay = new RelayClient({
      url: this.config.relay,
      identity: id,
      requirePrivate: this.config.privateRelay,
      admission: () => {
        const config = loadConfig(home);
        const workerName = config.relay === this.config.relay ? config.name : this.config.name;
        return { workerName, peers: loadPeers(home).map(p => p.id), groupPeers: this.groups.peers() };
      },
      onGroupEnvelope: (from,box)=>this.groups.envelope(from,box),
      onEnvelope: (from, box) => this.onEnvelope(from, box),
      onPeerOffline: (to) => this.subscribers.delete(to),
      onStatus: (s) => {
        this.log(`relay ${this.config.relay}: ${s}`);
        // Offer events to every paired phone after (re)connect, even before it says hello.
        if (s === "online") {
          this.connectedAt = Date.now();
          this.subscribers = new Set(this.currentPeers().map((p) => p.id));
        }
      },
    });
  }

  get deviceId(): DeviceId { return this.relay.deviceId; }

  /** Resolves once authenticated with the relay; keeps reconnecting afterwards. */
  start(): Promise<void> {
    this.groups.start();
    this.scheduler.start();
    this.tasksChanged(false);
    this.queue.start();
    this.relay.start();
    return this.relay.online();
  }

  private stopping?: Promise<void>;
  stop(): Promise<void> { return this.stopping ??= this.shutdown(); }

  private async shutdown(): Promise<void> {
    clearTimeout(this.indexTimer);
    this.indexTimer = undefined;
    this.sessions.stopTerminalDelivery();
    await this.groups.stop();
    this.relay.stop();
    await this.scheduler.stop();
    await this.queue.stop();
    this.registry.flush();
    await this.sessions.closeAll();
    clearTimeout(this.indexTimer); // closeAll's state changes must not send a notice after the relay is gone
    this.indexTimer = undefined;
    this.registry.flush();
    this.tasks.close();
    this.groups.close();
    for (const a of this.adapters) {
      try { await a.shutdown?.(); } catch (e) { this.log(`${a.name} shutdown failed: ${e instanceof Error ? e.message : String(e)}`); }
    }
  }

  /** Re-reads peers.json when it changes, so `harelay pair` / `unpair` apply without restart. */
  private currentPeers(): Peer[] {
    const stamp = peersStamp(this.home);
    if (stamp !== this.stamp) {
      this.stamp = stamp;
      try {
        this.peers = loadPeers(this.home);
      } catch (e) {
        this.log(`cannot read peers.json, keeping previous list: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    return this.peers;
  }

  private isPeer(id: DeviceId): boolean {
    return this.currentPeers().some((p) => p.id === id);
  }

  private send(to: DeviceId, m: AgentToPhone) {
    if (!this.isPeer(to)) return; // revoked while a reply or event was in flight
    let box = this.crypto.seal(to, m);
    // The relay closes our socket (for every phone) on a frame over 1 MiB; that is the whole {t:"env",to,box} JSON, box is base64.
    if (box.length > MAX_BOX) {
      this.log(`reply ${m.t} too large for one relay frame (${box.length} bytes), sent too_large instead`);
      box = this.crypto.seal(to, { t: "error", reqId: "reqId" in m ? m.reqId : undefined, code: "too_large", message: "回复太大" });
    }
    this.relay.send(to, box);
  }

  private broadcast(m: AgentToPhone) {
    for (const id of this.subscribers) {
      if (this.isPeer(id)) this.send(id, m);
      else this.subscribers.delete(id);
    }
  }

  /** Tells phones to re-fetch the index; bursts of changes collapse into one notice. */
  private indexChanged() {
    if (this.indexTimer) return;
    this.indexTimer = setTimeout(() => {
      this.indexTimer = undefined;
      try { this.broadcast({ t: "index_changed" }); } catch (e) { this.log(`broadcast failed: ${e instanceof Error ? e.message : String(e)}`); }
    }, 200);
    (this.indexTimer as { unref?: () => void }).unref?.();
  }

  private tasksChanged(broadcast = true) {
    const ids = new Set(this.tasks.catalog().map(task => task.id));
    for (const rec of this.registry.sessions()) {
      if (rec.automation && !rec.archived && !ids.has(rec.id)) {
        void this.sessions.update(rec.id, {archived: true}).catch(e => this.log(String(e)));
      }
    }
    for (const sid of this.tasks.takeImageNotices()) this.push.notify({kind:"images", sid});
    if (broadcast) this.indexChanged();
  }

  private index(): Index {
    return { groups:this.groups.list(), projects: this.registry.projects().map((p) => ({ ...p, branch: branch(p.path) })), bots: this.registry.bots(), sessions: this.sessionIndex(), tasks: this.tasks.catalog(), results: this.tasks.receipts() };
  }

  /** Most recently updated first, at most 300 and ~512 KiB, so the reply fits one relay frame (1 MiB after sealing and base64). */
  private sessionIndex(): IndexSession[] {
    const out: IndexSession[] = [];
    let bytes = 0;
    const pending = this.queue.pending();
    const sessions = this.sessions.index();
    // Reserve space for actionable sessions even when there are hundreds of newer chats.
    const priority = (s: IndexSession) => s.approvals?.length ? 2 : s.lastFailure || pending.has(s.sid) ? 1 : 0;
    sessions.sort((a, b) => priority(b) - priority(a) || b.updatedAt - a.updatedAt);
    for (const s of sessions) {
      const c = s.cwd.length > 4096 ? { ...s, cwd: s.cwd.slice(0, 4096) } : s;
      const queue = pending.get(s.sid);
      if (queue) c.queue = queue;
      bytes += Buffer.byteLength(JSON.stringify(c));
      if (out.length >= 300 || bytes > 512 * 1024) break;
      out.push(c);
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  private harnessNames(): string[] { return this.adapters.map((a) => a.name); }

  private project(id: unknown): Project {
    const p = this.registry.projects().find((x) => x.id === checkId(id));
    if (!p) throw new HarelayError("not_found", "项目不存在");
    return p;
  }

  private bot(id: unknown): Bot {
    const b = this.registry.bots().find((x) => x.id === checkId(id));
    if (!b) throw new HarelayError("not_found", "Bot 不存在");
    return b;
  }

  /** The bot's main chat sid, created in its home on first open (or after it was archived). */
  private openBot(bot: Bot): Promise<string> {
    const rec = bot.mainSessionId ? this.registry.session(bot.mainSessionId) : undefined;
    if (rec && !rec.archived) return Promise.resolve(rec.id);
    let p = this.opening.get(bot.id); // two quick opens must not make two main chats
    if (!p) {
      p = this.sessions.start(bot.harness, this.registry.botHome(bot.id), { botId: bot.id, model: bot.model, effort: bot.effort, approval: bot.approval }).then(async ({ sid }) => {
        try {
          this.registry.updateBot(bot.id, { mainSessionId: sid }, this.harnessNames());
        } catch (e) { // bot removed while its main chat was starting
          await this.sessions.update(sid, { archived: true }).catch(() => {});
          throw e;
        }
        return sid;
      }).finally(() => this.opening.delete(bot.id));
      this.opening.set(bot.id, p);
    }
    return p;
  }

  /** Archives every session working in the bot's home (its main chat included), then drops the bot; the directory stays. */
  private async removeBot(id: string) {
    const real = (p: string) => { try { return realpathPlain(p); } catch { return resolve(p); } };
    const home = real(this.registry.botHome(this.bot(id).id));
    for (const s of this.sessions.index()) {
      if (isAncestorOrSelf(home, real(s.cwd))) await this.sessions.update(s.sid, { archived: true });
    }
    this.registry.removeBot(id);
  }

  private onEnvelope(from: DeviceId, box: string) {
    const peer = this.currentPeers().find(p => p.id === from);
    if (!peer) return this.log(`ignored message from unpaired device ${JSON.stringify(from.slice(0, 12))} (expected while a new client is pairing)`);
    const m = this.crypto.open<PhoneToAgent>(from, box);
    if (!m || typeof m !== "object" || typeof m.t !== "string") return this.log(`dropped undecryptable message from ${JSON.stringify(from.slice(0, 12))}`);
    if (m.t === "pair_request") return; // only `harelay pair` handles these
    const { reqId, sid } = m as { reqId?: unknown; sid?: unknown };
    const bad = (v: unknown) => v !== undefined && (typeof v !== "string" || v.length > 128);
    if (bad(reqId) || bad(sid)) {
      return this.send(from, { t: "error", reqId: bad(reqId) ? undefined : (reqId as string | undefined), code: "bad_request", message: "reqId and sid must be strings up to 128 chars" });
    }
    try { recordPeerActivity(this.home, peer); }
    catch (e) { this.log(`cannot save peer activity: ${e instanceof Error ? e.message : String(e)}`); }
    this.subscribers.add(from);
    this.handle(from, m).catch((e) => {
      this.send(from, {
        t: "error",
        reqId: "reqId" in m ? m.reqId : undefined,
        code: e instanceof HarelayError ? e.code : "internal",
        message: (e instanceof Error ? e.message : String(e)).slice(0, 4096),
      });
    });
  }

  private async transferDestination(t: Transfer): Promise<{ sid: string; worktree?: string }> {
    const project = this.project(t.project);
    if (t.commit && !await this.workspace.hasCommit({project:project.id}, t.commit))
      throw new HarelayError("conflict","目标项目尚无指定提交。请推送来源提交，在目标项目 git fetch 后重试。");
    if (t.existingSid) {
      const rec = this.registry.session(t.existingSid);
      if (!rec || rec.archived || rec.automation || rec.harness !== t.harness ||
        !(rec.projectId === project.id || (!rec.projectId && rec.cwd === project.path)))
        throw new HarelayError("conflict","接手会话与所选项目或 harness 不匹配");
      // An existing harness keeps its cwd and may still be busy when the task is queued.
      const worktree = t.commit ? await this.workspace.transferWorktree(project.id, t.id, t.commit) : undefined;
      return { sid: rec.id, worktree };
    }
    const key = "transfer/" + t.sourceAgent + "/" + t.id;
    const known = this.registry.sessions().find(s => s.handoffId === key);
    if (known) {
      if (known.projectId !== t.project || known.harness !== t.harness) throw new HarelayError("conflict","转交编号已使用");
      return { sid: known.id };
    }
    const cwd = t.commit ? await this.workspace.transferWorktree(project.id,t.id,t.commit) : project.path;
    const {sid} = await this.sessions.start(t.harness,cwd,{projectId:project.id,handoffId:key});
    await this.sessions.update(sid,{title:t.title});
    this.registry.flush();
    return { sid };
  }

  private librarySource(file: LibraryFile) {
    const src = file.sid && this.registry.session(file.sid);
    if (src) { file.sourceTitle = src.title; file.sourceArchived = src.archived; file.task = src.automation; }
  }

  private async browserTarget(sid: string, expected?: TerminalTarget) {
    if (expected !== undefined) {
      if (!Number.isSafeInteger(expected?.pid) || expected.pid <= 0 || !Number.isSafeInteger(expected.startedAt) || expected.startedAt <= 0)
        throw new HarelayError("bad_request", "终端标识无效");
      return {pid: expected.pid, startedAt: expected.startedAt};
    }
    const owner = await this.sessions.terminalOwner(sid);
    if (owner && !owner.terminal) throw new HarelayError("read_only", owner.reason ?? "当前会话只能查看");
    return owner?.terminal;
  }

  /** Older clients use direct send rather than the durable queue. Pin the same terminal for that request too. */
  private async browserSend(sid: string, text: string, images: Parameters<SessionManager["send"]>[2] = []) {
    const target = await this.browserTarget(sid);
    if (!target) return this.sessions.send(sid,text,images);
    if (typeof text !== "string" || !text.trim() || images.length) throw new HarelayError("bad_request", "终端消息需要文字，图片请作为文件附件发送");
    return this.sessions.sendTerminal(sid,target,text,crypto.randomUUID());
  }

  private async handle(from: DeviceId, m: PhoneToAgent): Promise<void> {
    const reply = (r: AgentToPhone) => this.send(from, r);
    switch (m.t) {
      case "library_begin":
        return reply({t:"library_offset",reqId:m.reqId,offset:this.queue.library.begin(from,m.id,m.name,m.size,m.hash)});
      case "library_chunk":
        return reply({t:"library_offset",reqId:m.reqId,offset:this.queue.library.chunk(from,m.id,m.offset,m.data)});
      case "library_finish":
        return reply({t:"library_file",reqId:m.reqId,file:this.queue.library.finish(from,m.id,m.folder)});
      case "library_browse": {
        const page = this.queue.library.browse(m.folder,m.after,m.kind,m.project);
        for (const entry of page.entries) if (entry.type === "file") this.librarySource(entry.file);
        return reply({t:"library_directory",reqId:m.reqId,...page});
      }
      case "library_manage":
        this.queue.library.manage(m.operation);
        return reply({t:"ok",reqId:m.reqId});
      case "library_read":
        return reply({t:"library_data",reqId:m.reqId,data:this.queue.library.read(m.id,m.offset,m.sid)});
      case "library_list": {
        const page = this.queue.library.list(m.kind,m.project,m.sid,m.before);
        for (const file of page.files) this.librarySource(file);
        return reply({t:"library_page",reqId:m.reqId,...page});
      }
      case "library_detach": {
        const state=this.sessions.state(m.sid);
        if (state==="running" || state==="waiting_approval" || this.queue.entries(m.sid).length)
          throw new HarelayError("busy","请在会话和消息队列空闲后移除引用");
        this.queue.library.detach(m.id,m.sid);
        return reply({t:"ok",reqId:m.reqId});
      }
      case "library_remove":
        this.queue.library.remove(m.id);
        return reply({t:"ok",reqId:m.reqId});
      case "library_assign":
        this.queue.library.assign(m.id,this.project(m.project).id);
        return reply({t:"ok",reqId:m.reqId});
      case "group_cancel": case "group_list": case "group_read": case "group_member": case "group_post": case "group_bind": case "group_create": case "group_file":
        return reply(await this.groups.request(from,m));
      case "hello": {
        const harnesses = await this.sessions.harnesses();
        const diagnostics = { version: agentVersion, connectedAt: this.connectedAt,
          harnesses: this.adapters.map(({ name }) => ({ name, available: harnesses.includes(name), lastStart: this.lastStarts.get(name) })) };
        const info = { t: "agent_info" as const, reqId: m.reqId, agentName: this.config.name, push: this.push.settings(from), automations: true, workerQueue: true, libraryLimit: this.queue.library.limit, libraryFolders:true, groups: true, handoff: true, transfers: true, transferNewSession: true, historySearch: true, harnesses, diagnostics };
        if (!m.includeIndex) return reply({ ...info, liveSessions: this.sessionIndex() });
        const index = this.index();
        const indexTag = createHash("sha256").update(JSON.stringify(index)).digest("base64url");
        return reply({ ...info, liveSessions: [], indexTag, ...(m.knownIndex === indexTag ? {} : { index }) });
      }
      case "set_push":
        this.push.set(from, m.subscription, m.renewIf);
        return reply({ t:"ok", reqId:m.reqId });
      case "test_push":
        await this.push.test(from);
        return reply({ t:"ok", reqId:m.reqId });
      case "list_projects":
        return reply({ t: "projects", reqId: m.reqId, items: await this.projects() });
      case "list_sessions":
        if (typeof m.harness !== "string") throw new HarelayError("bad_request", "harness must be a string");
        if (m.cwd !== undefined && (typeof m.cwd !== "string" || m.cwd.length > 4096)) throw new HarelayError("bad_request", "cwd must be a string up to 4096 chars");
        return reply({ t: "sessions", reqId: m.reqId, harness: m.harness, items: await this.sessions.listSessions(m.harness, m.cwd) });
      case "start_session": {
        if (typeof m.harness !== "string") throw new HarelayError("bad_request", "harness must be a string");
        if (m.cwd !== undefined && (typeof m.cwd !== "string" || m.cwd.length > 4096)) throw new HarelayError("bad_request", "cwd must be a string up to 4096 chars");
        const project = m.projectId === undefined ? undefined : this.project(m.projectId);
        const bot = m.botId === undefined ? undefined : this.bot(m.botId);
        const cwd = m.cwd ?? project?.path ?? (bot && this.registry.botHome(bot.id));
        if (cwd === undefined) throw new HarelayError("bad_request", "one of cwd, projectId or botId is required");
        const botDefaults = bot?.harness === m.harness ? bot : undefined;
        const model = m.model ?? botDefaults?.model;
        const effort = m.effort ?? ((model || undefined) === botDefaults?.model ? botDefaults?.effort : undefined);
        const { sid } = await this.sessions.start(m.harness, cwd, {
          resumeId: m.resumeId, projectId: project?.id, botId: bot?.id, approval: m.approval ?? bot?.approval,
          model, effort,
        });
        return reply({ t: "session_started", reqId: m.reqId, sid, harness: m.harness, cwd: this.sessions.index().find((s) => s.sid === sid)?.cwd ?? cwd, resumeId: m.resumeId });
      }
      case "list_models": {
        if (typeof m.harness !== "string") throw new HarelayError("bad_request", "harness must be a string");
        const context = m.sid === undefined ? undefined : this.registry.session(checkId(m.sid));
        if (m.sid !== undefined && context?.harness !== m.harness) throw new HarelayError("no_session", "找不到对应的会话");
        return reply({ t: "models", reqId: m.reqId, harness: m.harness, items: await this.sessions.models(m.harness, context) });
      }
      case "list_index":
        return reply({ t: "index", reqId: m.reqId, index: this.index() });
      case "project_add":
        this.registry.addProject({ path: m.path, name: m.name, color: m.color, create: m.create === true });
        return reply({ t: "index", reqId: m.reqId, index: this.index() });
      case "project_update":
        this.registry.updateProject(checkId(m.id), { name: m.name, color: m.color });
        return reply({ t: "index", reqId: m.reqId, index: this.index() });
      case "project_remove":
        this.registry.removeProject(checkId(m.id));
        return reply({ t: "index", reqId: m.reqId, index: this.index() });
      case "bot_add":
        await this.sessions.checkEffort(m.harness, m.model, m.effort);
        this.registry.addBot({ name: m.name, avatar: m.avatar, color: m.color, harness: m.harness, instructions: m.instructions, model: m.model, effort: m.effort, approval: m.approval }, this.harnessNames());
        return reply({ t: "index", reqId: m.reqId, index: this.index() });
      case "bot_update": // fields picked one by one: mainSessionId is the agent's to set
        if (m.effort !== undefined) {
          const bot = this.bot(checkId(m.id));
          await this.sessions.checkEffort(m.harness ?? bot.harness, m.model ?? bot.model, m.effort);
        }
        this.registry.updateBot(checkId(m.id), { name: m.name, avatar: m.avatar, color: m.color, harness: m.harness, instructions: m.instructions, model: m.model, effort: m.effort, approval: m.approval }, this.harnessNames());
        return reply({ t: "index", reqId: m.reqId, index: this.index() });
      case "bot_remove":
        await this.removeBot(checkId(m.id));
        return reply({ t: "index", reqId: m.reqId, index: this.index() });
      case "bot_open": {
        const sid = await this.openBot(this.bot(m.id));
        const rec = this.registry.session(sid)!;
        return reply({ t: "session_started", reqId: m.reqId, sid, harness: rec.harness, cwd: rec.cwd, resumeId: rec.resumeId });
      }
      case "session_update":
        await this.sessions.update(m.sid, { title: m.title, archived: m.archived, model: m.model, effort: m.effort, approval: m.approval });
        return reply({ t: "index", reqId: m.reqId, index: this.index() });
      case "task_create": {
        const project = this.project(m.projectId);
        this.sessions.adapter(m.harness);
        const source = "web-" + checkId(m.creationId);
        // A retried create still refers to the same task after a rename.
        if (!this.tasks.list(source).length) this.tasks.define(source, m, Date.now(), {
          cwd: project.path, projectId: project.id, harness: m.harness,
        });
        this.indexChanged();
        return reply({t:"index", reqId:m.reqId, index:this.index()});
      }
      case "task_get": {
        const row = this.tasks.get(checkId(m.id));
        const {sid, runSid, context, ...task} = row;
        return reply({t:"task_detail", reqId:m.reqId, task, canRename:true});
      }
      case "task_rename": {
        const id = checkId(m.id);
        const name = this.tasks.rename(id, m.name);
        if (this.registry.session(id)?.automation) await this.sessions.update(id, { title: name });
        this.indexChanged();
        return reply({t:"index", reqId:m.reqId, index:this.index()});
      }
      case "task_action": {
        const id = checkId(m.id);
        if (m.action === "pause" || m.action === "resume") this.tasks.setPaused(id, m.action === "pause");
        else {
          const task = this.tasks.get(id);
          this.tasks.action(task.sid, task.name, m.action, task.runSid);
        }
        this.tasksChanged();
        return reply({t:"index", reqId:m.reqId, index:this.index()});
      }
      case "chat_image":
        return reply({t:"chat_image_data", reqId:m.reqId, ...this.queue.pictures.read(m.sid, m.imageId)});
      case "inbox_image":
        return reply({t:"inbox_image_chunk", reqId:m.reqId, data:this.tasks.imageChunk(m.resultId, m.imageId, m.offset)});
      case "task_result": {
        if (!Number.isSafeInteger(m.id)) throw new HarelayError("bad_request","无效的结果编号");
        const images = this.tasks.images(m.id);
        return reply({t:"task_output", reqId:m.reqId, body:this.tasks.output(m.id), ...(images.length > 0 && {images})});
      }
      case "task_results":
        if (!Number.isSafeInteger(m.before)) throw new HarelayError("bad_request","无效的结果编号");
        return reply({t:"task_receipts", reqId:m.reqId, results:this.tasks.receipts(m.before)});
      case "automation_list":
      case "automation_action": {
        const sid = checkId(m.sid);
        if (!this.sessions.state(sid)) throw new HarelayError("no_session","会话不存在");
        if (m.t === "automation_action") { this.tasks.action(sid,m.name,m.action); this.tasksChanged(); }
        return reply({t:"automations",reqId:m.reqId,tasks:this.tasks.list(sid)});
      }
      case "search_history":
        return reply({t:"search_hits", reqId:m.reqId, ...await this.history.search(this.registry.sessions(),this.adapters,m.query,m.offset,m.before)});
      case "task_open":
      case "history_open": {
        const sid = checkId(m.t === "task_open" ? m.id : m.sid);
        if (m.t === "task_open") {
          const task = this.tasks.get(sid);
          this.sessions.prepare(sid, task.name, task.sid, task.context ? JSON.parse(task.context) : undefined);
        }
        const session = this.sessions.index().find(s => s.sid === sid);
        if (!session) throw new HarelayError("no_session", "会话不存在");
        // Opening an older result brings it back into the bounded recent session list.
        session.updatedAt = Date.now();
        this.registry.patchSession(sid, { updatedAt: session.updatedAt });
        return reply({ t: "history_opened", reqId: m.reqId, session });
      }
      case "history_message": {
        const session = this.registry.session(checkId(m.sid));
        if (!session || session.archived) throw new HarelayError("no_session", "会话不存在");
        return reply({ t: "message_text", reqId: m.reqId, ...this.history.message(m.sid, m.id, m.query) });
      }
      case "transfer_template":
        return reply({t:"transfer_template_details",reqId:m.reqId,draft:getTransferDraft(this.home,checkId(m.sid),checkId(m.id))});
      case "transfer_save": {
        const t = checkTransfer(m.transfer);
        if (t.sourceAgent !== this.deviceId || !this.registry.session(t.sourceSid) || this.registry.session(t.sourceSid)?.archived)
          throw new HarelayError("no_session","找不到来源会话");
        const receipt = this.queue.transfers.save("out", t);
        return reply({t:"transfer_receipt",reqId:m.reqId,receipt});
      }
      case "transfer_receive": {
        const t = checkTransfer(m.transfer);
        if (t.targetAgent !== this.deviceId) throw new HarelayError("bad_request","目标工作机不匹配");
        const previous = this.queue.transfers.existing("in",t);
        if (previous) return reply({t:"transfer_receipt",reqId:m.reqId,receipt:previous});
        const spec = JSON.stringify(t);
        let pending = this.receiving.get(t.id);
        if (pending && pending.spec !== spec) throw new HarelayError("conflict","转交编号已使用");
        if (!pending) {
          const promise = this.transferDestination(t).then(({ sid, worktree }) => {
            const rec = this.registry.session(sid);
            if (!rec || rec.archived) throw new HarelayError("no_session","接手会话已归档");
            this.registry.flush();
            return this.queue.acceptTransfer(t,sid,from,worktree);
          }).finally(() => this.receiving.delete(t.id));
          pending = {spec,promise};
          this.receiving.set(t.id,pending);
        }
        return reply({t:"transfer_receipt",reqId:m.reqId,receipt:await pending.promise});
      }
      case "transfer_status":
        return reply({t:"transfer_receipt",reqId:m.reqId,receipt:this.queue.transfers.get("in",checkId(m.id)).receipt});
      case "transfer_new_session":
        return reply({t:"transfer_details",reqId:m.reqId,...this.queue.transfers.useNewSession(checkId(m.id))});
      case "transfer_draft":
        return reply({t:"transfer_details",reqId:m.reqId,...this.queue.transfers.get("out",checkId(m.id))});
      case "transfer_note":
        this.queue.transfers.note(checkId(m.id),m.receipt);
        return reply({t:"ok",reqId:m.reqId});
      case "transfer_list":
        return reply({t:"transfer_cards",reqId:m.reqId,...this.queue.transfers.list(checkId(m.sid),m.offset ?? 0)});
      case "handoff_preview": {
        const source = this.registry.session(checkId(m.sid));
        if (!source || source.archived) throw new HarelayError("no_session", "会话不存在");
        const git = await this.workspace.handoffGit(source.cwd).catch(() => undefined);
        return reply({t:"handoff_text",reqId:m.reqId, commit:git?.commit, dirty:git?.dirty,
          text:handoffText(source, await this.sessions.handoffEvents(m.sid), git?.text ?? "")});
      }
      case "handoff_start": {
        const source = this.registry.session(checkId(m.sid));
        if (!source || source.archived) throw new HarelayError("no_session", "会话不存在");
        if (typeof m.id !== "string" || !/^[a-f0-9-]{32,40}$/.test(m.id) || typeof m.text !== "string" || !m.text.trim() || m.text.length > 48000)
          throw new HarelayError("bad_request","无效的交接内容");
        this.sessions.adapter(m.harness);
        const projectId = source.projectId ?? this.registry.projects().find(p => p.path === source.cwd)?.id;
        const key = [from, source.id, m.harness, m.id].join("/");
        let dest = this.registry.sessions().find(s => s.handoffId === key)?.id;
        if (!dest) {
          let pending = this.opening.get(key);
          if (!pending) {
            pending = this.sessions.start(m.harness, source.cwd, {projectId, botId:source.botId, handoffId:key})
              .then(({sid}) => { this.registry.flush(); return sid; }).finally(() => this.opening.delete(key));
            this.opening.set(key,pending);
          }
          dest = await pending;
        }
        this.queue.add(dest,from,m.id,m.text,[]);
        return reply({t:"session_started", reqId:m.reqId, sid:dest, harness:m.harness, cwd:source.cwd});
      }
      case "enqueue": {
        const images = m.images ?? [];
        if (!Array.isArray(images) || images.length > MAX_IMAGES_PER_MESSAGE || !images.every(isChatImage))
          throw new HarelayError("bad_request", "图片数量、格式或大小无效");
        this.registry.flush(); // Persist the session before acknowledging a durable queue entry.
        this.queue.add(checkId(m.sid), from, m.id, m.text, images, m.files, await this.browserTarget(m.sid, m.terminal));
        return reply({ t: "ok", reqId: m.reqId });
      }
      case "queue_edit":
        if (typeof m.retry !== "boolean") throw new HarelayError("bad_request", "无效的队列操作");
        if (m.retry && this.queue.pendingReceipts(checkId(m.sid)).length) await this.sessions.recoverTerminal(m.sid);
        this.queue.edit(checkId(m.sid), checkId(m.id), m.retry, m.retry ? await this.browserTarget(m.sid, m.terminal) : undefined);
        return reply({ t: "ok", reqId: m.reqId });
      case "send":
        await this.browserSend(m.sid, m.text);
        return reply({ t: "ok", reqId: m.reqId });
      case "send_image":
        if (!isChatImage(m.image)) throw new HarelayError("bad_request", "图片格式无效或超过大小限制");
        await this.browserSend(m.sid, m.text, [m.image]);
        return reply({ t: "ok", reqId: m.reqId });
      case "send_images":
        if (!Array.isArray(m.images) || !m.images.length || m.images.length > MAX_IMAGES_PER_MESSAGE || !m.images.every(isChatImage))
          throw new HarelayError("bad_request", "图片数量、格式或大小无效");
        await this.browserSend(m.sid, m.text, m.images);
        return reply({ t: "ok", reqId: m.reqId });
      case "interrupt":
        await this.sessions.interrupt(m.sid);
        return reply({ t: "ok", reqId: m.reqId });
      case "approval_response":
        this.sessions.approve(m.sid, m.approvalId, m.decision, m.message, m.scope);
        return reply({ t: "ok", reqId: m.reqId });
      case "sync": {
        if (m.limit !== undefined && (!Number.isSafeInteger(m.limit) || m.limit < 1 || m.limit > 160))
          throw new HarelayError("bad_request", "limit must be between 1 and 160");
        if (m.before !== undefined && (!Number.isSafeInteger(m.before) || m.before < 1))
          throw new HarelayError("bad_request", "before must be a positive sequence number");
        return reply({ t: "sync_reply", reqId: m.reqId, sid: m.sid, ...(await this.sessions.sync(m.sid, m.lastSeq, undefined, m)) });
      }
      case "close_session":
        await this.sessions.close(m.sid);
        return reply({ t: "ok", reqId: m.reqId });
      case "takeover":
        if (await this.sessions.terminalOwner(m.sid)) throw new HarelayError("read_only", "请直接发送到原终端");
        await this.sessions.wake(m.sid);
        return reply({ t: "ok", reqId: m.reqId });
      case "handback":
        if (!(await this.sessions.terminalOwner(m.sid))) throw new HarelayError("bad_request", "当前没有活动的外部终端");
        return reply({ t: "ok", reqId: m.reqId });
      case "fs_list":
        return reply({ t: "fs_entries", reqId: m.reqId, ...(await this.workspace.list(m.root, m.path)) });
      case "fs_read":
        if (m.preview !== undefined) return reply({ t: "fs_preview_chunk", reqId: m.reqId, ...this.workspace.readPreview(m.root, m.path, m.preview) });
        return reply({ t: "fs_file", reqId: m.reqId, ...(await this.workspace.read(m.root, m.path)) });
      case "fs_write":
        if (m.baseHash !== undefined && (typeof m.baseHash !== "string" || !/^[0-9a-f]{64}$/.test(m.baseHash))) throw new HarelayError("bad_request", "baseHash must be a sha256 hex string");
        return reply({ t: "fs_written", reqId: m.reqId, ...(await this.workspace.write(m.root, m.path, m.content, m.baseHash)) });
      case "git_status":
        return reply({ t: "git_status", reqId: m.reqId, ...(await this.workspace.gitStatus(m.root)) });
      case "git_diff": // path is optional; Workspace.resolve checks its type and length
        return reply({ t: "git_diff", reqId: m.reqId, ...(await this.workspace.gitDiff(m.root, m.path)) });
      default:
        throw new HarelayError("bad_request", `unknown message type ${(m as { t: string }).t}`);
    }
  }

  /** Configured projects (config order), then history cwds that still exist, most recent first; capped at 30. */
  private async projects(): Promise<{ path: string; lastUsed?: number }[]> {
    const real = (p: string) => { try { return realpathPlain(p); } catch { return p; } };
    const out = new Map<string, { path: string; lastUsed?: number }>();
    for (const p of this.config.projects) if (!out.has(real(p))) out.set(real(p), { path: p });
    const histories = await Promise.all((await this.sessions.harnesses()).map((n) => this.sessions.listSessions(n).catch(() => [])));
    const latest = new Map<string, number>();
    for (const history of histories) {
      for (const s of history) if (s.cwd && existsSync(s.cwd)) latest.set(real(s.cwd), Math.max(latest.get(real(s.cwd)) ?? 0, s.updatedAt));
    }
    for (const [k, t] of latest) {
      const c = out.get(k);
      if (c) c.lastUsed = t || undefined;
    }
    const rest = [...latest].filter(([k]) => !out.has(k)).sort((a, b) => b[1] - a[1]).map(([path, t]) => ({ path, lastUsed: t || undefined }));
    // Directories in or above $HARELAY_HOME (e.g. bot homes) can't become projects, so don't offer them.
    const home = real(this.home);
    return [...out.values(), ...rest].filter((c) => !clashesWithHome(home, real(c.path))).slice(0, 30);
  }
}

function checkId(v: unknown): string {
  if (typeof v !== "string" || !v || v.length > 128) throw new HarelayError("bad_request", "id must be a string up to 128 chars");
  return v;
}

/** Current branch from `.git/HEAD`; undefined when not a repo, unreadable or detached. */
function branch(path: string): string | undefined {
  try {
    return /^ref: refs\/heads\/(.{1,255})$/m.exec(readFileSync(join(path, ".git", "HEAD"), "utf8"))?.[1].trim() || undefined;
  } catch { return undefined; }
}
