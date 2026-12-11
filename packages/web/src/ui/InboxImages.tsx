import { INBOX_IMAGE_CHUNK_BYTES, MAX_INBOX_IMAGE_BYTES, type InboxImage } from "@harelay/protocol";
import { useEffect, useState } from "preact/hooks";
import { getNet } from "../app";

interface Props {
  agentId: string;
  resultId: number;
  online: boolean;
}

export function InboxImages({ images, ...props }: Props & { images: InboxImage[] }) {
  const [selection, setSelection] = useState(0);
  const image = images[selection];
  if (!image) return null;
  return (
    <section class="inbox-images" aria-label="图片附件">
      {images.length > 1 && (
        <nav aria-label="切换图片">
          <button
            type="button"
            class="ghost"
            disabled={selection === 0}
            onClick={() => setSelection(selection - 1)}
          >
            上一张
          </button>
          <span aria-live="polite">
            {selection + 1} / {images.length}
          </span>
          <button
            type="button"
            class="ghost"
            disabled={selection + 1 === images.length}
            onClick={() => setSelection(selection + 1)}
          >
            下一张
          </button>
        </nav>
      )}
      <InboxPicture key={image.id} image={image} {...props} />
    </section>
  );
}

function InboxPicture({ agentId, resultId, image, online }: Props & { image: InboxImage }) {
  const [src, setSrc] = useState(""),
    [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0),
    [zoom, setZoom] = useState(false);
  useEffect(() => {
    if (src || !online || !image.available) return;
    let active = true;
    setError("");
    async function load() {
      if (
        !Number.isSafeInteger(image.size) ||
        image.size <= 0 ||
        image.size > MAX_INBOX_IMAGE_BYTES ||
        !["image/jpeg", "image/png", "image/webp", "image/gif"].includes(image.mimeType)
      )
        throw Error("工作机返回了无效的图片信息");
      const parts: string[] = [];
      for (let offset = 0; offset < image.size; offset += INBOX_IMAGE_CHUNK_BYTES) {
        const r = await getNet().request(agentId, { t: "inbox_image", resultId, imageId: image.id, offset });
        if (!active) return;
        const size = Math.min(INBOX_IMAGE_CHUNK_BYTES, image.size - offset);
        if (
          r.t !== "inbox_image_chunk" ||
          typeof r.data !== "string" ||
          r.data.length !== 4 * Math.ceil(size / 3)
        )
          throw Error("图片传输不完整");
        parts.push(r.data);
      }
      setSrc(`data:${image.mimeType};base64,${parts.join("")}`);
    }
    void load().catch((e) => {
      if (active) setError(e instanceof Error ? e.message : String(e));
    });
    return () => {
      active = false;
    };
  }, [agentId, resultId, image.id, image.size, image.mimeType, image.available, online, attempt, src]);

  const extension = image.mimeType === "image/jpeg" ? "jpg" : image.mimeType.slice(6);
  const originalExtension = image.name.split(".").pop()?.toLowerCase();
  const downloadName = originalExtension === extension || (extension === "jpg" && originalExtension === "jpeg")
    ? image.name : `${image.name}.${extension}`;
  return (
    <figure>
      {src && !error ? (
        <button
          type="button"
          class={`inbox-picture ${zoom ? "zoom" : ""}`}
          aria-label={zoom ? "适应宽度" : "查看原始尺寸"}
          aria-pressed={zoom}
          onClick={() => setZoom(!zoom)}
        >
          <img src={src} alt={image.caption || image.name} onError={() => setError("浏览器无法解码这张图片")} />
        </button>
      ) : (
        <div class="inbox-image-status" role="status">
          {error ||
            (!image.available ? "图片已过期" : !online ? "工作机离线，上线后可查看图片" : "正在加载图片…")}
          {error && online && image.available && (
            <button
              type="button"
              class="ghost"
              onClick={() => {
                setSrc("");
                setAttempt(attempt + 1);
              }}
            >
              重试
            </button>
          )}
        </div>
      )}
      <figcaption>
        <span>{image.name}</span>
        {src && !error && (
          <a href={src} download={downloadName}>
            保存图片
          </a>
        )}
      </figcaption>
      {image.caption && <p>{image.caption}</p>}
    </figure>
  );
}
