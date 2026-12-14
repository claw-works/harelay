import { createPortal } from "preact/compat";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { LibraryEntry, LibraryOperation } from "@harelay/protocol";
import { banner, getNet, run, store } from "../../app";
import { libraryNames, type LibraryTab } from "../../lib/desktop";
import { downloadFile, fileSize } from "../../lib/file-library";
import { agentReady, type AgentView } from "../../lib/store";
import { copyText, CopyButton } from "../CopyButton";
import { useFileUploads } from "../LibraryTransfer";
import { openLibrarySource } from "../FileLibrary";
import { More, type MenuItem } from "../desktop/ContextMenu";
import { dialog } from "../desktop/state";
import { Icon } from "../desktop/icons";
import { Resizer } from "../desktop/workspace/Panel";
import { directoryBrowser, libraryRevisions, refreshLibrary } from "./directories";
import { Entries } from "./Entries";
import { childPath, parentPath, openLibrary, libraryPath } from "./navigation";
import { navigate } from "../../router";
import { LibraryPreview } from "./Preview";

const ancestors = (folder: string) => folder.split("/").map((_, i, a) => a.slice(0, i + 1).join("/"));
type Moving = { name: string; folder: string; id?: string };

export function LibraryWorkspace({
  agent,
  tab,
  treeHost,
  mobile = false,
  all = false,
  onSelect,
  onExit,
}: {
  agent: AgentView;
  tab: LibraryTab;
  treeHost?: HTMLElement | null;
  mobile?: boolean;
  all?: boolean;
  onSelect: (next: LibraryTab, replace?: boolean) => void;
  onExit?: () => void;
}) {
  const { folder, fileId, category } = tab,
    online = agentReady(agent);
  const rev = libraryRevisions.value[agent.id];
  const [filter, setFilter] = useState("*"),
    [expanded, setExpanded] = useState(() => new Set(ancestors(folder)));
  const [moving, setMoving] = useState<Moving>(),
    [assign, setAssign] = useState(false),
    [busy, setBusy] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const browser = useMemo(
    () =>
      directoryBrowser(
        getNet(),
        agent.id,
        category,
        !!agent.libraryFolders,
        filter === "*" ? undefined : filter || null,
      ),
    [agent.id, category, agent.libraryFolders, online, rev, filter],
  );
  const page = browser.pages.value.get(folder);
  const selected = page?.entries.find(
    (e): e is Extract<LibraryEntry, { type: "file" }> => e.type === "file" && e.file.id === fileId,
  );
  const file = selected?.file;
  const capable = online && !!agent.libraryLimit;
  useEffect(() => {
    if (capable) void browser.load(folder);
  }, [browser, folder, capable]);
  useEffect(() => {
    if (capable && fileId && !file && page && !page.loading && !page.error && page.next !== undefined)
      void browser.load(folder, true);
  }, [browser, capable, folder, fileId, file, page]);
  useEffect(() => {
    setExpanded((old) => new Set([...old, ...ancestors(folder)]));
    setAssign(false);
  }, [folder, fileId]);
  const refresh = () => refreshLibrary(agent.id);
  const uploads = useFileUploads(agent, refresh, folder);
  const select = (dir: string, id?: string, replace = false) => {
    onSelect({ ...tab, folder: dir, fileId: id }, replace);
  };
  const up = () => (fileId ? select(folder) : folder ? select(parentPath(folder)) : onExit?.());
  const name = selected?.name ?? (fileId ? "文件预览" : folder.split("/").pop() || libraryNames[category]);
  const currentPath = fileId
    ? selected && page?.path
      ? page.path + "/" + selected.name
      : file?.path
    : page?.path;
  const canManage = capable && !busy && !!page && !page.loading && !page.error && (!fileId || !!file);
  const canFolder = canManage && !!agent.libraryFolders;
  const canUpload = canManage && category === "upload" && !uploads.busy;
  const canDelete = canManage && (!!file || (!!folder && !fileId && canFolder));
  const mutate = async (op: LibraryOperation) => {
    const result = await getNet().request(agent.id, { t: "library_manage", operation: op });
    if (result.t !== "ok") throw Error("工作机未确认修改");
  };
  const editName = (rename: boolean) => {
    dialog.value = {
      kind: "text",
      title: rename ? "重命名文件夹" : "新建文件夹",
      label: "文件夹名称",
      value: rename ? name : "",
      maxLength: 240,
      onSubmit: async (raw) => {
        const next = raw.trim();
        if (rename) {
          const parent = parentPath(folder);
          await mutate({ action: "move_folder", folder, parent, name: next });
          select(childPath(parent, next), undefined, true);
        } else {
          await mutate({ action: "mkdir", folder, name: next });
          select(childPath(folder, next));
        }
        refresh();
      },
    };
  };
  const perform = async (fn: () => Promise<void>) => {
    setBusy(true);
    try {
      await run(fn);
    } finally {
      setBusy(false);
    }
  };
  const remove = () => {
    if (
      !canDelete ||
      !confirm(file ? "从文件库删除「" + name + "」？已有会话引用会保留。" : "删除空文件夹「" + name + "」？")
    )
      return;
    void perform(async () => {
      if (file) await getNet().request(agent.id, { t: "library_remove", id: file.id });
      else await mutate({ action: "rmdir", folder });
      select(file ? folder : parentPath(folder), undefined, true);
      refresh();
    });
  };
  const startMove = () => {
    setMoving({ name, folder, id: file?.id });
    select(file ? folder : parentPath(folder));
  };
  const moveHere = () =>
    moving &&
    perform(async () => {
      await mutate(
        moving.id
          ? { action: "move_file", folder: moving.folder, parent: folder, id: moving.id }
          : { action: "move_folder", folder: moving.folder, parent: folder, name: moving.name },
      );
      setMoving(undefined);
      refresh();
    });
  const canMoveHere =
    moving &&
    !fileId &&
    canFolder &&
    (moving.id
      ? moving.folder !== folder
      : parentPath(moving.folder) !== folder &&
        moving.folder !== folder &&
        !folder.startsWith(moving.folder + "/"));
  const menu = (): MenuItem[] => [
    ...(mobile
      ? [
          {
            label: "复制路径",
            disabled: !currentPath,
            onSelect: () => {
              if (currentPath)
                void copyText(currentPath).then(
                  () => {
                    banner.value = { tone: "info", text: "已复制路径" };
                  },
                  () => {
                    banner.value = { tone: "error", text: "复制失败" };
                  },
                );
            },
          },
          { label: "新建文件夹", disabled: !canFolder, onSelect: () => editName(false) },
        ]
      : []),
    ...(file
      ? [
          {
            label: "下载文件",
            onSelect: () => void run(() => downloadFile(getNet(), agent.id, file, undefined, file.hash)),
          },
        ]
      : []),
    ...(!fileId && folder && canFolder ? [{ label: "重命名文件夹", onSelect: () => editName(true) }] : []),
    ...((file || folder) && canFolder ? [{ label: "移动到…", onSelect: startMove }] : []),
    ...(file?.sid
      ? [
          {
            label: file.task ? "打开来源任务会话" : "打开来源会话",
            onSelect: () => void run(() => openLibrarySource(agent, file)),
          },
        ]
      : []),
    ...(file?.kind === "output" && agent.projects.length
      ? [{ label: "归入项目", onSelect: () => setAssign(true) }]
      : []),
    { label: "刷新", disabled: !online, onSelect: refresh },
    ...(mobile && canDelete ? [{ label: "删除", danger: true, onSelect: remove }] : []),
  ];
  const toggle = (p: string) =>
    setExpanded((old) => {
      const next = new Set(old);
      if (!next.delete(p)) next.add(p);
      return next;
    });
  const parts = folder ? folder.split("/") : [];
  return (
    <section
      class={`dk-pane lb-pane ${mobile ? "lb-mobile" : ""}`}
      aria-label={libraryNames[category]}
      onDragOver={(e) => {
        if (canUpload && e.dataTransfer?.types.includes("Files")) e.preventDefault();
      }}
      onDrop={(e) => {
        if (e.dataTransfer?.files.length) {
          e.preventDefault();
          if (canUpload) void uploads.upload(Array.from(e.dataTransfer.files));
        }
      }}
    >
      <header class="lb-head">
        {mobile && (
          <button type="button" class="lb-back" aria-label="返回上一级" onClick={up}>
            ‹
          </button>
        )}
        <div class="lb-title">
          <h1 title={name}>{name}</h1>
          <small>
            {all && Object.keys(store.agents.value).length > 1 ? (
              <select
                class="lb-worker"
                aria-label="文件库工作机"
                value={agent.id}
                onChange={(e) => {
                  const id = e.currentTarget.value;
                  if (mobile) {
                    store.setActiveAgent(id);
                    navigate(libraryPath({ kind: "library", agentId: id, category, folder: "" }), false, {
                      fromAll: true,
                    });
                  } else openLibrary(id, category);
                }}
              >
                {Object.values(store.agents.value).map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
              </select>
            ) : (
              agent.name
            )}
            {file ? " · " + fileSize(file.size) + " · v" + file.version : ""}
          </small>
        </div>
        <div class="lb-tools">
          {!mobile && currentPath && <CopyButton label="复制路径" text={currentPath} />}
          {!mobile && agent.libraryFolders && (
            <button class="dk-btn ghost sm" disabled={!canFolder} onClick={() => editName(false)}>
              新建文件夹
            </button>
          )}
          {category === "upload" && (!mobile || !fileId) && (
            <button class="dk-btn sm" disabled={!canUpload} onClick={() => picker.current?.click()}>
              上传
            </button>
          )}
          {!mobile && canDelete && (
            <button class="dk-btn ghost sm" onClick={remove}>
              删除
            </button>
          )}
          <More touch={mobile} title={name} items={menu} />
        </div>
        <input
          hidden
          type="file"
          multiple
          ref={picker}
          aria-label="上传到当前目录"
          onChange={(e) => {
            const files = Array.from(e.currentTarget.files ?? []);
            e.currentTarget.value = "";
            void uploads.upload(files);
          }}
        />
      </header>
      {(folder || fileId) && (
        <nav class="lb-breadcrumb" aria-label="文件夹位置">
          <button onClick={() => select("")}>{libraryNames[category]}</button>
          {parts.map((part, i) => (
            <span key={i}>
              {" "}
              / <button onClick={() => select(parts.slice(0, i + 1).join("/"))}>{part}</button>
            </span>
          ))}
        </nav>
      )}
      {category === "output" && !fileId && agent.projects.length > 0 && (
        <div class="lb-filter">
          <select aria-label="筛选产出项目" value={filter} onChange={(e) => setFilter(e.currentTarget.value)}>
            <option value="*">全部项目</option>
            <option value="">未归档产出</option>
            {agent.projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </div>
      )}
      {moving && (
        <div class="lb-operation">
          <span>移动「{moving.name}」到当前目录</span>
          <button class="dk-btn sm" disabled={!canMoveHere} onClick={() => void moveHere()}>
            移到这里
          </button>
          <button class="ghost dk-btn sm" onClick={() => setMoving(undefined)}>
            取消
          </button>
        </div>
      )}
      {assign && file && (
        <div class="lb-operation">
          <select
            aria-label="选择归入项目"
            value={file.project ?? ""}
            onChange={(e) => {
              const project = e.currentTarget.value;
              void perform(async () => {
                await getNet().request(agent.id, { t: "library_assign", id: file.id, project });
                setAssign(false);
                if (filter !== "*") setFilter(project);
                refresh();
              });
            }}
          >
            <option value="" disabled>
              选择项目
            </option>
            {agent.projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
          <button class="dk-btn ghost sm" onClick={() => setAssign(false)}>
            关闭
          </button>
        </div>
      )}
      {uploads.note && (
        <div class="lb-operation" role="status">
          {uploads.note}{" "}
          {uploads.retry && (
            <button class="ghost" onClick={uploads.retry}>
              重试上传
            </button>
          )}
        </div>
      )}
      {!online ? (
        <div class="empty">等待工作机连接…</div>
      ) : !capable ? (
        <div class="empty">更新工作机后可使用文件库。</div>
      ) : !fileId ? (
        <div class="lb-list" aria-label="文件夹内容">
          <Entries browser={browser} folder={folder} tab={tab} select={select} />
        </div>
      ) : file ? (
        <>
          {file.kind === "output" && (
            <div class="lb-origin">
              {agent.projects.find((p) => p.id === file.project)?.name ?? "未归档产出"} ·{" "}
              {new Date(file.created).toLocaleString()}
            </div>
          )}
          <LibraryPreview key={file.id} file={file} agentId={agent.id} />
        </>
      ) : page?.error ? (
        <div class="empty" role="alert">
          {page.error}{" "}
          <button class="ghost" onClick={refresh}>
            重试
          </button>
        </div>
      ) : (
        <div class="empty">
          {!page || page.loading || page.next !== undefined
            ? "正在加载…"
            : "当前目录或筛选条件下找不到这个文件"}
        </div>
      )}
      {treeHost &&
        createPortal(
          <div class="dk-ws">
            <Resizer />
            <div class="dk-ws-head">
              <Icon name="folder" />
              <span class="name">文件浏览</span>
              <button class="dk-icon" aria-label="刷新文件树" onClick={refresh}>
                <Icon name="refresh" />
              </button>
            </div>
            <nav class="dk-ws-body lb-tree" aria-label="文件库目录树">
              <button class="dk-row" onClick={() => select("")}>
                <Icon name="folder" />
                <span class="name">{libraryNames[category]}</span>
              </button>
              {capable && (
                <Entries folder="" tab={tab} browser={browser} select={select} tree={{ expanded, toggle }} />
              )}
            </nav>
          </div>,
          treeHost,
        )}
    </section>
  );
}
