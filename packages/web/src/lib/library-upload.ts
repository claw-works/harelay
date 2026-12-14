import { RequestError, type Net } from "./net";

// Folder components are relative to the directory selected in the library when the upload began.
// An item without a file represents an empty directory returned by a desktop drop.
export type LocalUpload = { folders: string[]; file?: File };

function component(name: string) {
  if (!name.trim() || name === "." || name === ".." || /[\\/\u0000-\u001f\u007f]/.test(name))
    throw Error("无效的上传名称");
  return name;
}

export function pickedFolder(files: File[]): LocalUpload[] {
  return files.map((file) => {
    const parts = file.webkitRelativePath.split("/").map(component);
    if (parts.length < 2 || parts.pop() !== file.name) throw Error("浏览器未提供所选文件夹的相对路径");
    return { folders: parts, file };
  });
}

export function hasDroppedFiles(transfer: DataTransfer | null) {
  return (
    !!transfer &&
    (Array.from(transfer.types).includes("Files") ||
      Array.from(transfer.items ?? []).some((item) => item.kind === "file") ||
      transfer.files.length > 0)
  );
}

async function readEntry(entry: FileSystemEntry, parents: string[], result: LocalUpload[]) {
  const name = component(entry.name);
  if (entry.isFile) {
    const file = await new Promise<File>((ok, fail) => (entry as FileSystemFileEntry).file(ok, fail));
    result.push({ folders: parents, file });
    return;
  }
  if (!entry.isDirectory) throw Error("无法读取「" + name + "」");
  const folders = [...parents, name];
  const reader = (entry as FileSystemDirectoryEntry).createReader();
  let empty = true;
  for (;;) {
    // Chromium returns at most 100 entries per read, including hidden entries exposed by the OS.
    const batch = await new Promise<FileSystemEntry[]>((ok, fail) => reader.readEntries(ok, fail));
    if (!batch.length) break;
    empty = false;
    for (const child of batch) await readEntry(child, folders, result);
  }
  if (empty) result.push({ folders });
}

export async function droppedUploads(transfer: DataTransfer): Promise<LocalUpload[]> {
  // Capture every handle synchronously. The browser protects the drag data after the drop event returns.
  const items = Array.from(transfer.items ?? []).filter((item) => item.kind === "file");
  if (!items.length) {
    if (!transfer.files.length) throw Error("浏览器未提供可读取的文件，请改用上传按钮");
    return Array.from(transfer.files, (file) => ({ folders: [], file }));
  }
  const roots = items.map((item) => ({ entry: item.webkitGetAsEntry?.(), file: item.getAsFile() }));
  const result: LocalUpload[] = [];
  for (const { entry, file } of roots) {
    if (entry?.isDirectory) await readEntry(entry, [], result);
    else if (file) result.push({ folders: [], file });
    else if (entry) await readEntry(entry, [], result);
    else throw Error("浏览器未提供可读取的文件，请改用上传按钮");
  }
  return result;
}

export async function ensureUploadFolder(
  net: Net,
  worker: string,
  base: string,
  parts: string[],
  known: Set<string>,
) {
  let parent = base;
  for (const part of parts) {
    const name = component(part);
    const path = parent ? parent + "/" + name : name;
    if (!known.has(path)) {
      try {
        const r = await net.request(worker, {
          t: "library_manage",
          operation: { action: "mkdir", folder: parent, name },
        });
        if (r.t !== "ok") throw Error("工作机未确认创建文件夹");
      } catch (e) {
        if (!(e instanceof RequestError && e.code === "bad_request")) throw e;
        // An existing directory can be merged. A same-named file or symlink must still fail.
        const r = await net.request(worker, { t: "library_browse", folder: path }).catch(() => undefined);
        if (r?.t !== "library_directory") throw e;
      }
      known.add(path);
    }
    parent = path;
  }
  return parent;
}
