/**
 * GY 智能体 SSE 流式进度共享解析器（供主舞台 `director.tsx` 与随身工作舱 `MiniCopilotTab` / `FleetTab` 复用）。
 */
import type { DirectorProgressEvent } from '../../src/shared/api-types.ts'

export interface DirectorStreamStep {
  id: string
  kind: 'thinking' | 'tool'
  name?: string
  action?: string
  summary: string
  status: 'running' | 'done' | 'error'
  ms?: number
  pendingActionId?: string
}

/** 将单条 `DirectorProgressEvent` 合并到步骤轨迹数组中（纯函数，不修改原数组）。 */
export function applyDirectorProgressStep(
  prev: readonly DirectorStreamStep[],
  ev: DirectorProgressEvent,
  nextId: () => string,
): DirectorStreamStep[] {
  if (ev.type === 'thinking') {
    const label = ev.message || `第 ${ev.step} 轮思考中…`
    const last = prev[prev.length - 1]
    if (last && last.kind === 'thinking' && last.status === 'running') {
      return [...prev.slice(0, -1), { ...last, summary: label }]
    }
    return [...prev, { id: nextId(), kind: 'thinking', summary: label, status: 'running' }]
  }
  if (ev.type === 'tool_start') {
    const settled = prev.map(s => (s.kind === 'thinking' && s.status === 'running' ? { ...s, status: 'done' as const } : s))
    return [
      ...settled,
      {
        id: nextId(),
        kind: 'tool',
        name: ev.name,
        ...(ev.action ? { action: ev.action } : {}),
        summary: ev.summary || ev.action || ev.name,
        status: 'running',
      },
    ]
  }
  if (ev.type === 'tool_done') {
    const idx = [...prev].reverse().findIndex(s => s.kind === 'tool' && s.status === 'running' && s.name === ev.name)
    if (idx !== -1) {
      const realIdx = prev.length - 1 - idx
      const target = prev[realIdx]!
      const updated: DirectorStreamStep = {
        ...target,
        status: ev.ok ? 'done' : 'error',
        ms: ev.ms,
        summary: ev.summary || target.summary,
        ...(ev.pendingActionId ? { pendingActionId: ev.pendingActionId } : {}),
      }
      return [...prev.slice(0, realIdx), updated, ...prev.slice(realIdx + 1)]
    }
    return [
      ...prev,
      {
        id: nextId(),
        kind: 'tool',
        name: ev.name,
        ...(ev.action ? { action: ev.action } : {}),
        summary: ev.summary || ev.action || ev.name,
        status: ev.ok ? 'done' : 'error',
        ms: ev.ms,
        ...(ev.pendingActionId ? { pendingActionId: ev.pendingActionId } : {}),
      },
    ]
  }
  if (ev.type === 'done') {
    return prev.map(s => (s.status === 'running' ? { ...s, status: 'done' as const } : s))
  }
  return [...prev]
}

/** 消费一条 `text/event-stream` 响应并逐帧回调 `DirectorProgressEvent`。 */
export async function consumeDirectorSseResponse(
  resp: Response,
  onEvent: (ev: DirectorProgressEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  if (!resp.body) return
  const reader = resp.body.getReader()
  const decoder = new TextDecoder()
  let buf = ''

  const dispatchChunk = (chunk: string) => {
    const dataLine = chunk.split(/\r?\n/).find(l => l.startsWith('data:'))
    if (!dataLine) return
    try {
      const ev = JSON.parse(dataLine.slice(5).trim()) as DirectorProgressEvent
      onEvent(ev)
    } catch { /* 忽略非 JSON 心跳或截断片段 */ }
  }

  try {
    while (true) {
      if (signal?.aborted) break
      const { done, value } = await reader.read()
      if (done) break
      buf += decoder.decode(value, { stream: true })
      const chunks = buf.split(/\r?\n\r?\n/)
      buf = chunks.pop() ?? ''
      for (const chunk of chunks) dispatchChunk(chunk)
    }
    buf += decoder.decode()
    if (buf.trim()) dispatchChunk(buf)
  } finally {
    try { await reader.cancel() } catch { /* ignore */ }
  }
}
