import type { LibraryKind } from "@harelay/protocol";
import { store } from "../../app";
import type { LibraryTab } from "../../lib/desktop";
import { navigate, path } from "../../router";
import { wide } from "../desktop/state";

export const childPath = (folder: string, name: string) => (folder ? folder + "/" + name : name);
export const parentPath = (folder: string) => folder.split("/").slice(0, -1).join("/");
export const libraryPath = (tab: LibraryTab) =>
  "/library/" +
  encodeURIComponent(tab.agentId) +
  "/" +
  tab.category +
  (tab.fileId ? "/f/" + encodeURIComponent(tab.fileId) : "/d") +
  (tab.folder ? "/" + tab.folder.split("/").map(encodeURIComponent).join("/") : "");

export function libraryRoute(p: string): LibraryTab | undefined {
  const [, prefix, worker, category, mode, ...rest] = p.split("/");
  if (
    prefix !== "library" ||
    !worker ||
    (category !== "upload" && category !== "output") ||
    (mode !== "d" && mode !== "f") ||
    (mode === "f" && !rest[0])
  )
    return;
  try {
    const fileId = mode === "f" ? decodeURIComponent(rest.shift()!) : undefined;
    return {
      kind: "library",
      agentId: decodeURIComponent(worker),
      category,
      folder: rest.map(decodeURIComponent).join("/"),
      fileId,
    };
  } catch {
    return;
  }
}

export function openLibrary(agentId: string, category: LibraryKind) {
  const tab: LibraryTab = { kind: "library", agentId, category, folder: "" };
  if (wide.value) {
    if (store.activeAgentId.peek() !== agentId) store.setActiveAgent(agentId);
    store.openTab(tab);
  } else
    navigate(libraryPath(tab), false, {
      fromAll: path.peek() === "/all" ? true : undefined,
      libraryPrevious: path.peek(),
    });
}
