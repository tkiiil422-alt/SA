import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type {
  DeliveryReceipt, ProjectRunRecord, ProjectRunRecordsResponse, WorkbenchFleetItem, WorkbenchHistoryResponse,
} from '../../../src/shared/api-types.ts'
import { API, get, HttpError, post } from '../api'
import { bytes, Empty, Sheet, toast } from '../ui'
import { Icon } from '../icons'
import './project-records.css'

const ACCEPT_MODE_LABEL: Record<'manual' | 'ai' | 'command', string> = {
  manual: '人工验收',
  ai: 'AI 验收',
  command: '命令检查',
}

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

// Both receipt files and the scoped endpoint use workspace-relative paths.
export function workbenchDeliverables(value: unknown): DeliveryReceipt['deliverables'] {
  if (!Array.isArray(value)) return []
  return value.filter(item => typeof item?.path === 'string' && !/[:\\\x00-\x1f]/.test(item.path)
    && item.path.split('/').every((part: string) => part && part !== '.' && part !== '..'))
}

function DownloadLinks({ projectId, ticketId, files }: {
  projectId: string; ticketId: string; files: DeliveryReceipt['deliverables']
}) {
  const base = 'api/tickets/' + encodeURIComponent(ticketId)
  return <>{files.map(file => <a key={file.path} download
    href={API(base + '/files?' + new URLSearchParams({ projectId, path: file.path, download: '1' }))}>
    <span>{file.path}</span>
    <small>{typeof file.size === 'number' ? bytes(file.size) + ' · ' : ''}下载</small>
  </a>)}</>
}

function RecordFiles({ projectId, ticketId }: { projectId: string; ticketId: string }) {
  const [files, setFiles] = useState<DeliveryReceipt['deliverables']>()
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const base = 'api/tickets/' + encodeURIComponent(ticketId)
  useEffect(() => {
    const ctl = new AbortController()
    setFailed(false)
    void get<{ ticketId: string; projectId: string; items: unknown }>(
      base + '/deliverables?' + new URLSearchParams({ projectId }), ctl.signal,
    ).then(data => {
      if (ctl.signal.aborted) return
      if (data.projectId !== projectId || data.ticketId !== ticketId || !Array.isArray(data.items)) {
        setFailed(true)
        return
      }
      setFiles(workbenchDeliverables(data.items))
    }).catch(() => { if (!ctl.signal.aborted) setFailed(true) })
    return () => ctl.abort()
  }, [base, ticketId, projectId, attempt])

  return <div className="wb-records__files" aria-live="polite">
    {failed ? <><span role="alert">未能读取交付文件，请刷新记录或重试。</span>
      <button type="button" className="ghost" onClick={() => setAttempt(n => n + 1)}>重试</button></>
    : !files ? <span>正在读取交付文件…</span>
    : !files.length ? <span>当前没有可下载的交付文件。</span>
    : <><span>当前可下载的交付文件 · {files.length} 项</span>
      <DownloadLinks projectId={projectId} ticketId={ticketId} files={files} /></>}
  </div>
}

export function ProjectRecordsSheet({ target, onClose, onOpen }: {
  target: RecordTarget
  onClose: () => void
  onOpen: (item: WorkbenchFleetItem) => void
}) {
  const { projectId, name, trigger } = target
  const [filesOnly, setFilesOnly] = useState(false)
  const [query, setQuery] = useState('')
  const [records, setRecords] = useState<ProjectRunRecord[]>([])
  const [next, setNext] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [failed, setFailed] = useState<{ cursor: string | null; message: string }>()
  const [opening, setOpening] = useState('')
  const [accepting, setAccepting] = useState('')
  const [expanded, setExpanded] = useState('')
  const [missing, setMissing] = useState('')
  const request = useRef<AbortController>()
  const header = useRef<HTMLDivElement>(null)

  const load = useCallback(async (cursor: string | null = null, withFiles = false) => {
    if (request.current) return
    const ctl = new AbortController()
    request.current = ctl
    setLoading(true)
    if (!cursor) setExpanded('')
    setFailed(undefined)
    setMissing('')
    try {
      const params = new URLSearchParams({ projectId, limit: withFiles ? '5' : '20' })
      if (withFiles) params.set('view', 'files')
      if (cursor) params.set('cursor', cursor)
      const result = await get<ProjectRunRecordsResponse>('api/workbench/project-records?' + params, ctl.signal)
      if (ctl.signal.aborted) return
      if (result.projectId !== projectId || !Array.isArray(result.items)
        || (withFiles && (result.view !== 'files' || result.items.some(row => !Array.isArray(row.files))))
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
      const obsolete = withFiles && error instanceof HttpError && (error.status === 404 || error.status === 409)
      if (denied || obsolete) { setRecords([]); setNext(null) }
      setFailed({
        cursor: expired || denied || obsolete ? null : cursor,
        message: denied ? '当前账号无权查看此项目记录。'
          : obsolete ? '项目或任务归属已变化，请刷新后重试。'
          : expired ? '翻页位置已过期，请从最新记录重试。'
          : withFiles ? '未能读取项目成果。' : '未能读取项目记录。',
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

  const selectView = (withFiles: boolean) => {
    if (withFiles === filesOnly || opening) return
    request.current?.abort()
    request.current = undefined
    setQuery('')
    setRecords([])
    setNext(null)
    setFilesOnly(withFiles)
    void load(null, withFiles)
  }

  const visible = useMemo(() => {
    if (!filesOnly) return records
    const needle = query.trim().toLowerCase()
    return records.flatMap(item => {
      const titleMatches = item.title.toLowerCase().includes(needle) || item.ticketId.toLowerCase().includes(needle)
      const files = workbenchDeliverables(item.files).filter(f => titleMatches || f.path.toLowerCase().includes(needle))
      return files.length ? [{ ...item, files }] : []
    })
  }, [filesOnly, records, query])

  const acceptRecord = async (ticketId: string, mode: 'manual' | 'ai') => {
    if (accepting || opening) return
    setAccepting(ticketId + ':' + mode)
    try {
      const res = await post<{ ok: boolean; met?: boolean; message?: string; receipt?: { status?: string } }>(
        `api/tickets/${encodeURIComponent(ticketId)}/accept`,
        { mode },
      )
      const passed = res?.met ?? res?.receipt?.status === 'verified'
      setRecords(prev => prev.map(row => {
        if (row.ticketId !== ticketId) return row
        if (passed) {
          return {
            ...row,
            status: 'completed',
            statusLabel: '已验收',
            result: mode === 'ai' ? 'AI 自动验收已通过' : '人工已确认验收通过',
            canAccept: false,
            acceptanceMode: mode,
          }
        }
        return {
          ...row,
          status: 'partial',
          statusLabel: '部分通过',
          result: res?.message || 'AI 自动验收未通过，请查看详情或人工确认',
          acceptanceMode: 'ai',
        }
      }))
      toast(res?.message || (passed ? '验收成功' : 'AI 验收未通过，请查看详情'), !passed)
    } catch (error) {
      toast(error instanceof Error ? error.message : '验收操作失败，请稍后重试', true)
    } finally {
      setAccepting('')
    }
  }

  const busy = loading || !!opening || !!accepting
  return createPortal(<Sheet title="项目记录" onClose={onClose}>
    <div className="wb-records">
      <div className="wb-records__header" tabIndex={-1} ref={header}>
        <div><strong>{name}</strong><span className="meta">按最近派发或结束时间排列</span></div>
        <button type="button" disabled={busy} onClick={() => void load(null, filesOnly)}>刷新</button>
      </div>
      <div className="wb-records__switch" role="group" aria-label="记录视图">
        <button type="button" disabled={!!opening} aria-pressed={!filesOnly} onClick={() => selectView(false)}>任务记录</button>
        <button type="button" disabled={!!opening} aria-pressed={filesOnly} onClick={() => selectView(true)}>项目成果</button>
      </div>
      {filesOnly && <div className="wb-records__filter">
        <input type="search" placeholder="筛选已加载的文件或任务" aria-label="筛选已加载的文件或任务"
          value={query} onChange={e => setQuery(e.target.value)} />
        <span className="meta" role="status">已查看 {records.length} 个任务 · {visible.reduce((sum, item) => sum + (item.files?.length ?? 0), 0)} 个文件</span>
        <span className="meta">每次查看 5 个任务，每个任务最多显示 50 个当前文件，非历史快照。</span>
      </div>}
      <ol aria-label={filesOnly ? '项目成果列表' : '项目任务记录'} aria-busy={loading}>
        {visible.map(item => (
          <li key={item.id} data-status={item.status}>
            <div className="wb-records__line">
              <span className="wb-records__status">{item.statusLabel}</span>
              <strong>{item.title || item.ticketId}</strong>
            </div>
            {(item.runnerLabel || item.durationText || (item.costUsd && item.costUsd > 0) || item.acceptanceMode) && (
              <div className="wb-records__meta">
                {item.runnerLabel && <span className="wb-records__tag">引擎 {item.runnerLabel}</span>}
                {item.durationText && <span className="wb-records__tag">耗时 {item.durationText}</span>}
                {typeof item.costUsd === 'number' && item.costUsd > 0 && (
                  <span className="wb-records__tag">费用 ${item.costUsd < 0.01 ? item.costUsd.toFixed(4) : item.costUsd.toFixed(2)}</span>
                )}
                {item.acceptanceMode && <span className="wb-records__tag">{ACCEPT_MODE_LABEL[item.acceptanceMode]}</span>}
              </div>
            )}
            {item.result && <p>{item.result}</p>}
            {filesOnly && item.files && <div className="wb-records__files">
              <DownloadLinks projectId={projectId} ticketId={item.ticketId} files={item.files} />
            </div>}
            <div className="wb-records__bottom">
              <div className="wb-records__times">
                <span>派发 <time dateTime={item.dispatchedAt}>{when(item.dispatchedAt)}</time></span>
                {item.endedAt && <span>结束 <time dateTime={item.endedAt}>{when(item.endedAt)}</time></span>}
              </div>
              <div className="wb-records__actions">
                {!filesOnly && item.canAccept && <>
                  <button type="button" className="ghost accept-btn" disabled={busy}
                    onClick={() => void acceptRecord(item.ticketId, 'ai')}>
                    {accepting === item.ticketId + ':ai' ? 'AI验收中…' : 'AI 验收'}
                  </button>
                  <button type="button" className="ghost accept-btn is-pass" disabled={busy}
                    onClick={() => void acceptRecord(item.ticketId, 'manual')}>
                    {accepting === item.ticketId + ':manual' ? '提交中…' : '验收成功'}
                  </button>
                </>}
                {!filesOnly && <button type="button" className="ghost" disabled={busy}
                  aria-expanded={expanded === item.ticketId} aria-label={'交付文件：' + (item.title || item.ticketId)}
                  onClick={() => setExpanded(current => current === item.ticketId ? '' : item.ticketId)}>
                  {expanded === item.ticketId ? '收起文件' : '交付文件'}
                </button>}
                <button type="button" className="ghost" onClick={() => void open(item.ticketId)} disabled={busy}
                  aria-label={`打开原会话：${item.title || item.ticketId}`}>
                  {opening === item.ticketId ? '打开中…' : '打开原会话'}<Icon name="chev" size={14} />
                </button>
              </div>
            </div>
            {expanded === item.ticketId && <RecordFiles key={item.ticketId} ticketId={item.ticketId} projectId={projectId} />}
            {missing === item.ticketId && <p className="warn" role="alert">未能打开原会话，请重试或确认访问权限。</p>}
          </li>
        ))}
      </ol>
      <div className="wb-records__footer">
        {filesOnly && !visible.length && !loading && !failed &&
          <Empty>{query.trim() ? '已加载的成果中没有匹配项。' : '已加载的任务暂无可下载文件。'}</Empty>}
        {loading ? <span role="status">{filesOnly ? '正在读取项目成果…' : '正在读取项目记录…'}</span>
          : failed ? <><span role="alert">{failed.message}</span>
            <button type="button" disabled={busy} onClick={() => void load(failed.cursor, filesOnly)}>重试</button></>
          : next ? <button type="button" disabled={busy} onClick={() => void load(next, filesOnly)}>
            {filesOnly ? '查看更早任务的成果' : '加载更多记录'}</button>
          : filesOnly ? (visible.length ? <span>已查看全部任务</span> : null)
          : !records.length ? <Empty>这个项目还没有任务记录。</Empty>
          : <span>已显示全部记录</span>}
      </div>
    </div>
  </Sheet>, document.body)
}
