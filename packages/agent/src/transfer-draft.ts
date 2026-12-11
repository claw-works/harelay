import { deviceIdOf, type TransferDraft } from "@harelay/protocol";
import { HarelayError } from "./errors";
import { loadConfig, loadIdentity, openPrivateDatabase } from "./store";
import { commitAt } from "./workspace";

function openDrafts(home: string) {
  const db = openPrivateDatabase(home, "queue.sqlite");
  db.exec("CREATE TABLE IF NOT EXISTS transfer_drafts(id TEXT PRIMARY KEY, sid TEXT NOT NULL, draft TEXT NOT NULL)");
  return db;
}
export function getTransferDraft(home: string, sid: string, id: string): TransferDraft {
  const db = openDrafts(home);
  try {
    const row = db
      .query<{ draft: string }, [string, string]>("SELECT draft FROM transfer_drafts WHERE id=? AND sid=?")
      .get(id, sid);
    if (!row) throw new HarelayError("not_found", "找不到此会话的转交草稿");
    return JSON.parse(row.draft);
  } finally {
    db.close();
  }
}
export async function prepareTransfer(
  home: string,
  sid: string,
  cwd: string | undefined,
  args: Record<string, unknown>,
) {
  const field = (key: string, max: number) => {
    const val = args[key];
    if (typeof val !== "string" || !val.trim() || val.length > max)
      throw new HarelayError("bad_request", key + " 无效");
    return val.trim();
  };
  const commit = args.commit === undefined ? (cwd && (await commitAt(cwd))) || undefined : field("commit", 64);
  if (commit && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit))
    throw new HarelayError("bad_request", "请输入完整 Git commit");
  const draft: TransferDraft = {
    id: crypto.randomUUID(),
    target: field("target", 128),
    project: field("project", 128),
    title: field("title", 80),
    text: field("text", 48000),
    commit,
  };
  const identity = loadIdentity(home);
  if (!identity) throw new HarelayError("not_found", "工作机尚未初始化");
  const url = new URL(loadConfig(home).relay);
  url.protocol = url.protocol === "wss:" ? "https:" : "http:";
  url.pathname = "/s/" + deviceIdOf(identity) + "/" + encodeURIComponent(sid);
  url.search = "";
  url.hash = "transfer=" + draft.id;
  const db = openDrafts(home);
  try {
    db.run("INSERT INTO transfer_drafts VALUES(?,?,?)", [draft.id, sid, JSON.stringify(draft)]);
  } finally {
    db.close();
  }
  return { status: "awaiting_delivery", id: draft.id, url: url.href };
}
