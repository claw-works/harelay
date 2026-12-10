import type { SeqEvent } from "@harelay/protocol";
import { recentEvents } from "./store";

export const HISTORY_PAGE_SIZE = 40;
const SESSION_BYTES = 96 * 1024;
const SESSION_COUNT = 12;

export interface Snapshot { epoch: string; events: SeqEvent[] }
export interface TranscriptCache {
  load(agentId: string, sid: string): Promise<Snapshot | undefined>;
  save(agentId: string, sid: string, snapshot: Snapshot): Promise<void>;
  forget(agentId: string, sid?: string): Promise<void>;
}

/** Only the selected session is read. Tabs on this origin share one bounded LRU. */
export function createTranscriptCache(owner: string): TranscriptCache {
  let opening: Promise<IDBDatabase> | undefined;
  function open() {
    if (!opening) {
      opening = new Promise<IDBDatabase>((resolve, reject) => {
        const req = indexedDB.open("harelay.history", 1);
        let abandoned = false;
        const fail = () => { abandoned = true; clearTimeout(timeout); reject(new Error("history unavailable")); };
        const timeout = setTimeout(fail, 800);
        req.onblocked = req.onerror = fail;
        req.onupgradeneeded = () => {
          const store = req.result.createObjectStore("transcripts", { keyPath: ["owner", "agentId", "sid"] });
          store.createIndex("touched", "touched");
        };
        req.onsuccess = () => {
          clearTimeout(timeout);
          const db = req.result;
          if (abandoned) { db.close(); return; }
          db.onversionchange = () => { db.close(); opening = undefined; };
          resolve(db);
        };
      }).catch((e) => { opening = undefined; throw e; });
    }
    return opening;
  }

  async function write(fn: (store: IDBObjectStore) => void) {
    try {
      const db = await open();
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction("transcripts", "readwrite");
        tx.oncomplete = () => resolve();
        tx.onabort = tx.onerror = () => reject(tx.error);
        fn(tx.objectStore("transcripts"));
      });
    } catch { /* private mode, quota, or an unavailable database: sync still works */ }
  }

  return {
    async load(agentId, sid) {
      let snapshot: Snapshot | undefined;
      await write((store) => {
        const key = [owner, agentId, sid];
        const get = store.get(key);
        get.onsuccess = () => {
          const row = get.result;
          if (!row) return;
          const events: SeqEvent[] = row.events;
          if (typeof row.epoch !== "string" || !row.epoch || !Array.isArray(events) || !events.length ||
            events.length > HISTORY_PAGE_SIZE || !events.every((e, i) => Number.isSafeInteger(e?.seq) && e.seq > 0 &&
              typeof e.ev?.k === "string" && (!i || e.seq === events[i - 1].seq + 1))) {
            store.delete(key);
            return;
          }
          snapshot = { epoch: row.epoch, events };
          store.put({ ...row, touched: Date.now() });
        };
      });
      return snapshot;
    },
    async save(agentId, sid, { epoch, events }) {
      if (!epoch) return;
      const tail = recentEvents(events, HISTORY_PAGE_SIZE, SESSION_BYTES);
      if (!tail.length) return;
      await write((store) => {
        const get = store.get([owner, agentId, sid]);
        get.onsuccess = () => {
          const previous = get.result;
          if (previous?.epoch === epoch && previous.events?.at(-1)?.seq >= tail[tail.length - 1].seq) return;
          store.put({ owner, agentId, sid, epoch, events: tail, touched: Date.now() });
          const count = store.count();
          count.onsuccess = () => {
            let excess = count.result - SESSION_COUNT;
            if (excess <= 0) return;
            const oldest = store.index("touched").openKeyCursor();
            oldest.onsuccess = () => {
              const cursor = oldest.result;
              if (!cursor) return;
              store.delete(cursor.primaryKey);
              if (--excess > 0) cursor.continue();
            };
          };
        };
      });
    },
    forget(agentId, sid) {
      return write((store) => store.delete(sid === undefined
        ? IDBKeyRange.bound([owner, agentId], [owner, agentId, []])
        : [owner, agentId, sid]));
    },
  };
}
