import type { ControlOwner, HarnessEvent, TerminalTarget } from "@harelay/protocol";
import { FakeAdapter } from "../src/adapters/fake";
import type { HarnessAdapter, TranscriptFollow } from "../src/adapters/types";

type Observer = Parameters<NonNullable<HarnessAdapter["followTranscript"]>>[2];

export class ControlledFake extends FakeAdapter {
  foreign: number | undefined = 4242;
  readonly delivered: {target: TerminalTarget; id: string; text: string}[] = [];
  readonly history: HarnessEvent[] = [{ k: "user_text", text: "from terminal" }, { k: "text", text: "terminal reply" }];
  private followers = new Set<Observer>();

  async controlOwner(): Promise<ControlOwner | undefined> {
    if (this.foreign) return {pid: this.foreign, by:"terminal", entrypoint:"cli", terminal:{pid:this.foreign, startedAt:1}};
  }
  async sendTerminal(_rid: string, target: TerminalTarget, text: string, id: string) {
    if (target.pid !== this.foreign || target.startedAt !== 1) throw Error("原终端已退出");
    this.delivered.push({target, id, text});
  }
  async followTranscript(_cwd: string, _rid: string, observer: Observer): Promise<TranscriptFollow> {
    this.followers.add(observer);
    return {history: observer.history ? [...this.history] : [], close: () => this.followers.delete(observer)};
  }
  ack(id: string) { for (const f of this.followers) f.onReceipt?.(id); }
  write(...events: HarnessEvent[]) {
    this.history.push(...events);
    for (const f of this.followers) f.onEvents(events);
  }
}
