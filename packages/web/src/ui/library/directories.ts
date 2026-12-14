import { signal } from "@preact/signals";
import type { LibraryEntry, LibraryKind } from "@harelay/protocol";
import type { Net } from "../../lib/net";

export const libraryRevisions = signal<Record<string, number>>({});
export function refreshLibrary(id: string) {
  const old = libraryRevisions.peek();
  libraryRevisions.value = { ...old, [id]: (old[id] ?? 0) + 1 };
}

type Page = {
  entries: LibraryEntry[];
  path?: string;
  next?: number | string;
  loading?: boolean;
  error?: string;
};
export function directoryBrowser(
  net: Net,
  agentId: string,
  category: LibraryKind,
  folders: boolean,
  project?: string | null,
) {
  const pages = signal(new Map<string, Page>());
  const put = (folder: string, value: Page) => {
    pages.value = new Map(pages.peek()).set(folder, value);
  };
  async function load(folder: string, more = false) {
    const old = pages.peek().get(folder);
    if (old?.loading || (old && !more && !old.error) || (more && old?.next === undefined)) return;
    const entries = old?.entries ?? [];
    const before = old?.next;
    put(folder, { ...old, entries, loading: true, error: undefined });
    try {
      if (!folders && folder) throw Error("这台工作机尚不支持文件夹");
      if (folders) {
        const res = await net.request(agentId, {
          t: "library_browse",
          folder,
          kind: category,
          project,
          after: typeof before === "string" ? before : undefined,
        });
        if (res.t !== "library_directory") throw Error("工作机未返回目录");
        // Older folder-capable workers return both categories.
        const visible = res.entries.filter(
          (e) =>
            e.type === "folder" ||
            (e.file.kind === category && (project === undefined || e.file.project === project)),
        );
        put(folder, { entries: [...entries, ...visible], path: res.path, next: res.next });
      } else {
        const res = await net.request(agentId, {
          t: "library_list",
          kind: category,
          project,
          before: typeof before === "number" ? before : undefined,
        });
        if (res.t !== "library_page") throw Error("工作机未返回文件列表");
        put(folder, {
          entries: [
            ...entries,
            ...res.files.map((file) => ({ type: "file" as const, name: file.name, file })),
          ],
          next: res.next,
        });
      }
    } catch (e) {
      put(folder, { ...old, entries, error: e instanceof Error ? e.message : String(e) });
    }
  }
  return { pages, load };
}
export type DirectoryBrowser = ReturnType<typeof directoryBrowser>;
