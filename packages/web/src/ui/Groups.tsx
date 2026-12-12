import type { GroupEntry, GroupKind, GroupPost, GroupResponse, GroupState } from "@harelay/protocol";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { getGroupMail, getNet, store } from "../app";
import { getGroupFile, MAX_GROUP_FILE, waitingPosts } from "../lib/group-mail";
import { agentReady, type AgentView } from "../lib/store";
import { navigate } from "../router";
import { Markdown } from "../lib/markdown";
import { WorkspaceSection } from "./Section";
import { Bar, Banner, Link } from "./parts";
import { GroupMembers, roomPath } from "./GroupMembers";
import { useViewportFrame } from "./useViewportFrame";
import { useAction } from "./desktop/dialogs/Dialog";
import { openSession, wide } from "./desktop/state";

type Page = Extract<GroupResponse, { t: "group_page" }>;
const kinds: Record<GroupKind, string> = {
  message: "消息",
  task: "任务",
  reply: "回复",
  note: "笔记",
  decision: "决定",
  question: "待决定",
};
const states: Record<GroupState, string> = {
  queued: "待接手",
  running: "执行中",
  stopping: "等待工作机停止",
  completed: "已完成",
  interrupted: "已中断",
  failed: "失败",
  open: "待你决定",
};
export function GroupSection({ agents, query }: { agents: AgentView[]; query: string }) {
  const capable = agents.filter((a) => a.groupsEnabled || a.groups?.length);
  if (!capable.length) return null;
  const rooms = capable.flatMap((a) =>
    (a.groups ?? []).filter((g) => g.name.toLowerCase().includes(query.toLowerCase())).map((g) => ({ a, g })),
  );
  return (
    <WorkspaceSection
      name="groups"
      query={query}
      count={rooms.length}
      addLabel="新建群"
      onAdd={() => navigate("/groups/new/" + capable[0].id)}
    >
      {rooms.map(({ a, g }) => (
        <Link class="dk-row" href={roomPath(a.id, g.id)}>
          <span class="name">{g.name}</span>
          <small>{g.pending ? g.pending + " 项待决定" : a.name}</small>
        </Link>
      ))}
      {!rooms.length && <div class="dk-hint">{query ? "没有匹配的群" : "暂无群"}</div>}
    </WorkspaceSection>
  );
}
const cacheKey = "harelay.group-pages.v1";
function cache(key: string, page?: Page): Page | undefined {
  try {
    const list = JSON.parse(localStorage.getItem(cacheKey) || "[]") as [string, Page][];
    if (!page) return list.find(([k]) => k === key)?.[1];
    localStorage.setItem(cacheKey, JSON.stringify([[key, page], ...list.filter(([k]) => k !== key).slice(0, 5)]));
  } catch {
    /* optional browser cache */
  }
}
export function GroupPage({ host, group }: { host: string; group: string }) {
  const a = store.agents.value[host],
    online = agentReady(a);
  const key = [getNet().deviceId, host, a?.pairedAt, group].join("/");
  const [page, setPage] = useState<Page | undefined>(() => a && cache(key));
  const [readError, setReadError] = useState(""),
    [before, setBefore] = useState<number>(),
    [query, setQuery] = useState(""),
    [search, setSearch] = useState("");
  const [refresh, setRefresh] = useState(0),
    [text, setText] = useState(""),
    [kind, setKind] = useState<"message" | "task" | "decision" | "note">("message");
  const [target, setTarget] = useState(""),
    [question, setQuestion] = useState<GroupEntry>(),
    [file, setFile] = useState<File>();
  const { busy, err, go } = useAction();
  const input = useRef<HTMLTextAreaElement>(null),
    upload = useRef<HTMLInputElement>(null);
  const frame = useViewportFrame(),
    thread = useRef<HTMLElement>(null),
    follow = useRef(true);
  const lastSeq = page?.entries.at(-1)?.seq;
  useLayoutEffect(() => {
    const el = thread.current;
    if (!el || !page) return;
    if (before && lastSeq === before - 1) el.scrollTop = el.scrollHeight;
    else if (!before && !search && follow.current) el.scrollTop = el.scrollHeight;
  }, [lastSeq, before, search]);
  const rev = a?.groups?.find((g) => g.id === group)?.revision;
  useEffect(() => {
    if (!online) return;
    let live = true;
    void getNet()
      .request(host, { t: "group_read", group, before, search })
      .then((r) => {
        if (!live || r.t !== "group_page") return;
        setPage(r);
        setReadError("");
        if (!before && !search) cache(key, r);
      })
      .catch((e) => {
        if (live) setReadError(String(e));
      });
    return () => {
      live = false;
    };
  }, [online, rev, before, search, refresh, key]);
  const draftKey = "harelay.group-draft." + key;
  useEffect(() => {
    try {
      setText(localStorage.getItem(draftKey) || "");
    } catch {}
  }, [draftKey]);
  const update = (v: string) => {
    setText(v);
    try {
      if (v) localStorage.setItem(draftKey, v);
      else localStorage.removeItem(draftKey);
    } catch {}
  };
  const send = async () => {
    if (!page || (!text.trim() && !file)) return;
    const post: GroupPost = {
      id: crypto.randomUUID(),
      kind: question ? "decision" : kind,
      text: text.trim() || file!.name,
    };
    if (question) post.parent = question.id;
    else if (kind === "message" || kind === "task") {
      const mention = page.info.members.filter(
        (m) =>
          post.text.startsWith("@" + m.name + " ") ||
          post.text.startsWith("@" + m.name + "，") ||
          post.text.startsWith("@" + m.name + "\n"),
      );
      if (mention.length > 1 && !target) throw Error("群里有同名 Bot，请选择接收成员");
      post.target = target || mention[0]?.id || page.info.lead;
    }
    follow.current = true;
    await getGroupMail().send(host, group, post, file);
    update("");
    setQuestion(undefined);
    setFile(undefined);
    if (upload.current) upload.current.value = "";
    setBefore(undefined);
    setSearch("");
    setQuery("");
  };
  const resolve = (e: GroupEntry) => {
    setQuestion(e);
    input.current?.focus();
  };
  const memberName = (id: string) => page?.info.members.find((m) => m.id === id)?.name ?? "已离群的 Bot";
  const permission = (e: GroupEntry, permit: "allow" | "deny") =>
    void go(async () => {
      const text = permit === "allow" ? "允许本次工具调用" : "拒绝本次工具调用";
      await getNet().request(host, {
        t: "group_post",
        group,
        post: { id: crypto.randomUUID(), kind: "decision", parent: e.id, text, permit },
      });
      setRefresh((n) => n + 1);
    });
  const openRun = (e: GroupEntry) =>
    void go(async () => {
      const worker = page?.info.members.find((m) => m.id === e.target)?.worker;
      if (!worker || !e.sid) return;
      const r = await getNet().request(worker, { t: "history_open", sid: e.sid });
      if (r.t !== "history_opened") throw Error("无法打开成员会话");
      store.ensureSession(worker, r.session);
      if (wide.value) navigate("/");
      openSession(worker, e.sid, true);
    });
  const queued = waitingPosts.value.filter((p) => p.host === host && p.group === group);
  const title = page?.info.name || a?.groups?.find((g) => g.id === group)?.name || "群";
  return (
    <div class="group-page" ref={frame}>
      <Bar title={title} back="/">
        <span class="sub">{a?.name}</span>
      </Bar>
      <Banner />
      {!a ? (
        <p class="empty">请先配对这个群的托管工作机。</p>
      ) : (
        <>
          {readError && (
            <div role="alert">
              {readError}{" "}
              <button class="ghost" onClick={() => setRefresh((x) => x + 1)}>
                重试
              </button>
            </div>
          )}
          {!online && <div class="notice">托管机离线，消息将在重新连接后发送。</div>}
          {!page ? (
            <div class="empty" role="status">
              {online ? "正在读取群记录…" : "等待托管工作机上线…"}
            </div>
          ) : (
            <main class="group-layout">
              <aside class="group-side">
                <h2>群进度</h2>
                {page.open.length === 0 && <p class="sub">暂无进行中的事项</p>}
                {page.open.map((e) => (
                  <div class="group-item" key={e.id}>
                    <small>
                      {e.state && states[e.state]} · {memberName(e.target || e.author)}
                    </small>
                    <p>{e.text}</p>
                    {e.kind === "question" && (
                      <button
                        class="ghost"
                        onClick={() => {
                          if (e.permission) {
                            setSearch("");
                            setQuery("");
                            setBefore(e.seq + 1);
                          } else resolve(e);
                        }}
                      >
                        {e.permission ? "查看工具审批" : "答复"}
                      </button>
                    )}
                    {(e.state === "running" || e.state === "queued") && (
                      <button
                        class="ghost"
                        disabled={!online || busy}
                        onClick={() =>
                          void go(async () => {
                            await getNet().request(host, { t: "group_cancel", group, job: e.id });
                            setRefresh((v) => v + 1);
                          })
                        }
                      >
                        停止任务
                      </button>
                    )}
                    {e.sid && (
                      <button class="ghost" onClick={() => openRun(e)}>
                        成员会话
                      </button>
                    )}
                  </div>
                ))}
                <GroupMembers host={a} info={page.info} />
              </aside>
              <section
                class="group-thread"
                aria-label="群记录"
                ref={thread}
                onScroll={(e) => {
                  const el = e.currentTarget;
                  follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 64;
                }}
              >
                <form
                  class="group-search"
                  onSubmit={(e) => {
                    e.preventDefault();
                    setBefore(undefined);
                    setSearch(query.trim());
                  }}
                >
                  <input
                    type="search"
                    aria-label="搜索群记录"
                    placeholder="搜索消息、笔记或决定"
                    value={query}
                    maxLength={200}
                    onInput={(e) => setQuery(e.currentTarget.value)}
                  />
                  <button class="ghost">搜索</button>
                  {(search || before) && (
                    <button
                      class="ghost"
                      type="button"
                      onClick={() => {
                        setSearch("");
                        setQuery("");
                        setBefore(undefined);
                      }}
                    >
                      回到最新
                    </button>
                  )}
                </form>
                {page.more && (
                  <button class="ghost" onClick={() => setBefore(page.entries[0].seq)}>
                    更早记录
                  </button>
                )}
                {!page.entries.length && (
                  <p class="empty">{search ? "没有找到相关记录" : "给群里的对接 Bot 发第一条消息。"}</p>
                )}
                {page.entries.map((e) => (
                  <article key={e.id} class="group-entry">
                    <header>
                      <strong>{e.author === "human" ? "操作者" : e.authorName || memberName(e.author)}</strong>
                      <span>
                        {kinds[e.kind]}
                        {e.target ? " · @" + memberName(e.target) : ""}
                        {e.state ? " · " + states[e.state] : ""}
                      </span>
                      <small>
                        #{e.seq} · {new Date(e.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
                      </small>
                    </header>
                    {Boolean(e.sourceSeq) && (
                      <button
                        class="ghost"
                        onClick={() => {
                          setQuery("");
                          setSearch("");
                          setBefore(e.sourceSeq! + 1);
                        }}
                      >
                        来源 #{e.sourceSeq}
                      </button>
                    )}
                    {e.permission ? <pre class="group-permission">{e.text}</pre> : <Markdown text={e.text} />}
                    {e.file && (
                      <button
                        class="ghost"
                        disabled={!online || busy}
                        onClick={() => void go(() => getGroupFile(getNet(), host, group, e.file!))}
                      >
                        下载 {e.file.name}
                      </button>
                    )}
                    {Boolean(e.permission) && e.state === "open" ? (
                      <div class="group-actions">
                        <button class="dk-btn" disabled={!online || busy} onClick={() => permission(e, "allow")}>
                          允许一次
                        </button>
                        <button class="ghost" disabled={!online || busy} onClick={() => permission(e, "deny")}>
                          拒绝
                        </button>
                      </div>
                    ) : (
                      e.kind === "question" &&
                      e.state === "open" && (
                        <button class="ghost" onClick={() => resolve(e)}>
                          答复
                        </button>
                      )
                    )}
                    {e.sid && (
                      <button class="ghost" onClick={() => openRun(e)}>
                        成员会话
                      </button>
                    )}
                  </article>
                ))}
                {queued.map((p) => (
                  <div class="group-item" key={p.id}>
                    <small>{p.error ? "发送失败" : "待发送"}</small>
                    <p>{p.post.text}</p>
                    {p.error && (
                      <>
                        <p role="alert">{p.error}</p>
                        <button class="ghost" onClick={() => void go(() => getGroupMail().retry(p.id))}>
                          重试发送
                        </button>
                        <button class="ghost" onClick={() => void go(() => getGroupMail().discard(p.id))}>
                          移除
                        </button>
                      </>
                    )}
                  </div>
                ))}
              </section>
              <form
                class="group-compose"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!busy) void go(send);
                }}
              >
                {question ? (
                  <div>
                    答复：{question.text.slice(0, 100)}{" "}
                    <button type="button" class="ghost" onClick={() => setQuestion(undefined)}>
                      取消答复
                    </button>
                  </div>
                ) : (
                  <div class="group-actions">
                    <select
                      aria-label="发言类型"
                      value={kind}
                      onChange={(e) => setKind(e.currentTarget.value as typeof kind)}
                    >
                      <option value="message">发消息</option>
                      <option value="task">交任务</option>
                      <option value="note">记笔记</option>
                      <option value="decision">记决定</option>
                    </select>
                    {(kind === "task" || kind === "message") && (
                      <select aria-label="接收成员" value={target} onChange={(e) => setTarget(e.currentTarget.value)}>
                        <option value="">@对接 Bot · {memberName(page.info.lead)}</option>
                        {page.info.members.map((m) => (
                          <option value={m.id}>@{m.name}</option>
                        ))}
                      </select>
                    )}
                    <button class="ghost" type="button" onClick={() => upload.current?.click()}>
                      附件
                    </button>
                    <input
                      type="file"
                      hidden
                      ref={upload}
                      onChange={(e) => {
                        const f = e.currentTarget.files?.[0];
                        if (f && (!f.size || f.size > MAX_GROUP_FILE)) {
                          void go(async () => {
                            throw Error("附件须在 2 MiB 以内");
                          });
                          return;
                        }
                        setFile(f);
                      }}
                    />
                  </div>
                )}
                {file && (
                  <button
                    type="button"
                    class="ghost"
                    onClick={() => {
                      setFile(undefined);
                      if (upload.current) upload.current.value = "";
                    }}
                  >
                    {file.name} ×
                  </button>
                )}
                <div class="group-actions">
                  <textarea
                    ref={input}
                    rows={2}
                    maxLength={6000}
                    aria-label="群消息"
                    value={text}
                    onInput={(e) => update(e.currentTarget.value)}
                  />
                  <button class="dk-btn" disabled={busy || (!text.trim() && !file)}>
                    {online ? "发送" : "加入待发"}
                  </button>
                </div>
                {err && <p role="alert">{err}</p>}
              </form>
            </main>
          )}
        </>
      )}
    </div>
  );
}
