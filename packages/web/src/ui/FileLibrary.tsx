import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import type { LibraryFile, LibraryKind } from "@harelay/protocol";
import { getNet, run, store } from "../app";
import { downloadFile, fileSize, uploadFile, type FileRef } from "../lib/file-library";
import { agentReady, type AgentView } from "../lib/store";
import { Dialog } from "./desktop/dialogs/Dialog";
import { openSession } from "./desktop/state";
import { Icon } from "./desktop/icons";

export function useFileUploads(agent: AgentView | undefined, done: (f: LibraryFile) => void) {
  const [note, setNote] = useState(""),
    [busy, setBusy] = useState(false),
    [failed, setFailed] = useState<File[]>([]);
  const active = useRef(false);
  const pending = useRef<File[]>([]);
  async function upload(batch: File[]) {
    if (!agent?.libraryLimit || !batch.length) return;
    pending.current.push(...batch);
    if (active.current) return;
    active.current = true;
    setBusy(true);
    const errors: File[] = [];
    let lastError = "";
    setFailed([]);
    try {
      while (pending.current.length) {
        const file = pending.current.shift()!;
        try {
          done(await uploadFile(getNet(), agent.id, agent.libraryLimit, file, setNote));
        } catch (e) {
          errors.push(file);
          lastError = file.name + " · " + (e instanceof Error ? e.message : String(e));
        }
      }
    } finally {
      setFailed(errors);
      setNote(lastError);
      active.current = false;
      setBusy(false);
    }
  }
  return { upload, busy, note, retry: failed.length ? () => upload(failed) : undefined };
}
export function DownloadCard({
  agentId,
  file,
  sid,
}: {
  agentId: string;
  file: FileRef & { hash?: string };
  sid?: string;
}) {
  const [busy, setBusy] = useState(false);
  return (
    <button
      class="ghost library-download"
      type="button"
      disabled={busy}
      aria-label={"下载 " + file.name}
      onClick={async () => {
        setBusy(true);
        try {
          await run(() => downloadFile(getNet(), agentId, file, sid, file.hash));
        } finally {
          setBusy(false);
        }
      }}
    >
      <Icon name="file" />
      <span>{file.name}</span>
      <small>{busy ? "下载中…" : fileSize(file.size)}</small>
    </button>
  );
}
export function LibraryDialog({
  agent,
  project,
  sid,
  onAttach,
  onClose,
}: {
  agent: AgentView;
  project?: string;
  sid?: string;
  onAttach?: (f: LibraryFile) => void;
  onClose: () => void;
}) {
  const [kind, setKind] = useState<LibraryKind | "references">(project !== undefined ? "output" : "upload");
  const [filter, setFilter] = useState(project ?? "*"),
    [files, setFiles] = useState<LibraryFile[]>([]);
  const [next, setNext] = useState<number>(),
    [busy, setBusy] = useState(true),
    [error, setError] = useState("");
  const [selected, setSelected] = useState<string[]>([]),
    [assign, setAssign] = useState("");
  const generation = useRef(0),
    picker = useRef<HTMLInputElement>(null);
  const online = agentReady(agent);
  const load = useCallback(
    async (before?: number) => {
      const n = ++generation.current;
      setBusy(true);
      setError("");
      if (before === undefined) {
        setFiles([]);
        setNext(undefined);
      }
      try {
        const r = await getNet().request(agent.id, {
          t: "library_list",
          kind,
          ...(kind === "references" && { sid }),
          ...(kind === "output" && filter !== "*" && { project: filter || null }),
          before,
        });
        if (r.t !== "library_page") throw Error("工作机未返回文件列表");
        if (n === generation.current) {
          setFiles((prev) => (before ? [...prev, ...r.files] : r.files));
          setNext(r.next);
        }
      } catch (e) {
        if (n === generation.current) setError(e instanceof Error ? e.message : String(e));
      } finally {
        if (n === generation.current) setBusy(false);
      }
    },
    [agent.id, kind, filter, sid],
  );
  useEffect(() => {
    if (online && agent.libraryLimit) void load();
    return () => {
      generation.current++;
    };
  }, [load, online, agent.libraryLimit]);
  const attach = (f: LibraryFile) => {
    onAttach?.(f);
    setSelected((prev) => [...prev, f.id]);
  };
  const uploads = useFileUploads(agent, (f) => {
    if (onAttach) attach(f);
    void load();
  });
  const source = async (f: LibraryFile) => {
    if (!f.sid) return;
    if (f.sourceArchived) {
      if (!confirm("来源会话已归档。恢复并打开这个会话？")) return;
      await getNet().updateSession(agent.id, f.sid, { archived: false });
    }
    const r = await getNet().request(agent.id, { t: "history_open", sid: f.sid });
    if (r.t !== "history_opened") throw Error("找不到来源会话");
    store.ensureSession(agent.id, r.session);
    onClose();
    openSession(agent.id, f.sid, true);
  };
  return (
    <Dialog
      title={(onAttach ? "添加附件" : project ? "项目产出" : "工作机文件库") + " · " + agent.name}
      wide
      onClose={onClose}
      footer={
        <button class="dk-btn" type="button" onClick={onClose}>
          {onAttach ? "完成" : "关闭"}
        </button>
      }
    >
      {!agent.libraryLimit ? (
        <div class="empty">更新工作机后可使用文件库。</div>
      ) : (
        <>
          <div class="lib-toolbar">
            <select
              aria-label="文件分类"
              value={kind}
              onChange={(e) => setKind(e.currentTarget.value as typeof kind)}
            >
              <option value="upload">资料库</option>
              <option value="output">项目产出</option>
              {sid && <option value="references">本会话引用</option>}
            </select>
            {kind === "output" ? (
              <select aria-label="筛选项目" value={filter} onChange={(e) => setFilter(e.currentTarget.value)}>
                <option value="*">全部项目</option>
                <option value="">未归档产出</option>
                {agent.projects.map((p) => (
                  <option value={p.id} key={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            ) : (
              kind === "upload" && (
                <button
                  type="button"
                  class="dk-btn"
                  disabled={!online || uploads.busy}
                  onClick={() => picker.current?.click()}
                >
                  上传文件
                </button>
              )
            )}
            <input
              hidden
              multiple
              type="file"
              ref={picker}
              aria-label="选择上传文件"
              onChange={(e) => {
                const fs = Array.from(e.currentTarget.files ?? []);
                e.currentTarget.value = "";
                void uploads.upload(fs);
              }}
            />
          </div>
          {uploads.note && (
            <div role="status">
              {uploads.note}{" "}
              {uploads.retry && (
                <button type="button" class="ghost" onClick={uploads.retry}>
                  重试上传
                </button>
              )}
            </div>
          )}
          {!online ? (
            <div class="sub">工作机离线</div>
          ) : error ? (
            <div role="alert">
              {error}{" "}
              <button type="button" class="ghost" onClick={() => load()}>
                重试
              </button>
            </div>
          ) : null}
          <div
            class="lib-list"
            onDragOver={(e) => {
              if (kind === "upload") e.preventDefault();
            }}
            onDrop={(e) => {
              e.preventDefault();
              if (kind === "upload" && online) void uploads.upload(Array.from(e.dataTransfer?.files ?? []));
            }}
          >
            {!files.length && online && !error && (
              <div class="empty">
                {busy ? "正在加载…" : kind === "upload" ? "暂无资料，可选择或拖入文件" : "暂无文件"}
              </div>
            )}
            {files.map((f) => (
              <div key={f.id} class="lib-row">
                <DownloadCard agentId={agent.id} file={f} sid={kind === "references" ? sid : undefined} />
                <div class="sub">
                  {f.project
                    ? (agent.projects.find((p) => p.id === f.project)?.name ?? "已移除项目") + " · "
                    : f.kind === "output"
                      ? "未归档 · "
                      : ""}
                  v{f.version} · {new Date(f.created).toLocaleString()}
                </div>
                <div class="lib-actions">
                  {onAttach && (
                    <button
                      type="button"
                      class="ghost"
                      disabled={selected.includes(f.id)}
                      onClick={() => attach(f)}
                    >
                      {selected.includes(f.id) ? "已添加" : "引用"}
                    </button>
                  )}
                  {f.sid && (
                    <button type="button" class="ghost" onClick={() => run(() => source(f))}>
                      {f.task ? "来源任务" : "来源会话"} · {f.sourceTitle || f.sid.slice(0, 8)}
                    </button>
                  )}
                  {sid && kind === "references" && (
                    <button
                      type="button"
                      class="ghost"
                      onClick={() => {
                        if (
                          confirm(
                            "移除本会话对「" + f.name + "」的引用？历史消息会保留，附件将无法从该消息下载。",
                          )
                        )
                          void run(async () => {
                            await getNet().request(agent.id, { t: "library_detach", id: f.id, sid });
                            await load();
                          });
                      }}
                    >
                      移除引用
                    </button>
                  )}
                  {!onAttach && f.kind === "output" && agent.projects.length > 0 && (
                    <button
                      type="button"
                      class="ghost"
                      onClick={() => setAssign(assign === f.id ? "" : f.id)}
                    >
                      归入项目
                    </button>
                  )}
                  {assign === f.id && (
                    <select
                      aria-label="选择归入项目"
                      value=""
                      onChange={(e) => {
                        const id = e.currentTarget.value;
                        void run(async () => {
                          await getNet().request(agent.id, { t: "library_assign", id: f.id, project: id });
                          setAssign("");
                          await load();
                        });
                      }}
                    >
                      <option value="" disabled>
                        选择项目
                      </option>
                      {agent.projects.map((p) => (
                        <option value={p.id}>{p.name}</option>
                      ))}
                    </select>
                  )}
                  {!onAttach && (
                    <button
                      type="button"
                      class="ghost"
                      onClick={() => {
                        if (confirm("从文件库移除「" + f.name + "」？已有会话引用会保留。"))
                          void run(async () => {
                            await getNet().request(agent.id, { t: "library_remove", id: f.id });
                            await load();
                          });
                      }}
                    >
                      移除
                    </button>
                  )}
                </div>
              </div>
            ))}
            {next !== undefined && (
              <button type="button" class="ghost" disabled={busy} onClick={() => load(next)}>
                更多文件
              </button>
            )}
          </div>
        </>
      )}
    </Dialog>
  );
}

export function SessionOutputs({ agentId, sid, refresh }: { agentId: string; sid: string; refresh: string }) {
  const a = store.agents.value[agentId];
  const online = agentReady(a);
  const [files, setFiles] = useState<LibraryFile[]>([]);
  const [next, setNext] = useState<number>(),
    [busy, setBusy] = useState(false);
  const generation = useRef(0);
  const load = async (before?: number) => {
    const n = ++generation.current;
    setBusy(true);
    try {
      const r = await getNet().request(agentId, { t: "library_list", sid, kind: "output", before });
      if (n === generation.current && r.t === "library_page") {
        setFiles((old) => (before ? [...old, ...r.files] : r.files));
        setNext(r.next);
      }
    } finally {
      if (n === generation.current) setBusy(false);
    }
  };
  useEffect(() => {
    if (online && a?.libraryLimit) void load().catch(() => {});
    return () => {
      generation.current++;
    };
  }, [sid, agentId, online, a?.libraryLimit, refresh]);
  if (!files.length) return null;
  return (
    <details class="lib-outputs" open>
      <summary>会话产出</summary>
      {files.map((f) => (
        <DownloadCard key={f.id} agentId={agentId} file={f} sid={sid} />
      ))}
      {next !== undefined && (
        <button class="ghost" disabled={busy} onClick={() => run(() => load(next))}>
          更多产出
        </button>
      )}
    </details>
  );
}
