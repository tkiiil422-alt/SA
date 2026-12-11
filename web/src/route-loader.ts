/**
 * 路由懒加载、发版旧分片自愈、悬停智能预取与平滑视图过渡（View Transitions API）。
 *
 * - 鼠标悬停或键盘聚焦导航入口时提前预取对应页面 chunk，点击瞬间 0ms 切换；
 * - 集成浏览器原生 `document.startViewTransition`（尊重 `prefers-reduced-motion` 并安全降级）；
 * - 统一管理路由解析与主容器焦点无障碍路由。
 */
import { lazy, type ComponentType } from 'react'

const CHUNK_LOAD_ERR_RE = /ChunkLoadError|Failed to fetch dynamically imported module|Importing a module script failed|Loading chunk/i

/** 节流自动刷新一次，应对发版后旧标签页请求已清理分片导致的 404。 */
export function reloadOnceOnStaleAsset(): boolean {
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

const rawLoaders: Record<string, () => Promise<unknown>> = {
  director: () => import('./director'),
  workbench: () => import('./workbench'),
  hub: () => import('./hub'),
  today: () => import('./tickets'),
  tickets: () => import('./tickets'),
  new: () => import('./pages'),
  projects: () => import('./pages'),
  usage: () => import('./pages'),
  events: () => import('./pages'),
  decisions: () => import('./pages'),
  system: () => import('./pages'),
  connections: () => import('./pages'),
  secrets: () => import('./pages'),
  councils: () => import('./pages'),
  more: () => import('./pages'),
  settings: () => import('./settings'),
  memory: () => import('./memory'),
  schedules: () => import('./scheduler'),
  missions: () => import('./missions'),
  remote: () => import('./remote'),
  terminal: () => import('./terminal'),
  devenv: () => import('./devenv'),
  tools: () => import('./tools'),
  pi: () => import('./tools'),
  pentest: () => import('./pentest'),
  defense: () => import('./pentest'),
}

const prefetchedKeys = new Set<string>()

/** 静默预取指定路由对应模块分片，带幂等去重，绝不抛出未捕获异常。 */
export function prefetchRoute(routeKey: string): void {
  const clean = routeKey.replace(/^#\/?/, '').split(/[/?#]/)[0] || 'director'
  if (!clean || prefetchedKeys.has(clean)) return
  const loader = rawLoaders[clean]
  if (!loader) return
  prefetchedKeys.add(clean)
  void loader().catch(() => {
    prefetchedKeys.delete(clean)
  })
}

/** 浏览器空闲时低优先级预热最高频工作台与任务列表，提升首次切换速度。 */
export function scheduleIdleRouteWarmup(currentKey: string): () => void {
  if (typeof window === 'undefined') return () => {}
  const targets = ['director', 'workbench', 'tickets', 'hub'].filter(k => k !== currentKey)
  let cancelled = false
  const runWarmup = () => {
    if (cancelled) return
    for (const k of targets) prefetchRoute(k)
  }
  const win = window as Window & {
    requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number
    cancelIdleCallback?: (id: number) => void
  }
  if (typeof win.requestIdleCallback === 'function') {
    const id = win.requestIdleCallback(runWarmup, { timeout: 3500 })
    return () => {
      cancelled = true
      win.cancelIdleCallback?.(id)
    }
  }
  const timer = window.setTimeout(runWarmup, 2200)
  return () => {
    cancelled = true
    window.clearTimeout(timer)
  }
}

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches
  } catch {
    return false
  }
}

/**
 * 以原生 View Transitions API 包装状态更新（如路由切换与主题切换）：
 * - 尊重系统 `prefers-reduced-motion`；
 * - 浏览器不支持或测试环境自动零开销直通执行。
 */
export function runWithViewTransition(update: () => void): void {
  const doc = typeof document !== 'undefined'
    ? (document as Document & {
      startViewTransition?: (cb: () => void) => {
        ready?: Promise<void>
        finished?: Promise<void>
        updateCallbackDone?: Promise<void>
      }
    })
    : undefined
  if (!doc || typeof doc.startViewTransition !== 'function' || prefersReducedMotion()) {
    update()
    return
  }
  try {
    const vt = doc.startViewTransition(update)
    vt?.ready?.catch(() => {})
    vt?.finished?.catch(() => {})
    vt?.updateCallbackDone?.catch(() => {})
  } catch {
    update()
  }
}

/** 让出主线程一帧以维持低 INP 响应（优先使用原生 `scheduler.yield()`）。 */
export async function yieldToMainThread(): Promise<void> {
  const sched = (globalThis as { scheduler?: { yield?: () => Promise<void> } }).scheduler
  if (sched && typeof sched.yield === 'function') {
    await sched.yield()
    return
  }
  await new Promise<void>(resolve => setTimeout(resolve, 0))
}

export const Director = lazyWithRetry(() => import('./director').then(m => ({ default: m.Director })))
export const WorkbenchPage = lazyWithRetry(() => import('./workbench').then(m => ({ default: m.WorkbenchPage })))
export const HubPage = lazyWithRetry(() => import('./hub').then(m => ({ default: m.HubPage })))
export const Today = lazyWithRetry(() => import('./tickets').then(m => ({ default: m.Today })))
export const Tickets = lazyWithRetry(() => import('./tickets').then(m => ({ default: m.Tickets })))
export const TicketDetail = lazyWithRetry(() => import('./tickets').then(m => ({ default: m.TicketDetail })))
export const NewTask = lazyWithRetry(() => import('./pages').then(m => ({ default: m.NewTask })))
export const Projects = lazyWithRetry(() => import('./pages').then(m => ({ default: m.Projects })))
export const Usage = lazyWithRetry(() => import('./pages').then(m => ({ default: m.Usage })))
export const Events = lazyWithRetry(() => import('./pages').then(m => ({ default: m.Events })))
export const Decisions = lazyWithRetry(() => import('./pages').then(m => ({ default: m.Decisions })))
export const System = lazyWithRetry(() => import('./pages').then(m => ({ default: m.System })))
export const Connections = lazyWithRetry(() => import('./pages').then(m => ({ default: m.Connections })))
export const Secrets = lazyWithRetry(() => import('./pages').then(m => ({ default: m.Secrets })))
export const Councils = lazyWithRetry(() => import('./pages').then(m => ({ default: m.Councils })))
export const More = lazyWithRetry(() => import('./pages').then(m => ({ default: m.More })))
export const Settings = lazyWithRetry(() => import('./settings').then(m => ({ default: m.Settings })))
export const MemoryPage = lazyWithRetry(() => import('./memory').then(m => ({ default: m.MemoryPage })))
export const SchedulerPage = lazyWithRetry(() => import('./scheduler').then(m => ({ default: m.SchedulerPage })))
export const MissionsPage = lazyWithRetry(() => import('./missions').then(m => ({ default: m.MissionsPage })))
export const RemoteNodesPage = lazyWithRetry(() => import('./remote').then(m => ({ default: m.RemoteNodesPage })))
export const TerminalPage = lazyWithRetry(() => import('./terminal').then(m => ({ default: m.TerminalPage })))
export const DevEnv = lazyWithRetry(() => import('./devenv').then(m => ({ default: m.DevEnv })))
export const AiToolsPage = lazyWithRetry(() => import('./tools').then(m => ({ default: m.AiToolsPage })))
export const Pentest = lazyWithRetry(() => import('./pentest').then(m => ({ default: m.Pentest })))
export const Defense = lazyWithRetry(() => import('./pentest').then(m => ({ default: m.Defense })))

export const PAGES: Record<string, ComponentType<any>> = {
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
  pentest: Pentest,
  defense: Defense,
}
