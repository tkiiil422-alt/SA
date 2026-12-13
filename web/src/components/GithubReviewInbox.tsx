import { usePoll } from '../hooks'
import { Empty, Sheet } from '../ui'

interface Receipt {
  id: number
  ruleId: string
  repo: string
  kind: 'issues' | 'pull_request'
  number: number
  receivedAt: string
  duplicates: number
}

// Only link to the known GitHub origin. Never follow an inbound URL or render the payload.
function sourceUrl(item: Receipt) {
  if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/.test(item.repo)
    || !Number.isSafeInteger(item.number) || item.number < 1
    || (item.kind !== 'pull_request' && item.kind !== 'issues')) return null
  return 'https://github.com/' + item.repo + (item.kind === 'issues' ? '/issues/' : '/pull/') + item.number
}

export function GithubReviewInbox({ onClose }: { onClose: () => void }) {
  const { d, err, reload } = usePoll<{ items: Receipt[] }>('api/schedules/event-inbox', 30000)
  return <Sheet title="事件收件箱" onClose={onClose}>
    <div className="fx fx-wrap" style={{ gap: 12, justifyContent: 'space-between' }}>
      <a href="#/settings/webhooks" onClick={onClose}>配置 GitHub 收件规则</a>
      <button type="button" onClick={() => void reload()}>刷新收件箱</button>
    </div>
    <p className="meta">只记录通过验签的新 Issue 和 PR，不会派单或唤醒助手。本地保留最近 500 条，这里显示最新 50 条。</p>
    {err ? <p className="warn" role="alert">收件箱读取失败，请刷新重试。</p>
      : !d ? <p className="meta" role="status">正在读取收件箱…</p>
        : !d.items.length ? <Empty>暂无匹配的 GitHub 事件。</Empty>
          : <ol style={{ listStyle: 'none', padding: 0, margin: 0 }}>
            {d.items.map(item => {
              const url = sourceUrl(item)
              const label = item.repo + (item.kind === 'issues' ? ' · Issue #' : ' · PR #') + item.number
              return <li key={item.id} style={{ padding: '14px 0', borderTop: '1px solid var(--line)', overflowWrap: 'anywhere' }}>
                {url ? <a href={url} target="_blank" rel="noopener noreferrer">{label}</a> : <b>{label}</b>}
                <div className="meta fx fx-wrap" style={{ columnGap: 10, rowGap: 4, marginTop: 6 }}>
                  <time dateTime={item.receivedAt}>{new Date(item.receivedAt).toLocaleString('zh-CN')}</time>
                  <span>规则 {item.ruleId}</span>
                  {item.duplicates > 0 && <span>已合并 {item.duplicates} 次重复投递</span>}
                </div>
              </li>
            })}
          </ol>}
  </Sheet>
}
