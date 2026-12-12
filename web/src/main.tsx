/**
 * Ghosyn Web 应用入口：
 * - 发版旧分片 404 自动节流自愈
 * - 商业级鉴权登录屏
 * - 全量懒加载路由表 + 悬停/空闲预取 + View Transitions 平滑切换
 */
import { createRoot } from 'react-dom/client'
import { Suspense, startTransition, useEffect, useState } from 'react'
import { get, post } from './api'
import { AppShell } from './components/AppShell'
import { GhosynLogo, GhosynMark, Icon } from './icons'
import {
  AiToolsPage,
  Director,
  More,
  PAGES,
  TicketDetail,
  WorkbenchPage,
  reloadOnceOnStaleAsset,
  runWithViewTransition,
  scheduleIdleRouteWarmup,
} from './route-loader'
import { registerSilentServiceWorker } from './platform'
import { DialogHost, ErrorBoundary, Skeleton, ToastHost, safeDecode, useTheme } from './ui'
import './style.css'
import './styles/ghosyn.css'
import './styles/perf-upgrade.css'

/**
 * 移动端视口锁定与防意外缩放：
 * - 同步 `--app-vh` 与 `--app-vtop` 到 `visualViewport`，避免 iOS Safari 软键盘弹出时顶栏偏移或整页漂移；
 * - 拦截 iOS Safari 忽视 `user-scalable=no` 时的双指捏合手势（`gesture*` / 多指 `touchmove`）；
 * - 当外层窗口意外被推离 (0,0) 时自动归零，确保所有滑动仅发生在页面内部滚动容器中。
 */
export function installMobileViewportLock(): () => void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return () => {}
  const root = document.documentElement
  const isMobileWidth = () => window.innerWidth <= 959
  let lastVh = ''
  let lastVtop = ''
  let lastKb = false
  let lastWidth = window.innerWidth
  let maxLayoutHeight = Math.max(window.innerHeight || 0, window.visualViewport?.height || 0)

  const syncViewport = () => {
    const vv = window.visualViewport
    const mobile = isMobileWidth()
    if (Math.abs(window.innerWidth - lastWidth) > 40) {
      lastWidth = window.innerWidth
      maxLayoutHeight = Math.max(window.innerHeight || 0, vv?.height || 0)
    } else {
      const curMax = Math.max(window.innerHeight || 0, vv?.height || 0)
      if (curMax > maxLayoutHeight) maxLayoutHeight = curMax
    }
    const vvHeight = Math.round(vv?.height || 0)
    const kbOpen = mobile && vvHeight > 0 && (maxLayoutHeight - vvHeight) > 100
    if (kbOpen !== lastKb) {
      lastKb = kbOpen
      if (kbOpen) root.setAttribute('data-vv-kb', '1')
      else root.removeAttribute('data-vv-kb')
    }
    if (kbOpen) {
      const nextVh = `${vvHeight}px`
      if (nextVh !== lastVh) {
        lastVh = nextVh
        root.style.setProperty('--app-vh', nextVh)
      }
      const nextVtop = `${Math.max(0, Math.round(vv?.offsetTop || 0))}px`
      if (nextVtop !== lastVtop) {
        lastVtop = nextVtop
        root.style.setProperty('--app-vtop', nextVtop)
      }
    } else {
      if (lastVh !== '') {
        lastVh = ''
        root.style.removeProperty('--app-vh')
      }
      if (lastVtop !== '0px') {
        lastVtop = '0px'
        root.style.setProperty('--app-vtop', '0px')
      }
    }
    if (mobile && (window.scrollX !== 0 || window.scrollY !== 0)) {
      window.scrollTo(0, 0)
    }
  }

  const onOrientation = () => {
    maxLayoutHeight = 0
    window.setTimeout(syncViewport, 80)
  }
  // 阻止 iOS Safari 双指捏合缩放手势（Safari 10+ 默认忽略 viewport user-scalable=no）
  const blockGesture = (e: Event) => {
    if (isMobileWidth()) e.preventDefault()
  }
  const blockPinchTouchMove = (e: TouchEvent) => {
    if (isMobileWidth() && e.touches.length > 1) {
      e.preventDefault()
    }
  }

  syncViewport()
  window.addEventListener('resize', syncViewport, { passive: true })
  window.addEventListener('orientationchange', onOrientation, { passive: true })
  const vv = window.visualViewport
  vv?.addEventListener('resize', syncViewport, { passive: true })
  vv?.addEventListener('scroll', syncViewport, { passive: true })
  document.addEventListener('gesturestart', blockGesture, { passive: false })
  document.addEventListener('gesturechange', blockGesture, { passive: false })
  document.addEventListener('gestureend', blockGesture, { passive: false })
  document.addEventListener('touchmove', blockPinchTouchMove, { passive: false })

  return () => {
    window.removeEventListener('resize', syncViewport)
    window.removeEventListener('orientationchange', onOrientation)
    vv?.removeEventListener('resize', syncViewport)
    vv?.removeEventListener('scroll', syncViewport)
    document.removeEventListener('gesturestart', blockGesture)
    document.removeEventListener('gesturechange', blockGesture)
    document.removeEventListener('gestureend', blockGesture)
    document.removeEventListener('touchmove', blockPinchTouchMove)
  }
}

if (typeof window !== 'undefined' && typeof document !== 'undefined' && document.getElementById('root')) {
  installMobileViewportLock()
  registerSilentServiceWorker()
  window.addEventListener('vite:preloadError', ev => {
    ev.preventDefault()
    reloadOnceOnStaleAsset()
  })
  window.addEventListener('error', ev => {
    const el = ev.target as HTMLElement | null
    if (!el || (el.tagName !== 'SCRIPT' && el.tagName !== 'LINK')) return
    const url = (el as HTMLScriptElement).src || (el as HTMLLinkElement).href || ''
    if (url.includes('/assets/')) reloadOnceOnStaleAsset()
  }, true)
}

function useHash() {
  const [h, set] = useState(location.hash || '#/director')
  useEffect(() => {
    const onHash = () => {
      const next = location.hash || '#/director'
      runWithViewTransition(() => {
        startTransition(() => set(next))
      })
    }
    addEventListener('hashchange', onHash)
    return () => removeEventListener('hashchange', onHash)
  }, [])
  return h
}

function Login({ onDone }: { onDone: () => void }) {
  useTheme()
  const [pw, setPw] = useState('')
  const [showPw, setShowPw] = useState(false)
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!pw || busy) return
    setBusy(true)
    setErr('')
    try {
      await post('api/login', { password: pw })
      setPw('')
      onDone()
    } catch (x: any) {
      setErr(x.message || '登录失败')
    } finally {
      setBusy(false)
    }
  }

  const plain = location.protocol === 'http:' && location.hostname !== '127.0.0.1' && location.hostname !== 'localhost'
  return (
    <main className="login">
      <div className="login__frame">
        <form onSubmit={submit} className="login__card">
          <div className="login__brand">
            <GhosynLogo size={42} heading subtitle="多引擎 AI 工程与 GY 智能体指挥台" />
          </div>
          <label className="field">
            <span>管理员口令</span>
            <div className="login__pw">
              <input
                type={showPw ? 'text' : 'password'}
                autoComplete="current-password"
                value={pw}
                onChange={e => setPw(e.target.value)}
                placeholder="管理口令"
                autoFocus
              />
              <button
                type="button"
                className="ghost small login__eye"
                aria-label={showPw ? '隐藏口令' : '显示口令'}
                onClick={() => setShowPw(v => !v)}
              >
                <Icon name={showPw ? 'eyeOff' : 'eye'} size={16} />
              </button>
            </div>
          </label>
          <button type="submit" className="primary wide" disabled={busy || !pw}>
            {busy ? '登录中…' : '登录'}
          </button>
          {err && <p className="formerr" role="alert">{err}</p>}
          {plain && <p className="login__note">当前为 HTTP 连接，建议在内网或反向代理 HTTPS 环境下使用。</p>}
        </form>
      </div>
    </main>
  )
}

function App() {
  const h = useHash()
  const [auth, setAuth] = useState<'unknown' | 'in' | 'out'>('unknown')

  useEffect(() => {
    get('api/me').then(m => setAuth(m?.authenticated ? 'in' : 'out')).catch(() => setAuth('out'))
    const f = () => setAuth('out')
    addEventListener('sa-401', f)
    return () => removeEventListener('sa-401', f)
  }, [])

  // 兼容旧快捷路径：#/skills、#/mcp、#/channels 自动归一化到能力中心对应分段，杜绝 404
  useEffect(() => {
    const aliasMatch = /^#\/(skills|mcp|channels)(?:\/|\?|$)/.exec(h)
    if (aliasMatch) {
      const targetTab = aliasMatch[1]
      location.replace(`#/hub?tab=${targetTab}`)
    }
  }, [h])

  const ticketMatch = /^#\/tickets\/([^/?]+)/.exec(h)
  const wbMatch = /^#\/workbench\/([^/?]+)/.exec(h)
  const rawKey = /^#\/([a-z0-9-]+)/.exec(h)?.[1] || 'director'
  const normalizedKey = (rawKey === 'skills' || rawKey === 'mcp' || rawKey === 'channels') ? 'hub' : rawKey
  // 未知路由统一归一化为 director，保证 AppShell 布局模式与主舞台内容始终同步
  const key = ticketMatch ? 'tickets' : (normalizedKey === 'more' || normalizedKey === 'pi' || PAGES[normalizedKey]) ? normalizedKey : 'director'

  useEffect(() => {
    if (auth !== 'in') return
    return scheduleIdleRouteWarmup(key)
  }, [auth, key])

  if (auth === 'unknown') {
    return (
      <main className="login">
        <div className="login__boot">
          <GhosynMark size={36} />
          <p className="meta">正在连接 Ghosyn 控制台…</p>
        </div>
      </main>
    )
  }

  if (auth === 'out') {
    return (
      <>
        <Login onDone={() => setAuth('in')} />
        <ToastHost />
        <DialogHost />
      </>
    )
  }

  const logout = () => {
    post('api/logout', {}).catch(() => {}).finally(() => setAuth('out'))
  }

  const Page = PAGES[key]
  const wbTicketId = wbMatch?.[1] ? safeDecode(wbMatch[1]) : undefined

  return (
    <AppShell hash={h} routeKey={key} isTicketDetail={Boolean(ticketMatch)} onLogout={logout}>
      <Suspense fallback={<div className="page"><Skeleton rows={5} /></div>}>
        {ticketMatch
          ? <TicketDetail key={ticketMatch[1]} id={safeDecode(ticketMatch[1]!)} />
          : key === 'workbench'
            ? <WorkbenchPage ticketId={wbTicketId} />
            : key === 'pi'
              ? <AiToolsPage initialTab="pi-container" />
              : key === 'more'
                ? <More onLogout={logout} />
                : Page
                  ? <Page />
                  : <Director />}
      </Suspense>
    </AppShell>
  )
}

const rootEl = typeof document !== 'undefined' ? document.getElementById('root') : null
if (rootEl) {
  createRoot(rootEl).render(<ErrorBoundary><App /></ErrorBoundary>)
}
