import type { GroupPost } from "@harelay/protocol";
import { signal } from "@preact/signals-core";
import { RequestError, type Net } from "./net";
import { agentReady, type Store } from "./store";

const CHUNK = 192 * 1024;
export const MAX_GROUP_FILE = 2 * 1024 * 1024;
async function digest(bytes: ArrayBuffer) {
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join("");
}
function encode(bytes: Uint8Array) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(binary);
}
export async function getGroupFile(net: Net, host: string, group: string, file: NonNullable<GroupPost["file"]>) {
  if (file.size > MAX_GROUP_FILE || file.size <= 0) throw Error("附件大小无效");
  const bytes = new Uint8Array(file.size);
  for (let offset = 0; offset < file.size; offset += CHUNK) {
    const r = await net.request(host, { t: "group_file", group, hash: file.hash, offset });
    if (r.t !== "group_chunk") throw Error("无法读取附件");
    const part = atob(r.data);
    if (part.length !== Math.min(CHUNK, file.size - offset)) throw Error("附件数据不完整");
    for (let i = 0; i < part.length; i++) bytes[offset + i] = part.charCodeAt(i);
  }
  if ((await digest(bytes.buffer)) !== file.hash) throw Error("附件校验失败");
  const url = URL.createObjectURL(new Blob([bytes], { type: "application/octet-stream" }));
  const a = document.createElement("a");
  a.download = file.name;
  a.href = url;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}
interface Outgoing {
  id: string;
  host: string;
  group: string;
  paired: number;
  timestamp: number;
  post: GroupPost;
  file?: File;
  error?: string;
}
export const waitingPosts = signal<Omit<Outgoing, "file">[]>([]);
let opening: Promise<IDBDatabase> | undefined;
function database(owner: string) {
  return (opening ??= new Promise<IDBDatabase>((resolve, reject) => {
    const r = indexedDB.open("harelay.group-outbox." + owner, 1);
    r.onupgradeneeded = () => r.result.createObjectStore("outbox", { keyPath: "id" });
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => {
      opening = undefined;
      reject(r.error);
    };
  }));
}
async function access<T>(owner: string, fn: (s: IDBObjectStore) => IDBRequest<T>) {
  const db = await database(owner);
  return new Promise<T>((resolve, reject) => {
    const tx = db.transaction("outbox", "readwrite"),
      request = fn(tx.objectStore("outbox"));
    tx.oncomplete = () => resolve(request.result);
    tx.onerror = tx.onabort = () => reject(tx.error);
  });
}
export function groupMail(net: Net, store: Store) {
  const owner = net.deviceId;
  let busy = false;
  const items = async () =>
    ((await access(owner, (s) => s.getAll())) as Outgoing[]).sort((a, b) => a.timestamp - b.timestamp);
  const publish = async () => {
    waitingPosts.value = (await items()).map(({ file, ...meta }) => meta);
  };
  const flush = async () => {
    if (busy) return;
    busy = true;
    try {
      const delayed = new Set<string>();
      for (const item of await items()) {
        const a = store.agents.peek()[item.host];
        if (!a || a.pairedAt !== item.paired) {
          await access(owner, (s) => s.delete(item.id));
          continue;
        }
        const key = item.host + "/" + item.group;
        if (item.error || !agentReady(a) || delayed.has(key)) continue;
        try {
          if (item.file && item.post.file) {
            const bytes = new Uint8Array(await item.file.arrayBuffer());
            for (let offset = 0; offset < bytes.length; offset += CHUNK)
              await net.request(item.host, {
                t: "group_file",
                group: item.group,
                offset,
                size: bytes.length,
                hash: item.post.file.hash,
                data: encode(bytes.subarray(offset, offset + CHUNK)),
              });
          }
          await net.request(item.host, { t: "group_post", group: item.group, post: item.post });
          await access(owner, (s) => s.delete(item.id));
        } catch (e) {
          if (e instanceof RequestError && (e.code === "timeout" || e.code === "offline")) delayed.add(key);
          else await access(owner, (s) => s.put({ ...item, error: e instanceof Error ? e.message : String(e) }));
        }
      }
      await publish();
    } finally {
      busy = false;
    }
  };
  const wake = () => {
    void flush().catch(() => {});
  };
  void publish()
    .then(wake)
    .catch(() => {});
  window.addEventListener("online", wake);
  window.addEventListener("focus", wake);
  const channel = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel("harelay.group-mail." + owner);
  if (channel) channel.onmessage = wake;
  setInterval(() => {
    if (waitingPosts.peek().length) wake();
  }, 4000);
  return {
    async send(host: string, group: string, post: GroupPost, file?: File) {
      const agent = store.agents.peek()[host];
      if (!agent) throw Error("浏览器尚未配对托管机");
      if (file) {
        if (!file.size || file.size > MAX_GROUP_FILE) throw Error("请选择 2 MiB 以内的非空附件");
        post = { ...post, file: { name: file.name, size: file.size, hash: await digest(await file.arrayBuffer()) } };
      }
      if ((await items()).length >= 64) throw Error("待发消息已满，请等待托管机上线");
      await access(owner, (s) =>
        s.put({
          id: post.id,
          host,
          group,
          paired: agent.pairedAt,
          timestamp: Date.now(),
          post,
          file,
        } satisfies Outgoing),
      );
      await publish();
      wake();
      channel?.postMessage("changed");
    },
    async retry(id: string) {
      const item = (await items()).find(item=>item.id===id);
      if (!item?.error) return;
      delete item.error;
      await access(owner,s=>s.put(item));
      await publish();
      wake();
      channel?.postMessage("changed");
    },
    async discard(id: string) {
      await access(owner, (s) => s.delete(id));
      await publish();
      channel?.postMessage("changed");
    },
  };
}
