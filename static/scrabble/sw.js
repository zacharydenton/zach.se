// Cleanup Service Worker for retired standalone scope (scrabble)
const PREFIXES = ["zach-games-scrabble-","zach-scrabble-v"];
const TARGET = "/games/?game=scrabble";

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys().catch(() => []);
    await Promise.all(
      keys
        .filter((k) => PREFIXES.some((p) => k.startsWith(p)))
        .map((k) => caches.delete(k))
    );
    await self.clients.claim();
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of clients) {
      if (!c.url.startsWith(self.registration.scope)) continue;
      try {
        const u = new URL(c.url);
        const dest = new URL(TARGET + u.hash, self.location.origin).href;
        if ('navigate' in c) await c.navigate(dest);
      } catch { /* ignore */ }
    }
    await self.registration.unregister().catch(() => {});
  })());
});
