import { createHash } from "node:crypto";
import type { Database } from "bun:sqlite";
import { imagePreviews, MAX_IMAGE_BYTES, type ChatImage, type HarnessEvent, type ImagePreview } from "@harelay/protocol";
import { HarelayError } from "./errors";

/** Native history can replay the image bytes, but has no harelay attachment ID. */
export function replayPicture(data: unknown): ImagePreview {
  if (typeof data !== "string" || !data.length || data.length > 4 * Math.ceil(MAX_IMAGE_BYTES / 3)) return {};
  return { originalId: createHash("sha256").update(data).digest("hex") };
}

export class ChatPictures {
  constructor(private db: Database) {
    db.exec(`CREATE TABLE IF NOT EXISTS chat_pictures (
      sid TEXT NOT NULL, id TEXT NOT NULL, mimeType TEXT NOT NULL, bytes BLOB NOT NULL, preview TEXT NOT NULL,
      UNIQUE(sid, id))`);
  }

  save(sid: string, images: ChatImage[]): ImagePreview[] {
    return this.db.transaction(() => {
      const previews = images.map(({ data, mimeType, preview }) => {
        const { originalId } = replayPicture(data);
        if (originalId) this.db.run("INSERT OR REPLACE INTO chat_pictures VALUES (?,?,?,?,?)",
          [sid, originalId, mimeType, Buffer.from(data, "base64"), preview]);
        return { originalId, preview };
      });
      // The most recent 128 pictures occupy at most 60 MiB of full-size image data.
      this.db.run("DELETE FROM chat_pictures WHERE rowid IN (SELECT rowid FROM chat_pictures ORDER BY rowid DESC LIMIT -1 OFFSET 128)");
      return previews;
    }).immediate();
  }

  restore(sid: string, ev: Extract<HarnessEvent, { k: "user_text" }>): HarnessEvent {
    const images = ev.images ?? (ev.image ? [ev.image] : []);
    if (!images.some(i => i.originalId && !i.preview)) return ev;
    return { ...ev, ...imagePreviews(images.map(image => {
      if (image.preview || !image.originalId) return image;
      const row = this.db.query<{preview:string}, [string,string]>(
        "SELECT preview FROM chat_pictures WHERE sid=? AND id=?").get(sid, image.originalId);
      return row ? { ...image, preview: row.preview } : {};
    })) };
  }

  read(sid: string, id: string) {
    if (typeof sid !== "string" || typeof id !== "string" || !/^[a-f0-9]{64}$/.test(id))
      throw new HarelayError("bad_request", "图片编号无效");
    const row = this.db.query<{bytes: Uint8Array; mimeType: ChatImage["mimeType"]}, [string,string]>(
      "SELECT bytes,mimeType FROM chat_pictures WHERE sid=? AND id=?").get(sid, id);
    if (!row) throw new HarelayError("not_found", "工作机未保留这张大图");
    return { mimeType: row.mimeType, data: Buffer.from(row.bytes).toString("base64") };
  }
}
