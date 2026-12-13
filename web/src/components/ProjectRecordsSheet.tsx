import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type {
  ProjectRunRecord, ProjectRunRecordsResponse, WorkbenchFleetItem, WorkbenchHistoryResponse,
} from '../../../src/shared/api-types.ts'
import { get, HttpError } from '../api'
import { Empty, Sheet } from '../ui'
import { Icon } from '../icons'
import './project-records.css'

export type RecordTarget = { projectId: string; name: string; trigger: HTMLButtonElement }

const date = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
})
const when = (iso: string) => Number.isFinite(Date.parse(iso)) ? date.format(new Date(iso)) : '时间未记录'

// Preserve server ordering and cursor boundaries. Only a refresh replaces the current snapshot.
function appendRecords(previous: ProjectRunRecord[], incoming: ProjectRunRecord[]) {
  const ids = new Set(previous.map(item => item.ticketId))
  return previous.concat(incoming.filter(item => {
    if (ids.has(item.ticketId)) return false
    ids.add(item.ticketId)
    return true
  }))
}

export function ProjectRecordsSheet({ target, onClose, onOpen }: {
  target: RecordTarget
  onClose: () => void
  onOpen: (item: WorkbenchFleetItem) => void
}) {
  const { projectId, name, trigger } = target
  const [records, setRecords] = useState<ProjectRunRecord[]>([])
  const [next, setNext] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [failed, setFailed] = useState<{ cursor: string | null; message: string }>()
  const [opening, setOpening] = useState('')
  const [missing, setMissing] = useState('')
  const request = useRef<AbortController>()
  const header = useRef<HTMLDivElement>(null)

  const load = useCallback(async (cursor: string | null = null) => {
    if (request.current) return
    const ctl = new AbortController()
    request.current = ctl
    setLoading(true)
    setFailed(undefined)
    setMissing('')
    try {
      const params = new URLSearchParams({ projectId, limit: '20' })
      if (cursor) params.set('cursor', cursor)
      const result = await get<ProjectRunRecordsResponse>('api/workbench/project-records?' + params, ctl.signal)
      if (ctl.signal.aborted) return
      if (result.projectId !== projectId || !Array.isArray(result.items)
        || (result.nextCursor !== null && (!result.nextCursor || result.nextCursor === cursor || !result.items.length))) {
        throw new Error('记录响应无效')
      }
      setRecords(previous => appendRecords(cursor ? previous : [], result.items))
      setNext(result.nextCursor)
      if (!cursor) header.current?.closest('.sheet__content')?.scrollTo?.({ top: 0 })
    } catch (error) {
      if (ctl.signal.aborted) return
      const expired = cursor && error instanceof HttpError && error.status === 400
      const denied = error instanceof HttpError && (error.status === 401 || error.status === 403)
      if (denied) { setRecords([]); setNext(null) }
      setFailed({
        cursor: expired || denied ? null : cursor,
        message: denied ? '当前账号无权查看此项目记录。' : expired ? '翻页位置已过期，请从最新记录重试。' : '未能读取项目记录。',
      })
    } finally {
      if (!ctl.signal.aborted) { request.current = undefined; setLoading(false) }
    }
  }, [projectId])

  useEffect(() => {
    // The mobile list is itself a Sheet. Preserve its filters and scroll position behind the top dialog.
    const underlay = trigger.closest<HTMLElement>('.sheet')
    if (underlay) underlay.inert = true
    header.current?.focus({ preventScroll: true })
    void load()
    return () => {
      request.current?.abort()
      request.current = undefined
      if (underlay) underlay.inert = false
      if (trigger.isConnected) trigger.focus({ preventScroll: true })
    }
  }, [load, trigger])

  const open = async (ticketId: string) => {
    if (request.current) return
    const ctl = new AbortController()
    request.current = ctl
    setOpening(ticketId)
    setMissing('')
    try {
      const params = new URLSearchParams({ projectId, ids: ticketId, limit: '1' })
      const result = await get<WorkbenchHistoryResponse>('api/workbench/history?' + params, ctl.signal)
      if (ctl.signal.aborted) return
      const item = result.items.find(row => row.projectId === projectId && row.ticketId === ticketId)
      if (item) onOpen(item)
      else setMissing(ticketId)
    } catch {
      if (!ctl.signal.aborted) setMissing(ticketId)
    } finally {
      if (!ctl.signal.aborted) { request.current = undefined; setOpening('') }
    }
  }

  const busy = loading || !!opening
  return createPortal(<Sheet title="项目记录" onClose={onClose}>
    <div className="wb-records">
      <div className="wb-records__header" tabIndex={-1} ref={header}>
        <div><strong>{name}</strong><span className="meta">按最近派发或结束时间排列</span></div>
        <button type="button" disabled={busy} onClick={() => void load()}>刷新</button>
      </div>
      <ol aria-label="项目任务记录" aria-busy={loading}>
        {records.map(item => (
          <li key={item.id} data-status={item.status}>
            <div className="wb-records__line">
              <span className="wb-records__status">{item.statusLabel}</span>
              <strong>{item.title || item.ticketId}</strong>
            </div>
            {item.result && <p>{item.result}</p>}
            <div className="wb-records__bottom">
              <div className="wb-records__times">
                <span>派发 <time dateTime={item.dispatchedAt}>{when(item.dispatchedAt)}</time></span>
                {item.endedAt && <span>结束 <time dateTime={item.endedAt}>{when(item.endedAt)}</time></span>}
              </div>
              <button type="button" className="ghost" onClick={() => void open(item.ticketId)} disabled={busy}
                aria-label={`打开原会话：${item.title || item.ticketId}`}>
                {opening === item.ticketId ? '打开中…' : '打开原会话'}<Icon name="chev" size={14} />
              </button>
            </div>
            {missing === item.ticketId && <p className="warn" role="alert">未能打开原会话，请重试或确认访问权限。</p>}
          </li>
        ))}
      </ol>
      <div className="wb-records__footer">
        {loading ? <span role="status">正在读取项目记录…</span>
          : failed ? <><span role="alert">{failed.message}</span>
            <button type="button" disabled={busy} onClick={() => void load(failed.cursor)}>重试</button></>
          : !records.length ? <Empty>这个项目还没有任务记录。</Empty>
          : next ? <button type="button" disabled={busy} onClick={() => void load(next)}>加载更多记录</button>
          : <span>已显示全部记录</span>}
      </div>
    </div>
  </Sheet>, document.body)
}
