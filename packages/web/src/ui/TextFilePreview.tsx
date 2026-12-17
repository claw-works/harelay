import type { ComponentChildren } from "preact";
import { useState } from "preact/hooks";
import { MAX_FILE_EDIT_BYTES } from "@harelay/protocol";
import { langOf } from "../lib/desktop";
import { downloadBlob } from "../lib/file-library";
import { Markdown, type FileLinks } from "../lib/markdown";

export function TextFilePreview({ path, content, size, children, fileLinks }: {
  path: string;
  content: string;
  size: number;
  children: ComponentChildren;
  fileLinks?: FileLinks;
}) {
  const name = path.split("/").pop() || path;
  // Leave large documents in source view until the reader asks to render them.
  const [markdown, setMarkdown] = useState(() => langOf(path) === "markdown" && size <= MAX_FILE_EDIT_BYTES);
  const download = () => downloadBlob(new Blob([content], { type: "application/octet-stream" }), name);
  return <>
    <div class="file-preview-tools">
      {!!content && <div class="file-preview-modes" role="group" aria-label="文本显示方式">
        <button type="button" class="dk-btn ghost sm" aria-pressed={!markdown} onClick={() => setMarkdown(false)}>原文</button>
        <button type="button" class="dk-btn ghost sm" aria-pressed={markdown} onClick={() => setMarkdown(true)}>Markdown 预览</button>
      </div>}
      <button type="button" class="dk-btn ghost sm" onClick={download}>下载</button>
    </div>
    {!content ? <div class="empty">空文件</div>
      : markdown ? <article class="file-markdown"><Markdown fileLinks={fileLinks} text={content.replace(/^\uFEFF/, "")} /></article>
      : children}
  </>;
}
