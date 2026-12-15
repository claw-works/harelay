import type { ControlOwner, HarnessEvent } from "@harelay/protocol";
import { FakeAdapter } from "../src/adapters/fake";
import type { TranscriptFollow } from "../src/adapters/types";

type Follower = { history: boolean; onEvents: (evs: HarnessEvent[]) => void; onHuman: () => void; closed: boolean };

/**
 * FakeAdapter whose native session can also be driven by a "terminal" process (pid `foreign`, undefined = none
 * alive), with an in-memory control lease, a log of the notices it would deliver, a terminal `busy` flag and an
 * in-memory transcript that tests append to (`write`, `humanTypes`).
 */
export class ControlledFake extends FakeAdapter {
  foreign: number | undefined = 4242;
  held = false;
  /** The terminal is mid-turn. */
  busy = false;
  /** The terminal's main turn is idle but its subagents still run. */
  subagent = false;
  /** When set, delivering a notice fails with this message. */
  noticeError?: string;
  readonly notices: string[] = [];
  history: HarnessEvent[] = [{ k: "user_text", text: "from terminal" }, { k: "text", text: "terminal reply" }];
  readonly historyReads: string[] = [];
  readonly followers: Follower[] = [];

  async readHistory(_cwd: string, resumeId: string) {
    this.historyReads.push(resumeId);
    return this.history;
  }
  async controlOwner(): Promise<ControlOwner | undefined> {
    return this.foreign !== undefined && !this.held ? { pid: this.foreign, by: "terminal", entrypoint: "cli" } : undefined;
  }
  async holdsControl() { return this.held; }
  private deliver(notice: string) {
    if (this.noticeError) throw new Error(this.noticeError);
    if (this.foreign !== undefined) this.notices.push(notice);
  }
  async takeControl(_id: string, notice?: string) {
    if (this.held) return false;
    if (notice !== undefined) this.deliver(notice);
    this.held = true;
    return true;
  }
  async releaseControl(_id: string, notice: string) {
    if (!this.held) return false;
    this.held = false;
    if (this.foreign !== undefined) this.notices.push(notice);
    return true;
  }
  async notifyControl(_id: string, notice: string) { this.deliver(notice); }
  async controlBusy() { return this.foreign === undefined ? false as const : this.busy ? "turn" as const : this.subagent ? "subagent" as const : false as const; }
  async yieldControl() {
    if (!this.held) return false;
    this.held = false;
    return true;
  }
  async followTranscript(_cwd: string, _id: string, o: { history: boolean; onEvents: (evs: HarnessEvent[]) => void; onHuman: () => void }): Promise<TranscriptFollow> {
    const f: Follower = { ...o, closed: false };
    this.followers.push(f);
    return { history: o.history ? [...this.history] : [], close: () => { f.closed = true; } };
  }
  /** Another process appended these messages to the transcript. */
  write(...evs: HarnessEvent[]) {
    this.history.push(...evs);
    for (const f of this.followers) if (!f.closed) f.onEvents(evs);
  }
  /** A human typed `text` into the terminal. */
  humanTypes(text: string) {
    this.history.push({ k: "user_text", text });
    for (const f of this.followers) if (!f.closed) { f.onHuman(); f.onEvents([{ k: "user_text", text }]); }
  }
  live() { return this.followers.filter((f) => !f.closed); }
}
