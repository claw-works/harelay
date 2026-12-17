/** A link can address a worker file only inside the root used by fs_read. */
export function localFilePath(href: string): string | undefined {
  const raw = href.split(/[?#]/, 1)[0];
  if (!raw.trim()) return;
  try {
    const path = decodeURIComponent(raw.replace(/^file:\/\/(?=\/(?!\/))/i, "")).replace(/(\.[\w-]+):\d+(?::\d+)?$/, "$1");
    if (path && !path.endsWith("/") && !path.startsWith("//") && !/[\\\x00-\x1f]/.test(path) && !/^[a-z][\w+.-]*:/i.test(path)) return path;
  } catch { /* malformed URL escape */ }
}

export function withinWorkspace(path: string, rootPath: string | undefined, directory = ""): string | undefined {
  if (path.startsWith("/")) {
    if (!rootPath) return;
    const prefix = rootPath.replace(/\/+$/, "") + "/";
    if (!path.startsWith(prefix)) return;
    path = path.slice(prefix.length);
    directory = "";
  }
  const parts = directory.split("/").filter(Boolean);
  for (const part of path.split("/")) {
    if (!part || part === ".") continue;
    if (part === ".git") return;
    if (part === "..") {
      if (!parts.length) return;
      parts.pop();
    } else parts.push(part);
  }
  return parts.join("/") || undefined;
}
