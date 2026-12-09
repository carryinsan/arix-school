'use strict';

const SHELL_CACHE = 'arixschool-shell-v2.3';
const STATIC_ASSETS = [
  '/manifest.json',
  '/assets/style.css',
  '/assets/mobile.css',
  '/assets/v2.css',
  '/assets/modules.css',
  '/assets/prefs.js',
  '/assets/client.js',
  '/assets/mobile-shell.js',
  '/assets/v2.js',
  '/index.html',
  '/mschool.html',
  '/school.html'
];

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(SHELL_CACHE)
      .then(cache => cache.addAll(STATIC_ASSETS).catch(() => {}))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== SHELL_CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

function safeTargetUrl(url) {
  const s = String(url || '').trim();
  if (s.startsWith('/') && !s.startsWith('//')) return s;
  return '/school.html';
}

self.addEventListener('fetch', event => {
  const req = event.request;
  if (!req || req.method !== 'GET') return;
  let url;
  try { url = new URL(req.url); } catch { return; }
  if (url.origin !== self.location.origin) return;

  // NEVER cache API responses or private data endpoints
  if (url.pathname.startsWith('/api/')) return;

  // Stale-while-revalidate for static CSS/JS/manifest assets (instant loads on mobile networks)
  if (url.pathname.startsWith('/assets/') || url.pathname === '/manifest.json') {
    event.respondWith(
      caches.open(SHELL_CACHE).then(async cache => {
        const cached = await cache.match(req);
        const networkPromise = fetch(req).then(res => {
          if (res && res.ok && res.type === 'basic') cache.put(req, res.clone()).catch(() => {});
          return res;
        }).catch(() => null);
        return cached || (await networkPromise) || new Response('', { status: 503, statusText: 'Offline' });
      })
    );
    return;
  }

  // Network-first with cached shell fallback for HTML page navigations
  if (req.mode === 'navigate' || url.pathname.endsWith('.html') || url.pathname === '/') {
    event.respondWith(
      fetch(req).then(res => {
        if (res && res.ok && res.type === 'basic') {
          const clone = res.clone();
          caches.open(SHELL_CACHE).then(cache => cache.put(req, clone).catch(() => {}));
        }
        return res;
      }).catch(async () => {
        const cache = await caches.open(SHELL_CACHE);
        return (await cache.match(req)) || (await cache.match('/mschool.html')) || (await cache.match('/school.html')) ||
          new Response('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Offline · ArixSchool</title><body style="font-family:system-ui,sans-serif;padding:32px;max-width:480px;margin:auto;color:#142033"><h2>You are currently offline</h2><p>Your saved drafts remain safe on this device. Reconnect to Wi-Fi or mobile data and tap Reload.</p><button onclick="location.reload()" style="padding:12px 20px;border-radius:10px;border:0;background:#1d4ed8;color:#fff;font-weight:700;font-size:15px">Reload</button></body>', {
            status: 503,
            headers: { 'Content-Type': 'text/html; charset=utf-8' }
          });
      })
    );
  }
});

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
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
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
