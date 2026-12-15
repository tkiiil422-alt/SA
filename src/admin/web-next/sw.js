/**
 * Ghosyn 极简静态壳 Service Worker（静默缓存，严格绕过 /api/、/p/ 与 SSE 流）。
 */
const SHELL_CACHE = 'ghosyn-shell-v13'

self.addEventListener('install', (event) => {
  event.waitUntil(self.skipWaiting())
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== SHELL_CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  )
})

self.addEventListener('fetch', (event) => {
  const req = event.request
  if (req.method !== 'GET') return

  const url = new URL(req.url)
  if (url.origin !== self.location.origin) return

  // 严格跳过 API、预览沙箱与 SSE 事件流
  const accept = req.headers.get('accept') || ''
  if (
    accept.includes('text/event-stream')
    || url.pathname.includes('/api/')
    || url.pathname.startsWith('/p/')
    || url.pathname.includes('/p/')
  ) {
    return
  }

  // 仅对构建后的静态资源与图标做 stale-while-revalidate
  const isStaticAsset = url.pathname.includes('/assets/')
    || url.pathname.includes('/icons/')
    || url.pathname.endsWith('/favicon.svg')
    || url.pathname.endsWith('/manifest.json')

  if (!isStaticAsset) return

  event.respondWith(
    caches.open(SHELL_CACHE).then((cache) =>
      cache.match(req).then((cached) => {
        const networkFetch = fetch(req)
          .then((res) => {
            if (res && res.ok && res.type === 'basic') {
              cache.put(req, res.clone()).catch(() => {})
            }
            return res
          })
          .catch(() => cached)
        return cached || networkFetch
      }),
    ),
  )
})

// PWA Web Push 原生后台通知监听
self.addEventListener('push', (event) => {
  let data = { title: 'Ghosyn 智能体通知', body: '有新的任务进展或待审批事项', url: '/#/director', tag: 'ghosyn-push' }
  try {
    if (event.data) {
      const parsed = event.data.json()
      data = { ...data, ...parsed }
    }
  } catch {
    try {
      const txt = event.data ? event.data.text() : ''
      if (txt) data.body = txt
    } catch { /* ignore */ }
  }
  event.waitUntil(
    self.registration.showNotification(data.title || 'Ghosyn 通知', {
      body: data.body || '',
      icon: './icons/icon-192.png',
      badge: './icons/icon-192.png',
      tag: data.tag || 'ghosyn-push',
      data: { url: data.url || '/#/director' },
      renotify: true,
    }),
  )
})

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const targetUrl = (event.notification && event.notification.data && event.notification.data.url) || '/#/director'
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if ('focus' in client) {
          client.focus()
          if ('navigate' in client) {
            client.navigate(targetUrl).catch(() => {})
          }
          return
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl)
      }
    }),
  )
})