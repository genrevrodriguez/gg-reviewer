const CACHE_VERSION = "recall-nclex-v1.12.3";
const APP_SHELL = [
  "./",
  "./index.html",
  "./styles.css",
  "./app.js",
  "./anki.js",
  "./db.js",
  "./scheduler.js",
  "./formats.js",
  "./manifest.json",
  "./icons/icon.svg",
  "./vendor/fflate-browser.js",
  "./vendor/fzstd.js",
  "./vendor/sql-wasm.js",
  "./vendor/sql-wasm.wasm"
];

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE_VERSION).then((cache) => cache.addAll(APP_SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
  event.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((key) => key.startsWith("recall-nclex-") && key !== CACHE_VERSION).map((key) => caches.delete(key)))).then(() => self.clients.claim()));
});

self.addEventListener("message", (event) => {
  if (event.data?.type === "SKIP_WAITING") self.skipWaiting();
  if (event.data?.type === "FORCE_REFRESH") {
    event.waitUntil((async () => {
      try {
        const keys = await caches.keys();
        await Promise.all(keys.filter((key) => key.startsWith("recall-nclex-")).map((key) => caches.delete(key)));
        const cache = await caches.open(CACHE_VERSION);
        await cache.addAll(APP_SHELL);
        event.ports[0]?.postMessage({ ok: true });
      } catch (error) {
        event.ports[0]?.postMessage({ ok: false, error: "Could not refresh the app cache. Check your connection." });
      }
    })());
  }
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET" || new URL(request.url).origin !== self.location.origin) return;
  event.respondWith(caches.match(request).then((cached) => {
    if (cached) return cached;
    return fetch(request).then((response) => {
      if (response.ok && request.destination !== "document") {
        const copy = response.clone();
        caches.open(CACHE_VERSION).then((cache) => cache.put(request, copy));
      }
      return response;
    }).catch(() => {
      if (request.mode === "navigate") return caches.match("./index.html");
      throw new Error("This resource is not available offline.");
    });
  }));
});
