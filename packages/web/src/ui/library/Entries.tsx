import { Fragment } from "preact";
import { useEffect } from "preact/hooks";
import { fileSize } from "../../lib/file-library";
import type { LibraryTab } from "../../lib/desktop";
import { Icon } from "../desktop/icons";
import type { DirectoryBrowser } from "./directories";
import { childPath } from "./navigation";

type Props = {
  browser: DirectoryBrowser;
  folder: string;
  tab: LibraryTab;
  select: (folder: string, fileId?: string) => void;
  tree?: { expanded: Set<string>; toggle: (folder: string) => void };
};
/** Both lists use the same pages. Only the right tree recurses into expanded directories. */
export function Entries(props: Props) {
  const { browser, folder, tab, select, tree } = props;
  const page = browser.pages.value.get(folder);
  useEffect(() => {
    void browser.load(folder);
  }, [browser, folder]);
  useEffect(() => {
    if (page && !page.loading && !page.error && !page.entries.length && page.next !== undefined)
      void browser.load(folder, true);
  }, [browser, folder, page]);
  const entries = page?.entries ?? [];
  return (
    <>
      {entries.map((entry) => {
        const isFolder = entry.type === "folder",
          path = childPath(folder, entry.name);
        const selected = isFolder ? tab.folder === path && !tab.fileId : tab.fileId === entry.file.id;
        const expanded = tree?.expanded.has(path);
        const open = () => (isFolder ? select(path) : select(folder, entry.file.id));
        return (
          <Fragment key={entry.type === "file" ? entry.file.id : path}>
            <div class={`lb-entry ${selected ? "selected" : ""}`}>
              {tree && isFolder && (
                <button
                  type="button"
                  class="lb-toggle"
                  aria-label={(expanded ? "收起 " : "展开 ") + entry.name}
                  aria-expanded={!!expanded}
                  onClick={() => tree.toggle(path)}
                >
                  <span class={`dk-caret ${expanded ? "" : "shut"}`}>
                    <Icon name="chevron" size={12} />
                  </span>
                </button>
              )}
              <button
                type="button"
                class="lb-item"
                onClick={open}
                title={entry.name}
                aria-current={selected ? "true" : undefined}
              >
                <Icon name={isFolder ? "folder" : "file"} size={tree ? 14 : 18} />
                <span>{entry.name}</span>
                {!tree && <small>{isFolder ? "›" : fileSize(entry.file.size)}</small>}
              </button>
            </div>
            {tree && isFolder && expanded && (
              <div class="lb-branch">
                <Entries {...props} folder={path} />
              </div>
            )}
          </Fragment>
        );
      })}
      {!entries.length && !page?.error && (
        <div class="dk-ws-note">
          {!page || page.loading ? "正在加载…" : page.next === undefined ? "当前分类下没有文件" : ""}
        </div>
      )}
      {page?.error ? (
        <div role="alert" class="dk-ws-note">
          {page.error}{" "}
          <button class="ghost" onClick={() => browser.load(folder, page.next !== undefined)}>
            重试
          </button>
        </div>
      ) : (
        page?.next !== undefined && (
          <button class="lb-more ghost" disabled={page.loading} onClick={() => browser.load(folder, true)}>
            显示更多
          </button>
        )
      )}
    </>
  );
}
