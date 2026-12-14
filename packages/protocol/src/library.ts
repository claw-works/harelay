// Raw chunks fit in one encrypted relay frame after both layers of base64 encoding.
export const LIBRARY_CHUNK = 192 * 1024;
export const DEFAULT_LIBRARY_LIMIT = 50 * 1024 * 1024;
export type LibraryKind = "upload" | "output";
export interface LibraryFile {
  id: string;
  name: string;
  size: number;
  hash: string;
  kind: LibraryKind;
  created: number;
  version: number;
  project: string | null;
  sid: string | null;
  path?: string;
  sourceTitle?: string;
  sourceArchived?: boolean;
  task?: boolean;
}

export type LibraryEntry =
  { type: "folder"; name: string } | { type: "file"; name: string; file: LibraryFile };
export type LibraryOperation =
  | { action: "mkdir"; folder: string; name: string }
  | { action: "rmdir"; folder: string }
  | { action: "move_folder"; folder: string; parent: string; name: string }
  | { action: "move_file"; folder: string; parent: string; id: string };

export type LibraryRequest =
  | { t: "library_begin"; reqId: string; id: string; name: string; size: number; hash: string }
  | { t: "library_chunk"; reqId: string; id: string; offset: number; data: string }
  | { t: "library_finish"; reqId: string; id: string; folder?: string }
  | {
      t: "library_list";
      reqId: string;
      kind: LibraryKind | "references";
      project?: string | null;
      sid?: string;
      before?: number;
    }
  | { t: "library_browse"; reqId: string; folder: string; after?: string; kind?: LibraryKind; project?: string | null }
  | { t: "library_manage"; reqId: string; operation: LibraryOperation }
  | { t: "library_read"; reqId: string; id: string; offset: number; sid?: string }
  | { t: "library_detach"; reqId: string; sid: string; id: string }
  | { t: "library_remove"; reqId: string; id: string }
  | { t: "library_assign"; reqId: string; id: string; project: string };
export type LibraryResponse =
  | { t: "library_offset"; reqId: string; offset: number }
  | { t: "library_file"; reqId: string; file: LibraryFile }
  | { t: "library_page"; reqId: string; files: LibraryFile[]; next?: number }
  | { t: "library_directory"; reqId: string; path: string; entries: LibraryEntry[]; next?: string }
  | { t: "library_data"; reqId: string; data: string };

// Native harnesses replay their own user messages after restart. Keep a small, readable
// manifest in that text so references survive replay and the UI can rebuild file cards.
export const ATTACHMENT_MARK = "\n\n[harelay 附件 · 本机只读路径，可用 fetch_attachment 取到工作目录]\n";
export type FileRef = Pick<LibraryFile, "id" | "name" | "size" | "hash">;
export interface Attachment extends FileRef {
  path: string;
}
export function splitAttachments(text: string): { text: string; files: Attachment[] } {
  // Some native histories trim leading whitespace on an attachment-only message.
  if (text.startsWith(ATTACHMENT_MARK.trimStart())) text = "\n\n" + text;
  const index = text.lastIndexOf(ATTACHMENT_MARK);
  if (index >= 0) {
    try {
      const files = JSON.parse(text.slice(index + ATTACHMENT_MARK.length));
      if (
        Array.isArray(files) &&
        files.length &&
        files.every(
          (f) =>
            f &&
            typeof f.name === "string" &&
            f.name.length <= 240 &&
            /^[a-f0-9-]{36}$/.test(f.id) &&
            typeof f.hash === "string" &&
            /^[0-9a-f]{64}$/.test(f.hash) &&
            Number.isSafeInteger(f.size) &&
            f.size >= 0 &&
            typeof f.path === "string",
        )
      )
        return { text: text.slice(0, index), files };
    } catch {
      /* ordinary user text */
    }
  }
  return { text, files: [] };
}
