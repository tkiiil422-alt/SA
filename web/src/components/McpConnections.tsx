import { useState } from 'react'
import { HttpError, post } from '../api'
import { usePoll } from '../hooks'
import { Empty, Skeleton, confirmAction } from '../ui'
import type { McpConnection, McpConnectionSnapshot, McpProbeIssue } from '../../../src/shared/mcp-connections.ts'

const path = 'api/settings/mcp/status'
const recovery: Record<McpProbeIssue, [string, string]> = {
  auth: ['凭证需要检查', '服务返回 401。请在原服务核对登录状态，在配置中更新凭证后重试。'],
  forbidden: ['没有访问权限', '服务返回 403。请核对所选账号、服务访问策略和已授权范围。'],
  timeout: ['连接超时', '检查网络和服务是否正常，或在配置中调整超时时间。'],
  invalid: ['响应不完整', '请确认地址、启动方式和 MCP 协议是否匹配。'],
  failed: ['未能读取工具', '请检查服务是否可用，核对地址或本机启动配置后重试。'],
}

function describe(s: McpConnection): [string, string] {
  if (s.blocked === 'disabled') return ['已停用', '启用总开关和此服务后才能在这里检查。']
  if (s.blocked === 'duplicate') return ['编号重复', '为各项设置不同的服务编号，再重新检查。']
  if (s.blocked === 'incomplete') return ['待配置', s.transport === 'stdio'
    ? '请填写本机启动命令。' : '请填写完整的 HTTP 或 HTTPS 地址，凭证请放在请求头中。']
  if (!s.last) return ['已配置 · 未检查', '本次后台启动后，还没有此配置的检查记录。']
  if (s.last.issue) return recovery[s.last.issue] ?? recovery.failed
  if (!s.last.toolCount) return ['上次已连通', '工具列表为空。请检查服务是否提供工具、当前账号是否可见。']
  return ['上次已连通', `发现 ${s.last.toolCount} 个工具`]
}

function ConnectionCard({ server: s, reload }: { server: McpConnection; reload: () => Promise<void> }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [label, detail] = describe(s)
  const local = s.transport === 'stdio'
  const checking = busy || s.pending
  const roles = [s.exposeToDirector && '助手', s.exposeToWorkers && '执行器'].filter(Boolean).join('、')
  const check = async () => {
    if (checking || s.blocked || !s.revision) return
    if (local && !await confirmAction(
      '检查会按已保存的命令和环境变量启动本机进程，完成握手并获取工具列表。仅在信任其启动配置时继续。',
      { title: '启动本机 MCP 服务？', okLabel: '确认启动' },
    )) return
    setError('')
    setBusy(true)
    try {
      await post(path, { serverId: s.id, revision: s.revision, ...(local ? { confirmLocal: true } : {}) }, { timeoutMs: 190_000 })
    } catch (e) {
      setError(e instanceof HttpError && e.status === 409
        ? '服务配置或状态已变化。请核对后再检查。' : '未能确认本次检查结果，请稍后刷新状态。')
    } finally {
      await reload()
      setBusy(false)
    }
  }
  return (
    <article className={s.blocked ? 'hub-card is-off' : 'hub-card'} aria-label={s.name} style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
      <div className="hub-card__head">
        <b>{s.name}</b>
        <span className="wb-chip" data-tone={checking ? 'run' : s.last?.issue || (s.blocked && s.blocked !== 'disabled') ? 'human' : undefined}
          role="status">{checking ? '正在检查…' : label}</span>
      </div>
      <span className="meta">{s.transport} · {s.id} · 配置范围：{roles || '未分配'}</span>
      <p className="hub-card__desc">{detail}</p>
      {s.last && (
        <span className="meta">
          {s.last.source === 'manual' ? '手动检查' : '工具发现'} · <time dateTime={s.last.checkedAt}>
            {new Date(s.last.checkedAt).toLocaleString('zh-CN', { hour12: false })}
          </time> · {s.last.latencyMs} ms
        </span>
      )}
      {error && <span className="warn" role="alert">{error}</span>}
      <div className="hub-card__foot">
        {!s.blocked && s.revision && <button type="button" className="btn small" disabled={checking} onClick={() => void check()}>
          {local ? '启动并检查' : s.last ? '重新检查' : '检查连接'}
        </button>}
        <a className="ghost small" href="#/settings/mcp">编辑配置</a>
      </div>
    </article>
  )
}

export function McpConnections() {
  const { d, err, status, reload } = usePoll<McpConnectionSnapshot>(path, 30000)
  return <>
    <div className="hub-bar">
      <span className="meta">
        {d && !err && <>外部 MCP：{d.enabled ? '已开启' : '未开启'} · </>}
        仅显示最近一次检查，不代表账号持续在线。检查只读取工具列表，不调用业务工具。
      </span>
      <div className="actions">
        <a className="primary small" href="#/settings/mcp">编辑 MCP 配置</a>
        <a className="btn small" href="#/tools">跨工具同步矩阵 →</a>
      </div>
    </div>
    {err ? <div className="actions">
      <span className="warn" role="alert">{status === 403 ? '需要管理员权限才能查看连接。' : '无法读取 MCP 状态，请确认后台已启用连接管理。'}</span>
      <button className="btn small" type="button" onClick={() => void reload()}>刷新状态</button>
    </div> : !d ? <Skeleton rows={3} /> : !d.servers?.length ? (
      <Empty>尚未接入 MCP 服务。前往 <a href="#/settings/mcp">外部 MCP 配置</a> 添加服务。</Empty>
    ) : (
      <div className="hub-grid">
        {d.servers.map((s, i) => <ConnectionCard key={s.blocked === 'duplicate' ? `dup:${i}` : s.id} server={s} reload={reload} />)}
      </div>
    )}
  </>
}
