import { useState } from 'react'
import { post, put } from './api'
import { ago, usePoll } from './hooks'
import { Icon } from './icons'
import { Empty, Sheet, Skeleton, confirmAction, toast, useAction } from './ui'

interface PluginDescriptor {
  id: string
  name: string
  description: string
  enabled: boolean
}

interface RemoteNode {
  id: string
  name: string
  status: 'online' | 'offline' | 'draining'
  sshConnection?: string | null
  capabilities: string[]
  maxJobs: number
  activeJobs?: number
  lastHeartbeatAt?: string
  createdAt?: string
}

interface RemoteJob {
  id: string
  executionId: string
  ticketId?: string | null
  nodeId?: string | null
  status: string
  requiredCapabilities?: string[]
  summary?: string
  error?: string
  createdAt?: string
  updatedAt?: string
}

function RegisterNodeSheet({ onClose, onSaved }: { onClose: () => void; onSaved: () => void }) {
  const [name, setName] = useState('')
  const [id, setId] = useState('')
  const [sshConnection, setSshConnection] = useState('')
  const [caps, setCaps] = useState('linux,docker,gpu')
  const [maxJobs, setMaxJobs] = useState(2)
  const { busy, run } = useAction()

  const submit = () => run(async () => {
    if (!name.trim()) throw new Error('请填写节点名称')
    const capabilities = caps.split(/[,，\s]+/).map(s => s.trim()).filter(Boolean)
    await post('api/remote/nodes/register', {
      ...(id.trim() ? { id: id.trim() } : {}),
      name: name.trim(),
      ...(sshConnection.trim() ? { sshConnection: sshConnection.trim() } : {}),
      capabilities,
      maxJobs: Math.max(1, Math.min(32, Number(maxJobs) || 2)),
    })
    toast('远程节点已注册')
    onSaved()
    onClose()
  })

  return (
    <Sheet title="注册远程执行节点" onClose={onClose}>
      <div className="stack">
        <label className="field">
          <span>节点名称</span>
          <input value={name} onChange={e => setName(e.target.value)} placeholder="例如：GPU 工作站 #1" />
        </label>
        <label className="field">
          <span>节点编号（可选，留空自动生成）</span>
          <input value={id} onChange={e => setId(e.target.value)} placeholder="例如：worker-gpu-01" />
        </label>
        <label className="field">
          <span>关联 SSH 连接名（可选）</span>
          <input value={sshConnection} onChange={e => setSshConnection(e.target.value)} placeholder="对应「连接中心 → SSH」中的连接名" />
        </label>
        <label className="field">
          <span>能力标签（逗号分隔）</span>
          <input value={caps} onChange={e => setCaps(e.target.value)} placeholder="linux, podman, gpu, arm64" />
        </label>
        <label className="field">
          <span>最大并发作业数</span>
          <input type="number" min={1} max={32} value={maxJobs} onChange={e => setMaxJobs(Number(e.target.value))} />
        </label>
        <div className="fx fx-end" style={{ gap: 8 }}>
          <button className="btn" type="button" onClick={onClose}>取消</button>
          <button className="btn btn--primary" type="button" disabled={busy} onClick={submit}>{busy ? '注册中…' : '注册节点'}</button>
        </div>
      </div>
    </Sheet>
  )
}

function EnqueueJobSheet({ onClose, onSaved }: { onClose: () => void; onSaved: () => void }) {
  const [executionId, setExecutionId] = useState(`exec_${Date.now().toString(36)}`)
  const [ticketId, setTicketId] = useState('')
  const [caps, setCaps] = useState('')
  const [payloadText, setPayloadText] = useState('{\n  "command": "uname -a"\n}')
  const { busy, run } = useAction()

  const submit = () => run(async () => {
    if (!executionId.trim()) throw new Error('请填写执行编号')
    let payload: Record<string, unknown> = {}
    if (payloadText.trim()) {
      const parsed = JSON.parse(payloadText)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('载荷必须是 JSON 对象')
      payload = parsed
    }
    const requiredCapabilities = caps.split(/[,，\s]+/).map(s => s.trim()).filter(Boolean)
    await post('api/remote/jobs', {
      executionId: executionId.trim(),
      ...(ticketId.trim() ? { ticketId: ticketId.trim() } : {}),
      ...(requiredCapabilities.length ? { requiredCapabilities } : {}),
      payload,
    })
    toast('远程作业已入队')
    onSaved()
    onClose()
  })

  return (
    <Sheet title="下发远程作业" onClose={onClose}>
      <div className="stack">
        <label className="field">
          <span>执行编号（幂等键）</span>
          <input value={executionId} onChange={e => setExecutionId(e.target.value)} />
        </label>
        <label className="field">
          <span>关联工单号（可选）</span>
          <input value={ticketId} onChange={e => setTicketId(e.target.value)} placeholder="留空表示独立作业" />
        </label>
        <label className="field">
          <span>要求节点能力标签（可选，逗号分隔）</span>
          <input value={caps} onChange={e => setCaps(e.target.value)} placeholder="例如：gpu, docker" />
        </label>
        <label className="field">
          <span>作业载荷 JSON</span>
          <textarea className="mono" rows={5} value={payloadText} onChange={e => setPayloadText(e.target.value)} />
        </label>
        <div className="fx fx-end" style={{ gap: 8 }}>
          <button className="btn" type="button" onClick={onClose}>取消</button>
          <button className="btn btn--primary" type="button" disabled={busy} onClick={submit}>{busy ? '入队中…' : '提交作业'}</button>
        </div>
      </div>
    </Sheet>
  )
}

export function RemoteNodesPage() {
  const [showRegister, setShowRegister] = useState(false)
  const [showJob, setShowJob] = useState(false)
  const [snippetNode, setSnippetNode] = useState<RemoteNode | null>(null)
  const { busy, run } = useAction()

  const pluginsPoll = usePoll<{ items: PluginDescriptor[] }>('api/plugins', 8000)
  const remotePlugin = pluginsPoll.d?.items?.find(p => p.id === 'remote-nodes')
  const enabled = Boolean(remotePlugin?.enabled)

  const nodesPoll = usePoll<{ items: RemoteNode[] }>(enabled ? 'api/remote/nodes' : null, 4000)
  const jobsPoll = usePoll<{ items: RemoteJob[] }>(enabled ? 'api/remote/jobs' : null, 4000)

  const togglePlugin = (next: boolean) => run(async () => {
    await put('api/plugins/remote-nodes', { enabled: next })
    window.dispatchEvent(new Event('sa-plugins-changed'))
    toast(next ? '已启用远程执行节点子系统' : '已停用远程执行节点子系统')
    await pluginsPoll.reload()
  })

  const cancelJob = (job: RemoteJob) => run(async () => {
    const ok = await confirmAction(`确认取消远程作业 ${job.id}？`, { title: '取消作业', danger: true })
    if (!ok) return
    await post(`api/remote/jobs/${encodeURIComponent(job.id)}/cancel`, { reason: 'operator_cancelled' })
    toast('作业已取消')
    await jobsPoll.reload()
  })

  const nodes = nodesPoll.d?.items ?? []
  const jobs = jobsPoll.d?.items ?? []
  const origin = typeof window !== 'undefined' ? window.location.origin : 'http://127.0.0.1:8787'

  return (
    <div className="page page--wide">
      <header className="page-head">
        <div>
          <h1><Icon name="remote" size={20} /> 远程执行节点</h1>
          <p className="muted">将多台 GPU / 编译机接入 SuperAgent，通过租约领取、心跳保活、产物回传协同执行任务</p>
        </div>
        <div className="fx fx-wrap" style={{ gap: 8 }}>
          {enabled && (
            <>
              <button className="btn" type="button" onClick={() => setShowJob(true)}>+ 下发作业</button>
              <button className="btn btn--primary" type="button" onClick={() => setShowRegister(true)}>+ 注册节点</button>
            </>
          )}
          <button
            className={`btn ${enabled ? 'btn--ghost' : 'btn--primary'}`}
            type="button"
            disabled={busy || !pluginsPoll.d}
            onClick={() => togglePlugin(!enabled)}
          >
            {enabled ? '停用插件' : '启用远程节点'}
          </button>
        </div>
      </header>

      {!pluginsPoll.d ? <Skeleton rows={4} /> : !enabled ? (
        <div className="card" style={{ padding: 24 }}>
          <h3 style={{ marginTop: 0 }}>远程执行节点当前处于停用状态</h3>
          <p className="muted">
            单机模式下该插件默认关闭以节省后台心跳巡检开销。如果你有多台工作机（例如独立 GPU 主机、Mac 构建机或异地服务器），
            点击下方按钮即可一键启用多机租约调度与作业队列。
          </p>
          <button className="btn btn--primary" type="button" disabled={busy} onClick={() => togglePlugin(true)}>立即启用远程节点</button>
        </div>
      ) : (
        <div className="stack" style={{ gap: 16 }}>
          <section className="card" style={{ padding: 16 }}>
            <div className="fx fx-between" style={{ marginBottom: 12 }}>
              <h2 style={{ margin: 0 }}>已注册节点（{nodes.length}）</h2>
              <button className="btn btn--sm" type="button" onClick={() => { nodesPoll.reload(); jobsPoll.reload() }}>刷新</button>
            </div>
            {nodesPoll.err && <div className="banner banner--bad">{nodesPoll.err}</div>}
            {!nodesPoll.d && !nodesPoll.err ? <Skeleton rows={3} /> : nodes.length === 0 ? (
              <Empty>还没有远程执行节点。点击右上角「+ 注册节点」登记第一台远程主机。</Empty>
            ) : (
              <div className="cards-grid">
                {nodes.map(n => (
                  <div key={n.id} className="card card--sub" style={{ padding: 14 }}>
                    <div className="fx fx-between" style={{ gap: 8 }}>
                      <strong>{n.name}</strong>
                      <span className={`pill ${n.status === 'online' ? 'pill--ok' : n.status === 'draining' ? 'pill--warn' : ''}`}>
                        {n.status === 'online' ? '在线' : n.status === 'draining' ? '排空中' : '离线'}
                      </span>
                    </div>
                    <div className="mono muted" style={{ fontSize: 12, marginTop: 4 }}>{n.id}</div>
                    <div className="fx fx-wrap" style={{ gap: 6, marginTop: 8 }}>
                      {(n.capabilities ?? []).map(c => <span key={c} className="tag">{c}</span>)}
                    </div>
                    <div className="fx fx-between muted" style={{ fontSize: 12, marginTop: 10 }}>
                      <span>并发上限：{n.activeJobs ?? 0}/{n.maxJobs}</span>
                      <span>心跳：{n.lastHeartbeatAt ? ago(n.lastHeartbeatAt) : '尚未上报'}</span>
                    </div>
                    <div className="fx fx-end" style={{ marginTop: 10 }}>
                      <button className="btn btn--sm btn--ghost" type="button" onClick={() => setSnippetNode(n)}>接入命令</button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>

          <section className="card" style={{ padding: 16 }}>
            <h2 style={{ margin: '0 0 12px' }}>远程作业队列（{jobs.length}）</h2>
            {jobsPoll.err && <div className="banner banner--bad">{jobsPoll.err}</div>}
            {!jobsPoll.d && !jobsPoll.err ? <Skeleton rows={3} /> : jobs.length === 0 ? (
              <Empty>当前没有远程作业记录。</Empty>
            ) : (
              <div className="tbl-wrap">
                <table className="tbl">
                  <thead>
                    <tr>
                      <th>作业 ID / 执行键</th>
                      <th>状态</th>
                      <th>分配节点</th>
                      <th>摘要 / 错误</th>
                      <th>更新时间</th>
                      <th>操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {jobs.map(j => (
                      <tr key={j.id}>
                        <td>
                          <div className="mono" style={{ fontSize: 12 }}>{j.id}</div>
                          <div className="muted" style={{ fontSize: 11 }}>{j.executionId}</div>
                        </td>
                        <td><span className={`pill ${j.status === 'completed' ? 'pill--ok' : j.status === 'running' ? 'pill--run' : j.status === 'failed' ? 'pill--bad' : ''}`}>{j.status}</span></td>
                        <td className="mono">{j.nodeId || '待领取'}</td>
                        <td>{j.error ? <span className="bad">{j.error}</span> : (j.summary || '—')}</td>
                        <td className="muted">{ago(j.updatedAt || j.createdAt)}</td>
                        <td>
                          {(j.status === 'queued' || j.status === 'running' || j.status === 'leased') && (
                            <button className="btn btn--sm btn--danger" disabled={busy} onClick={() => cancelJob(j)}>取消</button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </div>
      )}

      {showRegister && <RegisterNodeSheet onClose={() => setShowRegister(false)} onSaved={() => nodesPoll.reload()} />}
      {showJob && <EnqueueJobSheet onClose={() => setShowJob(false)} onSaved={() => jobsPoll.reload()} />}
      {snippetNode && (
        <Sheet title={`远程节点接入命令 · ${snippetNode.name}`} onClose={() => setSnippetNode(null)}>
          <p className="muted">请先在「设置 → 账号与 API Key」创建一个具备管理员或工单权限的 Key，然后在目标主机使用以下命令领取作业并保持心跳：</p>
          <pre className="code-box">{`# 1) 领取待执行作业
curl -s -X POST "${origin}/api/remote/nodes/${snippetNode.id}/claim" \\
  -H "Authorization: Bearer <YOUR_API_KEY>" \\
  -H "Content-Type: application/json" -d '{}'

# 2) 上报节点心跳（建议每 30 秒）
curl -s -X POST "${origin}/api/remote/nodes/${snippetNode.id}/heartbeat" \\
  -H "Authorization: Bearer <YOUR_API_KEY>" \\
  -H "Content-Type: application/json" \\
  -d '{"activeExecutionIds":[]}'`}</pre>
          <div className="fx fx-end" style={{ marginTop: 12 }}>
            <button className="btn btn--primary" type="button" onClick={() => setSnippetNode(null)}>知道了</button>
          </div>
        </Sheet>
      )}
    </div>
  )
}
