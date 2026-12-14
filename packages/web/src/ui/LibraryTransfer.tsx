import { useRef, useState } from "preact/hooks";
import type { LibraryFile } from "@harelay/protocol";
import { getNet, run } from "../app";
import { downloadFile, fileSize, uploadFile, type FileRef } from "../lib/file-library";
import type { AgentView } from "../lib/store";
import { Icon } from "./desktop/icons";

type Upload = { file: File; folder: string };

export function useFileUploads(agent: AgentView | undefined, done: (f: LibraryFile) => void, folder = "") {
  const [note, setNote] = useState(""),
    [busy, setBusy] = useState(false),
    [failed, setFailed] = useState<Upload[]>([]);
  const active = useRef(false);
  const pending = useRef<Upload[]>([]);
  async function send(batch: Upload[]) {
    if (!agent?.libraryLimit || !batch.length) return;
    pending.current.push(...batch);
    if (active.current) return;
    active.current = true;
    setBusy(true);
    const errors: Upload[] = [];
    let lastError = "";
    setFailed([]);
    try {
      while (pending.current.length) {
        const item = pending.current.shift()!;
        try {
          done(await uploadFile(getNet(), agent.id, agent.libraryLimit, item.file, setNote, item.folder));
        } catch (e) {
          errors.push(item);
          lastError = item.file.name + " · " + (e instanceof Error ? e.message : String(e));
        }
      }
    } finally {
      setFailed(errors);
      setNote(lastError);
      active.current = false;
      setBusy(false);
    }
  }
  const upload = (files: File[]) => send(files.map((file) => ({ file, folder })));
  return { upload, busy, note, retry: failed.length ? () => send(failed) : undefined };
}
export function DownloadCard({
  agentId,
  file,
  sid,
}: {
  agentId: string;
  file: FileRef & { hash?: string };
  sid?: string;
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
      <Icon name="file" />
      <span>{file.name}</span>
      <small>{busy ? "下载中…" : fileSize(file.size)}</small>
    </button>
  );
}
