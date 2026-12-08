/* Reel Mobile SW вЂ” per-URL precache (never all-or-nothing), network-first,
   /api and /media always live. Works only in secure contexts; over LAN http
   the browser never registers this file at all (see README). */
"use strict";
const VERSION = "reel-mobile-v82";
const SHELL = ["/", "/index.html", "/share", "/styles.css", "/app.js", "/manifest.webmanifest", "/brand-glyph-24.png", "/brand-ribbon.png", "/icon-512.png", "/icon-192.png", "/icon-maskable-512.png"];

self.addEventListener("install", (e) => {
  e.waitUntil(
    caches.open(VERSION)
      .then((c) => Promise.allSettled(SHELL.map((u) => c.add(u))))
      .finally(() => self.skipWaiting()) // a missing icon must not brick the shell
  );
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (url.origin !== self.location.origin) return;
  // Range requests from <video>/<audio> must reach the server untouched.
  if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/media/")) return;
  if (e.request.method !== "GET") return;
  e.respondWith(
    fetch(e.request)
      .then((r) => {
        if (r.ok) {
          const copy = r.clone();
          caches.open(VERSION).then((c) => c.put(e.request, copy)).catch(() => {});
        }
        return r;
      })
      .catch(() =>
        caches.match(e.request).then(
          (hit) => hit || (e.request.mode === "navigate" ? caches.match("/") : undefined) || Response.error()
        )
      )
  );
});
