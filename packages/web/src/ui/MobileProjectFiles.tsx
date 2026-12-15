import { useLayoutEffect, useRef } from "preact/hooks";
import { store } from "../app";
import { isHidden } from "../lib/desktop";
import { agentReady } from "../lib/store";
import { openProjectFiles, type ProjectFilesView } from "../router";
import { Icon } from "./desktop/icons";
import { FilePane } from "./desktop/workspace/FilePane";
import { FileTree } from "./desktop/workspace/FileTree";
import { expanded, gitKey, rootName, showHidden, treeEpoch } from "./desktop/workspace/state";

export function MobileProjectFiles({ agentId, root, file }: ProjectFilesView) {
  const dialog = useRef<HTMLDialogElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  const selectedRow = useRef<HTMLElement | null>(null);
  const agent = store.agents.value[agentId];
  const name = rootName(agent, root);
  const title = file ? file.split("/").pop() : "project" in root ? "项目文件" : "Bot 文件";

  useLayoutEffect(() => {
    // After a reload the browser remembers the preview, but the in-memory tree starts collapsed.
    if (file) {
      const parts = file.split("/");
      const open = new Set(expanded.peek());
      let dir = "";
      for (const part of parts.slice(0, -1)) {
        dir = dir ? dir + "/" + part : part;
        open.add(`${gitKey(agentId, root)}:${dir}`);
      }
      expanded.value = open;
      if (parts.some(isHidden)) showHidden.value = true;
    }
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);
  useLayoutEffect(() => {
    if (file) back.current?.focus({ preventScroll: true });
    else selectedRow.current?.focus({ preventScroll: true });
  }, [file]);

  return <dialog ref={dialog} class="mobile-project-files" aria-labelledby="project-files-title"
    onCancel={e => { e.preventDefault(); history.back(); }}>
    <header class="project-files-heading">
      <button class="dk-icon" ref={back} aria-label={file ? "返回文件树" : "返回"} onClick={() => history.back()}>
        <Icon name="chevron" size={20} />
      </button>
      <div>
        <h1 id="project-files-title" dir="auto">{title}</h1>
        <small>{file ? [name, ...file.split("/").slice(0, -1)].join(" / ") : [agent?.name, name].filter(Boolean).join(" · ")}</small>
      </div>
    </header>
    {!agent ? <div class="empty">找不到这台工作机。</div> : <>
      <section class="project-files-tree" aria-label="文件树" hidden={!!file}>
        <div class="project-files-tools">
          <label class="dk-ws-check"><input type="checkbox" checked={showHidden.value}
            onChange={e => { showHidden.value = e.currentTarget.checked; }} />显示隐藏文件</label>
          <button class="dk-icon" aria-label="刷新文件树" disabled={!agentReady(agent)} onClick={() => { treeEpoch.value++; }}>
            <Icon name="refresh" size={17} />
          </button>
        </div>
        <div class="dk-ws-body">
          <FileTree agentId={agentId} root={root} onOpenFile={path => {
            selectedRow.current = document.activeElement as HTMLElement | null;
            openProjectFiles(agentId, root, path);
          }} />
        </div>
      </section>
      {file && <FilePane key={file} agentId={agentId} root={root} path={file} previewOnly />}
    </>}
  </dialog>;
}
