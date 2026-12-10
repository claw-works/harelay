import { effect, signal } from "@preact/signals-core";
import { agentReady, type Store } from "./store";

/**
 * Messages typed while a turn runs, by sessionKey: sent one at a time whenever the session is idle again.
 * A failed send stops that session's queue until `retry`. shortcut: in memory only, lost on reload; persist if users ask.
 */
export function createQueue(store: Store, send: (agentId: string, sid: string, text: string) => Promise<void>, onError: (e: unknown) => void) {
  const queued = signal<Record<string, string[]>>({});
  const stalled = signal<Record<string, true>>({});
  const flying = new Set<string>();
  // after a send, wait for that turn to end: until then the session can still look idle
  const gate = new Map<string, { epoch: string; seq: number }>();
  const put = <T>(sig: { value: Record<string, T> }, key: string, v: T | undefined) => {
    const { [key]: _old, ...rest } = sig.value;
    sig.value = v === undefined ? rest : { ...rest, [key]: v };
  };

  const dispose = effect(() => {
    for (const [key, list] of Object.entries(queued.value)) {
      const s = store.sessions.value[key];
      if (!s || flying.has(key) || stalled.value[key] || !(s.state === "idle" || s.state === "dormant") || !agentReady(store.agents.value[s.agentId])) continue;
      const g = gate.get(key);
      if (g && g.epoch === s.epoch && !s.events.some((e) => e.seq > g.seq && e.ev.k === "turn_end")) continue;
      const text = list[0];
      flying.add(key);
      gate.set(key, { epoch: s.epoch, seq: s.lastSeq });
      send(s.agentId, s.sid, text).then(
        () => { const rest = (queued.peek()[key] ?? []).slice(1); flying.delete(key); put(queued, key, rest.length ? rest : undefined); },
        (e) => { gate.delete(key); flying.delete(key); put(stalled, key, true); onError(e); },
      );
    }
  });

  return {
    queued,
    stalled,
    add(key: string, text: string) { put(queued, key, [...(queued.peek()[key] ?? []), text]); },
    remove(key: string, index: number) {
      if (index === 0 && flying.has(key)) return; // already on its way
      const rest = (queued.peek()[key] ?? []).filter((_, i) => i !== index);
      put(queued, key, rest.length ? rest : undefined);
      if (!rest.length) put(stalled, key, undefined);
    },
    retry(key: string) { put(stalled, key, undefined); },
    dispose,
  };
}

export type Queue = ReturnType<typeof createQueue>;
