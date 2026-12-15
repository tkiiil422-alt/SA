import { useEffect, useMemo, useState } from 'react'
import { del, get, patch, post } from './api'
import { ago, money, usePoll } from './hooks'
import { Icon } from './icons'
import { Empty, Sheet, Skeleton, Tabs, confirmAction, promptAction, toast, useAction } from './ui'
import type {
  MissionNodeConfig,
  RunnerDescriptor,
  RunnerPermissionMode,
  ThinkingLevel,
} from '../../src/shared/api-types.ts'

type RunnerEngineId = 'pi' | 'claude-code' | 'codex' | 'opencode' | 'agy' | 'script'

const ENGINE_META: Record<string, { label: string; short: string; color: string; bg: string }> = {
  'claude-code': { label: 'Claude Code', short: 'Claude', color: '#E08B5B', bg: 'rgba(224, 139, 91, 0.14)' },
  codex: { label: 'Codex', short: 'Codex', color: '#34C782', bg: 'rgba(52, 199, 130, 0.14)' },
  opencode: { label: 'OpenCode', short: 'OpenCode', color: '#A78BFA', bg: 'rgba(167, 139, 250, 0.14)' },
  agy: { label: 'Antigravity (AGY)', short: 'AGY', color: '#38BDF8', bg: 'rgba(56, 189, 248, 0.14)' },
  pi: { label: 'Pi（宿主机）', short: 'Pi', color: '#6B9EFF', bg: 'rgba(107, 158, 255, 0.14)' },
  script: { label: '0 Token 脚本', short: '脚本', color: '#9B968D', bg: 'rgba(155, 150, 141, 0.14)' },
}

const ENGINE_OPTIONS: Array<{ value: RunnerEngineId; label: string }> = [
  { value: 'claude-code', label: 'Claude Code (claude-code)' },
  { value: 'codex', label: 'Codex (codex)' },
  { value: 'opencode', label: 'OpenCode (opencode)' },
  { value: 'agy', label: 'Antigravity (agy)' },
  { value: 'pi', label: 'Pi（宿主机） (pi)' },
  { value: 'script', label: '0 Token 脚本 (script)' },
]

const THINKING_OPTIONS: Array<{ value: ThinkingLevel; label: string }> = [
  { value: 'off', label: '关闭思考 (off)' },
  { value: 'minimal', label: '极简思考 (minimal)' },
  { value: 'low', label: '轻量思考 (low)' },
  { value: 'medium', label: '均衡思考 (medium)' },
  { value: 'high', label: '深度思考 (high)' },
  { value: 'xhigh', label: '极深思考 (xhigh)' },
  { value: 'max', label: '极限思考 (max)' },
]

const PERMISSION_OPTIONS: Array<{ value: RunnerPermissionMode; label: string }> = [
  { value: 'bypassPermissions', label: '⚡ 完全权限 (bypassPermissions)' },
  { value: 'auto', label: '智能全自动 (auto)' },
  { value: 'acceptEdits', label: '自动编辑 (acceptEdits)' },
  { value: 'dontAsk', label: '免确认 (dontAsk)' },
  { value: 'manual', label: '谨慎受限 (manual)' },
  { value: 'plan', label: '仅规划只读 (plan)' },
]

function normalizeRunnerId(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  const t = raw.trim()
  return t === 'pi-cli' ? 'pi' : t
}

function resolveNodeRunnerId(node: Pick<MissionNode, 'kind' | 'runnerId' | 'config'>): string {
  if (node.kind !== 'ticket') return ''
  const raw = node.runnerId || (typeof node.config?.runnerId === 'string' ? node.config.runnerId : '') || (typeof node.config?.engine === 'string' ? node.config.engine : '')
  return normalizeRunnerId(raw)
}

function resolveNodeModel(node: Pick<MissionNode, 'model' | 'config'>): string {
  if (node.model?.trim()) return node.model.trim()
  return typeof node.config?.model === 'string' ? node.config.model.trim() : ''
}

function EngineBadge({ runnerId, compact }: { runnerId?: string; compact?: boolean }) {
  const id = normalizeRunnerId(runnerId) || 'pi'
  const meta = ENGINE_META[id] ?? { label: id, short: id, color: 'var(--muted)', bg: 'var(--bg-soft)' }
  return (
    <span
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 4,
        fontSize: 11,
        fontWeight: 600,
        color: meta.color,
        background: meta.bg,
        border: `1px solid ${meta.color}40`,
        padding: compact ? '0 5px' : '1px 7px',
        borderRadius: 99,
        lineHeight: 1.45,
        whiteSpace: 'nowrap',
      }}
      title={meta.label}
    >
      <span style={{ width: 6, height: 6, borderRadius: '50%', background: meta.color, flexShrink: 0 }} />
      <span>{compact ? meta.short : meta.label}</span>
    </span>
  )
}

interface MissionNode {
  id: string
  key: string
  title: string
  kind: 'ticket' | 'council' | 'director' | 'approval'
  status: 'pending' | 'dispatching' | 'ready' | 'running' | 'waiting_approval' | 'completed' | 'failed' | 'skipped' | 'cancelled'
  prompt: string
  dependsOn: string[]
  config?: MissionNodeConfig
  ticketId?: string
  councilId?: string
  runnerId?: string
  model?: string
  ticketStatus?: string
  costUsd?: number
  outputSummary?: string
  summary?: string
  error?: string
  artifacts?: string[]
  commitSha?: string
  retries?: number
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
  costUsd?: number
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
  dispatching: { label: '派单中', color: '#2563eb', bg: 'rgba(37, 99, 235, 0.12)' },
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
  director: 'GY 智能体',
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
  const colW = 248
  const rowH = 114
  const nodeW = 212
  const nodeH = 88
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
  runnerId: RunnerEngineId | ''
  model: string
  thinkingLevel: ThinkingLevel | ''
  permissionMode: RunnerPermissionMode | ''
  customDir: string
  inheritUpstreamWorkdir: boolean
  scriptId: string
}

function makeDraftNode(patch: Partial<DraftNode> & Pick<DraftNode, 'key' | 'title'>): DraftNode {
  return {
    kind: 'ticket',
    prompt: '',
    dependsOn: [],
    runnerId: '',
    model: '',
    thinkingLevel: '',
    permissionMode: '',
    customDir: '',
    inheritUpstreamWorkdir: true,
    scriptId: '',
    ...patch,
  }
}

function CreateMissionSheet({ onClose, onCreated }: { onClose: () => void; onCreated: (id: string) => void }) {
  const [title, setTitle] = useState('')
  const [goal, setGoal] = useState('')
  const [autoStart, setAutoStart] = useState(true)
  const [runners, setRunners] = useState<RunnerDescriptor[]>([])
  const [nodes, setNodes] = useState<DraftNode[]>([
    makeDraftNode({
      key: 'code',
      title: '方案与编码实现',
      kind: 'ticket',
      runnerId: 'claude-code',
      permissionMode: 'acceptEdits',
    }),
    makeDraftNode({
      key: 'review',
      title: '跨引擎审查与测试',
      kind: 'ticket',
      runnerId: 'codex',
      dependsOn: ['code'],
      inheritUpstreamWorkdir: true,
    }),
    makeDraftNode({
      key: 'approve',
      title: '人工验收拍板',
      kind: 'approval',
      prompt: '请确认上一步代码审查与测试结果后放行交付',
      dependsOn: ['review'],
    }),
  ])
  const { busy, run } = useAction()

  useEffect(() => {
    let alive = true
    get<{ items?: RunnerDescriptor[]; runners?: RunnerDescriptor[] }>('api/runners')
      .then(res => {
        if (!alive) return
        const list = res.items ?? res.runners ?? []
        if (Array.isArray(list)) setRunners(list)
      })
      .catch(() => { /* 使用静态引擎列表兜底 */ })
    return () => { alive = false }
  }, [])

  const runnerMap = useMemo(() => new Map(runners.map(r => [r.id, r])), [runners])

  const addNode = () => {
    const idx = nodes.length + 1
    const prev = nodes[nodes.length - 1]?.key
    setNodes([...nodes, makeDraftNode({
      key: `step_${idx}`,
      title: `步骤 ${idx}`,
      kind: 'ticket',
      dependsOn: prev ? [prev] : [],
      inheritUpstreamWorkdir: true,
    })])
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
    const cleaned = nodes.map(n => {
      const config: MissionNodeConfig = {}
      if (n.kind === 'ticket') {
        if (n.runnerId) config.runnerId = n.runnerId
        if (n.model.trim() && n.runnerId !== 'script') config.model = n.model.trim()
        if (n.thinkingLevel && n.runnerId !== 'script') config.thinkingLevel = n.thinkingLevel
        if (n.permissionMode && n.runnerId !== 'script') config.permissionMode = n.permissionMode
        if (n.customDir.trim()) config.customDir = n.customDir.trim()
        if (n.runnerId === 'script' && n.scriptId.trim()) config.scriptId = n.scriptId.trim()
        config.inheritUpstreamWorkdir = n.inheritUpstreamWorkdir
      }
      return {
        key: n.key.trim(),
        title: n.title.trim(),
        kind: n.kind,
        prompt: n.prompt.trim() || n.title.trim(),
        dependsOn: n.dependsOn.filter(d => d !== n.key.trim()),
        config,
      }
    })
    if (cleaned.some(n => !n.key || !n.title)) throw new Error('每个节点都需要填写 key 和标题')
    const res = await post('api/missions', { title: title.trim(), goal: goal.trim(), autoStart, nodes: cleaned })
    toast('多工具 DAG 任务计划已创建')
    onCreated(res.item?.id || '')
    onClose()
  })

  return <Sheet title="新建多 AI 工具协同 DAG 计划" onClose={onClose}>
    <div className="stack">
      <label className="field">
        <span>计划标题</span>
        <input value={title} onChange={e => setTitle(e.target.value)} placeholder="例如：订单中心重构与多引擎交叉审查" />
      </label>
      <label className="field">
        <span>总体目标与验收标准</span>
        <textarea rows={2} value={goal} onChange={e => setGoal(e.target.value)} placeholder="描述最终需要交付的结果、约束条件与验收标准" />
      </label>
      <label className="check">
        <input type="checkbox" checked={autoStart} onChange={e => setAutoStart(e.target.checked)} />
        <span>创建后立即自动启动首个就绪节点</span>
      </label>
      <div className="fx fx-between" style={{ marginTop: 6 }}>
        <strong>执行节点（{nodes.length}）</strong>
        <button className="btn btn--sm" type="button" onClick={addNode}>+ 添加节点</button>
      </div>
      {nodes.map((n, idx) => (
        <div key={idx} className="card" style={{ padding: 12 }}>
          <div className="fx fx-wrap" style={{ gap: 8 }}>
            <input style={{ width: 100 }} value={n.key} onChange={e => updateNode(idx, { key: e.target.value })} placeholder="节点 key" />
            <input style={{ flex: 1, minWidth: 150 }} value={n.title} onChange={e => updateNode(idx, { title: e.target.value })} placeholder="节点标题" />
            <select value={n.kind} onChange={e => updateNode(idx, { kind: e.target.value as DraftNode['kind'] })}>
              <option value="ticket">工单执行</option>
              <option value="council">智囊会商</option>
              <option value="director">GY 智能体推理</option>
              <option value="approval">人工审批闸门</option>
            </select>
            {nodes.length > 1 && <button className="btn btn--sm btn--ghost" type="button" onClick={() => removeNode(idx)}>移除</button>}
          </div>

          {n.kind === 'ticket' && (
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))',
                gap: 8,
                marginTop: 8,
                padding: 8,
                borderRadius: 8,
                background: 'var(--bg-soft)',
                border: '1px solid var(--line)',
              }}
            >
              <label className="field" style={{ margin: 0 }}>
                <span style={{ fontSize: 11 }}>执行引擎</span>
                <select
                  aria-label={`节点 ${n.key || idx + 1} 执行引擎`}
                  value={n.runnerId}
                  onChange={e => updateNode(idx, { runnerId: e.target.value as DraftNode['runnerId'] })}
                >
                  <option value="">默认引擎（跟随系统）</option>
                  {ENGINE_OPTIONS.map(opt => {
                    const desc = runnerMap.get(opt.value)
                    const availHint = desc && !desc.available ? '（未就绪）' : ''
                    return <option key={opt.value} value={opt.value}>{opt.label}{availHint}</option>
                  })}
                </select>
              </label>

              {n.runnerId === 'script' ? (
                <label className="field" style={{ margin: 0 }}>
                  <span style={{ fontSize: 11 }}>脚本 ID（可选）</span>
                  <input
                    className="mono"
                    value={n.scriptId}
                    onChange={e => updateNode(idx, { scriptId: e.target.value })}
                    placeholder="如 workspace-manifest"
                  />
                </label>
              ) : (
                <label className="field" style={{ margin: 0 }}>
                  <span style={{ fontSize: 11 }}>模型覆盖（可选）</span>
                  <input
                    className="mono"
                    value={n.model}
                    onChange={e => updateNode(idx, { model: e.target.value })}
                    placeholder="如 claude-sonnet-4-6 / gpt-5-codex"
                  />
                </label>
              )}

              <label className="field" style={{ margin: 0 }}>
                <span style={{ fontSize: 11 }}>思考深度</span>
                <select
                  aria-label={`节点 ${n.key || idx + 1} 思考深度`}
                  disabled={n.runnerId === 'script'}
                  value={n.thinkingLevel}
                  onChange={e => updateNode(idx, { thinkingLevel: e.target.value as DraftNode['thinkingLevel'] })}
                >
                  <option value="">默认</option>
                  {THINKING_OPTIONS.map(opt => (
                    <option key={opt.value} value={opt.value}>{opt.label}</option>
                  ))}
                </select>
              </label>

              <label className="field" style={{ margin: 0 }}>
                <span style={{ fontSize: 11 }}>执行权限档位</span>
                <select
                  aria-label={`节点 ${n.key || idx + 1} 执行权限档位`}
                  disabled={n.runnerId === 'script'}
                  value={n.permissionMode}
                  onChange={e => updateNode(idx, { permissionMode: e.target.value as DraftNode['permissionMode'] })}
                >
                  <option value="">默认</option>
                  {PERMISSION_OPTIONS.map(opt => (
                    <option key={opt.value} value={opt.value}>{opt.label}</option>
                  ))}
                </select>
              </label>

              <label className="field" style={{ margin: 0, gridColumn: '1 / -1' }}>
                <span style={{ fontSize: 11 }}>指定宿主机工作目录（可选，留空可自动继承上游安全目录）</span>
                <input
                  className="mono"
                  value={n.customDir}
                  onChange={e => updateNode(idx, { customDir: e.target.value })}
                  placeholder="例如 /home/dev/my-repo"
                />
              </label>

              <label className="check" style={{ fontSize: 12, gridColumn: '1 / -1', margin: 0 }}>
                <input
                  type="checkbox"
                  checked={n.inheritUpstreamWorkdir}
                  onChange={e => updateNode(idx, { inheritUpstreamWorkdir: e.target.checked })}
                />
                <span>协同继承上游工作目录 / 产物（跨 AI 工具接力直接修改同一目录并注入 commit / artifacts）</span>
              </label>
            </div>
          )}

          <textarea rows={2} style={{ marginTop: 8, width: '100%' }} value={n.prompt} onChange={e => updateNode(idx, { prompt: e.target.value })} placeholder="节点执行提示词 / 审批说明" />
          {nodes.length > 1 && (
            <div className="fx fx-wrap" style={{ gap: 8, marginTop: 6, fontSize: 12 }}>
              <span className="muted">前置依赖：</span>
              {nodes.filter((_, i) => i !== idx && _.key.trim()).map(other => (
                <label key={other.key} className="check" style={{ fontSize: 12 }}>
                  <input type="checkbox" checked={n.dependsOn.includes(other.key)} onChange={() => toggleDep(idx, other.key)} />
                  <span>{other.key}{other.kind === 'ticket' && other.runnerId ? ` (${ENGINE_META[other.runnerId]?.short ?? other.runnerId})` : ''}</span>
                </label>
              ))}
            </div>
          )}
        </div>
      ))}
      <div className="fx fx-end" style={{ gap: 8 }}>
        <button className="btn" type="button" onClick={onClose}>取消</button>
        <button className="btn btn--primary" type="button" disabled={busy} onClick={submit}>{busy ? '创建中…' : '创建计划'}</button>
      </div>
    </div>
  </Sheet>
}

function EditNodeSheet({
  mission,
  node,
  onClose,
  onSaved,
}: {
  mission: MissionItem
  node: MissionNode
  onClose: () => void
  onSaved: () => void
}) {
  const [title, setTitle] = useState(node.title)
  const [prompt, setPrompt] = useState(node.prompt)
  const [runnerId, setRunnerId] = useState<string>(resolveNodeRunnerId(node))
  const [model, setModel] = useState<string>(resolveNodeModel(node))
  const { busy, run } = useAction()

  const submit = () => run(async () => {
    if (!title.trim()) throw new Error('节点标题不能为空')
    await patch(`api/missions/${encodeURIComponent(mission.id)}/nodes/${encodeURIComponent(node.key)}`, {
      title: title.trim(),
      prompt,
      ...(node.kind === 'ticket' ? { runnerId: runnerId || null, model: model.trim() || null } : {}),
      ...(typeof mission.planVersion === 'number' ? { planVersion: mission.planVersion } : {}),
    })
    toast(`已更新节点「${title.trim()}」配置`)
    onSaved()
    onClose()
  })

  return (
    <Sheet title={`修改节点参数 · ${node.key}`} onClose={onClose}>
      <div className="stack">
        <label className="field">
          <span>节点标题</span>
          <input value={title} onChange={e => setTitle(e.target.value)} />
        </label>
        {node.kind === 'ticket' && (
          <div className="cols">
            <label className="field">
              <span>执行引擎</span>
              <select aria-label="修改节点执行引擎" value={runnerId} onChange={e => setRunnerId(e.target.value)}>
                <option value="">默认引擎（跟随系统）</option>
                {ENGINE_OPTIONS.map(opt => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
              </select>
            </label>
            <label className="field">
              <span>模型覆盖（可选）</span>
              <input className="mono" value={model} onChange={e => setModel(e.target.value)} placeholder="留空使用引擎默认模型" />
            </label>
          </div>
        )}
        <label className="field">
          <span>执行提示词 / 审批说明</span>
          <textarea rows={5} value={prompt} onChange={e => setPrompt(e.target.value)} />
        </label>
        <div className="fx fx-end" style={{ gap: 8 }}>
          <button className="btn" type="button" onClick={onClose}>取消</button>
          <button className="btn btn--primary" type="button" disabled={busy || !title.trim()} onClick={submit}>
            {busy ? '保存中…' : '保存节点修改'}
          </button>
        </div>
      </div>
    </Sheet>
  )
}

function OverrideNodeOutputSheet({
  mission,
  node,
  onClose,
  onSaved,
}: {
  mission: MissionItem
  node: MissionNode
  onClose: () => void
  onSaved: () => void
}) {
  const [outputSummary, setOutputSummary] = useState(node.outputSummary || node.summary || '')
  const [artifactsText, setArtifactsText] = useState((node.artifacts ?? []).join('\n'))
  const [resumeMission, setResumeMission] = useState(true)
  const { busy, run } = useAction()

  const submit = () => run(async () => {
    if (!outputSummary.trim()) throw new Error('请填写人工覆写的产出摘要')
    const artifacts = artifactsText.split(/\r?\n/).map(s => s.trim()).filter(Boolean)
    await post(`api/missions/${encodeURIComponent(mission.id)}/nodes/${encodeURIComponent(node.key)}/override-output`, {
      outputSummary: outputSummary.trim(),
      ...(artifacts.length > 0 ? { artifacts } : {}),
      resumeMission,
      ...(typeof mission.planVersion === 'number' ? { planVersion: mission.planVersion } : {}),
    })
    toast(`已覆写节点「${node.title}」产物并放行下游`)
    onSaved()
    onClose()
  })

  return (
    <Sheet title={`人工覆写产物并放行 · ${node.title}`} onClose={onClose}>
      <div className="stack">
        <p className="muted" style={{ margin: 0, fontSize: 12 }}>
          将该节点直接标记为「已完成」并把下方摘要与产物透传给下游节点，避免重跑高成本上游。
        </p>
        <label className="field">
          <span>产出摘要（透传给下游节点）</span>
          <textarea rows={4} value={outputSummary} onChange={e => setOutputSummary(e.target.value)} placeholder="总结本步已人工确认的结论、接口约定或修复结果…" />
        </label>
        <label className="field">
          <span>交付物路径列表（每行一项，可选）</span>
          <textarea rows={3} className="mono" value={artifactsText} onChange={e => setArtifactsText(e.target.value)} placeholder="例如：output/design.md" />
        </label>
        <label className="check">
          <input type="checkbox" checked={resumeMission} onChange={e => setResumeMission(e.target.checked)} />
          <span>若计划当前处于失败/暂停态，覆写后立即恢复推进下游</span>
        </label>
        <div className="fx fx-end" style={{ gap: 8 }}>
          <button className="btn" type="button" onClick={onClose}>取消</button>
          <button className="btn btn--primary" type="button" disabled={busy || !outputSummary.trim()} onClick={submit}>
            {busy ? '提交中…' : '确认覆写并放行'}
          </button>
        </div>
      </div>
    </Sheet>
  )
}

function InsertNodeSheet({
  mission,
  defaultAfterKey,
  onClose,
  onInserted,
}: {
  mission: MissionItem
  defaultAfterKey?: string
  onClose: () => void
  onInserted: (newKey: string) => void
}) {
  const [afterNodeKey, setAfterNodeKey] = useState(defaultAfterKey ?? '')
  const [key, setKey] = useState(() => `gate_${(mission.nodes.length + 1)}`)
  const [title, setTitle] = useState('热插审核 / 补丁节点')
  const [kind, setKind] = useState<'approval' | 'ticket' | 'council' | 'director'>('approval')
  const [runnerId, setRunnerId] = useState<string>('claude-code')
  const [model, setModel] = useState<string>('')
  const [prompt, setPrompt] = useState('请核查上游产出是否达标，确认无误后放行下游')
  const [rewireDependents, setRewireDependents] = useState(true)
  const { busy, run } = useAction()

  const submit = () => run(async () => {
    const cleanKey = key.trim()
    if (!cleanKey || !title.trim()) throw new Error('请填写新节点 key 和标题')
    await post(`api/missions/${encodeURIComponent(mission.id)}/nodes/insert`, {
      key: cleanKey,
      title: title.trim(),
      kind,
      prompt: prompt.trim() || title.trim(),
      ...(afterNodeKey ? { afterNodeKey } : {}),
      ...(kind === 'ticket' && runnerId ? { runnerId } : {}),
      ...(kind === 'ticket' && model.trim() ? { model: model.trim() } : {}),
      rewireDependents,
      ...(typeof mission.planVersion === 'number' ? { planVersion: mission.planVersion } : {}),
    })
    toast(`已热插入节点「${title.trim()}」`)
    onInserted(cleanKey)
    onClose()
  })

  return (
    <Sheet title={`热插中间态节点 · ${mission.title}`} onClose={onClose}>
      <div className="stack">
        <div className="cols">
          <label className="field">
            <span>插入在哪个前置节点之后</span>
            <select aria-label="前置节点" value={afterNodeKey} onChange={e => setAfterNodeKey(e.target.value)}>
              <option value="">无（作为独立起始节点）</option>
              {mission.nodes.map(n => (
                <option key={n.key} value={n.key}>{n.key} · {n.title}</option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>新节点类型</span>
            <select aria-label="新节点类型" value={kind} onChange={e => setKind(e.target.value as typeof kind)}>
              <option value="approval">人工审批闸门 (approval)</option>
              <option value="ticket">工单修复/验证 (ticket)</option>
              <option value="council">智囊会商 (council)</option>
              <option value="director">GY 智能体推理 (director)</option>
            </select>
          </label>
        </div>
        <div className="cols">
          <label className="field">
            <span>节点 key</span>
            <input className="mono" value={key} onChange={e => setKey(e.target.value)} placeholder="如 hotfix_check" />
          </label>
          <label className="field">
            <span>节点标题</span>
            <input value={title} onChange={e => setTitle(e.target.value)} placeholder="如 补充回归验证" />
          </label>
        </div>
        {kind === 'ticket' && (
          <div className="cols">
            <label className="field">
              <span>执行引擎</span>
              <select aria-label="热插节点执行引擎" value={runnerId} onChange={e => setRunnerId(e.target.value)}>
                <option value="">默认引擎</option>
                {ENGINE_OPTIONS.map(opt => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
              </select>
            </label>
            <label className="field">
              <span>模型覆盖（可选）</span>
              <input className="mono" value={model} onChange={e => setModel(e.target.value)} placeholder="留空默认" />
            </label>
          </div>
        )}
        <label className="field">
          <span>提示词 / 审批要求</span>
          <textarea rows={3} value={prompt} onChange={e => setPrompt(e.target.value)} />
        </label>
        {afterNodeKey && (
          <label className="check">
            <input type="checkbox" checked={rewireDependents} onChange={e => setRewireDependents(e.target.checked)} />
            <span>自动接管原前置节点的所有未运行下游依赖（串联门禁）</span>
          </label>
        )}
        <div className="fx fx-end" style={{ gap: 8 }}>
          <button className="btn" type="button" onClick={onClose}>取消</button>
          <button className="btn btn--primary" type="button" disabled={busy || !key.trim() || !title.trim()} onClick={submit}>
            {busy ? '插入中…' : '确认热插入'}
          </button>
        </div>
      </div>
    </Sheet>
  )
}

export function MissionsPage() {
  const [filter, setFilter] = useState('all')
  const [selectedId, setSelectedId] = useState<string>('')
  const [selectedNodeKey, setSelectedNodeKey] = useState<string>('')
  const [creating, setCreating] = useState(false)
  const [editingNode, setEditingNode] = useState<MissionNode | null>(null)
  const [overridingNode, setOverridingNode] = useState<MissionNode | null>(null)
  const [insertingAfterKey, setInsertingAfterKey] = useState<string | null>(null)
  const [zoom, setZoom] = useState<number>(1)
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

  const doNodeOp = (node: MissionNode, op: 'approve' | 'retry' | 'skip', cascade = false) => {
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
        ...(op === 'retry' && cascade ? { cascade: true } : {}),
      })
      toast(op === 'approve' ? '节点已批准放行' : op === 'retry' ? (cascade ? '节点及下游已级联重跑' : '节点已重新派发') : '节点已跳过')
      await reload()
      await detailPoll.reload()
    })
  }

  const nodeByKey = useMemo(() => new Map(nodes.map(n => [n.key, n])), [nodes])
  const hasDownstreamReRunnable = useMemo(() => {
    if (!selectedNode) return false
    const children = new Map<string, MissionNode[]>()
    for (const candidate of nodes) {
      for (const dep of candidate.dependsOn ?? []) {
        const arr = children.get(dep) ?? []
        arr.push(candidate)
        children.set(dep, arr)
      }
    }
    const seen = new Set<string>([selectedNode.key])
    const queue = [selectedNode.key]
    while (queue.length > 0) {
      const k = queue.shift()!
      for (const ch of children.get(k) ?? []) {
        if (seen.has(ch.key)) continue
        seen.add(ch.key)
        queue.push(ch.key)
        if (ch.status === 'failed' || ch.status === 'skipped' || ch.status === 'cancelled') return true
      }
    }
    return false
  }, [nodes, selectedNode])

  return (
    <div className="page page--wide">
      <header className="page-head">
        <div>
          <h1><Icon name="missions" size={20} /> DAG 任务计划</h1>
          <p className="muted">可视化编排多 AI 工具（Claude Code / Codex / OpenCode / AGY / Pi / 脚本）接力协同，自动交接工作目录、产物与提交 SHA</p>
        </div>
        <div className="fx" style={{ gap: 8 }}>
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
          还没有 DAG 任务计划。点击右上角「+ 新建计划」，或在GY 智能体中让 AI 自动拆解并启动多步 DAG 计划。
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
                  <div className="fx fx-between" style={{ gap: 6 }}>
                    <strong className="ellipsis">{m.title}</strong>
                    <span className={st.cls}>{st.label}</span>
                  </div>
                  <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>
                    进度 {doneCount}/{totalCount} 节点
                    {typeof m.costUsd === 'number' && m.costUsd > 0 ? ` · ${money(m.costUsd)}` : ''}
                    {' · '}更新于 {ago(m.updatedAt)}
                  </div>
                </button>
              )
            })}
          </aside>

          {mission && (
            <section className="dag-main">
              <div className="card" style={{ padding: 16 }}>
                <div className="fx fx-between fx-wrap" style={{ gap: 10 }}>
                  <div>
                    <div className="fx fx-wrap" style={{ gap: 8 }}>
                      <h2 style={{ margin: 0 }}>{mission.title}</h2>
                      <span className={(MISSION_STATUS[mission.status] ?? { cls: 'pill' }).cls}>
                        {(MISSION_STATUS[mission.status] ?? { label: mission.status }).label}
                      </span>
                      {typeof mission.planVersion === 'number' && (
                        <span className="pill mono" style={{ fontSize: 11 }}>v{mission.planVersion}</span>
                      )}
                      {typeof mission.costUsd === 'number' && mission.costUsd > 0 && (
                        <span className="pill mono" style={{ fontSize: 11 }}>累计 {money(mission.costUsd)}</span>
                      )}
                    </div>
                    <p className="muted" style={{ margin: '6px 0 0' }}>{mission.goal}</p>
                  </div>
                  <div className="fx fx-wrap" style={{ gap: 6 }}>
                    <div className="fx" style={{ gap: 2 }} role="group" aria-label="画布缩放">
                      {[0.75, 1, 1.2].map(z => (
                        <button
                          key={z}
                          type="button"
                          className={`btn btn--sm${zoom === z ? ' btn--primary' : ' btn--ghost'}`}
                          onClick={() => setZoom(z)}
                        >
                          {Math.round(z * 100)}%
                        </button>
                      ))}
                    </div>
                    <button
                      className="btn btn--sm"
                      type="button"
                      disabled={busy}
                      onClick={() => setInsertingAfterKey(selectedNode?.key ?? '')}
                    >
                      + 热插节点
                    </button>
                    {mission.status === 'draft' && <button className="btn btn--primary btn--sm" disabled={busy} onClick={() => doMissionOp('start')}>启动计划</button>}
                    {mission.status === 'running' && <button className="btn btn--sm" disabled={busy} onClick={() => doMissionOp('pause')}>暂停</button>}
                    {mission.status === 'paused' && <button className="btn btn--primary btn--sm" disabled={busy} onClick={() => doMissionOp('resume')}>恢复执行</button>}
                    {(mission.status === 'running' || mission.status === 'paused') && (
                      <button className="btn btn--sm btn--danger" disabled={busy} onClick={() => doMissionOp('cancel')}>取消</button>
                    )}
                    <button className="btn btn--sm btn--ghost" disabled={busy} onClick={doDeleteMission}>删除</button>
                  </div>
                </div>

                <div className="dag-canvas-wrap" role="region" aria-label="DAG 节点依赖画布" tabIndex={0}>
                  <div
                    style={{
                      width: Math.round(graph.width * zoom),
                      height: Math.round(graph.height * zoom),
                    }}
                  >
                    <div
                      className="dag-canvas"
                      style={{
                        width: graph.width,
                        height: graph.height,
                        transform: zoom !== 1 ? `scale(${zoom})` : undefined,
                        transformOrigin: '0 0',
                      }}
                    >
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
                        const nRunnerId = resolveNodeRunnerId(n)
                        const nModel = resolveNodeModel(n)
                        const costShare = (typeof n.costUsd === 'number' && n.costUsd > 0 && (mission.costUsd ?? 0) > 0)
                          ? `${Math.round((n.costUsd / mission.costUsd!) * 100)}%`
                          : ''
                        return (
                          <button
                            key={n.key}
                            type="button"
                            className={`dag-node${isSel ? ' is-selected' : ''}`}
                            style={{ left: p.x, top: p.y, width: graph.nodeW, height: graph.nodeH, borderColor: isSel ? 'var(--accent)' : st.color }}
                            onClick={() => setSelectedNodeKey(n.key)}
                          >
                            <div className="fx fx-between" style={{ fontSize: 11, gap: 4 }}>
                              <span className="mono muted ellipsis">{n.key}</span>
                              <span style={{ color: st.color, background: st.bg, padding: '1px 6px', borderRadius: 99, fontWeight: 500, whiteSpace: 'nowrap' }}>{st.label}</span>
                            </div>
                            <div className="dag-node__title">{n.title}</div>
                            <div className="fx fx-between" style={{ fontSize: 11, gap: 4 }}>
                              {n.kind === 'ticket' ? (
                                <EngineBadge runnerId={nRunnerId || 'pi'} compact />
                              ) : (
                                <span className="muted">{KIND_LABEL[n.kind] ?? n.kind}</span>
                              )}
                              <span className="muted ellipsis mono" style={{ fontSize: 10 }}>
                                {typeof n.costUsd === 'number' && n.costUsd > 0
                                  ? `${money(n.costUsd)}${costShare ? ` (${costShare})` : ''}`
                                  : (nModel ? nModel.split('/').pop() : (n.ticketId ? `#${n.ticketId.slice(-6)}` : ''))}
                              </span>
                            </div>
                          </button>
                        )
                      })}
                    </div>
                  </div>
                </div>
              </div>

              {selectedNode && (() => {
                const selRunnerId = resolveNodeRunnerId(selectedNode)
                const selModel = resolveNodeModel(selectedNode)
                const selSummary = selectedNode.outputSummary || selectedNode.summary
                const selThinking = typeof selectedNode.config?.thinkingLevel === 'string' ? selectedNode.config.thinkingLevel : ''
                const selPerm = typeof selectedNode.config?.permissionMode === 'string' ? selectedNode.config.permissionMode : ''
                const selCustomDir = typeof selectedNode.config?.customDir === 'string' ? selectedNode.config.customDir : ''
                const selInherit = selectedNode.config?.inheritUpstreamWorkdir !== false
                return (
                  <div className="card" style={{ padding: 16, marginTop: 12 }}>
                    <div className="fx fx-between fx-wrap" style={{ gap: 8 }}>
                      <div className="fx fx-wrap" style={{ gap: 8, alignItems: 'center' }}>
                        <strong style={{ fontSize: 15 }}>{selectedNode.title}</strong>
                        <span className="mono muted" style={{ fontSize: 12 }}>({selectedNode.key} · {KIND_LABEL[selectedNode.kind] ?? selectedNode.kind})</span>
                        {selectedNode.kind === 'ticket' && <EngineBadge runnerId={selRunnerId || 'pi'} />}
                        {selModel && <span className="pill mono" style={{ fontSize: 11 }}>{selModel}</span>}
                        {typeof selectedNode.costUsd === 'number' && selectedNode.costUsd > 0 && (
                          <span className="pill mono" style={{ fontSize: 11 }}>{money(selectedNode.costUsd)}</span>
                        )}
                        {selectedNode.ticketStatus && (
                          <span className="pill" style={{ fontSize: 11 }}>工单：{selectedNode.ticketStatus}</span>
                        )}
                      </div>
                      <div className="fx fx-wrap" style={{ gap: 6 }}>
                        {selectedNode.ticketId && (
                          <a className="btn btn--sm btn--primary" href={`#/workbench/${encodeURIComponent(selectedNode.ticketId)}`}>查看工作台终端</a>
                        )}
                        {selectedNode.ticketId && (
                          <a className="btn btn--sm" href={`#/tickets/${encodeURIComponent(selectedNode.ticketId)}`}>打开关联工单</a>
                        )}
                        {selectedNode.status !== 'running' && selectedNode.status !== 'dispatching' && (
                          <button className="btn btn--sm" type="button" disabled={busy} onClick={() => setEditingNode(selectedNode)}>
                            修改参数 / Prompt
                          </button>
                        )}
                        {(selectedNode.status === 'failed' || selectedNode.status === 'waiting_approval' || selectedNode.status === 'pending' || selectedNode.status === 'ready' || selectedNode.status === 'cancelled') && (
                          <button className="btn btn--sm" type="button" disabled={busy} onClick={() => setOverridingNode(selectedNode)}>
                            覆写产物放行
                          </button>
                        )}
                        <button className="btn btn--sm btn--ghost" type="button" disabled={busy} onClick={() => setInsertingAfterKey(selectedNode.key)}>
                          在此后热插节点
                        </button>
                        {selectedNode.status === 'waiting_approval' && (
                          <button className="btn btn--primary btn--sm" disabled={busy} onClick={() => doNodeOp(selectedNode, 'approve')}>批准放行</button>
                        )}
                        {(selectedNode.status === 'failed' || selectedNode.status === 'cancelled') && (
                          <>
                            <button className="btn btn--sm" disabled={busy} onClick={() => doNodeOp(selectedNode, 'retry', false)}>单节点重试</button>
                            {hasDownstreamReRunnable && (
                              <button className="btn btn--sm btn--primary" disabled={busy} onClick={() => doNodeOp(selectedNode, 'retry', true)}>级联重跑下游</button>
                            )}
                          </>
                        )}
                        {(selectedNode.status === 'pending' || selectedNode.status === 'ready' || selectedNode.status === 'failed' || selectedNode.status === 'waiting_approval') && (
                          <button className="btn btn--sm btn--ghost" disabled={busy} onClick={() => doNodeOp(selectedNode, 'skip')}>跳过</button>
                        )}
                      </div>
                    </div>
                    <div className="stack" style={{ marginTop: 10, gap: 8, fontSize: 13 }}>
                      <div className="fx fx-wrap" style={{ gap: 6, alignItems: 'center' }}>
                        <span className="muted">依赖流转：</span>
                        {selectedNode.dependsOn?.length ? (
                          selectedNode.dependsOn.map(depKey => {
                            const depNode = nodeByKey.get(depKey)
                            const depRunner = depNode ? resolveNodeRunnerId(depNode) : ''
                            return (
                              <span key={depKey} className="fx" style={{ gap: 4, alignItems: 'center', padding: '2px 8px', borderRadius: 99, background: 'var(--bg-soft)', border: '1px solid var(--line)', fontSize: 12 }}>
                                <span className="mono">{depKey}</span>
                                {depNode?.kind === 'ticket' && <EngineBadge runnerId={depRunner || 'pi'} compact />}
                                <span className="muted">→</span>
                                <span className="mono">{selectedNode.key}</span>
                              </span>
                            )
                          })
                        ) : (
                          <span>无（起始节点）</span>
                        )}
                      </div>
                      {selectedNode.kind === 'ticket' && (
                        <div className="fx fx-wrap" style={{ gap: 12, fontSize: 12, color: 'var(--muted)' }}>
                          <span>工作目录继承：{selInherit ? '已开启' : '已关闭'}</span>
                          {selThinking && <span>思考深度：<code className="mono">{selThinking}</code></span>}
                          {selPerm && <span>执行权限：<code className="mono">{selPerm}</code></span>}
                          {selCustomDir && <span>指定目录：<code className="mono">{selCustomDir}</code></span>}
                          {(selectedNode.retries ?? selectedNode.attempts ?? 0) > 0 && (
                            <span>重试次数：{selectedNode.retries ?? selectedNode.attempts}</span>
                          )}
                        </div>
                      )}
                      <div><span className="muted">执行说明：</span><pre className="code-box" style={{ marginTop: 4 }}>{selectedNode.prompt}</pre></div>
                      {selSummary && <div><span className="muted">产出摘要：</span><div className="card" style={{ padding: 10, marginTop: 4 }}>{selSummary}</div></div>}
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
                )
              })()}
            </section>
          )}
        </div>
      )}

      {creating && <CreateMissionSheet onClose={() => setCreating(false)} onCreated={id => { if (id) setSelectedId(id); reload() }} />}
      {mission && editingNode && (
        <EditNodeSheet
          mission={mission}
          node={editingNode}
          onClose={() => setEditingNode(null)}
          onSaved={() => { void reload(); void detailPoll.reload() }}
        />
      )}
      {mission && overridingNode && (
        <OverrideNodeOutputSheet
          mission={mission}
          node={overridingNode}
          onClose={() => setOverridingNode(null)}
          onSaved={() => { void reload(); void detailPoll.reload() }}
        />
      )}
      {mission && insertingAfterKey !== null && (
        <InsertNodeSheet
          mission={mission}
          defaultAfterKey={insertingAfterKey}
          onClose={() => setInsertingAfterKey(null)}
          onInserted={newKey => {
            setSelectedNodeKey(newKey)
            void reload()
            void detailPoll.reload()
          }}
        />
      )}
    </div>
  )
}
