import type { Database } from "bun:sqlite";
import { publicKeyOf, type HarnessEvent, type Transfer, type TransferCard, type TransferReceipt } from "@harelay/protocol";
import { HarelayError } from "./errors";

const rank = { pending: 0, queued: 1, running: 2, completed: 3, failed: 3, interrupted: 3 };
const bad = (text: string) => new HarelayError("bad_request", text);
type Row = { spec: string; state: TransferReceipt["state"]; sid: string | null; result: string };
type Direction = "out" | "in";
const receipt = (r: Row): TransferReceipt => ({ state: r.state, ...(r.sid && { sid: r.sid }), ...(r.result && { result: r.result }) });
const short = (v: unknown, max = 128): v is string => typeof v === "string" && !!v.trim() && v.length <= max;

/** Canonical property order makes duplicate deliveries comparable regardless of the wire encoder. */
export function checkTransfer(t: Transfer): Transfer {
  if (!t || typeof t.id !== "string" || !/^[a-f0-9-]{32,40}$/.test(t.id)
    || !short(t.sourceAgent) || !publicKeyOf(t.sourceAgent) || !short(t.targetAgent) || !publicKeyOf(t.targetAgent)
    || t.sourceAgent === t.targetAgent || !short(t.sourceSid) || !short(t.project) || !short(t.harness)
    || (t.existingSid !== undefined && !short(t.existingSid)) || !short(t.title, 80) || !short(t.text, 48000)
    || (t.commit !== undefined && (typeof t.commit !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(t.commit)))) throw bad("无效的任务转交");
  return { id:t.id, sourceAgent:t.sourceAgent, sourceSid:t.sourceSid, targetAgent:t.targetAgent, project:t.project,
    harness:t.harness, existingSid:t.existingSid, title:t.title, text:t.text, commit:t.commit };
}

export class Transfers {
  private active = new Map<string, {id: string; text: string; delta: string}>();
  constructor(private db: Database) {
    db.exec(`CREATE TABLE IF NOT EXISTS transfers(
      id TEXT NOT NULL, direction TEXT NOT NULL, sourceSid TEXT NOT NULL, spec TEXT NOT NULL,
      state TEXT NOT NULL, sid TEXT, result TEXT NOT NULL DEFAULT '', PRIMARY KEY(id,direction));
      CREATE INDEX IF NOT EXISTS transfers_source ON transfers(direction,sourceSid);
      UPDATE transfers SET state='interrupted',result='工作机重启，执行已中断。' WHERE direction='in' AND state='running';`);
    db.run("UPDATE transfers SET state='failed', result='工作机重启，投递状态需要核对。' WHERE direction='in' AND state='queued' AND id IN (SELECT id FROM messages WHERE state='failed')");
  }
  private row(dir: Direction, id: string) {
    return this.db.query<Row,[string,string]>("SELECT spec,state,sid,result FROM transfers WHERE direction=? AND id=?").get(dir,id);
  }
  get(dir: Direction, id: string) {
    const row = this.row(dir,id);
    if (!row) throw new HarelayError("not_found","找不到转交记录");
    return { transfer:JSON.parse(row.spec) as Transfer, receipt:receipt(row) };
  }
  useNewSession(id: string) {
    return this.db.transaction(() => {
      const saved = this.get("out", id);
      if (saved.receipt.state !== "pending" || !saved.transfer.existingSid) return saved;
      if (!saved.transfer.commit) throw bad("转交缺少目标 Git 提交");
      const transfer = { ...saved.transfer, existingSid: undefined };
      this.db.run("UPDATE transfers SET spec=?, result='' WHERE direction='out' AND id=?", [JSON.stringify(transfer), id]);
      return { transfer, receipt: { state: "pending" as const } };
    }).immediate();
  }
  existing(dir: Direction, t: Transfer) {
    const row = this.row(dir,t.id);
    if (!row) return;
    if (row.spec !== JSON.stringify(t)) throw new HarelayError("conflict","转交编号已用于其他任务");
    return receipt(row);
  }
  save(dir: Direction, t: Transfer, sid?: string): TransferReceipt {
    const old = this.existing(dir,t);
    if (old) return old;
    const state = dir === "in" ? "queued" : "pending";
    this.db.run("INSERT INTO transfers(id,direction,sourceSid,spec,state,sid) VALUES(?,?,?,?,?,?)",
      [t.id,dir,t.sourceSid,JSON.stringify(t),state,sid ?? null]);
    return { state, sid };
  }
  list(sid: string, offset: number) {
    if (!Number.isSafeInteger(offset) || offset < 0) throw bad("转交记录页码无效");
    const rows = this.db.query<Row,[string,number]>("SELECT spec,state,sid,result FROM transfers WHERE direction='out' AND sourceSid=? ORDER BY rowid DESC LIMIT 11 OFFSET ?").all(sid,offset);
    const cards: TransferCard[] = rows.slice(0,10).map(r => {
      const {text, ...card} = JSON.parse(r.spec) as Transfer;
      return {...card,...receipt(r)};
    });
    return {cards,more:rows.length > 10};
  }
  note(id: string, next: TransferReceipt) {
    if (next?.state === "pending") {
      if (next.sid !== undefined || !short(next.result, 1000)) throw bad("无效的投递错误");
      this.get("out", id);
      // A late transport failure must never replace an acceptance from another client.
      this.db.run("UPDATE transfers SET result=? WHERE id=? AND direction='out' AND state='pending'", [next.result,id]);
      return;
    }
    if (!next || !Object.hasOwn(rank,next.state) || !short(next.sid)
      || (next.result !== undefined && (typeof next.result !== "string" || next.result.length > 6000))) throw bad("无效的接收回执");
    const old = this.get("out",id);
    if ((old.receipt.sid && old.receipt.sid !== next.sid) || (old.transfer.existingSid && old.transfer.existingSid !== next.sid))
      throw new HarelayError("conflict","回执的目标会话不匹配");
    if (rank[old.receipt.state] >= rank[next.state]) return;
    this.db.run("UPDATE transfers SET state=?,sid=?,result=? WHERE id=? AND direction='out'",[next.state,next.sid,next.result ?? "",id]);
  }
  begin(sid: string,id: string) {
    const changed = this.db.run("UPDATE transfers SET state='running', result='' WHERE id=? AND sid=? AND direction='in' AND state='queued'",[id,sid]).changes;
    if (changed) this.active.set(sid,{id,text:"",delta:""});
  }
  queueFailed(id: string, reason: string) {
    this.db.run("UPDATE transfers SET state='failed',result=? WHERE id=? AND direction='in' AND state='queued'",[reason.slice(0,6000),id]);
  }
  archive(sid: string) {
    this.db.run("UPDATE transfers SET state='interrupted',result='接手会话已归档。' WHERE direction='in' AND sid=? AND state IN ('queued','running')",[sid]);
    this.active.delete(sid);
  }
  record(sid: string, e: HarnessEvent) {
    const turn = this.active.get(sid);
    if (!turn) return;
    if (e.k === "text_delta") turn.delta = (turn.delta + e.text).slice(-6000);
    if (e.k === "text") { turn.text = (turn.text + "\n" + e.text).trim().slice(-6000); turn.delta = ""; }
    if (e.k !== "turn_end" && !(e.k === "session_state" && e.state === "dead")) return;
    const state = e.k === "turn_end" ? e.status : "failed";
    const result = [turn.text,turn.delta,e.k === "turn_end" ? e.error : "工具进程已退出"].filter(Boolean).join("\n").slice(-6000);
    this.db.run("UPDATE transfers SET state=?,result=? WHERE direction='in' AND id=?",[state,result,turn.id]);
    this.active.delete(sid);
  }
}
