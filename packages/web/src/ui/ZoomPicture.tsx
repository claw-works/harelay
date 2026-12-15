import { useState } from "preact/hooks";

/** The viewport scrolls natively on both axes. The button inside it only toggles the image size. */
export function ZoomPicture({ src, alt, previewOnly = false, onError }: {
  src: string; alt: string; previewOnly?: boolean; onError?: () => void;
}) {
  const [zoom, setZoom] = useState(false);
  return (
    <div class={`picture-viewport${zoom ? " zoom" : ""}${previewOnly ? " preview-only" : ""}`}>
      <button type="button" class="picture-toggle" aria-label={zoom ? "适应宽度" : previewOnly ? "放大预览" : "查看原始尺寸"}
        aria-pressed={zoom} onClick={() => setZoom(!zoom)}>
        <img src={src} alt={alt} draggable={false} onError={onError} />
      </button>
    </div>
  );
}
