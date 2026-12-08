import { useEffect, useRef, useState } from 'react'
import { API, HttpError, get } from './api'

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
  /** 引擎标识（`pi` / `claude-code` / `codex` / `opencode` / `script`）。 */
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

const MAX_DELTA_CHARS = 16_384
const capTail = (s: string) => (s.length > MAX_DELTA_CHARS ? s.slice(-MAX_DELTA_CHARS) : s)

/** 订阅工单步进活动流与实时增量 delta（思考/回复/工具 stdout/用量）；SSE 断开时自动退回 3 秒轮询。 */
export function useSteps(id: string) {
  const [steps, setSteps] = useState<Step[]>([])
  const [live, setLive] = useState(false)
  const [streamingThought, setStreamingThought] = useState('')
  const [streamingText, setStreamingText] = useState('')
  const [liveToolOutput, setLiveToolOutput] = useState<LiveToolOutput | null>(null)
  const [liveUsage, setLiveUsage] = useState<LiveUsageSnapshot | null>(null)
  const last = useRef(0)

  useEffect(() => {
    setSteps([])
    setLive(false)
    setStreamingThought('')
    setStreamingText('')
    setLiveToolOutput(null)
    setLiveUsage(null)
    last.current = 0
    if (!id) return

    let es: EventSource | undefined
    let timer: number | undefined
    let retryTimer: number | undefined
    let probeCtl: AbortController | undefined
    let probing = false
    let lastProbeAt = 0
    let dead = false
    let notFound = false
    let streaming = false

    const probeUnauthorized = async () => {
      if (dead || probing || Date.now() - lastProbeAt < 3000) return
      probing = true
      lastProbeAt = Date.now()
      const ctl = new AbortController()
      probeCtl = ctl
      try {
        const res = await fetch(API('api/me'), { credentials: 'same-origin', signal: ctl.signal })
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

    const merge = (items: Step[]) => setSteps(prev => {
      const m = new Map(prev.map(s => [s.id, s]))
      items.forEach(s => m.set(s.id, s))
      return [...m.values()].sort((a, b) => a.seq - b.seq).slice(-500)
    })

    const pull = async () => {
      if (notFound) return
      try {
        const d = await get(`api/tickets/${encodeURIComponent(id)}/activity?${last.current ? `after=${last.current}` : 'limit=200'}`)
        if ((d.last || 0) < last.current) {
          last.current = 0
          setSteps([])
        }
        last.current = Math.max(last.current, d.last || 0)
        if (d.items?.length) merge(d.items)
      } catch (e) {
        if (e instanceof HttpError && (e.status === 404 || e.status === 400)) notFound = true
        else if (e instanceof HttpError && e.status === 401) {
          dead = true
          es?.close()
          es = undefined
        }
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
      es = new EventSource(API(`api/tickets/${encodeURIComponent(id)}/activity/stream?after=${last.current}`))
      es.onopen = () => {
        streaming = true
        setLive(true)
        if (timer) {
          clearTimeout(timer)
          timer = undefined
        }
      }
      es.addEventListener('step', e => {
        let s: Step
        try { s = JSON.parse((e as MessageEvent).data) as Step } catch { return }
        last.current = Math.max(last.current, s.seq)
        merge([s])
        if (s.kind === 'think') {
          setStreamingThought('')
        } else if (s.kind === 'say') {
          setStreamingText('')
        } else if (s.kind === 'user') {
          setStreamingThought('')
          setStreamingText('')
          setLiveToolOutput(null)
        } else if (s.kind === 'tool' && s.status !== 'running') {
          setLiveToolOutput(prev => (prev && (!s.tool || prev.tool === s.tool) ? null : prev))
        } else if (s.kind === 'turn') {
          setStreamingThought('')
          setStreamingText('')
          setLiveToolOutput(null)
        }
      })
      es.addEventListener('delta', e => {
        let d: RawDeltaEvent
        try { d = JSON.parse((e as MessageEvent).data) as RawDeltaEvent } catch { return }
        if (d.kind === 'thought' && d.text) {
          setStreamingThought(prev => capTail(prev + d.text))
        } else if (d.kind === 'message' && d.text) {
          setStreamingText(prev => capTail(prev + d.text))
        } else if (d.kind === 'tool_output' && d.text) {
          setLiveToolOutput(prev => {
            if (!prev || (d.callId && prev.callId && prev.callId !== d.callId)) {
              return { ...(d.tool ? { tool: d.tool } : {}), ...(d.callId ? { callId: d.callId } : {}), text: capTail(d.text!) }
            }
            return {
              tool: d.tool ?? prev.tool,
              callId: d.callId ?? prev.callId,
              text: capTail(`${prev.text}${d.text}`),
            }
          })
        } else if (d.kind === 'usage' && d.usage) {
          setLiveUsage({
            ...d.usage,
            ...(d.runnerId ? { runnerId: d.runnerId } : {}),
            ...(d.model ? { model: d.model } : {}),
          })
        }
      })
      es.onerror = () => {
        streaming = false
        setLive(false)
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
      if (document.hidden || notFound) return
      void pull()
      if (!es && !dead && !notFound) open()
    }
    document.addEventListener('visibilitychange', vis)
    window.addEventListener('pageshow', vis)
    window.addEventListener('online', vis)

    return () => {
      dead = true
      es?.close()
      probeCtl?.abort()
      probeCtl = undefined
      if (timer) clearTimeout(timer)
      if (retryTimer) clearTimeout(retryTimer)
      document.removeEventListener('visibilitychange', vis)
      window.removeEventListener('pageshow', vis)
      window.removeEventListener('online', vis)
    }
  }, [id])

  return { steps, live, streamingThought, streamingText, liveToolOutput, liveUsage }
}
