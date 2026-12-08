/**
 * ORCA 级实时执行全景 × Claude 桌面版交互体验 — 多引擎工作台（`#/workbench` & `#/workbench/<ticketId>`）。
 *
 * 核心特性：
 * - 完整用户对话时间线：实时 `user` 步进事件 + 历史工单 `prompt`/`inputs` 回填 + 本地 0ms 乐观消息上屏；
 * - ORCA 执行过程轨：将连续的思考、终端命令、文件读写/修改、检索、联网、子代理与目标验收自动归组，
 *   执行中/异常自动展开并流式透出 stdout/stderr，完成后自动折叠为单行分类统计摘要（支持点击「查看 Diff」）；
 * - Claude 桌面版宽幅正文 + 居中零弹窗直聊开局页 + 悬浮圆角多行输入舱（Enter 发送 / Shift+Enter 换行 / 输入法防误触）；
 * - 桌面端可折叠右侧检查器抽屉（默认收起释放阅读宽度，随时展开终端、Diff 审查、应用预览与会话轨迹），手机端全屏零横向溢出适配。
 */
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { API, get, post } from './api'
import { ago, money, usePoll } from './hooks'
import { Icon } from './icons'
import { TicketDiffReviewPanel } from './ticket-review'
import { Empty, Markdown, Sheet, bytes, toast, useAction, useMediaQuery } from './ui'
import { clock, secondsSince, useLive, useTick } from './useLive'
import { useSteps, type LiveToolOutput, type Step } from './useSteps'
import type { WorkbenchFleetItem, WorkbenchFleetResponse } from '../../src/shared/api-types.ts'

const ENGINE_META: Record<string, { label: string; short: string; color: string; hint: string }> = {
  'claude-code': { label: 'Claude Code', short: 'Claude', color: '#E08B5B', hint: '复杂架构、多文件开发与深度推理' },
  codex: { label: 'Codex', short: 'Codex', color: '#34C782', hint: '快速定点修复、单测补全与代码审查' },
  pi: { label: 'Pi 容器', short: 'Pi', color: '#6B9EFF', hint: '隔离容器沙箱，完整 MCP 与工具链' },
  opencode: { label: 'OpenCode', short: 'OpenCode', color: '#A78BFA', hint: '开源多模型 CLI 编程助手' },
  script: { label: '0 Token 脚本', short: '脚本', color: '#9B968D', hint: '零模型费用的确定性校验脚本' },
}

type ToolCategory = 'term' | 'read' | 'edit' | 'search' | 'web' | 'agent' | 'diff' | 'mcp' | 'other'

const TOOL_SPEC: Record<string, { label: string; cat: ToolCategory }> = {
  bash: { label: '执行命令', cat: 'term' },
  Bash: { label: '执行命令', cat: 'term' },
  read: { label: '读取文件', cat: 'read' },
  Read: { label: '读取文件', cat: 'read' },
  write: { label: '写入文件', cat: 'edit' },
  Write: { label: '写入文件', cat: 'edit' },
  edit: { label: '修改文件', cat: 'edit' },
  Edit: { label: '修改文件', cat: 'edit' },
  MultiEdit: { label: '批量修改', cat: 'edit' },
  file_change: { label: '文件变更', cat: 'diff' },
  Grep: { label: '内容检索', cat: 'search' },
  grep: { label: '内容检索', cat: 'search' },
  Glob: { label: '文件查找', cat: 'search' },
  glob: { label: '文件查找', cat: 'search' },
  find: { label: '文件查找', cat: 'search' },
  ls: { label: '目录浏览', cat: 'search' },
  subagent: { label: '协作子代理', cat: 'agent' },
  Agent: { label: '协作子代理', cat: 'agent' },
  Task: { label: '协作子代理', cat: 'agent' },
  web_search: { label: '联网检索', cat: 'web' },
  WebSearch: { label: '联网检索', cat: 'web' },
  web_fetch: { label: '网页读取', cat: 'web' },
  WebFetch: { label: '网页读取', cat: 'web' },
  mcp: { label: '外部工具', cat: 'mcp' },
}

const CAT_BADGE_NAME: Record<ToolCategory, string> = {
  read: '读',
  edit: '改',
  diff: '变更',
  term: '命令',
  search: '搜',
  web: '联网',
  agent: '子代理',
  mcp: 'MCP',
  other: '操作',
}

interface QuickTemplate {
  id: string
  badge: string
  title: string
  desc: string
  defaultRunner: string
  prompt: string
  scriptId?: string
}

const QUICK_TEMPLATES: QuickTemplate[] = [
  {
    id: 'coding',
    badge: '编程',
    title: '功能开发与验证',
    desc: '梳理代码、完成改动并跑通单测与类型检查',
    defaultRunner: 'claude-code',
    prompt: '请先阅读当前仓库结构与测试配置，明确改动范围后实现需求，完成后运行单元测试和类型检查，并汇总变更文件与验证结果。',
  },
  {
    id: 'fix',
    badge: '排障',
    title: '定位缺陷并定点修复',
    desc: '快速排查报错、补充边界单测与代码审查',
    defaultRunner: 'codex',
    prompt: '请定位当前问题根因，给出最小安全修复并补充单元测试验证通过，最后列出修改文件与验证输出。',
  },
  {
    id: 'plan',
    badge: '规划',
    title: '架构设计与方案拆解',
    desc: '输出模块划分、接口契约与分步实施路线',
    defaultRunner: 'claude-code',
    prompt: '请针对目标需求做深度方案规划：1) 梳理现状与约束；2) 给出架构与接口契约；3) 列出分步实施计划与验证标准。',
  },
  {
    id: 'office',
    badge: '办公 / 沙箱',
    title: '隔离容器执行与汇总',
    desc: '利用 Pi 隔离容器、浏览器与共享工具链跑通任务',
    defaultRunner: 'pi',
    prompt: '请整理指定资料或工作区文档，输出结构清晰的中文分析与行动清单报告（含核心结论、对比数据与待确认项）。',
  },
]

function engineMeta(runnerId?: string) {
  const key = runnerId || 'pi'
  return ENGINE_META[key] ?? { label: key, short: key, color: '#9B968D', hint: '已注册执行器' }
}

function classifyTool(name?: string): { label: string; cat: ToolCategory } {
  if (!name) return { label: '工具调用', cat: 'other' }
  const exact = TOOL_SPEC[name]
  if (exact) return exact
  if (name.startsWith('mcp:') || name.startsWith('mcp__')) return { label: name.replace(/^mcp[:_]+/, 'MCP · '), cat: 'mcp' }
  return { label: name, cat: 'other' }
}

function userModeLabel(mode?: string): string {
  switch (mode) {
    case 'initial': return '初始任务'
    case 'steer': return '实时改向'
    case 'follow_up': return '排队追问'
    case 'reply': return '追问'
    default: return mode || '指令'
  }
}

const normText = (s: string) => s.replace(/\s+/g, ' ').trim()

const copyToClipboard = (text: string, okMsg = '已复制') => {
  if (!navigator.clipboard?.writeText) {
    toast('当前浏览器不支持剪贴板写入', true)
    return
  }
  navigator.clipboard.writeText(text).then(() => toast(okMsg), () => toast('复制失败', true))
}

const syncTextareaHeight = (el: HTMLTextAreaElement | null) => {
  if (!el) return
  el.style.height = 'auto'
  el.style.height = `${Math.min(Math.max(el.scrollHeight, 44), 184)}px`
}

interface TerminalBufferRes {
  ticketId: string
  text: string
  updatedAt?: string
}

interface SessionTrajectoryRes {
  exists: boolean
  engine?: string
  sessionId?: string
  model?: string
  status?: string
  sessions?: number
  messages: Array<{
    role: string
    at?: string
    text?: string
    thinking?: string
    tool?: string
    model?: string
  }>
}

export interface TicketInputView {
  id: string
  kind: string
  at: string
  text?: string
  note?: string
  human?: boolean
}

export interface OptimisticUserMessage {
  id: string
  ticketId: string
  at: string
  tag: string
  text: string
}

export type ConversationBlock =
  | {
      type: 'user'
      id: string
      at: string
      tag: string
      text: string
      pending?: boolean
    }
  | {
      type: 'trace'
      id: string
      at: string
      steps: Step[]
      active: boolean
      hasError: boolean
      counts: Array<{ cat: ToolCategory; label: string; count: number }>
      totalMs: number
      liveThought?: string
      runnerId?: string
    }
  | {
      type: 'assistant'
      id: string
      at: string
      text: string
      runnerId?: string
      model?: string
      live?: boolean
    }

function parseTicketUserInput(inp: TicketInputView): { id: string; at: string; tag: string; text: string } | null {
  const raw = (inp.text || '').trim()
  if (!raw) return null
  if (inp.kind === 'trigger') return { id: inp.id, at: inp.at, tag: inp.human ? '追加追问' : '来源消息', text: raw }
  if (inp.kind === 'note') return { id: inp.id, at: inp.at, tag: '补充说明', text: raw }
  if (inp.kind !== 'text') return null
  let m = /^This ticket ended earlier \([^)]*\)\. A person reopened it[\s\S]*?\n\nInstruction:\s*([\s\S]+)$/.exec(raw)
  if (m) return { id: inp.id, at: inp.at, tag: '继续执行', text: m[1]!.trim() }
  m = /^A person switched the model for this ticket[\s\S]*?\n\nInstruction:\s*([\s\S]+)$/.exec(raw)
  if (m) return { id: inp.id, at: inp.at, tag: '切换模型', text: m[1]!.trim() }
  m = /^Your last turn stopped \([^)]*\)\. A person sent a new instruction[\s\S]*?\n\nInstruction:\s*([\s\S]+)$/.exec(raw)
  if (m) return { id: inp.id, at: inp.at, tag: '继续指示', text: m[1]!.trim() }
  m = /^A person sent a new instruction on this ticket:\s*([\s\S]+)$/.exec(raw)
  if (m) return { id: inp.id, at: inp.at, tag: '追加追问', text: m[1]!.trim() }
  return null
}

/**
 * 将混合的实时步进流、历史 prompt/inputs 与本地乐观发送项聚合成 Claude 桌面版对话时间线：
 * UserBubble -> ORCA ExecutionTraceCard（连续思考/工具/Diff/子代理/验收）-> AssistantBubble。
 */
export function buildConversationBlocks(params: {
  steps: Step[]
  prompt?: { text: string; at: string }
  inputs?: TicketInputView[]
  optimisticMsgs?: OptimisticUserMessage[]
  isRunning: boolean
  streamingThought?: string
  streamingText?: string
  fallbackRunnerId?: string
}): ConversationBlock[] {
  const {
    steps,
    prompt,
    inputs = [],
    optimisticMsgs = [],
    isRunning,
    streamingThought = '',
    streamingText = '',
    fallbackRunnerId,
  } = params

  // 收集 steps 中已经出现的 user 文本用于对齐旧工单 prompt / inputs，防止重复展示
  const stepUsersNorm = new Set(
    steps
      .filter(s => s.kind === 'user')
      .map(s => normText(s.detail || s.summary || ''))
      .filter(Boolean),
  )

  type TimelineNode =
    | { order: number; atMs: number; kind: 'user'; id: string; at: string; tag: string; text: string; pending?: boolean }
    | { order: number; atMs: number; kind: 'step'; step: Step }

  const nodes: TimelineNode[] = []
  let seqIdx = 0

  // 1. 历史兼容：若尚无初始任务步骤，按 prompt.at 补入初始 user 气泡
  const promptText = prompt?.text?.trim() || ''
  if (promptText && !stepUsersNorm.has(normText(promptText))) {
    stepUsersNorm.add(normText(promptText))
    nodes.push({
      order: seqIdx++,
      atMs: Date.parse(prompt!.at) || 0,
      kind: 'user',
      id: 'legacy-prompt',
      at: prompt!.at,
      tag: '初始任务',
      text: promptText,
    })
  }

  // 2. 历史兼容：回填 inputs 中尚未出现在 activity steps 里的追问/指令
  for (const rawInp of inputs) {
    const parsed = parseTicketUserInput(rawInp)
    if (!parsed) continue
    const norm = normText(parsed.text)
    if (!norm || stepUsersNorm.has(norm)) continue
    stepUsersNorm.add(norm)
    nodes.push({
      order: seqIdx++,
      atMs: Date.parse(parsed.at) || 0,
      kind: 'user',
      id: `legacy-inp-${parsed.id}`,
      at: parsed.at,
      tag: parsed.tag,
      text: parsed.text,
    })
  }

  // 3. 加入全部实时/持久化步骤
  for (const s of steps) {
    if (s.kind === 'user') {
      nodes.push({
        order: 10_000 + seqIdx++,
        atMs: Date.parse(s.at) || Date.now(),
        kind: 'user',
        id: `step-user-${s.id}`,
        at: s.at,
        tag: userModeLabel(s.tool),
        text: s.detail || s.summary,
      })
    } else {
      nodes.push({
        order: 10_000 + seqIdx++,
        atMs: Date.parse(s.at) || Date.now(),
        kind: 'step',
        step: s,
      })
    }
  }

  // 若同时混入历史节点（order < 10_000）与步进节点，按严格全序比较（时间戳 -> user 优先 -> 录入顺序），避免非传递排序拆断步骤组
  const hasLegacy = nodes.some(n => n.order < 10_000)
  if (hasLegacy) {
    nodes.sort((a, b) => {
      const diff = a.atMs - b.atMs
      if (diff !== 0) return diff
      if (a.kind !== b.kind) return a.kind === 'user' ? -1 : 1
      return a.order - b.order
    })
  }

  // 4. 追加本地尚未在 steps/inputs 落库的 0ms 乐观用户气泡
  for (const opt of optimisticMsgs) {
    const norm = normText(opt.text)
    if (!norm) continue
    const alreadySynced = nodes.some(n => n.kind === 'user' && normText(n.text) === norm)
    if (!alreadySynced) {
      nodes.push({
        order: 20_000 + seqIdx++,
        atMs: Date.parse(opt.at) || Date.now(),
        kind: 'user',
        id: opt.id,
        at: opt.at,
        tag: opt.tag,
        text: opt.text,
        pending: true,
      })
    }
  }

  // 5. 归组构建 ConversationBlock：把连续执行步骤折叠成一个 ORCA ExecutionTraceCard
  const blocks: ConversationBlock[] = []
  let pendingTrace: Step[] = []

  const flushTrace = (attachLiveThought?: string) => {
    if (pendingTrace.length === 0 && !attachLiveThought) return
    const first = pendingTrace[0]
    const catCount = new Map<ToolCategory, number>()
    let totalMs = 0
    let hasError = false
    let hasRunning = false
    for (const st of pendingTrace) {
      if (st.status === 'error') hasError = true
      if (st.status === 'running') hasRunning = true
      if (typeof st.ms === 'number' && Number.isFinite(st.ms)) totalMs += st.ms
      if (st.kind === 'tool') {
        const { cat } = classifyTool(st.tool)
        catCount.set(cat, (catCount.get(cat) ?? 0) + 1)
      }
    }
    const counts = [...catCount.entries()].map(([cat, count]) => ({
      cat,
      label: CAT_BADGE_NAME[cat],
      count,
    }))
    const traceActive = hasRunning || Boolean(attachLiveThought)
    blocks.push({
      type: 'trace',
      id: first ? `trace-${first.id}` : 'trace-live-only',
      at: first?.at ?? new Date().toISOString(),
      steps: pendingTrace,
      active: traceActive,
      hasError,
      counts,
      totalMs,
      ...(attachLiveThought ? { liveThought: attachLiveThought } : {}),
      runnerId: first?.runnerId ?? fallbackRunnerId,
    })
    pendingTrace = []
  }

  for (const node of nodes) {
    if (node.kind === 'user') {
      flushTrace()
      blocks.push({
        type: 'user',
        id: node.id,
        at: node.at,
        tag: node.tag,
        text: node.text,
        ...(node.pending ? { pending: true } : {}),
      })
      continue
    }
    const st = node.step
    if (st.kind === 'say') {
      flushTrace()
      blocks.push({
        type: 'assistant',
        id: `say-${st.id}-${st.seq}`,
        at: st.at,
        text: st.detail || st.summary,
        runnerId: st.runnerId ?? fallbackRunnerId,
        model: st.model,
      })
      continue
    }
    pendingTrace.push(st)
  }

  // 处理尾部尚未结束的实时思考流与实时回复流
  if (pendingTrace.length > 0 || (isRunning && streamingThought)) {
    flushTrace(isRunning && streamingThought ? streamingThought : undefined)
  }
  if (isRunning && streamingText) {
    blocks.push({
      type: 'assistant',
      id: 'assistant-streaming',
      at: new Date().toISOString(),
      text: streamingText,
      runnerId: fallbackRunnerId,
      live: true,
    })
  }

  return blocks
}

function StepRow({
  step,
  liveToolOutput,
  isRunning,
  onOpenDiff,
}: {
  step: Step
  liveToolOutput: LiveToolOutput | null
  isRunning: boolean
  onOpenDiff?: () => void
}) {
  const [open, setOpen] = useState(step.status === 'running' || step.status === 'error')

  useEffect(() => {
    if (step.status === 'running' || step.status === 'error') setOpen(true)
  }, [step.status])

  if (step.kind === 'think') {
    return (
      <details className="wb-tstep wb-tstep--think">
        <summary>
          <span className="wb-tdot is-think" />
          <span className="wb-tcat">思考</span>
          <span className="wb-tsumm">{step.summary}</span>
          <time className="mono">{new Date(step.at).toLocaleTimeString()}</time>
        </summary>
        <div className="wb-tthink__body">{step.detail || step.summary}</div>
      </details>
    )
  }

  if (step.kind === 'turn' || step.kind === 'goal') {
    return (
      <div className="wb-tstep wb-tstep--note" data-kind={step.kind} data-st={step.status}>
        <span className="wb-tdot" data-kind={step.kind} data-st={step.status} />
        <span className="wb-tcat">{step.kind === 'goal' ? '目标验收' : '调度'}</span>
        <span className="wb-tsumm">{step.summary}</span>
        {step.detail && step.detail !== step.summary && (
          <details className="wb-tnote__detail">
            <summary>依据</summary>
            <pre>{step.detail}</pre>
          </details>
        )}
        <time className="mono">{new Date(step.at).toLocaleTimeString()}</time>
      </div>
    )
  }

  const { label, cat } = classifyTool(step.tool)
  const showLive = isRunning && step.status === 'running' && liveToolOutput && (!step.tool || !liveToolOutput.tool || liveToolOutput.tool === step.tool)
  const outputBody = showLive ? (liveToolOutput?.text || step.detail) : step.detail
  const hasDiffAction = (cat === 'edit' || cat === 'diff') && Boolean(onOpenDiff)

  return (
    <div className="wb-tstep wb-tstep--tool" data-st={step.status} data-cat={cat}>
      <div className="wb-trow">
        <button type="button" className="wb-trow__btn" onClick={() => setOpen(v => !v)} aria-expanded={open}>
          <i className="wb-tooldot" data-st={step.status} />
          <span className="wb-tbadge" data-cat={cat}>{label}</span>
          <span className="wb-toolsumm mono">{step.summary || '…'}</span>
          <span className="wb-toolmeta mono">
            {step.status === 'running' ? '执行中' : step.status === 'error' ? '失败' : step.ms ? `${(step.ms / 1000).toFixed(1)}s` : ''}
          </span>
        </button>
        {hasDiffAction && (
          <button type="button" className="wb-difflink" onClick={onOpenDiff}>
            查看 Diff
          </button>
        )}
      </div>
      {!!step.agents?.length && (
        <div className="wb-subagents">
          {step.agents.map((a, idx) => (
            <span key={idx} className="wb-subagent" data-st={a.state}>
              {a.name || a.role}
              {a.model && <small> · {a.model}</small>}
              <i>{a.state === 'running' ? '运行中' : a.state === 'done' ? '完成' : a.state === 'failed' ? '失败' : a.state}</i>
            </span>
          ))}
        </div>
      )}
      {open && outputBody && (
        <pre className="wb-toolout">{outputBody}</pre>
      )}
    </div>
  )
}

function ExecutionTraceCard({
  block,
  liveToolOutput,
  isTicketRunning,
  onOpenDiff,
}: {
  block: Extract<ConversationBlock, { type: 'trace' }>
  liveToolOutput: LiveToolOutput | null
  isTicketRunning: boolean
  onOpenDiff: () => void
}) {
  // 用户手动折叠/展开记忆；未手工切换时，正在运行或包含报错的步骤自动展开，完成后自动收起保持阅读清爽
  const [userExpanded, setUserExpanded] = useState<boolean | null>(null)
  const autoOpen = block.active || block.hasError
  const expanded = userExpanded !== null ? userExpanded : autoOpen

  const lastStep = block.steps[block.steps.length - 1]
  const headline = block.liveThought
    ? '正在实时思考…'
    : block.active
      ? (lastStep ? `${classifyTool(lastStep.tool).label} · ${lastStep.summary}` : '引擎执行中…')
      : block.hasError
        ? `执行过程（含错误，共 ${block.steps.length} 步）`
        : `已完成 ${block.steps.length} 步执行过程`

  const statsText = block.counts.map(c => `${c.label} ${c.count}`).join(' · ')
  const durText = block.totalMs > 0 ? `${(block.totalMs / 1000).toFixed(1)}s` : ''

  return (
    <section className={`wb-trace${block.active ? ' is-active' : ''}${block.hasError ? ' is-error' : ''}`} aria-label="AI 执行过程">
      <button
        type="button"
        className="wb-trace__head"
        aria-expanded={expanded}
        onClick={() => setUserExpanded(!expanded)}
      >
        {block.active
          ? <i className="wb-pulse" />
          : <i className="wb-trace__dot" data-err={block.hasError} />}
        <span className="wb-trace__title">{headline}</span>
        {statsText && <span className="wb-trace__stats mono">{statsText}</span>}
        {durText && <span className="wb-trace__dur mono">{durText}</span>}
        <span className="wb-trace__chev">{expanded ? '收起 ▴' : '展开 ▾'}</span>
      </button>
      {expanded && (
        <div className="wb-trace__body">
          {block.steps.map(st => (
            <StepRow
              key={`${st.id}-${st.seq}`}
              step={st}
              liveToolOutput={liveToolOutput}
              isRunning={isTicketRunning}
              onOpenDiff={onOpenDiff}
            />
          ))}
          {block.liveThought && (
            <div className="wb-think is-live">
              <div className="wb-think__livehead"><i className="wb-pulse" />实时思考中…</div>
              <div className="wb-think__body">{block.liveThought}</div>
            </div>
          )}
        </div>
      )}
    </section>
  )
}

export function WorkbenchPage({ ticketId }: { ticketId?: string }) {
  const isMobile = useMediaQuery('(max-width: 959px)')
  const { board, skew, live: boardLive } = useLive()
  useTick()

  const fleetPoll = usePoll<WorkbenchFleetResponse>('api/workbench/fleet', 4000)
  const [engineFilter, setEngineFilter] = useState<string>('all')
  const [fleetQuery, setFleetQuery] = useState('')
  const [selectedId, setSelectedId] = useState<string>(ticketId || '')
  const [composingNew, setComposingNew] = useState<boolean>(false)
  const [inspectorOpen, setInspectorOpen] = useState<boolean>(() => {
    try { return localStorage.getItem('sa_wb_inspector') === '1' } catch { return false }
  })
  const [inspectorTab, setInspectorTab] = useState<'terminal' | 'diff' | 'preview' | 'session'>('terminal')
  const [mobilePane, setMobilePane] = useState<'stream' | 'terminal' | 'diff' | 'preview' | 'session'>('stream')
  const [fleetSheetOpen, setFleetSheetOpen] = useState(false)

  // Modal states
  const [compareOpen, setCompareOpen] = useState(false)
  const [handoffOpen, setHandoffOpen] = useState(false)

  // Claude 桌面版新对话直聊草稿状态（零弹窗直接发起任务）
  const modelsPoll = usePoll<any>('api/models', 60000)
  const projectsPoll = usePoll<any>('api/projects', 60000)
  const runnersPoll = usePoll<{ scripts?: { id: string; description: string }[] }>('api/runners', 60000)
  const [newRunnerId, setNewRunnerId] = useState('claude-code')
  const [newScriptId, setNewScriptId] = useState('workspace-manifest')
  const [newProjectId, setNewProjectId] = useState('')
  const [newProjectMode, setNewProjectMode] = useState<'worktree' | 'copy' | 'direct'>('worktree')
  const [newModel, setNewModel] = useState('')
  const [newPrompt, setNewPrompt] = useState('')
  const newTextareaRef = useRef<HTMLTextAreaElement>(null)

  // 乐观用户消息（发送后 0ms 展示气泡，待服务端步进返回相同原文后自动去重）
  const [optimisticMsgs, setOptimisticMsgs] = useState<OptimisticUserMessage[]>([])

  useEffect(() => {
    try { localStorage.setItem('sa_wb_inspector', inspectorOpen ? '1' : '0') } catch { /* ignore */ }
  }, [inspectorOpen])

  // Sync URL prop -> selection
  useEffect(() => {
    if (ticketId) {
      setSelectedId(ticketId)
      setComposingNew(false)
    }
  }, [ticketId])

  // 节流同步舰队状态
  const boardAt = board?.now
  const lastFleetSyncRef = useRef(0)
  useEffect(() => {
    if (!boardAt) return
    const nowMs = Date.now()
    if (nowMs - lastFleetSyncRef.current < 1500) return
    lastFleetSyncRef.current = nowMs
    fleetPoll.reload()
  }, [boardAt, fleetPoll.reload])

  const allItems = fleetPoll.d?.items ?? []
  const filteredItems = useMemo(() => {
    const q = fleetQuery.trim().toLowerCase()
    return allItems.filter(i => {
      if (engineFilter !== 'all' && i.runnerId !== engineFilter) return false
      if (q && !i.title.toLowerCase().includes(q) && !i.ticketId.toLowerCase().includes(q) && !(i.projectName || '').toLowerCase().includes(q)) {
        return false
      }
      return true
    })
  }, [allItems, engineFilter, fleetQuery])

  const activeId = useMemo(() => {
    if (composingNew) return ''
    if (selectedId && allItems.some(i => i.ticketId === selectedId)) return selectedId
    if (ticketId) return ticketId
    const firstRun = filteredItems.find(i => i.status === 'open' && !i.needsPerson)
    if (firstRun) return firstRun.ticketId
    return filteredItems[0]?.ticketId ?? allItems[0]?.ticketId ?? ''
  }, [composingNew, selectedId, ticketId, allItems, filteredItems])

  const activeItem: WorkbenchFleetItem | undefined = useMemo(
    () => allItems.find(i => i.ticketId === activeId),
    [allItems, activeId],
  )

  const pickTicket = (id: string) => {
    setComposingNew(false)
    setSelectedId(id)
    setFleetSheetOpen(false)
    setMobilePane('stream')
    const targetHash = `#/workbench/${encodeURIComponent(id)}`
    if (location.hash !== targetHash) location.hash = targetHash
  }

  const startNewChat = (presetRunner?: string) => {
    setComposingNew(true)
    setSelectedId('')
    setFleetSheetOpen(false)
    setMobilePane('stream')
    if (presetRunner) setNewRunnerId(presetRunner)
    if (location.hash !== '#/workbench') location.hash = '#/workbench'
    setTimeout(() => newTextareaRef.current?.focus(), 40)
  }

  const openInspectorTab = (tab: 'terminal' | 'diff' | 'preview' | 'session') => {
    if (isMobile) {
      setMobilePane(tab)
      return
    }
    setInspectorTab(tab)
    setInspectorOpen(true)
  }

  // Active ticket live streams + details
  const { steps, live: stepLive, streamingThought, streamingText, liveToolOutput, liveUsage } = useSteps(activeId)
  const ticketPoll = usePoll<any>(activeId ? `api/tickets/${encodeURIComponent(activeId)}` : '', 6000)
  const isActiveRunning = Boolean(activeItem && activeItem.status === 'open' && !activeItem.needsPerson)
  const termPoll = usePoll<TerminalBufferRes>(
    activeId ? `api/tickets/${encodeURIComponent(activeId)}/terminal` : '',
    isActiveRunning ? 2500 : 12000,
  )
  const sessPoll = usePoll<SessionTrajectoryRes>(
    activeId ? `api/tickets/${encodeURIComponent(activeId)}/session?limit=50&tools=1` : '',
    isActiveRunning ? 6000 : 20000,
  )

  const timelineEndRef = useRef<HTMLDivElement>(null)
  const streamScrollRef = useRef<HTMLDivElement>(null)
  const [autoScroll, setAutoScroll] = useState(true)

  const activeOptimistics = useMemo(
    () => optimisticMsgs.filter(m => m.ticketId === activeId),
    [optimisticMsgs, activeId],
  )

  const detail = ticketPoll.d
  const conversationBlocks = useMemo(
    () => buildConversationBlocks({
      steps,
      prompt: detail?.prompt,
      inputs: detail?.inputs,
      optimisticMsgs: activeOptimistics,
      isRunning: isActiveRunning,
      streamingThought,
      streamingText,
      fallbackRunnerId: activeItem?.runnerId ?? detail?.runnerId ?? sessPoll.d?.engine,
    }),
    [steps, detail?.prompt, detail?.inputs, activeOptimistics, isActiveRunning, streamingThought, streamingText, activeItem?.runnerId, detail?.runnerId, sessPoll.d?.engine],
  )

  // 当 steps / detail.inputs 已落库同步后清理对应的本地乐观消息，避免内存累积
  useEffect(() => {
    if (!activeId || activeOptimistics.length === 0) return
    const syncedNorms = new Set<string>()
    for (const s of steps) {
      if (s.kind === 'user') syncedNorms.add(normText(s.detail || s.summary || ''))
    }
    if (detail?.prompt?.text) syncedNorms.add(normText(detail.prompt.text))
    for (const inp of detail?.inputs ?? []) {
      const p = parseTicketUserInput(inp)
      if (p) syncedNorms.add(normText(p.text))
    }
    const remaining = optimisticMsgs.filter(m => m.ticketId !== activeId || !syncedNorms.has(normText(m.text)))
    if (remaining.length !== optimisticMsgs.length) setOptimisticMsgs(remaining)
  }, [activeId, activeOptimistics.length, optimisticMsgs, steps, detail?.prompt?.text, detail?.inputs])

  useEffect(() => {
    if (autoScroll && timelineEndRef.current) {
      timelineEndRef.current.scrollIntoView?.({ behavior: 'smooth', block: 'end' })
    }
  }, [conversationBlocks.length, streamingText, streamingThought, autoScroll])

  // Composer (Steer / Follow-up)
  const [steerText, setSteerText] = useState('')
  const [steerMode, setSteerMode] = useState<'steer' | 'follow_up'>('steer')
  const steerTextareaRef = useRef<HTMLTextAreaElement>(null)
  const { busy, run } = useAction()

  const sendSteer = () => {
    const clean = steerText.trim()
    if (!activeId || !clean || busy) return
    const tag = isActiveRunning ? (steerMode === 'steer' ? '实时改向' : '排队追问') : '追加追问'
    const optId = `opt_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
    setOptimisticMsgs(prev => [...prev, { id: optId, ticketId: activeId, at: new Date().toISOString(), tag, text: clean }])
    setSteerText('')
    if (steerTextareaRef.current) steerTextareaRef.current.style.height = '44px'
    setAutoScroll(true)

    void run(async () => {
      try {
        await post(`api/workbench/tickets/${encodeURIComponent(activeId)}/steer`, {
          text: clean,
          mode: steerMode,
        })
        fleetPoll.reload()
        ticketPoll.reload()
      } catch (err) {
        setOptimisticMsgs(prev => prev.filter(m => m.id !== optId))
        setSteerText(clean)
        throw err
      }
    }, isActiveRunning ? (steerMode === 'steer' ? '已发送实时改向指令' : '已加入排队指令') : '已发送续跑指令')
  }

  // 直接从 Claude 桌面版新对话画布发起新任务
  const submitNewChat = () => {
    const clean = newPrompt.trim()
    if (!clean || busy) return
    void run(async () => {
      const r = await post('api/tickets', {
        text: clean,
        ...(newModel ? { model: newModel } : {}),
        ...(newProjectId ? { projectId: newProjectId, projectMode: newProjectMode } : {}),
        ...(newRunnerId && newRunnerId !== 'pi' ? { runnerId: newRunnerId } : {}),
        ...(newRunnerId === 'script' ? { scriptId: newScriptId } : {}),
      })
      const createdId: string = r?.ticketId ?? r?.id ?? ''
      setNewPrompt('')
      if (newTextareaRef.current) newTextareaRef.current.style.height = '44px'
      if (createdId) {
        setOptimisticMsgs(prev => [...prev, {
          id: `opt_init_${Date.now()}`,
          ticketId: createdId,
          at: new Date().toISOString(),
          tag: '初始任务',
          text: clean,
        }])
        pickTicket(createdId)
      } else {
        setComposingNew(false)
      }
      fleetPoll.reload()
    }, '任务已派发至执行引擎')
  }

  const onComposerKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>, onSend: () => void) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      onSend()
    }
  }

  // Preview + Design Mode feedback state
  const previews: Array<{ port: number; title: string; url: string; active: boolean }> = detail?.previews ?? []
  const [previewIdx, setPreviewIdx] = useState(0)
  const currentPreview = previews[previewIdx] ?? previews[0]
  const [designSelector, setDesignSelector] = useState('')
  const [designFeedback, setDesignFeedback] = useState('')

  const sendDesignFeedback = () => {
    if (!activeId || !designSelector.trim() || !designFeedback.trim()) return
    void run(async () => {
      await post('api/workbench/design-feedback', {
        ticketId: activeId,
        ...(currentPreview?.url ? { url: currentPreview.url } : {}),
        selector: designSelector.trim(),
        feedback: designFeedback.trim(),
      })
      setDesignFeedback('')
      fleetPoll.reload()
      ticketPoll.reload()
    }, '已将界面设计批注传回执行引擎')
  }

  // Running counts per engine for filter chips
  const engineCounts = useMemo(() => {
    const counts = new Map<string, { total: number; running: number }>()
    for (const item of allItems) {
      const prev = counts.get(item.runnerId) ?? { total: 0, running: 0 }
      prev.total += 1
      if (item.status === 'open' && !item.needsPerson) prev.running += 1
      counts.set(item.runnerId, prev)
    }
    return counts
  }, [allItems])

  const grouped = useMemo(() => {
    const running = filteredItems.filter(i => i.status === 'open' && !i.needsPerson)
    const waiting = filteredItems.filter(i => i.status === 'open' && i.needsPerson)
    const ended = filteredItems.filter(i => i.status === 'ended')
    return { running, waiting, ended }
  }, [filteredItems])

  const deliverables: Array<{ path: string; size?: number; kind?: string }> = detail?.deliverables ?? []
  const curRunner = engineMeta(activeItem?.runnerId ?? sessPoll.d?.engine)
  const curSessionId = activeItem?.externalSessionId || sessPoll.d?.sessionId

  const availableRunners = useMemo(() => {
    const list = fleetPoll.d?.runners ?? []
    if (list.length > 0) return list
    return Object.entries(ENGINE_META).map(([id, m]) => ({
      id,
      name: m.label,
      kind: id === 'script' ? 'script' : 'agent',
      available: true,
    }))
  }, [fleetPoll.d?.runners])

  const readyProjects = (projectsPoll.d?.items ?? []).filter((p: any) => p.status === 'ready')

  const mergedTerminalText = useMemo(() => {
    const base = termPoll.d?.text ?? ''
    if (!isActiveRunning || !liveToolOutput?.text) return base
    if (base.endsWith(liveToolOutput.text)) return base
    return `${base}${base && !base.endsWith('\n') ? '\n' : ''}${liveToolOutput.text}`
  }, [termPoll.d?.text, isActiveRunning, liveToolOutput?.text])

  const FleetList = (
    <div className="wb-fleet__list">
      {grouped.waiting.length > 0 && (
        <div className="wb-group">
          <div className="wb-group__label">等你拍板 ({grouped.waiting.length})</div>
          {grouped.waiting.map(item => (
            <FleetCard key={item.ticketId} item={item} selected={!composingNew && item.ticketId === activeId} skew={skew} onSelect={() => pickTicket(item.ticketId)} />
          ))}
        </div>
      )}
      {grouped.running.length > 0 && (
        <div className="wb-group">
          <div className="wb-group__label">实时运行中 ({grouped.running.length})</div>
          {grouped.running.map(item => (
            <FleetCard key={item.ticketId} item={item} selected={!composingNew && item.ticketId === activeId} skew={skew} onSelect={() => pickTicket(item.ticketId)} />
          ))}
        </div>
      )}
      {grouped.ended.length > 0 && (
        <div className="wb-group">
          <div className="wb-group__label">最近结束 ({grouped.ended.length})</div>
          {grouped.ended.map(item => (
            <FleetCard key={item.ticketId} item={item} selected={!composingNew && item.ticketId === activeId} skew={skew} onSelect={() => pickTicket(item.ticketId)} />
          ))}
        </div>
      )}
      {filteredItems.length === 0 && (
        <Empty>{fleetQuery ? '没有找到匹配的会话。' : '暂无会话记录，可直接输入需求开聊。'}</Empty>
      )}
    </div>
  )

  const filterEngineIds = useMemo(() => {
    const ids = ['all', 'claude-code', 'codex', 'pi', 'opencode', 'script']
    const known = new Set(ids)
    for (const r of fleetPoll.d?.runners ?? []) {
      if (r.id && !known.has(r.id)) { ids.push(r.id); known.add(r.id) }
    }
    for (const item of allItems) {
      if (item.runnerId && !known.has(item.runnerId)) { ids.push(item.runnerId); known.add(item.runnerId) }
    }
    return ids
  }, [fleetPoll.d?.runners, allItems])

  const engineFilterChips = (
    <div className="wb-filters" role="tablist" aria-label="按执行引擎筛选">
      {filterEngineIds.map(fid => {
        const label = fid === 'all' ? '全部' : engineMeta(fid).short
        const stat = fid === 'all'
          ? { total: allItems.length, running: allItems.filter(i => i.status === 'open' && !i.needsPerson).length }
          : (engineCounts.get(fid) ?? { total: 0, running: 0 })
        return (
          <button
            key={fid}
            type="button"
            role="tab"
            aria-pressed={engineFilter === fid}
            className="wb-pill"
            onClick={() => setEngineFilter(fid)}
          >
            {fid !== 'all' && <i className="wb-pill__dot" style={{ background: engineMeta(fid).color }} />}
            <span>{label}</span>
            <small className="mono">{stat.running > 0 ? `${stat.running}跑` : stat.total}</small>
          </button>
        )
      })}
    </div>
  )

  /* ---------- 中央主工作区：Claude 桌面版新对话直聊 OR 活跃会话实时流 ---------- */
  const NewConversationCanvas = (
    <section className="wb-stream wb-newchat" aria-label="新多引擎对话">
      <div className="wb-newchat__inner">
        <div className="wb-newchat__hero">
          <div className="wb-newchat__engines">
            {availableRunners.map(r => {
              const em = engineMeta(r.id)
              return (
                <button
                  key={r.id}
                  type="button"
                  className="wb-engselect"
                  aria-pressed={newRunnerId === r.id}
                  style={{ ['--eng' as any]: em.color }}
                  onClick={() => setNewRunnerId(r.id)}
                  title={em.hint}
                >
                  <i className="wb-engselect__dot" />
                  <span>{em.label}</span>
                  {!r.available && <small>未装</small>}
                </button>
              )
            })}
          </div>
          <h1>今天让哪个 AI 引擎协同开工？</h1>
          <p className="meta">
            像使用 Claude 桌面版一样直接对话；完整保留你的发言记录，实时呈现 ORCA 思考、命令、Diff 与终端细节。
          </p>
        </div>

        <div className="dir-box wb-newbox">
          <textarea
            ref={newTextareaRef}
            value={newPrompt}
            onChange={e => { setNewPrompt(e.target.value); syncTextareaHeight(e.target) }}
            onKeyDown={e => onComposerKeyDown(e, submitNewChat)}
            placeholder={`向 ${engineMeta(newRunnerId).label} 发送任务或追问…（Enter 发送，Shift+Enter 换行）`}
            rows={2}
          />
          <div className="wb-newbox__bar">
            <div className="wb-newbox__ctrls">
              {newRunnerId === 'script' ? (
                <select value={newScriptId} onChange={e => setNewScriptId(e.target.value)} aria-label="脚本动作">
                  {(runnersPoll.d?.scripts?.length
                    ? runnersPoll.d.scripts
                    : [
                        { id: 'workspace-manifest', description: '工作区文件指纹清单' },
                        { id: 'sales-report-check', description: '销售周报 CSV 口径核对' },
                      ]
                  ).map(sc => (
                    <option key={sc.id} value={sc.id}>{sc.description}</option>
                  ))}
                </select>
              ) : (
                <select value={newModel} onChange={e => setNewModel(e.target.value)} aria-label="覆盖模型">
                  <option value="">默认模型</option>
                  {(modelsPoll.d?.items ?? []).map((m: any) => (
                    <option key={m.ref} value={m.ref}>{m.label}（{m.providerName}）</option>
                  ))}
                </select>
              )}
              <select value={newProjectId} onChange={e => setNewProjectId(e.target.value)} aria-label="关联项目">
                <option value="">独立空白工作区</option>
                {readyProjects.map((p: any) => (
                  <option key={p.id} value={p.id}>📁 {p.name}</option>
                ))}
              </select>
              {newProjectId && (
                <select value={newProjectMode} onChange={e => setNewProjectMode(e.target.value as any)} aria-label="工作区隔离模式">
                  <option value="worktree">Worktree 分支</option>
                  <option value="copy">独立副本</option>
                  <option value="direct">直改原件</option>
                </select>
              )}
            </div>
            <button
              type="button"
              className="wb-sendcircle"
              disabled={busy || !newPrompt.trim()}
              aria-label="发送任务"
              onClick={submitNewChat}
            >
              <Icon name="arrowUp" size={18} />
            </button>
          </div>
        </div>

        <div className="wb-starters">
          {QUICK_TEMPLATES.map(t => (
            <button
              key={t.id}
              type="button"
              className="wb-starter"
              onClick={() => {
                setNewRunnerId(t.defaultRunner)
                if (t.scriptId) setNewScriptId(t.scriptId)
                setNewPrompt(t.prompt)
                setTimeout(() => {
                  syncTextareaHeight(newTextareaRef.current)
                  newTextareaRef.current?.focus()
                }, 0)
              }}
            >
              <div className="wb-starter__top">
                <span className="wb-starter__badge">{t.badge}</span>
                <span className="wb-engbadge is-xs" style={{ ['--eng' as any]: engineMeta(t.defaultRunner).color }}>
                  {engineMeta(t.defaultRunner).short}
                </span>
              </div>
              <b>{t.title}</b>
              <small>{t.desc}</small>
            </button>
          ))}
        </div>
      </div>
    </section>
  )

  const StreamPane = composingNew || !activeId ? NewConversationCanvas : (
    <section className="wb-stream" aria-label="对话与实时执行流">
      {/* ORCA 顶部 Execution HUD */}
      <header className="wb-hud">
        <div className="wb-hud__top">
          <div className="wb-hud__titlewrap">
            <span className="wb-engbadge" style={{ ['--eng' as any]: curRunner.color }}>
              {isActiveRunning && <i className="wb-pulse" />}
              {curRunner.label}
            </span>
            <h2>{activeItem?.title || detail?.title || (ticketPoll.err ? '工单不存在或无法读取' : '加载中…')}</h2>
          </div>
          <div className="wb-hud__actions">
            <button type="button" className="ghost small" onClick={() => setHandoffOpen(true)}>换引擎</button>
            {isActiveRunning && (
              <button
                type="button"
                className="ghost small danger"
                disabled={busy}
                onClick={() => run(() => post(`api/tickets/${encodeURIComponent(activeId)}/stop`, { reason: '工作台人工停止' }), '已停止', fleetPoll.reload)}
              >
                停止
              </button>
            )}
            {!isMobile && (
              <button
                type="button"
                className={`ghost small wb-insptoggle${inspectorOpen ? ' is-open' : ''}`}
                onClick={() => setInspectorOpen(v => !v)}
                aria-pressed={inspectorOpen}
                title="展开或收起右侧 ORCA 检查器（终端 / Diff / 预览 / 产物）"
              >
                <Icon name="panelRight" size={15} />
                <span>检查器</span>
              </button>
            )}
            <a className="ghost small" href={`#/tickets/${encodeURIComponent(activeId)}`}>详情</a>
          </div>
        </div>
        <div className="wb-hud__chips">
          <span className="wb-chip" data-tone={isActiveRunning ? 'run' : activeItem?.needsPerson ? 'need' : undefined}>
            {isActiveRunning
              ? `运行中 ${clock(activeItem?.startedAt || activeItem?.updatedAt, skew)}`
              : activeItem?.needsPerson
                ? '等你拍板'
                : (activeItem?.outcome === 'completed' ? '已完成' : activeItem?.stageLabel || '已结束')}
          </span>
          {(activeItem?.projectName || detail?.project?.name) && (
            <button type="button" className="wb-chip" onClick={() => openInspectorTab('diff')}>
              📁 {activeItem?.projectName || detail?.project?.name}{activeItem?.projectMode ? ` · ${activeItem.projectMode}` : ''}
            </button>
          )}
          {activeItem?.diffStats && activeItem.diffStats.files > 0 && (
            <button type="button" className="wb-chip is-diff" onClick={() => openInspectorTab('diff')}>
              <span className="mono">+{activeItem.diffStats.added} -{activeItem.diffStats.removed}</span> · {activeItem.diffStats.files}文件
            </button>
          )}
          {(activeItem?.model || liveUsage?.model || detail?.model?.label) && (
            <span className="wb-chip">{activeItem?.model || liveUsage?.model || detail?.model?.label}</span>
          )}
          {liveUsage && (
            <span className="wb-chip mono">
              in {liveUsage.inputTokens ?? 0} / hit {liveUsage.cachedTokens ?? 0} / out {liveUsage.outputTokens ?? 0}
            </span>
          )}
          {curSessionId && (
            <button
              type="button"
              className="wb-chip mono"
              title="点击复制外部引擎会话 ID"
              onClick={() => copyToClipboard(curSessionId, '已复制会话 ID')}
            >
              {curSessionId.slice(0, 10)}…
            </button>
          )}
          <span className="wb-chip mono">{money(activeItem?.costUsd ?? detail?.usage?.totalUsd ?? 0)}</span>
        </div>
      </header>

      {detail?.attention?.question && (
        <div className="wb-attention">
          <b>正在等待你回复确认：</b>
          <span>{detail.attention.question}</span>
        </div>
      )}

      {/* Claude 桌面版居中宽幅对话流 */}
      <div className="wb-feedwrap">
        <div
          ref={streamScrollRef}
          className="wb-feed"
          onScroll={e => {
            const el = e.currentTarget
            const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 90
            if (autoScroll !== nearBottom) setAutoScroll(nearBottom)
          }}
        >
          <div className="wb-feed__inner">
            {conversationBlocks.length === 0 && (
              <Empty>
                {isActiveRunning
                  ? `${curRunner.label} 已接单，正在建立工作区上下文并输出第一步…`
                  : '暂无对话与执行轨迹。你可以在下方直接发指令继续工作。'}
              </Empty>
            )}
            {conversationBlocks.map(block => {
              if (block.type === 'user') {
                return (
                  <article key={block.id} className={`wb-turn is-user${block.pending ? ' is-pending' : ''}`}>
                    <div className="wb-userbubble">{block.text}</div>
                    <div className="wb-turn__meta">
                      <span className="wb-tag">{block.tag}</span>
                      <time className="mono">{new Date(block.at).toLocaleTimeString()}</time>
                      <button type="button" className="wb-copybtn" onClick={() => copyToClipboard(block.text, '已复制我的发言')}>
                        <Icon name="copy" size={12} /> 复制
                      </button>
                    </div>
                  </article>
                )
              }
              if (block.type === 'trace') {
                return (
                  <ExecutionTraceCard
                    key={block.id}
                    block={block}
                    liveToolOutput={liveToolOutput}
                    isTicketRunning={isActiveRunning}
                    onOpenDiff={() => openInspectorTab('diff')}
                  />
                )
              }
              const meta = engineMeta(block.runnerId)
              return (
                <article key={block.id} className={`wb-turn is-ai${block.live ? ' is-live' : ''}`}>
                  <div className="wb-aihead">
                    <span className="wb-aidot" style={{ background: meta.color }} />
                    <b>{meta.label}</b>
                    {block.model && <span className="wb-chip">{block.model}</span>}
                    {block.live ? (
                      <span className="wb-livechip"><i className="wb-pulse" />实时回复中</span>
                    ) : (
                      <time className="mono">{new Date(block.at).toLocaleTimeString()}</time>
                    )}
                    {!block.live && (
                      <button type="button" className="wb-copybtn" onClick={() => copyToClipboard(block.text, '已复制 AI 回复')}>
                        <Icon name="copy" size={12} /> 复制
                      </button>
                    )}
                  </div>
                  <div className="wb-assistant">
                    <Markdown text={block.text} />
                    {block.live && <span className="dir-stream__cursor" aria-hidden="true" />}
                  </div>
                </article>
              )
            })}
            <div ref={timelineEndRef} />
          </div>
        </div>
        {!autoScroll && (
          <button
            type="button"
            className="dir-jump"
            onClick={() => {
              setAutoScroll(true)
              timelineEndRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'end' })
            }}
          >
            回到底部 ↓
          </button>
        )}
      </div>

      {/* Claude 桌面版底部悬浮输入舱 */}
      <footer className="wb-dock">
        <div className="wb-dock__inner">
          <div className="wb-dock__top">
            {isActiveRunning ? (
              <div className="wb-modeseg" role="group" aria-label="指令投递方式">
                <button
                  type="button"
                  className="wb-modebtn"
                  aria-pressed={steerMode === 'steer'}
                  onClick={() => setSteerMode('steer')}
                >
                  实时改向
                </button>
                <button
                  type="button"
                  className="wb-modebtn"
                  aria-pressed={steerMode === 'follow_up'}
                  onClick={() => setSteerMode('follow_up')}
                >
                  排队追问
                </button>
              </div>
            ) : (
              <span className="wb-dock__hint">继续与 {curRunner.label} 对话（保留原工作区与上下文）</span>
            )}
            <div className="wb-quickchips">
              {['先跑测试验收', '总结修改清单与验证结果', '继续完成剩余项'].map(q => (
                <button
                  key={q}
                  type="button"
                  className="wb-chip"
                  onClick={() => {
                    setSteerText(q)
                    setTimeout(() => {
                      syncTextareaHeight(steerTextareaRef.current)
                      steerTextareaRef.current?.focus()
                    }, 0)
                  }}
                >
                  {q}
                </button>
              ))}
            </div>
          </div>

          <div className="dir-box wb-composebox">
            <textarea
              ref={steerTextareaRef}
              value={steerText}
              onChange={e => { setSteerText(e.target.value); syncTextareaHeight(e.target) }}
              onKeyDown={e => onComposerKeyDown(e, sendSteer)}
              placeholder={
                isActiveRunning
                  ? (steerMode === 'steer'
                      ? '输入实时改向指令（立即打断当前回合并按新方向续跑，Enter 发送）…'
                      : '输入排队追问（等当前步骤跑完后接着处理，Enter 发送）…')
                  : `给 ${curRunner.label} 发下一条消息…（Enter 发送，Shift+Enter 换行）`
              }
              rows={1}
            />
            <div className="wb-composebox__bar">
              <div className="wb-composebox__left">
                <button type="button" className="wb-chip" onClick={() => setHandoffOpen(true)}>
                  {curRunner.short} ▾
                </button>
                {!isMobile && (
                  <button type="button" className="wb-chip" onClick={() => openInspectorTab('terminal')}>
                    终端日志
                  </button>
                )}
              </div>
              <div className="wb-composebox__right">
                {isActiveRunning && (
                  <button
                    type="button"
                    className="wb-stopbtn"
                    disabled={busy}
                    title="停止当前执行"
                    onClick={() => run(() => post(`api/tickets/${encodeURIComponent(activeId)}/stop`, { reason: '工作台人工停止' }), '已停止', fleetPoll.reload)}
                  >
                    ■ 停止
                  </button>
                )}
                <button
                  type="button"
                  className="wb-sendcircle"
                  disabled={busy || !steerText.trim()}
                  aria-label="发送消息"
                  onClick={sendSteer}
                >
                  <Icon name="arrowUp" size={18} />
                </button>
              </div>
            </div>
          </div>
        </div>
      </footer>
    </section>
  )

  const renderInspectorContent = (tab: 'terminal' | 'diff' | 'preview' | 'session') => {
    if (!activeId) return <Empty>尚未选定对话。</Empty>
    if (tab === 'terminal') {
      return (
        <div className="wb-termwrap">
          <div className="wb-termbar">
            <span className="meta">{isActiveRunning ? '实时流式输出中' : '最新执行终端输出'}</span>
            <button
              type="button"
              className="ghost small"
              onClick={() => copyToClipboard(mergedTerminalText, '已复制终端内容')}
            >
              复制日志
            </button>
          </div>
          <pre className="wb-termscreen">{mergedTerminalText || '暂无 stdout / stderr 终端输出。'}</pre>
        </div>
      )
    }
    if (tab === 'diff') {
      return (
        <div className="wb-diffwrap">
          <TicketDiffReviewPanel ticketId={activeId} onChanged={() => { ticketPoll.reload(); fleetPoll.reload() }} />
        </div>
      )
    }
    if (tab === 'preview') {
      return (
        <div className="wb-previewwrap">
          {previews.length === 0 ? (
            <Empty>该工单暂未发布可预览的 Web 端口（当任务启动前端预览服务时会自动出现在这里）。</Empty>
          ) : (
            <>
              <div className="wb-previewbar">
                <select value={previewIdx} onChange={e => setPreviewIdx(Number(e.target.value))}>
                  {previews.map((p, idx) => (
                    <option key={p.port} value={idx}>{p.title || `端口 ${p.port}`} {p.active ? '(在线)' : '(静态留存)'}</option>
                  ))}
                </select>
                {currentPreview?.url && (
                  <a className="btn small" href={currentPreview.url} target="_blank" rel="noopener">新窗口打开</a>
                )}
              </div>
              <iframe
                className="wb-iframe"
                title={currentPreview?.title || '受控应用预览'}
                src={currentPreview?.url}
                sandbox="allow-scripts allow-forms allow-modals allow-popups allow-downloads"
              />
            </>
          )}
          <div className="wb-designbox">
            <div className="wb-designbox__head">
              <b>Design Mode 界面反馈直传</b>
              <span className="meta">填入选择器或区域名与修改要求，直接传给当前引擎修改</span>
            </div>
            <div className="wb-quickchips">
              {['header nav', 'button.primary', '.card', 'main form'].map(sel => (
                <button key={sel} type="button" className="wb-chip mono" onClick={() => setDesignSelector(sel)}>{sel}</button>
              ))}
            </div>
            <input
              value={designSelector}
              onChange={e => setDesignSelector(e.target.value)}
              placeholder="目标元素选择器（例如 .hero > button.primary 或 顶部导航栏）"
            />
            <div className="wb-designbox__row">
              <input
                value={designFeedback}
                onChange={e => setDesignFeedback(e.target.value)}
                placeholder="修改意见（例如：手机端按键太小、文字对比度需调亮）"
                onKeyDown={e => { if (e.key === 'Enter' && designSelector.trim() && designFeedback.trim()) sendDesignFeedback() }}
              />
              <button
                type="button"
                className="primary small"
                disabled={busy || !designSelector.trim() || !designFeedback.trim()}
                onClick={sendDesignFeedback}
              >
                发送批注
              </button>
            </div>
          </div>
        </div>
      )
    }
    const msgs = sessPoll.d?.messages ?? []
    return (
      <div className="wb-sesswrap">
        {deliverables.length > 0 && (
          <div className="wb-deliv">
            <div className="wb-group__label">交付产物 ({deliverables.length})</div>
            <div className="wb-deliv__list">
              {deliverables.map(f => (
                <a
                  key={f.path}
                  className="wb-chip"
                  href={API(`api/tickets/${encodeURIComponent(activeId)}/files?path=${encodeURIComponent(f.path)}&download=1`)}
                >
                  📄 {f.path}{typeof f.size === 'number' ? ` (${bytes(f.size)})` : ''}
                </a>
              ))}
            </div>
          </div>
        )}
        <div className="wb-group__label">统一会话轨迹 {sessPoll.d?.engine ? `(${sessPoll.d.engine})` : ''}</div>
        {msgs.length === 0 ? (
          <Empty>暂无持久化会话轨迹。</Empty>
        ) : (
          <div className="wb-sesslist">
            {msgs.map((m, i) => (
              <div key={i} className="wb-sessitem" data-role={m.role}>
                <div className="wb-sessitem__head">
                  <b>{m.role === 'user' ? '你' : (m.tool || m.role)}</b>
                  {m.at && <time className="mono">{new Date(m.at).toLocaleTimeString()}</time>}
                </div>
                {m.thinking && <pre className="wb-sessitem__think">{m.thinking}</pre>}
                {m.text && <pre className="wb-sessitem__text">{m.text}</pre>}
              </div>
            ))}
          </div>
        )}
      </div>
    )
  }

  return (
    <div className="wb-root">
      {/* 手机端双层顶栏：单行选会话/新对话/对比 + 5 视图切换 */}
      {isMobile && (
        <div className="wb-mbar">
          <div className="wb-mtop">
            <button type="button" className="wb-mpick" onClick={() => setFleetSheetOpen(true)}>
              <i className="wb-pill__dot" style={{ background: curRunner.color }} />
              <span className="wb-mpick__txt">
                {composingNew ? '新对话' : (activeItem?.title || detail?.title || `选择会话 (${filteredItems.length})`)}
              </span>
              <Icon name="chevronDown" size={14} />
            </button>
            <div className="wb-macts">
              <button type="button" className="btn small" onClick={() => setCompareOpen(true)}>对比</button>
              <button type="button" className="primary small" onClick={() => startNewChat()}>+ 新对话</button>
            </div>
          </div>
          {!composingNew && activeId && (
            <div className="wb-mtabs" role="tablist" aria-label="移动视图切换">
              {([
                ['stream', '对话流'],
                ['terminal', '终端'],
                ['diff', 'Diff'],
                ['preview', '预览'],
                ['session', '产物'],
              ] as const).map(([k, label]) => (
                <button
                  key={k}
                  type="button"
                  role="tab"
                  className="wb-tabbtn"
                  aria-pressed={mobilePane === k}
                  onClick={() => setMobilePane(k)}
                >
                  {label}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {/* 主工作区 */}
      {isMobile ? (
        <div className="wb-mbody">
          {composingNew || mobilePane === 'stream' || !activeId
            ? StreamPane
            : <section className="wb-inspector is-mobile">{renderInspectorContent(mobilePane)}</section>}
        </div>
      ) : (
        <div className={`wb-grid${inspectorOpen && !composingNew && activeId ? ' has-inspector' : ''}`}>
          {/* 左侧 Claude 风格会话列表 + ORCA 引擎筛选 */}
          <aside className="wb-fleet" aria-label="多引擎会话列表">
            <div className="wb-fleet__head">
              <div className="wb-fleet__actions">
                <button type="button" className="primary small wb-newbtn" onClick={() => startNewChat()}>
                  <Icon name="new" size={15} />
                  <span>新对话</span>
                </button>
                <button type="button" className="btn small" onClick={() => setCompareOpen(true)}>
                  多引擎对比
                </button>
              </div>
              <div className="wb-fleet__searchwrap">
                <Icon name="search" size={14} />
                <input
                  value={fleetQuery}
                  onChange={e => setFleetQuery(e.target.value)}
                  placeholder="搜索会话或项目…"
                  aria-label="搜索会话"
                />
                {fleetQuery && (
                  <button type="button" className="wb-clearbtn" onClick={() => setFleetQuery('')} aria-label="清空搜索">
                    <Icon name="x" size={12} />
                  </button>
                )}
              </div>
              {engineFilterChips}
              <div className="wb-fleet__stat mono">
                <i className="lp__livedot" data-on={boardLive && (stepLive || composingNew || !activeId)} />
                <span>运行槽位 {fleetPoll.d?.slots.used ?? board?.slots.used ?? 0}/{fleetPoll.d?.slots.max ?? board?.slots.max ?? 0}</span>
              </div>
            </div>
            {FleetList}
          </aside>

          {/* 中央宽幅主会话区 */}
          {StreamPane}

          {/* 可折叠右侧 ORCA 检查器抽屉 */}
          {inspectorOpen && !composingNew && activeId && (
            <aside className="wb-inspector" aria-label="ORCA 检查器">
              <div className="wb-inspector__head">
                <div className="wb-inspector__tabs" role="tablist">
                  {([
                    ['terminal', '终端'],
                    ['diff', 'Diff'],
                    ['preview', '预览'],
                    ['session', '产物'],
                  ] as const).map(([k, label]) => (
                    <button
                      key={k}
                      type="button"
                      role="tab"
                      className="wb-tabbtn"
                      aria-pressed={inspectorTab === k}
                      onClick={() => setInspectorTab(k)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <button type="button" className="wb-inspclose" onClick={() => setInspectorOpen(false)} aria-label="收起检查器">
                  <Icon name="x" size={14} />
                </button>
              </div>
              <div className="wb-inspector__body">
                {renderInspectorContent(inspectorTab)}
              </div>
            </aside>
          )}
        </div>
      )}

      {fleetSheetOpen && (
        <Sheet title={`切换会话 (${filteredItems.length})`} onClose={() => setFleetSheetOpen(false)}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginBottom: 10 }}>
            <button type="button" className="primary small" onClick={() => startNewChat()}>
              + 开启新对话
            </button>
            {engineFilterChips}
          </div>
          {FleetList}
        </Sheet>
      )}

      {compareOpen && (
        <CompareModal
          runners={fleetPoll.d?.runners ?? []}
          onClose={() => setCompareOpen(false)}
          onCreated={firstId => {
            setCompareOpen(false)
            fleetPoll.reload()
            if (firstId) pickTicket(firstId)
          }}
        />
      )}

      {handoffOpen && activeId && (
        <HandoffModal
          ticketId={activeId}
          currentRunner={activeItem?.runnerId ?? 'pi'}
          runners={fleetPoll.d?.runners ?? []}
          onClose={() => setHandoffOpen(false)}
          onDone={() => {
            setHandoffOpen(false)
            fleetPoll.reload()
            ticketPoll.reload()
          }}
        />
      )}
    </div>
  )
}

function FleetCard({
  item,
  selected,
  skew,
  onSelect,
}: {
  item: WorkbenchFleetItem
  selected: boolean
  skew: number
  onSelect: () => void
}) {
  const em = engineMeta(item.runnerId)
  const isRun = item.status === 'open' && !item.needsPerson
  const idle = secondsSince(item.currentStep?.at || item.updatedAt, skew)
  return (
    <button type="button" className="wb-card" aria-pressed={selected} onClick={onSelect}>
      <div className="wb-card__top">
        <span className="wb-engbadge is-xs" style={{ ['--eng' as any]: em.color }}>{em.short}</span>
        <span className="wb-card__state" data-run={isRun} data-need={item.needsPerson}>
          {item.needsPerson ? '等你拍板' : isRun ? '运行中' : item.outcome === 'completed' ? '已完成' : item.stageLabel}
        </span>
        <span className="wb-card__time mono">
          {isRun ? clock(item.startedAt || item.updatedAt, skew) : ago(item.updatedAt)}
        </span>
      </div>
      <div className="wb-card__title">{item.title}</div>
      {item.currentStep && (
        <div className="wb-card__step mono">
          {item.currentStep.kind === 'user'
            ? `[你] ${item.currentStep.summary}`
            : `${item.currentStep.tool ? `[${classifyTool(item.currentStep.tool).label}] ` : ''}${item.currentStep.summary}`}
        </div>
      )}
      <div className="wb-card__foot mono">
        <span>{money(item.costUsd)}</span>
        {item.diffStats && item.diffStats.files > 0 && (
          <span className="wb-diffstat">+{item.diffStats.added} -{item.diffStats.removed}</span>
        )}
        {isRun && idle > 300 && <span className="warn">停顿 {Math.floor(idle / 60)}m</span>}
      </div>
    </button>
  )
}

function CompareModal({
  runners,
  onClose,
  onCreated,
}: {
  runners: WorkbenchFleetResponse['runners']
  onClose: () => void
  onCreated: (firstTicketId?: string) => void
}) {
  const projects = usePoll<any>('api/projects', 60000)
  const [selected, setSelected] = useState<string[]>(['claude-code', 'codex'])
  const [prompt, setPrompt] = useState('')
  const [projectId, setProjectId] = useState('')
  const [projectMode, setProjectMode] = useState<'worktree' | 'copy'>('worktree')
  const { busy, run } = useAction()

  const list = runners.length > 0
    ? runners
    : Object.entries(ENGINE_META).map(([id, m]) => ({ id, name: m.label, kind: id === 'script' ? 'script' : 'agent', available: true }))

  const toggle = (id: string) => {
    setSelected(prev => (prev.includes(id) ? prev.filter(x => x !== id) : prev.length < 4 ? [...prev, id] : prev))
  }

  const submit = () => {
    if (selected.length < 2 || !prompt.trim()) return
    void run(async () => {
      const r = await post('api/workbench/compare', {
        prompt: prompt.trim(),
        runners: selected,
        ...(projectId ? { projectId, projectMode } : {}),
      })
      const firstId = r?.tickets?.[0]?.ticketId
      onCreated(firstId)
    }, `已并行派发至 ${selected.length} 个引擎`)
  }

  return (
    <Sheet title="多引擎同题并行对比（2~4 个）" onClose={onClose}>
      <p className="meta">同一个需求同时派发给多个执行引擎，自动使用隔离工作区或独立 Worktree 分支并行竞技。</p>
      <div className="wb-checks">
        {list.map(r => (
          <label key={r.id} className="check">
            <input type="checkbox" checked={selected.includes(r.id)} onChange={() => toggle(r.id)} />
            <span className="wb-engbadge" style={{ ['--eng' as any]: engineMeta(r.id).color }}>{engineMeta(r.id).label}</span>
            <span className="meta">{r.available ? '可用' : 'CLI 未检测到'}</span>
          </label>
        ))}
      </div>
      <div className="wb-form2">
        <label className="field">
          <span>关联项目库（可选）</span>
          <select value={projectId} onChange={e => setProjectId(e.target.value)}>
            <option value="">独立空白工作区</option>
            {(projects.d?.items ?? []).filter((p: any) => p.status === 'ready').map((p: any) => (
              <option key={p.id} value={p.id}>{p.name}</option>
            ))}
          </select>
        </label>
        {projectId && (
          <label className="field">
            <span>隔离方式</span>
            <select value={projectMode} onChange={e => setProjectMode(e.target.value as any)}>
              <option value="worktree">独立 Worktree 分支</option>
              <option value="copy">独立完整副本</option>
            </select>
          </label>
        )}
      </div>
      <label className="field">
        <span>对比任务描述</span>
        <textarea rows={4} value={prompt} onChange={e => setPrompt(e.target.value)} placeholder="输入想让多个引擎同题执行的任务描述与验收要求…" />
      </label>
      <div className="actions">
        <button type="button" onClick={onClose}>取消</button>
        <button type="button" className="primary" disabled={busy || selected.length < 2 || !prompt.trim()} onClick={submit}>
          并行启动对比 ({selected.length})
        </button>
      </div>
    </Sheet>
  )
}

function HandoffModal({
  ticketId,
  currentRunner,
  runners,
  onClose,
  onDone,
}: {
  ticketId: string
  currentRunner: string
  runners: WorkbenchFleetResponse['runners']
  onClose: () => void
  onDone: () => void
}) {
  const candidates = (runners.length > 0 ? runners : Object.keys(ENGINE_META).map(id => ({ id, name: engineMeta(id).label })))
    .filter(r => r.id !== currentRunner && r.id !== 'script')
  const [toRunnerId, setToRunnerId] = useState(candidates[0]?.id ?? 'codex')
  const [note, setNote] = useState('')
  const [startNow, setStartNow] = useState(true)
  const { busy, run } = useAction()

  const submit = () => {
    void run(async () => {
      await post(`api/workbench/tickets/${encodeURIComponent(ticketId)}/handoff`, {
        toRunnerId,
        ...(note.trim() ? { note: note.trim() } : {}),
        startNow,
        forkIfEnded: false,
      })
      onDone()
    }, `已将任务交接至 ${engineMeta(toRunnerId).label}`)
  }

  return (
    <Sheet title="热切换执行引擎交接" onClose={onClose}>
      <p className="meta">保留当前工作区所有已改动代码与文件，由新引擎原地接力继续。</p>
      <label className="field">
        <span>目标引擎（当前：{engineMeta(currentRunner).label}）</span>
        <select value={toRunnerId} onChange={e => setToRunnerId(e.target.value)}>
          {candidates.map(r => (
            <option key={r.id} value={r.id}>{engineMeta(r.id).label}</option>
          ))}
        </select>
      </label>
      <label className="field">
        <span>交接说明 / 下一步侧重点（可选）</span>
        <textarea rows={3} value={note} onChange={e => setNote(e.target.value)} placeholder="例如：请用 Codex 重点修复单测并复查边界条件…" />
      </label>
      <label className="check">
        <input type="checkbox" checked={startNow} onChange={e => setStartNow(e.target.checked)} />
        <span>交接后立即唤醒新引擎接着跑</span>
      </label>
      <div className="actions">
        <button type="button" onClick={onClose}>取消</button>
        <button type="button" className="primary" disabled={busy || !toRunnerId} onClick={submit}>确认交接</button>
      </div>
    </Sheet>
  )
}
