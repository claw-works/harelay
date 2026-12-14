import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import type { LibraryEntry, LibraryFile, LibraryOperation } from "@harelay/protocol";
import { getNet } from "../app";
import { agentReady, type AgentView } from "../lib/store";
import { CopyButton } from "./CopyButton";
import { DownloadCard, useFileUploads } from "./LibraryTransfer";
import { useAction } from "./desktop/dialogs/Dialog";
import { Icon } from "./desktop/icons";

type Moving = { folder: string; entry: LibraryEntry };
const child = (parent: string, name: string) => (parent ? parent + "/" + name : name);

export function LibraryDirectory({
  agent,
  onAttach,
  selected,
}: {
  agent: AgentView;
  onAttach?: (f: LibraryFile) => void;
  selected: string[];
}) {
  const [folder, setFolder] = useState("");
  const [path, setPath] = useState("");
  const [entries, setEntries] = useState<LibraryEntry[]>([]);
  const [next, setNext] = useState<string>();
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [moving, setMoving] = useState<Moving>();
  const [edit, setEdit] = useState<{ previous?: string; name: string }>();
  const generation = useRef(0),
    picker = useRef<HTMLInputElement>(null);
  const action = useAction();
  const online = agentReady(agent);
  const load = useCallback(
    async (after?: string) => {
      const n = ++generation.current;
      setLoading(true);
      setLoadError("");
      if (!after) {
        setPath("");
        setEntries([]);
        setNext(undefined);
      }
      try {
        const res = await getNet().request(agent.id, { t: "library_browse", folder, after });
        if (res.t !== "library_directory") throw Error("工作机未返回文件夹");
        if (generation.current === n) {
          setPath(res.path);
          setNext(res.next);
          setEntries((list) => (after ? [...list, ...res.entries] : res.entries));
        }
      } catch (e) {
        if (generation.current === n) setLoadError(e instanceof Error ? e.message : String(e));
      } finally {
        if (generation.current === n) setLoading(false);
      }
    },
    [agent.id, folder],
  );
  useEffect(() => {
    if (online) void load();
    return () => {
      generation.current++;
    };
  }, [load, online]);
  const uploads = useFileUploads(
    agent,
    (f) => {
      onAttach?.(f);
      void load();
    },
    folder,
  );
  const locked = uploads.busy || action.busy;
  const disabled = !online || locked || !path;
  const navigate = (to: string) => {
    setEdit(undefined);
    action.setErr("");
    setFolder(to);
  };
  const manage = (operation: LibraryOperation) =>
    action.go(async () => {
      const res = await getNet().request(agent.id, { t: "library_manage", operation });
      if (res.t !== "ok") throw Error("工作机未确认修改");
      setEdit(undefined);
      setMoving(undefined);
      await load();
    });
  const saveName = () => {
    if (!edit?.name.trim()) return;
    void manage(
      edit.previous
        ? {
            action: "move_folder",
            folder: child(folder, edit.previous),
            parent: folder,
            name: edit.name.trim(),
          }
        : { action: "mkdir", folder, name: edit.name.trim() },
    );
  };
  const source = moving && child(moving.folder, moving.entry.name);
  const canMoveHere =
    moving &&
    folder !== moving.folder &&
    (moving.entry.type === "file" || (folder !== source && !folder.startsWith(source + "/")));
  const parts = folder ? folder.split("/") : [];
  return (
    <div
      class="library-directory"
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault();
        if (online && path && !action.busy) void uploads.upload(Array.from(e.dataTransfer?.files ?? []));
      }}
    >
      <nav class="library-crumbs" aria-label="文件夹位置">
        <button type="button" class="ghost" disabled={locked || !folder} onClick={() => navigate("")}>
          根目录
        </button>
        {parts.map((name, i) => (
          <span key={i}>
            {" "}
            /{" "}
            <button
              type="button"
              class="ghost"
              disabled={locked || i === parts.length - 1}
              onClick={() => navigate(parts.slice(0, i + 1).join("/"))}
            >
              {name}
            </button>
          </span>
        ))}
      </nav>
      <div class="lib-toolbar">
        <button type="button" class="dk-btn" disabled={disabled} onClick={() => picker.current?.click()}>
          上传文件
        </button>
        <input
          ref={picker}
          hidden
          multiple
          type="file"
          aria-label="上传到当前文件夹"
          onChange={(e) => {
            const batch = Array.from(e.currentTarget.files ?? []);
            e.currentTarget.value = "";
            void uploads.upload(batch);
          }}
        />
        {!onAttach && (
          <button
            type="button"
            class="dk-btn"
            disabled={disabled}
            onClick={() => {
              setMoving(undefined);
              setEdit({ name: "" });
              action.setErr("");
            }}
          >
            新建文件夹
          </button>
        )}
        {online && path && <CopyButton text={path} label="复制当前目录路径" />}
      </div>
      {edit && (
        <div class="lib-toolbar library-operation">
          <label>
            {edit.previous ? "新名称" : "文件夹名称"}{" "}
            <input
              autoFocus
              value={edit.name}
              maxLength={240}
              onInput={(e) => setEdit({ ...edit, name: e.currentTarget.value })}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.isComposing) {
                  e.preventDefault();
                  if (!disabled) saveName();
                }
              }}
            />
          </label>
          <button type="button" class="dk-btn" disabled={disabled || !edit.name.trim()} onClick={saveName}>
            保存
          </button>
          <button type="button" class="ghost" disabled={locked} onClick={() => setEdit(undefined)}>
            取消
          </button>
        </div>
      )}
      {moving && (
        <div class="lib-toolbar library-operation">
          <span>为「{moving.entry.name}」选择目标文件夹</span>
          <button
            type="button"
            class="dk-btn"
            disabled={disabled || !canMoveHere}
            onClick={() => {
              const e = moving.entry;
              void manage(
                e.type === "folder"
                  ? {
                      action: "move_folder",
                      folder: child(moving.folder, e.name),
                      parent: folder,
                      name: e.name,
                    }
                  : { action: "move_file", folder: moving.folder, parent: folder, id: e.file.id },
              );
            }}
          >
            移到这里
          </button>
          <button type="button" class="ghost" disabled={locked} onClick={() => setMoving(undefined)}>
            取消移动
          </button>
        </div>
      )}
      {action.err && <div role="alert">{action.err}</div>}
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
        <div class="empty">工作机离线</div>
      ) : loadError ? (
        <div role="alert">
          {loadError}{" "}
          <button type="button" class="ghost" onClick={() => load()}>
            刷新
          </button>
        </div>
      ) : (
        <>
          {!entries.length && <div class="empty">{loading ? "正在加载…" : "这个文件夹是空的"}</div>}
          {entries.map((entry) => (
            <div class="lib-row" key={entry.name}>
              {entry.type === "folder" ? (
                <button
                  type="button"
                  class="ghost library-download"
                  disabled={locked}
                  onClick={() => navigate(child(folder, entry.name))}
                >
                  <Icon name="folder" />
                  <span>{entry.name}</span>
                </button>
              ) : (
                <>
                  <DownloadCard agentId={agent.id} file={entry.file} />
                  <small class="sub">
                    {entry.file.kind === "output" ? "项目产出" : "上传"} · v{entry.file.version}
                    {entry.name !== entry.file.name && " · " + entry.name}
                  </small>
                </>
              )}
              <div class="lib-actions">
                <CopyButton text={path + "/" + entry.name} label="复制路径" />
                {onAttach && entry.type === "file" && (
                  <button
                    type="button"
                    class="ghost"
                    disabled={selected.includes(entry.file.id)}
                    onClick={() => onAttach(entry.file)}
                  >
                    {selected.includes(entry.file.id) ? "已添加" : "引用"}
                  </button>
                )}
                {!onAttach && !moving && (
                  <>
                    <button
                      type="button"
                      class="ghost"
                      disabled={disabled}
                      onClick={() => {
                        setMoving({ folder, entry });
                        setEdit(undefined);
                        action.setErr("");
                      }}
                    >
                      移动
                    </button>
                    {entry.type === "folder" && (
                      <button
                        type="button"
                        class="ghost"
                        disabled={disabled}
                        onClick={() => {
                          setEdit({ previous: entry.name, name: entry.name });
                          action.setErr("");
                        }}
                      >
                        重命名
                      </button>
                    )}
                    <button
                      type="button"
                      class="ghost"
                      disabled={disabled}
                      onClick={() => {
                        if (entry.type === "folder") {
                          if (confirm("删除空文件夹「" + entry.name + "」？"))
                            void manage({ action: "rmdir", folder: child(folder, entry.name) });
                        } else if (confirm("移除「" + entry.name + "」？已有会话引用会保留。")) {
                          void action.go(async () => {
                            await getNet().request(agent.id, { t: "library_remove", id: entry.file.id });
                            await load();
                          });
                        }
                      }}
                    >
                      {entry.type === "folder" ? "删除" : "移除"}
                    </button>
                  </>
                )}
              </div>
            </div>
          ))}
          {next && (
            <button type="button" class="ghost" disabled={loading} onClick={() => load(next)}>
              显示更多
            </button>
          )}
        </>
      )}
    </div>
  );
}
