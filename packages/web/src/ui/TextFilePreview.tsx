import type { ComponentChildren } from "preact";
import { downloadBlob } from "../lib/file-library";

export function TextFilePreview({ path, content, children }: {
  path: string;
  content: string;
  children: ComponentChildren;
}) {
  const name = path.split("/").pop() || path;
  return <>
    <div class="file-preview-tools">
      <button type="button" class="dk-btn ghost sm" onClick={() =>
        downloadBlob(new Blob([content], { type: "application/octet-stream" }), name)}>下载</button>
    </div>
    {children}
  </>;
}
