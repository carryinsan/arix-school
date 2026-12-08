'use strict';

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', event => {
  event.waitUntil(self.clients.claim());
});

function safeTargetUrl(url) {
  const s = String(url || '').trim();
  if (s.startsWith('/') && !s.startsWith('//')) return s;
  return '/parent.html';
}

self.addEventListener('message', event => {
  if (event.data && event.data.type === 'SHOW_NOTIFICATION' && event.data.payload) {
    const { title, body, tag, url } = event.data.payload;
    self.registration.showNotification(String(title || 'ArixSchool Update'), {
      body: String(body || ''),
      tag: String(tag || 'arix-update-' + Date.now()),
      icon: '/favicon.ico',
      badge: '/favicon.ico',
      vibrate: [200, 100, 200],
      data: { url: safeTargetUrl(url) }
    });
  }
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const targetUrl = safeTargetUrl(event.notification.data && event.notification.data.url);
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(windowClients => {
      for (const client of windowClients) {
        if (client.url.includes(targetUrl) && 'focus' in client) {
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
    })
  );
});
