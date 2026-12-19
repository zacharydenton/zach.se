// Service Worker for Offline Web Push Notifications (RFC 8030 / 8291)

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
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
