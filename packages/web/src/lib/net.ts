import { effect } from "@preact/signals-core";
import {
  FILE_PREVIEW_CHUNK_BYTES, MAX_FILE_PREVIEW_BYTES, PeerCrypto, RelayClient, deviceIdOf, publicKeyOf, sodium,
  type AgentToPhone, type ApprovalLevel, type ChatImage, type Decision, type DeviceId, type ErrorCode, type Identity, type Index, type ModelInfo, type PairPayload, type PhoneToAgent, type WsRoot,
} from "@harelay/protocol";
import { tabKey } from "./desktop";
import { decodeFilePreview, type FilePreview } from "./file-preview";
import { recentEvents, sessionKey, type Store } from "./store";
import { cleanIndex, saveCache, type KV, type SavedAgent } from "./storage";

import { HISTORY_PAGE_SIZE, type TranscriptCache } from "./transcript-cache";
export { HISTORY_PAGE_SIZE } from "./transcript-cache";

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
export type Req = DistributiveOmit<Extract<PhoneToAgent, { reqId: string }>, "reqId">;


export class RequestError extends Error {
  constructor(readonly code: ErrorCode | "timeout" | "offline", message: string) {
    super(message);
  }
}

interface Pending {
  agentId: DeviceId;
  resolve: (m: AgentToPhone) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface NetOptions {
  requestTimeoutMs?: number; heartbeatMs?: number; maxBackoffMs?: number; pairGraceMs?: number;
  /** Where each computer's index is cached (localStorage in the app). */
  cache?: KV;
  history?: TranscriptCache;
}

/** model "" = the harness default. */
type Config = { model?: string; effort?: string; approval?: ApprovalLevel };
type BotFields = { name: string; avatar: string; color: string; harness: string; instructions: string } & Config;

function randomPrefix(): string {
  const b = crypto.getRandomValues(new Uint8Array(6)); // 6 bytes = 8 base64 chars
  return btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_");
}

/** One RelayClient per relay URL, one PeerCrypto for the phone; requests, events, pairing and resync. */
export class Net {
  readonly deviceId: DeviceId;
  private crypto: PeerCrypto;
  private relays = new Map<string, RelayClient>();
  private agentRelay = new Map<DeviceId, string>();
  private pending = new Map<string, Pending>();
  private pairWaiters = new Map<DeviceId, { relay: RelayClient; resolve: (agentName: string) => void; reject: (e: Error) => void }>();
  private syncing = new Set<string>();
  private transcripts = new Set<string>();
  private restoring = new Map<string, Promise<void>>();
  private dirty = new Map<string, ReturnType<typeof setTimeout>>();
  private refreshing = new Map<DeviceId, Promise<void>>();
  private models = new Map<string, { p: Promise<ModelInfo[]>; at: number }>();
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private running = false;
  private beating = false;
  private n = 0;
  private prefix = randomPrefix();

  constructor(private identity: Identity, private store: Store, private opts: NetOptions = {}) {
    this.deviceId = deviceIdOf(identity);
    this.crypto = new PeerCrypto(identity, "phone");
    effect(() => { // tab changes are cached too
      for (const id of Object.keys(this.store.tabsByAgent.value)) this.cacheSoon(id);
    });
  }

  start() {
    this.running = true;
    for (const r of this.relays.values()) r.start();
    if (this.heartbeat) return;
    this.heartbeat = setInterval(async () => {
      if (this.beating) return; // previous round still running
      this.beating = true;
      try {
        for (const id of [...this.agentRelay.keys()]) await this.refresh(id).catch(() => {});
      } finally {
        this.beating = false;
      }
    }, this.opts.heartbeatMs ?? 15_000);
  }

  stop() {
    this.flushCaches();
    this.running = false;
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
    for (const r of this.relays.values()) r.stop();
    this.failWhere(null, "已断开");
  }

  /** Rejects in-flight requests and pairings on one relay (all relays when null). */
  private failWhere(relayUrl: string | null, message: string) {
    for (const [id, p] of this.pending) {
      if (relayUrl !== null && this.agentRelay.get(p.agentId) !== relayUrl) continue;
      clearTimeout(p.timer);
      this.pending.delete(id);
      p.reject(new RequestError("offline", message));
    }
    for (const w of this.pairWaiters.values()) {
      if (relayUrl !== null && w.relay !== this.relays.get(relayUrl)) continue;
      w.reject(new RequestError("offline", message));
    }
  }

  addAgent(a: SavedAgent) {
    this.store.addAgent(a);
    this.agentRelay.set(a.id, a.relay);
    // the relay may already be online (e.g. after pairing); its status event predates this agent
    this.store.setRelayStatus(a.relay, this.relayFor(a.relay).status);
  }

  removeAgent(id: DeviceId) {
    for (const [rid, p] of this.pending) {
      if (p.agentId !== id) continue;
      clearTimeout(p.timer);
      this.pending.delete(rid);
      p.reject(new RequestError("offline", "已移除"));
    }
    const url = this.agentRelay.get(id);
    this.agentRelay.delete(id);
    for (const key of this.transcripts) {
      if (!key.startsWith(id + "/")) continue;
      this.transcripts.delete(key);
      this.restoring.delete(key);
      clearTimeout(this.dirty.get(key));
      this.dirty.delete(key);
    }
    void this.opts.history?.forget(id);
    this.store.removeAgent(id);
    if (url && ![...this.agentRelay.values()].includes(url)) {
      this.relays.get(url)?.stop();
      this.relays.delete(url);
    }
  }

  // ---- requests ----

  request(agentId: DeviceId, msg: Req, timeoutMs = this.opts.requestTimeoutMs ?? 15_000): Promise<AgentToPhone> {
    const url = this.agentRelay.get(agentId);
    if (!url) return Promise.reject(new RequestError("bad_request", "未知的工作机"));
    const relay = this.relayFor(url);
    const reqId = `q${this.prefix}-${++this.n}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(reqId);
        reject(new RequestError("timeout", "请求超时。请检查工作机是否在线，并确认当前设备和工作机的时间都准确。"));
      }, timeoutMs);
      this.pending.set(reqId, { agentId, resolve, reject, timer });
      if (!relay.send(agentId, this.crypto.seal(agentId, { ...msg, reqId } as PhoneToAgent))) {
        clearTimeout(timer);
        this.pending.delete(reqId);
        reject(new RequestError("offline", "还没有连上 relay"));
      }
    });
  }

  /** The visible transcript and any sessions with queued sends need events. The list only needs the index. */
  setTranscripts(keys: string[]) {
    const next = new Set(keys);
    const previous = this.transcripts;
    this.transcripts = next;
    for (const key of previous) {
      if (next.has(key)) continue;
      this.flushTranscript(key);
      this.restoring.delete(key);
      this.store.releaseTranscript(key);
    }
    const history = this.opts.history;
    if (!history) return;
    for (const key of next) {
      if (previous.has(key)) continue;
      const at = key.indexOf("/");
      const read = history.load(key.slice(0, at), key.slice(at + 1)).then((snapshot) => {
        if (snapshot && this.restoring.get(key) === read) this.store.restoreTranscript(key, snapshot);
      }).catch(() => {}).finally(() => {
        if (this.restoring.get(key) === read) this.restoring.delete(key);
      });
      this.restoring.set(key, read);
    }
  }

  private cacheTranscriptSoon(key: string) {
    if (!this.opts.history || this.dirty.has(key)) return;
    this.dirty.set(key, setTimeout(() => this.flushTranscript(key), 500));
  }

  private flushTranscript(key: string) {
    if (!this.dirty.has(key)) return;
    clearTimeout(this.dirty.get(key));
    this.dirty.delete(key);
    const s = this.store.sessions.peek()[key];
    if (s?.epoch && s.events.length && this.agentRelay.has(s.agentId)) void this.opts.history?.save(s.agentId, s.sid, s);
  }

  flushCaches() {
    for (const key of this.dirty.keys()) this.flushTranscript(key);
    for (const id of this.agentRelay.keys()) {
      const key = `cache:${id}`;
      if (!this.timers.has(key)) continue;
      clearTimeout(this.timers.get(key));
      this.timers.delete(key);
      this.saveIndex(id);
    }
  }

  /** Refresh metadata for every session, then catch up the transcripts in use. */
  refresh(agentId: DeviceId): Promise<void> {
    let p = this.refreshing.get(agentId);
    if (!p) {
      p = this.doRefresh(agentId).finally(() => this.refreshing.delete(agentId));
      this.refreshing.set(agentId, p);
    }
    return p;
  }

  private async doRefresh(agentId: DeviceId, quiet = false): Promise<void> {
    const knownIndex = this.store.agents.peek()[agentId]?.indexTag;
    let behind: string[];
    try {
      const r = await this.request(agentId, { t: "hello", includeIndex: true, knownIndex });
      if (r.t !== "agent_info" || !Array.isArray(r.liveSessions) || !Array.isArray(r.harnesses) || typeof r.agentName !== "string") return;
      if (typeof r.indexTag === "string") {
        this.store.applyAgentInfo(agentId, r, false);
        const index = cleanIndex(r.index);
        if (index) {
          behind = this.takeIndex(agentId, index, r.indexTag);
        } else {
          const a = this.store.agents.peek()[agentId];
          // A simultaneous edit can replace the snapshot while this reply is in flight.
          if (!a || !knownIndex || r.indexTag !== knownIndex || a.indexTag !== knownIndex) return;
          this.store.confirmIndex(agentId);
          behind = a.live.filter((l) => l.lastSeq > (this.store.sessions.peek()[sessionKey(agentId, l.sid)]?.lastSeq ?? 0)).map((l) => l.sid);
        }
      } else {
        // Older workers send the sessions in hello; versions with projects also implement list_index.
        const ix = await this.request(agentId, { t: "list_index" }).catch((e) => {
          if (e instanceof RequestError && e.code === "bad_request") return null;
          throw e;
        });
        const index = ix?.t === "index" ? cleanIndex(ix.index) : null;
        const liveSessions = cleanIndex({ projects: [], bots: [], sessions: r.liveSessions })!.sessions;
        behind = this.store.applyAgentInfo(agentId, { ...r, liveSessions }, !index);
        if (index) behind = this.takeIndex(agentId, index);
      }
    } catch (e) {
      if (!quiet && e instanceof RequestError && e.code === "timeout") this.store.setReachable(agentId, false);
      throw e;
    }
    for (const sid of behind) {
      if (this.transcripts.has(sessionKey(agentId, sid))) await this.sync(agentId, sid).catch(() => {});
    }
  }

  /** Applies an index from the agent and caches it (debounced). */
  private takeIndex(agentId: DeviceId, index: Index, indexTag?: string): string[] {
    if (this.opts.history) {
      const present = new Set(index.sessions.map((l) => l.sid));
      for (const { sid } of this.store.agents.peek()[agentId]?.live ?? []) {
        if (present.has(sid)) continue;
        const key = sessionKey(agentId, sid);
        clearTimeout(this.dirty.get(key));
        this.dirty.delete(key);
        this.restoring.delete(key);
        void this.opts.history.forget(agentId, sid);
      }
    }
    const behind = this.store.applyIndex(agentId, index, false, indexTag);
    this.cacheSoon(agentId);
    return behind;
  }

  /** Saves the agent's index and open tabs (debounced); not before the first real index arrived. */
  private cacheSoon(agentId: DeviceId) {
    if (this.opts.cache) this.debounce(`cache:${agentId}`, 500, () => this.saveIndex(agentId));
  }

  private saveIndex(agentId: DeviceId) {
    const a = this.store.agents.peek()[agentId];
    if (!this.opts.cache || !a?.confirmed || !this.agentRelay.has(agentId)) return;
    const { tabs, active } = this.store.tabsByAgent.peek()[agentId] ?? { tabs: [], active: -1 };
    saveCache(this.opts.cache, agentId, { indexTag: a.indexTag, index: { projects: a.projects, bots: a.bots, sessions: a.live, tasks: a.tasks, results: a.results }, openTabs: tabs, activeTab: tabs[active] ? tabKey(tabs[active]) : null });
  }

  private debounce(key: string, ms: number, fn: () => void) {
    clearTimeout(this.timers.get(key));
    this.timers.set(key, setTimeout(() => { this.timers.delete(key); fn(); }, ms));
  }

  private onIndexChanged(agentId: DeviceId) {
    this.debounce(`index:${agentId}`, 300, () => void this.refresh(agentId).catch(() => {}));
  }

  /** Sends a request whose answer is the new index and applies it. */
  private async indexRequest(agentId: DeviceId, msg: Req): Promise<void> {
    const r = await this.request(agentId, msg);
    const index = r.t === "index" ? cleanIndex(r.index) : null;
    if (!index) throw new RequestError("internal", "意外的回复");
    this.takeIndex(agentId, index);
  }

  createTask(agentId: DeviceId, task: Omit<Extract<Req, { t: "task_create" }>, "t">) {
    return this.indexRequest(agentId, { t: "task_create", ...task });
  }
  actOnTask(agentId: DeviceId, id: string, action: Extract<Req, { t: "task_action" }>["action"]) {
    return this.indexRequest(agentId, { t: "task_action", id, action });
  }
  renameTask(agentId: DeviceId, id: string, name: string) {
    return this.indexRequest(agentId, { t: "task_rename", id, name });
  }
  addProject(agentId: DeviceId, path: string, name?: string, color?: string, create?: boolean) { return this.indexRequest(agentId, { t: "project_add", path, name, color, create }); }
  updateProject(agentId: DeviceId, id: string, p: { name?: string; color?: string }) { return this.indexRequest(agentId, { t: "project_update", id, ...p }); }
  removeProject(agentId: DeviceId, id: string) { return this.indexRequest(agentId, { t: "project_remove", id }); }
  addBot(agentId: DeviceId, b: BotFields) { return this.indexRequest(agentId, { t: "bot_add", ...b }); }
  updateBot(agentId: DeviceId, id: string, b: Partial<BotFields>) { return this.indexRequest(agentId, { t: "bot_update", id, ...b }); }
  removeBot(agentId: DeviceId, id: string) { return this.indexRequest(agentId, { t: "bot_remove", id }); }
  updateSession(agentId: DeviceId, sid: string, p: { title?: string; archived?: boolean } & Config) { return this.indexRequest(agentId, { t: "session_update", sid, ...p }); }

  /**
   * Kiro capabilities depend on the session engine. Keep its session catalog separate from the new-session picker.
   * Cache successful lists for 10 minutes.
   */
  listModels(agentId: DeviceId, harness: string, sid?: string): Promise<ModelInfo[]> {
    const k = `${agentId}\u0000${harness}\u0000${sid ?? ""}`;
    const hit = this.models.get(k);
    if (hit && Date.now() - hit.at < 600_000) return hit.p;
    const p = this.request(agentId, { t: "list_models", harness, sid }).then((r) => {
      if (r.t !== "models" || !Array.isArray(r.items)) throw new RequestError("internal", "意外的回复");
      const items = r.items.filter((m) => m && typeof m.id === "string" && typeof m.name === "string"
        && (m.isDefault || (m.id.toLowerCase() !== "default" && m.name.toLowerCase() !== "default")));
      if (!items.length && this.models.get(k)?.p === p) this.models.delete(k);
      return items;
    });
    p.catch(() => { if (this.models.get(k)?.p === p) this.models.delete(k); });
    this.models.set(k, { p, at: Date.now() });
    return p;
  }

  // workspace: error replies (forbidden, conflict, too_large, not_git…) arrive as RequestError with that code
  async fsList(agentId: DeviceId, root: WsRoot, path: string) {
    const r = await this.request(agentId, { t: "fs_list", root, path });
    if (r.t !== "fs_entries") throw new RequestError("internal", "意外的回复");
    return r;
  }
  async fsRead(agentId: DeviceId, root: WsRoot, path: string, signal?: AbortSignal): Promise<FilePreview> {
    const parts: string[] = [];
    let offset = 0, size = 0, version: string | undefined;
    do {
      signal?.throwIfAborted();
      const r = await this.request(agentId, { t: "fs_read", root, path, preview: { offset, version } });
      signal?.throwIfAborted();
      if (r.t === "fs_file" && offset === 0) return r; // older worker
      if (r.t !== "fs_preview_chunk" || !Number.isSafeInteger(r.size) || r.size < 0 || r.size > MAX_FILE_PREVIEW_BYTES
        || r.offset !== offset || typeof r.version !== "string" || !r.version
        || (offset > 0 && (r.size !== size || r.version !== version)))
        throw new RequestError("internal", "文件预览回复无效");
      size = r.size;
      version = r.version;
      const length = Math.min(size - offset, FILE_PREVIEW_CHUNK_BYTES);
      if (typeof r.data !== "string" || r.data.length !== 4 * Math.ceil(length / 3))
        throw new RequestError("internal", "文件传输不完整");
      parts.push(r.data);
      offset += length;
    } while (offset < size);
    const data = parts.join("");
    const bytes = sodium.from_base64(data, sodium.base64_variants.ORIGINAL);
    if (bytes.length !== size) throw new RequestError("internal", "文件传输不完整");
    return decodeFilePreview(bytes, path, data);
  }
  /** `baseHash`: the hash read before editing; the agent answers `conflict` if the file changed since. */
  async fsWrite(agentId: DeviceId, root: WsRoot, path: string, content: string, baseHash?: string) {
    const r = await this.request(agentId, { t: "fs_write", root, path, content, baseHash });
    if (r.t !== "fs_written") throw new RequestError("internal", "意外的回复");
    return r;
  }
  async gitStatus(agentId: DeviceId, root: WsRoot) {
    const r = await this.request(agentId, { t: "git_status", root });
    if (r.t !== "git_status") throw new RequestError("internal", "意外的回复");
    return r;
  }
  async gitDiff(agentId: DeviceId, root: WsRoot, path?: string) {
    const r = await this.request(agentId, { t: "git_diff", root, path });
    if (r.t !== "git_diff") throw new RequestError("internal", "意外的回复");
    return r;
  }

  /** The bot's main chat (created on first open); not woken until it is synced or sent to. */
  async openBot(agentId: DeviceId, botId: string): Promise<string> {
    const r = await this.request(agentId, { t: "bot_open", id: botId });
    if (r.t !== "session_started") throw new RequestError("internal", "意外的回复");
    this.store.ensureSession(agentId, { sid: r.sid, harness: r.harness, cwd: r.cwd, resumeId: r.resumeId, botId });
    return r.sid;
  }

  async loadProjects(agentId: DeviceId): Promise<void> {
    const r = await this.request(agentId, { t: "list_projects" });
    if (r.t === "projects" && Array.isArray(r.items)) this.store.applyDirs(agentId, r.items);
  }

  async loadHistory(agentId: DeviceId, harness: string, cwd: string) {
    const r = await this.request(agentId, { t: "list_sessions", harness, cwd });
    if (r.t !== "sessions" || r.harness !== harness || !Array.isArray(r.items)) throw new RequestError("internal", "会话列表回复无效");
    const items = r.items.filter((s) => typeof s?.id === "string" && s.id && typeof s.title === "string" && typeof s.cwd === "string")
      .sort((a, b) => b.updatedAt - a.updatedAt);
    this.store.applyHistory(agentId, harness, cwd, items);
    return items;
  }

  /** With a known resumeId the agent wakes that session and answers with its existing sid. */
  async startSession(agentId: DeviceId, harness: string, cwd?: string, o: { resumeId?: string; projectId?: string; botId?: string } & Config = {}): Promise<string> {
    // A harness can spend up to 90s starting and replaying an external session.
    const timeout = o.resumeId ? this.opts.requestTimeoutMs ?? 100_000 : undefined;
    const r = await this.request(agentId, { t: "start_session", harness, cwd, ...o }, timeout);
    if (r.t !== "session_started") throw new RequestError("internal", "意外的回复");
    this.store.ensureSession(agentId, { sid: r.sid, harness: r.harness, cwd: r.cwd, resumeId: r.resumeId, projectId: o.projectId, botId: o.botId });
    return r.sid;
  }

  async send(agentId: DeviceId, sid: string, text: string, images: ChatImage[] = []) {
    let msg: Req = { t: "send", sid, text };
    if (images.length === 1) msg = { t: "send_image", sid, text, image: images[0] };
    if (images.length > 1) msg = { t: "send_images", sid, text, images };
    if (images.length && new TextEncoder().encode(JSON.stringify(msg)).length > 750 * 1024)
      throw new RequestError("too_large", "图片和文字超出单条消息大小限制，请缩短文字后再试");
    this.store.markWaking(agentId, sid);
    try {
      await this.request(agentId, msg);
    } catch (e) {
      if (images.length && e instanceof RequestError && e.code === "bad_request" && e.message.includes("unknown message type"))
        throw new RequestError("bad_request", "这台工作机的 harelay 版本尚未支持这种图片消息，请更新工作机后再试");
      throw e;
    } finally { this.store.clearWaking(agentId, sid); } // the agent answers once the harness is up
  }
  async enqueue(agentId: DeviceId, sid: string, id: string, text: string, images: ChatImage[], files?: string[]) {
    const msg: Req = { t: "enqueue", sid, id, text, images, ...(files?.length && {files}) };
    if (new TextEncoder().encode(JSON.stringify(msg)).length > 750 * 1024)
      throw new RequestError("too_large", "消息超出大小限制");
    await this.request(agentId, msg);
    this.onIndexChanged(agentId);
  }
  async editQueue(agentId: DeviceId, sid: string, id: string, retry: boolean) {
    await this.request(agentId, { t: "queue_edit", sid, id, retry });
    this.onIndexChanged(agentId);
  }
  async interrupt(agentId: DeviceId, sid: string) { await this.request(agentId, { t: "interrupt", sid }); }
  /** scope "session" (allow only): also allow this request's kind of action for the rest of the session. */
  async approve(agentId: DeviceId, sid: string, approvalId: string, decision: Decision, scope?: "session") {
    await this.request(agentId, { t: "approval_response", sid, approvalId, decision, ...(scope && decision === "allow" ? { scope } : {}) });
  }
  /** The agent closes the harness; the session stays listed as dormant. */
  async closeSession(agentId: DeviceId, sid: string) { await this.request(agentId, { t: "close_session", sid }); }

  /** Harelay takes control from the terminal Claude (which keeps running, told to stay read-only), then reloads. */
  async takeover(agentId: DeviceId, sid: string) {
    await this.request(agentId, { t: "takeover", sid });
    await this.resyncControl(agentId, sid);
  }

  /** Gives control back to the terminal Claude; harelay's own process goes dormant and the view turns read-only. */
  async handback(agentId: DeviceId, sid: string) {
    await this.request(agentId, { t: "handback", sid });
    await this.resyncControl(agentId, sid);
  }

  /** The transcript source switches between the native file (read-only) and the live ring: reload from scratch. */
  private async resyncControl(agentId: DeviceId, sid: string) {
    if (!this.transcripts.has(sessionKey(agentId, sid))) return;
    this.store.releaseTranscript(sessionKey(agentId, sid));
    await this.sync(agentId, sid);
  }

  async sync(agentId: DeviceId, sid: string, newestSeq = 0): Promise<void> {
    const k = sessionKey(agentId, sid);
    if (!this.transcripts.has(k) || this.syncing.has(k)) return;
    this.syncing.add(k);
    this.store.setInitialSyncStatus(k, "loading");
    const indexed = this.store.agents.value[agentId]?.live.find((l) => l.sid === sid);
    // The agent only wakes dormant sessions with an empty buffer.
    if (indexed?.lastSeq === 0) this.store.markWaking(agentId, sid);
    try {
      const restoring = this.restoring.get(k);
      if (restoring) await restoring;
      if (!this.transcripts.has(k)) return;
      // a second round only when the reply came from a new epoch (seq restarted) and we asked from the middle
      for (let round = 0; round < 2; round++) {
        const s = this.store.sessions.value[k];
        const sent = { lastSeq: s?.lastSeq ?? 0, epoch: s?.epoch ?? "" };
        const indexSeq = indexed && indexed.epoch === sent.epoch ? indexed.lastSeq : 0;
        const latest = round === 0 ? Math.max(newestSeq, indexSeq) : 0;
        const from = Math.max(sent.lastSeq, latest - HISTORY_PAGE_SIZE);
        const r = await this.request(agentId, { t: "sync", sid, lastSeq: from, limit: HISTORY_PAGE_SIZE });
        if (!this.transcripts.has(k)) return;
        if (r.t !== "sync_reply" || r.sid !== sid || !Array.isArray(r.events) || !Array.isArray(r.pendingApprovals)) {
          throw new RequestError("internal", "会话记录回复无效");
        }
        const events = r.events.filter((e) => e && typeof e.seq === "number" && e.ev && typeof e.ev.k === "string");
        const again = this.store.applySync(agentId, {
          ...r,
          epoch: typeof r.epoch === "string" ? r.epoch : undefined,
          events,
          truncated: r.truncated || (from > sent.lastSeq && (events[0]?.seq ?? 0) > sent.lastSeq + 1),
          pendingApprovals: r.pendingApprovals.filter((a) => a && typeof a.approvalId === "string" && typeof a.tool === "string"),
        }, { ...sent, lastSeq: from });
        if (!again) {
          if (events.length) this.cacheTranscriptSoon(k);
          return;
        }
      }
      throw new RequestError("internal", "工作机会话已变化，请重新加载记录");
    } catch (e) {
      if (this.transcripts.has(k)) this.store.setInitialSyncStatus(k, "error");
      throw e;
    } finally {
      this.store.clearWaking(agentId, sid); // the agent wakes before it replies, so nothing is pending now
      this.syncing.delete(k);
    }
  }

  /** Older agents ignore before/limit, so also bound the returned range on the client. */
  async historyBefore(agentId: DeviceId, sid: string, epoch: string, before: number) {
    const from = Math.max(0, before - HISTORY_PAGE_SIZE - 1);
    const r = await this.request(agentId, { t: "sync", sid, lastSeq: from, before, limit: HISTORY_PAGE_SIZE });
    if (r.t !== "sync_reply" || r.sid !== sid || !Array.isArray(r.events)) throw new RequestError("internal", "历史记录回复无效");
    if (r.epoch !== undefined && r.epoch !== epoch) throw new RequestError("bad_request", "会话已重新连接，请返回最新记录");
    const events = recentEvents(r.events.filter((e) => e?.seq > from && e.seq < before && typeof e.ev?.k === "string"));
    const first = events[0]?.seq;
    return { events, hasEarlier: r.hasEarlier ?? (first !== undefined && first > 1 && (!r.truncated || first > r.events[0]?.seq)) };
  }

  // ---- pairing ----

  /** Wait for terminal confirmation on the same connection that sent the pairing request. */
  async pair(p: PairPayload, phoneName: string, signal?: AbortSignal, onRequestSent?: () => void): Promise<SavedAgent> {
    if (Date.now() > p.exp) throw new RequestError("bad_request", "配对链接已过期，请在工作机上重新运行 harelay pair");
    let schemeOk = false;
    try { schemeOk = ["ws:", "wss:"].includes(new URL(p.relay).protocol); } catch { /* invalid URL */ }
    if (!schemeOk || publicKeyOf(p.agentId) === null) throw new RequestError("bad_request", "配对链接无效");
    if (signal?.aborted) throw new RequestError("bad_request", "已取消");
    if (this.pairWaiters.has(p.agentId)) throw new RequestError("bad_request", "正在配对这台工作机");
    let sent = false;
    const pairingRelay: RelayClient | undefined = p.route ? new RelayClient({
      url: p.relay, identity: this.identity, requirePrivate: true,
      admission: () => ({ pairWith: { worker: p.agentId, route: p.route! } }),
      onEnvelope: (from, box) => this.onEnvelope(from, box, relay),
      onPeerOffline: (to) => this.pairOffline(to, relay),
      onStatus: (status) => {
        if (status === "offline" && sent) this.pairOffline(p.agentId, relay);
      },
    }) : undefined;
    const relay: RelayClient = pairingRelay ?? this.relayFor(p.relay);
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const abort = () => this.pairWaiters.get(p.agentId)?.reject(new RequestError("bad_request", "已取消"));
    try {
      const agentName = await new Promise<string>((resolve, reject) => {
        const waiter = { relay, resolve, reject };
        this.pairWaiters.set(p.agentId, waiter);
        signal?.addEventListener("abort", abort, { once: true });
        deadline = setTimeout(() => reject(new RequestError("timeout", "配对超时，请在工作机上重新运行 harelay pair")),
          Math.max(0, p.exp + (this.opts.pairGraceMs ?? 30_000) - Date.now()));
        pairingRelay?.start();
        relay.online().then(() => {
          if (signal?.aborted || this.pairWaiters.get(p.agentId) !== waiter) return;
          sent = relay.send(p.agentId, this.crypto.seal(p.agentId, { t: "pair_request", token: p.token, name: phoneName }));
          if (sent) onRequestSent?.();
          else reject(new RequestError("offline", "还没有连上 relay"));
        }).catch(reject);
      });
      const saved: SavedAgent = { id: p.agentId, name: agentName, relay: p.relay, pairedAt: Date.now() };
      this.addAgent(saved);
      // A previously unpaired shared socket may have received a definitive denial.
      if (pairingRelay && this.running) this.relayFor(p.relay).start();
      // show 在线 right away; unshared and quiet so a slow answer cannot clobber later refreshes
      void this.doRefresh(saved.id, true).catch(() => {});
      return saved;
    } finally {
      clearTimeout(deadline);
      signal?.removeEventListener("abort", abort);
      this.pairWaiters.delete(p.agentId);
      pairingRelay?.stop();
      // a relay no saved agent uses is dropped again on failure
      if (![...this.agentRelay.values()].includes(p.relay) &&
          ![...this.pairWaiters.values()].some(w => w.relay === this.relays.get(p.relay))) {
        this.relays.get(p.relay)?.stop();
        this.relays.delete(p.relay);
      }
    }
  }

  // ---- inbound ----

  private relayFor(url: string): RelayClient {
    const existing = this.relays.get(url);
    if (existing) return existing;
    const r: RelayClient = new RelayClient({
      url,
      identity: this.identity,
      maxBackoffMs: this.opts.maxBackoffMs,
      onEnvelope: (from, box) => this.onEnvelope(from, box, r),
      onPeerOffline: (to) => { this.onPeerOffline(to); this.pairOffline(to, r); },
      onStatus: (s) => {
        this.store.setRelayStatus(url, s);
        if (s === "offline") this.failWhere(url, "与 relay 的连接已断开");
        if (s === "online") void this.resync(url);
      },
    });
    this.relays.set(url, r);
    if (this.running) r.start();
    return r;
  }

  /** After (re)connecting: hello every agent on this relay (refresh syncs whatever is behind). */
  private async resync(url: string) {
    for (const [id, u] of this.agentRelay) {
      if (u !== url) continue;
      await this.refresh(id).catch(() => {});
    }
  }

  private onPeerOffline(to: DeviceId) {
    this.store.setReachable(to, false);
    for (const [reqId, p] of this.pending) {
      if (p.agentId !== to) continue;
      clearTimeout(p.timer);
      this.pending.delete(reqId);
      p.reject(new RequestError("offline", "工作机不在线"));
    }
  }

  private pairOffline(to: DeviceId, relay: RelayClient) {
    const waiter = this.pairWaiters.get(to);
    if (waiter?.relay === relay) waiter.reject(new RequestError("offline", "配对连接已断开，请在工作机上重新运行 harelay pair"));
  }

  private onEnvelope(from: DeviceId, box: string, relay: RelayClient) {
    if (!this.agentRelay.has(from) && !this.pairWaiters.has(from)) return; // only known agents
    const m = this.crypto.open<AgentToPhone>(from, box);
    if (!m || typeof m.t !== "string") return;

    if (m.t === "pair_ok" || (m.t === "error" && m.code === "pair_rejected")) {
      const w = this.pairWaiters.get(from);
      if (w?.relay !== relay) return;
      if (m.t === "pair_ok" && typeof m.agentName === "string") w.resolve(m.agentName);
      else if (m.t === "pair_ok") w.reject(new RequestError("internal", "工作机返回了无效的回复"));
      else w.reject(new RequestError("pair_rejected", "工作机上拒绝了这次配对"));
      return;
    }
    if (!this.agentRelay.has(from)) return;
    this.store.setReachable(from, true);

    if ("reqId" in m && typeof m.reqId === "string") {
      const p = this.pending.get(m.reqId);
      if (!p || p.agentId !== from) return;
      clearTimeout(p.timer);
      this.pending.delete(m.reqId);
      if (m.t === "error") p.reject(new RequestError(m.code, m.message));
      else p.resolve(m);
      return;
    }
    if (m.t === "index_changed") return this.onIndexChanged(from);
    if (m.t === "control" && typeof m.sid === "string") {
      const before = this.store.sessions.value[sessionKey(from, m.sid)]?.readOnly;
      this.store.applyControl(from, m);
      if (!!before !== !!m.readOnly) void this.resyncControl(from, m.sid).catch(() => {});
      return;
    }
    if (m.t === "event") {
      if (!this.transcripts.has(sessionKey(from, m.sid))) {
        if (m.ev?.k === "session_state") this.onIndexChanged(from);
        return;
      }
      const r = this.store.applyEvent(from, { ...m, epoch: typeof m.epoch === "string" ? m.epoch : undefined });
      if (r === "ok") this.cacheTranscriptSoon(sessionKey(from, m.sid));
      else if (r === "gap") this.sync(from, m.sid, m.seq).catch(() => {});
      else if (r === "unknown") this.refresh(from).catch(() => {});
    }
  }
}
