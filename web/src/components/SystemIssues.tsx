import { useEffect, useState } from 'react'
import type { SystemIssue, SystemIssuePage } from '../../../src/shared/system-issues.ts'
import { post, put } from '../api'
import { Icon } from '../icons'
import { EventRefresh, EventTabs } from './EventsPanel'
import { usePoll } from '../hooks'
import { Empty, Loading, useAction } from '../ui'

const pageSize = 20
const stamp = (iso: string) => new Date(iso).toLocaleString('zh-CN', { hour12: false })

export function SystemIssues() {
  const [description, setDescription] = useState('')
  const [status, setStatus] = useState('all')
  const [offset, setOffset] = useState(0)
  const { busy, run } = useAction()
  const { d, err, reload } = usePoll<SystemIssuePage>(
    `api/events/issues?status=${status}&offset=${offset}&limit=${pageSize}`, 15000,
  )
  const total = !d ? 0 : status === 'open' ? d.open : status === 'resolved' ? d.resolved : d.open + d.resolved
  useEffect(() => {
    if (d && offset && offset >= total) setOffset(Math.max(0, offset - pageSize))
  }, [d, offset, total])

  const save = async () => {
    if (!description.trim()) return
    if (await run(() => post('api/events/issues', { description }), '问题已记录')) {
      setDescription('')
      if (status === 'resolved' || offset) {
        setStatus('all')
        setOffset(0)
      } else void reload()
    }
  }
  const toggle = async (item: SystemIssue) => {
    await run(() => put(`api/events/issues/${item.id}`, { resolved: !item.resolved, expectedCount: item.count }),
      item.resolved ? '已重新打开' : '已标为解决')
    void reload() // also refresh on stale version conflicts
  }

  return <section className="evp" aria-labelledby="issue-heading">
    <div className="evp-heading">
      <div>
        <h1 id="issue-heading">系统问题总结</h1>
        <EventRefresh seconds={15} err={err} reload={reload} />
      </div>
      <a className="evp-jump" href="#/events"><Icon name="back" size={16} />返回事件流</a>
    </div>
    <form className="evp-compose" onSubmit={e => { e.preventDefault(); void save() }}>
      <div className="evp-composehead">
        <label htmlFor="issue-draft">记录一个问题</label>
        <span aria-hidden="true">{description.length} / 240</span>
      </div>
      <textarea id="issue-draft" rows={2} maxLength={240} disabled={busy} value={description}
        placeholder="例如：手机切回对话时，输入框被键盘挡住" aria-describedby="issue-hint"
        onKeyDown={e => {
          if (!e.nativeEvent.isComposing && (e.ctrlKey || e.metaKey) && e.key === 'Enter') {
            e.preventDefault()
            if (!busy && description.trim()) e.currentTarget.form?.requestSubmit()
          }
        }}
        onChange={e => setDescription(e.target.value)} />
      <div className="evp-composefoot">
        <span id="issue-hint">单行，最多 240 字。请勿粘贴密钥、日志或聊天记录。</span>
        <button className="primary" type="submit" disabled={busy || !description.trim()}
          aria-keyshortcuts="Control+Enter Meta+Enter" title="Ctrl / ⌘ + Enter">
          <Icon name="new" size={16} />记录问题
        </button>
      </div>
    </form>
    <div className="evp-list">
      <div className="evp-toolbar">
        <EventTabs id="issue-list" label="处理状态" value={status}
          select={value => { setOffset(0); setStatus(value) }}
          items={[[ 'all', '全部' ], ['open', d ? `待处理 ${d.open}` : '待处理'], ['resolved', d ? `已解决 ${d.resolved}` : '已解决']]} />
        <span className="evp-note">只记录，不自动修复。再次出现会重新打开。</span>
      </div>
      <div id="issue-list" role="tabpanel" aria-labelledby={'issue-list-tab-' + status} tabIndex={0}>
        <Loading d={d} err={err} />
        {err && d && <p className="evp-error" role="alert">列表可能已过期，请刷新后再更改状态。</p>}
        {d?.items.map(item =>
          <article key={item.id} className="evp-issue" data-lv={item.resolved ? 'ok' : 'warn'}>
            <div className="evp-state">
              <Icon name={item.resolved ? 'check' : 'clock'} size={15} />
              {item.resolved ? '已解决' : '待处理'}
            </div>
            <div className="evp-body">
              <h2>{item.description}</h2>
              <div className="evp-meta">
                <span>#{item.id} · {item.source === 'user' ? '用户反馈' : '系统事件'} · {item.count} 次</span>
                {item.source === 'system' && <code>{item.kind}</code>}
              </div>
              <div className="evp-meta evp-dates">
                <span>最近 <time dateTime={item.lastAt}>{stamp(item.lastAt)}</time></span>
                {item.count > 1 && <span>首次 <time dateTime={item.firstAt}>{stamp(item.firstAt)}</time></span>}
              </div>
            </div>
            <button type="button" className="evp-toggle" disabled={busy || !!err} onClick={() => void toggle(item)}
              aria-label={`${item.resolved ? '重新打开' : '标为已解决'}问题 #${item.id}`}>
              {item.resolved ? '重新打开' : '标为已解决'}
            </button>
          </article>)}
        {d && !total && <Empty>{status === 'open' ? '没有待处理的问题。' : status === 'resolved' ? '暂无已解决的问题。' : '还没有问题记录。'}</Empty>}
      </div>
      {d && total > pageSize && <div className="evp-pages">
        <button type="button" disabled={!offset} onClick={() => setOffset(offset - pageSize)}>上一页</button>
        <span>{offset + 1}–{Math.min(total, offset + pageSize)} / {total}</span>
        <button type="button" disabled={offset + pageSize >= total} onClick={() => setOffset(offset + pageSize)}>下一页</button>
      </div>}
    </div>
  </section>
}
