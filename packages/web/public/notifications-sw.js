// Each paired worker has its own PushManager registration and VAPID key.
const workerId = new URL(self.registration.scope).pathname.split("/")[2];
const sessionPath = (data) => {
  if (!/^[\w-]{43}$/.test(workerId) || !/^[\w-]{1,128}$/.test(data?.sid ?? "")) return "/inbox";
  const params = new URLSearchParams({ notice: data.kind });
  if (data.kind === "approval" && typeof data.approvalId === "string") params.set("approval", data.approvalId);
  return "/s/" + workerId + "/" + encodeURIComponent(data.sid) + "#" + params;
};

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
        : "harelay · 系统通知";
  const path = data && (data.kind === "approval" || data.kind === "failure") ? sessionPath(data) : "/inbox";
  event.waitUntil(
    self.registration.showNotification(title, {
      body: data?.kind === "test" ? "此浏览器已收到测试通知。" : "点按查看并处理。",
      icon: "/icon-192.png",
      tag: path,
      data: { path },
    }),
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
