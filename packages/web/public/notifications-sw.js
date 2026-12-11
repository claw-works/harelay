// Each paired worker has its own PushManager registration and VAPID key.
const workerId = new URL(self.registration.scope).pathname.split("/")[2];
const sessionPath = (data) => {
  if (!/^[\w-]{43}$/.test(workerId) || !/^[\w-]{1,128}$/.test(data?.sid ?? "")) return "/inbox";
  const params = new URLSearchParams({ notice: data.kind });
  if (data.kind === "approval" && typeof data.approvalId === "string") params.set("approval", data.approvalId);
  return "/s/" + workerId + "/" + encodeURIComponent(data.sid) + "#" + params;
};

// Keep only routing metadata so dismissed notifications can still be found in the message centre.
async function rememberNotice(data) {
  if (!["approval", "failure", "test"].includes(data?.kind)) return;
  const id = crypto.randomUUID();
  const notice = { id, agentId: workerId, kind: data.kind, at: Date.now() };
  if (data.kind !== "test") {
    if (sessionPath(data) === "/inbox") return;
    notice.sid = data.sid;
    if (data.kind === "approval") notice.approvalId = data.approvalId;
  }
  const cache = await caches.open("harelay-notifications-v1");
  await cache.put(self.registration.scope + id, Response.json(notice));
  const keys = await cache.keys();
  await Promise.all(keys.slice(0, Math.max(0, keys.length - 50)).map((key) => cache.delete(key)));
  const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  for (const client of windows) client.postMessage({ t: "inbox_changed" });
}

self.addEventListener("push", (event) => {
  let data;
  try {
    data = event.data?.json();
  } catch {
    /* A delivery with no usable payload still opens the inbox. */
  }
  const title =
    data?.kind === "approval"
      ? "harelay · 等待审批"
      : data?.kind === "failure"
        ? "harelay · 任务失败"
        : data?.kind === "images" ? "harelay · 收到图片"
        : data?.kind === "automation" ? "harelay · 自动化执行结果" : "harelay · 系统通知";
  const path = data && (data.kind === "approval" || data.kind === "failure") ? sessionPath(data) : "/inbox";
  event.waitUntil(
    Promise.all([
      rememberNotice(data).catch(() => {}),
      self.registration.showNotification(title, {
        body: data?.kind === "test" ? "此浏览器已收到测试通知。" : "点按查看并处理。",
        icon: "/icon-192.png",
        tag: data?.kind === "images" || data?.kind === "automation" ? data.kind + "-" + workerId + "-" + data.sid : path,
        data: { path },
      }),
    ]),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = new URL(event.notification.data?.path || "/inbox", self.location.origin);
  if (url.origin !== self.location.origin) return;
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      const existing = windows.find((c) => c.url === url.href);
      if (existing) {
        await existing.focus();
        existing.postMessage({ t: "open_notice", path: url.pathname + url.hash });
      } else {
        await self.clients.openWindow(url.href);
      }
    })(),
  );
});

self.addEventListener("pushsubscriptionchange", (event) => {
  if (!event.newSubscription && event.oldSubscription?.options && Notification.permission === "granted") {
    event.waitUntil(self.registration.pushManager.subscribe(event.oldSubscription.options));
  }
});
