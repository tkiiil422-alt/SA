/**
 * 控制台 HTTP 服务装配与内置子系统插件描述符注册。
 *
 * 从 `src/runtime.ts` 拆出，降低组合根复杂度，统一承载：
 * - React 控制台静态托管（兼容 `/legacy`、`/next` 旧书签跳转）
 * - Preview 预览代理
 * - 飞书 / 微信入站 Webhook 回调分发
 * - 内置核心子系统（如安全与渗透工作台）在 `PluginRegistry` 中的描述符注册与路由启停联动
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createAdminServer, type AdminServer } from '../admin/server.ts'
import type { AdminAuth } from '../admin/auth.ts'
import { API_PREFIX, cookieValue, header } from '../admin/http.ts'
import { createStaticHandler } from '../admin/static.ts'
import { createPreviewProxy, type PreviewRegistration, type PreviewStore } from '../admin/preview.ts'
import type { AdminApi } from '../admin/api.ts'
import type { OptionsStore } from '../admin/options.ts'
import type { WebhookService } from '../admin/webhooks.ts'
import type { FeishuSource } from '../sources/feishu.ts'
import type { QqSource } from '../sources/qq.ts'
import type { WechatSource } from '../sources/wechat.ts'
import type { PluginRegistry } from '../plugins/registry.ts'

export interface CreateConsoleServerOptions {
  api: AdminApi
  auth?: AdminAuth
  plugins?: PluginRegistry
  previews: PreviewStore
  optionsStore: OptionsStore
  workspaceRoot: string
  resolvePreviewStaticRoot?: (ticketId: string, registration?: PreviewRegistration) => string | { dir: string; entryFile?: string } | undefined
  feishu: FeishuSource
  wechat: WechatSource
  qq?: QqSource
  webhooks?: WebhookService
  port: number
  host?: string
}

/** 创建并装配控制台 HTTP 服务器（API + React 静态资源 + Preview + 通道回调）。 */
export function createConsoleServer(opts: CreateConsoleServerOptions): AdminServer {
  const { api, auth, plugins, previews, optionsStore, workspaceRoot, resolvePreviewStaticRoot, feishu, wechat, qq, webhooks, port, host = '127.0.0.1' } = opts
  const consoleRoot = join(dirname(fileURLToPath(import.meta.url)), '..', 'admin', 'web-next')
  const previewProxy = createPreviewProxy({
    store: previews,
    publicBase: () => optionsStore.get().preview.publicBase,
    staticRoot: (ticketId, registration) =>
      resolvePreviewStaticRoot?.(ticketId, registration) ?? join(workspaceRoot, ticketId, 'output'),
  })

  const consoleHandler = createStaticHandler(consoleRoot)
  const mounted = (prefix: string, req: IncomingMessage, res: ServerResponse): boolean => {
    const original = req.url
    req.url = (req.url ?? '/').slice(prefix.length) || '/'
    try { return consoleHandler(req, res) } finally { req.url = original }
  }
  const RESERVED_SPA_PREFIXES = new Set(['api', 'assets', 'p', 'feishu', 'wechat', 'qq', 'webhooks', 'github'])
  const LEGACY_MOUNT_PREFIXES = new Set(['next', 'legacy', 'sa'])
  // 仅对明确属于静态资源、编译产物或敏感后缀的路径不做 SPA 跳转，避免把 `/projects/my.repo`、`/tickets/v1.2` 等合法业务路径误判为文件 404
  const STATIC_OR_SENSITIVE_EXT_RE = /\.(?:js|mjs|cjs|css|map|html?|svg|png|jpe?g|gif|webp|ico|woff2?|ttf|eot|otf|json|xml|txt|webmanifest|pdf|zip|tar|gz|tgz|bz2|xz|sqlite|sqlite3|db|env|key|pem|crt|log|bak|sh|ts|tsx)$/i
  const redirectRelative = (res: ServerResponse, location: string): boolean => {
    res.writeHead(302, { location, 'cache-control': 'no-store' })
    res.end()
    return true
  }
  /** 将直接刷新/书签访问的非静态文件 SPA 路径（如 /director、/settings/director、/projects/my.repo、/sa/）按相对层级 302 归位到 hash 路由，彻底避免刷新 404 且不放行任何路径穿越或缺失静态文件。 */
  const trySpaFallbackRedirect = (req: IncomingMessage, res: ServerResponse): boolean => {
    const method = (req.method ?? 'GET').toUpperCase()
    if (method !== 'GET' && method !== 'HEAD') return false
    const rawUrl = req.url ?? '/'
    const qIdx = rawUrl.indexOf('?')
    const rawPath = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx)
    const rawQuery = qIdx === -1 ? '' : rawUrl.slice(qIdx)
    if (!rawPath || rawPath === '/' || rawPath.startsWith('//')) return false
    // 任何潜在穿越、编码分隔符、反斜杠、NUL、冒号直接交还静态处理器严格 404
    if (rawPath.includes('..') || rawPath.includes('\\') || rawPath.includes('\0') || rawPath.includes(':') || /%(?:2e|2f|5c|00)/i.test(rawPath)) {
      return false
    }
    let decoded: string
    try { decoded = decodeURIComponent(rawPath) } catch { return false }
    if (decoded.includes('\\') || decoded.includes('\0') || decoded.includes(':')) return false
    const segments = decoded.split('/').filter(Boolean)
    if (segments.length === 0 || segments.some(s => s === '.' || s === '..')) return false
    const lastSeg = segments[segments.length - 1]!
    // 含明确静态资源/敏感文件扩展名的路径、隐藏点文件（如 /.env）或 /assets/* 交由静态文件处理器返回 200 或严格 404
    if (segments[0] === 'assets' || lastSeg.startsWith('.') || STATIC_OR_SENSITIVE_EXT_RE.test(lastSeg)) return false

    const innerSlashes = rawPath.slice(1).split('/').length - 1
    const up = innerSlashes === 0 ? './' : '../'.repeat(innerSlashes)
    const first = segments[0]!
    // 兼容部分 IM/浏览器把 `#` 编码成 `%23` 发出 `/%23/projects` 或直连时带出 `#` 段的情况
    if (first === '#') {
      const rest = segments.slice(1)
      if (rest.length === 0) return redirectRelative(res, `${up}${rawQuery}`)
      if (RESERVED_SPA_PREFIXES.has(rest[0]!)) return false
      const encodedRest = rest.map(encodeURIComponent).join('/')
      return redirectRelative(res, `${up}#/${encodedRest}${rawQuery}`)
    }
    if (LEGACY_MOUNT_PREFIXES.has(first)) {
      const rest = segments.slice(1)
      if (rest.length === 0) return redirectRelative(res, `${up}${rawQuery}`)
      if (RESERVED_SPA_PREFIXES.has(rest[0]!)) return false
      const encodedRest = rest.map(encodeURIComponent).join('/')
      return redirectRelative(res, `${up}#/${encodedRest}${rawQuery}`)
    }
    if (RESERVED_SPA_PREFIXES.has(first)) return false
    const encodedPath = segments.map(encodeURIComponent).join('/')
    return redirectRelative(res, `${up}#/${encodedPath}${rawQuery}`)
  }

  return createAdminServer({
    api,
    staticHandler: (req, res) => {
      const rawUrl = req.url ?? '/'
      const path = rawUrl.split('?')[0] ?? '/'
      const method = (req.method ?? 'GET').toUpperCase()
      // 浏览器自动请求的 /favicon.ico 复用内置 favicon.svg，消除控制台 404 噪音
      if ((method === 'GET' || method === 'HEAD') && (path === '/favicon.ico' || path === '/next/favicon.ico' || path === '/sa/favicon.ico')) {
        const original = req.url
        req.url = '/favicon.svg'
        try { return consoleHandler(req, res) } finally { req.url = original }
      }
      // 兼容 iPhone 微信（MicroMessenger）等内置浏览器刷新 hash URL 时把 `#/...` 直接带入 HTTP 请求行：
      // 绝不做 302 重定向（否则客户端再次带裸 `#` 请求会死循环），直接返回 200 index.html，前端保留当前 location.hash
      const hashIdx = rawUrl.indexOf('#')
      if ((method === 'GET' || method === 'HEAD') && hashIdx > 0) {
        const beforeHash = rawUrl.slice(0, hashIdx)
        if (beforeHash === '/' || beforeHash.startsWith('/?')) {
          const original = req.url
          req.url = '/'
          try { return consoleHandler(req, res) } finally { req.url = original }
        }
      }
      // 统一使用新版 React 控制台；旧 /legacy、/next、/sa 入口及直接刷新 SPA 路径做安全 302 归位
      if (trySpaFallbackRedirect(req, res)) return true
      if (path.startsWith('/next/')) return mounted('/next', req, res)
      if (path.startsWith('/sa/')) return mounted('/sa', req, res)
      return consoleHandler(req, res)
    },
    callbacks: async (req, res) => {
      const mount = /^\/(next|sa)(\/api(?:\/|$|\?))/.exec(req.url ?? '')
      if (mount) req.url = (req.url ?? '').slice(mount[1]!.length + 1)
      if (await previewProxy(req, res)) return true
      const url = new URL(req.url ?? '/', 'http://admin.invalid')
      if (url.pathname === '/feishu/events') {
        await feishu.handleHttp(req, res)
        return true
      }
      if (url.pathname === '/wechat/events') {
        await wechat.handleHttp(req, res)
        return true
      }
      if (url.pathname === '/qq/events' && qq) {
        await qq.handleHttp(req, res)
        return true
      }
      if (webhooks && (url.pathname === '/github/events' || url.pathname.startsWith('/webhooks/'))) {
        return await webhooks.handleHttp(req, res)
      }
      return false
    },
    upgrade: async (req, socket, head) => {
      const mount = /^\/(next|sa)(\/api(?:\/|$|\?))/.exec(req.url ?? '')
      const rawUrl = mount ? (req.url ?? '').slice(mount[1]!.length + 1) : (req.url ?? '/')
      let url: URL
      try {
        url = new URL(rawUrl, 'http://admin.invalid')
      } catch {
        return false
      }
      if (!url.pathname.startsWith(API_PREFIX)) return false
      const route = url.pathname.slice(API_PREFIX.length) || '/'
      const devAutoAuth = process.env.SA_DEV_AUTO_AUTH === '1' && !process.env.SA_ADMIN_PASSWORD
      if (auth && !devAutoAuth) {
        const token = cookieValue(header(req, 'cookie'), 'sa_session')
        if (token === undefined || !auth.verify(token)) {
          try {
            if (socket.writable) {
              socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
            } else {
              socket.destroy()
            }
          } catch {
            socket.destroy()
          }
          return true
        }
      }
      if (!plugins) return false
      return await plugins.handleUpgrade({ req, socket, head, url, route })
    },
    host,
    port,
  })
}

/** 将内置核心垂直子系统登记到 `PluginRegistry`，使 `/api/plugins` 与 Director 可统一自省。 */
export function registerBuiltinDescriptors(plugins: PluginRegistry, _optionsStore?: OptionsStore): void {
  plugins.register({
    id: 'pentest',
    name: '防御与安全工作台',
    description: '授权内网应用安全代码审查、配置基线核查、OWASP 剧本与漏洞管理',
    version: '1.0.0',
    routesPrefix: '/pentest',
    enabled: () => true,
  })
}
