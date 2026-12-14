import { APPROVAL_LEVELS, generateIdentity, identityFromJson, identityToJson, type DeviceId, type Identity, type Index, type IndexSession } from "@harelay/protocol";

/** The subset of Web Storage we use; localStorage in the browser, memoryKV() in tests. */
export interface KV {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface SavedAgent { id: DeviceId; name: string; relay: string; pairedAt: number }

const ID_KEY = "harelay.identity";
const AGENTS_KEY = "harelay.agents";

function validIdentity(i: Identity): boolean {
  const { publicKey: pk, privateKey: sk } = i;
  return pk.length === 32 && sk.length === 64 && sk.subarray(32).every((b, n) => b === pk[n]);
}

/** A corrupted identity is replaced (pairings must be redone) rather than bricking the app; `reset` says so. */
export function loadOrCreateIdentity(kv: KV): { identity: Identity; reset: boolean } {
  const raw = kv.getItem(ID_KEY);
  if (raw) {
    try {
      const identity = identityFromJson(JSON.parse(raw));
      if (validIdentity(identity)) return { identity, reset: false };
    } catch { /* fall through */ }
  }
  const identity = generateIdentity();
  kv.setItem(ID_KEY, JSON.stringify(identityToJson(identity)));
  return { identity, reset: raw !== null };
}

const isSavedAgent = (a: any): a is SavedAgent =>
  !!a && typeof a.id === "string" && typeof a.name === "string" && typeof a.relay === "string" && typeof a.pairedAt === "number";

export function loadAgents(kv: KV): SavedAgent[] {
  try {
    const list = JSON.parse(kv.getItem(AGENTS_KEY) ?? "[]");
    return Array.isArray(list) ? list.filter(isSavedAgent) : [];
  } catch {
    return [];
  }
}

export function saveAgent(kv: KV, a: SavedAgent): void {
  kv.setItem(AGENTS_KEY, JSON.stringify([...loadAgents(kv).filter((x) => x.id !== a.id), a]));
}

export function removeAgent(kv: KV, id: DeviceId): void {
  kv.setItem(AGENTS_KEY, JSON.stringify(loadAgents(kv).filter((x) => x.id !== id)));
  kv.removeItem(cacheKey(id));
}

/** Drops malformed rows; null when the shape is wrong. Used for agent replies and for the cache alike. */
export function cleanIndex(x: any): Index | null {
  if (!x || !Array.isArray(x.projects) || !Array.isArray(x.bots) || !Array.isArray(x.sessions)) return null;
  const str = (v: unknown) => typeof v === "string";
  return {
    ...(Array.isArray(x.groups) && {groups: x.groups.filter((g:any)=>g && str(g.id) && str(g.name) && Number.isSafeInteger(g.pending))}),
    ...(Array.isArray(x.tasks) && {tasks: x.tasks.filter((t: any) => t && str(t.id) && str(t.name) && str(t.status))}),
    ...(Array.isArray(x.results) && {results: x.results.filter((r: any) => r && Number.isSafeInteger(r.id) && Number.isFinite(r.at) && str(r.taskId) && str(r.name) && str(r.preview) && str(r.status))}),
    projects: x.projects.filter((p: any) => p && str(p.id) && str(p.name) && str(p.path)),
    bots: x.bots.filter((b: any) => b && str(b.id) && str(b.name) && str(b.harness)),
    sessions: x.sessions
      .filter((l: any) => l && str(l.sid) && str(l.harness) && str(l.cwd) && str(l.state))
      .map((l: any): IndexSession => ({
        ...l, title: str(l.title) ? l.title : "", epoch: str(l.epoch) ? l.epoch : "", lastSeq: typeof l.lastSeq === "number" ? l.lastSeq : 0,
        model: str(l.model) ? l.model : undefined, effort: str(l.effort) ? l.effort : undefined, approval: APPROVAL_LEVELS.includes(l.approval) ? l.approval : undefined,
      })),
  };
}

/** The index and tab metadata for immediate startup; recent transcripts are stored separately in IndexedDB. */
export interface Cache { index: Index; indexTag?: string; openTabs: unknown[]; activeTab: string | null }
const CACHE_MAX = 512 * 1024;
const cacheKey = (agentId: DeviceId) => `harelay.cache.${agentId}`;

export function saveCache(kv: KV, agentId: DeviceId, c: Cache): void {
  let json = JSON.stringify(c);
  if (json.length > CACHE_MAX) json = JSON.stringify({ index: c.index, indexTag: c.indexTag, openTabs: [], activeTab: null });
  try {
    if (json.length > CACHE_MAX) kv.removeItem(cacheKey(agentId)); // a stale cache would be worse than none
    else kv.setItem(cacheKey(agentId), json);
  } catch { /* quota: the cache is only an optimisation */ }
}

export function loadCache(kv: KV, agentId: DeviceId): Cache | null {
  try {
    const c = JSON.parse(kv.getItem(cacheKey(agentId)) ?? "null");
    const index = cleanIndex(c?.index);
    if (!index) return null;
    return { index, ...(typeof c.indexTag === "string" && c.indexTag.length === 43 && { indexTag: c.indexTag }), openTabs: Array.isArray(c.openTabs) ? c.openTabs : [], activeTab: typeof c.activeTab === "string" ? c.activeTab : null };
  } catch {
    return null;
  }
}

export function memoryKV(): KV {
  const m = new Map<string, string>();
  return {
    getItem: (k) => m.get(k) ?? null,
    setItem: (k, v) => { m.set(k, v); },
    removeItem: (k) => { m.delete(k); },
  };
}
