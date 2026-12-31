const CACHE_NAME = "morph-sampler-v1";
const ASSETS = [
  "./",
  "./index.html",
  "./style.css",
  "./audio-dsp.js",
  "./storage.js",
  "./app.js",
  "./vendor/lamejs.iife.js",
  "./manifest.webmanifest",
  "./icon.svg"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(ASSETS)).then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);

  // Handle Web Share Target POST offline
  if (event.request.method === "POST" && url.searchParams.has("share-target")) {
    event.respondWith((async () => {
      try {
        const formData = await event.request.formData();
        const file = formData.get("audio");
        if (file) {
          const cache = await caches.open("morph-share-tmp");
          const headers = new Headers({
            "Content-Type": file.type || "application/octet-stream",
            "X-File-Name": encodeURIComponent(file.name || "shared-audio.wav")
          });
          await cache.put("./__shared_audio__", new Response(file, { headers }));
        }
      } catch (_) {}
      return Response.redirect("./?shared=1", 303);
    })());
    return;
  }

  if (event.request.method !== "GET") return;

  // Serve shared file if requested by app.js
  if (url.pathname.endsWith("/__shared_audio__")) {
    event.respondWith((async () => {
      const cache = await caches.open("morph-share-tmp");
      const hit = await cache.match("./__shared_audio__");
      if (hit) {
        await cache.delete("./__shared_audio__");
        return hit;
      }
      return new Response("", { status: 404 });
    })());
    return;
  }

  // Cache-first for all app assets
  event.respondWith(
    caches.match(event.request, { ignoreSearch: true }).then((cached) => {
      if (cached) return cached;
      return fetch(event.request).then((resp) => {
        if (resp && resp.ok && url.origin === self.location.origin) {
          const copy = resp.clone();
          caches.open(CACHE_NAME).then((c) => c.put(event.request, copy));
        }
        return resp;
      }).catch(() => caches.match("./index.html"));
    })
  );
});
