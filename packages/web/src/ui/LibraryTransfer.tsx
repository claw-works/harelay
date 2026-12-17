import { useRef, useState } from "preact/hooks";
import type { LibraryFile } from "@harelay/protocol";
import { openFileView, type SessionFileView } from "../router";
import { getNet, run } from "../app";
import { downloadFile, fileSize, uploadFile, type FileRef } from "../lib/file-library";
import { ensureUploadFolder, type LocalUpload } from "../lib/library-upload";
import type { AgentView } from "../lib/store";
import { Icon } from "./desktop/icons";

type Upload = LocalUpload & { base: string };
type FailedUpload = { item: Upload; message: string };

export function useFileUploads(
  agent: AgentView | undefined,
  done?: (f: LibraryFile) => void,
  folder = "",
  changed?: () => void,
) {
  const [progress, setProgress] = useState(""),
    [busy, setBusy] = useState(false),
    [failed, setFailed] = useState<FailedUpload[]>([]);
  const active = useRef(false);
  const pending = useRef<Upload[]>([]);
  async function send(batch: Upload[]) {
    if (!agent?.libraryLimit || !batch.length) return;
    for (const item of batch) pending.current.push(item);
    if (active.current) return;
    active.current = true;
    setBusy(true);
    const known = new Set<string>();
    let completed = false;
    try {
      while (pending.current.length) {
        const item = pending.current.shift()!;
        try {
          if (item.folders.length && !agent.libraryFolders) throw Error("请先更新工作机以支持文件夹上传");
          const dest = await ensureUploadFolder(getNet(), agent.id, item.base, item.folders, known);
          if (item.file) {
            const f = await uploadFile(getNet(), agent.id, agent.libraryLimit, item.file, setProgress, dest);
            done?.(f);
          }
          completed = true;
        } catch (e) {
          const path = [...item.folders, item.file?.name].filter(Boolean).join("/");
          setFailed((old) => [
            ...old,
            { item, message: path + " · " + (e instanceof Error ? e.message : String(e)) },
          ]);
        }
      }
    } finally {
      active.current = false;
      setBusy(false);
      setProgress("");
      if (completed || known.size) changed?.();
    }
  }
  const uploadItems = (items: LocalUpload[]) => send(items.map((item) => ({ ...item, base: folder })));
  const upload = (files: File[]) => uploadItems(files.map((file) => ({ file, folders: [] })));
  const retry =
    !busy && failed.length
      ? () => {
          setFailed([]);
          return send(failed.map((f) => f.item));
        }
      : undefined;
  return { upload, uploadItems, busy, note: busy ? progress : (failed.at(-1)?.message ?? ""), retry };
}
export function SessionFileCard({ agentId, sid, file }: Omit<SessionFileView, "attachment"> & { file: SessionFileView["attachment"] }) {
  return <div class="session-file-card">
    <button type="button" class="ghost library-download" aria-label={"预览 " + file.name}
      onClick={() => openFileView({ agentId, sid, attachment: file })}>
      <Icon name="file" /><span>{file.name}</span><small>{fileSize(file.size)}</small>
    </button>
    <DownloadCard agentId={agentId} sid={sid} file={file} compact />
  </div>;
}

export function DownloadCard({
  agentId,
  file,
  sid, compact,
}: {
  agentId: string;
  file: FileRef & { hash?: string };
  sid?: string;
  compact?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  return (
    <button
      class="ghost library-download"
      type="button"
      disabled={busy}
      aria-label={"下载 " + file.name}
      onClick={async () => {
        setBusy(true);
        try {
          await run(() => downloadFile(getNet(), agentId, file, sid, file.hash));
        } finally {
          setBusy(false);
        }
      }}
    >
      {compact ? (busy ? "下载中…" : "下载") : <><Icon name="file" />
      <span>{file.name}</span>
      <small>{busy ? "下载中…" : fileSize(file.size)}</small></>}
    </button>
  );
}
