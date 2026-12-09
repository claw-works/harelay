type Json = any;
export class RpcError extends Error {
  constructor(readonly code: number, message: string, readonly data?: unknown) { super(message); }
}
export interface StdioRpcOptions {
  command: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  /** ACP needs "jsonrpc":"2.0"; Codex app-server omits it. */
  jsonrpc2?: boolean;
  onNotification?: (method: string, params: Json) => void;
  /** Server→client requests. Throw RpcError to reply with an error; unknown methods should throw RpcError(-32601). */
  onRequest?: (method: string, params: Json, id: number | string) => Promise<Json>;
  onExit?: (code: number | null, stderrTail: string) => void;
}

/** A single line longer than this is dropped (a misbehaving child must not exhaust memory). */
const MAX_LINE = 16 * 1024 * 1024;

/**
 * One child process speaking newline-delimited JSON-RPC on stdio.
 * close() signals only the direct child; grandchildren are not killed (harnesses manage their own children).
 */
export class StdioRpc {
  private proc: ReturnType<typeof Bun.spawn>;
  private nextId = 1;
  // Keyed by String(id) so servers that echo ids as strings still match.
  private pending = new Map<string, { resolve: (v: Json) => void; reject: (e: Error) => void; timer?: ReturnType<typeof setTimeout> }>();
  private stderrTail = "";
  private closed = false;
  readonly exited: Promise<number | null>;

  constructor(private o: StdioRpcOptions) {
    this.proc = Bun.spawn([o.command, ...(o.args ?? [])], { cwd: o.cwd, env: o.env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    const outDone = this.readStdout();
    const errDone = this.readStderr();
    this.exited = this.proc.exited.then(async (code) => {
      // Let both pipes drain so a final reply and the stderr tail are not lost; capped in case a grandchild holds them open.
      await Promise.race([Promise.all([outDone, errDone]), Bun.sleep(200)]);
      this.closed = true;
      this.rejectAll(new Error(`${o.command} exited (${code}): ${this.stderrTail.slice(-300)}`));
      try { o.onExit?.(code, this.stderrTail); } catch {}
      return code;
    });
  }

  get alive() { return !this.closed; }

  request(method: string, params: Json, timeoutMs = 60_000): Promise<Json> {
    if (this.closed) return Promise.reject(new Error(`${this.o.command} is not running`));
    const id = this.nextId++;
    const key = String(id);
    return new Promise((resolve, reject) => {
      const timer = timeoutMs > 0 ? setTimeout(() => { this.pending.delete(key); reject(new Error(`${method} timed out after ${timeoutMs}ms`)); }, timeoutMs) : undefined;
      this.pending.set(key, { resolve, reject, timer });
      if (!this.write({ id, method, params })) {
        this.pending.delete(key);
        clearTimeout(timer);
        reject(new Error(`${this.o.command} is not writable`));
      }
    });
  }

  notify(method: string, params?: Json) { if (!this.closed) this.write(params === undefined ? { method } : { method, params }); }

  close() {
    if (this.closed) return; // already closed or exited
    this.closed = true;
    this.rejectAll(new Error("closed"));
    try { this.proc.kill(); } catch {}
    const t = setTimeout(() => { try { this.proc.kill(9); } catch {} }, 2000);
    t.unref?.();
    void this.proc.exited.then(() => clearTimeout(t));
  }

  private rejectAll(e: Error) {
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(e); }
    this.pending.clear();
  }

  /** Never throws; returns false if the message could not be written. */
  private write(m: Json): boolean {
    try {
      if (this.o.jsonrpc2) m.jsonrpc = "2.0";
      const stdin = this.proc.stdin as import("bun").FileSink;
      stdin.write(JSON.stringify(m) + "\n");
      stdin.flush();
      return true;
    } catch {
      return false;
    }
  }

  private async readStdout() {
    const dec = new TextDecoder();
    let buf = "", scan = 0, dropping = false;
    try {
      const reader = (this.proc.stdout as ReadableStream<Uint8Array>).getReader();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) {
          buf += dec.decode();
          if (!dropping && buf.trim()) this.handleLine(buf.trim()); // final line without newline
          return;
        }
        buf += dec.decode(value, { stream: true });
        let i: number;
        // Only the newly appended region is searched, so a long line is not rescanned per chunk.
        while ((i = buf.indexOf("\n", scan)) >= 0) {
          const line = buf.slice(0, i).trim();
          buf = buf.slice(i + 1);
          scan = 0;
          if (dropping) dropping = false; // tail of an oversized line
          else if (line) this.handleLine(line);
        }
        scan = buf.length;
        if (buf.length > MAX_LINE) { buf = ""; scan = 0; dropping = true; }
      }
    } catch {}
  }

  private async readStderr() {
    try {
      const reader = (this.proc.stderr as ReadableStream<Uint8Array>).getReader();
      const dec = new TextDecoder();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        this.stderrTail = (this.stderrTail + dec.decode(value, { stream: true })).slice(-4000);
      }
    } catch {}
  }

  /** Must never throw: the read loop depends on it. */
  private handleLine(line: string) {
    try {
      if (this.closed) return;
      let m: Json;
      try { m = JSON.parse(line); } catch { return; } // tolerate log lines on stdout
      if (!m || typeof m !== "object") return;
      if (typeof m.method === "string" && m.id !== undefined) {
        const reply = (body: Json) => { this.write({ id: m.id, ...body }); };
        Promise.resolve()
          .then(() => (this.o.onRequest ?? (async () => { throw new RpcError(-32601, "method not found"); }))(m.method, m.params, m.id))
          .then((result) => reply({ result: result ?? null }))
          .catch((e) => reply({ error: { code: e instanceof RpcError ? e.code : -32603, message: e instanceof Error ? e.message : String(e) } }));
      } else if (typeof m.method === "string") {
        try { this.o.onNotification?.(m.method, m.params); } catch {}
      } else if (m.id !== undefined) {
        const p = this.pending.get(String(m.id));
        if (!p) return;
        this.pending.delete(String(m.id));
        clearTimeout(p.timer);
        if (m.error) p.reject(new RpcError(m.error.code ?? -32603, m.error.message ?? "error", m.error.data));
        else p.resolve(m.result);
      }
    } catch {}
  }
}
