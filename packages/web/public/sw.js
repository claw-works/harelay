// Keep one public entry page for launches from the home screen. Hashed scripts and styles use the browser's HTTP cache.
const cacheName = "harelay-mobile-launch";
const entry = "/index.html";

async function saveEntry(response) {
  if (!response.ok || response.redirected || !response.headers.get("content-type")?.includes("text/html")
    || response.headers.get("cache-control")?.includes("no-store")) return;
  const copy = response.clone();
  await (await caches.open(cacheName)).put(entry, copy);
}

self.addEventListener("install", (event) => {
  event.waitUntil(fetch(entry, { cache: "no-cache" }).then(saveEntry));
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== "GET" || request.mode !== "navigate" || url.origin !== self.location.origin) return;
  const home = url.pathname === "/" || url.pathname === entry;
  if (!home && !/^\/(?:m\/[^/]+|(?:s|g)\/[^/]+\/[^/]+|groups\/new\/[^/]+|all|pair|inbox|search)$/.test(url.pathname)) return;

  const online = fetch(request);
  if (home && !url.search) event.waitUntil(online.then(saveEntry).catch(() => {}));
  event.respondWith(online.catch(async (error) => {
    const cached = await caches.match(entry, { cacheName });
    if (cached) return cached;
    throw error;
  }));
});
