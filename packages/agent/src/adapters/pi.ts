import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { tmpdir } from "node:os";
import type { ApprovalKind, ChatImage, Decision, HarnessEvent, ModelInfo, SessionInfo } from "@harelay/protocol";
import { insideProject } from "../paths";
import { childEnv } from "../util/env";
import { AsyncQueue } from "../util/async-queue";
import { RpcError, StdioRpc, type StdioRpcOptions } from "../util/jsonrpc";
import type { HarnessAdapter, HarnessSession, HarnessStart, SessionConfig } from "./types";
import workerSource from "./pi-worker.mjs" with { type: "text" };

export function piKind(tool: string, input: { path?: unknown } | null, cwd: string): ApprovalKind {
  if (tool === "bash" || tool === "powershell") return "exec";
  if (
    tool === "mcp__harelay_automation__list_tasks" ||
    tool === "mcp__harelay_automation__project_search" ||
    tool === "mcp__harelay_automation__group_search"
  )
    return "read";
  // Pi resolves @/paths, file: URLs, home paths and non-ASCII spaces specially.
  const path = input?.path;
  if (typeof path !== "string" || /^[@~]|^file:/i.test(path) || /[^\S ]/u.test(path) || !insideProject(cwd, [path]))
    return "other";
  if (tool === "edit" || tool === "write") return "edit";
  if (tool === "read" && existsSync(resolve(cwd, path))) return "read";
  return "other";
}

type Hooks = Pick<StdioRpcOptions, "onExit" | "onRequest" | "onNotification">;
export class PiAdapter implements HarnessAdapter {
  readonly name = "pi";
  constructor(private executable = "pi") {}

  private sdk() {
    const bin = Bun.which(this.executable);
    if (!bin || !Bun.which("node")) return;
    let dir = dirname(realpathSync(bin));
    for (;;) {
      const file = resolve(dir, "package.json");
      if (existsSync(file) && JSON.parse(readFileSync(file, "utf8")).name === "@earendil-works/pi-coding-agent") {
        const sdk = resolve(dir, "dist/index.js");
        if (existsSync(sdk)) return sdk;
      }
      const parent = dirname(dir);
      if (parent === dir) return;
      dir = parent;
    }
  }

  async available() {
    return !!this.sdk();
  }

  private connect(cwd: string, hooks: Hooks = {}) {
    const sdk = this.sdk();
    if (!sdk) throw Error("请用 npm 安装 @earendil-works/pi-coding-agent，并将 pi 和 node 加入工作机 PATH");
    return new StdioRpc({
      command: "node",
      args: ["--experimental-import-meta-resolve", "--input-type=module", "--eval", workerSource, sdk],
      cwd,
      env: childEnv(),
      ...hooks,
    });
  }

  private async inspect(method: string, params: object, cwd = tmpdir(), hooks: Hooks = {}) {
    const rpc = this.connect(cwd, hooks);
    try {
      return await rpc.request(method, params, 14_000);
    } finally {
      rpc.close();
    }
  }

  async models(): Promise<ModelInfo[]> {
    return this.inspect("models", {});
  }
  async listSessions(cwd?: string): Promise<SessionInfo[]> {
    return this.inspect("list", { cwd }, cwd);
  }
  async readHistory(cwd: string, id: string): Promise<HarnessEvent[]> {
    const events: HarnessEvent[] = [];
    await this.inspect("history", { id }, cwd, {
      onNotification: (method, event) => {
        if (method === "event") events.push(event);
      },
    });
    return events;
  }

  async start(opts: HarnessStart): Promise<HarnessSession> {
    const session = new PiSession(opts);
    const rpc = this.connect(opts.cwd, session.hooks);
    try {
      await session.open(rpc);
      return session;
    } catch (e) {
      rpc.close();
      throw e;
    }
  }
}

class PiSession implements HarnessSession {
  readonly events = new AsyncQueue<HarnessEvent>();
  private identify!: (id: string) => void;
  readonly resumeId = new Promise<string>((resolve) => {
    this.identify = resolve;
  });
  supportsImages = false;
  private rpc!: StdioRpc;
  private model?: string;
  private effort?: string;
  private interrupted = false;
  private closed = false;
  private approvals = new Map<string, (answer: { decision: Decision; message?: string }) => void>();
  constructor(private opts: HarnessStart) {
    this.model = opts.model;
    this.effort = opts.effort;
  }

  readonly hooks: Hooks = {
    onNotification: (method, value) => {
      if (method === "event") this.events.push(value);
      if (method === "session" && typeof value === "string") this.identify(value);
    },
    onRequest: async (method, params, id) => {
      if (method !== "approve") throw new RpcError(-32601, "Unknown Pi request");
      const approvalId = String(id);
      if (this.closed || this.interrupted) return { decision: "deny" };
      return new Promise((resolve) => {
        this.respondApproval(approvalId, "deny");
        this.approvals.set(approvalId, resolve);
        this.events.push({
          k: "approval_request",
          approvalId,
          tool: params.tool,
          input: params.input,
          key: params.tool,
          kind: piKind(params.tool, params.input, this.opts.cwd),
        });
      });
    },
    onExit: (code, tail) => {
      this.denyPending();
      if (!this.closed) this.events.fail(new Error(`Pi exited (${code}): ${tail.slice(-600)}`));
    },
  };

  async open(rpc: StdioRpc) {
    this.rpc = rpc;
    const r = await rpc.request("start", this.opts);
    this.supportsImages = r.images;
    if (r.id) this.identify(r.id);
  }
  send(text: string, images: ChatImage[] = []) {
    this.interrupted = false;
    void this.rpc
      .request("prompt", { text, images: images.map(({ data, mimeType }) => ({ type: "image", data, mimeType })) }, 0)
      .then(
        (r) => this.events.push({ k: "turn_end", status: this.interrupted ? "interrupted" : r.status }),
        (e) =>
          this.events.push(
            this.interrupted
              ? { k: "turn_end", status: "interrupted" }
              : { k: "turn_end", status: "failed", error: String(e.message ?? e) },
          ),
      );
  }
  async configure({ model, effort }: SessionConfig) {
    if (model === this.model && effort === this.effort) return;
    const r = await this.rpc.request("model", { model, effort, changeModel: model !== this.model });
    this.effort = effort;
    this.model = model;
    this.supportsImages = r.images;
  }
  respondApproval(id: string, decision: Decision, message?: string) {
    this.approvals.get(id)?.({ decision, message });
    this.approvals.delete(id);
  }
  private denyPending() {
    for (const id of this.approvals.keys()) this.respondApproval(id, "deny");
  }
  async interrupt() {
    this.interrupted = true;
    this.denyPending();
    await this.rpc.request("abort", {});
  }
  async close() {
    this.closed = true;
    this.denyPending();
    this.rpc.close();
    this.events.end();
  }
}
