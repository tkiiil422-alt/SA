/**
 * 跨端薄抽象层（Web + PWA + 未来 Capacitor 原生壳演进预留）：
 * - API Base URL 与可选 Bearer Token（同源 Web 默认空串 + Cookie，不改变现有鉴权协议）；
 * - 轻量 `history.pushState` 弹层返回栈（支持 Android 系统返回键按栈逐层关闭抽屉/弹窗/随身舱/文件源码查看）。
 */

const API_BASE_KEY = 'ghosyn-api-base-url'
const AUTH_TOKEN_KEY = 'ghosyn-bearer-token'

export interface PlatformRuntimeConfig {
  apiBaseUrl?: string
  authToken?: string
  nativeShell?: boolean
}

declare global {
  interface Window {
    __GHOSYN_PLATFORM__?: PlatformRuntimeConfig
    Capacitor?: { isNativePlatform?: () => boolean }
  }
}

export function isNativeShell(): boolean {
  if (typeof window === 'undefined') return false
  if (window.__GHOSYN_PLATFORM__?.nativeShell) return true
  try {
    return Boolean(window.Capacitor?.isNativePlatform?.())
  } catch {
    return false
  }
}

export function getApiBaseUrl(): string {
  if (typeof window === 'undefined') return ''
  const injected = window.__GHOSYN_PLATFORM__?.apiBaseUrl
  if (typeof injected === 'string' && injected.trim()) {
    return injected.trim().replace(/\/+$/, '')
  }
  try {
    const stored = localStorage.getItem(API_BASE_KEY)
    if (stored && stored.trim()) return stored.trim().replace(/\/+$/, '')
  } catch { /* ignore */ }
  return ''
}

export function setApiBaseUrl(url: string): void {
  if (typeof window === 'undefined') return
  const clean = url.trim().replace(/\/+$/, '')
  try {
    if (clean) localStorage.setItem(API_BASE_KEY, clean)
    else localStorage.removeItem(API_BASE_KEY)
  } catch { /* ignore */ }
}

export function getAuthToken(): string | null {
  if (typeof window === 'undefined') return null
  const injected = window.__GHOSYN_PLATFORM__?.authToken
  if (typeof injected === 'string' && injected.trim()) return injected.trim()
  try {
    const stored = localStorage.getItem(AUTH_TOKEN_KEY)
    if (stored && stored.trim()) return stored.trim()
  } catch { /* ignore */ }
  return null
}

export function setAuthToken(token: string | null): void {
  if (typeof window === 'undefined') return
  const clean = (token ?? '').trim()
  try {
    if (clean) localStorage.setItem(AUTH_TOKEN_KEY, clean)
    else localStorage.removeItem(AUTH_TOKEN_KEY)
  } catch { /* ignore */ }
}

/** 拼接相对 API 路径与可选 Base URL；同源 Web 默认原样返回相对路径。 */
export function resolveApiUrl(path: string): string {
  const base = getApiBaseUrl()
  if (!base || /^https?:\/\//i.test(path)) return path
  const normalized = path.replace(/^\/+/, '')
  return `${base}/${normalized}`
}

/** 合并默认请求头，仅在显式配置了 Bearer Token 时附加 Authorization。 */
export function withPlatformAuthHeaders(headers?: HeadersInit): Record<string, string> {
  const out: Record<string, string> = {}
  if (headers) {
    if (headers instanceof Headers) {
      headers.forEach((v, k) => { out[k] = v })
    } else if (Array.isArray(headers)) {
      for (const [k, v] of headers) out[k] = v
    } else {
      Object.assign(out, headers)
    }
  }
  const token = getAuthToken()
  if (token && !out.Authorization && !out.authorization) {
    out.Authorization = `Bearer ${token}`
  }
  return out
}

/** 返回 fetch credentials 策略：同源 Web 保持 same-origin，原生壳跨域时切为 omit。 */
export function getFetchCredentials(): RequestCredentials {
  return getApiBaseUrl() ? 'omit' : 'same-origin'
}

// ============================================================================
// 轻量级 Android / 移动端系统返回键退栈器（基于 history.pushState）
// ============================================================================

interface OverlayStackEntry {
  id: string
  token: number
  pushedHref: string
  skipBack: boolean
  onBack: () => void
}

const overlayStack: OverlayStackEntry[] = []
let popListenerInstalled = false
let ignoringProgrammaticPop = 0
let nextOverlayToken = 1
let suppressBackUntil = 0

/**
 * 标记即将发生基于浮层操作的路由切换（如点选抽屉/命令面板/浮宠跳转链接）。
 * 在防抖窗口内屏蔽同步或延迟的 `history.back()`，防止刚切换到的目标页被弹回首页。
 */
export function markOverlayNavigationPending(): void {
  suppressBackUntil = Math.max(suppressBackUntil, Date.now() + 400)
  for (const entry of overlayStack) {
    entry.skipBack = true
  }
}

function ensurePopListener(): void {
  if (popListenerInstalled || typeof window === 'undefined') return
  popListenerInstalled = true
  window.addEventListener('popstate', () => {
    if (ignoringProgrammaticPop > 0) {
      ignoringProgrammaticPop -= 1
      return
    }
    const top = overlayStack.pop()
    if (top) {
      try {
        top.onBack()
      } catch { /* ignore */ }
    }
  })
  if (typeof document !== 'undefined') {
    document.addEventListener('click', ev => {
      if (overlayStack.length === 0) return
      const targetEl = ev.target instanceof Element
        ? ev.target
        : (ev.target as Node | null)?.parentElement
      const anchor = targetEl?.closest?.('a[href]')
      if (!anchor) return
      const href = anchor.getAttribute('href') || ''
      if (href.startsWith('#') && href !== location.hash) {
        markOverlayNavigationPending()
      }
    }, true)
  }
  window.addEventListener('hashchange', () => {
    for (const entry of overlayStack) {
      if (entry.pushedHref !== location.href) {
        entry.skipBack = true
      }
    }
  })
}

/**
 * 在移动端打开浮层/抽屉/随身舱/文件源码查看时压入返回栈。
 * 返回清理函数：仅在未发生路由跳转且仍在同一占位历史记录上时延迟回收 history 条目。
 */
export function pushOverlayBackState(id: string, onBack: () => void): () => void {
  if (typeof window === 'undefined' || typeof history === 'undefined') return () => {}
  ensurePopListener()
  const token = nextOverlayToken++
  const pushedHref = location.href
  const entry: OverlayStackEntry = { id, token, pushedHref, skipBack: false, onBack }
  overlayStack.push(entry)
  let pushed = false
  try {
    const prev = (history.state && typeof history.state === 'object') ? history.state : {}
    history.pushState({ ...prev, __ghosynOverlay: id, __ghosynOverlayToken: token }, '', pushedHref)
    pushed = true
  } catch {
    pushed = false
  }
  let cleaned = false
  return () => {
    if (cleaned) return
    cleaned = true
    const idx = overlayStack.lastIndexOf(entry)
    if (idx >= 0) {
      overlayStack.splice(idx, 1)
      if (!pushed || entry.skipBack || Date.now() < suppressBackUntil || location.href !== entry.pushedHref) {
        return
      }
      window.setTimeout(() => {
        if (entry.skipBack || Date.now() < suppressBackUntil || location.href !== entry.pushedHref) {
          return
        }
        const curState = history.state as { __ghosynOverlayToken?: number } | null
        if (!curState || curState.__ghosynOverlayToken !== entry.token) {
          return
        }
        ignoringProgrammaticPop += 1
        try {
          history.back()
        } catch {
          ignoringProgrammaticPop = Math.max(0, ignoringProgrammaticPop - 1)
        }
      }, 50)
    }
  }
}

/** 静默注册静态壳 Service Worker（仅生产环境安全上下文，不弹出任何前端安装引导条）。 */
export function registerSilentServiceWorker(): void {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return
  if (!('serviceWorker' in navigator)) return
  if (isNativeShell()) return
  const isSecure = location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1'
  if (!isSecure) return
  const metaEnv = (import.meta as ImportMeta & { env?: { DEV?: boolean } }).env
  if (metaEnv?.DEV) return
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js', { scope: './' }).catch(() => { /* 静默降级 */ })
  }, { once: true })
}