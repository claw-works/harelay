import { tmpdir } from "node:os";
import type { Decision, HarnessEvent, SessionInfo } from "@harelay/protocol";
import { AsyncQueue } from "../util/async-queue";
import type { HarnessAdapter, HarnessSession } from "./types";

/**
 * Scripted harness for tests and demos.
 *   "approve <cmd>" -> tool_call + approval_request, then tool_result after the decision
 *   "crash"         -> the session dies
 *   anything else   -> echoes back as streamed text
 */
export class FakeAdapter implements HarnessAdapter {
  readonly name = "fake";
  /** instructions received by each start(), for tests */
  readonly started: { cwd: string; resumeId?: string; instructions?: string }[] = [];
  constructor(private historyCwd = tmpdir()) {}
  async available() { return true; }
  async listSessions(): Promise<SessionInfo[]> {
    return [{ id: "fake-history-1", title: "Fake history", cwd: this.historyCwd, updatedAt: 1 }];
  }
  async start(opts: { cwd: string; resumeId?: string; instructions?: string }): Promise<HarnessSession> {
    this.started.push(opts);
    const s = new FakeSession(opts.resumeId ?? `fake-${crypto.randomUUID()}`);
    if (opts.resumeId) s.events.push({ k: "user_text", text: "[history]" }); // stands in for a real harness's replay
    return s;
  }
}

class FakeSession implements HarnessSession {
  readonly events = new AsyncQueue<HarnessEvent>();
  readonly resumeId: Promise<string>;
  private pending = new Map<string, (d: Decision) => void>();
  private n = 0;

  constructor(id: string) {
    this.resumeId = Promise.resolve(id);
  }

  send(text: string) {
    void this.run(text);
  }

  private async run(text: string) {
    const q = this.events;
    if (text === "crash") return q.fail(new Error("fake crash"));
    if (text.startsWith("approve ")) {
      const n = ++this.n, approvalId = `ap-${n}`, callId = `call-${n}`, command = text.slice("approve ".length);
      q.push({ k: "tool_call", callId, tool: "Bash", input: { command } });
      const decision = await new Promise<Decision>((resolve) => {
        this.pending.set(approvalId, resolve);
        q.push({ k: "approval_request", approvalId, tool: "Bash", input: { command } });
      });
      q.push({ k: "tool_result", callId, ok: decision === "allow", output: decision === "allow" ? `ran ${command}` : "denied" });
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

  async close() {
    this.events.end();
  }
}
