// Service Worker for Offline Play (App Shell + SOWPODS Dictionary Cache) & Web Push (RFC 8030 / 8291)

const CACHE_VERSION = '69';
const DICT_VERSION = '1';
const CACHE_NAME = `zach-scrabble-v${CACHE_VERSION}`;
const DICT_CACHE_NAME = `zach-scrabble-dict-${DICT_VERSION}`;

// Heavy, rarely changing word lists: stored in a version-gated dict cache so upgrades don't
// re-download ~607 KB on every release, while bumping DICT_VERSION cleanly invalidates them.
const REUSABLE_URLS = new Set([
  './data/words.gz',
  './data/words-nwl.gz',
]);

// The app cannot run offline without every one of these: install fails (keeping the previous
// worker and its cache) unless all of them were fetched or carried over.
const CORE_URLS = [
  './',
  './index.html',
  './manifest.json',
  './css/style.css',
  './js/app.js',
  './js/app/games-list.js',
  './js/app/insights.js',
  './js/app/lan-mode.js',
  './js/app/local-modes.js',
  './js/app/modals.js',
  './js/app/online-mode.js',
  './js/app/puzzle-mode.js',
  './js/app/push-ui.js',
  './js/app/replay-mode.js',
  './js/app/sound.js',
  './js/app/study-mode.js',
  './js/app/util.js',
  './js/ai.js',
  './js/analysis.js',
  './js/analysis-client.js',
  './js/analysis-worker.js',
  './js/archive.js',
  './js/lexicons.js',
  './js/mini-board.js',
  './js/board-ui.js',
  './js/call.js',
  './js/cloud-room.js',
  './js/constants.js',
  './js/definitions.js',
  './js/dictionary.js',
  './js/game.js',
  './js/lan-lobby.js',
  './js/lan-rtc.js',
  './js/lobby-ui.js',
  './js/puzzle.js',
  './js/games-store.js',
  './js/qr.js',
  './js/study.js',
  './js/replay.js',
  './js/room-code.js',
  './js/rules.js',
  './js/state-schema.js',
  './data/words.gz',
  './data/words-nwl.gz',
  './data/puzzles.json',
];

// Nice to have offline (QR camera fallback decoder, icons): a failure here never blocks install.
const OPTIONAL_URLS = [
  './js/vendor/jsqr.js',
  './icons/icon-192.png',
  './icons/icon-512.png',
];

async function precacheUrl(cache, url) {
  if (REUSABLE_URLS.has(url)) {
    const dictCache = await caches.open(DICT_CACHE_NAME);
    const hit = await dictCache.match(url, { ignoreSearch: true }).catch(() => null);
    if (hit && hit.ok) {
      await cache.put(url, hit.clone());
      return;
    }
    const res = await fetch(new Request(url, { cache: 'reload' }));
    if (!res.ok) throw new Error(`Precache failed (${res.status}) for ${url}`);
    await dictCache.put(url, res.clone());
    await cache.put(url, res);
    return;
  }
  const res = await fetch(new Request(url, { cache: 'reload' }));
  if (!res.ok) throw new Error(`Precache failed (${res.status}) for ${url}`);
  await cache.put(url, res);
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      // Precache with bounded concurrency (4) so slow mobile links don't stall or drop sockets
      const queue = CORE_URLS.slice();
      const workers = Array.from({ length: 4 }, async () => {
        while (queue.length) {
          const url = queue.shift();
          await precacheUrl(cache, url);
        }
      });
      await Promise.all(workers);
      await Promise.allSettled(
        OPTIONAL_URLS.map((u) => precacheUrl(cache, u))
      );
      await self.skipWaiting();
    })()
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k.startsWith('zach-scrabble-') && k !== CACHE_NAME && k !== DICT_CACHE_NAME)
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

const NAV_TIMEOUT_MS = 2500;

function fetchWithTimeout(request, ms) {
  if (typeof AbortController === 'undefined') return fetch(request);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  return fetch(request, { signal: ctrl.signal }).finally(() => clearTimeout(timer));
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (!url.href.startsWith(self.registration.scope)) return;
  if (url.pathname.endsWith('/sw.js')) return;

  const isNavigate = req.mode === 'navigate';

  // Navigation (index.html): cache-first from the active versioned CACHE_NAME so HTML, CSS,
  // and all unversioned ES sub-modules always come from one atomic release (preventing mixed-version
  // "Franken-app" module link crashes during upgrades). SW updates drive atomic version transitions.
  if (isNavigate) {
    event.respondWith(
      matchFromCache('./index.html', true).then((cached) => {
        if (cached) return cached;
        const netReq = req.cache === 'only-if-cached' && req.mode !== 'same-origin'
          ? req
          : new Request(req, { cache: 'no-cache' });
        return fetchWithTimeout(netReq, NAV_TIMEOUT_MS)
          .then((res) => {
            if (res && res.ok && !res.redirected) {
              const copy = res.clone();
              caches.open(CACHE_NAME).then((c) => c.put('./index.html', copy)).catch(() => {});
              return res;
            }
            return new Response('Offline', { status: 503, statusText: 'Offline' });
          })
          .catch(() => new Response('Offline', { status: 503, statusText: 'Offline' }));
      })
    );
    return;
  }

  // Versioned app shell assets (JS modules, CSS, dictionaries, puzzles, icons):
  // Cache-first from the active versioned CACHE_NAME so startup is instant (0 network waterfall).
  const reqVer = url.searchParams.get('v');
  if (reqVer && reqVer !== CACHE_VERSION) {
    event.respondWith(
      fetch(req)
        .then((res) => (res && res.ok ? res : matchFromCache(req, false).then((c) => c || res)))
        .catch(() => matchFromCache(req, false).then((c) => c || new Response('Offline', { status: 503 })))
    );
    return;
  }
  event.respondWith(
    matchFromCache(req, false).then((cached) => {
      if (cached) return cached;
      return fetch(req).then((res) => {
        if (res && res.ok && !res.redirected) {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((c) => c.put(req, copy)).catch(() => {});
        }
        return res;
      }).catch(() => new Response('Offline', { status: 503, statusText: 'Offline' }));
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
      const parsed = event.data.json();
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        data = { ...data, ...parsed };
      }
    } catch {
      const txt = event.data.text();
      if (txt) data.body = txt;
    }
  }

  const title = data.title || 'Scrabble';
  const body = data.body || 'Your turn';
  const roomId = data.roomId ? String(data.roomId).toUpperCase() : null;
  const kind = data.kind || 'update';
  const targetUrl = sanitizeSameOriginUrl(data.url);
  const options = {
    body,
    icon: './icons/icon-192.png',
    badge: './icons/icon-192.png',
    tag: roomId ? `scrabble-${roomId}` : 'scrabble-turn',
    renotify: true,
    data: { url: targetUrl, roomId, kind },
  };

  event.waitUntil(Promise.allSettled([
    self.registration.showNotification(title, options),
    kind === 'turn' && roomId ? markTurn(roomId) : Promise.resolve(),
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if (client.url.startsWith(self.registration.scope)) {
          client.postMessage({ type: 'push', kind, roomId, title, body, url: targetUrl });
        }
      }
    }),
  ]));
});

// ---------- Home-screen badge: games waiting on you (shared with the app via IndexedDB kv) ----------

async function markTurn(roomId) {
  const games = await new Promise((resolve) => {
    let req;
    try {
      req = indexedDB.open('zach-scrabble', 1);
    } catch {
      resolve([`room:${roomId}`]);
      return;
    }
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('games')) {
        db.createObjectStore('games', { keyPath: 'gameId' }).createIndex('finishedAt', 'finishedAt');
      }
      if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
    };
    req.onerror = () => resolve([`room:${roomId}`]);
    req.onblocked = () => resolve([`room:${roomId}`]);
    req.onsuccess = () => {
      const db = req.result;
      try {
        const tx = db.transaction('kv', 'readwrite');
        const store = tx.objectStore('kv');
        let next = [`room:${roomId}`];
        const getReq = store.get('myTurnGames');
        getReq.onsuccess = () => {
          const cur = getReq.result;
          next = Array.isArray(cur) ? cur.filter((k) => typeof k === 'string') : [];
          const key = `room:${roomId}`;
          if (!next.includes(key)) next.push(key);
          store.put(next, 'myTurnGames');
        };
        tx.oncomplete = () => { db.close(); resolve(next); };
        tx.onerror = tx.onabort = () => { db.close(); resolve(next); };
      } catch {
        db.close();
        resolve([`room:${roomId}`]);
      }
    };
  });
  try {
    if (self.navigator.setAppBadge) await self.navigator.setAppBadge(games.length);
  } catch { /* unsupported */ }
}

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = sanitizeSameOriginUrl(event.notification.data?.url);
  const roomId = event.notification.data?.roomId || null;
  const kind = event.notification.data?.kind || null;

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: false }).then(async (controlled) => {
      const all = controlled.length
        ? controlled
        : await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      const scrabbleClients = all.filter((c) => c.url.startsWith(self.registration.scope) && 'focus' in c);
      const client =
        scrabbleClients.find((c) => c.focused) ||
        scrabbleClients.find((c) => c.visibilityState === 'visible') ||
        scrabbleClients[0];

      if (client) {
        const focused = await client.focus().catch(() => client);
        const target = focused || client;
        if (!controlled.includes(client) && 'navigate' in target) {
          await target.navigate(targetUrl).catch(() => {});
        }
        // Post directly to the open app so hash-only switches, same-room rematch clicks,
        // and iOS standalone PWAs (where client.navigate often fails or skips hashchange) all work.
        target.postMessage({ type: 'open', url: targetUrl, roomId, kind });
        return target;
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
    })
  );
});
