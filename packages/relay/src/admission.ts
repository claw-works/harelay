import { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";

const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const digest = (code: string) => createHash("sha256").update(code).digest("hex");
export const CODE_TTL = 30 * 60_000;

/** Shared by the running relay and local administrator commands. */
export class Admission {
  private db: Database;
  constructor(home: string) {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const path = join(home, "admission.sqlite");
    closeSync(openSync(path, "a", 0o600));
    this.db = new Database(path);
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS workers (id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS worker_names (
        id TEXT PRIMARY KEY REFERENCES workers(id) ON DELETE CASCADE, name TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS peers (
        worker TEXT REFERENCES workers(id) ON DELETE CASCADE, client TEXT NOT NULL,
        PRIMARY KEY(worker, client)
      );
      CREATE INDEX IF NOT EXISTS peers_by_client ON peers(client);
      CREATE TABLE IF NOT EXISTS group_routes (
        worker TEXT REFERENCES workers(id) ON DELETE CASCADE, other TEXT NOT NULL, PRIMARY KEY(worker,other)
      );
      CREATE TABLE IF NOT EXISTS codes (
        hash TEXT PRIMARY KEY, expires INTEGER NOT NULL, used_by TEXT REFERENCES workers(id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `);
  }

  createCode(now = Date.now()) {
    const code = Array.from(randomBytes(20), n => alphabet[n & 31]).join("");
    const expires = now + CODE_TTL;
    this.db.run("DELETE FROM codes WHERE expires <= ? AND used_by IS NULL", [now]);
    this.db.run("INSERT INTO codes(hash, expires) VALUES (?, ?)", [digest(code), expires]);
    return { code, expires };
  }

  redeem(code: string, id: string, now = Date.now()) {
    if (typeof code !== "string" || !/^[A-HJ-NP-Z2-9]{20}$/.test(code)) return false;
    const hash = digest(code);
    return this.db.transaction(() => {
      const row = this.db.query<{ expires: number; used_by: string | null }, [string]>(
        "SELECT expires, used_by FROM codes WHERE hash = ?").get(hash);
      if (!row) return false;
      if (row.used_by !== null) return row.used_by === id;
      if (row.expires <= now) return false;
      this.db.run("INSERT OR IGNORE INTO workers VALUES (?)", [id]);
      this.db.run("UPDATE codes SET used_by = ? WHERE hash = ?", [id, hash]);
      return true;
    }).immediate();
  }

  isWorker(id: string) { return !!this.db.query("SELECT 1 FROM workers WHERE id = ?").get(id); }
  isMember(id: string) { return this.isWorker(id) || !!this.db.query("SELECT 1 FROM peers WHERE client = ? LIMIT 1").get(id); }
  linked(a: string, b: string) {
    return !!this.db.query("SELECT 1 FROM peers WHERE (worker = ? AND client = ?) OR (worker = ? AND client = ?)").get(a, b, b, a);
  }
  groupLinked(a: string, b: string) {
    return !!this.db.query("SELECT 1 FROM group_routes a JOIN group_routes b ON b.other=a.worker AND b.worker=a.other WHERE a.worker=? AND a.other=?").get(a,b);
  }
  replaceGroupRoutes(id: string, others: string[]) {
    this.db.transaction(() => {
      this.db.run("DELETE FROM group_routes WHERE worker=?", [id]);
      for (const other of others) this.db.run("INSERT OR IGNORE INTO group_routes VALUES (?,?)", [id,other]);
    }).immediate();
  }
  replacePeers(id: string, peers: string[]) {
    this.db.transaction(() => {
      this.db.run("DELETE FROM peers WHERE worker = ?", [id]);
      for (const client of peers) this.db.run("INSERT OR IGNORE INTO peers VALUES (?, ?)", [id, client]);
    }).immediate();
  }
  setWorkerName(id: string, input: string) {
    // A worker-supplied display name must fit on one terminal line.
    const name = Array.from(input.replace(/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/gu, " ").trim()).slice(0, 80).join("");
    if (name) this.db.run(`INSERT INTO worker_names(id,name) VALUES (?,?)
      ON CONFLICT(id) DO UPDATE SET name=excluded.name WHERE name<>excluded.name`, [id, name]);
  }
  workers() {
    return this.db.query<{ id: string; name: string | null }, []>(
      "SELECT w.id, n.name FROM workers w LEFT JOIN worker_names n ON n.id=w.id ORDER BY w.id").all();
  }
  revoke(id: string) {
    return this.db.transaction(() => {
      const changed = this.db.run("DELETE FROM workers WHERE id = ?", [id]).changes;
      if (changed) {
        this.db.run("DELETE FROM peers WHERE client = ?", [id]);
        this.db.run("DELETE FROM group_routes WHERE other = ?", [id]);
      }
      return changed > 0;
    }).immediate();
  }
  setUrl(url: string) { this.db.run("INSERT OR REPLACE INTO settings VALUES ('url', ?)", [url]); }
  url() { return this.db.query<{ value: string }, []>("SELECT value FROM settings WHERE key = 'url'").get()?.value; }
  close() { this.db.close(); }
}
