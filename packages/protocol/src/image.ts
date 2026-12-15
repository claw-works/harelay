/** Full images go to the harness, only thumbnails go into the conversation history. */
export interface ChatImage {
  mimeType: "image/jpeg" | "image/png" | "image/webp";
  data: string; // base64
  preview: string; // small JPEG, base64; only this goes into the event ring
}

export const MAX_IMAGES_PER_MESSAGE = 8;
export interface ImagePreview { preview?: string; originalId?: string }

/** Keep the original wire format for one attachment so older clients can display it. */
export function imagePreviews(images: ImagePreview[]): { image?: ImagePreview; images?: ImagePreview[] } {
  if (!images.length) return {};
  return images.length === 1 ? { image: images[0] } : { images };
}

export const MAX_IMAGE_BYTES = 480 * 1024;
export const MAX_PREVIEW_BYTES = 12 * 1024;

function base64(value: unknown, maxBytes: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 4 * Math.ceil(maxBytes / 3) &&
    value.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(value);
}

export function isChatImage(value: unknown): value is ChatImage {
  if (!value || typeof value !== "object") return false;
  const { mimeType, data, preview } = value as Partial<ChatImage>;
  if (!base64(data, MAX_IMAGE_BYTES) || !base64(preview, MAX_PREVIEW_BYTES) || !preview.startsWith("/9j/")) return false;
  if (mimeType === "image/jpeg") return data.startsWith("/9j/");
  if (mimeType === "image/png") return data.startsWith("iVBORw0KGgo");
  return mimeType === "image/webp" && data.startsWith("UklGR") && atob(data.slice(0, 16)).slice(8) === "WEBP";
}

/** Worker-to-inbox attachments travel in independently sealed relay frames. A whole
 * number of base64 triplets lets the browser join the chunks without re-encoding. */
export const INBOX_IMAGE_CHUNK_BYTES = 384 * 1024;
export const MAX_INBOX_IMAGE_BYTES = 12 * 1024 * 1024;
export const MAX_INBOX_BATCH_BYTES = 24 * 1024 * 1024;
export interface InboxImage {
  id: number;
  name: string;
  mimeType: ChatImage["mimeType"] | "image/gif";
  size: number;
  caption: string;
  available: boolean;
}

export function rasterImageType(bytes: Uint8Array): InboxImage["mimeType"] | undefined {
  const starts = (signature: number[], offset = 0) => signature.every((b, i) => bytes[offset + i] === b);
  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (starts([0xff, 0xd8, 0xff])) return "image/jpeg";
  const tag = (start: number, end: number) => String.fromCharCode(...bytes.subarray(start, end));
  if (tag(0, 4) === "RIFF" && tag(8, 12) === "WEBP") return "image/webp";
  if (["GIF87a", "GIF89a"].includes(tag(0, 6))) return "image/gif";
}
