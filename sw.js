// Service worker cho FOHU: cài đặt PWA và nhận thông báo đẩy khi ứng dụng chạy nền.
// Không lưu đệm trang: mọi yêu cầu điều hướng đi thẳng ra mạng.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (e) => {
  if (e.request.mode === 'navigate') e.respondWith(fetch(e.request, { cache: 'no-store' }).catch(() => fetch(e.request)));
});

self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (err) {
    try { d = { body: e.data ? e.data.text() : '' }; } catch (e2) {}
  }
  const n = d.notification || {};
  const data = d.data || d;
  const title = n.title || data.title || 'FOHU';
  const body = n.body || data.body || '';
  const url = data.url || (d.fcmOptions && d.fcmOptions.link) || '/';
  const tag = n.tag || data.tag || data.type || 'fohu';
  e.waitUntil(
    self.registration.showNotification(title, {
      body,
      icon: n.icon || '/icon-192.png?v=3',
      badge: n.badge || '/fohu-icon.png?v=3',
      tag,
      data: { url },
    })
  );
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = (e.notification.data && e.notification.data.url) || '/';
  const targetUrl = new URL(url, self.location.origin).href;
  e.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      for (const c of clients) {
        if (c.url.startsWith(self.location.origin)) {
          try { c.postMessage({ type: 'NAV', url }); } catch (err) {}
          if ('focus' in c) return c.focus();
        }
      }
      if (self.clients.openWindow) return self.clients.openWindow(targetUrl);
    })
  );
});
