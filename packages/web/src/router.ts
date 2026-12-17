import { signal } from "@preact/signals";
import type { FileRef, WsRoot } from "@harelay/protocol";
import { banner } from "./app";

export const path = signal(location.pathname);
export interface ProjectFilesView { agentId: string; root: WsRoot; file?: string }
export interface SessionFileView { agentId: string; sid: string; attachment: FileRef }
export const projectFiles = signal<ProjectFilesView | SessionFileView | null>(history.state?.projectFiles ?? null);

/** Keep private filenames in this browser's history state. Back goes from a file to its tree, then to the original page. */
export function openProjectFiles(agentId: string, root: WsRoot, file?: string) {
  openFileView({ agentId, root, file });
}

export function openFileView(view: ProjectFilesView | SessionFileView) {
  const state = { ...history.state, modal: false, projectFiles: view };
  if (history.state?.modal) history.replaceState(state, "");
  else history.pushState(state, "");
  projectFiles.value = state.projectFiles;
}

/** `replace`: no new history entry. An entry pushed for an open phone dialog or sheet is always replaced. */
export function navigate(to: string, replace = false, state: { fromAll?: true; libraryPrevious?: string } | null = null) {
  if (replace || history.state?.modal) history.replaceState(state, "", to);
  else if (to !== location.pathname + location.hash) history.pushState(state, "", to);
  banner.value = null;
  path.value = location.pathname;
  projectFiles.value = history.state?.projectFiles ?? null;
}

addEventListener("popstate", () => {
  banner.value = null;
  path.value = location.pathname;
  projectFiles.value = history.state?.projectFiles ?? null;
});

/** match("/s/:a/:b", "/s/x/y") -> { a: "x", b: "y" } */
export function match(pattern: string, p: string): Record<string, string> | null {
  const a = pattern.split("/"), b = p.split("/");
  if (a.length !== b.length) return null;
  const out: Record<string, string> = {};
  for (let i = 0; i < a.length; i++) {
    if (a[i].startsWith(":")) {
      try { out[a[i].slice(1)] = decodeURIComponent(b[i]); } catch { return null; }
    }
    else if (a[i] !== b[i]) return null;
  }
  return out;
}
