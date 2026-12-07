import { useMemo, useState } from 'react'
import { del, post } from './api'
import { ago, usePoll } from './hooks'
import { Icon } from './icons'
import { Empty, Sheet, Skeleton, Tabs, confirmAction, promptAction, toast, useAction } from './ui'

interface MissionNode {
  id: string
  key: string
  title: string
  kind: 'ticket' | 'council' | 'director' | 'approval'
  status: 'pending' | 'ready' | 'running' | 'waiting_approval' | 'completed' | 'failed' | 'skipped' | 'cancelled'
  prompt: string
  dependsOn: string[]
  ticketId?: string
  councilId?: string
  summary?: string
  error?: string
  artifacts?: string[]
  commitSha?: string
  attempts?: number
  startedAt?: string
  finishedAt?: string
}

interface MissionItem {
  id: string
  title: string
  goal: string
  status: 'draft' | 'running' | 'paused' | 'completed' | 'failed' | 'cancelled'
  planVersion?: number
  createdAt: string
  updatedAt: string
  nodes: MissionNode[]
}

interface MissionListResponse {
  items: MissionItem[]
  total?: number
}

const MISSION_STATUS: Record<string, { label: string; cls: string }> = {
  draft: { label: '草稿', cls: 'pill' },
  running: { label: '执行中', cls: 'pill pill--run' },
  paused: { label: '已暂停', cls: 'pill pill--warn' },
  completed: { label: '已完成', cls: 'pill pill--ok' },
  failed: { label: '失败', cls: 'pill pill--bad' },
  cancelled: { label: '已取消', cls: 'pill' },
}

const NODE_STATUS: Record<string, { label: string; color: string; bg: string }> = {
  pending: { label: '等待前置', color: 'var(--muted)', bg: 'var(--bg-soft)' },
  ready: { label: '就绪', color: 'var(--accent)', bg: 'var(--bg-soft)' },
  running: { label: '运行中', color: '#2563eb', bg: 'rgba(37, 99, 235, 0.12)' },
  waiting_approval: { label: '待人工审批', color: '#d97706', bg: 'rgba(217, 119, 6, 0.14)' },
  completed: { label: '已完成', color: '#16a34a', bg: 'rgba(22, 163, 74, 0.12)' },
  failed: { label: '失败', color: '#dc2626', bg: 'rgba(220, 38, 38, 0.12)' },
  skipped: { label: '已跳过', color: 'var(--muted)', bg: 'var(--bg-soft)' },
  cancelled: { label: '已取消', color: 'var(--muted)', bg: 'var(--bg-soft)' },
}

const KIND_LABEL: Record<string, string> = {
  ticket: '工单',
  council: '会商',
  director: '总控',
  approval: '审批闸门',
}

function layoutDag(nodes: MissionNode[]) {
  const byKey = new Map(nodes.map(n => [n.key, n]))
  const depth = new Map<string, number>()
  const visiting = new Set<string>()
  const calc = (key: string): number => {
    if (depth.has(key)) return depth.get(key)!
    if (visiting.has(key)) return 0
    visiting.add(key)
    const node = byKey.get(key)
    let d = 0
    for (const dep of node?.dependsOn ?? []) {
      if (byKey.has(dep)) d = Math.max(d, calc(dep) + 1)
    }
    visiting.delete(key)
    depth.set(key, d)
    return d
  }
  for (const n of nodes) calc(n.key)

  const columns = new Map<number, MissionNode[]>()
  for (const n of nodes) {
    const col = depth.get(n.key) ?? 0
    const list = columns.get(col) ?? []
    list.push(n)
    columns.set(col, list)
  }
  const colKeys = [...columns.keys()].sort((a, b) => a - b)
  const colW = 228
  const rowH = 98
  const nodeW = 192
  const nodeH = 74
  const padX = 20
  const padY = 20
  const pos = new Map<string, { x: number; y: number }>()
  let maxRows = 1
  colKeys.forEach((c, ci) => {
    const list = columns.get(c) ?? []
    maxRows = Math.max(maxRows, list.length)
    list.forEach((n, ri) => {
      pos.set(n.key, { x: padX + ci * colW, y: padY + ri * rowH })
    })
  })
  const edges: Array<{ from: string; to: string; x1: number; y1: number; x2: number; y2: number; active: boolean }> = []
  for (const n of nodes) {
    const p2 = pos.get(n.key)
    if (!p2) continue
    for (const dep of n.dependsOn ?? []) {
      const p1 = pos.get(dep)
      if (!p1) continue
      const depNode = byKey.get(dep)
      edges.push({
        from: dep,
        to: n.key,
        x1: p1.x + nodeW,
        y1: p1.y + nodeH / 2,
        x2: p2.x,
        y2: p2.y + nodeH / 2,
        active: depNode?.status === 'completed' || n.status === 'running',
      })
    }
  }
  const width = Math.max(460, padX * 2 + Math.max(1, colKeys.length) * colW - (colW - nodeW))
  const height = Math.max(150, padY * 2 + maxRows * rowH - (rowH - nodeH))
  return { pos, edges, width, height, nodeW, nodeH }
}

interface DraftNode {
  key: string
  title: string
  kind: 'ticket' | 'council' | 'director' | 'approval'
  prompt: string
  dependsOn: string[]
}

function CreateMissionSheet({ onClose, onCreated }: { onClose: () => void; onCreated: (id: string) => void }) {
  const [title, setTitle] = useState('')
  const [goal, setGoal] = useState('')
  const [autoStart, setAutoStart] = useState(true)
  const [nodes, setNodes] = useState<DraftNode[]>([
    { key: 'plan', title: '方案设计与拆解', kind: 'ticket', prompt: '', dependsOn: [] },
    { key: 'review', title: '人工方案拍板', kind: 'approval', prompt: '请确认上一步设计方案后放行实施', dependsOn: ['plan'] },
    { key: 'build', title: '编码与验证交付', kind: 'ticket', prompt: '', dependsOn: ['review'] },
  ])
  const { busy, run } = useAction()

  const addNode = () => {
    const idx = nodes.length + 1
    const prev = nodes[nodes.length - 1]?.key
    setNodes([...nodes, { key: `step_${idx}`, title: `步骤 ${idx}`, kind: 'ticket', prompt: '', dependsOn: prev ? [prev] : [] }])
  }

  const updateNode = (idx: number, patch: Partial<DraftNode>) => {
    setNodes(list => list.map((n, i) => i === idx ? { ...n, ...patch } : n))
  }

  const removeNode = (idx: number) => {
    if (nodes.length <= 1) return
    const removedKey = nodes[idx]?.key
    setNodes(list => list.filter((_, i) => i !== idx).map(n => ({ ...n, dependsOn: n.dependsOn.filter(d => d !== removedKey) })))
  }

  const toggleDep = (idx: number, depKey: string) => {
    setNodes(list => list.map((n, i) => {
      if (i !== idx) return n
      const exists = n.dependsOn.includes(depKey)
      return { ...n, dependsOn: exists ? n.dependsOn.filter(d => d !== depKey) : [...n.dependsOn, depKey] }
    }))
  }

  const submit = () => run(async () => {
    if (!title.trim() || !goal.trim()) throw new Error('请填写计划标题与总体目标')
    const cleaned = nodes.map(n => ({
      key: n.key.trim(),
      title: n.title.trim(),
      kind: n.kind,
      prompt: n.prompt.trim() || n.title.trim(),
      dependsOn: n.dependsOn.filter(d => d !== n.key.trim()),
      config: {},
    }))
    if (cleaned.some(n => !n.key || !n.title)) throw new Error('每个节点都需要填写 key 和标题')
    const res = await post('api/missions', { title: title.trim(), goal: goal.trim(), autoStart, nodes: cleaned })
    toast('DAG 任务计划已创建')
    onCreated(res.item?.id || '')
    onClose()
  })

  return <Sheet title="新建 DAG 任务计划" onClose={onClose}>
    <div className="stack">
      <label className="field">
        <span>计划标题</span>
        <input value={title} onChange={e => setTitle(e.target.value)} placeholder="例如：订单中心重构与上线验证" />
      </label>
      <label className="field">
        <span>总体目标与验收标准</span>
        <textarea rows={2} value={goal} onChange={e => setGoal(e.target.value)} placeholder="描述最终需要交付的结果、约束条件与验收标准" />
      </label>
      <label className="check">
        <input type="checkbox" checked={autoStart} onChange={e => setAutoStart(e.target.checked)} />
        <span>创建后立即自动启动首个就绪节点</span>
      </label>
      <div className="row between" style={{ marginTop: 6 }}>
        <strong>执行节点（{nodes.length}）</strong>
        <button className="btn btn--sm" type="button" onClick={addNode}>+ 添加节点</button>
      </div>
      {nodes.map((n, idx) => (
        <div key={idx} className="card" style={{ padding: 12 }}>
          <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
            <input style={{ width: 110 }} value={n.key} onChange={e => updateNode(idx, { key: e.target.value })} placeholder="节点 key" />
            <input style={{ flex: 1, minWidth: 160 }} value={n.title} onChange={e => updateNode(idx, { title: e.target.value })} placeholder="节点标题" />
            <select value={n.kind} onChange={e => updateNode(idx, { kind: e.target.value as DraftNode['kind'] })}>
              <option value="ticket">工单执行</option>
              <option value="council">智囊会商</option>
              <option value="director">总控推理</option>
              <option value="approval">人工审批闸门</option>
            </select>
            {nodes.length > 1 && <button className="btn btn--sm btn--ghost" type="button" onClick={() => removeNode(idx)}>移除</button>}
          </div>
          <textarea rows={2} style={{ marginTop: 8, width: '100%' }} value={n.prompt} onChange={e => updateNode(idx, { prompt: e.target.value })} placeholder="节点执行提示词 / 审批说明" />
          {nodes.length > 1 && (
            <div className="row" style={{ gap: 8, flexWrap: 'wrap', marginTop: 6, fontSize: 12 }}>
              <span className="muted">前置依赖：</span>
              {nodes.filter((_, i) => i !== idx && _.key.trim()).map(other => (
                <label key={other.key} className="check" style={{ fontSize: 12 }}>
                  <input type="checkbox" checked={n.dependsOn.includes(other.key)} onChange={() => toggleDep(idx, other.key)} />
                  <span>{other.key}</span>
                </label>
              ))}
            </div>
          )}
        </div>
      ))}
      <div className="row end" style={{ gap: 8 }}>
        <button className="btn" type="button" onClick={onClose}>取消</button>
        <button className="btn btn--primary" type="button" disabled={busy} onClick={submit}>{busy ? '创建中…' : '创建计划'}</button>
      </div>
    </div>
  </Sheet>
}

export function MissionsPage() {
  const [filter, setFilter] = useState('all')
  const [selectedId, setSelectedId] = useState<string>('')
  const [selectedNodeKey, setSelectedNodeKey] = useState<string>('')
  const [creating, setCreating] = useState(false)
  const { busy, run } = useAction()
  const qs = filter === 'all' ? '' : `?status=${encodeURIComponent(filter)}`
  const { d, err, reload } = usePoll<MissionListResponse>(`api/missions${qs}`, 4000)

  const items = d?.items ?? []
  const current = useMemo(() => {
    if (selectedId) {
      const found = items.find(m => m.id === selectedId)
      if (found) return found
    }
    return items[0]
  }, [items, selectedId])

  const detailPoll = usePoll<{ item: MissionItem }>(current ? `api/missions/${encodeURIComponent(current.id)}` : null, 3000)
  const mission = detailPoll.d?.item ?? current
  const nodes = mission?.nodes ?? []
  const graph = useMemo(() => layoutDag(nodes), [nodes])
  const selectedNode = useMemo(
    () => nodes.find(n => n.key === selectedNodeKey) ?? nodes.find(n => n.status === 'waiting_approval' || n.status === 'running' || n.status === 'failed') ?? nodes[0],
    [nodes, selectedNodeKey],
  )

  const doMissionOp = (op: 'start' | 'pause' | 'resume' | 'cancel') => {
    if (!mission) return
    return run(async () => {
      if (op === 'cancel') {
        const ok = await confirmAction(`确定要取消任务计划「${mission.title}」吗？`, { title: '取消计划', danger: true })
        if (!ok) return
      }
      await post(`api/missions/${encodeURIComponent(mission.id)}/${op}`, {})
      toast('计划状态已更新')
      await reload()
      await detailPoll.reload()
    })
  }

  const doDeleteMission = () => {
    if (!mission) return
    return run(async () => {
      const ok = await confirmAction(`删除任务计划「${mission.title}」？此操作不可撤销。`, { title: '删除计划', danger: true })
      if (!ok) return
      await del(`api/missions/${encodeURIComponent(mission.id)}`)
      toast('已删除任务计划')
      setSelectedId('')
      await reload()
    })
  }

  const doNodeOp = (node: MissionNode, op: 'approve' | 'retry' | 'skip') => {
    if (!mission) return
    return run(async () => {
      let note: string | undefined
      if (op === 'approve' || op === 'skip') {
        const res = await promptAction(op === 'approve' ? `审批通过节点「${node.title}」的备注（可选）：` : `跳过节点「${node.title}」的原因（可选）：`, {
          title: op === 'approve' ? '批准节点' : '跳过节点',
          placeholder: '可留空直接确认',
          okLabel: op === 'approve' ? '批准放行' : '确认跳过',
        })
        if (res === null) return
        note = res.trim() || undefined
      }
      await post(`api/missions/${encodeURIComponent(mission.id)}/nodes/${encodeURIComponent(node.key)}/${op}`, {
        ...(note ? { note } : {}),
        ...(op === 'approve' && mission.planVersion ? { planVersion: mission.planVersion } : {}),
      })
      toast(op === 'approve' ? '节点已批准放行' : op === 'retry' ? '节点已重新派发' : '节点已跳过')
      await reload()
      await detailPoll.reload()
    })
  }

  return (
    <div className="page page--wide">
      <header className="page-head">
        <div>
          <h1><Icon name="missions" size={20} /> DAG 任务计划</h1>
          <p className="muted">可视化编排多步骤并行工单、会商与人工审批闸门，自动传递上游产物与提交 SHA</p>
        </div>
        <div className="row" style={{ gap: 8 }}>
          <button className="btn" type="button" onClick={() => reload()}>刷新</button>
          <button className="btn btn--primary" type="button" onClick={() => setCreating(true)}>+ 新建计划</button>
        </div>
      </header>

      <Tabs
        value={filter}
        onChange={setFilter}
        items={[['all', '全部'], ['running', '执行中'], ['paused', '已暂停'], ['completed', '已完成'], ['failed', '失败'], ['draft', '草稿']]}
      />

      {err && <div className="banner banner--bad">{err}</div>}
      {!d && !err ? <Skeleton rows={5} /> : items.length === 0 ? (
        <Empty>
          还没有 DAG 任务计划。点击右上角「+ 新建计划」，或在总控助手中让 AI 自动拆解并启动多步 DAG 计划。
        </Empty>
      ) : (
        <div className="dag-layout">
          <aside className="dag-list">
            {items.map(m => {
              const st = MISSION_STATUS[m.status] ?? { label: m.status, cls: 'pill' }
              const doneCount = (m.nodes ?? []).filter(n => n.status === 'completed' || n.status === 'skipped').length
              const totalCount = (m.nodes ?? []).length
              const active = mission?.id === m.id
              return (
                <button
                  key={m.id}
                  type="button"
                  className={`dag-list__item${active ? ' is-active' : ''}`}
                  onClick={() => { setSelectedId(m.id); setSelectedNodeKey('') }}
                >
                  <div className="row between" style={{ gap: 6 }}>
                    <strong className="ellipsis">{m.title}</strong>
                    <span className={st.cls}>{st.label}</span>
                  </div>
                  <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>
                    进度 {doneCount}/{totalCount} 节点 · 更新于 {ago(m.updatedAt)}
                  </div>
                </button>
              )
            })}
          </aside>

          {mission && (
            <section className="dag-main">
              <div className="card" style={{ padding: 16 }}>
                <div className="row between" style={{ flexWrap: 'wrap', gap: 10 }}>
                  <div>
                    <div className="row" style={{ gap: 8, alignItems: 'center' }}>
                      <h2 style={{ margin: 0 }}>{mission.title}</h2>
                      <span className={(MISSION_STATUS[mission.status] ?? { cls: 'pill' }).cls}>
                        {(MISSION_STATUS[mission.status] ?? { label: mission.status }).label}
                      </span>
                    </div>
                    <p className="muted" style={{ margin: '6px 0 0' }}>{mission.goal}</p>
                  </div>
                  <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                    {mission.status === 'draft' && <button className="btn btn--primary btn--sm" disabled={busy} onClick={() => doMissionOp('start')}>启动计划</button>}
                    {mission.status === 'running' && <button className="btn btn--sm" disabled={busy} onClick={() => doMissionOp('pause')}>暂停</button>}
                    {mission.status === 'paused' && <button className="btn btn--primary btn--sm" disabled={busy} onClick={() => doMissionOp('resume')}>恢复执行</button>}
                    {(mission.status === 'running' || mission.status === 'paused') && (
                      <button className="btn btn--sm btn--danger" disabled={busy} onClick={() => doMissionOp('cancel')}>取消</button>
                    )}
                    <button className="btn btn--sm btn--ghost" disabled={busy} onClick={doDeleteMission}>删除</button>
                  </div>
                </div>

                <div className="dag-canvas-wrap">
                  <div className="dag-canvas" style={{ width: graph.width, height: graph.height }}>
                    <svg className="dag-svg" width={graph.width} height={graph.height}>
                      {graph.edges.map((e, i) => {
                        const dx = Math.max(32, (e.x2 - e.x1) * 0.5)
                        const dPath = `M ${e.x1} ${e.y1} C ${e.x1 + dx} ${e.y1}, ${e.x2 - dx} ${e.y2}, ${e.x2} ${e.y2}`
                        return <path key={i} d={dPath} fill="none" stroke={e.active ? 'var(--accent)' : 'var(--line)'} strokeWidth={e.active ? 2 : 1.5} />
                      })}
                    </svg>
                    {nodes.map(n => {
                      const p = graph.pos.get(n.key) ?? { x: 0, y: 0 }
                      const st = NODE_STATUS[n.status] ?? { label: n.status, color: 'var(--muted)', bg: 'var(--bg-soft)' }
                      const isSel = selectedNode?.key === n.key
                      return (
                        <button
                          key={n.key}
                          type="button"
                          className={`dag-node${isSel ? ' is-selected' : ''}`}
                          style={{ left: p.x, top: p.y, width: graph.nodeW, height: graph.nodeH, borderColor: isSel ? 'var(--accent)' : st.color }}
                          onClick={() => setSelectedNodeKey(n.key)}
                        >
                          <div className="row between" style={{ fontSize: 11 }}>
                            <span className="mono muted">{n.key}</span>
                            <span style={{ color: st.color, background: st.bg, padding: '1px 6px', borderRadius: 99, fontWeight: 500 }}>{st.label}</span>
                          </div>
                          <div className="dag-node__title">{n.title}</div>
                          <div className="muted" style={{ fontSize: 11 }}>{KIND_LABEL[n.kind] ?? n.kind}{n.ticketId ? ` · #${n.ticketId.slice(-6)}` : ''}</div>
                        </button>
                      )
                    })}
                  </div>
                </div>
              </div>

              {selectedNode && (
                <div className="card" style={{ padding: 16, marginTop: 12 }}>
                  <div className="row between" style={{ flexWrap: 'wrap', gap: 8 }}>
                    <div>
                      <strong style={{ fontSize: 15 }}>{selectedNode.title}</strong>
                      <span className="mono muted" style={{ marginLeft: 8, fontSize: 12 }}>({selectedNode.key} · {KIND_LABEL[selectedNode.kind] ?? selectedNode.kind})</span>
                    </div>
                    <div className="row" style={{ gap: 6 }}>
                      {selectedNode.ticketId && (
                        <a className="btn btn--sm" href={`#/tickets/${encodeURIComponent(selectedNode.ticketId)}`}>打开关联工单</a>
                      )}
                      {selectedNode.status === 'waiting_approval' && (
                        <button className="btn btn--primary btn--sm" disabled={busy} onClick={() => doNodeOp(selectedNode, 'approve')}>批准放行</button>
                      )}
                      {(selectedNode.status === 'failed' || selectedNode.status === 'cancelled') && (
                        <button className="btn btn--sm" disabled={busy} onClick={() => doNodeOp(selectedNode, 'retry')}>重试节点</button>
                      )}
                      {(selectedNode.status === 'pending' || selectedNode.status === 'ready' || selectedNode.status === 'failed' || selectedNode.status === 'waiting_approval') && (
                        <button className="btn btn--sm btn--ghost" disabled={busy} onClick={() => doNodeOp(selectedNode, 'skip')}>跳过</button>
                      )}
                    </div>
                  </div>
                  <div className="stack" style={{ marginTop: 10, gap: 8, fontSize: 13 }}>
                    <div><span className="muted">依赖节点：</span>{selectedNode.dependsOn?.length ? selectedNode.dependsOn.join('、') : '无（起始节点）'}</div>
                    <div><span className="muted">执行说明：</span><pre className="code-box" style={{ marginTop: 4 }}>{selectedNode.prompt}</pre></div>
                    {selectedNode.summary && <div><span className="muted">产出摘要：</span><div className="card" style={{ padding: 10, marginTop: 4 }}>{selectedNode.summary}</div></div>}
                    {selectedNode.error && <div className="banner banner--bad">{selectedNode.error}</div>}
                    {selectedNode.commitSha && <div><span className="muted">提交 SHA：</span><code className="mono">{selectedNode.commitSha}</code></div>}
                    {selectedNode.artifacts && selectedNode.artifacts.length > 0 && (
                      <div>
                        <span className="muted">交付产物：</span>
                        <ul style={{ margin: '4px 0 0 18px' }}>
                          {selectedNode.artifacts.map((a, i) => <li key={i} className="mono">{a}</li>)}
                        </ul>
                      </div>
                    )}
                  </div>
                </div>
              )}
            </section>
          )}
        </div>
      )}

      {creating && <CreateMissionSheet onClose={() => setCreating(false)} onCreated={id => { if (id) setSelectedId(id); reload() }} />}
    </div>
  )
}
