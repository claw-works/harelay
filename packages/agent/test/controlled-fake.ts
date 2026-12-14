import type { ControlOwner, HarnessEvent } from "@harelay/protocol";
import { FakeAdapter } from "../src/adapters/fake";

/**
 * FakeAdapter whose native session can also be driven by a "terminal" process (pid `foreign`, undefined = none
 * alive), with an in-memory control lease and a log of the notices takeover / handback would deliver.
 */
export class ControlledFake extends FakeAdapter {
  foreign: number | undefined = 4242;
  held = false;
  readonly notices: string[] = [];
  history: HarnessEvent[] = [{ k: "user_text", text: "from terminal" }, { k: "text", text: "terminal reply" }];
  readonly historyReads: string[] = [];

  async readHistory(_cwd: string, resumeId: string) {
    this.historyReads.push(resumeId);
    return this.history;
  }
  async controlOwner(): Promise<ControlOwner | undefined> {
    return this.foreign !== undefined && !this.held ? { pid: this.foreign, by: "terminal", entrypoint: "cli" } : undefined;
  }
  async holdsControl() { return this.held; }
  async takeControl(_id: string, notice: string) {
    if (this.held) return false;
    this.held = true;
    if (this.foreign !== undefined) this.notices.push(notice);
    return true;
  }
  async releaseControl(_id: string, notice: string) {
    if (!this.held) return false;
    this.held = false;
    if (this.foreign !== undefined) this.notices.push(notice);
    return true;
  }
}
