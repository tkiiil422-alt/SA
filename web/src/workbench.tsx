/**
 * ORCA 级实时执行全景 × Claude 桌面版交互体验 — 多引擎工作台（`#/workbench` & `#/workbench/<ticketId>`）。
 *
 * 核心特性：
 * - 完整用户对话时间线：实时 `user` 步进事件 + 历史工单 `prompt`/`inputs` 回填 + 本地 0ms 乐观消息上屏；
 * - ORCA 执行过程轨：将连续的思考、终端命令、文件读写/修改、检索、联网、子代理与目标验收自动归组，
 *   执行中/异常自动展开并流式透出 stdout/stderr，完成后自动折叠为单行分类统计摘要（支持点击「查看 Diff」）；
 * - Claude 桌面版宽幅正文 + 居中零弹窗直聊开局页 + 悬浮圆角多行输入舱（Enter 发送 / Shift+Enter 换行 / 输入法防误触）；
 * - 桌面端可折叠右侧检查器抽屉（默认收起释放阅读宽度，随时展开终端、Diff 审查与预览），手机端全屏零横向溢出适配。
 */
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { API, del, get, post, uploadWorkbenchAttachment } from './api'
import { FileInspector, type FileJumpTarget } from './components/FileInspector'
import { WorkbenchLayout } from './components/WorkbenchLayout'
import { useWorkbenchDraftField } from './useWorkbenchDraftField'
import { ago, money, usePoll } from './hooks'
import { Icon } from './icons'
import { FavoriteStar, matchesFleetQuery, WorkbenchFleetGroups } from './components/WorkbenchFleetGroups'
import { useWorkbenchHistory } from './useWorkbenchHistory'
import { ProjectRecordsSheet, type RecordTarget } from './components/ProjectRecordsSheet'
import { TicketDiffReviewPanel } from './ticket-review'
import { Empty, Markdown, Sheet, bytes, confirmAction, copyText, hasOpenSheet, promptAction, toast, useAction, useMediaQuery } from './ui'
import { clock, secondsSince, useLive, useTick } from './useLive'
import { useSteps, type LiveToolOutput, type Step } from './useSteps'
import './workbench-files.css'
import './workbench-polish.css'
import type {
  ConsoleModelOption,
  HostDirCreateResponse,
  HostDirsResponse,
  RunnerDescriptor,
  RunnerPermissionMode,
  ThinkingLevel,
  TicketDiffResponse,
  TicketFileScope,
  WorkbenchFleetItem,
  WorkbenchFleetResponse,
} from '../../src/shared/api-types.ts'

import { CAT_BADGE_NAME, ENGINE_META, classifyTool, engineMeta, type ToolCategory } from './engine-meta'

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

const THINKING_LEVELS: Array<{ id: ThinkingLevel; label: string; desc: string }> = [
  { id: 'off', label: '关闭', desc: '关闭扩展思考，响应最快' },
  { id: 'minimal', label: '极简', desc: '极轻量思考' },
  { id: 'low', label: '低', desc: '基础推理' },
  { id: 'medium', label: '中', desc: '均衡思考深度' },
  { id: 'high', label: '高', desc: '复杂问题深度推理' },
  { id: 'xhigh', label: '超高', desc: '高强度深度推演' },
  { id: 'max', label: '极限', desc: '极限思考预算' },
]

const THINKING_LABEL: Record<string, string> = Object.fromEntries(THINKING_LEVELS.map(x => [x.id, x.label]))

const FALLBACK_THINKING_BY_RUNNER: Record<string, ThinkingLevel[]> = {
  pi: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
  'claude-code': ['off', 'low', 'medium', 'high', 'xhigh', 'max'],
  codex: ['minimal', 'low', 'medium', 'high', 'xhigh'],
  opencode: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
  agy: ['off', 'low', 'medium', 'high', 'xhigh', 'max'],
  script: [],
}

const PERMISSION_MODES: Array<{ id: RunnerPermissionMode; label: string; short: string; desc: string }> = [
  { id: 'plan', label: '仅规划只读', short: '只读', desc: '只阅读分析与输出方案，不直接改文件或执行写命令' },
  { id: 'manual', label: '谨慎受限', short: '受限', desc: '受限工作区沙箱，降低潜在副作用' },
  { id: 'acceptEdits', label: '自动编辑', short: '自动改', desc: '自动读写工作区文件，平衡效率与安全' },
  { id: 'auto', label: '智能全自动', short: '全自动', desc: '自动执行常规修改、命令与测试' },
  { id: 'dontAsk', label: '免确认', short: '免确认', desc: '非交互静默执行已授权动作' },
  { id: 'bypassPermissions', label: '完全权限', short: '完全权限', desc: '最高权限：跳过全部审批与沙箱限制，允许完全执行所有操作' },
]

const PERMISSION_LABEL: Record<string, string> = Object.fromEntries(PERMISSION_MODES.map(x => [x.id, x.label]))
const PERMISSION_SHORT: Record<string, string> = Object.fromEntries(PERMISSION_MODES.map(x => [x.id, x.short]))

const FALLBACK_PERMISSION_MODES_BY_RUNNER: Record<string, RunnerPermissionMode[]> = {
  pi: ['plan', 'manual', 'acceptEdits', 'auto', 'bypassPermissions'],
  'claude-code': ['plan', 'manual', 'acceptEdits', 'auto', 'dontAsk', 'bypassPermissions'],
  codex: ['plan', 'manual', 'acceptEdits', 'auto', 'bypassPermissions'],
  opencode: ['plan', 'manual', 'acceptEdits', 'auto', 'bypassPermissions'],
  agy: ['plan', 'manual', 'acceptEdits', 'auto', 'bypassPermissions'],
  script: [],
}

type WorkspaceChoiceMode = 'blank' | 'project' | 'custom'

interface WorkbenchPrefs {
  runnerId: string
  modelByRunner: Record<string, string>
  thinkingLevel: ThinkingLevel | ''
  permissionMode: RunnerPermissionMode | ''
  wsMode: WorkspaceChoiceMode
  projectId: string
  projectMode: 'worktree' | 'copy' | 'direct'
  customDir: string
  steerMode: 'steer' | 'follow_up'
}

const WB_PREFS_KEY = 'sa_wb_prefs_v1'
const WB_TITLES_KEY = 'sa_wb_titles_v1'

function loadWorkbenchPrefs(): WorkbenchPrefs {
  const def: WorkbenchPrefs = {
    runnerId: 'claude-code',
    modelByRunner: {},
    thinkingLevel: '',
    permissionMode: '',
    wsMode: 'blank',
    projectId: '',
    projectMode: 'worktree',
    customDir: '',
    steerMode: 'steer',
  }
  try {
    const raw = localStorage.getItem(WB_PREFS_KEY)
    if (!raw) return def
    const parsed = JSON.parse(raw) as Partial<WorkbenchPrefs>
    const wsMode: WorkspaceChoiceMode = parsed.wsMode === 'project' || parsed.wsMode === 'custom' ? parsed.wsMode : 'blank'
    const projectMode = parsed.projectMode === 'copy' || parsed.projectMode === 'direct' ? parsed.projectMode : 'worktree'
    const steerMode = parsed.steerMode === 'follow_up' ? 'follow_up' : 'steer'
    const thinkingValid = THINKING_LEVELS.some(x => x.id === parsed.thinkingLevel) ? (parsed.thinkingLevel as ThinkingLevel) : ''
    const permValid = PERMISSION_MODES.some(x => x.id === parsed.permissionMode) ? (parsed.permissionMode as RunnerPermissionMode) : ''
    return {
      runnerId: typeof parsed.runnerId === 'string' && parsed.runnerId ? parsed.runnerId : def.runnerId,
      modelByRunner: parsed.modelByRunner && typeof parsed.modelByRunner === 'object' ? parsed.modelByRunner : {},
      thinkingLevel: thinkingValid,
      permissionMode: permValid,
      wsMode,
      projectId: typeof parsed.projectId === 'string' ? parsed.projectId : '',
      projectMode,
      customDir: typeof parsed.customDir === 'string' ? parsed.customDir : '',
      steerMode,
    }
  } catch {
    return def
  }
}

function saveWorkbenchPrefs(prefs: WorkbenchPrefs) {
  try { localStorage.setItem(WB_PREFS_KEY, JSON.stringify(prefs)) } catch { /* 忽略无存储环境 */ }
}

function loadCustomTitles(): Record<string, string> {
  try {
    const raw = localStorage.getItem(WB_TITLES_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function saveCustomTitles(titles: Record<string, string>) {
  try { localStorage.setItem(WB_TITLES_KEY, JSON.stringify(titles)) } catch { /* 忽略无存储环境 */ }
}

const MAX_WB_ATTACHMENT_BYTES = 25 * 1024 * 1024
const SMALL_TEXT_INLINE_BYTES = 8 * 1024
const TEXT_EXT_RE = /\.(txt|md|markdown|log|json|jsonc|yaml|yml|toml|ini|conf|env|ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|c|cc|cpp|h|hpp|cs|rb|php|sh|bash|zsh|ps1|sql|csv|tsv|css|scss|less|html|htm|xml|svg|dockerfile|makefile)$/i

interface WorkbenchAttachmentDraft {
  id: string
  name: string
  savedName: string
  mimeType: string
  size: number
  isImage: boolean
  staged: boolean
  stageId?: string
  hostPath: string
  workspaceRelPath: string
  containerPath: string
  previewUrl?: string
  textPreview?: string
  uploading?: boolean
}
const EMPTY_WORKBENCH_ATTACHMENTS: WorkbenchAttachmentDraft[] = []

function isLikelyTextFile(file: File): boolean {
  const mime = (file.type || '').toLowerCase()
  if (mime.startsWith('text/') || mime === 'application/json' || mime === 'application/xml' || mime === 'application/javascript') {
    return true
  }
  return TEXT_EXT_RE.test(file.name || '')
}

async function readSmallTextPreview(file: File): Promise<string | undefined> {
  if (file.size === 0 || file.size > SMALL_TEXT_INLINE_BYTES || !isLikelyTextFile(file)) return undefined
  try {
    const raw = await file.text()
    if (!raw || raw.includes('\u0000')) return undefined
    return raw.length > 2400 ? `${raw.slice(0, 2400)}\n...(已截断，完整文件已保存在工作区)` : raw
  } catch {
    return undefined
  }
}

function appendAttachmentsToText(baseText: string, attachments: WorkbenchAttachmentDraft[]): string {
  const clean = baseText.trim()
  const ready = attachments.filter(att => !att.uploading)
  if (ready.length === 0) return clean
  const blocks: string[] = []
  for (const att of ready) {
    const label = att.isImage ? '图片附件' : '文件附件'
    const hint = att.isImage
      ? '请直接使用 Read/视觉工具读取该图片文件进行分析'
      : '文件已真实保存至工作区，请直接读取处理'
    const pathDesc = att.staged
      ? `工作区路径：${att.workspaceRelPath}（容器内：${att.containerPath}）`
      : `工作区路径：${att.workspaceRelPath}｜宿主机路径：${att.hostPath}｜容器内：${att.containerPath}`
    if (att.textPreview && !att.isImage) {
      const ext = att.savedName.includes('.') ? att.savedName.split('.').pop() || '' : ''
      blocks.push(`[${label}：${att.savedName}（${bytes(att.size)}）｜${pathDesc} — ${hint}]\n\`\`\`${ext}\n${att.textPreview}\n\`\`\``)
    } else {
      blocks.push(`[${label}：${att.savedName}（${bytes(att.size)}）｜${pathDesc} — ${hint}]`)
    }
  }
  const merged = [clean, ...blocks].filter(Boolean).join('\n\n')
  return merged.length > 9800 ? `${merged.slice(0, 9760)}\n…(文本摘要已按接口上限截断，完整附件已保存在工作区)` : merged
}

const syncTextareaHeight = (el: HTMLTextAreaElement | null) => {
  if (!el) return
  el.style.height = 'auto'
  el.style.height = `${Math.min(Math.max(el.scrollHeight, 44), 184)}px`
}

export interface TerminalBufferRes {
  ticketId: string
  text: string
  startOffset?: number
  endOffset?: number
  totalBytes?: number
  hasMore?: boolean
  updatedAt?: string
}

export interface TerminalChunk {
  id: string
  startOffset: number
  endOffset: number
  text: string
}

const TERM_TAIL_BYTES = 32768
const TERM_OLDER_BYTES = 32768

const TerminalChunkBlock = memo(function TerminalChunkBlock({ text }: { text: string }) {
  return <div className="wb-termchunk">{text}</div>
})

export function useSegmentedTerminal(ticketId: string, enabled: boolean, isRunning: boolean) {
  const [chunks, setChunks] = useState<TerminalChunk[]>([])
  const [startOffset, setStartOffset] = useState(0)
  const [endOffset, setEndOffset] = useState(0)
  const [totalBytes, setTotalBytes] = useState(0)
  const [hasMore, setHasMore] = useState(false)
  const [loading, setLoading] = useState(false)
  const [loadingOlder, setLoadingOlder] = useState(false)
  const [updatedAt, setUpdatedAt] = useState('')
  const [initialVersion, setInitialVersion] = useState(0)

  const loadedTicketRef = useRef('')
  const startOffsetRef = useRef(0)
  const endOffsetRef = useRef(0)
  const hasMoreRef = useRef(false)
  const loadingOlderRef = useRef(false)
  const seqRef = useRef(0)

  useEffect(() => {
    if (!ticketId) {
      loadedTicketRef.current = ''
      startOffsetRef.current = 0
      endOffsetRef.current = 0
      hasMoreRef.current = false
      loadingOlderRef.current = false
      setChunks([])
      setStartOffset(0)
      setEndOffset(0)
      setTotalBytes(0)
      setHasMore(false)
      setLoading(false)
      setLoadingOlder(false)
      setUpdatedAt('')
      return
    }
    if (loadedTicketRef.current && loadedTicketRef.current !== ticketId) {
      loadedTicketRef.current = ''
      startOffsetRef.current = 0
      endOffsetRef.current = 0
      hasMoreRef.current = false
      loadingOlderRef.current = false
      setChunks([])
      setStartOffset(0)
      setEndOffset(0)
      setTotalBytes(0)
      setHasMore(false)
      setUpdatedAt('')
    }
  }, [ticketId])

  useEffect(() => {
    if (!ticketId || !enabled) return
    if (loadedTicketRef.current === ticketId) return

    let cancelled = false
    const reqSeq = ++seqRef.current
    setLoading(true)

    get<TerminalBufferRes>(`api/tickets/${encodeURIComponent(ticketId)}/terminal?tailBytes=${TERM_TAIL_BYTES}`)
      .then(res => {
        if (cancelled || reqSeq !== seqRef.current) return
        if (res.ticketId && res.ticketId !== ticketId) return
        const text = res.text ?? ''
        const nextStart = typeof res.startOffset === 'number' ? res.startOffset : 0
        const nextEnd = typeof res.endOffset === 'number' ? res.endOffset : text.length
        const nextTotal = typeof res.totalBytes === 'number' ? res.totalBytes : nextEnd
        const nextHasMore = Boolean(res.hasMore)

        loadedTicketRef.current = ticketId
        startOffsetRef.current = nextStart
        endOffsetRef.current = nextEnd
        hasMoreRef.current = nextHasMore

        setChunks(text ? [{ id: `tail-${nextStart}-${nextEnd}`, startOffset: nextStart, endOffset: nextEnd, text }] : [])
        setStartOffset(nextStart)
        setEndOffset(nextEnd)
        setTotalBytes(nextTotal)
        setHasMore(nextHasMore)
        setUpdatedAt(res.updatedAt ?? '')
        setInitialVersion(v => v + 1)
      })
      .catch(() => {
        // 静默容错，避免打断工作台主流程
      })
      .finally(() => {
        if (!cancelled && reqSeq === seqRef.current) setLoading(false)
      })

    return () => { cancelled = true }
  }, [ticketId, enabled])

  useEffect(() => {
    if (!ticketId || !enabled) return
    const intervalMs = isRunning ? 2500 : 12000
    let cancelled = false

    const timer = window.setInterval(() => {
      if (cancelled || loadedTicketRef.current !== ticketId) return
      const cursor = endOffsetRef.current
      get<TerminalBufferRes>(`api/tickets/${encodeURIComponent(ticketId)}/terminal?after=${cursor}`)
        .then(res => {
          if (cancelled || loadedTicketRef.current !== ticketId) return
          if (res.ticketId && res.ticketId !== ticketId) return
          const text = res.text ?? ''
          const nextEnd = typeof res.endOffset === 'number' ? res.endOffset : cursor + text.length
          const nextTotal = typeof res.totalBytes === 'number' ? res.totalBytes : nextEnd
          const nextStart = typeof res.startOffset === 'number' ? res.startOffset : cursor

          if (text && nextEnd > endOffsetRef.current) {
            endOffsetRef.current = nextEnd
            setChunks(prev => [...prev, { id: `inc-${nextStart}-${nextEnd}`, startOffset: nextStart, endOffset: nextEnd, text }])
            setEndOffset(nextEnd)
          } else if (nextEnd > endOffsetRef.current) {
            endOffsetRef.current = nextEnd
            setEndOffset(nextEnd)
          }
          if (nextTotal > 0) setTotalBytes(prev => Math.max(prev, nextTotal))
          if (res.updatedAt) setUpdatedAt(res.updatedAt)
        })
        .catch(() => {})
    }, intervalMs)

    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [ticketId, enabled, isRunning])

  const loadOlder = useCallback(async () => {
    if (!ticketId || !enabled) return false
    if (loadingOlderRef.current || !hasMoreRef.current) return false
    const cursor = startOffsetRef.current
    if (cursor <= 0) {
      hasMoreRef.current = false
      setHasMore(false)
      return false
    }

    loadingOlderRef.current = true
    setLoadingOlder(true)
    const reqTicket = ticketId

    try {
      const res = await get<TerminalBufferRes>(
        `api/tickets/${encodeURIComponent(reqTicket)}/terminal?before=${cursor}&limit=${TERM_OLDER_BYTES}`,
      )
      if (loadedTicketRef.current !== reqTicket) return false
      if (res.ticketId && res.ticketId !== reqTicket) return false
      const text = res.text ?? ''
      const nextStart = typeof res.startOffset === 'number' ? res.startOffset : 0
      const nextEnd = typeof res.endOffset === 'number' ? res.endOffset : cursor
      const nextTotal = typeof res.totalBytes === 'number' ? res.totalBytes : nextEnd
      const nextHasMore = Boolean(res.hasMore) && nextStart < cursor

      startOffsetRef.current = nextStart
      hasMoreRef.current = nextHasMore
      setStartOffset(nextStart)
      setHasMore(nextHasMore)
      if (nextTotal > 0) setTotalBytes(prev => Math.max(prev, nextTotal))
      if (text) {
        setChunks(prev => [{ id: `old-${nextStart}-${nextEnd}`, startOffset: nextStart, endOffset: nextEnd, text }, ...prev])
        return true
      }
      return false
    } catch {
      return false
    } finally {
      loadingOlderRef.current = false
      setLoadingOlder(false)
    }
  }, [ticketId, enabled])

  return {
    chunks,
    startOffset,
    endOffset,
    totalBytes,
    hasMore,
    loading,
    loadingOlder,
    updatedAt,
    initialVersion,
    loadOlder,
  }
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

function unwrapUserInstructionText(raw: string): { tag?: string; text: string } {
  const trimmed = raw.trim()
  if (!trimmed) return { text: '' }
  let m = /^This ticket ended earlier \([^)]*\)\. A person reopened it[\s\S]*?\n\nInstruction:\s*([\s\S]+)$/.exec(trimmed)
  if (m) return { tag: '继续执行', text: m[1]!.trim() }
  m = /^A person switched the model for this ticket[\s\S]*?\n\nInstruction:\s*([\s\S]+)$/.exec(trimmed)
  if (m) return { tag: '切换模型', text: m[1]!.trim() }
  m = /^Your last turn stopped \([^)]*\)\. A person sent a new instruction[\s\S]*?\n\nInstruction:\s*([\s\S]+)$/.exec(trimmed)
  if (m) return { tag: '继续指示', text: m[1]!.trim() }
  m = /^A person sent a new instruction on this ticket:\s*([\s\S]+)$/.exec(trimmed)
  if (m) return { tag: '追加追问', text: m[1]!.trim() }
  return { text: trimmed }
}

function parseTicketUserInput(inp: TicketInputView): { id: string; at: string; tag: string; text: string } | null {
  const raw = (inp.text || '').trim()
  if (!raw) return null
  if (inp.kind === 'trigger') return { id: inp.id, at: inp.at, tag: inp.human ? '追加追问' : '来源消息', text: raw }
  if (inp.kind === 'note') return { id: inp.id, at: inp.at, tag: '补充说明', text: raw }
  if (inp.kind !== 'text') return null
  const unwrapped = unwrapUserInstructionText(raw)
  if (!unwrapped.tag || !unwrapped.text) return null
  return { id: inp.id, at: inp.at, tag: unwrapped.tag, text: unwrapped.text }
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

  // 收集 steps 中已经出现的 user 文本用于对齐旧工单 prompt / inputs，防止重复展示（先解包英文系统前缀）
  const stepUsersNorm = new Set(
    steps
      .filter(s => s.kind === 'user')
      .map(s => normText(unwrapUserInstructionText(s.detail || s.summary || '').text))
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
      const unwrapped = unwrapUserInstructionText(s.detail || s.summary || '')
      const modeTag = unwrapped.tag && (!s.tool || s.tool === 'initial' || s.tool === 'reply' || s.tool === 'follow_up')
        ? unwrapped.tag
        : userModeLabel(s.tool)
      nodes.push({
        order: 10_000 + seqIdx++,
        atMs: Date.parse(s.at) || Date.now(),
        kind: 'user',
        id: `step-user-${s.id}`,
        at: s.at,
        tag: modeTag,
        text: unwrapped.text || s.detail || s.summary,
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

export interface ConversationTurnGroup {
  id: string
  turnIndex: number
  at: string
  userPreview: string
  assistantPreview: string
  toolCount: number
  stepCount: number
  hasError: boolean
  isLive: boolean
  blocks: ConversationBlock[]
}

const DEFAULT_EXPANDED_TURNS = 2

const stripMdPreview = (text: string, max = 72): string => {
  const flat = text
    .replace(/```[\s\S]*?```/g, '[代码块]')
    .replace(/[#>*_`~[\]()]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return flat.length <= max ? flat : `${flat.slice(0, max)}…`
}

/**
 * 将连续的对话块按「用户提问 → 工具执行轨 → AI 回复」聚合为轮次组，
 * 供工作台默认折叠历史轮次、点开才挂载渲染，大幅降低超长会话 DOM 与 Markdown 解析开销。
 */
export function groupConversationTurns(blocks: ConversationBlock[]): ConversationTurnGroup[] {
  if (blocks.length === 0) return []
  const rawGroups: ConversationBlock[][] = []
  let current: ConversationBlock[] = []
  for (const b of blocks) {
    if (b.type === 'user' && current.length > 0) {
      rawGroups.push(current)
      current = [b]
    } else {
      current.push(b)
    }
  }
  if (current.length > 0) rawGroups.push(current)

  return rawGroups.map((groupBlocks, idx) => {
    const first = groupBlocks[0]!
    const userBlock = groupBlocks.find(b => b.type === 'user')
    const lastAssistant = [...groupBlocks].reverse().find(b => b.type === 'assistant')
    let toolCount = 0
    let stepCount = 0
    let hasError = false
    let isLive = Boolean(userBlock && userBlock.type === 'user' && userBlock.pending)
    for (const b of groupBlocks) {
      if (b.type === 'trace') {
        stepCount += b.steps.length
        for (const c of b.counts) toolCount += c.count
        if (b.hasError) hasError = true
        if (b.active) isLive = true
      } else if (b.type === 'assistant' && b.live) {
        isLive = true
      }
    }
    const userRaw = userBlock && userBlock.type === 'user' ? userBlock.text : ''
    const assistantRaw = lastAssistant && lastAssistant.type === 'assistant' ? lastAssistant.text : ''
    return {
      id: userBlock ? `turn-${userBlock.id}` : `turn-init-${first.id}`,
      turnIndex: idx + 1,
      at: userBlock?.at ?? first.at,
      userPreview: userRaw ? stripMdPreview(userRaw, 84) : '初始执行记录',
      assistantPreview: assistantRaw ? stripMdPreview(assistantRaw, 72) : '',
      toolCount,
      stepCount,
      hasError,
      isLive,
      blocks: groupBlocks,
    }
  })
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

function getSupportedThinkingLevels(
  runnerId: string,
  runners: RunnerDescriptor[],
  modelId: string,
  gatewayModels: ConsoleModelOption[],
): ThinkingLevel[] {
  if (runnerId === 'script') return []
  const runner = runners.find(r => r.id === runnerId)
  if (runner && runner.supportsThinking === false) return []
  const base = runner?.thinkingLevels?.length
    ? runner.thinkingLevels
    : (FALLBACK_THINKING_BY_RUNNER[runnerId] ?? ['off', 'low', 'medium', 'high'])
  if (runnerId === 'pi' && modelId) {
    const gm = gatewayModels.find(m => m.ref === modelId)
    if (gm?.supportsThinking === false) return []
    if (gm?.thinkingLevelMap) {
      const mapped = base.filter(lv => gm.thinkingLevelMap![lv] !== null && gm.thinkingLevelMap![lv] !== undefined)
      if (mapped.length > 0) return mapped
    }
  }
  return base
}

function ModelSelector({
  runnerId,
  runners,
  gatewayModels,
  defaultGatewayModel,
  value,
  onChange,
  compact = false,
  ariaLabel = '选择模型',
}: {
  runnerId: string
  runners: RunnerDescriptor[]
  gatewayModels: ConsoleModelOption[]
  defaultGatewayModel?: string
  value: string
  onChange: (next: string) => void
  compact?: boolean
  ariaLabel?: string
}) {
  const runner = runners.find(r => r.id === runnerId)
  const recommended = runner?.recommendedModels ?? []
  const isPi = runnerId === 'pi'
  const presetIds = useMemo(() => {
    const set = new Set<string>()
    for (const r of recommended) set.add(r.id)
    for (const g of gatewayModels) set.add(g.ref)
    return set
  }, [recommended, gatewayModels])

  const [customMode, setCustomMode] = useState(false)
  const isCustomVal = Boolean(value && !presetIds.has(value))
  const showCustomInput = !isPi && (customMode || isCustomVal)

  useEffect(() => {
    if (!value) setCustomMode(false)
  }, [runnerId, value])

  if (runnerId === 'script') return null

  return (
    <div className={`wb-modelctrl${compact ? ' is-compact' : ''}`}>
      <select
        aria-label={ariaLabel}
        value={showCustomInput ? '__custom__' : value}
        onChange={e => {
          const v = e.target.value
          if (v === '__custom__') {
            setCustomMode(true)
            return
          }
          setCustomMode(false)
          onChange(v)
        }}
      >
        <option value="">
          {isPi
            ? `默认模型${defaultGatewayModel ? `（${defaultGatewayModel}）` : ''}`
            : `${engineMeta(runnerId).short} 默认模型`}
        </option>
        {!isPi && recommended.length > 0 && (
          <optgroup label={`${engineMeta(runnerId).short} 推荐原生模型`}>
            {recommended.map(m => (
              <option key={m.id} value={m.id}>
                {m.label}{m.alias && m.alias !== m.id ? ` (${m.alias})` : ''}
              </option>
            ))}
          </optgroup>
        )}
        {gatewayModels.length > 0 && (
          <optgroup label="已配置网关模型">
            {gatewayModels.map(m => (
              <option key={m.ref} value={m.ref}>
                {m.label}（{m.providerName}）{m.supportsThinking ? ' · 可调思考' : ''}
              </option>
            ))}
          </optgroup>
        )}
        {!isPi && <option value="__custom__">自定义模型 ID…</option>}
      </select>
      {showCustomInput && (
        <div className="wb-modelctrl__custom">
          <input
            type="text"
            className="mono"
            aria-label="自定义模型 ID"
            value={value}
            onChange={e => onChange(e.target.value)}
            placeholder="例如 sonnet / opus / gpt-5.4"
          />
          <button
            type="button"
            className="wb-clearbtn"
            title="恢复预设选择"
            aria-label="清除自定义模型"
            onClick={() => { setCustomMode(false); onChange('') }}
          >
            <Icon name="x" size={12} />
          </button>
        </div>
      )}
    </div>
  )
}

function ThinkingLevelControl({
  levels,
  value,
  onChange,
  compact = false,
}: {
  levels: ThinkingLevel[]
  value: ThinkingLevel | ''
  onChange: (next: ThinkingLevel | '') => void
  compact?: boolean
}) {
  if (levels.length === 0) return null
  if (compact) {
    return (
      <select
        className="wb-thinkselect"
        aria-label="思考等级"
        title="调整推理思考深度"
        value={value}
        onChange={e => onChange((e.target.value || '') as ThinkingLevel | '')}
      >
        <option value="">思考：默认</option>
        {levels.map(lv => (
          <option key={lv} value={lv}>思考：{THINKING_LABEL[lv] || lv}</option>
        ))}
      </select>
    )
  }
  return (
    <div className="wb-thinkseg" role="group" aria-label="思考等级">
      <span className="wb-thinkseg__label">思考</span>
      <button
        type="button"
        className="wb-thinkbtn"
        aria-pressed={value === ''}
        title="由引擎或模型自动决定"
        onClick={() => onChange('')}
      >
        默认
      </button>
      {THINKING_LEVELS.filter(item => levels.includes(item.id)).map(item => (
        <button
          key={item.id}
          type="button"
          className="wb-thinkbtn"
          aria-pressed={value === item.id}
          title={item.desc}
          onClick={() => onChange(item.id)}
        >
          {item.label}
        </button>
      ))}
    </div>
  )
}

function getSupportedPermissionModes(
  runnerId: string,
  runners: RunnerDescriptor[],
): RunnerPermissionMode[] {
  if (runnerId === 'script') return []
  const runner = runners.find(r => r.id === runnerId)
  if (runner?.supportedPermissionModes?.length) return runner.supportedPermissionModes
  return FALLBACK_PERMISSION_MODES_BY_RUNNER[runnerId] ?? ['plan', 'manual', 'acceptEdits', 'auto', 'bypassPermissions']
}

function PermissionModeControl({
  modes,
  value,
  onChange,
  compact = false,
}: {
  modes: RunnerPermissionMode[]
  value: RunnerPermissionMode | ''
  onChange: (next: RunnerPermissionMode | '') => void
  compact?: boolean
}) {
  if (modes.length === 0) return null
  if (compact) {
    return (
      <select
        className={`wb-permselect${value === 'bypassPermissions' ? ' is-bypass' : ''}`}
        aria-label="执行权限"
        title="控制 AI 工具的文件写入、命令执行与审批沙箱权限（最高为完全权限）"
        value={value}
        onChange={e => onChange((e.target.value || '') as RunnerPermissionMode | '')}
      >
        <option value="">权限：默认</option>
        {PERMISSION_MODES.filter(item => modes.includes(item.id)).map(item => (
          <option key={item.id} value={item.id}>
            权限：{item.label}{item.id === 'bypassPermissions' ? '（最高）' : ''}
          </option>
        ))}
      </select>
    )
  }
  return (
    <div className="wb-permseg" role="group" aria-label="AI 执行权限">
      <span className="wb-permseg__label">权限</span>
      <button
        type="button"
        className="wb-permbtn"
        aria-pressed={value === ''}
        title="跟随「设置 → 执行环境」中的默认 AI 执行权限"
        onClick={() => onChange('')}
      >
        默认
      </button>
      {PERMISSION_MODES.filter(item => modes.includes(item.id)).map(item => (
        <button
          key={item.id}
          type="button"
          className={`wb-permbtn${item.id === 'bypassPermissions' ? ' is-bypass' : ''}`}
          aria-pressed={value === item.id}
          title={item.desc}
          onClick={() => onChange(item.id)}
        >
          {item.id === 'bypassPermissions' ? '⚡ 完全权限' : item.short}
        </button>
      ))}
    </div>
  )
}

function HostDirBrowserModal({
  initialPath,
  onClose,
  onSelect,
}: {
  initialPath?: string
  onClose: () => void
  onSelect: (dirPath: string) => void
}) {
  const [data, setData] = useState<HostDirsResponse | null>(null)
  const [err, setErr] = useState('')
  const [loading, setLoading] = useState(true)
  const [manualPath, setManualPath] = useState(initialPath || '')
  const [creatingOpen, setCreatingOpen] = useState(false)
  const [newDirName, setNewDirName] = useState('')
  const [creating, setCreating] = useState(false)
  const [createErr, setCreateErr] = useState('')

  const loadDir = useCallback(async (targetPath?: string) => {
    setLoading(true)
    setErr('')
    setCreateErr('')
    try {
      const q = targetPath?.trim() ? `?path=${encodeURIComponent(targetPath.trim())}` : ''
      const res = await get<HostDirsResponse>(`api/system/dirs${q}`)
      setData(res)
      setManualPath(res.current)
    } catch (e: any) {
      setErr(String(e?.message || e || '读取目录失败'))
    } finally {
      setLoading(false)
    }
  }, [])

  const submitCreateDir = useCallback(async (selectImmediately: boolean) => {
    const parent = data?.current?.trim()
    const clean = newDirName.trim()
    if (!parent || !clean || creating) return
    setCreating(true)
    setCreateErr('')
    try {
      const res = await post<HostDirCreateResponse>('api/system/dirs', { parent, name: clean })
      setNewDirName('')
      setCreatingOpen(false)
      if (selectImmediately) {
        toast(`已新建并选用目录「${res.dir.name}」`)
        onSelect(res.dir.path)
      } else {
        toast(`已新建目录「${res.dir.name}」`)
        await loadDir(res.dir.path)
      }
    } catch (e: any) {
      setCreateErr(String(e?.message || e || '新建目录失败'))
    } finally {
      setCreating(false)
    }
  }, [data?.current, newDirName, creating, loadDir, onSelect])

  useEffect(() => {
    void loadDir(initialPath)
  }, [initialPath, loadDir])

  const normDir = (p?: string | null) => (p || '').replace(/[\\/]+$/, '').toLowerCase()
  const isProtectedParent = Boolean(
    data && (
      normDir(data.current) === normDir(data.home)
      || normDir(data.current) === normDir(data.workspaceRoot)
      || data.items.some(it => it.name === 'state' || it.name === '.ssh')
    ),
  )

  return (
    <Sheet title="浏览宿主机目录" wide onClose={onClose}>
      <div className="wb-dirbrowser">
        <div className="wb-dirbar">
          <input
            className="mono"
            value={manualPath}
            onChange={e => setManualPath(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') void loadDir(manualPath) }}
            placeholder="输入宿主机目录路径，按 Enter 跳转…"
            aria-label="目录路径"
          />
          <button type="button" className="btn small" disabled={loading} onClick={() => void loadDir(manualPath)}>跳转</button>
          {data?.parent && (
            <button type="button" className="btn small" disabled={loading} onClick={() => void loadDir(data.parent!)}>
              ⬑ 上级
            </button>
          )}
          <button
            type="button"
            className="btn small"
            disabled={loading || !data?.current || Boolean(err)}
            onClick={() => { setCreatingOpen(v => !v); setCreateErr('') }}
          >
            + 新建目录
          </button>
        </div>

        {creatingOpen && data?.current && (
          <div className="wb-dircreate">
            <div className="wb-dircreate__row">
              <input
                className="mono"
                value={newDirName}
                onChange={e => { setNewDirName(e.target.value); setCreateErr('') }}
                onKeyDown={e => { if (e.key === 'Enter') void submitCreateDir(false) }}
                placeholder="输入新目录名称（如 my-app）…"
                aria-label="新目录名称"
                autoFocus
                disabled={creating}
              />
              <button
                type="button"
                className="btn small"
                disabled={creating || !newDirName.trim()}
                onClick={() => void submitCreateDir(false)}
              >
                {creating ? '创建中…' : '创建并进入'}
              </button>
              <button
                type="button"
                className="primary small"
                disabled={creating || !newDirName.trim()}
                onClick={() => void submitCreateDir(true)}
              >
                创建并选用
              </button>
              <button
                type="button"
                className="btn small"
                disabled={creating}
                onClick={() => { setCreatingOpen(false); setNewDirName(''); setCreateErr('') }}
              >
                取消
              </button>
            </div>
            {createErr && <p className="warn" role="alert" style={{ margin: 0, fontSize: '.78rem' }}>{createErr}</p>}
          </div>
        )}

        {data && (
          <div className="wb-dirpresets">
            <button type="button" className="wb-chip" onClick={() => void loadDir(data.home)}>主目录</button>
            <button type="button" className="wb-chip" onClick={() => void loadDir(data.workspaceRoot)}>工作区根</button>
            {data.presets.map(p => (
              <button key={p.path} type="button" className="wb-chip" onClick={() => void loadDir(p.path)} title={p.path}>
                {p.label}
              </button>
            ))}
          </div>
        )}

        {err && (
          <div className="wb-direrr" role="alert">
            <span className="warn">{err}（请选择具体项目子目录）</span>
            {data?.home && (
              <button type="button" className="btn small" onClick={() => void loadDir(data.home)}>回到主目录</button>
            )}
          </div>
        )}

        {!err && isProtectedParent && (
          <div className="wb-engine-warn" role="status">
            <span>当前位于受保护或顶层汇总目录（如主目录 / 工作区根 / 含 state/ 的祖先路径），请选择具体项目子目录。</span>
          </div>
        )}

        {data && (
          <div className="wb-dircurrent">
            <span className="meta">当前路径：</span>
            <code className="mono">{data.current}</code>
          </div>
        )}

        <div className="wb-dirlist">
          {loading && !data ? (
            <p className="meta" style={{ padding: 12 }}>正在读取宿主机目录…</p>
          ) : data && data.items.length === 0 ? (
            <Empty>该目录下没有可展示的子目录。</Empty>
          ) : (
            (data?.items ?? []).map(item => (
              <div key={item.path} className="wb-diritem">
                <button type="button" className="wb-diritem__nav" onClick={() => void loadDir(item.path)}>
                  <span>📁 {item.name}</span>
                  {item.hasGit && <span className="wb-diritem__git">Git</span>}
                </button>
                <button type="button" className="btn small" onClick={() => onSelect(item.path)}>
                  选择
                </button>
              </div>
            ))
          )}
        </div>

        <div className="actions dialog__actions">
          <button type="button" onClick={onClose}>取消</button>
          <button
            type="button"
            className="primary"
            disabled={!data?.current || Boolean(err) || isProtectedParent}
            title={isProtectedParent ? '请选择具体项目子目录' : '使用当前浏览目录'}
            onClick={() => data?.current && onSelect(data.current)}
          >
            {isProtectedParent ? '请选择具体项目子目录' : '使用当前目录'}
          </button>
        </div>
      </div>
    </Sheet>
  )
}

export function WorkbenchPage({ ticketId }: { ticketId?: string }) {
  const isMobile = useMediaQuery('(max-width: 959px)')
  const { board, skew, live: boardLive } = useLive()
  useTick()

  const initialPrefs = useMemo(() => loadWorkbenchPrefs(), [])
  const [customTitles, setCustomTitles] = useState<Record<string, string>>(loadCustomTitles)

  const fleetPoll = usePoll<WorkbenchFleetResponse>('api/workbench/fleet', 4000)
  const [engineFilter, setEngineFilter] = useState<string>('all')
  const [fleetQuery, setFleetQuery] = useState('')
  const fleetSearchRef = useRef<HTMLInputElement>(null)
  const [selectedId, setSelectedId] = useState<string>(ticketId || '')
  const deletedTicketIds = useRef(new Set<string>())
  const [composingNew, setComposingNew] = useState<boolean>(false)
  const [inspectorOpen, setInspectorOpen] = useState<boolean>(() => {
    try { return localStorage.getItem('sa_wb_inspector') === '1' } catch { return false }
  })
  const [inspectorTab, setInspectorTab] = useState<'terminal' | 'diff' | 'files' | 'preview'>('terminal')
  const [mobilePane, setMobilePane] = useState<'stream' | 'terminal' | 'diff' | 'files' | 'preview'>('stream')
  const [fileJumpTarget, setFileJumpTarget] = useState<FileJumpTarget | null>(null)
  const [fleetSheetOpen, setFleetSheetOpen] = useState(false)
  const [recordTarget, setRecordTarget] = useState<RecordTarget>()
  const [sessionSheetOpen, setSessionSheetOpen] = useState(false)
  const [deliverablesSheetOpen, setDeliverablesSheetOpen] = useState(false)

  // Modal states
  const [compareOpen, setCompareOpen] = useState(false)
  const [handoffOpen, setHandoffOpen] = useState(false)
  const [dirBrowserTarget, setDirBrowserTarget] = useState<null | 'new'>(null)

  // Claude 桌面版新对话直聊草稿状态（支持模型 / 思考等级 / 自定义目录与偏好持久化）
  const modelsPoll = usePoll<{ default?: string; autoSelect?: boolean; items?: ConsoleModelOption[] }>('api/models', 60000)
  const projectsPoll = usePoll<any>('api/projects', 60000)
  const runnersPoll = usePoll<{ items?: RunnerDescriptor[]; scripts?: { id: string; description: string }[] }>('api/runners', 60000)
  const [newRunnerId, setNewRunnerId] = useState(initialPrefs.runnerId)
  const [newScriptId, setNewScriptId] = useState('workspace-manifest')
  const [newWsMode, setNewWsMode] = useState<WorkspaceChoiceMode>(initialPrefs.wsMode)
  const [newProjectId, setNewProjectId] = useState(initialPrefs.projectId)
  const [newProjectMode, setNewProjectMode] = useState<'worktree' | 'copy' | 'direct'>(initialPrefs.projectMode)
  const [newCustomDir, setNewCustomDir] = useState(initialPrefs.customDir)
  const [modelByRunner, setModelByRunner] = useState<Record<string, string>>(initialPrefs.modelByRunner)
  const newModel = modelByRunner[newRunnerId] ?? ''
  const setNewModel = useCallback((m: string) => {
    setModelByRunner(prev => ({ ...prev, [newRunnerId]: m }))
  }, [newRunnerId])
  const [newThinkingLevel, setNewThinkingLevel] = useState<ThinkingLevel | ''>(initialPrefs.thinkingLevel)
  const [newPermissionMode, setNewPermissionMode] = useState<RunnerPermissionMode | ''>(initialPrefs.permissionMode)
  const [steerMode, setSteerMode] = useState<'steer' | 'follow_up'>(initialPrefs.steerMode)
  const [quickMenuOpen, setQuickMenuOpen] = useState(false)
  const quickMenuRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!quickMenuOpen) return
    const onDown = (e: globalThis.MouseEvent) => {
      if (quickMenuRef.current && !quickMenuRef.current.contains(e.target as Node)) setQuickMenuOpen(false)
    }
    const onKey = (e: globalThis.KeyboardEvent) => { if (e.key === 'Escape') setQuickMenuOpen(false) }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey) }
  }, [quickMenuOpen])
  const [newPrompt, setNewPrompt] = useState('')
  const [newAttachments, setNewAttachments] = useState<WorkbenchAttachmentDraft[]>([])
  const [newDragging, setNewDragging] = useState(false)
  const newTextareaRef = useRef<HTMLTextAreaElement>(null)
  const newFileRef = useRef<HTMLInputElement>(null)

  // 乐观用户消息（发送后 0ms 展示气泡，待服务端步进返回相同原文后自动去重）
  const [optimisticMsgs, setOptimisticMsgs] = useState<OptimisticUserMessage[]>([])

  useEffect(() => {
    try { localStorage.setItem('sa_wb_inspector', inspectorOpen ? '1' : '0') } catch { /* ignore */ }
  }, [inspectorOpen])

  // 统一持久化工作台启动与追问偏好
  useEffect(() => {
    saveWorkbenchPrefs({
      runnerId: newRunnerId,
      modelByRunner,
      thinkingLevel: newThinkingLevel,
      permissionMode: newPermissionMode,
      wsMode: newWsMode,
      projectId: newProjectId,
      projectMode: newProjectMode,
      customDir: newCustomDir,
      steerMode,
    })
  }, [newRunnerId, modelByRunner, newThinkingLevel, newPermissionMode, newWsMode, newProjectId, newProjectMode, newCustomDir, steerMode])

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

  const history = useWorkbenchHistory(fleetPoll.d?.items, fleetQuery, engineFilter)
  const allItems = history.items
  const displayTitleOf = useCallback((item?: { ticketId?: string; title?: string }) => {
    if (!item?.ticketId) return item?.title || ''
    return customTitles[item.ticketId] || item.title || ''
  }, [customTitles])

  const filteredItems = useMemo(() => {
    const q = fleetQuery.trim().toLowerCase()
    return allItems.filter(item => (!history.favoritesOnly || history.favorites.has(item.ticketId))
      && (engineFilter === 'all' || item.runnerId === engineFilter)
      && matchesFleetQuery(item, displayTitleOf(item), q))
  }, [allItems, engineFilter, fleetQuery, displayTitleOf, history.favoritesOnly, history.favorites])

  const activeId = useMemo(() => {
    if (composingNew) return ''
    // 优先锁定用户已显式选中或新建返回的 selectedId，避免新工单尚未进入 fleetPoll 列表前退回旧工单导致串会话
    if (selectedId) return selectedId
    if (ticketId) return ticketId
    // 搜索只是筛侧栏，不隐式换会话或改动用户正在写的草稿。
    const currentFleet = (fleetPoll.d?.items ?? []).filter(item => !deletedTicketIds.current.has(item.ticketId))
    const firstRun = currentFleet.find(i => i.status === 'open' && !i.needsPerson)
    return firstRun?.ticketId ?? currentFleet[0]?.ticketId ?? ''
  }, [composingNew, selectedId, ticketId, fleetPoll.d?.items])

  useEffect(() => {
    // Don't leave it on a rolling 'first running' selection after the initial load.
    if (!composingNew && !ticketId && !selectedId && activeId) {
      setSelectedId(previous => previous || activeId)
    }
  }, [composingNew, ticketId, selectedId, activeId])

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

  const startNewChat = useCallback((presetRunner?: string) => {
    setComposingNew(true)
    setSelectedId('')
    setFleetSheetOpen(false)
    setSessionSheetOpen(false)
    setDeliverablesSheetOpen(false)
    setMobilePane('stream')
    if (presetRunner) setNewRunnerId(presetRunner)
    if (location.hash !== '#/workbench') location.hash = '#/workbench'
    setTimeout(() => newTextareaRef.current?.focus(), 40)
  }, [])

  const openInspectorTab = useCallback((tab: 'terminal' | 'diff' | 'files' | 'preview') => {
    if (isMobile) {
      setMobilePane(tab)
      return
    }
    setInspectorTab(tab)
    setInspectorOpen(true)
  }, [isMobile])

  const openFileInInspector = useCallback((relPath: string, scope?: TicketFileScope) => {
    setFileJumpTarget({ path: relPath, ...(scope ? { scope } : {}), nonce: Date.now() })
    openInspectorTab('files')
  }, [openInspectorTab])

  // Active ticket live streams + details
  const {
    steps,
    live: stepLive,
    hasMore: hasOlderSteps,
    loadingMore: loadingOlderSteps,
    loadOlder: loadOlderSteps,
    streamingThought,
    streamingText,
    liveToolOutput,
    liveUsage,
  } = useSteps(activeId)
  const ticketPoll = usePoll<any>(activeId ? `api/tickets/${encodeURIComponent(activeId)}` : '', 6000)
  const isActiveRunning = Boolean(activeItem && activeItem.status === 'open' && !activeItem.needsPerson)
  const terminalVisible = Boolean(
    activeId && !composingNew && (isMobile ? mobilePane === 'terminal' : (inspectorOpen && inspectorTab === 'terminal')),
  )
  const term = useSegmentedTerminal(activeId, terminalVisible, isActiveRunning)
  const termScreenRef = useRef<HTMLDivElement>(null)
  const termOlderAnchorRef = useRef<{ scrollHeight: number; scrollTop: number } | null>(null)
  const [termAutoScroll, setTermAutoScroll] = useState(true)

  const timelineEndRef = useRef<HTMLDivElement>(null)
  const streamScrollRef = useRef<HTMLDivElement>(null)
  const streamInnerRef = useRef<HTMLDivElement>(null)
  const streamOlderAnchorRef = useRef<{ scrollHeight: number; scrollTop: number } | null>(null)
  const needInstantBottomRef = useRef(true)
  const streamProgrammaticScrollRef = useRef(false)
  const streamLastTopRef = useRef(0)
  const [autoScroll, setAutoScroll] = useState(true)
  const autoScrollRef = useRef(true)
  autoScrollRef.current = autoScroll
  const [expandedTurnIds, setExpandedTurnIds] = useState<string[]>([])
  const [expandAllHistory, setExpandAllHistory] = useState(false)

  useEffect(() => {
    setExpandedTurnIds([])
    setExpandAllHistory(false)
    setAutoScroll(true)
    setTermAutoScroll(true)
    needInstantBottomRef.current = true
    streamOlderAnchorRef.current = null
    termOlderAnchorRef.current = null
  }, [activeId])

  useEffect(() => {
    if (isMobile && mobilePane === 'stream') {
      needInstantBottomRef.current = true
      setAutoScroll(true)
    }
  }, [isMobile, mobilePane])

  useEffect(() => {
    if (terminalVisible) setTermAutoScroll(true)
  }, [terminalVisible])

  const expandedTurnSet = useMemo(() => new Set(expandedTurnIds), [expandedTurnIds])
  const toggleHistoryTurn = useCallback((turnId: string, needLoadOlder: boolean) => {
    setExpandedTurnIds(prev => (prev.includes(turnId) ? prev.filter(x => x !== turnId) : [...prev, turnId]))
    if (needLoadOlder) void loadOlderSteps()
  }, [loadOlderSteps])

  const handleLoadOlderSteps = useCallback(() => {
    const el = streamScrollRef.current
    if (el) {
      streamOlderAnchorRef.current = { scrollHeight: el.scrollHeight, scrollTop: el.scrollTop }
    }
    needInstantBottomRef.current = false
    setAutoScroll(false)
    void loadOlderSteps()
  }, [loadOlderSteps])

  const handleLoadOlderTerminal = useCallback(() => {
    if (!term.hasMore || term.loadingOlder) return
    const el = termScreenRef.current
    if (el) {
      termOlderAnchorRef.current = { scrollHeight: el.scrollHeight, scrollTop: el.scrollTop }
    }
    setTermAutoScroll(false)
    void term.loadOlder()
  }, [term.hasMore, term.loadingOlder, term.loadOlder])

  const activeOptimistics = useMemo(
    () => optimisticMsgs.filter(m => m.ticketId === activeId),
    [optimisticMsgs, activeId],
  )

  // 兜底校验证券详情归属当前 activeId，防止切会话瞬间残留前一工单数据
  const detail = ticketPoll.d && (!activeId || !ticketPoll.d.id || ticketPoll.d.id === activeId)
    ? ticketPoll.d
    : undefined
  const conversationBlocks = useMemo(
    () => buildConversationBlocks({
      steps,
      prompt: detail?.prompt,
      inputs: detail?.inputs,
      optimisticMsgs: activeOptimistics,
      isRunning: isActiveRunning,
      streamingThought,
      streamingText,
      fallbackRunnerId: activeItem?.runnerId ?? detail?.runnerId,
    }),
    [steps, detail?.prompt, detail?.inputs, activeOptimistics, isActiveRunning, streamingThought, streamingText, activeItem?.runnerId, detail?.runnerId],
  )
  const conversationTurns = useMemo(() => groupConversationTurns(conversationBlocks), [conversationBlocks])
  const olderTurnCount = Math.max(0, conversationTurns.length - DEFAULT_EXPANDED_TURNS)
  const collapsedTurnCount = useMemo(() => {
    if (expandAllHistory || olderTurnCount === 0) return 0
    let count = 0
    for (let i = 0; i < conversationTurns.length - DEFAULT_EXPANDED_TURNS; i += 1) {
      const t = conversationTurns[i]!
      if (!t.isLive && !expandedTurnSet.has(t.id)) count += 1
    }
    return count
  }, [conversationTurns, olderTurnCount, expandAllHistory, expandedTurnSet])

  // 当 steps / detail.inputs 已落库同步后清理对应的本地乐观消息，避免内存累积
  useEffect(() => {
    if (!activeId || activeOptimistics.length === 0) return
    const syncedNorms = new Set<string>()
    for (const s of steps) {
      if (s.kind === 'user') syncedNorms.add(normText(unwrapUserInstructionText(s.detail || s.summary || '').text))
    }
    if (detail?.prompt?.text) syncedNorms.add(normText(detail.prompt.text))
    for (const inp of detail?.inputs ?? []) {
      const p = parseTicketUserInput(inp)
      if (p) syncedNorms.add(normText(p.text))
    }
    const remaining = optimisticMsgs.filter(m => m.ticketId !== activeId || !syncedNorms.has(normText(m.text)))
    if (remaining.length !== optimisticMsgs.length) setOptimisticMsgs(remaining)
  }, [activeId, activeOptimistics.length, optimisticMsgs, steps, detail?.prompt?.text, detail?.inputs])

  const scrollStreamToBottom = useCallback((instant = true) => {
    const el = streamScrollRef.current
    if (el) {
      streamProgrammaticScrollRef.current = true
      el.scrollTop = el.scrollHeight
      streamLastTopRef.current = el.scrollTop
      window.requestAnimationFrame?.(() => {
        streamProgrammaticScrollRef.current = false
      })
    } else {
      timelineEndRef.current?.scrollIntoView?.({ behavior: instant ? 'auto' : 'smooth', block: 'end' })
    }
  }, [])

  useLayoutEffect(() => {
    const el = streamScrollRef.current
    if (streamOlderAnchorRef.current && !loadingOlderSteps && el) {
      const anchor = streamOlderAnchorRef.current
      streamOlderAnchorRef.current = null
      const delta = el.scrollHeight - anchor.scrollHeight
      if (delta > 0) el.scrollTop = anchor.scrollTop + delta
      return
    }
    if (!autoScroll && !needInstantBottomRef.current) return
    scrollStreamToBottom(true)
    const rafId = window.requestAnimationFrame?.(() => {
      if (autoScrollRef.current || needInstantBottomRef.current) scrollStreamToBottom(true)
      if (steps.length > 0 || detail) needInstantBottomRef.current = false
    })
    return () => {
      if (typeof rafId === 'number') window.cancelAnimationFrame?.(rafId)
    }
  }, [activeId, mobilePane, conversationBlocks.length, steps.length, loadingOlderSteps, detail?.id, streamingText, streamingThought, autoScroll, scrollStreamToBottom])

  useEffect(() => {
    const inner = streamInnerRef.current
    if (!inner || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => {
      if (streamOlderAnchorRef.current) return
      if (autoScrollRef.current || needInstantBottomRef.current) {
        scrollStreamToBottom(true)
      }
    })
    ro.observe(inner)
    // 输入框增高、软键盘弹出或分栏调整时，内容高度可能没变，滚动视口却变了。
    if (streamScrollRef.current) ro.observe(streamScrollRef.current)
    return () => ro.disconnect()
  }, [activeId, mobilePane, isMobile, scrollStreamToBottom])

  // Composer (Steer / Follow-up) + 运行中/追问实时模型与思考等级切换
  const [steerText, setSteerText, removeSteerText] = useWorkbenchDraftField(activeId, '')
  const [steerAttachments, setSteerAttachments, removeSteerAttachments] = useWorkbenchDraftField(activeId, EMPTY_WORKBENCH_ATTACHMENTS)
  const [showChatRevision, setShowChatRevision] = useState(0)
  const [steerDragging, setSteerDragging] = useState(false)
  const steerTextareaRef = useRef<HTMLTextAreaElement>(null)
  const steerFileRef = useRef<HTMLInputElement>(null)
  const { busy, run } = useAction()

  const activeRunnerId = activeItem?.runnerId ?? detail?.runnerId ?? 'pi'
  const backendActiveModel = activeItem?.model || detail?.model?.ref || liveUsage?.model || ''
  const backendActiveThinking = (activeItem?.thinkingLevel || detail?.thinkingLevel || '') as ThinkingLevel | ''
  const backendActivePermission = (activeItem?.permissionMode || detail?.permissionMode || '') as RunnerPermissionMode | ''

  const [sessionModel, setSessionModel] = useState('')
  const [sessionThinking, setSessionThinking] = useState<ThinkingLevel | ''>('')
  const [sessionPermission, setSessionPermission] = useState<RunnerPermissionMode | ''>('')
  const dirtyConfigRef = useRef<{ ticketId: string; modelDirty: boolean; thinkingDirty: boolean; permissionDirty: boolean }>({
    ticketId: '',
    modelDirty: false,
    thinkingDirty: false,
    permissionDirty: false,
  })

  useEffect(() => {
    setSessionSheetOpen(false)
    setDeliverablesSheetOpen(false)
    if (dirtyConfigRef.current.ticketId !== activeId) {
      dirtyConfigRef.current = { ticketId: activeId, modelDirty: false, thinkingDirty: false, permissionDirty: false }
      setSessionModel(backendActiveModel)
      setSessionThinking(backendActiveThinking)
      setSessionPermission(backendActivePermission)
      setFileJumpTarget(null)
      setAutoScroll(true)
      return
    }
    if (!dirtyConfigRef.current.modelDirty) setSessionModel(backendActiveModel)
    if (!dirtyConfigRef.current.thinkingDirty) setSessionThinking(backendActiveThinking)
    if (!dirtyConfigRef.current.permissionDirty) setSessionPermission(backendActivePermission)
  }, [activeId, backendActiveModel, backendActiveThinking, backendActivePermission])

  const addDraftFiles = useCallback(async (
    files: FileList | File[],
    setter: React.Dispatch<React.SetStateAction<WorkbenchAttachmentDraft[]>>,
    targetTicketId?: string,
  ) => {
    const list = Array.from(files)
    if (list.length === 0) return

    for (const f of list) {
      if (f.size > MAX_WB_ATTACHMENT_BYTES) {
        toast(`文件「${f.name}」超过 25 MB 上限`, true)
        continue
      }
      const tempId = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
      const guessImg = (f.type || '').startsWith('image/') && !/svg/i.test(f.type || '')
      let exceeded = false
      setter(prev => {
        if (prev.length >= 6) {
          exceeded = true
          return prev
        }
        return [
          ...prev,
          {
            id: tempId,
            name: f.name || (guessImg ? 'screenshot.png' : 'attachment.bin'),
            savedName: f.name || 'attachment.bin',
            mimeType: f.type || 'application/octet-stream',
            size: f.size,
            isImage: guessImg,
            staged: !targetTicketId,
            hostPath: '',
            workspaceRelPath: '',
            containerPath: '',
            uploading: true,
          },
        ]
      })
      if (exceeded) {
        toast('单次最多附带 6 个附件', true)
        break
      }

      try {
        const [uploaded, textPreview] = await Promise.all([
          uploadWorkbenchAttachment(f, targetTicketId),
          readSmallTextPreview(f),
        ])
        setter(prev => prev.map(item => (item.id === tempId
          ? {
              id: tempId,
              name: uploaded.name,
              savedName: uploaded.savedName,
              mimeType: uploaded.mimeType,
              size: uploaded.size,
              isImage: uploaded.isImage,
              staged: uploaded.staged,
              ...(uploaded.stageId ? { stageId: uploaded.stageId } : {}),
              hostPath: uploaded.hostPath,
              workspaceRelPath: uploaded.workspaceRelPath,
              containerPath: uploaded.containerPath,
              previewUrl: uploaded.previewUrl,
              ...(textPreview ? { textPreview } : {}),
              uploading: false,
            }
          : item)))
        toast(`已上传${uploaded.isImage ? '图片' : '文件'}「${uploaded.savedName}」`)
      } catch (e: any) {
        setter(prev => prev.filter(item => item.id !== tempId))
        toast(e?.message || `上传「${f.name}」失败`, true)
      }
    }
  }, [])

  const insertFileRefToComposer = useCallback((refText: string) => {
    setSteerText(prev => {
      const clean = refText.trim()
      if (!clean) return prev
      const needSpace = prev.length > 0 && !/\s$/.test(prev)
      return `${prev}${needSpace ? ' ' : ''}${clean} `
    })
    if (isMobile) setMobilePane('stream')
    else setShowChatRevision(value => value + 1)
    toast('已将文件引用插入输入框')
    setTimeout(() => {
      syncTextareaHeight(steerTextareaRef.current)
      steerTextareaRef.current?.focus()
    }, 20)
  }, [isMobile, setSteerText])

  const sendSteer = () => {
    if (steerAttachments.some(a => a.uploading)) {
      toast('附件仍在上传中，请稍候…', true)
      return
    }
    const finalPayload = appendAttachmentsToText(steerText, steerAttachments)
    if (!activeId || !finalPayload || busy) return
    const rawDraft = steerText
    const prevAtts = steerAttachments
    const tag = isActiveRunning ? (steerMode === 'steer' ? '实时改向' : '排队追问') : '追加追问'
    const optId = `opt_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
    setOptimisticMsgs(prev => [...prev, { id: optId, ticketId: activeId, at: new Date().toISOString(), tag, text: finalPayload }])
    setSteerText('')
    setSteerAttachments(EMPTY_WORKBENCH_ATTACHMENTS)
    if (steerTextareaRef.current) steerTextareaRef.current.style.height = '44px'
    setAutoScroll(true)

    const nextModel = sessionModel.trim()
    const nextThinking = sessionThinking
    const nextPermission = sessionPermission

    void run(async () => {
      try {
        await post(`api/workbench/tickets/${encodeURIComponent(activeId)}/steer`, {
          text: finalPayload,
          mode: steerMode,
          ...(nextModel ? { model: nextModel } : {}),
          ...(nextThinking ? { thinkingLevel: nextThinking } : {}),
          ...(nextPermission ? { permissionMode: nextPermission } : {}),
        })
        if (dirtyConfigRef.current.ticketId === activeId) {
          dirtyConfigRef.current = { ticketId: activeId, modelDirty: false, thinkingDirty: false, permissionDirty: false }
        }
        fleetPoll.reload()
        ticketPoll.reload()
      } catch (err) {
        setOptimisticMsgs(prev => prev.filter(m => m.id !== optId))
        // Captured setters target the submitter's ticket, even if navigation happened while waiting.
        setSteerText(current => !rawDraft || current === rawDraft ? current : current ? rawDraft + '\n\n' + current : rawDraft)
        setSteerAttachments(current => [...prevAtts.filter(old => !current.some(item => item.id === old.id)), ...current])
        throw err
      }
    }, isActiveRunning ? (steerMode === 'steer' ? '已发送实时改向指令' : '已加入排队指令') : '已发送续跑指令')
  }

  // 直接从新对话画布发起新任务（透传 runnerId / model / thinkingLevel / projectId 或 customDir / attachmentStageIds）
  const submitNewChat = () => {
    if (newAttachments.some(a => a.uploading)) {
      toast('附件仍在上传中，请稍候…', true)
      return
    }
    const finalPayload = appendAttachmentsToText(newPrompt, newAttachments)
    if (!finalPayload || busy) return
    if (newWsMode === 'custom' && !newCustomDir.trim()) {
      toast('请填写或浏览选择宿主机自定义目录', true)
      return
    }
    const cleanModel = newModel.trim()
    const stageIds = newAttachments.map(a => a.stageId).filter((s): s is string => Boolean(s))
    void run(async () => {
      const r = await post('api/tickets', {
        text: finalPayload,
        ...(cleanModel ? { model: cleanModel } : {}),
        ...(newThinkingLevel ? { thinkingLevel: newThinkingLevel } : {}),
        ...(newPermissionMode && newRunnerId !== 'script' ? { permissionMode: newPermissionMode } : {}),
        ...(newWsMode === 'project' && newProjectId ? { projectId: newProjectId, projectMode: newProjectMode } : {}),
        ...(newWsMode === 'custom' && newCustomDir.trim() ? { customDir: newCustomDir.trim() } : {}),
        ...(newRunnerId && newRunnerId !== 'pi' ? { runnerId: newRunnerId } : {}),
        ...(newRunnerId === 'script' ? { scriptId: newScriptId } : {}),
        ...(stageIds.length > 0 ? { attachmentStageIds: stageIds } : {}),
      })
      const createdId: string = r?.ticketId ?? r?.id ?? ''
      setNewPrompt('')
      setNewAttachments([])
      if (newTextareaRef.current) newTextareaRef.current.style.height = '44px'
      if (createdId) {
        setOptimisticMsgs(prev => [...prev, {
          id: `opt_init_${Date.now()}`,
          ticketId: createdId,
          at: new Date().toISOString(),
          tag: '初始任务',
          text: finalPayload,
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
    if (e.key === 'Enter' && (!e.shiftKey || e.ctrlKey || e.metaKey)) {
      e.preventDefault()
      onSend()
    }
  }

  // 工作台全局快捷键（不与 AppShell 的 Ctrl+K 冲突）
  useEffect(() => {
    const onGlobalKey = (e: globalThis.KeyboardEvent) => {
      if (hasOpenSheet()) return
      const target = e.target as HTMLElement | null
      const inInput = Boolean(
        target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable),
      )
      if (e.altKey && !e.ctrlKey && !e.metaKey && e.key.toLowerCase() === 'n') {
        e.preventDefault()
        startNewChat()
      } else if (e.altKey && !e.ctrlKey && !e.metaKey && e.key.toLowerCase() === 'i' && !isMobile && activeId && !composingNew) {
        e.preventDefault()
        setInspectorOpen(v => !v)
      } else if (!inInput && e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault()
        fleetSearchRef.current?.focus()
      }
    }
    window.addEventListener('keydown', onGlobalKey)
    return () => window.removeEventListener('keydown', onGlobalKey)
  }, [startNewChat, isMobile, activeId, composingNew])

  const renameSession = async (item: WorkbenchFleetItem) => {
    const cur = customTitles[item.ticketId] || item.title
    const next = await promptAction('输入新的会话显示名称（留空并确定可恢复默认标题）：', {
      title: '重命名会话',
      placeholder: item.title,
      defaultValue: cur,
      okLabel: '保存名称',
    })
    if (next === null) return
    const trimmed = next.trim()
    setCustomTitles(prev => {
      const updated = { ...prev }
      if (trimmed) updated[item.ticketId] = trimmed
      else delete updated[item.ticketId]
      saveCustomTitles(updated)
      return updated
    })
    toast(trimmed ? '会话已重命名' : '已恢复默认会话标题')
  }

  const deleteSession = async (item: WorkbenchFleetItem) => {
    const isRun = item.status === 'open' && !item.needsPerson
    const label = customTitles[item.ticketId] || item.title
    const ok = await confirmAction(
      isRun
        ? `任务「${label}」当前仍在运行中，删除将强制停止进程并清除记录与临时工作区文件（花费记录保留）。确认继续？`
        : `确认删除会话「${label}」？将清除任务记录和工作区文件，花费记录保留。`,
      { title: '删除会话', danger: true, okLabel: '确认删除' },
    )
    if (!ok) return
    await run(async () => {
      await del(`api/tickets/${encodeURIComponent(item.ticketId)}`, { deleteWorkspace: true, force: isRun })
      deletedTicketIds.current.add(item.ticketId)
      removeSteerText(item.ticketId)
      removeSteerAttachments(item.ticketId)
      history.remove(item.ticketId)
      setCustomTitles(prev => {
        if (!prev[item.ticketId]) return prev
        const next = { ...prev }
        delete next[item.ticketId]
        saveCustomTitles(next)
        return next
      })
      if (activeId === item.ticketId) {
        setSelectedId('')
        if (location.hash !== '#/workbench') location.hash = '#/workbench'
      }
      fleetPoll.reload()
    }, '会话已删除')
  }

  // Preview + Design Mode feedback state
  const previewFrameRef = useRef<HTMLIFrameElement>(null)
  const previews: Array<{
    port: number
    title: string
    url: string
    active: boolean
    kind?: 'port' | 'static'
    entryFile?: string
  }> = detail?.previews ?? []
  const [previewIdx, setPreviewIdx] = useState(0)
  const [previewFrameNonce, setPreviewFrameNonce] = useState(0)
  const [scanningPreview, setScanningPreview] = useState(false)
  const currentPreview = previews[previewIdx] ?? previews[0]
  const [designPickActive, setDesignPickActive] = useState(false)
  const previewDraftScope = activeId ? JSON.stringify([activeId, currentPreview?.url ?? '']) : ''
  const [designSelector, setDesignSelector] = useWorkbenchDraftField(previewDraftScope, '')
  const [designFeedback, setDesignFeedback] = useWorkbenchDraftField(previewDraftScope, '')
  const [designPickedMeta, setDesignPickedMeta] = useState<{
    tag?: string
    text?: string
    rect?: { x: number; y: number; width: number; height: number }
  } | null>(null)

  useEffect(() => { setPreviewIdx(0) }, [activeId])
  useEffect(() => { setDesignPickedMeta(null) }, [previewDraftScope])

  useEffect(() => {
    if (!designPickActive) return
    const onMsg = (ev: MessageEvent) => {
      if (!previewFrameRef.current || ev.source !== previewFrameRef.current.contentWindow) return
      const data = ev.data
      if (!data || typeof data !== 'object' || data.type !== 'sa-design-pick') return
      if (typeof data.selector === 'string' && data.selector.trim()) {
        setDesignSelector(data.selector.trim())
        setDesignPickedMeta({
          ...(typeof data.tag === 'string' ? { tag: data.tag } : {}),
          ...(typeof data.text === 'string' && data.text ? { text: data.text.slice(0, 120) } : {}),
          ...(data.rect && typeof data.rect === 'object' ? { rect: data.rect } : {}),
        })
        toast(`已拾取元素：${data.selector}`)
      }
    }
    window.addEventListener('message', onMsg)
    return () => window.removeEventListener('message', onMsg)
  }, [designPickActive, setDesignSelector])

  const prevPreviewRef = useRef<{ ticketId: string; count: number }>({ ticketId: '', count: 0 })
  useEffect(() => {
    if (!activeId) {
      prevPreviewRef.current = { ticketId: '', count: 0 }
      return
    }
    if (detail?.id !== activeId) return
    const count = previews.length
    const prev = prevPreviewRef.current
    if (prev.ticketId !== activeId) {
      prevPreviewRef.current = { ticketId: activeId, count }
      return
    }
    if (prev.count === 0 && count > 0) {
      if (typeof window !== 'undefined' && window.innerWidth >= 1024) {
        setInspectorTab('preview')
        setInspectorOpen(true)
      }
    }
    prevPreviewRef.current = { ticketId: activeId, count }
  }, [activeId, detail?.id, previews.length])

  const scanTicketPreview = async () => {
    if (!activeId || scanningPreview) return
    setScanningPreview(true)
    try {
      const res = await post<{ ok: boolean; registered: boolean; previews?: typeof previews }>(
        `api/tickets/${encodeURIComponent(activeId)}/preview/scan`,
        {},
      )
      ticketPoll.reload()
      fleetPoll.reload()
      if ((res?.previews?.length ?? 0) > 0) {
        setPreviewFrameNonce(n => n + 1)
        toast(res.registered ? '已扫描并开启网页预览' : '已刷新当前网页预览')
      } else {
        toast('暂未发现新的静态网页或正在监听的预览端口')
      }
    } catch (e: any) {
      toast(e?.message || '扫描网页预览失败')
    } finally {
      setScanningPreview(false)
    }
  }

  const sendDesignFeedback = () => {
    if (!activeId || !designSelector.trim() || !designFeedback.trim()) return
    void run(async () => {
      await post('api/workbench/design-feedback', {
        ticketId: activeId,
        ...(currentPreview?.url ? { url: currentPreview.url } : {}),
        selector: designSelector.trim(),
        ...(designPickedMeta?.tag ? { tagName: designPickedMeta.tag } : {}),
        ...(designPickedMeta?.text ? { textSnippet: designPickedMeta.text } : {}),
        ...(designPickedMeta?.rect ? { rect: designPickedMeta.rect } : {}),
        feedback: designFeedback.trim(),
      })
      setDesignFeedback(previous => previous === designFeedback ? '' : previous)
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

  const deliverables: Array<{ path: string; size?: number; kind?: string }> = detail?.deliverables ?? []
  const curRunner = engineMeta(activeRunnerId)
  const curSessionId = activeItem?.externalSessionId
  const curCwd = activeItem?.cwd || detail?.cwd

  const availableRunners: RunnerDescriptor[] = useMemo(() => {
    const fromRunners = runnersPoll.d?.items ?? []
    const fromFleet = fleetPoll.d?.runners ?? []
    if (fromRunners.length > 0) return fromRunners
    if (fromFleet.length > 0) return fromFleet
    return Object.entries(ENGINE_META).map(([id, m]) => ({
      id,
      name: m.label,
      kind: id === 'script' ? 'script' : 'agent',
      available: true,
      supportsThinking: id !== 'script',
      thinkingLevels: FALLBACK_THINKING_BY_RUNNER[id] ?? [],
      supportsCustomDir: true,
    }))
  }, [runnersPoll.d?.items, fleetPoll.d?.runners])

  const gatewayModels: ConsoleModelOption[] = modelsPoll.d?.items ?? []
  const readyProjects = (projectsPoll.d?.items ?? []).filter((p: any) => p.status === 'ready')

  const selectedNewRunner = availableRunners.find(r => r.id === newRunnerId)
  const newSupportedThinking = useMemo(
    () => getSupportedThinkingLevels(newRunnerId, availableRunners, newModel, gatewayModels),
    [newRunnerId, availableRunners, newModel, gatewayModels],
  )
  const activeSupportedThinking = useMemo(
    () => getSupportedThinkingLevels(activeRunnerId, availableRunners, sessionModel, gatewayModels),
    [activeRunnerId, availableRunners, sessionModel, gatewayModels],
  )
  const newSupportedPermissions = useMemo(
    () => getSupportedPermissionModes(newRunnerId, availableRunners),
    [newRunnerId, availableRunners],
  )
  const activeSupportedPermissions = useMemo(
    () => getSupportedPermissionModes(activeRunnerId, availableRunners),
    [activeRunnerId, availableRunners],
  )

  useEffect(() => {
    if (newThinkingLevel && newSupportedThinking.length > 0 && !newSupportedThinking.includes(newThinkingLevel)) {
      setNewThinkingLevel('')
    } else if (newThinkingLevel && newSupportedThinking.length === 0) {
      setNewThinkingLevel('')
    }
  }, [newThinkingLevel, newSupportedThinking])

  useEffect(() => {
    if (newPermissionMode && newSupportedPermissions.length > 0 && !newSupportedPermissions.includes(newPermissionMode)) {
      setNewPermissionMode('')
    } else if (newPermissionMode && newSupportedPermissions.length === 0) {
      setNewPermissionMode('')
    }
  }, [newPermissionMode, newSupportedPermissions])

  const liveTerminalTail = useMemo(() => {
    if (!isActiveRunning || !liveToolOutput?.text) return ''
    const lastChunkText = term.chunks[term.chunks.length - 1]?.text ?? ''
    if (lastChunkText.endsWith(liveToolOutput.text)) return ''
    return liveToolOutput.text
  }, [term.chunks, isActiveRunning, liveToolOutput?.text])

  const mergedTerminalText = useMemo(() => {
    const base = term.chunks.map(c => c.text).join('')
    if (!liveTerminalTail) return base
    return `${base}${base && !base.endsWith('\n') ? '\n' : ''}${liveTerminalTail}`
  }, [term.chunks, liveTerminalTail])

  useLayoutEffect(() => {
    if (!terminalVisible) return
    const el = termScreenRef.current
    if (!el) return
    if (termOlderAnchorRef.current && !term.loadingOlder) {
      const anchor = termOlderAnchorRef.current
      termOlderAnchorRef.current = null
      const delta = el.scrollHeight - anchor.scrollHeight
      if (delta > 0) el.scrollTop = anchor.scrollTop + delta
      return
    }
    if (termAutoScroll) {
      el.scrollTop = el.scrollHeight
    }
  }, [terminalVisible, term.initialVersion, term.chunks.length, term.loadingOlder, liveTerminalTail, termAutoScroll])

  const FleetList = (
    <div className="wb-fleet__list">
      <WorkbenchFleetGroups
        items={filteredItems}
        activeId={activeId}
        filterKey={history.filterKey}
        favoritesOnly={history.favoritesOnly}
        onFavoritesChange={history.setFavoritesOnly}
        onRecords={setRecordTarget}
        renderItem={item => (
          <FleetCard
            key={item.ticketId}
            item={item}
            displayTitle={displayTitleOf(item)}
            favorite={history.favorites.has(item.ticketId)}
            onToggleFavorite={() => history.toggleFavorite(item.ticketId)}
            selected={!composingNew && item.ticketId === activeId}
            skew={skew}
            onSelect={() => { history.rememberSelection(item); pickTicket(item.ticketId) }}
            onRename={() => void renameSession(item)}
            onDelete={() => void deleteSession(item)}
          />
        )}
      />
      {filteredItems.length === 0 && !history.loading && !history.failed && (
        <div className="wb-emptybox">
          <Empty>{history.favoritesOnly && !history.favorites.size
            ? '还没有收藏。点会话右上角的星标，保存在这台设备上。'
            : history.filterKey ? '没有找到匹配的会话，可尝试清空筛选条件。' : '暂无会话记录，可直接输入需求开启首个多引擎对话。'}</Empty>
          {history.filterKey && (
            <button type="button" className="btn small" onClick={() => { setFleetQuery(''); setEngineFilter('all'); history.setFavoritesOnly(false) }}>
              重置筛选
            </button>
          )}
        </div>
      )}
      <div className="wb-fleetgroup__history" aria-live="polite">
        {history.loading ? <span>{history.favoritesOnly ? '正在加载收藏…' : history.filterKey ? '正在搜索历史会话…' : '正在加载更早会话…'}</span>
          : history.failed ? (
            <>
              <span>{history.favoritesOnly ? '部分收藏暂时无法加载' : '历史会话加载失败'}</span>
              <button type="button" className="btn small" onClick={history.loadMore}>重试加载</button>
            </>
          ) : history.hasMore && allItems.length > 0 && (
            <button type="button" className="btn small" onClick={history.loadMore}>
              {history.filterKey ? '查看更多结果' : '加载更早会话'}
            </button>
          )}
      </div>
    </div>
  )

  const filterEngineIds = useMemo(() => {
    const ids = ['all', 'claude-code', 'codex', 'agy', 'pi', 'opencode', 'script']
    const known = new Set(ids)
    for (const r of availableRunners) {
      if (r.id && !known.has(r.id)) { ids.push(r.id); known.add(r.id) }
    }
    for (const item of allItems) {
      if (item.runnerId && !known.has(item.runnerId)) { ids.push(item.runnerId); known.add(item.runnerId) }
    }
    return ids
  }, [availableRunners, allItems])

  const engineFilterChips = (
    <div
      className="wb-filters"
      role="tablist"
      aria-label="按执行引擎筛选"
      onWheel={e => {
        const el = e.currentTarget
        if (el.scrollWidth > el.clientWidth && Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
          el.scrollLeft += e.deltaY
          e.preventDefault()
        }
      }}
    >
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
                  title={r.description || em.hint}
                >
                  <i className="wb-engselect__dot" />
                  <span>{em.label}</span>
                  {!r.available && <small>未就绪</small>}
                </button>
              )
            })}
          </div>
          <h1>这次想完成什么？</h1>
          <p className="meta">
            选一个引擎，描述任务。需要改代码时，可以关联项目或指定工作目录。
          </p>
        </div>

        {selectedNewRunner && !selectedNewRunner.available && (
          <div className="wb-engine-warn" role="status">
            <div>
              <b>引擎「{engineMeta(newRunnerId).label}」当前不可用：</b>
              <span>{selectedNewRunner.detail || '未检测到对应宿主机 CLI 或运行环境未就绪。'}</span>
            </div>
            <a className="btn small" href="#/tools">前往 AI 工具版本中心安装/配置 →</a>
          </div>
        )}

        <div
          className={`dir-box wb-newbox${newDragging ? ' is-dragging' : ''}`}
          onDragOver={e => { e.preventDefault(); setNewDragging(true) }}
          onDragLeave={() => setNewDragging(false)}
          onDrop={e => {
            e.preventDefault()
            setNewDragging(false)
            if (e.dataTransfer.files?.length) void addDraftFiles(e.dataTransfer.files, setNewAttachments)
          }}
        >
          {newAttachments.length > 0 && (
            <div className="dir-atts">
              {newAttachments.map(att => (
                <div key={att.id} className="dir-att">
                  {att.isImage && att.previewUrl ? (
                    <img className="dir-att__thumb" src={API(att.previewUrl)} alt={att.name} />
                  ) : (
                    <Icon name={att.isImage ? 'image' : 'paperclip'} size={14} />
                  )}
                  <span className="dir-att__name" title={att.savedName || att.name}>{att.savedName || att.name}</span>
                  <span className="meta">{att.uploading ? '上传中…' : bytes(att.size)}</span>
                  <button
                    type="button"
                    className="dir-att__rm"
                    aria-label={`移除 ${att.name}`}
                    onClick={() => setNewAttachments(list => list.filter(x => x.id !== att.id))}
                  >×</button>
                </div>
              ))}
            </div>
          )}
          <input
            ref={newFileRef}
            type="file"
            multiple
            style={{ display: 'none' }}
            onChange={e => {
              if (e.target.files?.length) void addDraftFiles(e.target.files, setNewAttachments)
              e.target.value = ''
            }}
          />
          <textarea
            ref={newTextareaRef}
            value={newPrompt}
            onChange={e => { setNewPrompt(e.target.value); syncTextareaHeight(e.target) }}
            onPaste={e => {
              const items = Array.from(e.clipboardData?.items ?? [])
              const files = items.filter(it => it.kind === 'file').map(it => it.getAsFile()).filter((f): f is File => f !== null)
              if (files.length > 0) {
                e.preventDefault()
                void addDraftFiles(files, setNewAttachments)
              }
            }}
            onKeyDown={e => onComposerKeyDown(e, submitNewChat)}
            placeholder={`向 ${engineMeta(newRunnerId).label} 发送任务，或粘贴/拖入日志与代码片段…（Enter / Ctrl+Enter 发送）`}
            rows={2}
          />

          <div className="wb-newbox__panel">
            <div className="wb-newbox__row">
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
                <ModelSelector
                  runnerId={newRunnerId}
                  runners={availableRunners}
                  gatewayModels={gatewayModels}
                  defaultGatewayModel={modelsPoll.d?.default}
                  value={newModel}
                  onChange={setNewModel}
                />
              )}

              <ThinkingLevelControl
                levels={newSupportedThinking}
                value={newThinkingLevel}
                onChange={setNewThinkingLevel}
              />

              <PermissionModeControl
                modes={newSupportedPermissions}
                value={newPermissionMode}
                onChange={setNewPermissionMode}
              />
            </div>

            <div className="wb-wspicker">
              <div className="wb-modeseg" role="tablist" aria-label="工作区目录模式">
                <button type="button" role="tab" className="wb-modebtn" aria-pressed={newWsMode === 'blank'} onClick={() => setNewWsMode('blank')}>
                  空白工作区
                </button>
                <button type="button" role="tab" className="wb-modebtn" aria-pressed={newWsMode === 'project'} onClick={() => setNewWsMode('project')}>
                  项目库项目
                </button>
                <button type="button" role="tab" className="wb-modebtn" aria-pressed={newWsMode === 'custom'} onClick={() => setNewWsMode('custom')}>
                  宿主机自定义目录
                </button>
              </div>

              {newWsMode === 'project' && (
                <div className="wb-wsdetail">
                  <select value={newProjectId} onChange={e => setNewProjectId(e.target.value)} aria-label="关联项目">
                    <option value="">请选择项目库项目…</option>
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
              )}

              {newWsMode === 'custom' && (
                <div className="wb-wsdetail wb-dirrow">
                  <input
                    className="mono"
                    value={newCustomDir}
                    onChange={e => setNewCustomDir(e.target.value)}
                    placeholder="填写或浏览宿主机项目目录（如 /home/user/repo）"
                    aria-label="宿主机自定义目录"
                  />
                  <button type="button" className="btn small" onClick={() => setDirBrowserTarget('new')}>
                    浏览目录
                  </button>
                </div>
              )}
            </div>
          </div>

          <div className="wb-newbox__bar">
            <div className="wb-newbox__ctrls">
              <button
                type="button"
                className="wb-chip"
                disabled={busy}
                title="上传任意文件或图片（最大 25 MB，真实存入工作区，支持直接粘贴或拖拽）"
                onClick={() => newFileRef.current?.click()}
              >
                <Icon name="paperclip" size={13} />
                <span>附件{newAttachments.length > 0 ? ` (${newAttachments.length})` : ''}</span>
              </button>
              <span className="wb-shortcut-hint">Enter / Ctrl+Enter 发送 · Alt+N 新建</span>
            </div>
            <button
              type="button"
              className="wb-sendcircle"
              disabled={busy || newAttachments.some(a => a.uploading) || (!newPrompt.trim() && newAttachments.length === 0)}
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

  const configDirty = Boolean(
    activeId
    && (
      (sessionModel !== backendActiveModel && sessionModel !== '')
      || (sessionThinking !== backendActiveThinking && sessionThinking !== '')
      || (sessionPermission !== backendActivePermission && sessionPermission !== '')
    ),
  )

  const StreamPane = composingNew || !activeId ? NewConversationCanvas : (
    <section className="wb-stream" aria-label="对话与实时执行流">
      {/* 手机端采用超精简单行状态栏；桌面端保留完整 ORCA Execution HUD */}
      {isMobile ? (
        <header className="wb-mhud" aria-label="当前会话状态">
          <div className="wb-mhud__left">
            <span className="wb-engbadge is-xs" style={{ ['--eng' as any]: curRunner.color }}>
              {isActiveRunning && <i className="wb-pulse" />}
              {curRunner.short}
            </span>
            <span className="wb-chip" data-tone={isActiveRunning ? 'run' : activeItem?.needsPerson ? 'need' : undefined}>
              {isActiveRunning
                ? `运行中 ${clock(activeItem?.startedAt || activeItem?.updatedAt, skew)}`
                : activeItem?.needsPerson
                  ? '待拍板'
                  : (activeItem?.outcome === 'completed' ? '已完成' : activeItem?.stageLabel || '已结束')}
            </span>
            {activeItem?.diffStats && activeItem.diffStats.files > 0 && (
              <button type="button" className="wb-chip is-diff mono" onClick={() => openInspectorTab('diff')}>
                +{activeItem.diffStats.added} -{activeItem.diffStats.removed}
              </button>
            )}
            <span className="wb-chip mono">{money(activeItem?.costUsd ?? detail?.usage?.totalUsd ?? 0)}</span>
            {deliverables.length > 0 && (
              <button type="button" className="wb-chip" onClick={() => setSessionSheetOpen(true)} title="查看交付文件">
                📄 {deliverables.length}
              </button>
            )}
          </div>
          <button
            type="button"
            className={`wb-mhud__btn${configDirty ? ' is-dirty' : ''}`}
            aria-label="配置与详情"
            onClick={() => setSessionSheetOpen(true)}
          >
            <span>配置</span>
            {configDirty && <i className="wb-mhud__dot" aria-hidden="true" />}
          </button>
        </header>
      ) : (
        <header className="wb-hud">
          <div className="wb-hud__top">
            <div className="wb-hud__titlewrap">
              <span className="wb-engbadge" style={{ ['--eng' as any]: curRunner.color }}>
                {isActiveRunning && <i className="wb-pulse" />}
                {curRunner.label}
              </span>
              <h2>{displayTitleOf(activeItem) || detail?.title || (ticketPoll.err ? '工单不存在或无法读取' : '加载中…')}</h2>
            </div>
            <div className="wb-hud__actions">
              {activeItem && (
                <button type="button" className="ghost small" onClick={() => void renameSession(activeItem)} title="重命名当前会话">
                  重命名
                </button>
              )}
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
              {activeItem && (
                <button
                  type="button"
                  className="ghost small danger"
                  disabled={busy}
                  title="删除当前会话与工作区"
                  onClick={() => void deleteSession(activeItem)}
                >
                  删除
                </button>
              )}
              <button
                type="button"
                className={`ghost small wb-insptoggle${inspectorOpen ? ' is-open' : ''}`}
                onClick={() => setInspectorOpen(v => !v)}
                aria-pressed={inspectorOpen}
                title="展开或收起右侧 ORCA 检查器（Alt+I）"
              >
                <Icon name="panelRight" size={15} />
                <span>检查器</span>
              </button>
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
              <button type="button" className="wb-chip" onClick={() => openInspectorTab('files')} title="在检查器「文件」板块浏览目录">
                <Icon name="projects" size={14} /> {activeItem?.projectName || detail?.project?.name}{activeItem?.projectMode ? ` · ${activeItem.projectMode}` : ''}
              </button>
            )}
            {curCwd && (
              <button
                type="button"
                className="wb-chip mono"
                title={`点击复制工作目录：${curCwd}`}
                onClick={() => copyText(curCwd, '已复制工作目录路径')}
              >
                <Icon name="projects" size={14} /> {curCwd.length > 32 ? `…${curCwd.slice(-30)}` : curCwd}
              </button>
            )}
            {activeItem?.diffStats && activeItem.diffStats.files > 0 && (
              <button type="button" className="wb-chip is-diff" onClick={() => openInspectorTab('diff')}>
                <span className="mono">+{activeItem.diffStats.added} -{activeItem.diffStats.removed}</span> · {activeItem.diffStats.files}文件
              </button>
            )}
            {deliverables.length > 0 && (
              <button type="button" className="wb-chip" onClick={() => setDeliverablesSheetOpen(true)}>
                📄 交付文件 ({deliverables.length})
              </button>
            )}
            {activeRunnerId !== 'script' && (
              <div className="wb-hud__controls">
                <ModelSelector
                  compact
                  ariaLabel="切换当前会话模型"
                  runnerId={activeRunnerId}
                  runners={availableRunners}
                  gatewayModels={gatewayModels}
                  defaultGatewayModel={modelsPoll.d?.default}
                  value={sessionModel}
                  onChange={v => {
                    dirtyConfigRef.current = { ...dirtyConfigRef.current, ticketId: activeId, modelDirty: true }
                    setSessionModel(v)
                  }}
                />
                <ThinkingLevelControl
                  compact
                  levels={activeSupportedThinking}
                  value={sessionThinking}
                  onChange={v => {
                    dirtyConfigRef.current = { ...dirtyConfigRef.current, ticketId: activeId, thinkingDirty: true }
                    setSessionThinking(v)
                  }}
                />
                <PermissionModeControl
                  compact
                  modes={activeSupportedPermissions}
                  value={sessionPermission}
                  onChange={v => {
                    dirtyConfigRef.current = { ...dirtyConfigRef.current, ticketId: activeId, permissionDirty: true }
                    setSessionPermission(v)
                  }}
                />
                {configDirty && (
                  <span className="wb-chip" data-tone="need" title="将在你发送下一条指令时立即切换生效">
                    待发送生效
                  </span>
                )}
              </div>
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
                onClick={() => copyText(curSessionId, '已复制会话 ID')}
              >
                {curSessionId.slice(0, 10)}…
              </button>
            )}
            <span className="wb-chip mono">{money(activeItem?.costUsd ?? detail?.usage?.totalUsd ?? 0)}</span>
          </div>
        </header>
      )}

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
            if (streamProgrammaticScrollRef.current && (nearBottom || (el.scrollTop > 0 && el.scrollTop === streamLastTopRef.current))) {
              return
            }
            streamProgrammaticScrollRef.current = false
            if (autoScroll !== nearBottom) setAutoScroll(nearBottom)
          }}
        >
          <div ref={streamInnerRef} className="wb-feed__inner">
            {(hasOlderSteps || olderTurnCount > 0) && (
              <div className="wb-histbar" role="region" aria-label="历史对话控制栏">
                <div className="wb-histbar__info">
                  {hasOlderSteps && (
                    <button
                      type="button"
                      className="wb-histbar__btn is-primary"
                      disabled={loadingOlderSteps}
                      onClick={handleLoadOlderSteps}
                    >
                      {loadingOlderSteps ? '正在加载更早对话…' : '↑ 加载更早对话'}
                    </button>
                  )}
                  {olderTurnCount > 0 && (
                    <span className="wb-histbar__meta">
                      已加载 {conversationTurns.length} 轮对话
                      {collapsedTurnCount > 0 ? ` · 折叠 ${collapsedTurnCount} 轮历史（点开才加载渲染）` : ' · 已全部展开'}
                    </span>
                  )}
                </div>
                {olderTurnCount > 0 && (
                  <button
                    type="button"
                    className="wb-histbar__btn"
                    onClick={() => {
                      setAutoScroll(false)
                      setExpandAllHistory(v => {
                        if (v) setExpandedTurnIds([])
                        return !v
                      })
                    }}
                  >
                    {collapsedTurnCount > 0 ? `展开全部历史 (${collapsedTurnCount})` : '收起历史轮次'}
                  </button>
                )}
              </div>
            )}
            {conversationTurns.length === 0 && (
              <Empty>
                {isActiveRunning
                  ? `${curRunner.label} 已接单，正在建立工作区上下文并输出第一步…`
                  : '暂无对话与执行轨迹。你可以在下方直接发指令继续工作。'}
              </Empty>
            )}
            {conversationTurns.map((turn, turnIdx) => {
              const isRecent = turnIdx >= conversationTurns.length - DEFAULT_EXPANDED_TURNS || turn.isLive
              const isExpanded = isRecent || expandAllHistory || expandedTurnSet.has(turn.id)
              const onlyUserWithoutTrace = turn.blocks.length === 1 && turn.blocks[0]?.type === 'user'

              if (!isExpanded) {
                return (
                  <button
                    key={turn.id}
                    type="button"
                    className={`wb-histturn${turn.hasError ? ' is-error' : ''}`}
                    aria-expanded={false}
                    onClick={() => toggleHistoryTurn(turn.id, onlyUserWithoutTrace && hasOlderSteps)}
                  >
                    <span className="wb-histturn__idx mono">#{turn.turnIndex}</span>
                    <span className="wb-histturn__main">
                      <b className="wb-histturn__user">{turn.userPreview}</b>
                      {turn.assistantPreview && (
                        <span className="wb-histturn__reply">↳ {turn.assistantPreview}</span>
                      )}
                    </span>
                    <span className="wb-histturn__meta mono">
                      {turn.toolCount > 0 && <span className="wb-histturn__badge">{turn.toolCount} 工具</span>}
                      {turn.toolCount === 0 && turn.stepCount > 0 && <span className="wb-histturn__badge">{turn.stepCount} 步</span>}
                      {onlyUserWithoutTrace && hasOlderSteps && <span className="wb-histturn__badge">按需加载</span>}
                      {turn.hasError && <span className="wb-histturn__badge is-err">异常</span>}
                      <time>{new Date(turn.at).toLocaleTimeString()}</time>
                      <span className="wb-histturn__chev">展开 ▸</span>
                    </span>
                  </button>
                )
              }

              return (
                <div key={turn.id} className={isRecent ? 'wb-turngroup' : 'wb-turngroup is-history-open'}>
                  {!isRecent && (
                    <button
                      type="button"
                      className="wb-histfold"
                      aria-expanded={true}
                      onClick={() => {
                        if (expandAllHistory) {
                          const keep = conversationTurns
                            .slice(0, Math.max(0, conversationTurns.length - DEFAULT_EXPANDED_TURNS))
                            .map(t => t.id)
                            .filter(id => id !== turn.id)
                          setExpandAllHistory(false)
                          setExpandedTurnIds(keep)
                        } else {
                          toggleHistoryTurn(turn.id, false)
                        }
                      }}
                    >
                      <span className="mono">▾ 第 {turn.turnIndex} 轮历史对话</span>
                      <span>点击收起</span>
                    </button>
                  )}
                  {turn.blocks.map(block => {
                    if (block.type === 'user') {
                      return (
                        <article key={block.id} className={`wb-turn is-user${block.pending ? ' is-pending' : ''}`}>
                          <div className="wb-userbubble">{block.text}</div>
                          <div className="wb-turn__meta">
                            <span className="wb-tag">{block.tag}</span>
                            <time className="mono">{new Date(block.at).toLocaleTimeString()}</time>
                            <button type="button" className="wb-copybtn" onClick={() => copyText(block.text, '已复制我的发言')}>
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
                            <button type="button" className="wb-copybtn" onClick={() => copyText(block.text, '已复制 AI 回复')}>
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
                  {onlyUserWithoutTrace && hasOlderSteps && (
                    <div className="wb-histturn__loadmore">
                      <button
                        type="button"
                        className="wb-histbar__btn"
                        disabled={loadingOlderSteps}
                        onClick={handleLoadOlderSteps}
                      >
                        {loadingOlderSteps ? '正在拉取历史步骤…' : '加载该轮历史执行与回复详情'}
                      </button>
                    </div>
                  )}
                </div>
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
              scrollStreamToBottom(true)
            }}
          >
            回到底部 ↓
          </button>
        )}
      </div>

      {/* Claude 桌面版底部悬浮输入舱（零顶部堆叠行，最大化对话视口） */}
      <footer className="wb-dock">
        <div className="wb-dock__inner" ref={quickMenuRef}>
          {quickMenuOpen && (
            <div className="wb-quickpop" role="menu" aria-label="常用快捷指令">
              {['先跑测试验收', '总结修改清单与验证结果', '继续完成剩余项'].map(q => (
                <button
                  key={q}
                  type="button"
                  role="menuitem"
                  className="wb-quickpop__item"
                  onClick={() => {
                    setQuickMenuOpen(false)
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
          )}

          <div
            className={`dir-box wb-composebox${steerDragging ? ' is-dragging' : ''}`}
            onDragOver={e => { e.preventDefault(); setSteerDragging(true) }}
            onDragLeave={() => setSteerDragging(false)}
            onDrop={e => {
              e.preventDefault()
              setSteerDragging(false)
              if (e.dataTransfer.files?.length) void addDraftFiles(e.dataTransfer.files, setSteerAttachments, activeId)
            }}
          >
            {steerAttachments.length > 0 && (
              <div className="dir-atts">
                {steerAttachments.map(att => (
                  <div key={att.id} className="dir-att">
                    {att.isImage && att.previewUrl ? (
                      <img className="dir-att__thumb" src={API(att.previewUrl)} alt={att.name} />
                    ) : (
                      <Icon name={att.isImage ? 'image' : 'paperclip'} size={14} />
                    )}
                    <span className="dir-att__name" title={att.savedName || att.name}>{att.savedName || att.name}</span>
                    <span className="meta">{att.uploading ? '上传中…' : bytes(att.size)}</span>
                    <button
                      type="button"
                      className="dir-att__rm"
                      aria-label={`移除 ${att.name}`}
                      onClick={() => setSteerAttachments(list => list.filter(x => x.id !== att.id))}
                    >×</button>
                  </div>
                ))}
              </div>
            )}
            <input
              ref={steerFileRef}
              type="file"
              multiple
              style={{ display: 'none' }}
              onChange={e => {
                if (e.target.files?.length) void addDraftFiles(e.target.files, setSteerAttachments, activeId)
                e.target.value = ''
              }}
            />
            <textarea
              ref={steerTextareaRef}
              value={steerText}
              onChange={e => { setSteerText(e.target.value); syncTextareaHeight(e.target) }}
              onPaste={e => {
                const items = Array.from(e.clipboardData?.items ?? [])
                const files = items.filter(it => it.kind === 'file').map(it => it.getAsFile()).filter((f): f is File => f !== null)
                if (files.length > 0) {
                  e.preventDefault()
                  void addDraftFiles(files, setSteerAttachments, activeId)
                }
              }}
              onKeyDown={e => onComposerKeyDown(e, sendSteer)}
              placeholder={
                isActiveRunning
                  ? (steerMode === 'steer'
                      ? '输入实时改向指令或粘贴日志（Enter / Ctrl+Enter 发送）…'
                      : '输入排队追问（等当前步骤跑完后接着处理，Enter 发送）…')
                  : `给 ${curRunner.label} 发下一条消息，或拖入/粘贴代码日志…`
              }
              rows={1}
            />
            <div className="wb-composebox__bar">
              <div className="wb-composebox__left">
                {isMobile ? (
                  <>
                    <button
                      type="button"
                      className="wb-chip"
                      disabled={busy}
                      title="添加文本、日志或图片附件（也可直接粘贴或拖拽）"
                      aria-label="添加附件"
                      onClick={() => steerFileRef.current?.click()}
                    >
                      <Icon name="paperclip" size={13} />
                      {steerAttachments.length > 0 && <span>{steerAttachments.length}</span>}
                    </button>
                    <button
                      type="button"
                      className={`wb-chip${quickMenuOpen ? ' is-active' : ''}`}
                      aria-expanded={quickMenuOpen}
                      aria-haspopup="menu"
                      title="常用快捷指令"
                      onClick={() => setQuickMenuOpen(v => !v)}
                    >
                      <span>快捷</span>
                    </button>
                    {previews.length > 0 && (
                      <button
                        type="button"
                        className="wb-chip wb-previewchip"
                        title={`查看网页预览：${currentPreview?.title || '已就绪'}`}
                        onClick={() => setMobilePane('preview')}
                      >
                        <Icon name="globe" size={13} />
                        <span>预览</span>
                      </button>
                    )}
                    {activeRunnerId === 'script' ? (
                      <button type="button" className="wb-chip" onClick={() => setHandoffOpen(true)}>
                        {curRunner.short} ▾
                      </button>
                    ) : (
                      <button
                        type="button"
                        className={`wb-cfgpill${configDirty ? ' is-dirty' : ''}`}
                        onClick={() => setSessionSheetOpen(true)}
                        title="切换执行引擎、模型、思考等级与执行权限"
                      >
                        <span className="wb-cfgpill__txt">
                          {curRunner.short} · {sessionModel || '默认模型'} · {sessionThinking ? (THINKING_LABEL[sessionThinking] || sessionThinking) : '默认思考'}{sessionPermission ? ` · ${PERMISSION_SHORT[sessionPermission] || sessionPermission}` : ''}
                        </span>
                        <Icon name="chevronDown" size={12} />
                      </button>
                    )}
                  </>
                ) : (
                  <>
                    <button type="button" className="wb-chip" onClick={() => setHandoffOpen(true)}>
                      {curRunner.short} ▾
                    </button>
                    <button
                      type="button"
                      className="wb-chip"
                      disabled={busy}
                      title="添加文本、日志/代码/图片附件（也可直接粘贴或拖拽）"
                      onClick={() => steerFileRef.current?.click()}
                    >
                      <Icon name="paperclip" size={13} />
                      <span>附件{steerAttachments.length > 0 ? ` (${steerAttachments.length})` : ''}</span>
                    </button>
                    <button
                      type="button"
                      className={`wb-chip${quickMenuOpen ? ' is-active' : ''}`}
                      aria-expanded={quickMenuOpen}
                      aria-haspopup="menu"
                      title="插入常用快捷指令"
                      onClick={() => setQuickMenuOpen(v => !v)}
                    >
                      <span>快捷指令</span>
                    </button>
                    <button type="button" className="wb-chip" onClick={() => openInspectorTab('terminal')}>
                      终端日志
                    </button>
                    <button type="button" className="wb-chip" onClick={() => openInspectorTab('files')}>
                      项目文件
                    </button>
                    {previews.length > 0 && (
                      <button type="button" className="wb-chip wb-previewchip" onClick={() => openInspectorTab('preview')}>
                        <Icon name="globe" size={13} />
                        <span>预览 ({previews.length})</span>
                      </button>
                    )}
                  </>
                )}
              </div>
              <div className="wb-composebox__right">
                {isActiveRunning && (isMobile ? (
                  <button
                    type="button"
                    className="wb-modepill"
                    title={steerMode === 'steer' ? '当前：实时改向（点击切为排队追问）' : '当前：排队追问（点击切为实时改向）'}
                    onClick={() => setSteerMode(m => m === 'steer' ? 'follow_up' : 'steer')}
                  >
                    {steerMode === 'steer' ? '改向' : '排队'}
                  </button>
                ) : (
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
                ))}
                {isActiveRunning && (
                  <button
                    type="button"
                    className="wb-stopbtn"
                    disabled={busy}
                    title="停止当前执行"
                    onClick={() => run(() => post(`api/tickets/${encodeURIComponent(activeId)}/stop`, { reason: '工作台人工停止' }), '已停止', fleetPoll.reload)}
                  >
                    {isMobile ? '■' : '■ 停止'}
                  </button>
                )}
                <button
                  type="button"
                  className="wb-sendcircle"
                  disabled={busy || steerAttachments.some(a => a.uploading) || (!steerText.trim() && steerAttachments.length === 0)}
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

  const renderInspectorContent = (tab: 'terminal' | 'diff' | 'files' | 'preview') => {
    if (!activeId) return <Empty>尚未选定对话。</Empty>
    if (tab === 'terminal') {
      const loadedBytes = Math.max(0, term.endOffset - term.startOffset)
      const olderRemainBytes = Math.max(0, term.startOffset)
      return (
        <div className="wb-termwrap">
          <div className="wb-termbar">
            <div className="wb-termbar__info">
              <span className="meta">{isActiveRunning ? '实时增量输出中' : '最新执行终端输出'}</span>
              {term.totalBytes > 0 && (
                <span className="wb-chip mono">
                  已载入 {bytes(loadedBytes)} / {bytes(term.totalBytes)}
                </span>
              )}
            </div>
            <button
              type="button"
              className="ghost small"
              disabled={!mergedTerminalText}
              onClick={() => copyText(mergedTerminalText, '已复制终端内容')}
            >
              复制日志
            </button>
          </div>
          <div
            ref={termScreenRef}
            className="wb-termscreen"
            role="log"
            aria-label="终端日志输出"
            onScroll={e => {
              const el = e.currentTarget
              const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 64
              if (termAutoScroll !== nearBottom) setTermAutoScroll(nearBottom)
              if (el.scrollTop <= 24 && term.hasMore && !term.loadingOlder) {
                handleLoadOlderTerminal()
              }
            }}
          >
            {term.hasMore && (
              <div className="wb-termolder">
                <button
                  type="button"
                  className="wb-termolder__btn"
                  disabled={term.loadingOlder}
                  onClick={handleLoadOlderTerminal}
                >
                  {term.loadingOlder
                    ? '正在加载更早日志…'
                    : olderRemainBytes > 0
                      ? `↑ 加载更早日志（还有约 ${bytes(olderRemainBytes)}）`
                      : '↑ 加载更早日志'}
                </button>
              </div>
            )}
            {term.loading && term.chunks.length === 0 ? (
              <div className="wb-termempty">正在加载最新终端日志…</div>
            ) : term.chunks.length === 0 && !liveTerminalTail ? (
              <div className="wb-termempty">暂无 stdout / stderr 终端输出。</div>
            ) : (
              <>
                {term.chunks.map(c => (
                  <TerminalChunkBlock key={c.id} text={c.text} />
                ))}
                {liveTerminalTail && <div className="wb-termchunk is-live">{liveTerminalTail}</div>}
              </>
            )}
          </div>
          {!termAutoScroll && (
            <button
              type="button"
              className="wb-termjump"
              onClick={() => {
                setTermAutoScroll(true)
                const el = termScreenRef.current
                if (el) el.scrollTop = el.scrollHeight
              }}
            >
              回到底部 · 继续跟随 ↓
            </button>
          )}
        </div>
      )
    }
    if (tab === 'diff') {
      return (
        <div className="wb-diffwrap">
          <DiffFilesQuickJump ticketId={activeId} onOpenFile={path => openFileInInspector(path, 'project')} />
          <TicketDiffReviewPanel ticketId={activeId} onChanged={() => { ticketPoll.reload(); fleetPoll.reload() }} />
        </div>
      )
    }
    if (tab === 'files') {
      return (
        <FileInspector
          ticketId={activeId}
          jumpTarget={fileJumpTarget}
          onInsertReference={insertFileRefToComposer}
          activityHint={steps.length}
        />
      )
    }
    return (
      <div className="wb-previewwrap">
        {previews.length === 0 ? (
          <div className="wb-previewempty">
            <Empty>该工单暂未发布可预览的网页（生成网页后通常会自动出现；也可点击下方按钮立即扫描）。</Empty>
            <button
              type="button"
              className="primary small"
              disabled={busy || scanningPreview}
              onClick={() => void scanTicketPreview()}
            >
              {scanningPreview ? '正在扫描…' : '扫描生成网页并开启预览'}
            </button>
          </div>
        ) : (
          <>
            <div className="wb-previewbar">
              <select value={previewIdx} onChange={e => setPreviewIdx(Number(e.target.value))}>
                {previews.map((p, idx) => (
                  <option key={`${p.port}:${p.url}`} value={idx}>
                    {p.title || (p.port > 0 ? `端口 ${p.port}` : '静态网页')}{' '}
                    {(p.kind === 'static' || p.port <= 0) ? '(静态预览)' : p.active ? '(在线服务)' : '(静态留存)'}
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="btn small"
                disabled={scanningPreview}
                title="重新加载预览画面"
                onClick={() => setPreviewFrameNonce(n => n + 1)}
              >
                刷新
              </button>
              <button
                type="button"
                className="btn small"
                disabled={busy || scanningPreview}
                title="重新扫描工作目录中新生成的网页或服务端口"
                onClick={() => void scanTicketPreview()}
              >
                {scanningPreview ? '扫描中' : '扫描'}
              </button>
              <button
                type="button"
                className={designPickActive ? 'primary small' : 'btn small'}
                title="开启后点击预览画面中的任意元素即可自动捕获 CSS 选择器、尺寸与样式"
                onClick={() => setDesignPickActive(v => !v)}
              >
                {designPickActive ? '拾取中 ✓' : '点选拾取'}
              </button>
              {currentPreview?.url && (
                <a className="btn small" href={currentPreview.url} target="_blank" rel="noopener">新窗口</a>
              )}
            </div>
            <iframe
              key={`${activeId}:${currentPreview?.url ?? ''}:${designPickActive ? 'design' : 'view'}:${previewFrameNonce}`}
              className="wb-iframe"
              ref={previewFrameRef}
              title={currentPreview?.title || '受控应用预览'}
              src={currentPreview?.url
                ? (designPickActive
                    ? `${currentPreview.url}${currentPreview.url.includes('?') ? '&' : '?'}__sa_design=1`
                    : currentPreview.url)
                : undefined}
              sandbox="allow-scripts allow-forms allow-modals allow-popups allow-downloads"
            />
          </>
        )}
        <div className="wb-designbox">
          <div className="wb-designbox__head">
            <b>Design Mode 界面反馈直传</b>
            <span className="meta">
              {designPickedMeta?.rect
                ? `已拾取 <${designPickedMeta.tag || 'el'}> (${designPickedMeta.rect.width}×${designPickedMeta.rect.height}px)`
                : '可点上方「点选拾取」点击画面元素，或手动填入选择器与修改要求'}
            </span>
          </div>
          <div className="wb-quickchips">
            {['header nav', 'button.primary', '.card', 'main form'].map(sel => (
              <button key={sel} type="button" className="wb-chip mono" onClick={() => { setDesignSelector(sel); setDesignPickedMeta(null) }}>{sel}</button>
            ))}
          </div>
          <input
            value={designSelector}
            onChange={e => { setDesignSelector(e.target.value); setDesignPickedMeta(null) }}
            placeholder="目标元素选择器（例如 .hero > button.primary 或 顶部导航栏）"
          />
          <div className="wb-designbox__row">
            <input
              value={designFeedback}
              onChange={e => setDesignFeedback(e.target.value)}
              placeholder="修改意见（例如：手机端按键太小、文字对比度需调亮）"
              onKeyDown={e => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229 && designSelector.trim() && designFeedback.trim()) {
                  e.preventDefault()
                  sendDesignFeedback()
                }
              }}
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

  return (
    <div className="wb-root">
      {/* 手机端双层顶栏：单行选会话/新对话/对比 + 5 视图切换 */}
      {isMobile && (
        <div className="wb-mbar">
          <div className="wb-mtop">
            <button type="button" className="wb-mpick" onClick={() => setFleetSheetOpen(true)}>
              <i className="wb-pill__dot" style={{ background: curRunner.color }} />
              <span className="wb-mpick__txt">
                {composingNew ? '新对话' : (displayTitleOf(activeItem) || detail?.title || `选择会话 (${filteredItems.length})`)}
              </span>
              <Icon name="chevronDown" size={14} />
            </button>
            <div className="wb-macts">
              <button type="button" className="btn small" onClick={() => setCompareOpen(true)}>对比</button>
              <button type="button" className="primary small" onClick={() => startNewChat()}>+ 新对话</button>
            </div>
          </div>
          {!composingNew && activeId && (() => {
            const mobileTabs = [
              ['stream', '对话流'],
              ['terminal', '终端'],
              ['diff', 'Diff'],
              ['files', '文件'],
              ['preview', previews.length > 0 ? `预览 (${previews.length})` : '预览'],
            ] as const
            const activeIdx = Math.max(0, mobileTabs.findIndex(([k]) => k === mobilePane))
            return (
              <div
                className="wb-mtabs is-5tabs seg-track"
                role="tablist"
                aria-label="移动视图切换"
                style={{ ['--seg-index' as string]: activeIdx, ['--seg-count' as string]: mobileTabs.length }}
              >
                <span className="seg-pill" aria-hidden="true" />
                {mobileTabs.map(([k, label]) => (
                  <button
                    key={k}
                    type="button"
                    role="tab"
                    className="wb-tabbtn seg-btn"
                    aria-selected={mobilePane === k}
                    aria-pressed={mobilePane === k}
                    onClick={() => setMobilePane(k)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            )
          })()}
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
        <WorkbenchLayout
          tab={inspectorTab}
          showChatRevision={showChatRevision}
          stream={StreamPane}
          fleet={(
          <aside className="wb-fleet" aria-label="多引擎会话列表">
            <div className="wb-fleet__head">
              <div className="wb-fleet__actions">
                <button type="button" className="primary small wb-newbtn" onClick={() => startNewChat()} title="发起新对话（Alt+N）">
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
                  ref={fleetSearchRef}
                  value={fleetQuery}
                  onChange={e => setFleetQuery(e.target.value)}
                  placeholder="搜索会话、项目或目录… (/)"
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
                <span>运行槽位 {fleetPoll.d?.slots?.used ?? board?.slots?.used ?? 0}/{fleetPoll.d?.slots?.max ?? board?.slots?.max ?? 0}</span>
              </div>
            </div>
            {FleetList}
          </aside>
          )}
          inspector={inspectorOpen && !composingNew && activeId ? (
            <aside className="wb-inspector" aria-label="ORCA 检查器">
              <div className="wb-inspector__head">
                <div className="wb-inspector__tabs is-4tabs" role="tablist">
                  {([
                    ['terminal', '终端'],
                    ['diff', 'Diff'],
                    ['files', '文件'],
                    ['preview', previews.length > 0 ? `预览 (${previews.length})` : '预览'],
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
          ) : null}
        />
      )}

      {fleetSheetOpen && (
        <Sheet title={`切换会话 (${filteredItems.length})`} onClose={() => setFleetSheetOpen(false)}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginBottom: 10 }}>
            <button type="button" className="primary small" onClick={() => startNewChat()}>
              + 开启新对话
            </button>
            <input
              className="search"
              value={fleetQuery}
              onChange={e => setFleetQuery(e.target.value)}
              type="search"
              placeholder="搜索会话标题、项目或目录…"
              aria-label="搜索会话"
            />
            {engineFilterChips}
          </div>
          {FleetList}
        </Sheet>
      )}

      {recordTarget && (
        <ProjectRecordsSheet key={recordTarget.projectId} target={recordTarget} onClose={() => setRecordTarget(undefined)}
          onOpen={item => {
            setRecordTarget(undefined)
            history.rememberSelection(item)
            pickTicket(item.ticketId)
            setShowChatRevision(value => value + 1)
          }} />
      )}

      {isMobile && sessionSheetOpen && activeId && (
        <Sheet title="会话配置与详情" onClose={() => setSessionSheetOpen(false)}>
          <div className="wb-msheet">
            <div className="wb-msheet__sec">
              <div className="wb-msheet__title">{displayTitleOf(activeItem) || detail?.title || activeId}</div>
              <div className="wb-msheet__acts">
                {activeItem && (
                  <button type="button" className="btn small" onClick={() => { setSessionSheetOpen(false); void renameSession(activeItem) }}>
                    重命名
                  </button>
                )}
                <button type="button" className="btn small" onClick={() => { setSessionSheetOpen(false); setHandoffOpen(true) }}>
                  换引擎
                </button>
                {isActiveRunning && (
                  <button
                    type="button"
                    className="btn small btn--danger"
                    disabled={busy}
                    onClick={() => run(() => post(`api/tickets/${encodeURIComponent(activeId)}/stop`, { reason: '工作台人工停止' }), '已停止', fleetPoll.reload)}
                  >
                    停止任务
                  </button>
                )}
                <a className="btn small" href={`#/tickets/${encodeURIComponent(activeId)}`} onClick={() => setSessionSheetOpen(false)}>
                  工单详情
                </a>
                {activeItem && (
                  <button
                    type="button"
                    className="btn small btn--danger"
                    disabled={busy}
                    onClick={() => { setSessionSheetOpen(false); void deleteSession(activeItem) }}
                  >
                    删除
                  </button>
                )}
              </div>
            </div>

            {activeRunnerId !== 'script' && (
              <div className="wb-msheet__sec">
                <div className="wb-group__label">执行模型、思考深度与执行权限</div>
                <ModelSelector
                  ariaLabel="切换当前会话模型"
                  runnerId={activeRunnerId}
                  runners={availableRunners}
                  gatewayModels={gatewayModels}
                  defaultGatewayModel={modelsPoll.d?.default}
                  value={sessionModel}
                  onChange={v => {
                    dirtyConfigRef.current = { ...dirtyConfigRef.current, ticketId: activeId, modelDirty: true }
                    setSessionModel(v)
                  }}
                />
                <ThinkingLevelControl
                  levels={activeSupportedThinking}
                  value={sessionThinking}
                  onChange={v => {
                    dirtyConfigRef.current = { ...dirtyConfigRef.current, ticketId: activeId, thinkingDirty: true }
                    setSessionThinking(v)
                  }}
                />
                <PermissionModeControl
                  modes={activeSupportedPermissions}
                  value={sessionPermission}
                  onChange={v => {
                    dirtyConfigRef.current = { ...dirtyConfigRef.current, ticketId: activeId, permissionDirty: true }
                    setSessionPermission(v)
                  }}
                />
                {configDirty && (
                  <span className="wb-chip" data-tone="need">
                    已修改，发送下一条消息时立即切换生效
                  </span>
                )}
              </div>
            )}

            <div className="wb-msheet__sec">
              <div className="wb-group__label">运行与工作区信息</div>
              <dl className="wb-msheet__kv">
                <dt>引擎</dt>
                <dd>{curRunner.label}</dd>
                {backendActivePermission && (
                  <>
                    <dt>执行权限</dt>
                    <dd>
                      <span className={`wb-chip${backendActivePermission === 'bypassPermissions' ? ' is-bypass' : ''}`}>
                        {PERMISSION_LABEL[backendActivePermission] || backendActivePermission}
                      </span>
                    </dd>
                  </>
                )}
                {(activeItem?.projectName || detail?.project?.name) && (
                  <>
                    <dt>关联项目</dt>
                    <dd>{activeItem?.projectName || detail?.project?.name}{activeItem?.projectMode ? ` · ${activeItem.projectMode}` : ''}</dd>
                  </>
                )}
                {curCwd && (
                  <>
                    <dt>工作目录</dt>
                    <dd>
                      <button type="button" className="wb-chip mono wb-msheet__path" onClick={() => copyText(curCwd, '已复制工作目录路径')}>
                        {curCwd}
                      </button>
                    </dd>
                  </>
                )}
                {liveUsage && (
                  <>
                    <dt>Token</dt>
                    <dd className="mono">in {liveUsage.inputTokens ?? 0} / hit {liveUsage.cachedTokens ?? 0} / out {liveUsage.outputTokens ?? 0}</dd>
                  </>
                )}
                <dt>费用</dt>
                <dd className="mono">{money(activeItem?.costUsd ?? detail?.usage?.totalUsd ?? 0)}</dd>
                {curSessionId && (
                  <>
                    <dt>会话 ID</dt>
                    <dd>
                      <button type="button" className="wb-chip mono" onClick={() => copyText(curSessionId, '已复制会话 ID')}>
                        {curSessionId}
                      </button>
                    </dd>
                  </>
                )}
              </dl>
            </div>

            {deliverables.length > 0 && (
              <div className="wb-msheet__sec">
                <div className="wb-group__label">交付文件 ({deliverables.length})</div>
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
          </div>
        </Sheet>
      )}

      {!isMobile && deliverablesSheetOpen && activeId && deliverables.length > 0 && (
        <Sheet title={`交付文件 (${deliverables.length})`} onClose={() => setDeliverablesSheetOpen(false)}>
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
        </Sheet>
      )}

      {dirBrowserTarget === 'new' && (
        <HostDirBrowserModal
          initialPath={newCustomDir}
          onClose={() => setDirBrowserTarget(null)}
          onSelect={picked => {
            setNewCustomDir(picked)
            setNewWsMode('custom')
            setDirBrowserTarget(null)
          }}
        />
      )}

      {compareOpen && (
        <CompareModal
          runners={availableRunners}
          gatewayModels={gatewayModels}
          defaultGatewayModel={modelsPoll.d?.default}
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
          currentRunner={activeRunnerId}
          currentModel={sessionModel}
          currentThinking={sessionThinking}
          currentPermissionMode={sessionPermission}
          runners={availableRunners}
          gatewayModels={gatewayModels}
          defaultGatewayModel={modelsPoll.d?.default}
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

function DiffFilesQuickJump({
  ticketId,
  onOpenFile,
}: {
  ticketId: string
  onOpenFile: (relPath: string) => void
}) {
  const { d } = usePoll<TicketDiffResponse>(`api/tickets/${encodeURIComponent(ticketId)}/diff`, 12000)
  if (!d?.available || !d.files?.length) return null
  return (
    <div className="wb-diffjump" aria-label="改动文件快速定位">
      <div className="wb-diffjump__head">
        <b>改动文件快速定位（{d.files.length}）</b>
        <span className="meta">点击文件名可在「文件」面板直接打开</span>
      </div>
      <div className="wb-diffjump__list">
        {d.files.map(f => (
          <div key={f.path} className="wb-diffjump__item">
            <button
              type="button"
              className="wb-diffjump__name"
              title={`打开 ${f.path}`}
              onClick={() => onOpenFile(f.path)}
            >
              {f.path}
            </button>
            <button
              type="button"
              className="wb-diffjump__btn"
              onClick={() => onOpenFile(f.path)}
            >
              在文件中查看
            </button>
          </div>
        ))}
      </div>
    </div>
  )
}

function FleetCard({
  item,
  displayTitle,
  favorite,
  onToggleFavorite,
  selected,
  skew,
  onSelect,
  onRename,
  onDelete,
}: {
  item: WorkbenchFleetItem
  displayTitle: string
  favorite: boolean
  onToggleFavorite: () => void
  selected: boolean
  skew: number
  onSelect: () => void
  onRename: () => void
  onDelete: () => void
}) {
  const em = engineMeta(item.runnerId)
  const isRun = item.status === 'open' && !item.needsPerson
  const idle = secondsSince(item.currentStep?.at || item.updatedAt, skew)
  return (
    <div className="wb-card" data-selected={selected}>
      <button type="button" className="wb-card__main" aria-pressed={selected} onClick={onSelect}>
        <div className="wb-card__top">
          <span className="wb-engbadge is-xs" style={{ ['--eng' as any]: em.color }}>{em.short}</span>
          <span className="wb-card__state" data-run={isRun} data-need={item.needsPerson}>
            {item.needsPerson ? '等你拍板' : isRun ? '运行中' : item.outcome === 'completed' ? '已完成' : item.stageLabel}
          </span>
          <span className="wb-card__time mono">
            {isRun ? clock(item.startedAt || item.updatedAt, skew) : ago(item.updatedAt)}
          </span>
        </div>
        <div className="wb-card__title">{displayTitle || item.title}</div>
        {item.currentStep && (
          <div className="wb-card__step mono">
            {item.currentStep.kind === 'user'
              ? `[你] ${item.currentStep.summary}`
              : `${item.currentStep.tool ? `[${classifyTool(item.currentStep.tool).label}] ` : ''}${item.currentStep.summary}`}
          </div>
        )}
        <div className="wb-card__foot mono">
          <span>{money(item.costUsd)}</span>
          {item.model && <span className="wb-card__model">{item.model}</span>}
          {item.permissionMode === 'bypassPermissions' && <span className="wb-chip is-bypass">完全权限</span>}
          {item.diffStats && item.diffStats.files > 0 && (
            <span className="wb-diffstat">+{item.diffStats.added} -{item.diffStats.removed}</span>
          )}
          {isRun && idle > 300 && <span className="warn">停顿 {Math.floor(idle / 60)}m</span>}
        </div>
      </button>
      <button type="button" className="wb-card__actbtn wb-fleetgroup__star" aria-pressed={favorite}
        aria-label={'收藏会话 ' + (displayTitle || item.title)} title={favorite ? '取消收藏' : '收藏到本机'}
        onClick={onToggleFavorite}>
        <FavoriteStar filled={favorite} />
      </button>
      <div className="wb-card__acts">
        <button
          type="button"
          className="wb-card__actbtn"
          title="重命名会话"
          aria-label={`重命名 ${displayTitle || item.title}`}
          onClick={e => { e.stopPropagation(); onRename() }}
        >
          改名
        </button>
        <button
          type="button"
          className="wb-card__actbtn is-danger"
          title="删除会话"
          aria-label={`删除 ${displayTitle || item.title}`}
          onClick={e => { e.stopPropagation(); onDelete() }}
        >
          <Icon name="trash" size={12} />
        </button>
      </div>
    </div>
  )
}

function CompareModal({
  runners,
  gatewayModels,
  defaultGatewayModel,
  onClose,
  onCreated,
}: {
  runners: RunnerDescriptor[]
  gatewayModels: ConsoleModelOption[]
  defaultGatewayModel?: string
  onClose: () => void
  onCreated: (firstTicketId?: string) => void
}) {
  const projects = usePoll<any>('api/projects', 60000)
  const [selected, setSelected] = useState<string[]>(['claude-code', 'codex'])
  const [prompt, setPrompt] = useState('')
  const [modelsByRunner, setModelsByRunner] = useState<Record<string, string>>({})
  const [thinkingLevel, setThinkingLevel] = useState<ThinkingLevel | ''>('')
  const [permissionMode, setPermissionMode] = useState<RunnerPermissionMode | ''>('')
  const [wsMode, setWsMode] = useState<WorkspaceChoiceMode>('blank')
  const [projectId, setProjectId] = useState('')
  const [projectMode, setProjectMode] = useState<'worktree' | 'copy'>('worktree')
  const [customDir, setCustomDir] = useState('')
  const [dirBrowserOpen, setDirBrowserOpen] = useState(false)
  const { busy, run } = useAction()

  const list = runners.length > 0
    ? runners
    : Object.entries(ENGINE_META).map(([id, m]) => ({ id, name: m.label, kind: id === 'script' ? 'script' as const : 'agent' as const, available: true }))

  const supportedThinking = useMemo(() => {
    const union = new Set<ThinkingLevel>()
    for (const rid of selected) {
      for (const lv of getSupportedThinkingLevels(rid, list, modelsByRunner[rid] || '', gatewayModels)) {
        union.add(lv)
      }
    }
    return THINKING_LEVELS.map(x => x.id).filter(id => union.has(id))
  }, [selected, list, modelsByRunner, gatewayModels])

  const supportedPermissions = useMemo(() => {
    const union = new Set<RunnerPermissionMode>()
    for (const rid of selected) {
      for (const pm of getSupportedPermissionModes(rid, list)) union.add(pm)
    }
    return PERMISSION_MODES.map(x => x.id).filter(id => union.has(id))
  }, [selected, list])

  const unavailableSelected = list.filter(r => selected.includes(r.id) && !r.available)
  const hasMixedPi = selected.includes('pi') && selected.some(id => id !== 'pi' && id !== 'script')

  const toggle = (id: string) => {
    setSelected(prev => (prev.includes(id) ? prev.filter(x => x !== id) : prev.length < 4 ? [...prev, id] : prev))
  }

  const submit = () => {
    if (selected.length < 2 || !prompt.trim()) return
    if (wsMode === 'custom' && !customDir.trim()) {
      toast('请填写或浏览选择宿主机自定义目录', true)
      return
    }
    // 按引擎逐一装配合法模型，避免将外置 CLI 原生模型名（如 sonnet）误传给 Pi 触发 400
    const modelsPayload: Record<string, string> = {}
    for (const rid of selected) {
      if (rid === 'script') continue
      const picked = (modelsByRunner[rid] || '').trim()
      if (!picked) continue
      if (rid === 'pi' && !gatewayModels.some(g => g.ref === picked)) continue
      modelsPayload[rid] = picked
    }
    void run(async () => {
      const r = await post('api/workbench/compare', {
        prompt: prompt.trim(),
        runners: selected,
        ...(Object.keys(modelsPayload).length > 0 ? { models: modelsPayload } : {}),
        ...(thinkingLevel ? { thinkingLevel } : {}),
        ...(permissionMode ? { permissionMode } : {}),
        ...(wsMode === 'project' && projectId ? { projectId, projectMode } : {}),
        ...(wsMode === 'custom' && customDir.trim() ? { customDir: customDir.trim() } : {}),
      })
      const firstId = r?.tickets?.[0]?.ticketId
      onCreated(firstId)
    }, `已并行派发至 ${selected.length} 个引擎`)
  }

  return (
    <Sheet title="多引擎同题并行对比（2~4 个）" wide onClose={onClose}>
      <p className="meta">同一个需求同时派发给多个执行引擎，自动使用隔离工作区、独立 Worktree 分支或指定宿主机目录并行竞技。</p>
      <div className="wb-checks">
        {list.map(r => (
          <label key={r.id} className="check">
            <input type="checkbox" checked={selected.includes(r.id)} onChange={() => toggle(r.id)} />
            <span className="wb-engbadge" style={{ ['--eng' as any]: engineMeta(r.id).color }}>{engineMeta(r.id).label}</span>
            <span className="meta">
              {r.available ? '可用' : <>不可用（<a href="#/tools" onClick={onClose}>去工具中心配置</a>）</>}
            </span>
          </label>
        ))}
      </div>

      {unavailableSelected.length > 0 && (
        <div className="wb-engine-warn" role="status">
          <span>
            已选引擎中有未就绪项（{unavailableSelected.map(r => engineMeta(r.id).label).join('、')}），建议前往安装配置后再对比。
          </span>
          <a className="btn small" href="#/tools" onClick={onClose}>前往 #/tools →</a>
        </div>
      )}

      {selected.some(id => id !== 'script') && (
        <div className="field">
          <span>各引擎模型配置（可选，默认使用各自推荐/默认模型）</span>
          {hasMixedPi && (
            <small className="meta" style={{ marginBottom: 4 }}>
              Pi 容器仅使用已配置网关模型（provider/model），外置 CLI 可选各自原生模型，互不冲突。
            </small>
          )}
          <div className="wb-cmpmodels">
            {selected.map(rid => (
              <div key={rid} className="wb-cmpmodels__row">
                <span className="wb-engbadge is-xs" style={{ ['--eng' as any]: engineMeta(rid).color }}>
                  {engineMeta(rid).short}
                </span>
                {rid === 'script' ? (
                  <span className="meta">确定性脚本（无需模型）</span>
                ) : (
                  <ModelSelector
                    compact
                    ariaLabel={`${engineMeta(rid).label} 模型`}
                    runnerId={rid}
                    runners={list}
                    gatewayModels={gatewayModels}
                    defaultGatewayModel={defaultGatewayModel}
                    value={modelsByRunner[rid] ?? ''}
                    onChange={val => setModelsByRunner(prev => ({ ...prev, [rid]: val }))}
                  />
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="field">
        <span>统一思考等级（可选）</span>
        <ThinkingLevelControl
          levels={supportedThinking}
          value={thinkingLevel}
          onChange={setThinkingLevel}
        />
      </div>

      <div className="field">
        <span>统一 AI 执行权限（可选，最高完全权限）</span>
        <PermissionModeControl
          modes={supportedPermissions}
          value={permissionMode}
          onChange={setPermissionMode}
        />
      </div>

      <div className="field">
        <span>工作区来源</span>
        <div className="wb-modeseg" role="tablist" aria-label="对比工作区模式">
          <button type="button" role="tab" className="wb-modebtn" aria-pressed={wsMode === 'blank'} onClick={() => setWsMode('blank')}>空白工作区</button>
          <button type="button" role="tab" className="wb-modebtn" aria-pressed={wsMode === 'project'} onClick={() => setWsMode('project')}>项目库项目</button>
          <button type="button" role="tab" className="wb-modebtn" aria-pressed={wsMode === 'custom'} onClick={() => setWsMode('custom')}>宿主机目录</button>
        </div>
      </div>

      {wsMode === 'project' && (
        <div className="wb-form2">
          <label className="field">
            <span>关联项目库</span>
            <select value={projectId} onChange={e => setProjectId(e.target.value)}>
              <option value="">请选择项目…</option>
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
      )}

      {wsMode === 'custom' && (
        <label className="field">
          <span>宿主机自定义目录</span>
          <div className="wb-dirrow">
            <input className="mono" value={customDir} onChange={e => setCustomDir(e.target.value)} placeholder="/home/user/my-project" />
            <button type="button" className="btn small" onClick={() => setDirBrowserOpen(true)}>浏览目录</button>
          </div>
        </label>
      )}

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

      {dirBrowserOpen && (
        <HostDirBrowserModal
          initialPath={customDir}
          onClose={() => setDirBrowserOpen(false)}
          onSelect={picked => {
            setCustomDir(picked)
            setDirBrowserOpen(false)
          }}
        />
      )}
    </Sheet>
  )
}

function HandoffModal({
  ticketId,
  currentRunner,
  currentThinking,
  currentPermissionMode,
  runners,
  gatewayModels,
  defaultGatewayModel,
  onClose,
  onDone,
}: {
  ticketId: string
  currentRunner: string
  currentModel?: string
  currentThinking?: ThinkingLevel | ''
  currentPermissionMode?: RunnerPermissionMode | ''
  runners: RunnerDescriptor[]
  gatewayModels: ConsoleModelOption[]
  defaultGatewayModel?: string
  onClose: () => void
  onDone: () => void
}) {
  const candidates: RunnerDescriptor[] = (
    runners.length > 0
      ? runners
      : Object.keys(ENGINE_META).map(id => ({ id, name: engineMeta(id).label, kind: id === 'script' ? 'script' as const : 'agent' as const, available: true }))
  ).filter(r => r.id !== currentRunner && r.id !== 'script')

  const initialTargetRunner = candidates[0]?.id ?? 'codex'
  const [toRunnerId, setToRunnerId] = useState(initialTargetRunner)
  const [model, setModel] = useState('')
  const [thinkingLevel, setThinkingLevel] = useState<ThinkingLevel | ''>(currentThinking || '')
  const [permissionMode, setPermissionMode] = useState<RunnerPermissionMode | ''>(() => {
    if (!currentPermissionMode) return ''
    const initPerms = getSupportedPermissionModes(initialTargetRunner, candidates)
    return initPerms.length === 0 || initPerms.includes(currentPermissionMode) ? currentPermissionMode : ''
  })
  const [note, setNote] = useState('')
  const [startNow, setStartNow] = useState(true)
  const { busy, run } = useAction()

  const targetRunner = candidates.find(r => r.id === toRunnerId)
  const supportedThinking = useMemo(
    () => getSupportedThinkingLevels(toRunnerId, candidates, model, gatewayModels),
    [toRunnerId, candidates, model, gatewayModels],
  )
  const supportedPermissions = useMemo(
    () => getSupportedPermissionModes(toRunnerId, candidates),
    [toRunnerId, candidates],
  )

  const handleRunnerChange = (nextRunnerId: string) => {
    setToRunnerId(nextRunnerId)
    // 切换目标引擎时，若原模型并非网关 ref 且目标为 pi 则自动清空；同时校验思考等级与权限兼容性
    if (nextRunnerId === 'pi' && model && !gatewayModels.some(g => g.ref === model)) {
      setModel('')
    } else if (nextRunnerId !== 'pi' && model && !gatewayModels.some(g => g.ref === model)) {
      setModel('')
    }
    const nextLevels = getSupportedThinkingLevels(nextRunnerId, candidates, '', gatewayModels)
    if (thinkingLevel && nextLevels.length > 0 && !nextLevels.includes(thinkingLevel)) {
      setThinkingLevel('')
    }
    const nextPerms = getSupportedPermissionModes(nextRunnerId, candidates)
    if (permissionMode && nextPerms.length > 0 && !nextPerms.includes(permissionMode)) {
      setPermissionMode('')
    }
  }

  const submit = () => {
    void run(async () => {
      await post(`api/workbench/tickets/${encodeURIComponent(ticketId)}/handoff`, {
        toRunnerId,
        ...(model.trim() ? { model: model.trim() } : {}),
        ...(thinkingLevel ? { thinkingLevel } : {}),
        ...(permissionMode ? { permissionMode } : {}),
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
        <select value={toRunnerId} onChange={e => handleRunnerChange(e.target.value)}>
          {candidates.map(r => (
            <option key={r.id} value={r.id}>
              {engineMeta(r.id).label}{r.available === false ? '（未就绪）' : ''}
            </option>
          ))}
        </select>
      </label>

      {targetRunner && targetRunner.available === false && (
        <div className="wb-engine-warn" role="status">
          <span>{targetRunner.detail || '目标引擎 CLI 未检测到或尚未完成配置。'}</span>
          <a className="btn small" href="#/tools" onClick={onClose}>前往 #/tools →</a>
        </div>
      )}

      <label className="field">
        <span>目标引擎模型（可选）</span>
        <ModelSelector
          runnerId={toRunnerId}
          runners={candidates}
          gatewayModels={gatewayModels}
          defaultGatewayModel={defaultGatewayModel}
          value={model}
          onChange={setModel}
        />
      </label>

      <div className="field">
        <span>思考等级（可选）</span>
        <ThinkingLevelControl
          levels={supportedThinking}
          value={thinkingLevel}
          onChange={setThinkingLevel}
        />
      </div>

      <div className="field">
        <span>AI 执行权限（可选，最高完全权限）</span>
        <PermissionModeControl
          modes={supportedPermissions}
          value={permissionMode}
          onChange={setPermissionMode}
        />
      </div>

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
