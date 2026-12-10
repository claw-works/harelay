import { MAX_IMAGE_BYTES, MAX_PREVIEW_BYTES, type ChatImage } from "@harelay/protocol";

function readBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1]);
    reader.onerror = () => reject(new Error("无法读取图片"));
    reader.readAsDataURL(blob);
  });
}

function jpeg(source: HTMLImageElement | ImageBitmap, longest: number, quality: number): Promise<Blob> {
  const scale = Math.min(1, longest / Math.max(source.width, source.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(source.width * scale));
  canvas.height = Math.max(1, Math.round(source.height * scale));
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("浏览器无法处理图片");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
  return new Promise((resolve, reject) => canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error("图片压缩失败")), "image/jpeg", quality));
}

async function decode(file: File): Promise<ImageBitmap | HTMLImageElement> {
  if (typeof createImageBitmap === "function") {
    try { return await createImageBitmap(file); } catch { /* Some mobile photo formats require an img decoder. */ }
  }
  const source = new Image();
  source.src = `data:${file.type};base64,${await readBase64(file)}`;
  await source.decode().catch(() => { throw new Error("这张图片无法解码，请选择 PNG、JPEG 或 WebP 格式"); });
  return source;
}

/** Keep small screenshots lossless. Resize photos before they enter the encrypted relay. */
export async function prepareChatImage(file: File): Promise<ChatImage> {
  if (!/^image\/(png|jpeg|webp|gif|avif|heic|heif|bmp)$/i.test(file.type))
    throw new Error("请选择浏览器支持的照片或截图，例如 PNG、JPEG 或 WebP");
  const source = await decode(file);
  try {
    const longest = Math.max(source.width, source.height);
    let blob: Blob = file;
    if (file.size > MAX_IMAGE_BYTES || longest > 2400 || !["image/png", "image/jpeg", "image/webp"].includes(file.type)) {
      let side = Math.min(longest, 2400);
      do {
        blob = await jpeg(source, side, 0.87);
        side = Math.floor(side * 0.75);
      } while (blob.size > MAX_IMAGE_BYTES && side > 0);
    }
    let thumb = await jpeg(source, 160, 0.7);
    if (thumb.size > MAX_PREVIEW_BYTES) thumb = await jpeg(source, 96, 0.6);
    return { mimeType: blob.type as ChatImage["mimeType"], data: await readBase64(blob), preview: await readBase64(thumb) };
  } finally {
    if ("close" in source) source.close();
  }
}
