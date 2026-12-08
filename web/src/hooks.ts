import { useCallback, useEffect, useRef, useState } from 'react'
import { get } from './api'
export const ago = (t?: string) => {
  if (!t) return ''
  const s = (Date.now() - Date.parse(t)) / 1000
  if (!Number.isFinite(s)) return ''
  return s < 60 ? '刚刚' : s < 3600 ? `${Math.floor(s / 60)} 分钟前` : s < 86400 ? `${Math.floor(s / 3600)} 小时前` : `${Math.floor(s / 86400)} 天前`
}
export const money = (n?: number) => (typeof n === 'number' ? `$${n.toFixed(n < 1 ? 4 : 2)}` : '—')
interface PollState<T> {
  path: string | null
  d: T | undefined
  err: string
  status: number
}

/** GET with periodic refresh, refresh on return to the page, no overlapping requests, and a manual reload. */
export function usePoll<T>(path: string | null, ms = 5000) {
  const [state, setState] = useState<PollState<T>>(() => ({ path, d: undefined, err: '', status: 0 }))
  const busy = useRef(false)
  const alive = useRef(true)
  const ctlRef = useRef<AbortController | null>(null)
  const lastJsonRef = useRef('')
  const pendingReloadRef = useRef(false)
  const waitersRef = useRef<Array<() => void>>([])

  const run = useCallback(async (force = false): Promise<void> => {
    if (!path) return
    if (busy.current) {
      if (!force) return
      // 手动刷新遇上后台定时轮询在途时，挂起一次紧随其后的重拉，避免状态变更被静默吞掉
      pendingReloadRef.current = true
      await new Promise<void>(resolve => { waitersRef.current.push(resolve) })
      return
    }
    busy.current = true
    const ctl = new AbortController()
    ctlRef.current = ctl
    try {
      const v = await get<T>(path, ctl.signal)
      if (alive.current && !ctl.signal.aborted) {
        let nextJson = ''
        try { nextJson = JSON.stringify(v) } catch { nextJson = '' }
        const dataChanged = !nextJson || nextJson !== lastJsonRef.current
        if (dataChanged) lastJsonRef.current = nextJson
        setState(prev => {
          const base = prev.path === path ? prev : { path, d: undefined, err: '', status: 0 }
          const nextD = dataChanged ? v : base.d
          if (base.path === path && nextD === base.d && base.err === '' && base.status === 200) return prev
          return { path, d: nextD, err: '', status: 200 }
        })
      }
    } catch (e: any) {
      if (e?.name === 'AbortError' || ctl.signal.aborted) return
      if (alive.current) {
        const msg = String(e.message)
        const st = e.status || 0
        setState(prev => {
          const base = prev.path === path ? prev : { path, d: undefined, err: '', status: 0 }
          return { ...base, path, err: msg, status: st }
        })
      }
    } finally {
      if (ctlRef.current === ctl) {
        ctlRef.current = null
        busy.current = false
        if (pendingReloadRef.current && alive.current) {
          pendingReloadRef.current = false
          const pendingWaiters = waitersRef.current.splice(0)
          void run(false).finally(() => { for (const fn of pendingWaiters) fn() })
        } else {
          for (const fn of waitersRef.current.splice(0)) fn()
        }
      }
    }
  }, [path])

  const reload = useCallback(() => run(true), [run])

  useEffect(() => {
    alive.current = true
    lastJsonRef.current = ''
    pendingReloadRef.current = false
    setState({ path, d: undefined, err: '', status: 0 })
    void run(false)
    const t = setInterval(() => { if (!document.hidden) void run(false) }, ms)
    const v = () => { if (!document.hidden) void run(false) }
    document.addEventListener('visibilitychange', v)
    window.addEventListener('pageshow', v)
    return () => {
      alive.current = false
      pendingReloadRef.current = false
      ctlRef.current?.abort()
      ctlRef.current = null
      busy.current = false
      for (const fn of waitersRef.current.splice(0)) fn()
      clearInterval(t)
      document.removeEventListener('visibilitychange', v)
      window.removeEventListener('pageshow', v)
    }
  }, [run, ms, path])

  // 路径切换时同步归零旧缓存，避免首帧闪现前一工单数据
  const isCurrent = state.path === path
  return {
    d: isCurrent ? state.d : undefined,
    err: isCurrent ? state.err : '',
    status: isCurrent ? state.status : 0,
    reload,
  }
}
