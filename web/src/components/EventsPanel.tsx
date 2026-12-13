import { useState } from 'react'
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
  const [level, setLevel] = useState('')
  const [query, setQuery] = useState('')
  const { d, err, reload } = usePoll<{ items: EventItem[] }>(`api/events?limit=100${level ? `&level=${level}` : ''}`, 10000)
  const needle = query.trim().toLowerCase()
  const all = d?.items ?? []
  const items = needle ? all.filter(item => [item.text, item.kind, item.ticketId].some(s => s?.toLowerCase().includes(needle))) : all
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
        <EventTabs id="event-stream" label="事件级别" value={level} select={setLevel}
          items={[[ '', '全部' ], ['warn', '警告'], ['error', '错误']]} />
        <div className="evp-find">
          <Icon name="search" size={16} />
          <input type="search" aria-label="筛选当前列表" placeholder="筛选当前列表中的事件、类型或任务"
            value={query} onChange={e => setQuery(e.target.value)}
            onKeyDown={e => { if (e.key === 'Escape' && !e.nativeEvent.isComposing) setQuery('') }} />
        </div>
      </div>
      <div role="tabpanel" id="event-stream" aria-labelledby={'event-stream-tab-' + level} tabIndex={0}>
        <Loading d={d} err={err} />
        {err && d && <p className="evp-error" role="alert">刷新失败，当前显示上次获取的事件。</p>}
        {d && !!all.length && <div className="evp-count">
          <span>{needle ? `匹配 ${items.length} / ${all.length} 条` : `最近 ${all.length} 条`}</span>
          <span>时间从新到旧</span>
        </div>}
        {items.map((event, i) => {
          const level = event.level === 'error' ? 'error' : event.level === 'warn' ? 'warn' : 'info'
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
                <span className="evp-severity">{level === 'error' ? '错误' : level === 'warn' ? '警告' : '信息'}</span>
                <code>{event.kind}</code>
              </div>
            </div>
            {event.ticketId && <a className="evp-task" href={`#/tickets/${encodeURIComponent(event.ticketId)}`}>
              查看任务<Icon name="chev" size={14} />
            </a>}
          </article>
        })}
        {d && !items.length && <Empty>{needle ? '当前列表中没有匹配的事件。' : '没有事件。'}</Empty>}
      </div>
    </div>
  </section>
}
