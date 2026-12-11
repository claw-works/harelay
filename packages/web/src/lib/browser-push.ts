import type { BrowserPushSubscription, PushSettings } from "@harelay/protocol";

export const pushSupported = () =>
  window.isSecureContext && "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
const scopeFor = (agentId: string) => new URL(`/push/${encodeURIComponent(agentId)}/`, location.origin).href;

async function registrationFor(agentId: string) {
  if (!("serviceWorker" in navigator)) return;
  const scope = scopeFor(agentId);
  const found = await navigator.serviceWorker.getRegistration(scope);
  // An unregistered scope also matches the general PWA service worker.
  if (found?.scope === scope) return found;
}

export async function localSubscription(agentId: string) {
  const reg = await registrationFor(agentId);
  return reg?.pushManager ? reg.pushManager.getSubscription() : null;
}

async function activated(reg: ServiceWorkerRegistration) {
  if (reg.active?.state === "activated") return;
  const worker = reg.installing ?? reg.waiting ?? reg.active;
  if (!worker) throw Error("浏览器无法启动通知服务");
  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => finish(false), 15000);
    const finish = (ok: boolean) => {
      clearTimeout(timeout);
      worker.removeEventListener("statechange", change);
      if (ok) resolve();
      else reject(Error("浏览器通知服务未能启动，请重试"));
    };
    const change = () => {
      if (worker.state === "activated") finish(true);
      if (worker.state === "redundant") finish(false);
    };
    worker.addEventListener("statechange", change);
    change();
  });
}

export async function subscribePush(agentId: string, publicKey: string): Promise<BrowserPushSubscription> {
  // Request permission in the button's user gesture, before any service-worker or network await.
  if ((await Notification.requestPermission()) !== "granted")
    throw Error("需要允许通知。可在浏览器的网站权限和系统通知设置中开启。");
  const reg = await navigator.serviceWorker.register("/notifications-sw.js", { scope: scopeFor(agentId) });
  await activated(reg);
  const key = Uint8Array.from(atob(publicKey.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
  let sub = await reg.pushManager.getSubscription();
  if (sub) {
    await sub.unsubscribe();
    sub = null;
  }
  sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  const keys = sub.toJSON().keys;
  if (!keys?.auth || !keys.p256dh) throw Error("浏览器未提供推送订阅密钥");
  return { endpoint: sub.endpoint, keys: { auth: keys.auth, p256dh: keys.p256dh } };
}

export async function unsubscribePush(agentId: string) {
  const reg = await registrationFor(agentId);
  if (!reg) return;
  const sub = await reg.pushManager.getSubscription();
  if (sub) await sub.unsubscribe();
  await reg.unregister();
}

/** On reconnect, repair a provider-rotated subscription when this worker still has an opt-in. */
export async function renewedSubscription(agentId: string, settings: PushSettings) {
  if (!settings.binding || !pushSupported() || Notification.permission !== "granted") return;
  const reg = await registrationFor(agentId);
  if (!reg) return;
  void reg.update().catch(() => {}); // The notification scope has no navigations to trigger script updates.
  const sub = await reg.pushManager.getSubscription();
  const keys = sub?.toJSON().keys;
  if (!sub || !keys?.auth || !keys.p256dh) return;
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(sub.endpoint + "\n" + keys.p256dh));
  const binding = Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
  if (binding !== settings.binding)
    return { endpoint: sub.endpoint, keys: { auth: keys.auth, p256dh: keys.p256dh } };
}
