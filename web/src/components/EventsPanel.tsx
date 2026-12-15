import { useRef, useState } from 'react'
import type { ApprovalDetails } from '../../../src/shared/approval-events.ts'
import { ago, usePoll } from '../hooks'
import { Icon } from '../icons'
import { Empty, Loading } from '../ui'
import './events-panel.css'

interface EventItem {
  id?: number
  level?: string
  text: string
  at: string
  kind: string
  ticketId?: string
  approval?: ApprovalDetails
}

const approvalLabels: Record<ApprovalDetails['status'], string> = {
  requested: '发起确认', rejected: '已取消', blocked: '预检拦截', invalidated: '复核失效',
  succeeded: '执行成功', failed: '执行失败', partial: '部分失败', unknown: '结果未知',
}

const EVENT_KIND_LABEL: Record<string, string> = {
  system: '系统事件',
  'ticket.created': '任务受理',
  'ticket.resumed': '任务继续',
  'ticket.ended': '任务结束',
  'assignment.started': '开始执行',
  'assignment.ended': '执行结束',
  'decision.recorded': '决策记录',
  'policy.changed': '策略变更',
  'thread.unsubscribed': '会话退订',
  'director.precheck_blocked': '安全预检拦截',
  'director.confirm_requested': '请求人工确认',
  'director.confirm_approved': '已批准执行',
  'director.confirm_rejected': '已取消操作',
  'director.confirm_invalidated': '确认已失效',
  'director.grant_created': '记住同类授权',
  'director.grant_auto_approved': '命中规则自动放行',
  'director.host_exec': '宿主机命令',
  'wechat.received': '微信入站',
  'wechat.connected': '微信连接',
  goal: '目标验收',
}

const APPROVAL_TOOL_LABEL: Record<string, string> = {
  dispatch_ticket: '派发任务',
  host_exec: '宿主机命令',
  ssh_exec: '远程主机命令',
  service_control: '系统服务控制',
  mcp_call_tool: '调用外部工具',
  project_snapshot_delete: '删除项目快照',
}

const clock = new Intl.DateTimeFormat('zh-CN', {
  hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
})

export function EventTabs({ id, label, items, value, select }: {
  id: string; label: string; items: [string, string][]; value: string; select: (value: string) => void
}) {
  return <div className="evp-tabs" role="tablist" aria-label={label}>
    {items.map(([key, text], index) => (
      <button key={key} id={id + '-tab-' + key} type="button" role="tab"
        aria-selected={value === key} aria-controls={id} tabIndex={value === key ? 0 : -1}
        onClick={() => select(key)}
        onKeyDown={e => {
          const next = e.key === 'Home' ? 0 : e.key === 'End' ? items.length - 1
            : e.key === 'ArrowRight' ? (index + 1) % items.length
              : e.key === 'ArrowLeft' ? (index + items.length - 1) % items.length : -1
          if (next < 0) return
          e.preventDefault()
          e.currentTarget.parentElement?.querySelectorAll('button')[next]?.focus()
          select(items[next]![0])
        }}>{text}</button>
    ))}
  </div>
}

export function EventRefresh({ seconds, err, reload }: {
  seconds: number; err: string; reload: () => Promise<void>
}) {
  const [busy, setBusy] = useState(false)
  return <button className="evp-refresh" type="button" disabled={busy} aria-label="刷新列表"
    onClick={() => { setBusy(true); void reload().finally(() => setBusy(false)) }}>
    <svg width="15" height="15" viewBox="0 0 24 24" aria-hidden="true" fill="none"
      stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="M20 10a8 8 0 1 0-.8 6M20 4v6h-6" />
    </svg>
    {busy ? '刷新中…' : err ? '重新加载' : `每 ${seconds} 秒刷新`}
  </button>
}

export function EventFeed() {
  const [filter, setFilter] = useState('')
  const [cursors, setCursors] = useState<number[]>([])
  const panel = useRef<HTMLDivElement>(null)
  const approvals = filter === 'approvals'
  const before = cursors.at(-1)
  const [query, setQuery] = useState('')
  const path = approvals
    ? 'api/events/approvals?limit=100' + (before ? '&before=' + before : '')
    : 'api/events?limit=100' + (filter ? '&level=' + filter : '')
  const { d, err, reload } = usePoll<{ items: EventItem[]; nextBefore?: number }>(path, 10000)
  const needle = query.trim().toLowerCase()
  const all = approvals ? d?.items.filter(item => item.approval) ?? [] : d?.items ?? []
  const items = needle ? all.filter(item => {
    const a = item.approval
    return [item.text, item.kind, EVENT_KIND_LABEL[item.kind], item.ticketId, a?.tool, a?.tool && APPROVAL_TOOL_LABEL[a.tool], a?.rule, a?.reference && '#' + a.reference,
      a && approvalLabels[a.status]].some(s => s?.toLowerCase().includes(needle))
  }) : all
  const select = (key: string) => {
    if (key !== filter && (approvals || key === 'approvals')) setQuery('')
    setCursors([])
    setFilter(key)
  }
  const page = (next: number[]) => {
    setCursors(next)
    panel.current?.focus()
    panel.current?.scrollIntoView?.({ block: 'start' })
  }
  return <section className="evp" aria-labelledby="event-heading">
    <div className="evp-heading">
      <div>
        <h1 id="event-heading">事件流</h1>
        <EventRefresh seconds={10} err={err} reload={reload} />
      </div>
      <a className="evp-jump" href="#/events/issues">
        <Icon name="decisions" size={17} />系统问题总结<Icon name="chev" size={14} />
      </a>
    </div>
    <div className="evp-list">
      <div className="evp-toolbar">
        <EventTabs id="event-stream" label="筛选事件" value={filter} select={select}
          items={[[ '', '全部' ], ['warn', '警告'], ['error', '错误'], ['approvals', '审批记录']]} />
        <div className="evp-find">
          <Icon name="search" size={16} />
          <input type="search" aria-label="筛选当前列表" placeholder={approvals ? '按编号、工具、结果或原因筛选本页' : '筛选当前列表中的事件、类型或任务'}
            value={query} onChange={e => setQuery(e.target.value)}
            onKeyDown={e => { if (e.key === 'Escape' && !e.nativeEvent.isComposing) setQuery('') }} />
        </div>
      </div>
      <div ref={panel} role="tabpanel" id="event-stream" aria-labelledby={'event-stream-tab-' + filter} tabIndex={0}>
        {approvals && <p className="evp-history">按时间倒序记录审批与拦截。发起确认不代表现在仍待处理。</p>}
        <Loading d={d} err={err} />
        {err && d && <p className="evp-error" role="alert">刷新失败，当前显示上次获取的事件。</p>}
        {d && !!all.length && <div className="evp-count">
          <span>{needle ? `匹配 ${items.length} / ${all.length} 条` : `${before ? '本页' : '最近'} ${all.length} 条`}</span>
          <span>时间从新到旧</span>
        </div>}
        {items.map((event, i) => {
          const a = approvals ? event.approval : undefined
          const level = a?.status === 'succeeded' ? 'ok' : event.level === 'error' ? 'error' : event.level === 'warn' ? 'warn' : 'info'
          const date = new Date(event.at)
          const valid = Number.isFinite(date.valueOf())
          return <article className="evp-event" key={event.id ?? i} data-lv={level}>
            <time dateTime={event.at} title={valid ? date.toLocaleString('zh-CN', { hour12: false }) : undefined}>
              {valid ? clock.format(date) : '—'}<span>{ago(event.at)}</span>
            </time>
            <div className="evp-trace" aria-hidden="true"><i /></div>
            <div className="evp-body">
              <p>{event.text}</p>
              <div className="evp-meta">
                <span className="evp-severity">{a ? approvalLabels[a.status] : level === 'error' ? '错误' : level === 'warn' ? '警告' : '信息'}</span>
                {a ? <>
                  {a.reference && <code>#{a.reference}</code>}
                  {a.tool && <code title={a.tool}>{APPROVAL_TOOL_LABEL[a.tool] ?? a.tool}</code>}
                  {a.rule && <code>{a.rule}</code>}
                </> : <code title={event.kind}>{EVENT_KIND_LABEL[event.kind] ?? event.kind}</code>}
              </div>
            </div>
            {event.ticketId && <a className="evp-task" href={`#/tickets/${encodeURIComponent(event.ticketId)}`}>
              查看任务<Icon name="chev" size={14} />
            </a>}
          </article>
        })}
        {d && !items.length && <Empty>{needle ? '当前列表中没有匹配的事件。' : approvals ? '没有审批或拦截记录。' : '没有事件。'}</Empty>}
        {approvals && (!!before || d?.nextBefore) && <div className="evp-pages">
          <button type="button" disabled={!before} onClick={() => page(cursors.slice(0, -1))}>上一页</button>
          <span>第 {cursors.length + 1} 页</span>
          <button type="button" disabled={!d?.nextBefore || !!err}
            onClick={() => { if (d?.nextBefore) page([...cursors, d.nextBefore]) }}>更早记录</button>
        </div>}
      </div>
    </div>
  </section>
}
