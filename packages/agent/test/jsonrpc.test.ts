import { expect, test } from "bun:test";
import { join } from "node:path";
import { childEnv } from "../src/util/env";
import { RpcError, StdioRpc, type StdioRpcOptions } from "../src/util/jsonrpc";

const FAKE = join(import.meta.dir, "fixtures/fake-rpc.ts");
const spawn = (script: object, o: Partial<StdioRpcOptions> = {}) =>
  new StdioRpc({ command: "bun", args: [FAKE, JSON.stringify(script)], env: childEnv(), ...o });
const until = async (f: () => boolean) => { for (let i = 0; i < 400 && !f(); i++) await Bun.sleep(5); expect(f()).toBe(true); };

test("responses are matched by id, also when concurrent", async () => {
  const rpc = spawn({ on: { echo: [{ reply: "$params.v" }] } });
  const r = await Promise.all([1, 2, 3].map((v) => rpc.request("echo", { v })));
  expect(r).toEqual([1, 2, 3]);
  rpc.close();
});

test("jsonrpc2 flag controls the version field; non-JSON stdout lines are ignored", async () => {
  const on = { ping: [{ log: "not json" }, { echo: true }, { reply: "ok" }] };
  for (const jsonrpc2 of [true, false]) {
    const lines: string[] = [];
    const rpc = spawn({ jsonrpc2, on }, { jsonrpc2, onNotification: (m, p) => m === "fake/echo" && lines.push(p.line) });
    expect(await rpc.request("ping", {})).toBe("ok");
    await until(() => lines.length === 1);
    expect(JSON.parse(lines[0]).jsonrpc).toBe(jsonrpc2 ? "2.0" : undefined);
    rpc.close();
  }
});

test("server requests go to onRequest; RpcError becomes an error reply; notifications are delivered", async () => {
  const got: any[] = [];
  const rpc = spawn(
    { on: { go: [
      { notify: { method: "note", params: { n: 1 } } },
      { request: { method: "ask", params: { q: 1 } } }, { request: { method: "bad", params: {} } }, { reply: "done" },
    ] } },
    {
      onNotification: (m, p) => got.push([m, p]),
      onRequest: async (m) => { if (m === "ask") return { yes: true }; throw new RpcError(-32601, "nope"); },
    },
  );
  expect(await rpc.request("go", {})).toBe("done");
  await until(() => got.length === 3);
  expect(got).toEqual([
    ["note", { n: 1 }],
    ["fake/answered", { method: "ask", result: { yes: true } }],
    ["fake/answered", { method: "bad", error: { code: -32601, message: "nope" } }],
  ]);
  rpc.close();
});

test("a request with no reply times out", async () => {
  const rpc = spawn({ on: {} });
  await expect(rpc.request("silent", {}, 50)).rejects.toThrow("timed out");
  rpc.close();
});

test("child exit rejects pending and later requests, carries stderr, calls onExit", async () => {
  let exit: [number | null, string] | undefined;
  const rpc = spawn({ on: { die: [{ stderr: "kaboom" }, { exit: 3 }] } }, { onExit: (c, s) => (exit = [c, s]) });
  await expect(rpc.request("die", {})).rejects.toThrow(/exited \(3\).*kaboom/);
  expect(exit?.[0]).toBe(3);
  expect(exit?.[1]).toContain("kaboom");
  expect(rpc.alive).toBe(false);
  await expect(rpc.request("x", {})).rejects.toThrow("not running");
});

test("childEnv drops nested-session variables and keeps the rest", () => {
  const e = childEnv({ CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "a", CLAUDE_CODE_MESSAGING_SOCKET: "b", CLAUDE_CODE_USE_BEDROCK: "1", PATH: "/bin", U: undefined });
  expect(e).toEqual({ CLAUDE_CODE_USE_BEDROCK: "1", PATH: "/bin" });
});

test("handlers that throw synchronously never kill the reader", async () => {
  const got: any[] = [];
  const rpc = spawn(
    { on: { go: [{ request: { method: "ask", params: {} } }, { notify: { method: "n", params: {} } }, { reply: "done" }], again: [{ reply: "alive" }] } },
    { onNotification: (m, p) => { got.push([m, p]); if (m === "n") throw new Error("sync"); }, onRequest: () => { throw new Error("sync boom"); } },
  );
  expect(await rpc.request("go", {})).toBe("done");
  await until(() => got.some((g) => g[0] === "fake/answered"));
  expect(got.find((g) => g[0] === "fake/answered")[1].error.message).toBe("sync boom");
  expect(await rpc.request("again", {})).toBe("alive");
  rpc.close();
});

test("a throwing onExit does not make exited reject", async () => {
  const rpc = spawn({ on: { die: [{ exit: 0 }] } }, { onExit: () => { throw new Error("x"); } });
  void rpc.request("die", {}).catch(() => {});
  expect(await rpc.exited).toBe(0);
});

test("a reply sent right before exit is not lost; unterminated final line and string ids work", async () => {
  const a = spawn({ on: { q: [{ reply: "last" }, { exit: 0 }] } });
  expect(await a.request("q", {})).toBe("last");
  const b = spawn({ on: { q: [{ raw: '{"id":1,"result":"no-newline"}' }, { exit: 0 }] } });
  expect(await b.request("q", {})).toBe("no-newline");
  const c = spawn({ on: { q: [{ raw: '{"id":"1","result":"str-id"}\n' }] } });
  expect(await c.request("q", {})).toBe("str-id");
  c.close();
});

test("a message with a non-string method is a response, not a request", async () => {
  const rpc = spawn({ on: { q: [{ raw: '{"id":1,"method":null,"result":"ok"}\n' }] } });
  expect(await rpc.request("q", {})).toBe("ok");
  rpc.close();
});

test("close rejects pending at once, stops dispatching, and escalates to SIGKILL", async () => {
  const got: string[] = [];
  const rpc = new StdioRpc({ command: "sh", args: ["-c", "trap '' TERM; while :; do sleep 1; done"], onNotification: (m) => got.push(m) });
  const p = rpc.request("x", {}, 0);
  rpc.close();
  await expect(p).rejects.toThrow("closed");
  expect(rpc.alive).toBe(false);
  await Promise.race([rpc.exited, Bun.sleep(4000).then(() => { throw new Error("not killed"); })]);
}, 6000);

test("request rejects instead of throwing when the child's stdin is gone", async () => {
  const rpc = new StdioRpc({ command: "sh", args: ["-c", "exit 0"] });
  await Bun.sleep(30);
  await expect(rpc.request("x", {}, 200)).rejects.toThrow();
  rpc.notify("n");
});

test("an oversized line is dropped and later messages still arrive", async () => {
  const got: string[] = [];
  const rpc = spawn(
    { on: { q: [{ raw: "a", repeat: 17 * 1024 * 1024 }, { raw: "\n" }, { notify: { method: "after", params: {} } }, { reply: "ok" }] } },
    { onNotification: (m) => got.push(m) },
  );
  expect(await rpc.request("q", {})).toBe("ok");
  expect(got).toContain("after");
  rpc.close();
}, 15000);
