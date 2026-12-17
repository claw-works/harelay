import type { WsRoot } from "@harelay/protocol";
import { getNet, store } from "../app";
import { localFilePath, withinWorkspace } from "../lib/file-links";
import type { FileLinks } from "../lib/markdown";
import { sessionKey } from "../lib/store";
import { openFileView, openProjectFiles } from "../router";

export function workspaceFileLinks(agentId: string, root: WsRoot, rootPath?: string, directory = ""): FileLinks {
  return href => {
    const path = localFilePath(href);
    const file = path && withinWorkspace(path, rootPath, directory);
    if (file) return () => openProjectFiles(agentId, root, file);
  };
}

export function sessionFileLinks(agentId: string, sid: string, onError: (message: string) => void): FileLinks {
  const session = store.sessions.value[sessionKey(agentId, sid)];
  const projects = store.agents.value[agentId]?.projects ?? [];
  const project = projects.find(p => p.id === session?.projectId) ?? projects.find(p => p.path === session?.cwd);
  const root = project ? { project: project.id } : session?.botId ? { bot: session.botId } : undefined;
  const base = project?.path ?? session?.cwd;
  const directory = project && session?.cwd.startsWith(project.path + "/") ? session.cwd.slice(project.path.length + 1) : "";
  const workspace = root && workspaceFileLinks(agentId, root, base, directory);
  return href => {
    const path = localFilePath(href);
    if (!path) return;
    const open = workspace?.(href);
    // An explicit project path uses the workspace. A bare filename may be a session attachment.
    if (open && path.startsWith("/")) return open;
    const name = path.replace(/^\.\//, "");
    if (!path.startsWith("/") && name.includes("/")) return open;
    if (!store.agents.value[agentId]?.libraryLimit) return open;
    return async () => {
      const entry = history.state;
      try {
        let before: number | undefined;
        let match;
        do {
          const page = await getNet().request(agentId, { t: "library_list", kind: "references", sid, before });
          if (history.state !== entry) return;
          if (page.t !== "library_page") throw Error("工作机未返回会话文件列表");
          for (const f of page.files) {
            if (path.startsWith("/") ? path !== f.path : name !== f.name) continue;
            if (match) throw Error("会话中有多个同名文件，请从对应的附件或产出卡打开。");
            match = f;
          }
          before = page.next;
        } while (before !== undefined);
        if (match) openFileView({ agentId, sid, attachment: match });
        else if (open) open();
        else onError("这个链接没有指向当前会话可预览的文件。");
      } catch (e) { onError(e instanceof Error ? e.message : String(e)); }
    };
  };
}
