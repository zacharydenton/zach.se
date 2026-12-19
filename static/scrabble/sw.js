// Service Worker for Offline Play (App Shell + SOWPODS Dictionary Cache) & Web Push (RFC 8030 / 8291)

const CACHE_NAME = 'zach-scrabble-v22';

const PRECACHE_URLS = [
  './',
  './index.html',
  './manifest.json',
  './css/style.css',
  './js/app.js',
  './js/ai.js',
  './js/board-ui.js',
  './js/call.js',
  './js/cloud-room.js',
  './js/constants.js',
  './js/definitions.js',
  './js/dictionary.js',
  './js/game.js',
  './js/lobby-ui.js',
  './js/qr.js',
  './js/room-code.js',
  './js/rules.js',
  './data/words.gz',
  './icons/icon-192.png',
  './icons/icon-512.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(PRECACHE_URLS))
      .catch(() => {})
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k.startsWith('zach-scrabble-') && k !== CACHE_NAME)
            .map((k) => caches.delete(k))
        )
      )
      .then(() => self.clients.claim())
  );
});

async function matchFromCache(request, isNavigate) {
  const cache = await caches.open(CACHE_NAME);
  const exact = await cache.match(request);
  if (exact) return exact;
  const relaxed = await cache.match(request, { ignoreSearch: true });
  if (relaxed) return relaxed;
  if (isNavigate) {
    return (await cache.match('./index.html')) || (await cache.match('./'));
  }
  return undefined;
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (!url.pathname.includes('/scrabble')) return;

  const isStaticAsset =
    url.pathname.endsWith('/data/words.gz') ||
    url.pathname.includes('/icons/');

  // Cache-first for heavy static dictionary & icons
  if (isStaticAsset) {
    event.respondWith(
      matchFromCache(req, false).then((cached) => {
        if (cached) return cached;
        return fetch(req).then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((c) => c.put(req, copy)).catch(() => {});
          }
          return res;
        });
      })
    );
    return;
  }

  // Network-first for HTML/CSS/JS so updates always land online, falling back to cache offline
  const isNavigate = req.mode === 'navigate';
  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((c) => c.put(req, copy)).catch(() => {});
        }
        return res;
      })
      .catch(async () => {
        const cached = await matchFromCache(req, isNavigate);
        if (cached) return cached;
        return new Response('Offline', { status: 503, statusText: 'Offline' });
      })
  );
});

function sanitizeSameOriginUrl(rawUrl) {
  try {
    const resolved = new URL(rawUrl || './', self.registration.scope);
    if (resolved.origin === self.location.origin) {
      return resolved.href;
    }
  } catch { /* fall through */ }
  return new URL('./', self.registration.scope).href;
}

self.addEventListener('push', (event) => {
  let data = { title: 'Scrabble', body: 'Your turn', url: './' };
  if (event.data) {
    try {
      data = { ...data, ...event.data.json() };
    } catch {
      const txt = event.data.text();
      if (txt) data.body = txt;
    }
  }

  const title = data.title || 'Scrabble';
  const options = {
    body: data.body || 'Your turn',
    icon: './icons/icon-192.png',
    badge: './icons/icon-192.png',
    tag: data.roomId ? `scrabble-${data.roomId}` : 'scrabble-turn',
    renotify: true,
    data: { url: sanitizeSameOriginUrl(data.url) },
  };

  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = sanitizeSameOriginUrl(event.notification.data?.url);

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if (client.url.includes('/scrabble') && 'focus' in client) {
          if (targetUrl && client.url !== targetUrl && 'navigate' in client) {
            return client.navigate(targetUrl).then((c) => c?.focus?.());
          }
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
    })
  );
});
