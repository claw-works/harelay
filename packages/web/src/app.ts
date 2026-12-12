import { effect, signal } from "@preact/signals";
import { deviceIdOf } from "@harelay/protocol";
import { renewedSubscription, unsubscribePush } from "./lib/browser-push";
import { forgetNotices } from "./lib/notification-history";
import { createTranscriptCache } from "./lib/transcript-cache";
import { createStore } from "./lib/store";
import { Net, RequestError } from "./lib/net";
import { createQueue, type Queue } from "./lib/queue";
import { loadAgents, loadCache, loadOrCreateIdentity, removeAgent as forgetAgent, saveAgent, type SavedAgent } from "./lib/storage";

const ACTIVE_AGENT_KEY = "harelay.activeAgent";
export const store = createStore();
export const visibleTranscript = signal<string | null>(null);
export const banner = signal<{ tone: "error" | "info"; text: string } | null>(null);

import { groupMail } from "./lib/group-mail";
let mail:ReturnType<typeof groupMail>;
export const getGroupMail=()=>mail;
let net: Net;
export const getNet = () => net;
let queue: Queue;
export const getQueue = () => queue;

export function initApp() {
  const { identity, reset } = loadOrCreateIdentity(localStorage);
  if (reset) {
    for (const a of loadAgents(localStorage)) forgetAgent(localStorage, a.id); // they cannot recognise the new identity
  }
  if (reset) banner.value = { tone: "error", text: "本机身份已损坏并已重置，需要重新配对所有工作机" };
  net = new Net(identity, store, { cache: localStorage, history: createTranscriptCache(deviceIdOf(identity)) });
  queue = createQueue(store, (agentId, sid, text, images) => net.send(agentId, sid, text, images), (e) => {
    banner.value = { tone: "error", text: `排队的消息没有发出：${e instanceof Error ? e.message : String(e)}` };
  });
  effect(() => {
    const keys = Object.keys(queue.queued.value);
    if (visibleTranscript.value) keys.push(visibleTranscript.value);
    net.setTranscripts(keys);
  });
  for (const a of loadAgents(localStorage)) {
    net.addAgent(a);
    // shown at once, unconfirmed until the first refresh once online
    const c = loadCache(localStorage, a.id);
    if (c) { store.applyIndex(a.id, c.index, true, c.indexTag); store.restoreTabs(a.id, c.openTabs, c.activeTab); }
  }
  store.setActiveAgent(localStorage.getItem(ACTIVE_AGENT_KEY));
  effect(() => { const id = store.activeAgentId.value; if (id) localStorage.setItem(ACTIVE_AGENT_KEY, id); });
  window.addEventListener("pagehide", () => net.flushCaches());
  document.addEventListener("visibilitychange", () => { if (document.hidden) net.flushCaches(); });
  const checked = new Map<string, string>();
  effect(() => {
    for (const agent of Object.values(store.agents.value)) {
      const push = agent.push;
      if (!agent.reachable || agent.relayStatus !== "online" || !push?.binding) { checked.delete(agent.id); continue; }
      if (checked.get(agent.id) === push.binding) continue;
      checked.set(agent.id, push.binding);
      void renewedSubscription(agent.id, push).then(subscription => {
        if (subscription) return net.request(agent.id, {t:"set_push", subscription, renewIf:push.binding});
      }).catch(() => checked.delete(agent.id));
    }
  });
  net.start();
  mail=groupMail(net,store);
}

export function rememberAgent(a: SavedAgent) { saveAgent(localStorage, a); }
export function deleteAgent(id: string) {
  void forgetNotices(id).catch(() => {});
  void unsubscribePush(id).catch(() => {});
  net.removeAgent(id);
  forgetAgent(localStorage, id);
}

/** Runs an action and turns failures into the top banner. */
export async function run<T>(fn: () => Promise<T>): Promise<T | undefined> {
  try {
    const r = await fn();
    banner.value = null;
    return r;
  } catch (e) {
    banner.value = { tone: "error", text: e instanceof RequestError || e instanceof Error ? e.message : String(e) };
    return undefined;
  }
}

export const shortId = (id: string) => id.slice(0, 12);
