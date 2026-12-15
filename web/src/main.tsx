/**
 * Ghosyn Web 应用入口：
 * - 发版旧分片 404 自动节流自愈
 * - 商业级鉴权登录屏
 * - 全量懒加载路由表 + 悬停/空闲预取 + View Transitions 平滑切换
 */
import { createRoot } from 'react-dom/client'
import { Suspense, startTransition, useEffect, useRef, useState } from 'react'
import { get, post } from './api'
import { AppShell } from './components/AppShell'
import { GhosynLogo, GhosynMark, Icon } from './icons'
import {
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
import { installMobileViewportLock } from './hooks/useViewportLock'
import { DialogHost, ErrorBoundary, Skeleton, ToastHost, safeDecode, useTheme } from './ui'
import './style.css'
import './styles/ghosyn.css'
import './styles/perf-upgrade.css'
import './styles/portal.css'
import './styles/shell-polish.css'

export { installMobileViewportLock }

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
  const currentRef = useRef(h)
  currentRef.current = h
  useEffect(() => {
    const sync = () => {
      const next = location.hash || '#/director'
      if (next === currentRef.current) return
      currentRef.current = next
      runWithViewTransition(() => {
        startTransition(() => set(next))
      })
    }
    addEventListener('hashchange', sync)
    addEventListener('popstate', sync)
    return () => {
      removeEventListener('hashchange', sync)
      removeEventListener('popstate', sync)
    }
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
      return
    }
    if (/^#\/pi(?:\/|\?|$)/.test(h)) {
      location.replace('#/tools')
    }
  }, [h])

  const ticketMatch = /^#\/tickets\/([^/?]+)/.exec(h)
  const wbMatch = /^#\/workbench\/([^/?]+)/.exec(h)
  const rawKey = /^#\/([a-z0-9-]+)/.exec(h)?.[1] || 'director'
  const normalizedKey = (rawKey === 'skills' || rawKey === 'mcp' || rawKey === 'channels')
    ? 'hub'
    : rawKey === 'pi' ? 'tools' : rawKey
  // 未知路由统一归一化为 director，保证 AppShell 布局模式与主舞台内容始终同步
  const key = ticketMatch ? 'tickets' : (normalizedKey === 'more' || PAGES[normalizedKey]) ? normalizedKey : 'director'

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
