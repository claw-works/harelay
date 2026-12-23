import { LIBRARY_CHUNK, ready, sodium, type LibraryFile } from "@harelay/protocol";
import { RequestError, type Net } from "./net";

export type FileRef = Pick<LibraryFile, "id" | "name" | "size">;
export function fileSize(n: number) {
  if (n < 1024) return n + " B";
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KiB";
  if (n < 1024 ** 3) return (n / (1024 * 1024)).toFixed(1) + " MiB";
  return (n / 1024 ** 3).toFixed(1) + " GiB";
}
async function sha256(file: Blob) {
  await ready;
  const state = sodium.crypto_hash_sha256_init();
  try {
    for (let i = 0; i < file.size; i += LIBRARY_CHUNK)
      sodium.crypto_hash_sha256_update(
        state,
        new Uint8Array(await file.slice(i, i + LIBRARY_CHUNK).arrayBuffer()),
      );
  } catch (e) {
    sodium.crypto_hash_sha256_final(state);
    throw e;
  }
  return sodium.to_hex(sodium.crypto_hash_sha256_final(state));
}
const variant = () => sodium.base64_variants.ORIGINAL;
export async function uploadFile(
  net: Net,
  worker: string,
  limit: number,
  file: File,
  progress: (note: string) => void,
  folder = "",
) {
  if (file.size > limit) throw Error("单个文件最多 " + fileSize(limit));
  progress("正在校验 " + file.name);
  const hash = await sha256(file);
  const key = "harelay.upload." + JSON.stringify(folder ? [worker, folder, file.name, hash] : [worker, file.name, hash]);
  let id = crypto.randomUUID() as string;
  try {
    id = localStorage.getItem(key) ?? id;
    localStorage.setItem(key, id);
  } catch {}
  const resume = () =>
    net.request(worker, { t: "library_begin", id, name: file.name, size: file.size, hash });
  const begin = await resume().catch(async (e) => {
    if (!(e instanceof RequestError && e.code === "conflict")) throw e;
    id = crypto.randomUUID();
    try {
      localStorage.setItem(key, id);
    } catch {}
    return resume();
  });
  if (begin.t !== "library_offset") throw Error("工作机未确认上传");
  let offset = begin.offset;
  while (offset < file.size) {
    progress(file.name + " · " + Math.floor((100 * offset) / file.size) + "%");
    const bytes = new Uint8Array(await file.slice(offset, offset + LIBRARY_CHUNK).arrayBuffer());
    const r = await net.request(worker, {
      t: "library_chunk",
      id,
      offset,
      data: sodium.to_base64(bytes, variant()),
    });
    if (r.t !== "library_offset" || r.offset <= offset || r.offset > file.size)
      throw Error("工作机返回了无效上传位置");
    offset = r.offset;
  }
  const end = await net.request(worker, { t: "library_finish", id, folder }, 90_000);
  if (end.t !== "library_file" || end.file.hash !== hash) throw Error("文件上传未完成");
  try {
    localStorage.removeItem(key);
  } catch {}
  return end.file;
}
export async function readLibraryFile(
  net: Net,
  worker: string,
  file: FileRef,
  sid?: string,
  expectedHash?: string,
  signal?: AbortSignal,
) {
  await ready;
  const parts: ArrayBuffer[] = [];
  for (let offset = 0; offset < Math.max(1,file.size); offset += LIBRARY_CHUNK) {
    signal?.throwIfAborted();
    const r = await net.request(worker, { t: "library_read", id: file.id, offset, sid });
    signal?.throwIfAborted();
    if (r.t !== "library_data") throw Error("工作机未返回文件数据");
    const bytes = sodium.from_base64(r.data, variant());
    if (bytes.length !== Math.min(LIBRARY_CHUNK, file.size - offset)) throw Error("文件下载不完整");
    parts.push(Uint8Array.from(bytes).buffer);
  }
  const blob = new Blob(parts, { type: "application/octet-stream" });
  if (expectedHash && (await sha256(blob)) !== expectedHash) throw Error("下载文件校验失败");
  return blob;
}
export async function downloadFile(net: Net, worker: string, file: FileRef, sid?: string, expectedHash?: string) {
  const blob = await readLibraryFile(net, worker, file, sid, expectedHash);
  downloadBlob(blob, file.name);
}

export function downloadBlob(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob),
    a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
