/**
 * Ghosyn Web 应用入口：
 * - 发版旧分片 404 自动节流自愈
 * - 商业级鉴权登录屏
 * - 全量懒加载路由表（首屏体积精简，按域拆包）
 */
import { createRoot } from 'react-dom/client'
import { Suspense, lazy, useEffect, useState, type ComponentType } from 'react'
import { get, post } from './api'
import { AppShell } from './components/AppShell'
import { GhosynLogo, GhosynMark, Icon } from './icons'
import { DialogHost, ErrorBoundary, Skeleton, ToastHost, safeDecode, useTheme } from './ui'
import './style.css'
import './styles/ghosyn.css'

const CHUNK_LOAD_ERR_RE = /ChunkLoadError|Failed to fetch dynamically imported module|Importing a module script failed|Loading chunk/i

/** 节流自动刷新一次，应对发版后旧标签页请求已清理分片导致的 404。 */
function reloadOnceOnStaleAsset(): boolean {
  try {
    const last = Number(sessionStorage.getItem('sa-chunk-reload-at') || '0')
    if (!last || Date.now() - last > 15_000) {
      sessionStorage.setItem('sa-chunk-reload-at', String(Date.now()))
      location.reload()
      return true
    }
  } catch { /* 忽略无 sessionStorage 环境 */ }
  return false
}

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

  const syncViewport = () => {
    const vv = window.visualViewport
    const height = Math.round(vv?.height || window.innerHeight || 0)
    const offsetTop = Math.max(0, Math.round(vv?.offsetTop || 0))
    if (height > 0) {
      root.style.setProperty('--app-vh', `${height}px`)
    }
    root.style.setProperty('--app-vtop', isMobileWidth() ? `${offsetTop}px` : '0px')
    if (isMobileWidth() && (window.scrollX !== 0 || window.scrollY !== 0)) {
      window.scrollTo(0, 0)
    }
  }

  const onOrientation = () => window.setTimeout(syncViewport, 80)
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

function lazyWithRetry<T extends ComponentType<any>>(loader: () => Promise<{ default: T }>) {
  return lazy(async () => {
    try {
      return await loader()
    } catch (err: any) {
      const msg = String(err?.message || err || '')
      if (CHUNK_LOAD_ERR_RE.test(msg) && reloadOnceOnStaleAsset()) {
        return await new Promise<{ default: T }>(() => {})
      }
      throw err
    }
  })
}

const Director = lazyWithRetry(() => import('./director').then(m => ({ default: m.Director })))
const WorkbenchPage = lazyWithRetry(() => import('./workbench').then(m => ({ default: m.WorkbenchPage })))
const HubPage = lazyWithRetry(() => import('./hub').then(m => ({ default: m.HubPage })))
const Today = lazyWithRetry(() => import('./tickets').then(m => ({ default: m.Today })))
const Tickets = lazyWithRetry(() => import('./tickets').then(m => ({ default: m.Tickets })))
const TicketDetail = lazyWithRetry(() => import('./tickets').then(m => ({ default: m.TicketDetail })))
const NewTask = lazyWithRetry(() => import('./pages').then(m => ({ default: m.NewTask })))
const Projects = lazyWithRetry(() => import('./pages').then(m => ({ default: m.Projects })))
const Usage = lazyWithRetry(() => import('./pages').then(m => ({ default: m.Usage })))
const Events = lazyWithRetry(() => import('./pages').then(m => ({ default: m.Events })))
const Decisions = lazyWithRetry(() => import('./pages').then(m => ({ default: m.Decisions })))
const System = lazyWithRetry(() => import('./pages').then(m => ({ default: m.System })))
const Connections = lazyWithRetry(() => import('./pages').then(m => ({ default: m.Connections })))
const Secrets = lazyWithRetry(() => import('./pages').then(m => ({ default: m.Secrets })))
const Councils = lazyWithRetry(() => import('./pages').then(m => ({ default: m.Councils })))
const More = lazyWithRetry(() => import('./pages').then(m => ({ default: m.More })))
const Settings = lazyWithRetry(() => import('./settings').then(m => ({ default: m.Settings })))
const MemoryPage = lazyWithRetry(() => import('./memory').then(m => ({ default: m.MemoryPage })))
const SchedulerPage = lazyWithRetry(() => import('./scheduler').then(m => ({ default: m.SchedulerPage })))
const MissionsPage = lazyWithRetry(() => import('./missions').then(m => ({ default: m.MissionsPage })))
const RemoteNodesPage = lazyWithRetry(() => import('./remote').then(m => ({ default: m.RemoteNodesPage })))
const TerminalPage = lazyWithRetry(() => import('./terminal').then(m => ({ default: m.TerminalPage })))
const DevEnv = lazyWithRetry(() => import('./devenv').then(m => ({ default: m.DevEnv })))
const AiToolsPage = lazyWithRetry(() => import('./tools').then(m => ({ default: m.AiToolsPage })))
const PiLegacyPage = lazyWithRetry(() => import('./tools').then(m => ({ default: m.AiToolsPage })).then(m => ({ default: (props: Record<string, unknown>) => <m.default {...props} initialTab="pi-container" /> })))
const Pentest = lazyWithRetry(() => import('./pentest').then(m => ({ default: m.Pentest })))
const Defense = lazyWithRetry(() => import('./pentest').then(m => ({ default: m.Defense })))

const PAGES: Record<string, ComponentType<any>> = {
  director: Director,
  workbench: WorkbenchPage,
  hub: HubPage,
  today: Today,
  tickets: Tickets,
  new: NewTask,
  projects: Projects,
  usage: Usage,
  events: Events,
  decisions: Decisions,
  system: System,
  connections: Connections,
  secrets: Secrets,
  councils: Councils,
  settings: Settings,
  memory: MemoryPage,
  schedules: SchedulerPage,
  missions: MissionsPage,
  remote: RemoteNodesPage,
  terminal: TerminalPage,
  devenv: DevEnv,
  tools: AiToolsPage,
  pi: PiLegacyPage,
  pentest: Pentest,
  defense: Defense,
}

function useHash() {
  const [h, set] = useState(location.hash || '#/director')
  useEffect(() => {
    const f = () => set(location.hash || '#/director')
    addEventListener('hashchange', f)
    return () => removeEventListener('hashchange', f)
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
            <GhosynLogo size={42} heading subtitle="多引擎 AI 工程与 SA助手指挥台" />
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

  const ticketMatch = /^#\/tickets\/([^/?]+)/.exec(h)
  const wbMatch = /^#\/workbench\/([^/?]+)/.exec(h)
  const rawKey = /^#\/([a-z0-9-]+)/.exec(h)?.[1] || 'director'
  // 未知路由统一归一化为 director，保证 AppShell 布局模式与主舞台内容始终同步
  const key = ticketMatch ? 'tickets' : (rawKey === 'more' || PAGES[rawKey]) ? rawKey : 'director'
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
