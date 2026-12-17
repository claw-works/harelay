import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { signal } from "@preact/signals";
import type { LibraryFile, LibraryKind } from "@harelay/protocol";
import { getNet, run, store } from "../app";
import { DownloadCard, SessionFileCard, useFileUploads } from "./LibraryTransfer";
import { LibraryDirectory } from "./LibraryDirectory";
import { CopyButton } from "./CopyButton";
import { agentReady, type AgentView } from "../lib/store";
import { Dialog } from "./desktop/dialogs/Dialog";
import { openSession } from "./desktop/state";
export { DownloadCard } from "./LibraryTransfer";

export async function openLibrarySource(agent: AgentView, f: LibraryFile, onClose?: () => void) {
  if (!f.sid) return;
  if (f.sourceArchived) {
    if (!confirm("来源会话已归档。恢复并打开这个会话？")) return;
    await getNet().updateSession(agent.id, f.sid, { archived: false });
  }
  const r = await getNet().request(agent.id, { t: "history_open", sid: f.sid });
  if (r.t !== "history_opened") throw Error("找不到来源会话");
  store.ensureSession(agent.id, r.session);
  onClose?.();
  openSession(agent.id, f.sid, true);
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
  const [view, setKind] = useState<LibraryKind | "references" | "directory">();
  const kind = view ?? (project !== undefined ? "output" : agent.libraryFolders ? "directory" : "upload");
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
      if (kind === "directory") return;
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
          {!agent.libraryFolders && online && <div class="sub">更新这台工作机后可管理文件夹和复制路径。</div>}
          <div class="lib-toolbar">
            <select
              aria-label="文件分类"
              value={kind}
              onChange={(e) => setKind(e.currentTarget.value as typeof kind)}
            >
              {agent.libraryFolders && <option value="directory">文件夹</option>}
              <option value="upload">{agent.libraryFolders ? "全部上传" : "资料库"}</option>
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
            {kind === "upload" && (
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
            )}
          </div>
          {kind === "directory" ? (
            <LibraryDirectory agent={agent} onAttach={onAttach && attach} selected={selected} />
          ) : (
            <>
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
                  if (kind === "upload" && online)
                    void uploads.upload(Array.from(e.dataTransfer?.files ?? []));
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
                      {f.path && <CopyButton text={f.path} label="复制原件路径" />}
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
                        <button type="button" class="ghost" onClick={() => run(() => openLibrarySource(agent, f, onClose))}>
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
                                "移除本会话对「" +
                                  f.name +
                                  "」的引用？历史消息会保留，附件将无法从该消息下载。",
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
                              await getNet().request(agent.id, {
                                t: "library_assign",
                                id: f.id,
                                project: id,
                              });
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
        </>
      )}
    </Dialog>
  );
}

export const sessionOutputs = signal<string | null>(null);

export function SessionOutputsDialog({ agentId, sid, onClose }: { agentId: string; sid: string; onClose: () => void }) {
  const online = agentReady(store.agents.value[agentId]);
  const [files, setFiles] = useState<LibraryFile[]>([]);
  const [next, setNext] = useState<number>(),
    [busy, setBusy] = useState(true),
    [error, setError] = useState<{ message: string; before?: number }>();
  const generation = useRef(0);
  const load = async (before?: number) => {
    const n = ++generation.current;
    setBusy(true);
    setError(undefined);
    try {
      const r = await getNet().request(agentId, { t: "library_list", sid, kind: "output", before });
      if (r.t !== "library_page") throw Error("工作机未返回会话产出");
      if (n === generation.current) {
        setFiles((old) => (before !== undefined ? [...old, ...r.files] : r.files));
        setNext(r.next);
      }
    } catch (e) {
      if (n === generation.current) setError({ message: e instanceof Error ? e.message : String(e), before });
    } finally {
      if (n === generation.current) setBusy(false);
    }
  };
  useEffect(() => {
    if (online) void load();
    return () => {
      generation.current++;
    };
  }, [sid, agentId, online]);
  return (
    <Dialog title="会话产出" wide onClose={onClose}
      footer={<button type="button" class="dk-btn ghost" onClick={onClose}>关闭</button>}>
      {!online ? <p role="status">等待工作机连接…</p> : files.map((f) => (
        <SessionFileCard key={f.id} agentId={agentId} file={f} sid={sid} />
      ))}
      {online && busy && <p role="status">正在加载会话产出…</p>}
      {online && !busy && !error && !files.length && <p>这个会话还没有发布文件。</p>}
      {online && error && <div role="alert">{error.message} <button type="button" class="ghost" onClick={() => void load(error.before)}>重试</button></div>}
      {online && !error && next !== undefined && (
        <button type="button" class="ghost" disabled={busy} onClick={() => void load(next)}>
          更多产出
        </button>
      )}
    </Dialog>
  );
}
