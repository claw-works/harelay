import { tmpdir } from "node:os";
import type { ApprovalKind, Decision, HarnessEvent, ChatImage, ModelInfo, SessionInfo } from "@harelay/protocol";
import { AsyncQueue } from "../util/async-queue";
import type { HarnessAdapter, HarnessSession, SessionConfig } from "./types";

/**
 * Scripted harness for tests and demos.
 *   "approve <cmd>" -> tool_call + approval_request (kind exec, key Bash), then tool_result after the decision
 *   "ask <kind> <key>" -> the same with that kind and key (tool = key)
 *   "crash"         -> the session dies
 *   anything else   -> echoes back as streamed text
 */
export class FakeAdapter implements HarnessAdapter {

  /** instructions received by each start(), for tests */
  readonly started: ({ cwd: string; resumeId?: string; instructions?: string } & SessionConfig)[] = [];
  /** every configure() call on any of its sessions, for tests */
  readonly configured: SessionConfig[] = [];
  /** when set, configure() records the call and then throws this */
  configureError?: Error;
  constructor(private historyCwd = tmpdir(), readonly name = "fake") {}
  async available() { return true; }
  async listSessions(): Promise<SessionInfo[]> {
    return [{ id: "fake-history-1", title: "Fake history", cwd: this.historyCwd, updatedAt: 1 }];
  }
  async models(): Promise<ModelInfo[]> {
    return [{ id: "fake-small", name: "Fake Small" }, { id: "fake-large", name: "Fake Large" }];
  }
  async start(opts: { cwd: string; resumeId?: string; instructions?: string } & SessionConfig): Promise<HarnessSession> {
    this.started.push(opts);
    const s = new FakeSession(opts.resumeId ?? `fake-${crypto.randomUUID()}`, this.configured, () => this.configureError);
    if (opts.resumeId) s.events.push({ k: "user_text", text: "[history]" }); // stands in for a real harness's replay
    return s;
  }
}

class FakeSession implements HarnessSession {
  readonly events = new AsyncQueue<HarnessEvent>();
  readonly resumeId: Promise<string>;
  private pending = new Map<string, (d: Decision) => void>();
  private n = 0;

  constructor(id: string, private configured: SessionConfig[], private configureError: () => Error | undefined) {
    this.resumeId = Promise.resolve(id);
  }

  readonly supportsImages = true;

  send(text: string, images: ChatImage[] = []) {
    void this.run([text, ...images.map(() => "[图片]")].filter(Boolean).join(" "));
  }

  private async run(text: string) {
    const q = this.events;
    if (text === "crash") return q.fail(new Error("fake crash"));
    const ask = /^ask (\S+) (\S+)$/.exec(text);
    if (text.startsWith("approve ") || ask) {
      const n = ++this.n, approvalId = `ap-${n}`, callId = `call-${n}`, command = text.slice("approve ".length);
      const [tool, input, kind, key] = ask ? [ask[2], { kind: ask[1], key: ask[2] }, ask[1] as ApprovalKind, ask[2]] : ["Bash", { command }, "exec" as const, "Bash"];
      q.push({ k: "tool_call", callId, tool, input });
      const decision = await new Promise<Decision>((resolve) => {
        this.pending.set(approvalId, resolve);
        q.push({ k: "approval_request", approvalId, tool, input, kind, key });
      });
      q.push({ k: "tool_result", callId, ok: decision === "allow", output: decision === "allow" ? (ask ? "ran" : `ran ${command}`) : "denied" });
      q.push({ k: "turn_end", status: "completed" });
      return;
    }
    const reply = `echo: ${text}`;
    for (const w of reply.split(/(?<= )/)) q.push({ k: "text_delta", text: w });
    q.push({ k: "text", text: reply });
    q.push({ k: "turn_end", status: "completed" });
  }

  async interrupt() {
    this.pending.clear(); // abandoned approvals never resolve
    this.events.push({ k: "turn_end", status: "interrupted" });
  }

  respondApproval(approvalId: string, decision: Decision) {
    this.pending.get(approvalId)?.(decision);
    this.pending.delete(approvalId);
  }

  async configure(o: SessionConfig) {
    this.configured.push(o);
    const e = this.configureError();
    if (e) throw e;
  }

  async close() {
    this.events.end();
  }
}
