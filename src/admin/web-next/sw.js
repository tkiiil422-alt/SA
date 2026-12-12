/**
 * Ghosyn 极简静态壳 Service Worker（静默缓存，严格绕过 /api/、/p/ 与 SSE 流）。
 */
const SHELL_CACHE = 'ghosyn-shell-v7'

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