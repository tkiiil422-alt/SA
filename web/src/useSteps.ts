import { useCallback, useEffect, useRef, useState } from 'react'
import { API, HttpError, get } from './api'
import { getFetchCredentials, withPlatformAuthHeaders } from './platform'

export interface Step {
  id: number
  seq: number
  at: string
  kind: string
  tool?: string
  summary: string
  detail?: string
  status: string
  ms?: number
  /** 执行这一步的模型（或子代理引擎报告的模型）。 */
  model?: string
  /** 引擎标识（`pi` / `claude-code` / `codex` / `opencode` / `agy` / `script`）。 */
  runnerId?: string
  /** 外部引擎会话/线程 ID。 */
  sessionId?: string
  /** 语义阶段标识（`thinking` / `tool` / `message` / `approval` / `diff` / `usage` / `turn`）。 */
  phase?: string
  /** 用量快照。 */
  usage?: { inputTokens?: number; cachedTokens?: number; outputTokens?: number; costUsd?: number }
  /** 子代理编排成员与当前状态。 */
  agents?: { role: string; name?: string; model?: string; state: string }[]
}

export interface LiveToolOutput {
  tool?: string
  callId?: string
  text: string
}

export interface LiveUsageSnapshot {
  inputTokens?: number
  cachedTokens?: number
  outputTokens?: number
  costUsd?: number
  runnerId?: string
  model?: string
}

interface RawDeltaEvent {
  ticketId: string
  seq: number
  at: string
  kind: 'thought' | 'message' | 'tool_output' | 'usage' | 'status'
  runnerId?: string
  sessionId?: string
  model?: string
  tool?: string
  callId?: string
  text?: string
  usage?: { inputTokens?: number; cachedTokens?: number; outputTokens?: number; costUsd?: number }
}

interface StepsStreamState {
  ownerId: string
  steps: Step[]
  live: boolean
  hasMore: boolean
  oldestSeq: number
  loadingMore: boolean
  streamingThought: string
  streamingText: string
  liveToolOutput: LiveToolOutput | null
  liveUsage: LiveUsageSnapshot | null
}

const emptyStepsState = (ownerId: string): StepsStreamState => ({
  ownerId,
  steps: [],
  live: false,
  hasMore: false,
  oldestSeq: 0,
  loadingMore: false,
  streamingThought: '',
  streamingText: '',
  liveToolOutput: null,
  liveUsage: null,
})

const INITIAL_STEPS_LIMIT = 60
const LOAD_OLDER_BATCH = 80
const MAX_LOADED_STEPS = 1_500
const MAX_DELTA_CHARS = 16_384
const capTail = (s: string) => (s.length > MAX_DELTA_CHARS ? s.slice(-MAX_DELTA_CHARS) : s)

/** 订阅工单步进活动流与实时增量 delta（思考/回复/工具 stdout/用量）；默认按需只加载最近 60 条，支持点击向前翻页，严格按工单 id 隔离避免跨会话串流。 */
export function useSteps(id: string) {
  const [state, setState] = useState<StepsStreamState>(() => emptyStepsState(id))
  const capRef = useRef(300)
  const oldestSeqRef = useRef(0)
  const olderCtlRef = useRef<AbortController | null>(null)
  const idRef = useRef(id)
  idRef.current = id

  useEffect(() => {
    olderCtlRef.current?.abort()
    olderCtlRef.current = null
    capRef.current = 300
    oldestSeqRef.current = 0
    setState(emptyStepsState(id))
    if (!id) return

    let es: EventSource | undefined
    let timer: number | undefined
    let retryTimer: number | undefined
    let pullCtl: AbortController | undefined
    let probeCtl: AbortController | undefined
    let probing = false
    let lastProbeAt = 0
    let lastSeq = 0
    let dead = false
    let notFound = false
    let streaming = false

    const updateOwned = (updater: (cur: StepsStreamState) => StepsStreamState) => {
      if (dead) return
      setState(prev => {
        const base = prev.ownerId === id ? prev : emptyStepsState(id)
        return updater(base)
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
          // 登录已过期：中止 SSE 重连与轮询并通知登录壳层
          dead = true
          es?.close()
          es = undefined
          if (timer) { clearTimeout(timer); timer = undefined }
          if (retryTimer) { clearTimeout(retryTimer); retryTimer = undefined }
          window.dispatchEvent(new Event('sa-401'))
        }
      } catch {
        // 断网或组件卸载导致的失败不触发 401
      } finally {
        if (probeCtl === ctl) probeCtl = undefined
        probing = false
      }
    }

    const merge = (items: Step[], extra?: { hasMore?: boolean; oldestSeq?: number }) => updateOwned(cur => {
      const m = new Map(cur.steps.map(s => [s.id, s]))
      items.forEach(s => m.set(s.id, s))
      const sorted = [...m.values()].sort((a, b) => a.seq - b.seq).slice(-capRef.current)
      const nextOldest = extra?.oldestSeq && extra.oldestSeq > 0
        ? (cur.oldestSeq > 0 ? Math.min(cur.oldestSeq, extra.oldestSeq) : extra.oldestSeq)
        : (sorted[0]?.seq ?? cur.oldestSeq)
      oldestSeqRef.current = nextOldest
      return {
        ...cur,
        steps: sorted,
        oldestSeq: nextOldest,
        ...(extra?.hasMore !== undefined ? { hasMore: extra.hasMore } : {}),
      }
    })

    const pull = async () => {
      if (dead || notFound) return
      pullCtl?.abort()
      const ctl = new AbortController()
      pullCtl = ctl
      try {
        const isInitial = lastSeq === 0
        const d = await get(
          `api/tickets/${encodeURIComponent(id)}/activity?${isInitial ? `limit=${INITIAL_STEPS_LIMIT}` : `after=${lastSeq}`}`,
          ctl.signal,
        )
        if (dead || ctl.signal.aborted) return
        if ((d.last || 0) < lastSeq) {
          lastSeq = 0
          oldestSeqRef.current = 0
          updateOwned(cur => ({ ...cur, steps: [], oldestSeq: 0, hasMore: false }))
        }
        lastSeq = Math.max(lastSeq, d.last || 0)
        if (d.items?.length) {
          merge(d.items, isInitial ? { hasMore: Boolean(d.hasMore), oldestSeq: Number(d.oldestSeq || d.items[0]?.seq || 0) } : undefined)
        } else if (isInitial) {
          updateOwned(cur => ({ ...cur, hasMore: Boolean(d.hasMore) }))
        }
      } catch (e) {
        if (dead || ctl.signal.aborted || (e instanceof Error && e.name === 'AbortError')) return
        if (e instanceof HttpError && (e.status === 404 || e.status === 400)) notFound = true
        else if (e instanceof HttpError && e.status === 401) {
          dead = true
          es?.close()
          es = undefined
        }
      } finally {
        if (pullCtl === ctl) pullCtl = undefined
      }
    }

    const poll = async () => {
      timer = undefined
      if (dead || streaming || notFound) return
      await pull()
      if (!dead && !streaming && !notFound) timer = window.setTimeout(poll, 3000)
    }

    const open = () => {
      if (dead || notFound) return
      if (typeof EventSource === 'undefined') {
        void poll()
        return
      }
      es = new EventSource(API(`api/tickets/${encodeURIComponent(id)}/activity/stream?after=${lastSeq}`))
      es.onopen = () => {
        if (dead) return
        streaming = true
        updateOwned(cur => ({ ...cur, live: true }))
        if (timer) {
          clearTimeout(timer)
          timer = undefined
        }
      }
      es.addEventListener('step', e => {
        if (dead) return
        let s: Step
        try { s = JSON.parse((e as MessageEvent).data) as Step } catch { return }
        lastSeq = Math.max(lastSeq, s.seq)
        updateOwned(cur => {
          const m = new Map(cur.steps.map(x => [x.id, x]))
          m.set(s.id, s)
          const stepsNext = [...m.values()].sort((a, b) => a.seq - b.seq).slice(-capRef.current)
          if (oldestSeqRef.current === 0 && stepsNext[0]) oldestSeqRef.current = stepsNext[0].seq
          let thought = cur.streamingThought
          let text = cur.streamingText
          let toolOut = cur.liveToolOutput
          if (s.kind === 'think') {
            thought = ''
          } else if (s.kind === 'say') {
            text = ''
          } else if (s.kind === 'user' || s.kind === 'turn') {
            thought = ''
            text = ''
            toolOut = null
          } else if (s.kind === 'tool' && s.status !== 'running') {
            toolOut = toolOut && (!s.tool || toolOut.tool === s.tool) ? null : toolOut
          }
          return {
            ...cur,
            steps: stepsNext,
            streamingThought: thought,
            streamingText: text,
            liveToolOutput: toolOut,
          }
        })
      })
      es.addEventListener('delta', e => {
        if (dead) return
        let d: RawDeltaEvent
        try { d = JSON.parse((e as MessageEvent).data) as RawDeltaEvent } catch { return }
        if (d.ticketId && d.ticketId !== id) return
        updateOwned(cur => {
          if (d.kind === 'thought' && d.text) {
            return { ...cur, streamingThought: capTail(cur.streamingThought + d.text) }
          }
          if (d.kind === 'message' && d.text) {
            return { ...cur, streamingText: capTail(cur.streamingText + d.text) }
          }
          if (d.kind === 'tool_output' && d.text) {
            const prev = cur.liveToolOutput
            const liveToolOutput: LiveToolOutput = !prev || (d.callId && prev.callId && prev.callId !== d.callId)
              ? { ...(d.tool ? { tool: d.tool } : {}), ...(d.callId ? { callId: d.callId } : {}), text: capTail(d.text) }
              : {
                  tool: d.tool ?? prev.tool,
                  callId: d.callId ?? prev.callId,
                  text: capTail(`${prev.text}${d.text}`),
                }
            return { ...cur, liveToolOutput }
          }
          if (d.kind === 'usage' && d.usage) {
            return {
              ...cur,
              liveUsage: {
                ...d.usage,
                ...(d.runnerId ? { runnerId: d.runnerId } : {}),
                ...(d.model ? { model: d.model } : {}),
              },
            }
          }
          return cur
        })
      })
      es.onerror = () => {
        if (dead) return
        streaming = false
        updateOwned(cur => ({ ...cur, live: false }))
        es?.close()
        es = undefined
        void probeUnauthorized()
        if (!dead) {
          if (!timer) void poll()
          if (retryTimer) clearTimeout(retryTimer)
          retryTimer = window.setTimeout(() => {
            retryTimer = undefined
            if (!dead && !es) open()
          }, 10000)
        }
      }
    }

    void pull().finally(() => {
      if (!dead) open()
    })

    const vis = () => {
      if (dead || document.hidden || notFound) return
      void pull()
      if ((!es || es.readyState !== 1) && !dead && !notFound) {
        es?.close()
        es = undefined
        open()
      }
    }
    document.addEventListener('visibilitychange', vis)
    window.addEventListener('pageshow', vis)
    window.addEventListener('online', vis)

    return () => {
      dead = true
      olderCtlRef.current?.abort()
      olderCtlRef.current = null
      pullCtl?.abort()
      pullCtl = undefined
      es?.close()
      es = undefined
      probeCtl?.abort()
      probeCtl = undefined
      if (timer) clearTimeout(timer)
      if (retryTimer) clearTimeout(retryTimer)
      document.removeEventListener('visibilitychange', vis)
      window.removeEventListener('pageshow', vis)
      window.removeEventListener('online', vis)
    }
  }, [id])

  const loadOlder = useCallback(async () => {
    const targetId = idRef.current
    const cursor = oldestSeqRef.current
    if (!targetId || cursor <= 1) return
    olderCtlRef.current?.abort()
    const ctl = new AbortController()
    olderCtlRef.current = ctl
    setState(prev => (prev.ownerId === targetId ? { ...prev, loadingMore: true } : prev))
    try {
      const d = await get(
        `api/tickets/${encodeURIComponent(targetId)}/activity?before=${cursor}&limit=${LOAD_OLDER_BATCH}`,
        ctl.signal,
      )
      if (ctl.signal.aborted || idRef.current !== targetId) return
      const olderItems: Step[] = Array.isArray(d?.items) ? d.items : []
      capRef.current = Math.min(MAX_LOADED_STEPS, Math.max(capRef.current + olderItems.length + 40, 300))
      setState(prev => {
        if (prev.ownerId !== targetId) return prev
        const m = new Map<number, Step>()
        for (const s of olderItems) m.set(s.id, s)
        for (const s of prev.steps) m.set(s.id, s)
        const sorted = [...m.values()].sort((a, b) => a.seq - b.seq).slice(-capRef.current)
        const nextOldest = Number(d?.oldestSeq || sorted[0]?.seq || prev.oldestSeq)
        oldestSeqRef.current = nextOldest
        return {
          ...prev,
          steps: sorted,
          oldestSeq: nextOldest,
          hasMore: Boolean(d?.hasMore) && olderItems.length > 0,
          loadingMore: false,
        }
      })
    } catch {
      if (!ctl.signal.aborted && idRef.current === targetId) {
        setState(prev => (prev.ownerId === targetId ? { ...prev, loadingMore: false } : prev))
      }
    } finally {
      if (olderCtlRef.current === ctl) olderCtlRef.current = null
    }
  }, [])

  const isCurrent = state.ownerId === id
  return {
    steps: isCurrent ? state.steps : [],
    live: isCurrent ? state.live : false,
    hasMore: isCurrent ? state.hasMore : false,
    loadingMore: isCurrent ? state.loadingMore : false,
    loadOlder,
    streamingThought: isCurrent ? state.streamingThought : '',
    streamingText: isCurrent ? state.streamingText : '',
    liveToolOutput: isCurrent ? state.liveToolOutput : null,
    liveUsage: isCurrent ? state.liveUsage : null,
  }
}
