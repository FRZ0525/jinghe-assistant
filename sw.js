"use strict";

const CACHE_PREFIX = "jinghe-assistant-shell-";
const CACHE_NAME = CACHE_PREFIX + "v14";
const APP_SHELL = [
  "/",
  "/manifest.webmanifest",
  "/assets/app-icon.png",
  "/assets/app-icon.png?v=13039d4a5d06",
  "/assets/crystal-fox.webp",
  "/assets/fonts/fonts.css",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_SHELL)).then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(
      keys.filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME).map((key) => caches.delete(key))
    )).then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/")) return;

  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request).then((response) => {
        if (response.ok) {
          const copy = response.clone();
          event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.put("/", copy)).catch(() => {}));
        }
        return response;
      }).catch(() => caches.open(CACHE_NAME).then((cache) => cache.match("/")).then((cached) => cached || Response.error()))
    );
    return;
  }

  event.respondWith(
    caches.open(CACHE_NAME).then((cache) =>
      cache.match(request).then((cached) => {
        if (cached && (url.searchParams.has("v") || url.pathname.startsWith("/ocr/"))) {
          return cached;
        }
        const network = fetch(request).then((response) => {
          if (response.ok) {
            const copy = response.clone();
            event.waitUntil(cache.put(request, copy).catch(() => {}));
          }
          return response;
        });
        return cached ? network.catch(() => cached) : network;
      })
    )
  );
});
