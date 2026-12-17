import { MAX_FILE_EDIT_BYTES, MAX_FILE_PREVIEW_BYTES, type FileRef } from "@harelay/protocol";
import { useEffect, useState } from "preact/hooks";
import { getNet } from "../../app";
import { fileSize, readLibraryFile } from "../../lib/file-library";
import { decodeFilePreview, type FilePreview } from "../../lib/file-preview";
import { DownloadCard } from "../LibraryTransfer";
import type { FileLinks } from "../../lib/markdown";
import { PlainTextLinks } from "../PlainTextLinks";
import { TextFilePreview } from "../TextFilePreview";
import { Code, AudioPreview } from "../desktop/workspace/FilePane";

export function LibraryPreview({ agentId, file, sid, fileLinks }: { agentId: string; file: FileRef; sid?: string; fileLinks?: FileLinks }) {
  const [data, setData] = useState<FilePreview>(),
    [error, setError] = useState(""),
    [retry, setRetry] = useState(0);
  const tooLarge = file.size > MAX_FILE_PREVIEW_BYTES;
  useEffect(() => {
    if (tooLarge) return;
    const controller = new AbortController();
    setData(undefined);
    setError("");
    void (async () => {
      try {
        const blob = await readLibraryFile(getNet(), agentId, file, sid, file.hash, controller.signal);
        const bytes = new Uint8Array(await blob.arrayBuffer());
        controller.signal.throwIfAborted();
        const preview = decodeFilePreview(bytes, file.name);
        // Some PDFs contain only printable ASCII. Offer the document itself instead of its internal objects.
        if (bytes[0] === 37 && new TextDecoder().decode(bytes.subarray(0, 5)) === "%PDF-")
          preview.content = undefined;
        setData(preview);
      } catch (e) {
        if (!controller.signal.aborted) setError(e instanceof Error ? e.message : String(e));
      }
    })();
    return () => controller.abort();
  }, [agentId, sid, file.id, file.hash, tooLarge, retry]);
  if (error)
    return (
      <div class="empty" role="alert">
        {error}{" "}
        <button class="ghost" onClick={() => setRetry((n) => n + 1)}>
          重试预览
        </button>
      </div>
    );
  if (tooLarge || (data && data.content === undefined && !data.imageSrc && !data.audio))
    return (
      <div class="lb-fallback">
        <p>
          {tooLarge ? "预览上限为 2 MiB" : "此格式可下载后打开"} · {fileSize(file.size)}
        </p>
        <DownloadCard agentId={agentId} file={file} sid={sid} />
      </div>
    );
  if (!data) return <div class="empty">正在加载预览…</div>;
  if (data.audio) return <AudioPreview audio={data.audio} path={file.name} />;
  if (data.imageSrc)
    return (
      <div class="dk-file-image">
        <img src={data.imageSrc} alt={file.name} onError={() => setError("浏览器无法解码这张图片")} />
      </div>
    );
  const content = data.content ?? "";
  return <TextFilePreview fileLinks={fileLinks} path={file.name} content={content} size={data.size}>
    {/\.(txt|log)$/i.test(file.name)
      ? <pre class="lb-text"><PlainTextLinks text={content} /></pre>
      : <div class="dk-scroll dk-code-scroll">{data.size > MAX_FILE_EDIT_BYTES
          ? <pre class="dk-code"><PlainTextLinks text={content} /></pre>
          : <Code content={content} path={file.name} />}</div>}
  </TextFilePreview>;
}
