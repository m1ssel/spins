// Network first for the app's own files (always fresh when online), cache fallback when offline.
const VERSION = 'spins-v2';
const SHELL = [
  './', 'index.html', 'styles.css', 'manifest.webmanifest', 'icons/icon.svg', 'icons/icon-192.png',
  'js/app.js', 'js/db.js', 'js/util.js', 'js/stats.js', 'js/spotify.js', 'js/importer.js', 'js/cloud.js', 'js/config.js',
];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(VERSION).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== VERSION && k !== 'spins-img').map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  const sameOrigin = url.origin === self.location.origin;
  const isLib = url.hostname === 'cdn.jsdelivr.net';
  const isCover = url.hostname === 'i.scdn.co';
  if (!sameOrigin && !isLib && !isCover) return; // Spotify API: straight to network
  e.respondWith((async () => {
    const cache = await caches.open(isCover ? 'spins-img' : VERSION);
    if (isLib || isCover) {
      const hit = await cache.match(req);
      if (hit) return hit;
      const res = await fetch(req);
      if (res.ok || res.type === 'opaque') cache.put(req, res.clone());
      return res;
    }
    try {
      const res = await fetch(req);
      if (res.ok) cache.put(url.origin + url.pathname, res.clone());
      return res;
    } catch {
      return (await cache.match(req, { ignoreSearch: true })) || (await cache.match('./')) || Response.error();
    }
  })());
});
