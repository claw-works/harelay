// Fake JSON-RPC stdio server for adapter tests. Usage: bun fake-rpc.ts '<script json>'
// Script: { jsonrpc2?: boolean, on: { [method]: Step[] } }. Each incoming message (request or
// notification) with a matching method runs its Steps in order; a "method#n" key, when present, replaces
// them for the n-th such message (1-based). Steps:
//   { reply: any } | { error: {code, message} }   answer the current request (by its id)
//   { notify: {method, params} }                   send a notification
//   { request: {method, params} }                  ask the client; its answer comes back as the
//                                                  notification fake/answered {method, result|error}
//   { echo: true }                                 notification fake/echo {line}: the raw line received
//   { log: "text" } / { stderr: "text" }           write a non-JSON stdout line / a stderr line
//   { raw: "text", repeat?: n }                    write text (repeated n times) verbatim, no newline added
//   { exit: code }                                 exit the process
//   { sleep: ms }                                  pause before the next step
// Any string "$params.x" (anywhere inside a step) is replaced by the request's params.x (one level),
// "$answer" / "$answer.x" by the client's latest answer message to a { request } step in this run (or its field x),
// "$line" by the raw line received, and "$pid" by this process's pid.
type Step = Record<string, any>;
const script: { jsonrpc2?: boolean; on: Record<string, Step[]> } = JSON.parse(process.argv[2] ?? '{"on":{}}');
const send = (m: object) => process.stdout.write(JSON.stringify(script.jsonrpc2 ? { jsonrpc: "2.0", ...m } : m) + "\n");
const waiting = new Map<number, (m: any) => void>();
let nextId = 1000;
const calls = new Map<string, number>();

type Ctx = { params: any; answer?: any; line: string };
const subst = (v: any, c: Ctx): any =>
  typeof v === "string" && v.startsWith("$params.") ? c.params?.[v.slice(8)]
  : typeof v === "string" && v.startsWith("$answer.") ? c.answer?.[v.slice(8)]
  : v === "$answer" ? c.answer
  : v === "$line" ? c.line
  : v === "$pid" ? String(process.pid)
  : Array.isArray(v) ? v.map((x) => subst(x, c))
  : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, subst(x, c)]))
  : v;

async function run(steps: Step[], m: any, line: string) {
  const ctx: Ctx = { params: m.params, line };
  for (const raw of steps) {
    const s = subst(raw, ctx);
    if ("reply" in s) send({ id: m.id, result: s.reply });
    else if ("error" in s) send({ id: m.id, error: s.error });
    else if ("notify" in s) send(s.notify);
    else if ("echo" in s) send({ method: "fake/echo", params: { line } });
    else if ("raw" in s) process.stdout.write(s.raw.repeat(s.repeat ?? 1));
    else if ("log" in s) process.stdout.write(s.log + "\n");
    else if ("stderr" in s) process.stderr.write(s.stderr + "\n");
    else if ("exit" in s) process.exit(s.exit);
    else if ("sleep" in s) await Bun.sleep(s.sleep);
    else if ("request" in s) {
      const id = nextId++;
      const answer = new Promise<any>((r) => waiting.set(id, r));
      send({ id, ...s.request });
      const a = (ctx.answer = await answer);
      send({ method: "fake/answered", params: { method: s.request.method, ...("error" in a ? { error: a.error } : { result: a.result }) } });
    }
  }
}

const dec = new TextDecoder();
let buf = "";
for await (const chunk of Bun.stdin.stream()) {
  buf += dec.decode(chunk, { stream: true });
  let i: number;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    const m = JSON.parse(line);
    if (m.method === undefined) waiting.get(m.id)?.(m);
    else {
      const n = (calls.get(m.method) ?? 0) + 1;
      calls.set(m.method, n);
      void run(script.on[`${m.method}#${n}`] ?? script.on[m.method] ?? [], m, line);
    }
  }
}
export {};
