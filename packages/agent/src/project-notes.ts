import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { openPrivateDatabase } from "./store";

export const projectNoteTools: Tool[] = [
  [
    "project_note",
    "Save a concise fact for sessions working on this registered project on this worker. Include its source. Project notes stay on this worker.",
  ],
  [
    "project_search",
    "Search this project's local notes by literal text. Each match includes the session that recorded it.",
  ],
].map(([name, description]) => ({
  name,
  description,
  inputSchema: {
    type: "object",
    properties: { text: { type: "string" } },
    required: ["text"],
    additionalProperties: false,
  },
}));

export class ProjectNotebook {
  private db;
  constructor(home: string) {
    this.db = openPrivateDatabase(home, "project-notes.sqlite");
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS notes(id INTEGER PRIMARY KEY, project TEXT NOT NULL, session TEXT NOT NULL,
        at INTEGER NOT NULL,text TEXT NOT NULL, UNIQUE(project,session,text));
      CREATE INDEX IF NOT EXISTS by_project ON notes(project,id)`);
  }
  use(project: string, sid: string, name: string, value: unknown) {
    const search = name === "project_search";
    if (!search && name !== "project_note") throw Error("未知的项目笔记工具");
    if (typeof value !== "string" || !value.trim() || value.length > (search ? 200 : 4000))
      throw Error("笔记或搜索词为空或过长");
    const text = value.trim();
    if (search)
      return this.db
        .query(
          "SELECT id,session,at,text FROM notes WHERE project=? AND instr(lower(text),lower(?))>0 ORDER BY id DESC LIMIT 12",
        )
        .all(project, text);
    this.db.run("INSERT OR IGNORE INTO notes(project,session,at,text) VALUES(?,?,?,?)", [
      project,
      sid,
      Date.now(),
      text,
    ]);
    return this.db
      .query("SELECT id,session,at FROM notes WHERE project=? AND session=? AND text=?")
      .get(project, sid, text);
  }
  close() {
    this.db.close();
  }
}
