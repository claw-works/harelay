import { closeSync, constants, fstatSync, openSync, readSync, statSync } from "node:fs";
import { basename, resolve } from "node:path";
import {
  MAX_IMAGES_PER_MESSAGE,
  MAX_INBOX_BATCH_BYTES,
  MAX_INBOX_IMAGE_BYTES,
  rasterImageType,
  type InboxImage,
} from "@harelay/protocol";
import { HarelayError } from "./errors";
import { isWithin, realpathPlain } from "./paths";

export interface ImageFile {
  name: string;
  mimeType: InboxImage["mimeType"];
  bytes: Buffer;
}

/** cwd is the canonical directory fixed by the worker when launching this session. */
export function readInboxImages(cwd: string, paths: unknown): ImageFile[] {
  if (!Array.isArray(paths) || !paths.length || paths.length > MAX_IMAGES_PER_MESSAGE)
    throw new HarelayError("bad_request", `一次可发送 1–${MAX_IMAGES_PER_MESSAGE} 张图片`);
  let total = 0;
  return paths.map((input) => {
    if (typeof input !== "string" || !input || input.length > 4096 || input.includes("\0"))
      throw new HarelayError("bad_request", "图片路径无效");
    const file = realpathPlain(resolve(cwd, input));
    if (!isWithin(cwd, file)) throw new HarelayError("forbidden", "请选择当前会话工作目录内的图片");
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const st = fstatSync(fd);
      const current = realpathPlain(file);
      const linked = statSync(current);
      if (!isWithin(cwd, current) || st.ino !== linked.ino || st.dev !== linked.dev || !st.isFile())
        throw new HarelayError("forbidden", "图片路径已改变或不是普通文件");
      total += st.size;
      if (!st.size || st.size > MAX_INBOX_IMAGE_BYTES || total > MAX_INBOX_BATCH_BYTES)
        throw new HarelayError("too_large", "请选择非空图片，每张最多 12 MiB，每条消息合计最多 24 MiB");
      const bytes = Buffer.alloc(st.size);
      let pos = 0;
      while (pos < bytes.length) {
        const n = readSync(fd, bytes, pos, bytes.length - pos, pos);
        if (!n) throw new HarelayError("conflict", "读取期间图片发生变化，请重新发送");
        pos += n;
      }
      const mimeType = rasterImageType(bytes);
      if (!mimeType) throw new HarelayError("bad_request", "支持 PNG、JPEG、WebP 和 GIF 图片");
      return { name: basename(file), mimeType, bytes };
    } finally {
      closeSync(fd);
    }
  });
}
