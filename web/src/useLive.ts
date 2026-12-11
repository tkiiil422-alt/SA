import { createContext, useContext, useEffect, useState } from 'react'
import { API, get } from './api'
import { getFetchCredentials, withPlatformAuthHeaders } from './platform'
import type { LiveBoardSnapshot, LiveRunningStep } from '../../src/shared/api-types.ts'

export type RunningStep = LiveRunningStep
export type Board = LiveBoardSnapshot
export interface Live {
  board?: Board
  live: boolean
  /** 后台切回或断网恢复时正在同步最新态势（用于展示非阻塞式重连补偿条）。 */
  resyncing?: boolean
  err: string
  skew: number
}

/**
 * One connection for the whole console: SSE on api/live/stream, which only sends when the board changed.
 * While the stream is down it rebuilds the same board from the plain endpoints every 5 s.
 */
export function useLiveSource(enabled: boolean): Live {
  const [state, setState] = useState<Live>({ live: false, resyncing: false, err: '', skew: 0 })
  useEffect(() => {
    if (!enabled) return
    let es: EventSource | undefined
    let timer: number | undefined
    let retry: number | undefined
    let resyncTimer: number | undefined
    let probeCtl: AbortController | undefined
    let probing = false
    let lastProbeAt = 0
    let lastFingerprint = ''
    let hadConnectedOnce = false
    let dead = false
    const clearResyncSoon = () => {
      if (resyncTimer) clearTimeout(resyncTimer)
      resyncTimer = window.setTimeout(() => {
        resyncTimer = undefined
        if (!dead) setState(prev => (prev.resyncing ? { ...prev, resyncing: false } : prev))
      }, 900)
    }
    const take = (b: Board, live: boolean) => {
      if (live) hadConnectedOnce = true
      const nextSkew = Date.parse(b.now) - Date.now() || 0
      // 忽略仅 `now` 时间戳刷新而业务状态完全一致的帧，避免整树无意义重渲染
      let fingerprint = ''
      try {
        const { now: _ignoreNow, ...rest } = b
        fingerprint = JSON.stringify(rest)
      } catch {
        fingerprint = ''
      }
      setState(prev => {
        if (
          fingerprint
          && fingerprint === lastFingerprint
          && prev.board
          && prev.live === live
          && !prev.resyncing
          && prev.err === ''
        ) {
          return prev
        }
        lastFingerprint = fingerprint
        return { board: b, live, resyncing: false, err: '', skew: nextSkew }
      })
    }
    const probeUnauthorized = async () => {
      if (dead || probing || Date.now() - lastProbeAt < 3000) return
      probing = true
      lastProbeAt = Date.now()
      const ctl = new AbortController()
      probeCtl = ctl
      try {
        const res = await fetch(API('api/me'), {
          credentials: getFetchCredentials(),
          headers: withPlatformAuthHeaders(),
          signal: ctl.signal,
        })
        if (!dead && !ctl.signal.aborted && res.status === 401) {
          // 登录态已失效：关闭流与轮询/重连定时器，避免无限重连死循环
          dead = true
          es?.close(); es = undefined
          if (timer) { clearTimeout(timer); timer = undefined }
          if (retry) { clearTimeout(retry); retry = undefined }
          if (resyncTimer) { clearTimeout(resyncTimer); resyncTimer = undefined }
          window.dispatchEvent(new Event('sa-401'))
        }
      } catch {
        // 断网或组件卸载导致的请求取消，不触发 401 登录弹窗
      } finally {
        if (probeCtl === ctl) probeCtl = undefined
        probing = false
      }
    }
    const poll = async () => {
      timer = undefined
      if (dead || es?.readyState === 1) return
      try {
        const [o, open, ended] = await Promise.all([get('api/overview'), get('api/tickets?status=open&limit=60'), get('api/tickets?status=ended&limit=8')])
        if (!dead && es?.readyState !== 1) take({ ...o, open: open.items || [], ended: ended.items || [], runningSteps: o.runningSteps || [], usage: o.usage || {} }, false)
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e)
        if (!dead) setState(s => ({ ...s, live: false, err: msg }))
      }
      if (!dead) timer = window.setTimeout(poll, 5000)
    }
    const open = (isResume = false) => {
      if (dead) return
      if (typeof EventSource === 'undefined') { poll(); return }
      if (isResume && hadConnectedOnce) {
        setState(s => ({ ...s, resyncing: true }))
        clearResyncSoon()
      }
      es = new EventSource(API('api/live/stream'))
      es.addEventListener('board', e => take(JSON.parse((e as MessageEvent).data), true))
      es.onerror = () => {
        es?.close(); es = undefined
        setState(s => ({ ...s, live: false }))
        void probeUnauthorized()
        if (!dead && !timer) poll()
        if (!dead && !retry) retry = window.setTimeout(() => { retry = undefined; open(true) }, 8000)
      }
    }
    open(false)
    const vis = () => {
      if (!document.hidden && !dead) {
        if (!es || es.readyState !== 1) {
          if (retry) { clearTimeout(retry); retry = undefined }
          es?.close(); es = undefined
          open(true)
          void poll()
        }
      }
    }
    document.addEventListener('visibilitychange', vis)
    window.addEventListener('pageshow', vis)
    window.addEventListener('online', vis)
    return () => {
      dead = true; es?.close()
      probeCtl?.abort(); probeCtl = undefined
      if (timer) clearTimeout(timer)
      if (retry) clearTimeout(retry)
      if (resyncTimer) clearTimeout(resyncTimer)
      document.removeEventListener('visibilitychange', vis)
      window.removeEventListener('pageshow', vis)
      window.removeEventListener('online', vis)
    }
  }, [enabled])
  return state
}

export const LiveContext = createContext<Live>({ live: false, resyncing: false, err: '', skew: 0 })
export const useLive = () => useContext(LiveContext)

/** Re-renders every second so elapsed clocks tick between board updates. */
export function useTick(ms = 1000) {
  const [, set] = useState(0)
  useEffect(() => { const t = setInterval(() => { if (!document.hidden) set(n => n + 1) }, ms); return () => clearInterval(t) }, [ms])
}

/** 4:07 / 1:02:33 — elapsed time since an ISO timestamp, corrected for server clock skew. */
export function clock(since?: string, skew = 0) {
  if (!since) return ''
  const s = Math.max(0, Math.floor((Date.now() + skew - Date.parse(since)) / 1000))
  if (!Number.isFinite(s)) return ''
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60
  const p = (n: number) => String(n).padStart(2, '0')
  return h ? `${h}:${p(m)}:${p(sec)}` : `${m}:${p(sec)}`
}
export const secondsSince = (at?: string, skew = 0) => at ? Math.max(0, (Date.now() + skew - Date.parse(at)) / 1000) : 0
