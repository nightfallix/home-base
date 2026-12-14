// HomeBase service worker: makes the app installable and keeps icons handy offline.
// It never caches /api/ (live data) and always fetches the page fresh (it carries a per-start key).
const CACHE = "homebase-shell-v7";
const SHELL = ["/manifest.webmanifest", "/icons/logo.png", "/icons/app-192.png", "/icons/app-512.png"];
self.addEventListener("install", e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting())); });
self.addEventListener("activate", e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener("fetch", e => {
  const u = new URL(e.request.url);
  if (e.request.method !== "GET" || u.origin !== location.origin || u.pathname.startsWith("/api/")) return; // straight to the network
  if (u.pathname.startsWith("/icons/") || u.pathname === "/manifest.webmanifest") {
    e.respondWith(caches.match(e.request).then(r => r || fetch(e.request)));
    return;
  }
  // the page itself: network first; if Home Base is off, say so instead of a browser error
  if (e.request.mode === "navigate") {
    e.respondWith(fetch(e.request).catch(() => new Response("<!doctype html><meta charset=utf-8><meta name=viewport content='width=device-width'><body style='font-family:sans-serif;background:#0b1a2b;color:#fff;padding:2em'><h2>HomeBase is off</h2><p>Home Base isn't running on the laptop right now. It restarts by itself within a few minutes (or run restart-home-base.bat), then pull to refresh.</p>", { headers: { "Content-Type": "text/html; charset=utf-8" } })));
  }
});
