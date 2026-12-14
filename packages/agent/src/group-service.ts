import {
  PeerCrypto,
  deviceIdOf,
  type GroupMember,
  type GroupPost,
  type GroupRequest,
  type GroupResponse,
  type HarnessEvent,
  type Identity,
} from "@harelay/protocol";
import { GroupCatalog, groupId, groupText } from "./groups";
import { GroupWorkerStore, type Binding, type GroupOperation, type GroupResult } from "./group-worker";
import { HarelayError } from "./errors";
import type { Registry } from "./registry";
import type { SessionManager } from "./session-manager";
import { commitAt, type Workspace } from "./workspace";

interface Exchange {
  room: string;
  member: string;
}
type Wire = Exchange &
  (
    | { t: "poll"; receipt?: GroupResult; op?: GroupOperation }
    | {
        t: "work";
        job?: { id: string; text: string };
        ack?: string;
        cancel?: string;
        permission?: { question: string; job: string; request: string; decision: "allow" | "deny" };
        opId?: string;
        answer?: unknown;
      }
  );
type Reply = GroupResponse | { t: "ok"; reqId: string };
interface Options {
  home: string;
  identity: Identity;
  registry: Registry;
  workspace: Workspace;
  sessions: SessionManager;
  send: (to: string, box: string) => void;
  routes: () => Promise<void>;
  changed: () => void;
  log: (msg: string) => void;
}
export class GroupService {
  readonly catalog: GroupCatalog;
  readonly worker: GroupWorkerStore;
  private id: string;
  private sender: PeerCrypto;
  private receiver: PeerCrypto;
  private timer?: ReturnType<typeof setInterval>;
  private active = new Map<string, { b: Binding; id: string; cwd: string; text: string; delta: string }>();
  private approvals = new Map<string, Map<string, string>>();
  private launching = new Map<string, Promise<void>>();
  private locked = new Set<string>();
  private routeSync?: Promise<void>;
  private running = false;
  constructor(private o: Options) {
    this.id = deviceIdOf(o.identity);
    this.catalog = new GroupCatalog(o.home);
    this.worker = new GroupWorkerStore(o.home);
    this.worker.recover();
    this.sender = new PeerCrypto(o.identity, "phone");
    this.receiver = new PeerCrypto(o.identity, "agent");
  }
  peers() {
    const hosts = this.worker.all().map((b) => b.host);
    for (const r of this.catalog.rooms.values()) hosts.push(...r.info.members.map((m) => m.worker));
    return [...new Set(hosts.filter((id) => id !== this.id))].sort();
  }
  list() {
    return [...this.catalog.rooms.values()].map((r) => ({
      id: r.info.id,
      name: r.info.name,
      pending: r.pending(),
      revision: r.revision(),
    }));
  }
  private syncRoutes() {
    if (!this.routeSync)
      this.routeSync = (async () => {
        let before: string;
        do {
          before = this.peers().join();
          await this.o.routes();
        } while (this.running && before !== this.peers().join());
      })().finally(() => {
        this.routeSync = undefined;
      });
    return this.routeSync;
  }
  start() {
    this.running = true;
    this.timer = setInterval(() => this.tick(), 3000);
    this.timer.unref?.();
  }
  async stop() {
    this.running = false;
    clearInterval(this.timer);
    await Promise.allSettled([...this.launching.values(), this.routeSync]);
  }
  close() {
    this.worker.db.close();
    this.catalog.close();
  }
  private pollCursor = 0;
  private tick() {
    if (!this.running) return;
    const bindings = this.worker.all();
    const count = Math.min(48, bindings.length);
    for (let n = 0; n < count; n++) {
      const b = bindings[(this.pollCursor + n) % bindings.length];
      const receipt = this.worker.latest(b.member) ?? undefined,
        op = this.worker.operation(b.member);
      this.send(b.host, {
        t: "poll",
        room: b.room,
        member: b.member,
        receipt,
        op,
      });
    }
    this.pollCursor = bindings.length ? (this.pollCursor + count) % bindings.length : 0;
  }
  private send(to: string, m: Wire) {
    if (to === this.id) {
      queueMicrotask(() => {
        if (this.running) this.handle(this.id, m);
      });
      return;
    }
    const crypto = this.id < to ? this.sender : this.receiver;
    this.o.send(to, crypto.seal(to, m));
  }
  envelope(from: string, box: string) {
    if (!this.running || !this.peers().includes(from)) return;
    const crypto = this.id < from ? this.sender : this.receiver;
    const m = crypto.open<Wire>(from, box);
    if (m) this.handle(from, m);
  }
  private handle(from: string, m: Wire) {
    try {
      if (m.t === "poll") {
        const room = this.catalog.get(m.room),
          member = room.member(m.member);
        if (member.worker !== from) return;
        let ack: string | undefined, answer: unknown;
        if (m.receipt) {
          const r = m.receipt;
          if (room.receipt(member, r.id, r.state, r.text, r.sid)) this.o.changed();
          if (r.state !== "running") ack = r.id;
        }
        if (m.op) {
          try {
            groupId(m.op.id);
            if (m.op.approval) {
              room.permission(member, m.op.approval);
              answer = { saved: true };
            } else if (m.op.post) {
              const p = m.op.post;
              if (!["task", "note", "question"].includes(p.kind)) throw Error("群工具操作无效");
              if (m.op.id !== p.id) throw Error("群工具操作编号不一致");
              room.post(from, member.id, p);
              answer = { saved: p.id };
            } else if (m.op.chunk) {
              const c = m.op.chunk;
              answer = { data: room.chunk(c.hash, c.offset, c.data, c.size) };
            } else
              answer = room
                .page(undefined, groupText(m.op.search!, 200), true)
                .entries.slice(-8)
                .map((e) => ({ seq: e.seq, text: e.text.slice(0, 1600), file: e.file }));
          } catch (e) {
            answer = { error: String(e) };
          }
        }
        if (m.op?.post || m.op?.approval) this.o.changed();
        const cancel = room.cancellation(member.id);
        const job = cancel || m.receipt?.state === "running" ? undefined : room.next(member.id);
        this.send(from, {
          t: "work",
          room: m.room,
          member: m.member,
          ack,
          cancel,
          permission: room.permissionReply(member.id),
          opId: m.op?.id,
          answer,
          job,
        });
      } else if (m.t === "work") {
        const b = this.worker.binding(m.member);
        if (!b || b.host !== from || b.room !== m.room) return;
        const permit = m.permission,
          turn = this.active.get(b.sid);
        if (m.cancel) {
          const id = groupId(m.cancel);
          if (turn?.id === id)
            void this.o.sessions.interrupt(b.sid).catch((e) => this.o.log("group interrupt: " + String(e)));
          else if (!this.worker.seen(b.member, id))
            this.worker.record(b, id, "interrupted", "工作机已取消待执行任务。");
        }
        if (
          permit &&
          permit.job !== m.cancel &&
          turn?.id === permit.job &&
          this.approvals.get(b.sid)?.get(permit.request) === permit.question &&
          (permit.decision === "allow" || permit.decision === "deny")
        ) {
          try {
            this.o.sessions.approve(b.sid, permit.request, permit.decision);
          } catch (e) {
            if (!(e instanceof HarelayError && e.code === "no_approval")) throw e;
          }
        }
        if (m.ack) this.worker.ack(b.member, groupId(m.ack));
        const confirmed = m.opId && this.worker.operationReply(b.member, groupId(m.opId), m.answer ?? null);
        const nextOp = confirmed && this.worker.operation(b.member);
        if (nextOp) {
          this.send(b.host, {
            t: "poll",
            room: b.room,
            member: b.member,
            receipt: this.worker.latest(b.member) ?? undefined,
            op: nextOp,
          });
        }
        if (!m.job || this.launching.has(b.member) || this.active.has(b.sid)) return;
        const job = m.job;
        groupId(job.id);
        groupText(job.text, 64000);
        if (this.worker.seen(b.member, job.id)) return;
        const launching = this.execute(b, job)
          .catch((e) => this.o.log("group: " + String(e)))
          .finally(() => this.launching.delete(b.member));
        this.launching.set(b.member, launching);
      }
    } catch (e) {
      this.o.log("group: " + String(e).slice(0, 220));
    }
  }
  private async execute(b: Binding, job: { id: string; text: string }) {
    let cwd: string | undefined,
      previousLock = false;
    try {
      const bot = this.o.registry.bots().find((x) => x.id === b.bot),
        project = this.o.registry.projects().find((x) => x.id === b.project);
      if (!bot || !project) throw Error("Bot 或绑定的项目已移除");
      const rec = this.o.registry.session(b.sid);
      if (rec?.archived) throw Error("群会话已归档");
      cwd = rec?.cwd;
      if (!cwd) {
        const head = await commitAt(project.path);
        cwd = head
          ? await this.o.workspace.transferWorktree(b.project, b.member, head)
          : this.o.workspace.root({ project: b.project });
      }
      if (this.locked.has(cwd)) return;
      this.locked.add(cwd);
      previousLock = true;
      if (!this.running || !this.worker.binding(b.member)) return;
      this.o.sessions.prepare(
        b.sid,
        "群 · " + bot.name,
        b.sid,
        {
          cwd,
          harness: bot.harness,
          projectId: b.project,
          botId: bot.id,
          model: bot.model,
          effort: bot.effort,
          approval: bot.approval,
        },
        b.member,
      );
      const state = this.o.sessions.state(b.sid);
      if (state === "running" || state === "waiting_approval") return;
      await this.o.sessions.send(b.sid, job.text, [], () => {
        if (!this.running || !this.worker.binding(b.member)) throw Error("成员已移除或工作机正在停止");
        if (this.worker.seen(b.member, job.id)) throw Error("任务已处理");
        this.worker.record(b, job.id, "running");
        this.active.set(b.sid, {
          b,
          id: job.id,
          cwd: cwd!,
          text: "",
          delta: "",
        });
      });
    } catch (e) {
      if (!(e instanceof HarelayError && e.code === "busy")) this.worker.record(b, job.id, "failed", String(e));
    } finally {
      if (previousLock && cwd && !this.active.has(b.sid)) this.locked.delete(cwd);
    }
  }
  record(sid: string, e: HarnessEvent) {
    const turn = this.active.get(sid);
    if (!turn) return;
    if (e.k === "approval_request" && this.worker.binding(turn.b.member)) {
      // Only publish a grantable request when the complete tool input fits the review card.
      const detail = [e.tool, e.reason, JSON.stringify(e.input)].filter(Boolean).join("\n");
      if (detail.length <= 4800 && e.approvalId.length <= 256) {
        const question = crypto.randomUUID(),
          pending = this.approvals.get(sid) ?? new Map<string, string>();
        pending.set(e.approvalId, question);
        this.approvals.set(sid, pending);
        this.worker.enqueue(sid, { approval: { job: turn.id, request: e.approvalId, question, text: detail } });
      } else {
        this.worker.enqueue(sid, {
          post: { id: "", kind: "note", text: "工具审批内容较长，请打开成员会话查看完整请求并处理。" },
        });
      }
    }
    if (e.k === "approval_resolved") {
      const pending = this.approvals.get(sid),
        question = pending?.get(e.approvalId);
      if (question && this.worker.binding(turn.b.member)) {
        this.worker.enqueue(sid, {
          approval: { job: turn.id, request: e.approvalId, question, text: "", resolved: e.decision },
        });
        pending?.delete(e.approvalId);
      }
    }
    if (e.k === "error") turn.text = (turn.text + "\n" + e.message).trim().slice(-6000);
    if (e.k === "text_delta") turn.delta = (turn.delta + e.text).slice(-6000);
    if (e.k === "text") {
      turn.text = (turn.text + "\n" + e.text).trim().slice(-6000);
      turn.delta = "";
    }
    if (e.k !== "turn_end" && !(e.k === "session_state" && e.state === "dead")) return;
    this.worker.record(
      turn.b,
      turn.id,
      e.k === "turn_end" ? e.status : "failed",
      [turn.text, turn.delta, e.k === "turn_end" ? e.error : "会话已关闭"].filter(Boolean).join("\n"),
    );
    this.approvals.delete(sid);
    this.active.delete(sid);
    this.locked.delete(turn.cwd);
  }
  private checkMember(m: GroupMember) {
    if (
      m.worker !== this.id ||
      !this.o.registry.bots().some((b) => b.id === m.bot) ||
      !this.o.registry.projects().some((p) => p.id === m.project)
    )
      throw new HarelayError("bad_request", "请在成员所在工作机选择已登记的 Bot 和项目");
  }
  private async bind(host: string, room: string, m: GroupMember) {
    this.checkMember(m);
    const stale = this.worker.bind(host, room, m);
    if (stale && this.active.has(stale.sid)) await this.o.sessions.interrupt(stale.sid);
  }
  async request(from: string, m: GroupRequest): Promise<Reply> {
    const ok = { t: "ok" as const, reqId: m.reqId };
    switch (m.t) {
      case "group_list":
        return { t: "group_catalog", reqId: m.reqId, groups: this.list() };
      case "group_create": {
        if (Array.isArray(m.info?.members))
          for (const member of m.info.members) if (member?.worker === this.id) this.checkMember(member);
        const room = this.catalog.create(m.info);
        for (const member of room.info.members)
          if (member.worker === this.id) await this.bind(this.id, room.info.id, member);
        if (room.info.members.some((member) => member.worker !== this.id)) await this.syncRoutes();
        this.o.changed();
        return ok;
      }
      case "group_bind": {
        if (m.remove) {
          const b = this.worker.binding(groupId(m.member.id));
          if (b && b.host === m.host && b.room === m.group) {
            this.worker.remove(b);
            if (this.active.has(b.sid)) await this.o.sessions.interrupt(b.sid);
          }
        } else await this.bind(m.host, m.group, m.member);
        if (m.host !== this.id) await this.syncRoutes();
        this.tick();
        return ok;
      }
      case "group_member": {
        if (m.action === "add" && m.member?.worker === this.id) this.checkMember(m.member);
        const r = this.catalog.get(m.group);
        r.change(m.member, m.action);
        if (m.member.worker === this.id && m.action !== "lead") {
          await this.request(from, {
            ...m,
            t: "group_bind",
            host: this.id,
            remove: m.action === "remove",
          });
        }
        if (m.member.worker !== this.id) await this.syncRoutes();
        this.o.changed();
        return ok;
      }
      case "group_cancel":
        this.catalog.get(m.group).cancel(from, m.job);
        this.o.changed();
        return ok;
      case "group_post": {
        if (!["message", "task", "note", "decision"].includes(m.post.kind))
          throw new HarelayError("bad_request", "无效的发言类型");
        this.catalog.get(m.group).post(from, "human", m.post);
        this.o.changed();
        this.tick();
        return ok;
      }
      case "group_read":
        return {
          t: "group_page",
          reqId: m.reqId,
          ...this.catalog.get(m.group).page(m.before, m.search),
        };
      case "group_file":
        return {
          t: "group_chunk",
          reqId: m.reqId,
          data: this.catalog.get(m.group).chunk(m.hash, m.offset, m.data, m.size),
        };
    }
  }
}
