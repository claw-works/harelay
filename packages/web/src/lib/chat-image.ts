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

async function decode(file: Blob): Promise<ImageBitmap | HTMLImageElement> {
  if (typeof createImageBitmap === "function") {
    try { return await createImageBitmap(file); } catch { /* Some mobile photo formats require an img decoder. */ }
  }
  const source = new Image();
  source.src = `data:${file.type};base64,${await readBase64(file)}`;
  await source.decode().catch(() => { throw new Error("这张图片无法解码，请选择 PNG、JPEG 或 WebP 格式"); });
  return source;
}

async function fitJpeg(source: ImageBitmap | HTMLImageElement, maxBytes: number) {
  let side = Math.min(2400, Math.max(source.width, source.height));
  for (;;) {
    const blob = await jpeg(source, side, 0.87);
    if (blob.size <= maxBytes) return blob;
    if (side === 1) throw new Error("图片无法压缩到单条消息的大小限制内");
    side = Math.max(1, Math.floor(side * 0.75));
  }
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
      blob = await fitJpeg(source, MAX_IMAGE_BYTES);
    }
    let thumb = await jpeg(source, 160, 0.7);
    if (thumb.size > MAX_PREVIEW_BYTES) thumb = await jpeg(source, 96, 0.6);
    return { mimeType: blob.type as ChatImage["mimeType"], data: await readBase64(blob), preview: await readBase64(thumb) };
  } finally {
    if ("close" in source) source.close();
  }
}

/** Share one encrypted frame across attachments. Give unused space from small images to larger ones. */
export async function fitChatImages(images: ChatImage[]): Promise<ChatImage[]> {
  let budget = MAX_IMAGE_BYTES + MAX_PREVIEW_BYTES;
  for (const image of images) budget -= image.preview.length * 3 / 4;
  if (images.reduce((bytes, image) => bytes + image.data.length * 3 / 4, 0) <= budget) return images;
  const order = images.map((_, index) => index).sort((a, b) => images[a].data.length - images[b].data.length);
  const fitted = [...images];
  for (const [i, index] of order.entries()) {
    const image = images[index];
    const share = Math.floor(budget / (images.length - i));
    if (image.data.length * 3 / 4 > share) {
      const bytes = Uint8Array.from(atob(image.data), c => c.charCodeAt(0));
      const source = await decode(new Blob([bytes], { type: image.mimeType }));
      try {
        const jpeg = await fitJpeg(source, share);
        fitted[index] = { ...image, mimeType: "image/jpeg", data: await readBase64(jpeg) };
      } finally {
        if ("close" in source) source.close();
      }
    }
    budget -= fitted[index].data.length * 3 / 4;
  }
  return fitted;
}
