import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { connect } from "node:net";
import { join, resolve } from "node:path";
import { HarelayError } from "../errors";
import { claudeSessionsDir } from "./claude-live";

/** Submits a peer message to one live Claude process. */
export interface ClaudeNotifier {
  notify(target: { pid: number; sessionId: string; messagingSocketPath?: string }, text: string, messageId?: string, signal?: AbortSignal): Promise<void>;
}

/**
 * Claude Code's cross-session inbox (2.1.x, "uds-messaging"). Each live CLI listens on the Unix socket named by
 * messagingSocketPath in ~/.claude/sessions/<pid>.json and publishes an auth key next to it,
 * <pid>.<sha256(resolved socket path)>.key = {peerToken, procStart, ...}. The wire format is newline-delimited JSON:
 * an auth frame {type:"auth", token:peerToken} first, then {type:"user", message:{content}, session_id, from, msg_id,
 * priority}. The receiver queues the text as a meta prompt for its next turn (priority "next"); a frame for another
 * session_id is dropped. There is no acknowledgement on the socket: a completed write is all we can observe.
 */
export class ClaudePeerNotifier implements ClaudeNotifier {
  constructor(private sessionsDir = claudeSessionsDir(), private timeoutMs = 3000) {}

  async notify(target: { pid: number; sessionId: string; messagingSocketPath?: string }, text: string, messageId: string = crypto.randomUUID(), signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const sock = target.messagingSocketPath;
    if (process.platform === "win32" || typeof sock !== "string" || !sock.startsWith("/"))
      throw new HarelayError("internal", `Claude 进程 ${target.pid} 没有公布可用的消息通道，无法通知它`);
    const keyName = `${target.pid}.${createHash("sha256").update(resolve(sock)).digest("hex")}.key`;
    let token: string;
    try {
      token = JSON.parse(await readFile(join(this.sessionsDir, keyName), "utf8")).peerToken;
    } catch { throw new HarelayError("internal", `读不到 Claude 进程 ${target.pid} 的消息密钥，无法通知它`); }
    if (typeof token !== "string" || !/^[0-9a-f]{32}$/.test(token)) throw new HarelayError("internal", `Claude 进程 ${target.pid} 的消息密钥无效`);
    const lines = [
      { type: "auth", token },
      { type: "user", message: { content: text }, session_id: target.sessionId, from: "harelay", msg_id: messageId, priority: "next" },
    ].map((l) => JSON.stringify(l) + "\n").join("");
    signal?.throwIfAborted();
    await new Promise<void>((ok, fail) => {
      const s = connect({ path: sock, signal });
      const timer = setTimeout(() => { s.destroy(); fail(new HarelayError("internal", `通知 Claude 进程 ${target.pid} 超时`)); }, this.timeoutMs);
      s.once("error", (e) => { clearTimeout(timer); fail(new HarelayError("internal", `无法通知 Claude 进程 ${target.pid}：${e.message}`)); });
      s.once("connect", () => {
        if (signal?.aborted) { clearTimeout(timer); s.destroy(); fail(signal.reason); return; }
        s.end(lines, () => { clearTimeout(timer); s.destroy(); ok(); });
      });
    });
  }
}
