// Service Worker for Offline Web Push Notifications (RFC 8030 / 8291)

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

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
    tag: data.roomId ? `scrabble-${data.roomId}` : 'scrabble-turn',
    renotify: true,
    data: { url: data.url || './' },
  };

  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = event.notification.data?.url || './';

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
