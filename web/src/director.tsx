/**
 * GY 智能体主工作台（默认首页 #/director）：
 * - PC 端：左侧宽幅 GY 智能体 主对话画布 + 右侧实时任务执行与进度面板（可折叠）
 * - 手机端：打开即 GY 智能体 对话 + 顶部可展开实时进度条
 * - Grok Bot 级交互体验：
 *   1. 可折叠「思考与行动轨」：实时展示 thought_delta 推理流与工具调用耗时/完整 JSON 详情
 *   2. 活跃流刷新重连（GET /api/director/sessions/:id/stream）：切换会话或刷新后无缝接续
 *   3. 结构化上下文胶囊：项目 / 自定义宿主机目录 / 执行引擎 / 思考等级 / 策略，不污染消息正文
 *   4. 顶栏模型 + 思考等级切换、会话内联重命名、斜杠命令补全菜单（含 /总控 向后兼容别名）
 */
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject, type ReactNode } from 'react'
import { API, del, get, patch, post, put } from './api'
import './director.css'
import { usePluginState } from './components/AppShell'
import { WechatConversation } from './components/WechatConversation'
import { BrowserHandoff } from './components/BrowserHandoff'
import { CodeSandboxSheet, SessionArtifactsPanel } from './components/ArtifactCard'
import { MeetingMinutesSheet } from './components/MeetingMinutesSheet'
import { RunnerModelSelect } from './components/RunnerModelSelect'
import './styles/boost-features.css'
import { usePoll, ago, money } from './hooks'
import { useLive } from './useLive'
import { GhosynMark, Icon } from './icons'
import { Empty, Markdown, Sheet, bytes, confirmAction, toast, useAction } from './ui'
import { LiveProgressPanel } from './live-progress'
import type {
  ConsoleModelOption,
  DirectorProgressEvent,
  HostDirsResponse,
  MissionListResponse,
  MissionNodeRecord,
  MissionRecord,
  ProjectWorkspaceMode,
  RunnerDescriptor,
  RunnerPermissionMode,
  ThinkingLevel,
} from '../../src/shared/api-types.ts'

interface DirectorAttachmentDraft {
  id: string
  name: string
  mimeType: string
  dataUrl?: string
  textContent?: string
  size: number
}

interface PromptTemplate {
  id: string
  title: string
  category: string
  prompt: string
  builtin?: boolean
}

interface DirectorChatContext {
  projectId?: string
  projectName?: string
  projectMode?: ProjectWorkspaceMode
  customDir?: string
  runnerId?: string
  model?: string
  thinkingLevel?: ThinkingLevel
  permissionMode?: RunnerPermissionMode | null
  strategy?: 'auto' | 'plan_first' | 'council_first'
  requireVerify?: boolean
}

const PERMISSION_MODES: { value: RunnerPermissionMode; label: string; optionLabel: string; desc: string }[] = [
  { value: 'bypassPermissions', label: '⚡ 完全权限', optionLabel: '⚡ 完全权限（最高：跳过全部审批与沙箱，完全执行所有操作）', desc: '最高权限：跳过全部审批与沙箱限制，允许完全执行所有操作' },
  { value: 'auto', label: '智能全自动', optionLabel: '智能全自动（自动放行常规修改与命令）', desc: '自动执行常规修改、命令与测试' },
  { value: 'acceptEdits', label: '自动编辑', optionLabel: '自动编辑（自动读写工作区文件）', desc: '自动读写工作区文件，平衡效率与安全' },
  { value: 'dontAsk', label: '免确认', optionLabel: '免确认（非交互静默执行已授权动作）', desc: '非交互静默执行已授权动作' },
  { value: 'manual', label: '谨慎受限', optionLabel: '谨慎受限（工作区沙箱保护）', desc: '受限工作区沙箱，降低潜在副作用' },
  { value: 'plan', label: '仅规划只读', optionLabel: '仅规划只读（只分析与出方案，不改文件）', desc: '只阅读分析与输出方案，不直接改文件或执行写命令' },
]

const PERMISSION_LABEL_MAP: Record<string, string> = Object.fromEntries(PERMISSION_MODES.map(x => [x.value, x.label]))
const VALID_PERMISSION_SET = new Set<string>(PERMISSION_MODES.map(x => x.value))

const THINKING_LEVELS: { value: ThinkingLevel; label: string; short: string; desc: string }[] = [
  { value: 'off', label: '关闭思考', short: '关闭', desc: '直接作答，延迟最低' },
  { value: 'minimal', label: '极简思考', short: '极简', desc: '轻量快速推理' },
  { value: 'low', label: '轻量思考', short: '低', desc: '适合简单查询与路由' },
  { value: 'medium', label: '均衡思考', short: '中', desc: '日常任务均衡深度' },
  { value: 'high', label: '深度思考', short: '高', desc: '复杂任务多步推理' },
  { value: 'xhigh', label: '极深思考', short: '极高', desc: '高难度排障与架构推演' },
  { value: 'max', label: '极限思考', short: '极限', desc: '最高推理预算（自动映射引擎）' },
]

const THINKING_LABEL_MAP: Record<string, string> = Object.fromEntries(THINKING_LEVELS.map(x => [x.value, x.label]))

interface SlashCommandItem {
  cmd: string
  desc: string
  insert: string
  autoSend: boolean
  action?: 'stop' | 'new_chat'
  aliases?: string[]
}

const SLASH_COMMANDS: SlashCommandItem[] = [
  { cmd: '/状态', desc: '查看 GY 智能体 运行配置、工位负载与在线渠道状态', insert: '/状态', autoSend: true, aliases: ['/status'] },
  { cmd: '/计划', desc: '列出当前活跃或待审批的 DAG 任务计划', insert: '/计划', autoSend: true, aliases: ['/plan'] },
  { cmd: '/压缩', desc: '整理并压缩当前对话上下文，释放 token 空间', insert: '/压缩', autoSend: true, aliases: ['/compact'] },
  { cmd: '/停止', desc: '立即中止当前正在进行中的推理或后台轮次', insert: '/停止', autoSend: false, action: 'stop', aliases: ['/stop'] },
  { cmd: '/新对话', desc: '新建智能体（网页 / 微信 / QQ / 飞书）', insert: '/新对话', autoSend: false, action: 'new_chat', aliases: ['/new'] },
  { cmd: '/直通', desc: '跳过 GY 智能体 直接创建执行工单：/直通 <任务描述>', insert: '/直通 ', autoSend: false, aliases: ['/direct'] },
  { cmd: '/帮助', desc: '查看 GY 智能体 全部快捷口令与使用指引', insert: '/帮助', autoSend: true, aliases: ['/help'] },
  { cmd: '/SA', desc: '唤醒 GY 智能体（同时兼容旧口令 /SA、/总控）', insert: '/SA ', autoSend: false, aliases: ['/总控', '/助手'] },
]

const DIRECTOR_CTX_STORAGE_KEY = 'sa-director-ctx-v1'

function loadSavedContext(): DirectorChatContext {
  try {
    const raw = localStorage.getItem(DIRECTOR_CTX_STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed as DirectorChatContext : {}
  } catch {
    return {}
  }
}

function saveContextPrefs(ctx: DirectorChatContext) {
  try {
    localStorage.setItem(DIRECTOR_CTX_STORAGE_KEY, JSON.stringify(ctx))
  } catch { /* ignore */ }
}

const BUILTIN_TEMPLATES: PromptTemplate[] = [
  { id: 'tpl_bugfix', title: '定位并修复线上问题', category: '工程排查', builtin: true, prompt: '请先排查服务日志与最近变更，定位导致问题的根因；给出修复方案并在本地跑通回归测试后再汇报。' },
  { id: 'tpl_review', title: '全面安全与代码审计', category: '代码审查', builtin: true, prompt: '请对当前项目做一次系统性的安全与质量审查（鉴权、注入风险、异常处理、并发竞态与性能瓶颈），按严重程度分级列出改进项。' },
  { id: 'tpl_dag', title: '拆解为 DAG 并行计划', category: '任务编排', builtin: true, prompt: '请将以下需求拆解为多步骤 DAG 任务计划（先使用 mission_create 且 autoStart:false 生成方案让我审批），明确每一步的交付物和验收命令：\n' },
  { id: 'tpl_ops', title: '主机与服务健康巡检', category: '系统运维', builtin: true, prompt: '请检查宿主机负载、内存、磁盘、运行中容器、最近报错事件以及各模型服务商健康状态，输出一份简明巡检摘要。' },
  { id: 'tpl_summary', title: '沉淀今日工作复盘', category: '总结沉淀', builtin: true, prompt: '请汇总今天完成的全部工单、关键技术决策、遇到的坑点以及明日优先推进项，并把可复用经验写入长期记忆。' },
]

function loadCustomTemplates(): PromptTemplate[] {
  try {
    const raw = localStorage.getItem('sa-director-templates')
    if (!raw) return []
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter(x => x && typeof x.title === 'string' && typeof x.prompt === 'string') : []
  } catch { return [] }
}

function saveCustomTemplates(list: PromptTemplate[]) {
  try { localStorage.setItem('sa-director-templates', JSON.stringify(list)) } catch { /* ignore */ }
}

async function readAttachmentFile(file: File): Promise<DirectorAttachmentDraft> {
  const mime = file.type || (/\.(png|jpe?g|gif|webp)$/i.test(file.name) ? `image/${file.name.split('.').pop()!.toLowerCase().replace('jpg', 'jpeg')}` : 'text/plain')
  if (mime.startsWith('image/')) {
    if (file.size > 4.5 * 1024 * 1024) throw new Error(`图片「${file.name}」超过 4.5 MB 上限`)
    const dataUrl = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => resolve(String(reader.result || ''))
      reader.onerror = () => reject(new Error(`读取图片「${file.name}」失败`))
      reader.readAsDataURL(file)
    })
    return { id: `${Date.now()}_${Math.random()}`, name: file.name || 'clipboard.png', mimeType: mime, dataUrl, size: file.size }
  }
  if (file.size > 120 * 1024) throw new Error(`文本/代码附件「${file.name}」超过 120 KB，请截选关键片段或放进项目库`)
  const textContent = await file.text()
  return { id: `${Date.now()}_${Math.random()}`, name: file.name || 'attachment.txt', mimeType: mime || 'text/plain', textContent, size: file.size }
}

interface ToolCallItem {
  id: string
  name: string
  arguments: Record<string, unknown>
}

interface DirMessage {
  id: number
  sessionId: string
  role: 'user' | 'assistant' | 'tool' | 'event'
  content: string
  toolCalls?: ToolCallItem[]
  toolCallId?: string
  toolName?: string
  meta?: Record<string, unknown>
  archived: boolean
  createdAt: string
}

interface PendingAct {
  id: string
  sessionId: string
  toolName: string
  args: Record<string, unknown>
  summary: string
  status: 'pending' | 'approved' | 'rejected' | 'expired'
  resultText?: string
  meta?: {
    rememberable?: boolean
    rememberScopeSummary?: string
  }
  expiresAt: string
  createdAt: string
}

interface ApprovalGrantItem {
  id: string
  scopeKey: string
  toolName: string
  patternSummary: string
  ownerKey: string
  expiresAt: string
  createdAt: string
  usedCount: number
}

interface SessionItem {
  id: string
  channel: 'wechat' | 'web' | 'feishu' | 'qq'
  userId: string
  title: string
  summary: string
  preferences?: Record<string, unknown>
  focusTicketId?: string
  messageCount: number
  pendingActions: number
  lastMessage?: string
  updatedAt: string
}

interface DirectorContextUsageView {
  usedTokens: number
  historyTokens: number
  systemTokens: number
  lastPromptTokens?: number
  effectiveContextTokens: number
  modelContextWindow: number
  compactTriggerTokens: number
  usedPercent: number
  activeMessageCount: number
  activeBytes: number
}

interface PendingFollowup {
  id: string
  sessionId: string
  triggerKind: string
  targetId: string
  instruction: string
  status: string
  createdAt: string
}

interface TrackStep {
  id: string
  kind: 'thinking' | 'tool'
  step: number
  title: string
  toolName?: string
  action?: string
  status: 'running' | 'ok' | 'error' | 'thinking'
  ms?: number
  summary?: string
  pendingActionId?: string
}

interface TeamBotOption {
  id?: string
  handle: string
  name: string
  avatar: string
  roleTitle?: string
  autonomyLevel?: 'read_only' | 'confirm_write' | 'autonomous'
  enabled?: boolean
}

interface LiveTurnState {
  mode: 'send' | 'reconnect'
  sessionId: string
  userText: string
  userContext?: DirectorChatContext
  bot?: TeamBotOption
  createdAt: string
  startedAtMs: number
  streamText: string
  thoughtText: string
  steps: TrackStep[]
  doneReply?: string
  durationMs?: number
  aborted?: boolean
  model?: string
}

const CHANNEL_LABEL: Record<string, string> = { wechat: '微信', web: '网页', feishu: '飞书', qq: 'QQ' }

function fmtTok(n: number): string {
  if (n >= 100_000) return `${Math.round(n / 1000)}k`
  if (n >= 10_000) return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}k`
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`
  return String(n)
}

function fmtDuration(ms?: number): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return ''
  if (ms < 1000) return `${Math.round(ms)}ms`
  return `${(ms / 1000).toFixed(1)}s`
}

function summarizeContextTags(ctx?: DirectorChatContext | Record<string, unknown>): string[] {
  if (!ctx || typeof ctx !== 'object') return []
  const c = ctx as DirectorChatContext
  const tags: string[] = []
  if (c.projectName || c.projectId) {
    tags.push(`项目：${c.projectName || c.projectId}${c.projectMode ? ` (${c.projectMode})` : ''}`)
  }
  if (c.customDir) {
    const shortDir = c.customDir.length > 36 ? `…${c.customDir.slice(-34)}` : c.customDir
    tags.push(`目录：${shortDir}`)
  }
  if (c.runnerId) tags.push(`引擎：${c.runnerId}`)
  if (c.model) tags.push(`模型：${c.model}`)
  if (c.permissionMode) tags.push(`权限：${PERMISSION_LABEL_MAP[c.permissionMode] || c.permissionMode}`)
  if (c.thinkingLevel) tags.push(`思考：${THINKING_LABEL_MAP[c.thinkingLevel] || c.thinkingLevel}`)
  if (c.strategy === 'plan_first') tags.push('先出 DAG 方案')
  if (c.strategy === 'council_first') tags.push('先多角色会商')
  if (c.requireVerify && (c.projectId || c.customDir || (c.strategy && c.strategy !== 'auto'))) {
    tags.push('要求客观验收')
  }
  return tags
}

/**
 * 解析用户消息正文：
 * - 若有 `meta.context`，直接生成紧凑标签数组；
 * - 若为历史遗留 `[需求上下文约束]\n- ...` 前缀文本，自动剥离并转为折叠小标签，保持用户气泡清爽。
 */
function parseUserMessageDisplay(m: DirMessage): { body: string; metaTags: string[]; legacyHints: string[] } {
  const metaCtx = m.meta && typeof m.meta.context === 'object' && m.meta.context !== null
    ? (m.meta.context as Record<string, unknown>)
    : undefined
  const metaTags = summarizeContextTags(metaCtx)
  const raw = m.content || ''
  const legacyMatch = /^\[需求上下文约束\]\r?\n((?:- [^\r\n]+\r?\n)+)(?:\r?\n)?([\s\S]*)$/.exec(raw)
  if (!legacyMatch) {
    return { body: raw, metaTags, legacyHints: [] }
  }
  const legacyHints = legacyMatch[1]!
    .split(/\r?\n/)
    .map(l => l.replace(/^- /, '').trim())
    .filter(Boolean)
  const cleanBody = (legacyMatch[2] ?? '').trim() || raw
  return { body: cleanBody, metaTags, legacyHints }
}

const STARTER_CARDS: { title: string; desc: string; icon: string; prompt: string; sendNow?: boolean }[] = [
  {
    title: '拆解任务，分头开发',
    desc: '用 DAG 安排并行任务，汇总测试后等你批准',
    icon: 'missions',
    prompt: '请先分析需求并用 DAG 任务计划拆解：出方案 → 并行子任务（使用 worktree 隔离分支） → 汇总测试 → 等我批准。具体需求如下：\n',
  },
  {
    title: '修改网页并验证效果',
    desc: '在浏览器里检查改动，附上截图和验证结果',
    icon: 'globe',
    prompt: '请修改指定项目的网页功能，要求提交表单后刷新页面数据仍然存在，并运行 browser_verify 完成断言与截图留证，最后提交审查与交付回执。具体修改：\n',
  },
  {
    title: '查看运行状态与花费',
    desc: '汇总进行中的任务、巡检、异常和今日花费',
    icon: 'pulse',
    prompt: '请排查当前所有进行中任务、定时巡检状态、今日花费与异常告警，给我一份简明汇总。',
    sendNow: true,
  },
  {
    title: '记住我的工作习惯',
    desc: '例如先说结论，修改代码时附上测试结果',
    icon: 'memory',
    prompt: '记住我的长期习惯：以后所有汇报先给核心结论再列明细，修改代码前必须先跑单测并附验证结果。',
  },
]

const QUICK_CHIPS: { label: string; cmd?: string; fill?: string }[] = [
  { label: '/状态', cmd: '/状态' },
  { label: '/计划', cmd: '/计划' },
  { label: '/帮助', cmd: '/帮助' },
  { label: 'DAG 拆解', fill: STARTER_CARDS[0]!.prompt },
]

const BUILTIN_TEAM_BOTS: ReadonlyArray<TeamBotOption> = [
  { handle: 'chief', name: '幕僚长', avatar: '🎖️', roleTitle: '全局统筹与主动汇报', autonomyLevel: 'confirm_write', enabled: true },
  { handle: 'researcher', name: '深度研究员', avatar: '🔭', roleTitle: '网页调研与知识库交叉检索', autonomyLevel: 'read_only', enabled: true },
  { handle: 'engineer', name: '工程专家', avatar: '🛠️', roleTitle: '架构设计与多引擎研发派单', autonomyLevel: 'confirm_write', enabled: true },
  { handle: 'ops', name: '运维哨兵', avatar: '🛡️', roleTitle: '系统巡检与安全治理', autonomyLevel: 'confirm_write', enabled: true },
  { handle: 'secretary', name: '私人秘书', avatar: '📋', roleTitle: '日程邮件分拣与会议纪要', autonomyLevel: 'confirm_write', enabled: true },
]

function findMentionedBot(text: string, bots: readonly TeamBotOption[]): TeamBotOption | undefined {
  if (!text || bots.length === 0) return undefined
  const re = /@([a-zA-Z0-9_\u4e00-\u9fa5-]{2,32})/g
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    // 忽略邮箱地址中的 `@`（如 alice@ops.example.com），避免误判为常驻角色提及
    if (m.index > 0 && /[A-Za-z0-9._%+-]/.test(text[m.index - 1]!)) continue
    const token = (m[1] ?? '').trim()
    const lower = token.toLowerCase()
    const hit = bots.find(b => b.handle.toLowerCase() === lower || b.name === token)
      ?? bots.find(b => token.startsWith(b.name) || lower.startsWith(b.handle.toLowerCase()))
    if (hit) return hit
  }
  return undefined
}

function readMessageBotMeta(m: DirMessage, bots: readonly TeamBotOption[]): TeamBotOption | undefined {
  const raw = m.meta?.bot
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>
    const handle = typeof obj.handle === 'string' ? obj.handle.trim() : ''
    const name = typeof obj.name === 'string' ? obj.name.trim() : ''
    if (handle || name) {
      const matched = handle ? bots.find(b => b.handle === handle) : undefined
      return {
        handle: handle || matched?.handle || 'bot',
        name: name || matched?.name || handle,
        avatar: typeof obj.avatar === 'string' && obj.avatar ? obj.avatar : (matched?.avatar || '🤖'),
        roleTitle: typeof obj.roleTitle === 'string' ? obj.roleTitle : matched?.roleTitle,
      }
    }
  }
  if (m.role === 'user') {
    return findMentionedBot(m.content || '', bots)
  }
  return undefined
}

interface SessionDetailState {
  session: SessionItem
  messages: DirMessage[]
  pendingActions: PendingAct[]
  followups?: PendingFollowup[]
  contextUsage?: DirectorContextUsageView
  hasMore?: boolean
  busy?: boolean
  busySince?: string
}

function detailSignature(res: SessionDetailState | null, limit: number): string {
  if (!res?.session) return ''
  const msgs = res.messages ?? []
  const last = msgs.length > 0 ? msgs[msgs.length - 1] : undefined
  const actSig = (res.pendingActions ?? []).map(a => `${a.id}:${a.status}`).join(',')
  const fwSig = (res.followups ?? []).map(f => `${f.id}:${f.status}`).join(',')
  const prefSig = JSON.stringify(res.session.preferences ?? {})
  return [
    res.session.id,
    res.session.title,
    res.session.updatedAt,
    res.session.summary || '',
    prefSig,
    limit,
    res.hasMore ? 1 : 0,
    msgs.length,
    last?.id ?? 0,
    last?.content.length ?? 0,
    actSig,
    fwSig,
    res.busy ? 1 : 0,
    res.contextUsage?.usedTokens ?? 0,
  ].join('|')
}

function extractQuickChoices(replyText: string): { label: string; text: string }[] {
  const text = replyText.trim()
  if (!text) return []
  const allLines = text.split(/\r?\n/)
  const tailLines = allLines.slice(-10).join('\n')
  const tailHasQuestion = /(?:请回复|请选择|请拍板|请确认下一步|请决定|选一个|你可以选|选哪|怎么处理|确认下|走哪|哪条|哪个方案|哪种方案|选定后|倾向|打算怎么|需要我怎么|需要我.{1,36}吗[？?]|要不要.{1,36}[？?]|是否(?:需要|现在|直接).{1,36}[？?]|[？?]\s*$)/.test(tailLines)
  if (/无需.{0,8}(?:回复|确认|干预|操作|处理)|(?:无需|不必|不用)你?(?:确认|回复|拍板)/.test(tailLines) && !tailHasQuestion) return []
  if (/^[\[【]?定时巡检/.test(text) && !tailHasQuestion) return []
  const isNoReplyLine = (line: string): boolean =>
    /(?:无需|不用|不必|不需要).{0,6}(?:你|您)?(?:回复|确认|干预|操作|拍板)/.test(line)
  const toItems = (rawItems: string[]): { label: string; text: string }[] => {
    const out: string[] = []
    for (const raw of rawItems) {
      const item = raw.trim()
      if (!item || item.startsWith('/')) continue
      if (!out.includes(item)) out.push(item)
    }
    if (out.length === 1 && /\s*[/｜|]\s*/.test(out[0]!)) {
      const split = out[0]!.split(/\s*[/｜|]\s*/).map(s => s.trim()).filter(s => s && !s.startsWith('/'))
      if (split.length >= 2 && split.length <= 4) {
        return split.map(q => ({ label: q.length <= 22 ? q : `${q.slice(0, 21)}…`, text: q }))
      }
    }
    if (out.length < 2 || out.length > 4) return []
    return out.map(q => ({ label: q.length <= 22 ? q : `${q.slice(0, 21)}…`, text: q }))
  }
  const tailHasChoiceHint = /(?:(?:请|可|直接)?(?:回复|选择|发送|点选)|请决定|选一个|你可以选|选哪|请拍板|请确认下一步|确认下|走哪|哪条|哪个方案|哪种方案|选定后|倾向|打算怎么|需要我怎么|需要我.{1,40}吗[？?]|要不要.{1,40}[？?]|是否(?:需要|现在|直接).{1,40}[？?])/.test(tailLines)

  if (tailHasQuestion || tailHasChoiceHint) {
    const nonEmpty = allLines.map(l => l.trim()).filter(Boolean)
    const blockLines: string[][] = []
    for (let i = nonEmpty.length - 1; i >= Math.max(0, nonEmpty.length - 6); i -= 1) {
      const line = nonEmpty[i]!
      if (isNoReplyLine(line)) break
      const matches = [...line.matchAll(/[「『]([^「『」』\n]{1,48})[」』]/g)].map(m => m[1]!.trim())
      if (matches.length === 0) break
      const stripped = line
        .replace(/^(?:[-•*·]\s*|(?:[1-4A-D][)）\.、]|[①②③④])\s*)/, '')
        .replace(/[「『][^「『」』\n]{1,48}[」』]/g, '')
        .replace(/(?:或者|还是|或|与|和)/g, '')
        .replace(/[\s、,，。;；/｜|·•\-–—*`]+/g, '')
      if (stripped.length > 0) break
      blockLines.unshift(matches)
    }
    const blockChoices = toItems(blockLines.flat())
    if (blockChoices.length >= 2) return blockChoices
  }

  if (tailHasChoiceHint) {
    const quoted: string[] = []
    for (const line of allLines.slice(-8)) {
      if (isNoReplyLine(line)) continue
      const matches = [...line.matchAll(/[「『]([^「『」』\n]{1,48})[」』]/g)].map(m => m[1]!.trim())
      if (matches.length === 0) continue
      const lineHasHint = /(?:(?:请|可|直接)?(?:回复|选择|发送|点选)|请决定|选一个|选哪|还是|或者|或|是否|确认下|走哪|哪条|哪个方案|哪种方案|选定后)/.test(line)
      const isBulletOption = /^\s*(?:[-•*·]|[1-4A-D][)）\.、]|[①②③④])\s*[「『]/.test(line)
      if (!lineHasHint && !isBulletOption && matches.length < 2) continue
      for (const m of matches) {
        if (!m || m.startsWith('/')) continue
        if (!quoted.includes(m)) quoted.push(m)
      }
    }
    const inlineChoices = toItems(quoted)
    if (inlineChoices.length >= 2) return inlineChoices
  }

  const promptWindow = allLines.slice(-12).join('\n')
  const hasPromptAsk = /(?:请选择|选一个|你可以选|选哪[一两]?个|以下.{0,6}方案|推荐.{0,6}方案|怎么处理|哪种方式|请确认下一步|你希望|请拍板|走哪)/.test(promptWindow)
  if (hasPromptAsk) {
    const candidates: { label: string; text: string }[] = []
    const seen = new Set<string>()
    for (const rawLine of allLines.slice(-12)) {
      const line = rawLine.trim().replace(/\*\*/g, '')
      const m = /^(?:[-•*]\s*)?(?:(?:方案|选项)\s*([A-D1-4])|([A-D])[)）\.、]|([1-4])[)）\.、]|[①②③④])\s*[：:.\-–—]?\s*(.+)$/.exec(line)
      if (!m) continue
      const idxMap: Record<string, string> = { '①': '1', '②': '2', '③': '3', '④': '4' }
      const key = m[1] || m[2] || m[3] || idxMap[line[0] ?? ''] || ''
      const body = (m[4] || '').split(/[（(：:—\-|｜]/)[0]!.trim()
      if (!body || body.length > 28) continue
      if (/^(?:已完成|已修复|已发送|已跳过|正常|无异常|检查完毕|已清理)/.test(body)) continue
      const prefix = /^[A-D]$/.test(key) ? `方案${key}` : `选项${key}`
      const label = body.length <= 16 ? `${prefix}：${body}` : `${prefix} · ${body.slice(0, 14)}…`
      const sendText = `${prefix}（${body}）`
      if (seen.has(prefix)) continue
      seen.add(prefix)
      candidates.push({ label, text: sendText })
      if (candidates.length >= 4) break
    }
    if (candidates.length >= 2) return candidates
  }

  const lastNonEmpty = [...allLines].reverse().map(l => l.trim()).find(Boolean) ?? ''
  if (
    lastNonEmpty
    && !/#[A-Z0-9]{4,8}\b/.test(tailLines)
    && !/[哪什么怎么如何多少几谁]/.test(lastNonEmpty)
    && /(?:需要我|要我|要不要我?|是否需要我?|是否现在|可以现在|现在就帮你|直接帮你).{2,42}(?:吗|可以吗|行吗|好吗)[？?]$/.test(lastNonEmpty)
  ) {
    return [
      { label: '✅ 好的，执行', text: '好的，请执行' },
      { label: '⏸️ 暂不需要', text: '暂不需要' },
    ]
  }
  return []
}

/** 将单个进度事件合并进实时轨迹状态（绝不清空已有正文输出流）。 */
function applyProgressEvent(
  prevSteps: TrackStep[],
  ev: DirectorProgressEvent,
  seqRef: { current: number },
): TrackStep[] {
  if (ev.type === 'thinking') {
    const label = `第 ${ev.step} 步 · ${ev.message}`
    const idx = prevSteps.findIndex(s => s.kind === 'thinking' && s.step === ev.step)
    if (idx >= 0) {
      return prevSteps.map((s, i) => i === idx ? { ...s, title: label, summary: ev.message } : s)
    }
    return [...prevSteps, {
      id: `think_${ev.step}_${++seqRef.current}`,
      kind: 'thinking',
      step: ev.step,
      title: label,
      status: 'thinking',
      summary: ev.message,
    }]
  }
  if (ev.type === 'tool_start') {
    const label = ev.action ? `${ev.name}(${ev.action})` : ev.name
    return [...prevSteps, {
      id: `tool_${ev.step}_${++seqRef.current}`,
      kind: 'tool',
      step: ev.step,
      title: label,
      toolName: ev.name,
      action: ev.action,
      status: 'running',
      summary: ev.summary,
    }]
  }
  if (ev.type === 'tool_done') {
    const label = ev.action ? `${ev.name}(${ev.action})` : ev.name
    const next = [...prevSteps]
    let matchedIdx = -1
    for (let i = next.length - 1; i >= 0; i -= 1) {
      const cur = next[i]!
      if (cur.kind === 'tool' && cur.status === 'running' && cur.toolName === ev.name && (cur.action ?? '') === (ev.action ?? '')) {
        matchedIdx = i
        break
      }
    }
    if (matchedIdx >= 0) {
      next[matchedIdx] = {
        ...next[matchedIdx]!,
        status: ev.ok ? 'ok' : 'error',
        ms: ev.ms,
        summary: ev.summary,
        pendingActionId: ev.pendingActionId,
      }
      return next
    }
    next.push({
      id: `tool_done_${ev.step}_${++seqRef.current}`,
      kind: 'tool',
      step: ev.step,
      title: label,
      toolName: ev.name,
      action: ev.action,
      status: ev.ok ? 'ok' : 'error',
      ms: ev.ms,
      summary: ev.summary,
      pendingActionId: ev.pendingActionId,
    })
    return next
  }
  return prevSteps
}

/**
 * Grok 式「思考与行动轨」组件：
 * - 实时流（isLive=true）：默认展开思考内容与动态工具卡片，并支持随时中止；
 * - 历史消息（isLive=false）：自动折叠为「已深度思考 X 步 · 耗时 Ys」胶囊条，点击展开可查看完整思考与工具 JSON 详情。
 */
const ThinkingActionTrack = memo(function ThinkingActionTrack({
  isLive,
  thoughtText,
  steps,
  calls,
  toolResultMap,
  durationMs,
  streamHasText,
  fullToolsLoaded,
  onLoadFullTools,
  onStop,
}: {
  isLive: boolean
  thoughtText?: string
  steps?: TrackStep[]
  calls?: ToolCallItem[]
  toolResultMap?: Map<string, DirMessage>
  durationMs?: number
  streamHasText?: boolean
  fullToolsLoaded?: boolean
  onLoadFullTools?: () => void
  onStop?: () => void
}) {
  const [open, setOpen] = useState(isLive)
  const [openToolIds, setOpenToolIds] = useState<Record<string, boolean>>({})
  const thoughtBoxRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (isLive) setOpen(true)
    else setOpen(false)
  }, [isLive])

  useEffect(() => {
    if (isLive && open && thoughtBoxRef.current) {
      thoughtBoxRef.current.scrollTop = thoughtBoxRef.current.scrollHeight
    }
  }, [isLive, open, thoughtText])

  const liveSteps = steps ?? []
  const histCalls = calls ?? []
  const trimmedThought = (thoughtText ?? '').trim()

  if (!isLive && !trimmedThought && histCalls.length === 0) return null

  const thinkingCount = isLive
    ? liveSteps.filter(s => s.kind === 'thinking').length || (trimmedThought ? 1 : 0)
    : (trimmedThought ? 1 : 0)
  const toolCount = isLive ? liveSteps.filter(s => s.kind === 'tool').length : histCalls.length
  const totalToolMs = isLive
    ? liveSteps.reduce((acc, s) => acc + (s.ms ?? 0), 0)
    : histCalls.reduce((acc, c) => {
        const res = toolResultMap?.get(c.id)
        return acc + (typeof res?.meta?.ms === 'number' ? res.meta.ms : 0)
      }, 0)
  const shownMs = durationMs && durationMs > 0 ? durationMs : totalToolMs
  const durLabel = fmtDuration(shownMs)
  const hasErr = isLive
    ? liveSteps.some(s => s.status === 'error')
    : histCalls.some(c => toolResultMap?.get(c.id)?.meta?.ok === false)
  const hasTruncatedResult = !isLive && !fullToolsLoaded && histCalls.some(c => {
    const r = toolResultMap?.get(c.id)
    return Boolean(r && (r.content.includes('…（已截断）') || r.content.length >= 1190))
  })

  let summaryText = ''
  if (isLive) {
    const lastTool = [...liveSteps].reverse().find(s => s.kind === 'tool')
    const lastThink = [...liveSteps].reverse().find(s => s.kind === 'thinking')
    if (lastTool?.status === 'running') {
      summaryText = `正在执行 ${lastTool.title}…`
    } else if (streamHasText) {
      summaryText = '正在流式生成回复…'
    } else if (lastThink?.summary) {
      summaryText = lastThink.summary
    } else if (trimmedThought) {
      summaryText = 'GY 智能体正在深度思考…'
    } else {
      summaryText = 'GY 智能体正在推理与调度…'
    }
  } else {
    const parts: string[] = []
    if (trimmedThought || thinkingCount > 0) {
      parts.push(thinkingCount > 1 ? `已深度思考 ${thinkingCount} 步` : '已深度思考')
    }
    if (toolCount > 0) parts.push(`${toolCount} 项工具调用`)
    if (durLabel) parts.push(`耗时 ${durLabel}`)
    summaryText = parts.length > 0 ? parts.join(' · ') : '思考与行动轨迹'
  }

  const toggleTool = (id: string) => {
    setOpenToolIds(prev => ({ ...prev, [id]: !prev[id] }))
  }

  return (
    <div className={['dir-track', isLive ? 'is-live' : 'is-history', open ? 'is-open' : '', hasErr ? 'is-error' : ''].filter(Boolean).join(' ')}>
      <div className="dir-track__head" role="button" tabIndex={0} aria-expanded={open} onClick={() => setOpen(v => !v)} onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setOpen(v => !v) } }}>
        <span className="dir-track__badge">
          {isLive ? <span className="dir__pulse" aria-hidden="true" /> : <span className="dir-track__spark" aria-hidden="true">✦</span>}
          <span>{summaryText}</span>
        </span>
        <span className="dir-track__stats mono">
          {toolCount > 0 && isLive && <span className="dir-track__pill">{toolCount} 工具</span>}
          {durLabel && isLive && <span className="dir-track__pill">{durLabel}</span>}
        </span>
        {isLive && onStop && (
          <button
            type="button"
            className="dir-track__stop"
            onClick={e => { e.stopPropagation(); onStop() }}
          >
            停止
          </button>
        )}
        <span className="dir-track__chev" aria-hidden="true">
          <Icon name="chevronDown" size={14} />
        </span>
      </div>

      {open && (
        <div className="dir-track__body">
          {trimmedThought && (
            <div ref={thoughtBoxRef} className="dir-thoughtbox">
              <div className="dir-thoughtbox__label">
                <span>深度推理过程</span>
                {isLive && <span className="meta">实时推演中</span>}
              </div>
              {trimmedThought}
            </div>
          )}

          {isLive && liveSteps.length > 0 && (
            <div className="dir-timeline">
              {liveSteps.map(step => (
                <div key={step.id} className={step.status === 'error' ? 'dir-tl-step is-err' : 'dir-tl-step'}>
                  <div className="dir-tl-note">
                    <span className={`dir-tl-dot ${step.kind === 'thinking' ? 'is-thinking' : step.status === 'running' ? 'is-running' : step.status === 'error' ? 'is-err' : 'is-ok'}`} />
                    <span className="dir-tl-name mono">{step.kind === 'thinking' ? `第 ${step.step} 步` : step.title}</span>
                    <span className="dir-tl-summary">{step.summary || (step.status === 'running' ? '执行中…' : '')}</span>
                    {step.kind === 'tool' && step.status !== 'running' && (
                      <span className="dir-tl-meta mono" data-tone={step.status === 'error' ? 'bad' : 'ok'}>
                        {step.status === 'error' ? '失败' : '完成'}{typeof step.ms === 'number' ? ` · ${step.ms}ms` : ''}
                      </span>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}

          {!isLive && histCalls.length > 0 && (
            <div className="dir-timeline">
              {histCalls.map(c => {
                const res = toolResultMap?.get(c.id)
                const ok = res?.meta?.ok !== false
                const act = typeof c.arguments?.action === 'string' ? c.arguments.action : ''
                const label = act ? `${c.name}.${act}` : c.name
                const isOpenTool = Boolean(openToolIds[c.id])
                const argsPreview = JSON.stringify(c.arguments ?? {})
                return (
                  <div key={c.id} className={ok ? 'dir-tl-step' : 'dir-tl-step is-err'}>
                    <button
                      type="button"
                      className="dir-tl-row"
                      aria-expanded={isOpenTool}
                      onClick={() => toggleTool(c.id)}
                    >
                      <span className={`dir-tl-dot ${ok ? 'is-ok' : 'is-err'}`} />
                      <span className="dir-tl-name mono">{label}</span>
                      <span className="dir-tl-summary mono">{argsPreview.length > 72 ? `${argsPreview.slice(0, 72)}…` : argsPreview}</span>
                      <span className="dir-tl-meta mono" data-tone={ok ? 'ok' : 'bad'}>
                        {ok ? '成功' : '失败'}{typeof res?.meta?.ms === 'number' ? ` · ${res.meta.ms}ms` : ''}
                      </span>
                      <Icon name="chevronDown" size={12} />
                    </button>
                    {isOpenTool && (
                      <div className="dir-tl-json">
                        <span className="dir-tl-json__lbl">调用参数 JSON</span>
                        <pre>{JSON.stringify(c.arguments ?? {}, null, 2)}</pre>
                        {res && (
                          <>
                            <span className="dir-tl-json__lbl">执行结果</span>
                            <pre>{fullToolsLoaded ? res.content : `${res.content.slice(0, 2400)}${res.content.length > 2400 ? '\n…（可点下方加载完整工具结果）' : ''}`}</pre>
                          </>
                        )}
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          )}

          {hasTruncatedResult && onLoadFullTools && (
            <div className="dir-track__foot">
              <button type="button" className="ghost small" onClick={onLoadFullTools}>
                加载完整 JSON 工具详情
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  )
})

interface MessageItemProps {
  m: DirMessage
  botBadge?: TeamBotOption
  toolResultMap: Map<string, DirMessage>
  manageMsgs: boolean
  picked: boolean
  fullToolsLoaded: boolean
  onLoadFullTools: () => void
  onTogglePick: (id: number) => void
  onCopy: (text: string) => void
}

const MessageItem = memo(function MessageItem({
  m,
  botBadge,
  toolResultMap,
  manageMsgs,
  picked,
  fullToolsLoaded,
  onLoadFullTools,
  onTogglePick,
  onCopy,
}: MessageItemProps) {
  let inner: ReactNode
  let alignRight = false

  if (m.role === 'event') {
    inner = (
      <div className={m.archived ? 'dir-event is-arch' : 'dir-event'}>
        <div className="dir-event__head">
          <span>平台动态</span>
          <span className="meta">{ago(m.createdAt)}</span>
        </div>
        <div className="dir-event__body"><Markdown text={m.content} /></div>
      </div>
    )
  } else if (m.role === 'user') {
    alignRight = true
    const attMeta = Array.isArray(m.meta?.attachments) ? (m.meta.attachments as Array<{ name?: string; mimeType?: string; size?: number; isImage?: boolean }>) : []
    const parsed = parseUserMessageDisplay(m)
    inner = (
      <div className={m.archived ? 'dir-turn is-user is-arch' : 'dir-turn is-user'}>
        <div className="dir-userbubble">
          {(botBadge || parsed.metaTags.length > 0) && (
            <div className="dir-msg-ctx">
              {botBadge && (
                <span className="dir-msg-ctxchip is-bot" title={botBadge.roleTitle || `${botBadge.name} (@${botBadge.handle})`}>
                  {botBadge.avatar} {botBadge.name} (@{botBadge.handle})
                </span>
              )}
              {parsed.metaTags.map(tag => (
                <span key={tag} className={tag.includes('完全权限') ? 'dir-msg-ctxchip is-bypass' : 'dir-msg-ctxchip'}>{tag}</span>
              ))}
            </div>
          )}
          {parsed.legacyHints.length > 0 && (
            <details className="dir-msg-legacyctx">
              <summary>上下文约束（{parsed.legacyHints.length} 项）</summary>
              <ul>
                {parsed.legacyHints.map((h, idx) => <li key={idx}>{h}</li>)}
              </ul>
            </details>
          )}
          {attMeta.length > 0 && (
            <div className="dir-msg-atts">
              {attMeta.map((a, idx) => (
                <span key={idx} className="dir-msg-att">
                  <Icon name="paperclip" size={11} />
                  <span>{a.name || (a.isImage ? '图片' : '附件')}{typeof a.size === 'number' ? ` (${bytes(a.size)})` : ''}</span>
                </span>
              ))}
            </div>
          )}
          {parsed.body}
        </div>
        <span className="meta dir-turn__time">{ago(m.createdAt)}</span>
      </div>
    )
  } else {
    const calls = m.toolCalls ?? []
    const thoughtText = typeof m.meta?.thought === 'string'
      ? m.meta.thought
      : typeof m.meta?.reasoning === 'string'
        ? m.meta.reasoning
        : ''
    const durationMs = typeof m.meta?.durationMs === 'number' ? m.meta.durationMs : undefined
    inner = (
      <div className={m.archived ? 'dir-turn is-ai is-arch' : 'dir-turn is-ai'}>
        {botBadge && (
          <div className="dir-rolebadge" title={botBadge.roleTitle || `${botBadge.name} (@${botBadge.handle})`}>
            <span aria-hidden="true">{botBadge.avatar}</span>
            <b>{botBadge.name}</b>
            <span className="dir-rolebadge__handle mono">@{botBadge.handle}</span>
          </div>
        )}
        {(thoughtText.trim().length > 0 || calls.length > 0) && (
          <ThinkingActionTrack
            isLive={false}
            thoughtText={thoughtText}
            calls={calls}
            toolResultMap={toolResultMap}
            durationMs={durationMs}
            fullToolsLoaded={fullToolsLoaded}
            onLoadFullTools={onLoadFullTools}
          />
        )}
        {m.content && (
          <div className="dir-prose">
            <Markdown text={m.content} />
          </div>
        )}
        <div className="dir-turn__foot">
          <span className="meta">
            {ago(m.createdAt)}
            {typeof m.meta?.model === 'string' && ` · ${m.meta.model}`}
            {typeof m.meta?.thinkingLevel === 'string' && m.meta.thinkingLevel !== 'off' && ` · ${THINKING_LABEL_MAP[m.meta.thinkingLevel] || m.meta.thinkingLevel}`}
            {typeof m.meta?.toolsCount === 'number' && m.meta.toolsCount > 0 && ` · ${m.meta.toolsCount} 次工具`}
          </span>
          {m.content && !manageMsgs && (
            <button type="button" className="dir-copy" onClick={() => onCopy(m.content)} title="复制回复">
              <Icon name="copy" size={13} />复制
            </button>
          )}
        </div>
      </div>
    )
  }

  if (!manageMsgs) return inner
  return (
    <div
      className={['dir__msgpick', alignRight ? 'is-right' : '', picked ? 'is-picked' : ''].filter(Boolean).join(' ')}
      onClick={() => onTogglePick(m.id)}
    >
      <input
        type="checkbox"
        className="dir__chk"
        checked={picked}
        onChange={() => onTogglePick(m.id)}
        onClick={e => e.stopPropagation()}
        aria-label={`选择消息 #${m.id}`}
      />
      {inner}
    </div>
  )
}, (prev, next) =>
  prev.manageMsgs === next.manageMsgs
  && prev.picked === next.picked
  && prev.fullToolsLoaded === next.fullToolsLoaded
  && prev.m.id === next.m.id
  && prev.m.archived === next.m.archived
  && prev.m.content === next.m.content
  && (prev.m.toolCalls?.length ?? 0) === (next.m.toolCalls?.length ?? 0)
  && prev.m.meta === next.m.meta
  && prev.botBadge?.handle === next.botBadge?.handle
  && prev.toolResultMap === next.toolResultMap)

/** 检测当前输入或停留目录是否为不可直接挂载的系统根目录或受保护目录，返回中文提示。 */
function getLocalBlockedDirHint(rawPath: string): string {
  const trimmed = rawPath.trim()
  if (!trimmed) return ''
  if (trimmed === '/' || trimmed === '\\' || /^[A-Za-z]:[\\/]?$/.test(trimmed)) {
    return '当前位于系统根目录或磁盘根目录，不支持直接挂载为工作目录，请先进入具体的项目子目录。'
  }
  const slash = trimmed.replace(/\\/g, '/').replace(/\/+$/, '') || '/'
  if (/^\/(?:private\/)?(?:etc|proc|sys|dev|boot)(?:\/|$)/i.test(slash)) {
    return '受保护的系统敏感目录不可作为工作目录，请选择业务项目目录。'
  }
  if (/(?:^~|\/)(?:\.ssh|\.gnupg|\.config\/superagent|\.aws|\.kube)(?:\/|$)/i.test(slash)) {
    return '受保护的凭据或状态目录不可作为工作目录，请选择业务项目目录。'
  }
  return ''
}

function HostDirBrowserModal({
  initialPath,
  onSelect,
  onClose,
}: {
  initialPath?: string
  onSelect: (path: string) => void
  onClose: () => void
}) {
  const [curPath, setCurPath] = useState(initialPath || '')
  const [data, setData] = useState<HostDirsResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState('')
  const [creatingOpen, setCreatingOpen] = useState(false)
  const [newDirName, setNewDirName] = useState('')
  const [creating, setCreating] = useState(false)
  const [createErr, setCreateErr] = useState('')

  const browse = useCallback(async (target?: string) => {
    setLoading(true)
    setErr('')
    setCreateErr('')
    try {
      const qs = target ? `?path=${encodeURIComponent(target)}` : ''
      const res = await get<HostDirsResponse>(`api/system/dirs${qs}`)
      setData(res)
      setCurPath(res.current)
    } catch (e: any) {
      setData(null)
      setErr(e?.message || '无法读取宿主机目录（可能为受保护或不存在的路径）')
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
      const res = await post<{ ok: true; dir: { name: string; path: string } }>('api/system/dirs', { parent, name: clean })
      setNewDirName('')
      setCreatingOpen(false)
      if (selectImmediately) {
        toast(`已新建并选用目录「${res.dir.name}」`)
        onSelect(res.dir.path)
        onClose()
      } else {
        toast(`已新建目录「${res.dir.name}」`)
        await browse(res.dir.path)
      }
    } catch (e: any) {
      setCreateErr(String(e?.message || e || '新建目录失败'))
    } finally {
      setCreating(false)
    }
  }, [data?.current, newDirName, creating, browse, onSelect, onClose])

  useEffect(() => {
    void browse(initialPath || undefined)
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  const trimmedCur = curPath.trim()
  const localBlockedHint = getLocalBlockedDirHint(trimmedCur || data?.current || '')
  const unverifiedManualEdit = Boolean(data?.current && trimmedCur && trimmedCur !== data.current)
  const normDir = (p?: string | null) => (p || '').replace(/[\\/]+$/, '').toLowerCase()
  const browseOnly = Boolean(
    data && (
      data.canSelect === false
      || data.current === data.home
      || (data.home && normDir(data.current) === normDir(data.home))
    ),
  )
  const disableConfirm = !trimmedCur || !data?.current || Boolean(err) || Boolean(localBlockedHint) || unverifiedManualEdit || loading || data?.canSelect === false || data?.current === data?.home || browseOnly

  return (
    <Sheet title="选择宿主机工作目录" onClose={onClose} wide>
      <div className="dir-dirbrowser">
        {data?.presets && data.presets.length > 0 && (
          <div className="dir-dirpresets">
            {data.presets.map(p => (
              <button key={p.path} type="button" className="dir-chip" onClick={() => void browse(p.path)}>
                {p.label}
              </button>
            ))}
          </div>
        )}
        <div className="fx" style={{ gap: 6 }}>
          <input
            className="mono"
            style={{ flex: 1, minWidth: 0 }}
            value={curPath}
            onChange={e => setCurPath(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') void browse(curPath.trim()) }}
            placeholder="输入宿主机绝对路径后回车…"
          />
          <button type="button" disabled={loading} onClick={() => void browse(curPath.trim())}>跳转</button>
          {data?.parent && (
            <button type="button" disabled={loading} onClick={() => void browse(data.parent!)}>上级</button>
          )}
          <button
            type="button"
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
                disabled={creating || !newDirName.trim()}
                onClick={() => void submitCreateDir(false)}
              >
                {creating ? '创建中…' : '创建并进入'}
              </button>
              <button
                type="button"
                className="primary"
                disabled={creating || !newDirName.trim()}
                onClick={() => void submitCreateDir(true)}
              >
                创建并选用
              </button>
              <button
                type="button"
                disabled={creating}
                onClick={() => { setCreatingOpen(false); setNewDirName(''); setCreateErr('') }}
              >
                取消
              </button>
            </div>
            {createErr && <p className="warn" role="alert" style={{ margin: 0, fontSize: '.78rem' }}>{createErr}</p>}
          </div>
        )}
        {(err || localBlockedHint) && (
          <p className="warn" role="alert">{err || localBlockedHint}</p>
        )}
        {!err && !localBlockedHint && browseOnly && (
          <p className="warn" role="status">
            {data?.browseOnlyReason || '主目录或含 state 的父目录仅支持向下浏览，请进入具体项目子目录后再选用'}
          </p>
        )}
        {!err && !localBlockedHint && !browseOnly && unverifiedManualEdit && (
          <p className="meta">路径已修改，请点击「跳转」或按 Enter 完成安全校验后再选用。</p>
        )}
        <div className="dir-dirlist">
          {loading ? (
            <p className="meta" style={{ padding: 10 }}>正在读取目录…</p>
          ) : (data?.items?.length ?? 0) === 0 ? (
            <p className="meta" style={{ padding: 10 }}>该目录下没有可展示的子目录</p>
          ) : (
            data!.items.map(item => (
              <button key={item.path} type="button" className="dir-dirrow" onClick={() => void browse(item.path)}>
                <span className="dir-dirrow__name">
                  <Icon name="projects" size={15} />
                  <span className="mono">{item.name}</span>
                </span>
                {item.hasGit && <span className="dir-ctxtag">git</span>}
              </button>
            ))
          )}
        </div>
        <div className="actions dialog__actions">
          <button type="button" onClick={onClose}>取消</button>
          <button
            type="button"
            className="primary"
            disabled={disableConfirm}
            title={browseOnly ? '请进入具体项目子目录后再选用' : '选用当前目录'}
            onClick={() => {
              if (data?.current && !disableConfirm) {
                onSelect(data.current)
                onClose()
              }
            }}
          >
            选用当前目录
          </button>
        </div>
      </div>
    </Sheet>
  )
}

interface DirectorComposerContextHandle {
  build: () => DirectorChatContext | undefined
  markSent: () => void
}

interface DirectorComposerProps {
  sending: boolean
  sessionId?: string
  activeChannel?: string
  thinkingLevel: ThinkingLevel
  sessionPermissionMode?: RunnerPermissionMode | ''
  modelOverride?: string
  gatewayModels?: ConsoleModelOption[]
  readyProjects: { id: string; name: string }[]
  runners: RunnerDescriptor[]
  teamBots: readonly TeamBotOption[]
  selectedBotHandle: string
  onSelectBotHandle: (handle: string) => void
  draftSeed: { id: number; text: string } | null
  focusNonce: number
  contextGetterRef?: MutableRefObject<DirectorComposerContextHandle | null>
  onChangeSessionPermission?: (next: RunnerPermissionMode | null) => Promise<boolean>
  onSend: (text: string, attachments?: DirectorAttachmentDraft[], context?: DirectorChatContext, botHandle?: string) => Promise<boolean>
  onStop: () => void
  onOpenTemplates: () => void
  onOpenSandbox?: () => void
  onOpenMeeting?: () => void
  onNewChat: () => void
}

const DirectorComposer = memo(function DirectorComposer({
  sending,
  sessionId,
  activeChannel,
  thinkingLevel,
  sessionPermissionMode,
  modelOverride,
  gatewayModels = [],
  readyProjects,
  runners,
  teamBots,
  selectedBotHandle,
  onSelectBotHandle,
  draftSeed,
  focusNonce,
  contextGetterRef,
  onChangeSessionPermission,
  onSend,
  onStop,
  onOpenTemplates,
  onOpenSandbox,
  onOpenMeeting,
  onNewChat,
}: DirectorComposerProps) {
  const [input, setInput] = useState('')
  const [attachments, setAttachments] = useState<DirectorAttachmentDraft[]>([])
  const [dragging, setDragging] = useState(false)
  const [ctxOpen, setCtxOpen] = useState(false)
  const [dirBrowserOpen, setDirBrowserOpen] = useState(false)

  const initialCtx = useMemo(() => loadSavedContext(), [])
  const [bindProjectId, setBindProjectId] = useState(initialCtx.projectId || '')
  const [bindMode, setBindMode] = useState<ProjectWorkspaceMode>(initialCtx.projectMode || 'worktree')
  const [customDir, setCustomDir] = useState(initialCtx.customDir || '')
  const [runnerId, setRunnerId] = useState(initialCtx.runnerId || '')
  const [dispatchModel, setDispatchModel] = useState(initialCtx.model || '')
  const [draftPermissionMode, setDraftPermissionMode] = useState<RunnerPermissionMode | ''>(() => (
    typeof initialCtx.permissionMode === 'string' && VALID_PERMISSION_SET.has(initialCtx.permissionMode)
      ? initialCtx.permissionMode as RunnerPermissionMode
      : ''
  ))
  const activeSid = sessionId || '__new__'
  const [sessionOverride, setSessionOverride] = useState<{ sid: string; mode: RunnerPermissionMode | '' } | null>(null)
  const [pendingClearSid, setPendingClearSid] = useState<string | null>(null)
  const [strategy, setStrategy] = useState<'auto' | 'plan_first' | 'council_first'>(initialCtx.strategy || 'auto')
  const [requireVerify, setRequireVerify] = useState(initialCtx.requireVerify !== false)

  const [slashIndex, setSlashIndex] = useState(0)
  const [slashDismissed, setSlashDismissed] = useState(false)
  const [mentionIndex, setMentionIndex] = useState(0)
  const [mentionDismissed, setMentionDismissed] = useState(false)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const prevSessionPermRef = useRef<{ sid: string; perm: RunnerPermissionMode | '' }>({
    sid: activeSid,
    perm: sessionPermissionMode || '',
  })

  useEffect(() => {
    const nextPerm = sessionPermissionMode || ''
    const prev = prevSessionPermRef.current
    prevSessionPermRef.current = { sid: activeSid, perm: nextPerm }
    if (prev.sid !== activeSid) {
      setSessionOverride(cur => (cur && cur.sid === activeSid ? cur : null))
      setPendingClearSid(cur => (cur === activeSid ? cur : null))
      return
    }
    if (prev.perm !== nextPerm) {
      setSessionOverride(null)
    }
  }, [activeSid, sessionPermissionMode])

  const supportedPermissionModes = useMemo((): RunnerPermissionMode[] => {
    if (runnerId === 'script') return []
    if (!runnerId) return PERMISSION_MODES.map(x => x.value)
    const r = runners.find(x => x.id === runnerId)
    if (r?.supportedPermissionModes?.length) return r.supportedPermissionModes
    return PERMISSION_MODES.map(x => x.value)
  }, [runnerId, runners])

  // 优先尊重本会话内的用户显式操作；切换至已有服务端偏好的会话时优先遵循该会话服务端设置，避免 localStorage 残留的完全权限越权覆盖只读会话
  const hasLocalSessionOverride = sessionOverride !== null && sessionOverride.sid === activeSid
  const rawEffectivePermission: RunnerPermissionMode | '' = hasLocalSessionOverride
    ? sessionOverride.mode
    : (sessionPermissionMode || draftPermissionMode || '')
  const displayPermission: RunnerPermissionMode | '' = runnerId === 'script'
    ? ''
    : (rawEffectivePermission && supportedPermissionModes.includes(rawEffectivePermission)
        ? rawEffectivePermission
        : '')
  const incompatibleSessionPerm = Boolean(
    sessionPermissionMode
    && runnerId
    && runnerId !== 'script'
    && !supportedPermissionModes.includes(sessionPermissionMode),
  )

  const updatePermissionMode = useCallback((next: RunnerPermissionMode | '') => {
    setDraftPermissionMode(next)
    setSessionOverride({ sid: activeSid, mode: next })
    setPendingClearSid(next ? null : activeSid)
    if (sessionId && onChangeSessionPermission) {
      void onChangeSessionPermission(next || null)
    }
  }, [activeSid, sessionId, onChangeSessionPermission])

  useEffect(() => {
    saveContextPrefs({
      ...(bindProjectId ? { projectId: bindProjectId, projectMode: bindMode } : {}),
      ...(customDir.trim() ? { customDir: customDir.trim() } : {}),
      ...(runnerId ? { runnerId } : {}),
      ...(dispatchModel && runnerId !== 'script' ? { model: dispatchModel } : {}),
      ...(draftPermissionMode && runnerId !== 'script' ? { permissionMode: draftPermissionMode } : {}),
      ...(strategy !== 'auto' ? { strategy } : {}),
      requireVerify,
    })
  }, [bindProjectId, bindMode, customDir, runnerId, dispatchModel, draftPermissionMode, strategy, requireVerify])

  const addFiles = useCallback(async (files: FileList | File[]) => {
    const list = Array.from(files)
    if (list.length === 0) return
    const next: DirectorAttachmentDraft[] = []
    for (const file of list) {
      try {
        const draft = await readAttachmentFile(file)
        next.push(draft)
      } catch (e: any) {
        toast(e?.message || '读取附件失败', true)
      }
    }
    if (next.length > 0) {
      setAttachments(prev => {
        const merged = [...prev, ...next].slice(0, 6)
        if (prev.length + next.length > 6) toast('单次最多附带 6 个附件', true)
        return merged
      })
    }
  }, [])

  useEffect(() => {
    if (!draftSeed) return
    setInput(draftSeed.text)
    setSlashDismissed(false)
    const t = setTimeout(() => textareaRef.current?.focus(), 40)
    return () => clearTimeout(t)
  }, [draftSeed])

  useEffect(() => {
    if (focusNonce <= 0) return
    const t = setTimeout(() => textareaRef.current?.focus(), 60)
    return () => clearTimeout(t)
  }, [focusNonce])

  useLayoutEffect(() => {
    const ta = textareaRef.current
    if (!ta) return
    ta.style.height = 'auto'
    const maxH = window.innerWidth < 900 ? 108 : 152
    ta.style.height = `${Math.min(maxH, Math.max(44, ta.scrollHeight))}px`
  }, [input])

  // 斜杠命令匹配（键入 `/` 且不含换行与空格后缀参数时弹出）
  const slashMatches = useMemo(() => {
    if (slashDismissed) return []
    const trimmed = input.trimStart()
    if (!trimmed.startsWith('/') || trimmed.includes('\n') || /\s/.test(trimmed)) return []
    const q = trimmed.toLowerCase()
    return SLASH_COMMANDS.filter(item =>
      item.cmd.toLowerCase().includes(q)
      || item.desc.toLowerCase().includes(q)
      || (item.aliases ?? []).some(al => al.toLowerCase().includes(q)),
    )
  }, [input, slashDismissed])

  useEffect(() => {
    setSlashIndex(0)
  }, [slashMatches.length, input])

  // `@` 快捷提及匹配（在行首或空格后键入 `@` 时弹出常驻 Bot 列表，支持 handle/名称/职责模糊筛选）
  const mentionQuery = useMemo(() => {
    if (mentionDismissed || slashMatches.length > 0) return null
    const m = /(?:^|\s)@([a-zA-Z0-9_\u4e00-\u9fa5-]*)$/.exec(input)
    return m ? { raw: m[0], query: (m[1] ?? '').toLowerCase() } : null
  }, [input, mentionDismissed, slashMatches.length])

  const mentionMatches = useMemo(() => {
    if (!mentionQuery) return []
    const q = mentionQuery.query
    if (!q) return [...teamBots]
    return teamBots.filter(b =>
      b.handle.toLowerCase().includes(q)
      || b.name.toLowerCase().includes(q)
      || (b.roleTitle ?? '').toLowerCase().includes(q),
    )
  }, [mentionQuery, teamBots])

  useEffect(() => {
    setMentionIndex(0)
  }, [mentionMatches.length, mentionQuery?.query])

  const selectedBot = useMemo(
    () => (selectedBotHandle ? teamBots.find(b => b.handle === selectedBotHandle) : undefined),
    [selectedBotHandle, teamBots],
  )

  const insertBotMention = useCallback((bot: TeamBotOption, replaceTrailingToken = false) => {
    setMentionDismissed(false)
    setInput(prev => {
      if (replaceTrailingToken) {
        const replaced = prev.replace(/(^|\s)@[a-zA-Z0-9_\u4e00-\u9fa5-]*$/, `$1@${bot.handle} `)
        if (replaced !== prev) return replaced
      }
      if (prev.includes(`@${bot.handle}`)) return prev
      const trimmed = prev.trimStart()
      return trimmed ? `@${bot.handle} ${trimmed}` : `@${bot.handle} `
    })
    setTimeout(() => textareaRef.current?.focus(), 20)
  }, [])

  const buildStructuredContext = useCallback((): DirectorChatContext | undefined => {
    const ctx: DirectorChatContext = {}
    if (bindProjectId) {
      const proj = readyProjects.find(p => p.id === bindProjectId)
      ctx.projectId = bindProjectId
      if (proj?.name) ctx.projectName = proj.name
      ctx.projectMode = bindMode
    } else if (customDir.trim()) {
      ctx.customDir = customDir.trim()
    }
    if (runnerId) ctx.runnerId = runnerId
    if (runnerId !== 'script' && dispatchModel) ctx.model = dispatchModel
    else if (modelOverride) ctx.model = modelOverride
    ctx.thinkingLevel = thinkingLevel
    if (displayPermission) {
      ctx.permissionMode = displayPermission
    } else if (runnerId !== 'script' && (pendingClearSid === activeSid || incompatibleSessionPerm)) {
      ctx.permissionMode = null
    }
    if (strategy !== 'auto') ctx.strategy = strategy
    if (bindProjectId || customDir.trim() || strategy !== 'auto') {
      ctx.requireVerify = requireVerify
    }
    return Object.keys(ctx).length > 0 ? ctx : undefined
  }, [bindProjectId, bindMode, customDir, runnerId, dispatchModel, modelOverride, thinkingLevel, displayPermission, pendingClearSid, activeSid, incompatibleSessionPerm, strategy, requireVerify, readyProjects])

  const markContextSent = useCallback(() => {
    setPendingClearSid(prev => (prev === activeSid ? null : prev))
  }, [activeSid])

  useLayoutEffect(() => {
    if (!contextGetterRef) return
    contextGetterRef.current = { build: buildStructuredContext, markSent: markContextSent }
    return () => {
      if (contextGetterRef.current?.build === buildStructuredContext) {
        contextGetterRef.current = null
      }
    }
  }, [contextGetterRef, buildStructuredContext, markContextSent])

  const activeChips = useMemo(() => {
    const chips: { key: string; label: string; tone?: 'bypass'; onClear?: () => void }[] = []
    if (selectedBot) {
      chips.push({
        key: 'bot',
        label: `常驻角色：${selectedBot.avatar} ${selectedBot.name} (@${selectedBot.handle})`,
        onClear: () => onSelectBotHandle(''),
      })
    }
    if (bindProjectId) {
      const pName = readyProjects.find(p => p.id === bindProjectId)?.name || bindProjectId
      chips.push({ key: 'project', label: `项目：${pName} · ${bindMode}`, onClear: () => setBindProjectId('') })
    } else if (customDir.trim()) {
      const shortDir = customDir.trim().length > 28 ? `…${customDir.trim().slice(-26)}` : customDir.trim()
      chips.push({ key: 'dir', label: `目录：${shortDir}`, onClear: () => setCustomDir('') })
    }
    if (runnerId) {
      const rName = runners.find(r => r.id === runnerId)?.name || runnerId
      chips.push({ key: 'runner', label: `引擎：${rName}`, onClear: () => setRunnerId('') })
    }
    if (dispatchModel && runnerId !== 'script') {
      chips.push({ key: 'dispatchModel', label: `模型：${dispatchModel}`, onClear: () => setDispatchModel('') })
    }
    if (displayPermission) {
      chips.push({
        key: 'permission',
        label: `权限：${PERMISSION_LABEL_MAP[displayPermission] || displayPermission}`,
        tone: displayPermission === 'bypassPermissions' ? 'bypass' : undefined,
        onClear: () => updatePermissionMode(''),
      })
    }
    if (strategy === 'plan_first') {
      chips.push({ key: 'strategy', label: '先出 DAG 方案', onClear: () => setStrategy('auto') })
    } else if (strategy === 'council_first') {
      chips.push({ key: 'strategy', label: '先多角色会商', onClear: () => setStrategy('auto') })
    }
    if (thinkingLevel !== 'medium') {
      chips.push({ key: 'think', label: `思考：${THINKING_LABEL_MAP[thinkingLevel] || thinkingLevel}` })
    }
    return chips
  }, [selectedBot, onSelectBotHandle, bindProjectId, bindMode, customDir, runnerId, dispatchModel, displayPermission, updatePermissionMode, strategy, thinkingLevel, readyProjects, runners])

  const submit = async (overrideCmd?: string) => {
    const raw = (overrideCmd ?? input).trim()
    const currentAtts = overrideCmd ? [] : attachments
    if (!raw && currentAtts.length === 0) return
    const isSlash = raw.startsWith('/')
    const ctx = isSlash ? undefined : buildStructuredContext()
    const effectiveBotHandle = isSlash ? undefined : (selectedBotHandle || undefined)
    if (!overrideCmd) {
      setInput('')
      setAttachments([])
      setSlashDismissed(false)
      setMentionDismissed(false)
    }
    const ok = await onSend(raw, currentAtts.length > 0 ? currentAtts : undefined, ctx, effectiveBotHandle)
    if (ok && !isSlash) {
      markContextSent()
    }
    if (!ok && !overrideCmd) {
      setInput(prev => (prev ? prev : raw))
      if (currentAtts.length > 0) setAttachments(prev => (prev.length > 0 ? prev : currentAtts))
    }
  }

  const pickSlashCommand = (item: SlashCommandItem) => {
    setSlashDismissed(false)
    if (item.action === 'stop') {
      setInput('')
      onStop()
      return
    }
    if (item.action === 'new_chat') {
      setInput('')
      onNewChat()
      return
    }
    if (item.autoSend) {
      setInput('')
      void submit(item.insert)
      return
    }
    setInput(item.insert)
    setTimeout(() => textareaRef.current?.focus(), 20)
  }

  return (
    <div className="dir-dock">
      <div className="dir-dock__inner">
        {activeChips.length > 0 && (
          <div className="dir-ctxbar" aria-label="已激活上下文胶囊">
            {activeChips.map(ch => (
              <span key={ch.key} className={ch.tone === 'bypass' ? 'dir-ctxchip is-bypass' : 'dir-ctxchip'}>
                <span>{ch.label}</span>
                {ch.onClear && (
                  <button type="button" className="dir-ctxchip__x" aria-label={`移除 ${ch.label}`} onClick={ch.onClear}>×</button>
                )}
              </span>
            ))}
          </div>
        )}

        {ctxOpen && (
          <div className="dir-ctxpanel">
            <div className="dir-ctxpanel-grid">
              <label className="dir-ctxfield">
                <span>目标项目（与自定义目录互斥）</span>
                <select
                  value={bindProjectId}
                  onChange={e => {
                    const next = e.target.value
                    setBindProjectId(next)
                    if (next) setCustomDir('')
                  }}
                >
                  <option value="">不限定项目</option>
                  {readyProjects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
                </select>
              </label>
              {bindProjectId ? (
                <label className="dir-ctxfield">
                  <span>代码挂载模式</span>
                  <select value={bindMode} onChange={e => setBindMode(e.target.value as ProjectWorkspaceMode)}>
                    <option value="worktree">worktree 隔离分支</option>
                    <option value="copy">copy 独立副本</option>
                    <option value="direct">direct 直接改原件</option>
                  </select>
                </label>
              ) : (
                <label className="dir-ctxfield">
                  <span>宿主机自定义目录（可选）</span>
                  <div className="dir-ctxdir-row">
                    <input
                      className="mono"
                      value={customDir}
                      onChange={e => {
                        setCustomDir(e.target.value)
                        if (e.target.value.trim()) setBindProjectId('')
                      }}
                      placeholder="例如 /home/dev/app"
                    />
                    <button type="button" className="small" onClick={() => setDirBrowserOpen(true)}>浏览</button>
                  </div>
                </label>
              )}
              <label className="dir-ctxfield">
                <span>偏好执行引擎</span>
                <select
                  value={runnerId}
                  onChange={e => {
                    const nextRunner = e.target.value
                    setRunnerId(nextRunner)
                    if (nextRunner === 'script') {
                      setDraftPermissionMode('')
                      setDispatchModel('')
                    } else {
                      if (nextRunner === 'pi' && dispatchModel && !gatewayModels.some(m => m.ref === dispatchModel)) {
                        setDispatchModel('')
                      }
                      if (nextRunner && rawEffectivePermission) {
                        const nextDesc = runners.find(r => r.id === nextRunner)
                        if (nextDesc?.supportedPermissionModes?.length && !nextDesc.supportedPermissionModes.includes(rawEffectivePermission)) {
                          updatePermissionMode('')
                        }
                      }
                    }
                  }}
                >
                  <option value="">由 GY 智能体 自动挑选</option>
                  {runners.map(r => (
                    <option key={r.id} value={r.id} disabled={!r.available}>
                      {r.name}{r.available ? '' : '（未就绪）'}
                    </option>
                  ))}
                </select>
              </label>
              <div className="dir-ctxfield">
                <span>偏好执行模型（派单用）</span>
                <RunnerModelSelect
                  runnerId={runnerId}
                  runners={runners}
                  gatewayModels={gatewayModels}
                  value={runnerId === 'script' ? '' : dispatchModel}
                  onChange={setDispatchModel}
                  disabled={runnerId === 'script'}
                  ariaLabel="偏好执行模型"
                  defaultLabel={runnerId === 'script' ? '脚本执行器不使用模型' : '默认（跟随全局或引擎设定）'}
                />
              </div>
              <label className="dir-ctxfield">
                <span>偏好执行权限（最高完全权限）</span>
                <select
                  aria-label="偏好执行权限"
                  className={displayPermission === 'bypassPermissions' ? 'is-bypass' : undefined}
                  disabled={runnerId === 'script'}
                  value={displayPermission}
                  onChange={e => updatePermissionMode((e.target.value || '') as RunnerPermissionMode | '')}
                >
                  <option value="">
                    {runnerId === 'script' ? '脚本执行器不使用 AI 权限模式' : '默认（跟随全局执行设置）'}
                  </option>
                  {PERMISSION_MODES.filter(m => supportedPermissionModes.includes(m.value)).map(m => (
                    <option key={m.value} value={m.value}>{m.optionLabel}</option>
                  ))}
                </select>
              </label>
              <label className="dir-ctxfield">
                <span>执行策略</span>
                <select value={strategy} onChange={e => setStrategy(e.target.value as any)}>
                  <option value="auto">自动理解并派发</option>
                  <option value="plan_first">先出 DAG 方案确认</option>
                  <option value="council_first">先多角色会商</option>
                </select>
              </label>
            </div>
            <label className="dir-ctxcheck">
              <input type="checkbox" checked={requireVerify} onChange={e => setRequireVerify(e.target.checked)} />
              <span>要求客观证据验收（测试命令 / 浏览器自检）</span>
            </label>
          </div>
        )}

        <div className="dir-botbar" role="group" aria-label="常驻 Bot 团队切换与 @ 提及">
          <button
            type="button"
            className={!selectedBotHandle ? 'dir-botpill is-active' : 'dir-botpill'}
            aria-pressed={!selectedBotHandle}
            title="使用默认 GY 智能体全局助手"
            onClick={() => onSelectBotHandle('')}
          >
            <span aria-hidden="true">✦</span>
            <span>默认 GY</span>
          </button>
          {teamBots.map(bot => {
            const active = selectedBotHandle === bot.handle
            return (
              <div key={bot.handle} className={active ? 'dir-botpill-group is-active' : 'dir-botpill-group'}>
                <button
                  type="button"
                  className={active ? 'dir-botpill is-active' : 'dir-botpill'}
                  aria-label={`${bot.name} (@${bot.handle})`}
                  aria-pressed={active}
                  title={`${bot.name} (@${bot.handle})${bot.roleTitle ? ` · ${bot.roleTitle}` : ''}（点击切换为当前常驻角色）`}
                  onClick={() => {
                    onSelectBotHandle(active ? '' : bot.handle)
                    setTimeout(() => textareaRef.current?.focus(), 20)
                  }}
                >
                  <span aria-hidden="true">{bot.avatar}</span>
                  <span>{bot.name}</span>
                  <span className="dir-botpill__handle sr-only">@{bot.handle}</span>
                  {bot.autonomyLevel === 'read_only' && <span className="dir-botpill__tag">只读</span>}
                </button>
                <button
                  type="button"
                  className="dir-botpill__at"
                  aria-label={`在输入框提及 @${bot.handle}`}
                  title={`在输入框插入 @${bot.handle} 快捷提及或接力`}
                  onClick={() => insertBotMention(bot, false)}
                >
                  @
                </button>
              </div>
            )
          })}
          <a className="dir-botmanage" href="#/hub?tab=automation" title="前往幕僚长与常驻 Bot 团队工作室">管理团队 →</a>
        </div>

        <div className="dir-composer-wrap">
          {mentionMatches.length > 0 && (
            <div className="dir-slashmenu" role="listbox" aria-label="快捷提及常驻角色">
              <div className="dir-slashmenu__head">
                <span>快捷提及常驻角色（@botHandle）</span>
                <span>↑↓ 选择 · Enter / Tab 插入</span>
              </div>
              {mentionMatches.map((bot, idx) => (
                <button
                  key={bot.handle}
                  type="button"
                  role="option"
                  aria-selected={idx === mentionIndex}
                  className={idx === mentionIndex ? 'dir-slashitem is-active' : 'dir-slashitem'}
                  onMouseEnter={() => setMentionIndex(idx)}
                  onMouseDown={e => { e.preventDefault(); insertBotMention(bot, true) }}
                >
                  <span className="dir-slashcmd">{bot.avatar} @{bot.handle}</span>
                  <span className="dir-slashdesc">{bot.name}{bot.roleTitle ? ` · ${bot.roleTitle}` : ''}</span>
                  {bot.autonomyLevel === 'read_only' && <span className="dir-slashalias">只读</span>}
                </button>
              ))}
            </div>
          )}

          {slashMatches.length > 0 && (
            <div className="dir-slashmenu" role="listbox" aria-label="斜杠命令补全">
              <div className="dir-slashmenu__head">
                <span>快捷斜杠命令</span>
                <span>↑↓ 选择 · Enter / Tab 执行</span>
              </div>
              {slashMatches.map((item, idx) => (
                <button
                  key={item.cmd}
                  type="button"
                  role="option"
                  aria-selected={idx === slashIndex}
                  className={idx === slashIndex ? 'dir-slashitem is-active' : 'dir-slashitem'}
                  onMouseEnter={() => setSlashIndex(idx)}
                  onMouseDown={e => { e.preventDefault(); pickSlashCommand(item) }}
                >
                  <span className="dir-slashcmd">{item.cmd}</span>
                  <span className="dir-slashdesc">{item.desc}</span>
                  {item.aliases?.includes('/总控') && <span className="dir-slashalias">兼容 /总控</span>}
                </button>
              ))}
            </div>
          )}

          <div
            className={dragging ? 'dir-box is-dragging' : 'dir-box'}
            onDragOver={e => { e.preventDefault(); setDragging(true) }}
            onDragLeave={() => setDragging(false)}
            onDrop={e => {
              e.preventDefault()
              setDragging(false)
              if (e.dataTransfer.files?.length) void addFiles(e.dataTransfer.files)
            }}
          >
            {attachments.length > 0 && (
              <div className="dir-atts">
                {attachments.map(att => (
                  <div key={att.id} className="dir-att">
                    <Icon name={att.dataUrl ? 'image' : 'paperclip'} size={14} />
                    <span className="dir-att__name" title={att.name}>{att.name}</span>
                    <span className="meta">{bytes(att.size)}</span>
                    <button
                      type="button"
                      className="dir-att__rm"
                      aria-label={`移除 ${att.name}`}
                      onClick={() => setAttachments(list => list.filter(x => x.id !== att.id))}
                    >×</button>
                  </div>
                ))}
              </div>
            )}
            <input
              ref={fileInputRef}
              type="file"
              multiple
              accept="image/*,.txt,.md,.log,.json,.yaml,.yml,.ts,.tsx,.js,.jsx,.py,.go,.rs,.sh,.sql,.csv,.css,.html"
              style={{ display: 'none' }}
              onChange={e => {
                if (e.target.files?.length) void addFiles(e.target.files)
                e.target.value = ''
              }}
            />
            <textarea
              ref={textareaRef}
              aria-label="给 GY 智能体的消息"
              rows={1}
              value={input}
              onChange={e => { setSlashDismissed(false); setMentionDismissed(false); setInput(e.target.value) }}
              onPaste={e => {
                const items = Array.from(e.clipboardData?.items ?? [])
                const files = items.filter(it => it.kind === 'file').map(it => it.getAsFile()).filter((f): f is File => f !== null)
                if (files.length > 0) {
                  e.preventDefault()
                  void addFiles(files)
                }
              }}
              onKeyDown={e => {
                if (mentionMatches.length > 0) {
                  if (e.key === 'ArrowDown') {
                    e.preventDefault()
                    setMentionIndex(i => (i + 1) % mentionMatches.length)
                    return
                  }
                  if (e.key === 'ArrowUp') {
                    e.preventDefault()
                    setMentionIndex(i => (i - 1 + mentionMatches.length) % mentionMatches.length)
                    return
                  }
                  if (e.key === 'Escape') {
                    e.preventDefault()
                    setMentionDismissed(true)
                    return
                  }
                  if ((e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) && !e.nativeEvent.isComposing) {
                    const chosen = mentionMatches[mentionIndex]
                    if (chosen) {
                      e.preventDefault()
                      insertBotMention(chosen, true)
                      return
                    }
                  }
                }
                if (slashMatches.length > 0) {
                  if (e.key === 'ArrowDown') {
                    e.preventDefault()
                    setSlashIndex(i => (i + 1) % slashMatches.length)
                    return
                  }
                  if (e.key === 'ArrowUp') {
                    e.preventDefault()
                    setSlashIndex(i => (i - 1 + slashMatches.length) % slashMatches.length)
                    return
                  }
                  if (e.key === 'Escape') {
                    e.preventDefault()
                    setSlashDismissed(true)
                    return
                  }
                  if ((e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) && !e.nativeEvent.isComposing) {
                    const chosen = slashMatches[slashIndex]
                    if (chosen) {
                      e.preventDefault()
                      pickSlashCommand(chosen)
                      return
                    }
                  }
                }
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && (input.trim() || attachments.length > 0)) {
                  if (window.innerWidth >= 960 || e.ctrlKey || e.metaKey) {
                    e.preventDefault()
                    void submit()
                  }
                }
              }}
              placeholder={
                selectedBot
                  ? `向 ${selectedBot.avatar} ${selectedBot.name} (@${selectedBot.handle}) 下达目标，@ 提及/接力其他角色，/ 看命令`
                  : activeChannel === 'feishu'
                    ? '发消息给 GY 智能体（输入 @ 点名常驻角色，/ 查看快捷命令，支持粘贴截图/拖入日志，同步推送飞书）…'
                    : activeChannel === 'qq'
                      ? '发消息给 GY 智能体（输入 @ 点名常驻角色，/ 查看快捷命令，支持粘贴截图/拖入日志，同步推送 QQ）…'
                      : '向 GY 智能体 下达目标，@ 点名团队角色，/ 看命令'
              }
            />
            <div className="dir-box__bar">
              <div className="dir-box__chips">
                <button
                  type="button"
                  className="dir-chip"
                  title="上传截图、日志或代码文件（也可直接 Ctrl+V 粘贴或拖拽到输入框）"
                  onClick={() => fileInputRef.current?.click()}
                >
                  <Icon name="paperclip" size={13} />
                  <span>附件{attachments.length > 0 ? ` (${attachments.length})` : ''}</span>
                </button>
                {onOpenSandbox && (
                  <button
                    type="button"
                    className="dir-chip"
                    title="运行轻量 Python/JS 沙箱并生成图表/Excel/HTML 交付物"
                    onClick={onOpenSandbox}
                  >
                    <span>🧪 代码沙箱</span>
                  </button>
                )}
                {onOpenMeeting && (
                  <button
                    type="button"
                    className="dir-chip"
                    title="上传会议录音或纪要文本，自动拆解待办并一键转工单"
                    onClick={onOpenMeeting}
                  >
                    <span>📋 会议纪要</span>
                  </button>
                )}
                <button
                  type="button"
                  className="dir-chip"
                  onClick={onOpenTemplates}
                >
                  <span>模板库</span>
                </button>
                <button
                  type="button"
                  className={ctxOpen || activeChips.length > 0 ? 'dir-chip is-on' : 'dir-chip'}
                  onClick={() => setCtxOpen(v => !v)}
                >
                  <Icon name="settings" size={13} />
                  <span>上下文{activeChips.length > 0 ? ` (${activeChips.length})` : ''}</span>
                </button>
                {QUICK_CHIPS.map(ch => (
                  <button
                    key={ch.label}
                    type="button"
                    className="dir-chip"
                    onClick={() => ch.cmd ? void submit(ch.cmd) : (setInput(ch.fill || ''), setTimeout(() => textareaRef.current?.focus(), 20))}
                  >
                    {ch.label}
                  </button>
                ))}
              </div>
              {sending && (
                <button type="button" className="dir-send is-stop" onClick={onStop} title="仅停止当前生成" aria-label="停止推理">
                  <Icon name="x" size={16} />
                </button>
              )}
              <button
                type="button"
                className="dir-send"
                disabled={!input.trim() && attachments.length === 0}
                onClick={() => void submit()}
                title={sending ? '立即打断并发送新消息' : '发送消息'}
                aria-label="发送消息"
              >
                <Icon name="arrowUp" size={17} stroke={2.1} />
              </button>
            </div>
          </div>
        </div>
      </div>

      {dirBrowserOpen && (
        <HostDirBrowserModal
          initialPath={customDir.trim() || undefined}
          onSelect={dir => { setCustomDir(dir); setBindProjectId('') }}
          onClose={() => setDirBrowserOpen(false)}
        />
      )}
    </div>
  )
})

export function Director() {
  const { disabled: disabledPlugins, ready: pluginsReady } = usePluginState()
  const missionsEnabled = pluginsReady && !disabledPlugins.has('missions')
  const sessionsPoll = usePoll<{ status: any; items: SessionItem[]; pendingActions: PendingAct[]; defaultSessionId?: string | null }>('api/director/sessions', 6000)
  const grantsPoll = usePoll<{ items: ApprovalGrantItem[] }>('api/director/approval-grants', 15000)
  const [grantsOpen, setGrantsOpen] = useState(false)
  const [defaultSessionOverride, setDefaultSessionOverride] = useState<string | null | undefined>(undefined)
  const missionsPoll = usePoll<MissionListResponse>(missionsEnabled ? 'api/missions?limit=12' : null, 6000)
  const projectsPoll = usePoll<{ items: { id: string; name: string; status: string }[] }>('api/projects', 30000)
  const modelsPoll = usePoll<{ default?: string; items?: ConsoleModelOption[] }>('api/models', 60000)
  const runnersPoll = usePoll<{ items?: RunnerDescriptor[] }>('api/runners', 60000)
  const teamEnabled = !pluginsReady || !disabledPlugins.has('chief-team')
  const teamBotsPoll = usePoll<{ items?: TeamBotOption[] }>(teamEnabled ? 'api/team/bots' : null, 45000)
  const { board } = useLive()

  const [selectedId, setSelectedId] = useState<string>('')
  const [selectedBotHandle, setSelectedBotHandle] = useState<string>('')
  const selectedIdRef = useRef<string>('')
  selectedIdRef.current = selectedId
  const [detailLimit, setDetailLimit] = useState(60)
  const [fullTools, setFullTools] = useState(false)
  const [detail, setDetail] = useState<SessionDetailState | null>(null)
  const [detailErr, setDetailErr] = useState('')
  const [syncOtherChannel, setSyncOtherChannel] = useState(true)
  const [wechatSyncId, setWechatSyncId] = useState('')
  const [sending, setSending] = useState(false)
  const [liveTurn, setLiveTurn] = useState<LiveTurnState | null>(null)
  const [draftSeed, setDraftSeed] = useState<{ id: number; text: string } | null>(null)
  const [focusNonce, setFocusNonce] = useState(0)

  // 面板与抽屉开关
  const [showProgress, setShowProgress] = useState(true)
  const [mobileProgressOpen, setMobileProgressOpen] = useState(false)
  const [sessionsOpen, setSessionsOpen] = useState(false)
  const [newChatOpen, setNewChatOpen] = useState(false)
  const [newChatChannel, setNewChatChannel] = useState<SessionItem['channel']>('web')
  const [newChatTitle, setNewChatTitle] = useState('')
  const [feishuTarget, setFeishuTarget] = useState('')
  const [feishuReset, setFeishuReset] = useState(false)

  // 内联重命名状态（支持顶栏与会话抽屉内重命名）
  const [renamingId, setRenamingId] = useState<string>('')
  const [renameDraft, setRenameDraft] = useState('')

  // 更多操作与滚动状态
  const [chatMenuOpen, setChatMenuOpen] = useState(false)
  const [showJumpBottom, setShowJumpBottom] = useState(false)
  const [msgSearchOpen, setMsgSearchOpen] = useState(false)
  const [msgSearch, setMsgSearch] = useState('')
  const [templatesOpen, setTemplatesOpen] = useState(false)
  const [sandboxOpen, setSandboxOpen] = useState(false)
  const [meetingOpen, setMeetingOpen] = useState(false)
  const [artifactNonce, setArtifactNonce] = useState(0)
  const [customTemplates, setCustomTemplates] = useState<PromptTemplate[]>(loadCustomTemplates)
  const [newTplTitle, setNewTplTitle] = useState('')
  const [newTplPrompt, setNewTplPrompt] = useState('')

  // 从 Ctrl+K 全局搜索跳转指定 GY 智能体 会话
  useEffect(() => {
    const applyPending = (sid?: string) => {
      if (!sid) return
      if (sid !== selectedIdRef.current) {
        reconnectAbortRef.current?.abort()
        reconnectAbortRef.current = null
        reconnectSessionRef.current = ''
        detailAbortRef.current?.abort()
        detailAbortRef.current = null
        detailSigRef.current = ''
        setDetail(null)
        setDetailErr('')
        setLiveTurn(prev => (prev?.mode === 'reconnect' ? null : prev))
        selectedIdRef.current = sid
      }
      setSelectedId(sid)
      setMsgSearchOpen(false)
      setMsgSearch('')
    }
    try {
      const pending = sessionStorage.getItem('sa-director-open-session')
      if (pending) {
        sessionStorage.removeItem('sa-director-open-session')
        applyPending(pending)
      }
    } catch { /* ignore */ }
    const onSelect = (ev: Event) => {
      const detailObj = (ev as CustomEvent<{ sessionId?: string }>).detail
      applyPending(detailObj?.sessionId)
    }
    window.addEventListener('sa-director-select-session', onSelect)
    return () => window.removeEventListener('sa-director-select-session', onSelect)
  }, [])

  // 会话与消息批量管理
  const [manageSessions, setManageSessions] = useState(false)
  const [pickedSessions, setPickedSessions] = useState<string[]>([])
  const [removedSessionIds, setRemovedSessionIds] = useState<string[]>([])
  const [manageMsgs, setManageMsgs] = useState(false)
  const [pickedMsgIds, setPickedMsgIds] = useState<number[]>([])

  const { busy, run } = useAction()
  const feedRef = useRef<HTMLDivElement>(null)
  const abortRef = useRef<AbortController | null>(null)
  const sendSeqRef = useRef(0)
  const reconnectAbortRef = useRef<AbortController | null>(null)
  const reconnectSessionRef = useRef<string>('')
  const detailAbortRef = useRef<AbortController | null>(null)
  const detailSigRef = useRef('')
  const detailLimitRef = useRef(60)
  const fullToolsRef = useRef(false)
  const sendingRef = useRef(false)
  const activeSendSessionRef = useRef<string>('')
  const streamTextRef = useRef('')
  const thoughtTextRef = useRef('')
  const stepsRef = useRef<TrackStep[]>([])
  const stepSeqRef = useRef(0)
  const streamRafRef = useRef<number | null>(null)
  const stickToBottomRef = useRef(true)
  const lastSessionScrolledRef = useRef('')
  const lastMsgIdRef = useRef(0)
  const seedSeqRef = useRef(0)
  const composerCtxRef = useRef<DirectorComposerContextHandle | null>(null)
  const permPatchSeqRef = useRef(0)

  const scrollToBottom = (behavior: 'auto' | 'smooth' = 'auto') => {
    const el = feedRef.current
    if (!el) return
    stickToBottomRef.current = true
    setShowJumpBottom(false)
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight
    if (behavior === 'smooth' && dist <= el.clientHeight * 2 && typeof el.scrollTo === 'function') {
      el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
    } else {
      el.scrollTop = el.scrollHeight
    }
  }

  const onFeedScroll = () => {
    const el = feedRef.current
    if (!el) return
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight
    const nearBottom = dist <= 88
    stickToBottomRef.current = nearBottom
    setShowJumpBottom(!nearBottom && el.scrollHeight > el.clientHeight + 120)
  }

  const rawItems = sessionsPoll.d?.items ?? []
  const persistedDefaultSessionId = sessionsPoll.d?.defaultSessionId ?? null
  const defaultSessionId = defaultSessionOverride !== undefined ? defaultSessionOverride : persistedDefaultSessionId
  const items = useMemo(() => {
    const filtered = removedSessionIds.length > 0 ? rawItems.filter(s => !removedSessionIds.includes(s.id)) : rawItems
    if (!defaultSessionId) return filtered
    const idx = filtered.findIndex(s => s.id === defaultSessionId)
    if (idx <= 0) return filtered
    return [filtered[idx]!, ...filtered.slice(0, idx), ...filtered.slice(idx + 1)]
  }, [rawItems, removedSessionIds, defaultSessionId])
  const defaultSessionItem = useMemo(
    () => (defaultSessionId ? items.find(s => s.id === defaultSessionId) ?? null : null),
    [items, defaultSessionId],
  )
  const feishuSessions = useMemo(() => items.filter(s => s.channel === 'feishu'), [items])
  const qqSessions = useMemo(() => items.filter(s => s.channel === 'qq'), [items])
  const st = sessionsPoll.d?.status
  const globalPending = sessionsPoll.d?.pendingActions ?? []
  const approvalGrants = grantsPoll.d?.items ?? []
  const missions = missionsEnabled ? (missionsPoll.d?.items ?? []) : []
  const readyProjects = useMemo(
    () => (projectsPoll.d?.items ?? []).filter(p => p.status === 'ready').map(p => ({ id: p.id, name: p.name })),
    [projectsPoll.d],
  )
  const runners = runnersPoll.d?.items ?? []
  const teamBots = useMemo((): TeamBotOption[] => {
    const raw = teamBotsPoll.d?.items
    if (Array.isArray(raw) && raw.length > 0) {
      return raw.filter(b => b && typeof b.handle === 'string' && b.enabled !== false)
    }
    return [...BUILTIN_TEAM_BOTS]
  }, [teamBotsPoll.d])

  const openTickets = board?.open ?? []
  const needCount = openTickets.filter(t => t.needsPerson).length
  const runningSteps = board?.runningSteps ?? []
  const runningCount = runningSteps.length
  const slotsMax = board?.slots.max ?? 0
  const todayUsd = board?.usage.todayUsd ?? 0
  const waitingApprovals = missions.reduce((sum, m) => sum + m.nodes.filter(n => n.status === 'waiting_approval').length, 0)
  const progressAlertCount = needCount + waitingApprovals

  // 同步外部「新建智能体」事件（来自左轨 / 抽屉 / ⌘K，兼容冷启动懒加载 sessionStorage 兜底）
  useEffect(() => {
    try {
      if (sessionStorage.getItem('sa-director-new-chat') === '1') {
        sessionStorage.removeItem('sa-director-new-chat')
        openNewChatModal()
      }
    } catch { /* ignore */ }
    const onNew = () => {
      try { sessionStorage.removeItem('sa-director-new-chat') } catch { /* ignore */ }
      openNewChatModal()
    }
    window.addEventListener('sa-director-new-chat', onNew)
    return () => window.removeEventListener('sa-director-new-chat', onNew)
  }, [feishuSessions.length])

  useEffect(() => {
    if (removedSessionIds.length === 0) return
    const rawSet = new Set(rawItems.map(s => s.id))
    const stillPending = removedSessionIds.filter(id => rawSet.has(id))
    if (stillPending.length !== removedSessionIds.length) setRemovedSessionIds(stillPending)
  }, [rawItems, removedSessionIds])

  useEffect(() => {
    if (defaultSessionOverride !== undefined && persistedDefaultSessionId === defaultSessionOverride) {
      setDefaultSessionOverride(undefined)
    }
  }, [defaultSessionOverride, persistedDefaultSessionId])

  useEffect(() => {
    const pickPreferred = (list: SessionItem[]): SessionItem => {
      if (defaultSessionId) {
        const pinned = list.find(s => s.id === defaultSessionId)
        if (pinned) return pinned
      }
      return list.find(s => s.channel === 'web') ?? list.find(s => s.channel === 'feishu') ?? list[0]!
    }
    if (selectedId && items.length > 0 && !items.some(s => s.id === selectedId)) {
      const next = pickPreferred(items)
      setDetailLimit(60)
      detailLimitRef.current = 60
      setFullTools(false)
      fullToolsRef.current = false
      detailSigRef.current = ''
      setDetail(null)
      selectedIdRef.current = next.id
      setSelectedId(next.id)
      return
    }
    if (selectedId && sessionsPoll.d && items.length === 0) {
      detailSigRef.current = ''
      selectedIdRef.current = ''
      setSelectedId('')
      setDetail(null)
      return
    }
    if (!selectedId && items.length > 0) {
      const preferred = pickPreferred(items)
      selectedIdRef.current = preferred.id
      setSelectedId(preferred.id)
    }
  }, [items, selectedId, sessionsPoll.d, defaultSessionId])

  useEffect(() => {
    if (pickedSessions.length === 0) return
    const valid = new Set(items.map(s => s.id))
    const next = pickedSessions.filter(id => valid.has(id))
    if (next.length !== pickedSessions.length) setPickedSessions(next)
  }, [items, pickedSessions])

  useEffect(() => {
    setManageMsgs(false)
    setPickedMsgIds([])
    setRenamingId('')
  }, [selectedId])

  const matchedDetail = detail && (!selectedId || detail.session.id === selectedId) ? detail : null

  const loadDetail = useCallback(async (sid: string, limit = detailLimitRef.current, force = false, useFullTools = fullToolsRef.current) => {
    if (!sid) {
      detailAbortRef.current?.abort()
      detailAbortRef.current = null
      detailSigRef.current = ''
      setDetail(null)
      return
    }
    detailAbortRef.current?.abort()
    const ctl = new AbortController()
    detailAbortRef.current = ctl
    try {
      const fullParam = useFullTools ? '&fullTools=1' : ''
      const res = await get<SessionDetailState>(`api/director/sessions/${encodeURIComponent(sid)}?limit=${limit}${fullParam}`, ctl.signal)
      if (ctl.signal.aborted) return
      // 防止慢响应覆盖用户已切换到的新会话
      if (selectedIdRef.current && selectedIdRef.current !== sid) return
      const nextSig = detailSignature(res, limit) + (useFullTools ? '|full' : '')
      if (force || nextSig !== detailSigRef.current) {
        detailSigRef.current = nextSig
        setDetail(res)
      }
      setDetailErr(prev => (prev ? '' : prev))
    } catch (e: any) {
      if (e?.name === 'AbortError' || ctl.signal.aborted) return
      if (selectedIdRef.current && selectedIdRef.current !== sid) return
      if (e?.status === 404) {
        detailSigRef.current = ''
        setDetail(null)
        setDetailErr('')
        return
      }
      setDetailErr(e?.message || '读取会话详情失败')
    } finally {
      if (detailAbortRef.current === ctl) detailAbortRef.current = null
    }
  }, [])

  useEffect(() => {
    if (!selectedId) {
      detailAbortRef.current?.abort()
      detailAbortRef.current = null
      return
    }
    detailLimitRef.current = detailLimit
    fullToolsRef.current = fullTools
    // 发送进行中禁止额外拉取 detail，防止把刚落库的本轮 user 消息提前拉回与 liveTurn 乐观气泡叠成两条重复指令
    if (sending) {
      detailAbortRef.current?.abort()
      detailAbortRef.current = null
      return
    }
    void loadDetail(selectedId, detailLimit, false, fullTools)
    const intervalMs = matchedDetail?.busy ? 4000 : 8000
    const t = setInterval(() => {
      if (!document.hidden && !sendingRef.current) {
        void loadDetail(selectedId, detailLimitRef.current, false, fullToolsRef.current)
      }
    }, intervalMs)
    return () => {
      clearInterval(t)
      detailAbortRef.current?.abort()
      if (detailAbortRef.current) detailAbortRef.current = null
    }
  }, [selectedId, detailLimit, fullTools, matchedDetail?.busy, sending, loadDetail])

  // 活跃流刷新重连：当检测到当前会话在后台运行中且未在本地发送流中，自动挂载 GET /api/director/sessions/:id/stream
  useEffect(() => {
    const sid = selectedId
    const shouldReconnect = Boolean(sid && matchedDetail?.busy && !sending)
    if (!shouldReconnect) {
      if (reconnectAbortRef.current) {
        reconnectAbortRef.current.abort()
        reconnectAbortRef.current = null
      }
      if (reconnectSessionRef.current) {
        reconnectSessionRef.current = ''
        setLiveTurn(prev => (prev?.mode === 'reconnect' ? null : prev))
      }
      return
    }
    if (reconnectSessionRef.current === sid && reconnectAbortRef.current) return

    reconnectAbortRef.current?.abort()
    const ctl = new AbortController()
    reconnectAbortRef.current = ctl
    reconnectSessionRef.current = sid

    streamTextRef.current = ''
    thoughtTextRef.current = ''
    stepsRef.current = []
    if (streamRafRef.current !== null) {
      cancelAnimationFrame(streamRafRef.current)
      streamRafRef.current = null
    }
    setLiveTurn({
      mode: 'reconnect',
      sessionId: sid,
      userText: '',
      createdAt: matchedDetail?.busySince || new Date().toISOString(),
      startedAtMs: matchedDetail?.busySince ? Date.parse(matchedDetail.busySince) || Date.now() : Date.now(),
      streamText: '',
      thoughtText: '',
      steps: [],
    })

    const flushReconnectText = () => {
      if (streamRafRef.current !== null) return
      streamRafRef.current = requestAnimationFrame(() => {
        streamRafRef.current = null
        const nextText = streamTextRef.current
        const nextThought = thoughtTextRef.current
        setLiveTurn(prev => (prev && prev.mode === 'reconnect' && prev.sessionId === sid
          ? { ...prev, streamText: nextText, thoughtText: nextThought }
          : prev))
      })
    }

    const handleEventChunk = (chunk: string): { done?: boolean; idle?: boolean; result?: any; error?: string } => {
      const dataLine = chunk.split(/\r?\n/).find(l => l.startsWith('data:'))
      if (!dataLine) return {}
      let ev: DirectorProgressEvent
      try {
        ev = JSON.parse(dataLine.slice(5).trim()) as DirectorProgressEvent
      } catch {
        return {}
      }
      if (ev.type === 'done') {
        const resObj = ev.result || {}
        return { done: true, idle: Boolean((resObj as any).idle), result: resObj }
      }
      if (ev.type === 'error') {
        return { error: ev.message }
      }
      if (ev.type === 'start') {
        setLiveTurn(prev => (prev && prev.mode === 'reconnect' ? { ...prev, model: ev.model || prev.model } : prev))
        return {}
      }
      if (ev.type === 'text_delta') {
        streamTextRef.current += ev.delta
        flushReconnectText()
        return {}
      }
      if (ev.type === 'thought_delta') {
        thoughtTextRef.current += ev.delta
        flushReconnectText()
        return {}
      }
      // 收到 thinking / tool_start / tool_done：仅更新步骤轨迹，绝不清空 streamTextRef
      stepsRef.current = applyProgressEvent(stepsRef.current, ev, stepSeqRef)
      const nextSteps = stepsRef.current
      setLiveTurn(prev => (prev && prev.mode === 'reconnect' && prev.sessionId === sid
        ? { ...prev, steps: nextSteps }
        : prev))
      return {}
    }

    void (async () => {
      try {
        const resp = await fetch(API(`api/director/sessions/${encodeURIComponent(sid)}/stream`), {
          credentials: 'same-origin',
          headers: { Accept: 'text/event-stream' },
          signal: ctl.signal,
        })
        if (resp.status === 401) {
          window.dispatchEvent(new Event('sa-401'))
          return
        }
        if (!resp.ok || !resp.body) return
        const reader = resp.body.getReader()
        const decoder = new TextDecoder()
        let buf = ''
        let finished = false
        while (!finished) {
          const { done, value } = await reader.read()
          if (done) break
          buf += decoder.decode(value, { stream: true })
          const chunks = buf.split(/\r?\n\r?\n/)
          buf = chunks.pop() ?? ''
          for (const chunk of chunks) {
            const stRes = handleEventChunk(chunk)
            if (stRes.done || stRes.error) {
              finished = true
              break
            }
          }
        }
        buf += decoder.decode()
        if (!finished && buf.trim()) {
          handleEventChunk(buf)
        }
      } catch (e: any) {
        if (e?.name === 'AbortError' || ctl.signal.aborted) return
      } finally {
        if (reconnectAbortRef.current === ctl) reconnectAbortRef.current = null
        if (reconnectSessionRef.current === sid) reconnectSessionRef.current = ''
        if (!ctl.signal.aborted && !sendingRef.current) {
          setLiveTurn(prev => (prev?.mode === 'reconnect' && prev.sessionId === sid ? null : prev))
          if (selectedIdRef.current === sid) {
            await loadDetail(sid, detailLimitRef.current, true, fullToolsRef.current)
          }
          sessionsPoll.reload()
        }
      }
    })()

    return () => {
      ctl.abort()
      if (reconnectAbortRef.current === ctl) reconnectAbortRef.current = null
      if (reconnectSessionRef.current === sid) reconnectSessionRef.current = ''
    }
  }, [selectedId, matchedDetail?.busy, matchedDetail?.busySince, sending, loadDetail, sessionsPoll.reload])

  useEffect(() => () => {
    abortRef.current?.abort()
    reconnectAbortRef.current?.abort()
    detailAbortRef.current?.abort()
    if (streamRafRef.current !== null) cancelAnimationFrame(streamRafRef.current)
  }, [])

  // 承接其他页或 Ghosyn 随身工作舱转交的 GY 智能体 指令（同时支持首次挂载 sessionStorage 与同页 CustomEvent）
  useEffect(() => {
    const consumeHandoff = (incoming?: string) => {
      const clean = (incoming ?? '').trim()
      if (!clean) return
      setDraftSeed({ id: ++seedSeqRef.current, text: clean })
      setFocusNonce(n => n + 1)
    }
    try {
      const handoff = sessionStorage.getItem('sa-director-handoff')
      if (handoff && handoff.trim()) {
        sessionStorage.removeItem('sa-director-handoff')
        consumeHandoff(handoff)
      }
    } catch { /* ignore */ }
    const onHandoff = (ev: Event) => {
      const payload = (ev as CustomEvent<{ text?: string }>).detail
      if (payload?.text) {
        try { sessionStorage.removeItem('sa-director-handoff') } catch { /* ignore */ }
        consumeHandoff(payload.text)
      }
    }
    window.addEventListener('sa-director-handoff', onHandoff)
    return () => window.removeEventListener('sa-director-handoff', onHandoff)
  }, [])

  const activeSession = matchedDetail?.session ?? items.find(s => s.id === selectedId) ?? (!selectedId ? detail?.session : undefined)
  // Never carry the QQ/Feishu forwarding preference into a WeChat conversation.
  const syncChannel = activeSession?.channel === 'wechat' ? wechatSyncId === activeSession.id : syncOtherChannel
  const setSyncChannel = (checked: boolean) => {
    if (activeSession?.channel === 'wechat') setWechatSyncId(checked ? activeSession.id : '')
    else setSyncOtherChannel(checked)
  }
  const messages = matchedDetail?.messages ?? []
  const visibleMessages = useMemo(() => messages.filter(m => m.role !== 'tool'), [messages])
  const lastMsgId = visibleMessages.length > 0 ? visibleMessages[visibleMessages.length - 1]!.id : 0
  const detailSessionId = matchedDetail?.session?.id ?? ''
  const showLiveTurn = Boolean(liveTurn && (!selectedId || !liveTurn.sessionId || liveTurn.sessionId === selectedId))
  const sendingCurrent = sending && (!liveTurn?.sessionId || !selectedId || liveTurn.sessionId === selectedId)
  // 兜底去重：若 detail.messages 已包含刚落库的同一条用户消息，则隐藏 liveTurn 的乐观用户气泡，杜绝重复展示
  const liveUserAlreadyPersisted = useMemo(() => {
    if (!showLiveTurn || !liveTurn || liveTurn.mode !== 'send') return false
    const last = visibleMessages[visibleMessages.length - 1]
    if (!last || last.role !== 'user') return false
    const createdMs = Date.parse(last.createdAt)
    if (Number.isFinite(createdMs) && createdMs < liveTurn.startedAtMs - 15_000) return false
    const persistedBody = parseUserMessageDisplay(last).body.trim()
    const liveClean = liveTurn.userText.trim()
    return Boolean(liveClean) && (persistedBody === liveClean || last.content.trim() === liveClean)
  }, [showLiveTurn, liveTurn, visibleMessages])

  useEffect(() => {
    setChatMenuOpen(false)
    lastSessionScrolledRef.current = ''
    lastMsgIdRef.current = 0
    stickToBottomRef.current = true
    setShowJumpBottom(false)
  }, [selectedId])

  useLayoutEffect(() => {
    if (!detailSessionId && !sendingCurrent && !showLiveTurn) return
    const isInitial = detailSessionId !== '' && lastSessionScrolledRef.current !== detailSessionId && visibleMessages.length > 0
    const hasNew = lastMsgId > lastMsgIdRef.current

    if (isInitial) {
      lastSessionScrolledRef.current = detailSessionId
      lastMsgIdRef.current = lastMsgId
      scrollToBottom('auto')
      const raf = requestAnimationFrame(() => scrollToBottom('auto'))
      return () => cancelAnimationFrame(raf)
    }

    if (hasNew || sendingCurrent || showLiveTurn) {
      lastMsgIdRef.current = lastMsgId
      if (stickToBottomRef.current || sendingCurrent || showLiveTurn) {
        const raf = requestAnimationFrame(() => scrollToBottom(sendingCurrent || showLiveTurn ? 'auto' : 'smooth'))
        return () => cancelAnimationFrame(raf)
      }
    }
  }, [detailSessionId, visibleMessages.length, lastMsgId, sendingCurrent, showLiveTurn])

  useEffect(() => {
    const onViewportSync = () => {
      if (stickToBottomRef.current) scrollToBottom('auto')
    }
    window.addEventListener('sa-viewport-sync', onViewportSync)
    return () => window.removeEventListener('sa-viewport-sync', onViewportSync)
  }, [])

  const toolResultMap = useMemo(() => {
    const map = new Map<string, DirMessage>()
    for (const m of messages) {
      if (m.role === 'tool' && m.toolCallId) map.set(m.toolCallId, m)
    }
    return map
  }, [messages])

  const openNewChatModal = () => {
    setNewChatChannel('web')
    setNewChatTitle('')
    setFeishuTarget(feishuSessions[0]?.userId || '')
    setFeishuReset(false)
    setNewChatOpen(true)
  }

  const createNewConversation = async () => {
    if (newChatChannel === 'wechat') return // only the checked, bound identity flow may open WeChat
    if (newChatChannel === 'feishu' && !feishuTarget.trim()) {
      toast('请选择已有飞书会话，或输入飞书接收者 ID（open_id / chat_id）', true)
      return
    }
    if (newChatChannel === 'qq' && !feishuTarget.trim()) {
      toast('请选择已有 QQ 会话，或输入 QQ 用户 openid（群聊填 group:<group_openid>）', true)
      return
    }
    await run(async () => {
      const body: Record<string, unknown> = {
        channel: newChatChannel,
        ...(newChatTitle.trim() ? { title: newChatTitle.trim() } : {}),
        ...(newChatChannel === 'feishu' || newChatChannel === 'qq'
          ? { userId: feishuTarget.trim(), resetIfExists: feishuReset }
          : {}),
      }
      const res = await post<{ ok: boolean; session: SessionItem }>('api/director/sessions', body)
      if (res?.session?.id) {
        setDetailLimit(60)
        detailLimitRef.current = 60
        setFullTools(false)
        fullToolsRef.current = false
        detailSigRef.current = ''
        setDetail(null)
        selectedIdRef.current = res.session.id
        setSelectedId(res.session.id)
        if (newChatChannel === 'feishu' || newChatChannel === 'qq') setSyncOtherChannel(true)
        await loadDetail(res.session.id, 60, true, false)
      }
      setNewChatOpen(false)
      setSessionsOpen(false)
      sessionsPoll.reload()
      setFocusNonce(n => n + 1)
    }, newChatChannel === 'feishu'
      ? '已新建飞书智能体对话（回复将自动同步飞书）'
      : newChatChannel === 'qq'
        ? '已新建 QQ 智能体对话（回复将自动同步推送至 QQ）'
        : '已新建 GY 智能体对话')
  }

  const stopSending = useCallback(() => {
    const sid = activeSendSessionRef.current || selectedId || activeSession?.id
    activeSendSessionRef.current = ''
    abortRef.current?.abort()
    abortRef.current = null
    reconnectAbortRef.current?.abort()
    reconnectAbortRef.current = null
    reconnectSessionRef.current = ''
    if (streamRafRef.current !== null) {
      cancelAnimationFrame(streamRafRef.current)
      streamRafRef.current = null
    }
    sendingRef.current = false
    setSending(false)
    setLiveTurn(null)
    if (sid) {
      void post(`api/director/sessions/${encodeURIComponent(sid)}/abort`, {}).catch(() => undefined)
      setTimeout(() => { void loadDetail(sid, detailLimitRef.current, true, fullToolsRef.current) }, 400)
    }
    toast('已发送中止信号')
  }, [selectedId, activeSession?.id, loadDetail])

  const abortRemoteBusy = useCallback(async () => {
    const sid = selectedId || activeSession?.id
    if (!sid) return
    reconnectAbortRef.current?.abort()
    reconnectAbortRef.current = null
    reconnectSessionRef.current = ''
    setLiveTurn(null)
    await run(async () => {
      await post(`api/director/sessions/${encodeURIComponent(sid)}/abort`, {})
      await loadDetail(sid, detailLimitRef.current, true, fullToolsRef.current)
      sessionsPoll.reload()
    }, '已中止后台进行中的推理')
  }, [selectedId, activeSession?.id, run, loadDetail, sessionsPoll.reload])

  const sessionPrefs = (detail?.session?.id === selectedId ? detail.session.preferences : undefined)
    ?? activeSession?.preferences

  const sessionModelOverride = typeof sessionPrefs?.modelOverride === 'string'
    ? sessionPrefs.modelOverride
    : ''

  const sessionThinkingLevel: ThinkingLevel = (() => {
    const raw = sessionPrefs?.thinkingLevel
    const found = THINKING_LEVELS.find(x => x.value === raw)
    return found ? found.value : 'medium'
  })()

  const sessionPermissionMode: RunnerPermissionMode | '' = (() => {
    const raw = sessionPrefs?.permissionMode
    return typeof raw === 'string' && VALID_PERMISSION_SET.has(raw) ? raw as RunnerPermissionMode : ''
  })()

  const changeSessionPermission = useCallback(async (nextPerm: RunnerPermissionMode | null): Promise<boolean> => {
    const sid = selectedId || activeSession?.id
    if (!sid) return false
    const seq = ++permPatchSeqRef.current
    setDetail(prev => {
      if (!prev || prev.session.id !== sid) return prev
      const nextPrefs: Record<string, unknown> = { ...(prev.session.preferences ?? {}) }
      if (nextPerm) nextPrefs.permissionMode = nextPerm
      else delete nextPrefs.permissionMode
      const updated: SessionDetailState = {
        ...prev,
        session: { ...prev.session, preferences: nextPrefs },
      }
      detailSigRef.current = detailSignature(updated, detailLimitRef.current) + (fullToolsRef.current ? '|full' : '')
      return updated
    })
    try {
      await patch(`api/director/sessions/${encodeURIComponent(sid)}`, { permissionMode: nextPerm })
      if (permPatchSeqRef.current === seq) {
        sessionsPoll.reload()
      }
      return true
    } catch (e: any) {
      if (permPatchSeqRef.current === seq) {
        toast(e?.message || '同步会话执行权限失败，将在下次发消息时自动重试', true)
      }
      return false
    }
  }, [selectedId, activeSession?.id, sessionsPoll.reload])

  const sendMessage = useCallback(async (
    text: string,
    attachments?: DirectorAttachmentDraft[],
    context?: DirectorChatContext,
    botHandle?: string,
  ): Promise<boolean> => {
    const clean = text.trim()
    const cleanAtts = (attachments ?? []).slice(0, 6)
    if (!clean && cleanAtts.length === 0) return false

    // 显式 `@botHandle` 提及优先于常驻栏粘性选中角色，与后端 DirectorService 路由优先级保持一致
    const mentionedBot = findMentionedBot(clean, teamBots)
    const resolvedBot = mentionedBot ?? (botHandle ? teamBots.find(b => b.handle === botHandle) : undefined)
    const effectiveBotHandle = mentionedBot?.handle ?? botHandle

    const mySeq = ++sendSeqRef.current
    if (abortRef.current) {
      abortRef.current.abort()
      abortRef.current = null
    }

    // 若当前存在活跃流重连，先断开让位于本轮发送流
    reconnectAbortRef.current?.abort()
    reconnectAbortRef.current = null
    reconnectSessionRef.current = ''
    detailAbortRef.current?.abort()
    detailAbortRef.current = null

    sendingRef.current = true
    setSending(true)
    streamTextRef.current = ''
    thoughtTextRef.current = ''
    stepsRef.current = []
    if (streamRafRef.current !== null) {
      cancelAnimationFrame(streamRafRef.current)
      streamRafRef.current = null
    }
    const optimisticLabel = cleanAtts.length > 0
      ? `${clean || '请分析附带的文件/图片。'}\n\n[附件 ${cleanAtts.length} 个：${cleanAtts.map(a => a.name).join('、')}]`
      : clean
    const sid = selectedId || activeSession?.id || ''
    activeSendSessionRef.current = sid
    setLiveTurn({
      mode: 'send',
      sessionId: sid,
      userText: optimisticLabel,
      userContext: context,
      ...(resolvedBot ? { bot: resolvedBot } : {}),
      createdAt: new Date().toISOString(),
      startedAtMs: Date.now(),
      streamText: '',
      thoughtText: '',
      steps: [],
    })
    setChatMenuOpen(false)
    setMobileProgressOpen(false)
    stickToBottomRef.current = true
    requestAnimationFrame(() => scrollToBottom('auto'))

    const targetChannel = activeSession?.channel ?? 'web'
    const targetUserId = activeSession?.userId ?? 'console'
    const imChannel = targetChannel === 'wechat' || targetChannel === 'feishu' || targetChannel === 'qq'
    const payload: Record<string, unknown> = {
      text: clean,
      channel: targetChannel,
      userId: targetUserId,
      deliverToWechat: imChannel ? syncChannel : false,
      thinkingLevel: context?.thinkingLevel ?? sessionThinkingLevel,
      ...(sid ? { sessionId: sid } : {}),
      ...(effectiveBotHandle ? { botHandle: effectiveBotHandle } : {}),
      ...(context ? { context } : {}),
      ...(cleanAtts.length > 0 ? {
        attachments: cleanAtts.map(a => ({
          name: a.name,
          mimeType: a.mimeType,
          ...(a.dataUrl ? { dataUrl: a.dataUrl } : {}),
          ...(a.textContent !== undefined ? { textContent: a.textContent } : {}),
          size: a.size,
        })),
      } : {}),
    }

    const ctl = new AbortController()
    abortRef.current = ctl

    const scheduleFlush = () => {
      if (sendSeqRef.current !== mySeq || streamRafRef.current !== null) return
      streamRafRef.current = requestAnimationFrame(() => {
        streamRafRef.current = null
        if (sendSeqRef.current !== mySeq) return
        const nextText = streamTextRef.current
        const nextThought = thoughtTextRef.current
        setLiveTurn(prev => (prev && prev.mode === 'send'
          ? { ...prev, streamText: nextText, thoughtText: nextThought }
          : prev))
      })
    }

    const processChunk = (chunk: string): any => {
      if (sendSeqRef.current !== mySeq) return undefined
      const dataLine = chunk.split(/\r?\n/).find(l => l.startsWith('data:'))
      if (!dataLine) return undefined
      let ev: DirectorProgressEvent
      try {
        ev = JSON.parse(dataLine.slice(5).trim()) as DirectorProgressEvent
      } catch {
        return undefined
      }
      if (ev.type === 'done') {
        const res = ev.result
        setLiveTurn(prev => (prev && prev.mode === 'send'
          ? { ...prev, durationMs: ev.durationMs ?? prev.durationMs, aborted: ev.aborted }
          : prev))
        return res
      }
      if (ev.type === 'error') throw new Error(ev.message)
      if (ev.type === 'start') {
        const startedSid = typeof ev.sessionId === 'string' && ev.sessionId ? ev.sessionId : ''
        if (startedSid) activeSendSessionRef.current = startedSid
        setLiveTurn(prev => (prev && prev.mode === 'send'
          ? { ...prev, model: ev.model || prev.model, sessionId: startedSid || prev.sessionId }
          : prev))
        return undefined
      }
      if (ev.type === 'text_delta') {
        streamTextRef.current += ev.delta
        scheduleFlush()
        return undefined
      }
      if (ev.type === 'thought_delta') {
        thoughtTextRef.current += ev.delta
        scheduleFlush()
        return undefined
      }
      // 关键修复：收到 thinking / tool_start / tool_done 时绝不清空 streamTextRef！
      stepsRef.current = applyProgressEvent(stepsRef.current, ev, stepSeqRef)
      const nextSteps = stepsRef.current
      setLiveTurn(prev => (prev && prev.mode === 'send' ? { ...prev, steps: nextSteps } : prev))
      return undefined
    }

    // 服务端每 15 秒发送 : keepalive 注释，连续 55 秒没有任何字节即判定前端流假死并同步真实状态
    const SSE_IDLE_TIMEOUT_MS = 55_000
    const readWithIdleTimeout = async (reader: ReadableStreamDefaultReader<Uint8Array>) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        return await Promise.race([
          reader.read(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              const err = new Error('连接长时间未收到心跳或数据，正在同步最新对话记录…') as Error & { code?: string }
              err.code = 'SSE_IDLE_TIMEOUT'
              reject(err)
            }, SSE_IDLE_TIMEOUT_MS)
          }),
        ])
      } finally {
        if (timer !== undefined) clearTimeout(timer)
      }
    }

    try {
      let finalResult: any = null
      let usedSse = false
      const resp = await fetch(API('api/director/chat/stream'), {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', 'x-sa-request': '1' },
        body: JSON.stringify(payload),
        signal: ctl.signal,
      })

      if (resp.status === 401) {
        window.dispatchEvent(new Event('sa-401'))
        throw new Error('登录已失效，请重新登录。')
      }

      if (resp.ok && resp.body && (resp.headers.get('content-type') || '').includes('text/event-stream')) {
        usedSse = true
        const reader = resp.body.getReader()
        const decoder = new TextDecoder()
        let buf = ''
        try {
          while (true) {
            const { done, value } = await readWithIdleTimeout(reader)
            if (done) break
            buf += decoder.decode(value, { stream: true })
            const chunks = buf.split(/\r?\n\r?\n/)
            buf = chunks.pop() ?? ''
            for (const chunk of chunks) {
              const doneRes = processChunk(chunk)
              if (doneRes) finalResult = doneRes
            }
          }
          buf += decoder.decode()
          if (buf.trim()) {
            const doneRes = processChunk(buf)
            if (doneRes) finalResult = doneRes
          }
        } catch (readErr) {
          void reader.cancel(readErr).catch(() => undefined)
          throw readErr
        }
      } else {
        finalResult = await post('api/director/chat', payload)
      }

      if (sendSeqRef.current !== mySeq) return true
      if (usedSse && !finalResult && !ctl.signal.aborted) {
        if (sid && (!selectedIdRef.current || selectedIdRef.current === sid)) {
          await loadDetail(sid, detailLimitRef.current, true, fullToolsRef.current)
        }
        sessionsPoll.reload()
        toast('流式连接意外中断，已刷新会话记录；如尚未生成回复可重试', true)
        return false
      }

      if (streamRafRef.current !== null) {
        cancelAnimationFrame(streamRafRef.current)
        streamRafRef.current = null
      }
      const replyText = typeof finalResult?.reply === 'string' ? finalResult.reply : streamTextRef.current
      if (replyText) {
        setLiveTurn(prev => (prev && prev.mode === 'send' ? { ...prev, streamText: replyText, doneReply: replyText } : prev))
      }

      if (imChannel && syncChannel && finalResult) {
        const label = CHANNEL_LABEL[targetChannel] || targetChannel
        if (finalResult.wechatDelivered === true) toast(`回复已同步推送到${label}`)
        else if (finalResult.wechatDelivered === false) toast(`回复已生成，但推送${label}失败：${finalResult.wechatError || '未知错误'}`, true)
      }
      if (finalResult?.sessionId) {
        const nextSid = String(finalResult.sessionId)
        const curSid = selectedIdRef.current
        const stayOnSameSession = !curSid || curSid === sid || curSid === nextSid
        if (stayOnSameSession) {
          selectedIdRef.current = nextSid
          await loadDetail(nextSid, detailLimitRef.current, true, fullToolsRef.current)
          setSelectedId(nextSid)
        }
      }
      sessionsPoll.reload()
      missionsPoll.reload()
      if (!selectedIdRef.current || selectedIdRef.current === sid || selectedIdRef.current === String(finalResult?.sessionId || '')) {
        requestAnimationFrame(() => scrollToBottom('auto'))
      }
      return true
    } catch (e: any) {
      if (e?.name === 'AbortError' || sendSeqRef.current !== mySeq) return true
      if (e?.code === 'SSE_IDLE_TIMEOUT') {
        ctl.abort()
        if (sid && (!selectedIdRef.current || selectedIdRef.current === sid)) {
          await loadDetail(sid, detailLimitRef.current, true, fullToolsRef.current)
        }
        sessionsPoll.reload()
        toast(e.message, true)
        return false
      }
      toast(e?.message || '发送失败', true)
      if (sid && (!selectedIdRef.current || selectedIdRef.current === sid)) {
        void loadDetail(sid, detailLimitRef.current, true, fullToolsRef.current)
      }
      return false
    } finally {
      if (abortRef.current === ctl) abortRef.current = null
      if (sendSeqRef.current === mySeq) {
        if (streamRafRef.current !== null) {
          cancelAnimationFrame(streamRafRef.current)
          streamRafRef.current = null
        }
        sendingRef.current = false
        activeSendSessionRef.current = ''
        setSending(false)
        setLiveTurn(null)
      }
    }
  }, [activeSession?.channel, activeSession?.userId, activeSession?.id, selectedId, syncChannel, sessionThinkingLevel, teamBots, loadDetail, sessionsPoll.reload, missionsPoll.reload])

  const pickSession = (id: string) => {
    if (id !== selectedIdRef.current) {
      reconnectAbortRef.current?.abort()
      reconnectAbortRef.current = null
      reconnectSessionRef.current = ''
      detailAbortRef.current?.abort()
      detailAbortRef.current = null
      setDetail(null)
      setDetailLimit(60)
      detailLimitRef.current = 60
      setFullTools(false)
      fullToolsRef.current = false
      detailSigRef.current = ''
      setDetailErr('')
      setLiveTurn(prev => (prev?.mode === 'reconnect' ? null : prev))
      selectedIdRef.current = id
    }
    setSelectedId(id)
    setSessionsOpen(false)
  }

  const fillInput = useCallback((text: string) => {
    setDraftSeed({ id: ++seedSeqRef.current, text })
    setMobileProgressOpen(false)
  }, [])

  const copyText = useCallback((text: string) => {
    navigator.clipboard?.writeText(text).then(
      () => toast('已复制到剪贴板'),
      () => toast('当前环境无法自动复制', true),
    )
  }, [])

  const compactCurrent = async () => {
    if (!selectedId) return
    const targetSid = selectedId
    await run(async () => {
      const res = await post<{ ok: boolean; compacted?: boolean; message?: string }>(
        `api/director/sessions/${encodeURIComponent(targetSid)}/compact`,
        {},
      )
      toast(res?.message || (res?.compacted ? '已整理并压缩当前对话上下文' : '当前对话上下文较少，无需压缩'))
      detailSigRef.current = ''
      if (selectedIdRef.current === targetSid) {
        await loadDetail(targetSid, detailLimitRef.current, true, fullToolsRef.current)
      }
      sessionsPoll.reload()
    })
  }

  const resetCurrent = async () => {
    if (!selectedId) return
    if (!await confirmAction('清空当前会话的短期记忆？历史审计记录会保留，仅重新开始对话上下文。', { title: '清空上下文', okLabel: '确认清空' })) return
    await run(() => post(`api/director/sessions/${encodeURIComponent(selectedId)}/reset`, {}), '已清空当前对话上下文', () => {
      detailSigRef.current = ''
      void loadDetail(selectedId, detailLimitRef.current, true, fullToolsRef.current)
      sessionsPoll.reload()
    })
  }

  const toggleSessionPick = (id: string) => {
    setPickedSessions(prev => prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id])
  }

  const toggleAllSessions = () => {
    if (pickedSessions.length === items.length) setPickedSessions([])
    else setPickedSessions(items.map(s => s.id))
  }

  const deletePickedSessions = async () => {
    if (pickedSessions.length === 0) return
    const count = pickedSessions.length
    if (!await confirmAction(`永久删除已选中的 ${count} 个 GY 智能体对话及其全部历史消息？此操作不可撤销。`, { title: '批量删除对话', okLabel: `删除 ${count} 个`, danger: true })) return
    const toDelete = [...pickedSessions]
    await run(async () => {
      const r = await post('api/director/sessions/batch-delete', { ids: toDelete })
      toast(`已删除 ${r?.deleted ?? count} 个对话会话`)
    }, undefined, () => {
      setRemovedSessionIds(prev => [...new Set([...prev, ...toDelete])])
      if (selectedId && toDelete.includes(selectedId)) {
        detailSigRef.current = ''
        setSelectedId('')
        setDetail(null)
      }
      setPickedSessions([])
      setManageSessions(false)
      sessionsPoll.reload()
    })
  }

  const deleteSessionById = async (targetId: string, label: string) => {
    if (!targetId) return
    if (!await confirmAction(`永久删除对话「${label}」及其全部消息记录？此操作不可撤销。`, { title: '删除对话', okLabel: '永久删除', danger: true })) return
    await run(() => del(`api/director/sessions/${encodeURIComponent(targetId)}`), '已删除对话', () => {
      setRemovedSessionIds(prev => [...new Set([...prev, targetId])])
      if (selectedId === targetId) {
        detailSigRef.current = ''
        setSelectedId('')
        setDetail(null)
      }
      setPickedSessions(prev => prev.filter(x => x !== targetId))
      sessionsPoll.reload()
    })
  }

  const setDefaultSession = (sid: string | null, title?: string) => {
    const label = title ? `「${title}」` : '当前对话'
    return run(
      async () => {
        await put('api/director/default-session', { sessionId: sid })
        setDefaultSessionOverride(sid)
      },
      sid ? `已将${label}设为默认优先打开的对话` : '已取消默认打开设置（恢复自动选择）',
      () => { sessionsPoll.reload() },
    )
  }

  const startRename = (sid: string, currentTitle: string) => {
    setRenamingId(sid)
    setRenameDraft(currentTitle)
  }

  const submitRename = async (sid: string) => {
    const cleanTitle = renameDraft.trim()
    setRenamingId('')
    if (!sid || !cleanTitle) return
    await run(async () => {
      await patch(`api/director/sessions/${encodeURIComponent(sid)}`, { title: cleanTitle })
      toast('会话名称已更新')
      if (sid === selectedId) await loadDetail(sid, detailLimitRef.current, true, fullToolsRef.current)
      sessionsPoll.reload()
    })
  }

  const toggleMsgPick = useCallback((id: number) => {
    setPickedMsgIds(prev => prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id])
  }, [])

  const pickedMsgSet = useMemo(() => new Set(pickedMsgIds), [pickedMsgIds])

  const toggleAllMsgs = () => {
    if (pickedMsgIds.length === visibleMessages.length) setPickedMsgIds([])
    else setPickedMsgIds(visibleMessages.map(m => m.id))
  }

  const deletePickedMsgs = async () => {
    if (!selectedId || pickedMsgIds.length === 0) return
    const count = pickedMsgIds.length
    if (!await confirmAction(`永久删除已勾选的 ${count} 条消息记录？对应工具调用明细也会一并清理。`, { title: '批量删除消息', okLabel: `删除 ${count} 条`, danger: true })) return
    const targetSessionId = selectedId
    const ids = [...pickedMsgIds]
    await run(async () => {
      const r = await post(`api/director/sessions/${encodeURIComponent(targetSessionId)}/messages/batch-delete`, { messageIds: ids })
      toast(`已删除 ${r?.deleted ?? count} 条消息`)
    }, undefined, () => {
      setPickedMsgIds([])
      setManageMsgs(false)
      void loadDetail(targetSessionId, detailLimitRef.current, true, fullToolsRef.current)
      sessionsPoll.reload()
    })
  }

  const decideAction = (
    id: string,
    decision: 'approve' | 'approve_always' | 'reject',
    scopeMode?: 'auto' | 'project' | 'prefix' | 'domain',
  ) => run(async () => {
    const r = await post(`api/director/actions/${encodeURIComponent(id)}/decide`, {
      decision,
      ...(scopeMode ? { scopeMode } : {}),
    })
    const summaryLine = typeof r?.message === 'string' && r.message.trim()
      ? r.message.trim().split(/\r?\n/)[0]!.slice(0, 120)
      : (decision === 'approve_always' ? '已批准并记住同类规则' : decision === 'approve' ? '已批准执行' : '已拒绝')
    toast(summaryLine, !r?.ok)
  }, undefined, () => {
    sessionsPoll.reload()
    grantsPoll.reload()
    if (selectedId) void loadDetail(selectedId, detailLimitRef.current, true, fullToolsRef.current)
  })

  const revokeGrant = (id: string) => run(async () => {
    await del(`api/director/approval-grants/${encodeURIComponent(id)}`)
    toast('已撤销该记住的自动放行规则')
  }, undefined, () => {
    grantsPoll.reload()
  })

  const cancelFollowup = (id: string) => run(async () => {
    await post(`api/director/followups/${encodeURIComponent(id)}/cancel`, {})
    toast(`已取消自动续接 #${id}`)
  }, undefined, () => {
    sessionsPoll.reload()
    if (selectedId) void loadDetail(selectedId, detailLimitRef.current, true, fullToolsRef.current)
  })

  const missionOp = (m: MissionRecord, op: 'start' | 'pause' | 'resume' | 'cancel') =>
    run(() => post(`api/missions/${encodeURIComponent(m.id)}/${op}`, {}), '已更新任务计划状态', missionsPoll.reload)

  const approveMissionNode = (m: MissionRecord, node: MissionNodeRecord) =>
    run(() => post(`api/missions/${encodeURIComponent(m.id)}/nodes/${encodeURIComponent(node.key)}/approve`, {
      actorId: 'web:console',
      planVersion: m.planVersion,
      idempotencyKey: `web:${m.id}:${node.key}:v${m.planVersion}`,
      note: '控制台一键批准继续',
    }), `已批准节点「${node.title}」`, missionsPoll.reload)

  const retryMissionNode = (m: MissionRecord, node: MissionNodeRecord) =>
    run(() => post(`api/missions/${encodeURIComponent(m.id)}/nodes/${encodeURIComponent(node.key)}/retry`, {}), `已局部重试「${node.title}」`, missionsPoll.reload)

  const pendingFollowups = (matchedDetail?.followups ?? []).filter(f => f.status === 'pending' || f.status === 'running')
  const firstRunning = runningSteps[0]
  const firstRunningTitle = firstRunning ? (openTickets.find(t => t.id === firstRunning.id)?.title || '') : ''

  const filteredMessages = useMemo(() => {
    const q = msgSearch.trim().toLowerCase()
    if (!q) return visibleMessages
    return visibleMessages.filter(m => m.content.toLowerCase().includes(q))
  }, [visibleMessages, msgSearch])

  const changeSessionModel = (nextModel: string) => {
    const sid = selectedId || activeSession?.id
    if (!sid) return
    void run(async () => {
      await patch(`api/director/sessions/${encodeURIComponent(sid)}`, { model: nextModel || null })
      toast(nextModel ? `当前会话已切换至 ${nextModel}` : '当前会话已恢复使用全局默认 GY 智能体模型')
      await loadDetail(sid, detailLimitRef.current, true, fullToolsRef.current)
      sessionsPoll.reload()
    })
  }

  const changeSessionThinking = (nextThinking: ThinkingLevel) => {
    const sid = selectedId || activeSession?.id
    if (!sid) return
    void run(async () => {
      await patch(`api/director/sessions/${encodeURIComponent(sid)}`, { thinkingLevel: nextThinking })
      toast(`当前会话思考深度已切换为「${THINKING_LABEL_MAP[nextThinking] || nextThinking}」`)
      await loadDetail(sid, detailLimitRef.current, true, fullToolsRef.current)
      sessionsPoll.reload()
    })
  }

  const handleLoadFullTools = useCallback(() => {
    if (!selectedId) return
    setFullTools(true)
    fullToolsRef.current = true
    void loadDetail(selectedId, detailLimitRef.current, true, true)
  }, [selectedId, loadDetail])

  const exportMarkdown = () => {
    const title = activeSession?.title || activeSession?.userId || 'sa-assistant-chat'
    const lines = [
      `# ${title}`,
      '',
      `> 导出时间：${new Date().toLocaleString('zh-CN')} · 共 ${visibleMessages.length} 条记录`,
      '',
    ]
    for (const m of visibleMessages) {
      const who = m.role === 'user' ? '我' : m.role === 'assistant' ? 'GY 智能体' : '平台事件'
      lines.push(`## ${who} (${new Date(m.createdAt).toLocaleString('zh-CN')})`, '', m.content, '')
    }
    const blob = new Blob([lines.join('\n')], { type: 'text/markdown;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `${title.replace(/[^\w一-龥-]+/g, '_').slice(0, 48) || 'sa-assistant-chat'}.md`
    a.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
    toast('已导出 Markdown 对话记录')
  }

  const addCustomTemplate = () => {
    const t = newTplTitle.trim()
    const p = newTplPrompt.trim()
    if (!t || !p) { toast('请填写模板名称与内容', true); return }
    const next = [{ id: `custom_${Date.now()}`, title: t, category: '自定义', prompt: p }, ...customTemplates]
    setCustomTemplates(next)
    saveCustomTemplates(next)
    setNewTplTitle('')
    setNewTplPrompt('')
    toast('已保存自定义模板')
  }

  const removeCustomTemplate = (id: string) => {
    const next = customTemplates.filter(t => t.id !== id)
    setCustomTemplates(next)
    saveCustomTemplates(next)
    toast('已移除自定义模板')
  }

  return <div className={showProgress ? 'studio-dir has-progress' : 'studio-dir'}>
    {/* 手机端顶部可展开「实时进度条」 */}
    <div className="dir-mstrip only-mobile">
      <button
        type="button"
        className="dir-mstrip__btn"
        aria-expanded={mobileProgressOpen}
        onClick={() => setMobileProgressOpen(v => !v)}
      >
        <span className="dir-mstrip__main">
          <i className={runningCount > 0 ? 'lp__dot is-run' : progressAlertCount > 0 ? 'lp__dot is-warn' : 'lp__dot'} />
          <span className="dir-mstrip__text">
            {runningCount > 0
              ? `${runningCount}/${slotsMax} 运行中${firstRunningTitle ? ` · ${firstRunningTitle}` : ''}`
              : progressAlertCount > 0
                ? `${progressAlertCount} 项待你拍板`
                : `${slotsMax || 3} 个工位待命`}
          </span>
        </span>
        <span className="dir-mstrip__right mono">
          <span>{money(todayUsd)}</span>
          <Icon name="chevronDown" size={14} />
        </span>
      </button>
      {runningCount > 0 && <span className="dir-mstrip__line" aria-hidden="true" />}
    </div>

    {/* 手机端展开的实时任务进度面板 */}
    {mobileProgressOpen && (
      <div className="dir-mprogress only-mobile">
        <LiveProgressPanel
          compact
          missions={missions}
          onReloadMissions={missionsPoll.reload}
          onMissionOp={missionOp}
          onApproveMissionNode={approveMissionNode}
          onRetryMissionNode={retryMissionNode}
          onIntervene={fillInput}
          busy={busy}
        />
      </div>
    )}

    {/* 左侧宽幅主舞台：GY 智能体 对话画布 */}
    <section className="dir-stage" aria-label="GY 智能体对话">
      {/* 轻盈顶栏 */}
      <header className="dir-bar">
        <div className="dir-bar__left">
          {activeSession && renamingId === activeSession.id ? (
            <form
              className="dir-renameform"
              onSubmit={e => { e.preventDefault(); void submitRename(activeSession.id) }}
            >
              <input
                autoFocus
                value={renameDraft}
                onChange={e => setRenameDraft(e.target.value)}
                onKeyDown={e => { if (e.key === 'Escape') setRenamingId('') }}
                placeholder="输入新的对话标题…"
              />
              <button type="submit" className="primary small" disabled={busy || !renameDraft.trim()}>保存</button>
              <button type="button" className="ghost small" onClick={() => setRenamingId('')}>取消</button>
            </form>
          ) : (
            <div className="dir-renamewrap">
              <button
                type="button"
                className="dir-sessbtn"
                onClick={() => setSessionsOpen(true)}
                title="切换或管理历史对话"
              >
                <span className="dir-chan">{CHANNEL_LABEL[activeSession?.channel || 'web'] || '网页'}</span>
                <b>{activeSession ? (activeSession.title || activeSession.userId) : '新网页对话'}</b>
                {activeSession && defaultSessionId === activeSession.id && (
                  <span className="dir-defaultbadge" title="每次进入 GY 智能体时优先打开此对话">默认</span>
                )}
                <Icon name="chevronDown" size={14} />
              </button>
              {activeSession && (
                <>
                  <button
                    type="button"
                    className={defaultSessionId === activeSession.id ? 'dir-renamebtn dir-pinbtn is-on only-desktop' : 'dir-renamebtn dir-pinbtn only-desktop'}
                    title={defaultSessionId === activeSession.id ? '已设为默认优先打开（点击取消）' : '设为每次打开 GY 智能体时的默认对话'}
                    aria-label={defaultSessionId === activeSession.id ? '取消默认打开当前会话' : '设为默认打开当前会话'}
                    disabled={busy}
                    onClick={() => void setDefaultSession(
                      defaultSessionId === activeSession.id ? null : activeSession.id,
                      activeSession.title || activeSession.userId,
                    )}
                  >
                    {defaultSessionId === activeSession.id ? '★' : '☆'}
                  </button>
                  <button
                    type="button"
                    className="dir-renamebtn only-desktop"
                    title="重命名当前会话"
                    aria-label="重命名当前会话"
                    onClick={() => startRename(activeSession.id, activeSession.title || activeSession.userId)}
                  >
                    ✎
                  </button>
                </>
              )}
            </div>
          )}

          {st && (() => {
            const cu = matchedDetail?.contextUsage
            const ctxPct = cu ? cu.usedPercent : 0
            const ctxTone = ctxPct >= 92 ? 'bad' : ctxPct >= 75 ? 'warn' : 'ok'
            const ctxTip = cu
              ? `当前对话上下文已用 ${cu.usedTokens.toLocaleString()} / ${cu.effectiveContextTokens.toLocaleString()} tokens（${cu.usedPercent}%）\n• 系统提示词：~${cu.systemTokens.toLocaleString()} tokens\n• 活跃对话历史：~${cu.historyTokens.toLocaleString()} tokens（${cu.activeMessageCount} 条，${Math.round(cu.activeBytes / 1024)} KB）${cu.lastPromptTokens ? `\n• 上次网关实测输入：${cu.lastPromptTokens.toLocaleString()} tokens` : ''}\n• 自动压缩阈值：${cu.compactTriggerTokens.toLocaleString()} tokens（模型窗口 ${cu.modelContextWindow.toLocaleString()}）`
              : `有效上下文 ${(st.effectiveContextTokens ?? 0).toLocaleString()} / 模型上限 ${(st.modelContextWindow ?? 0).toLocaleString()} tokens（${st.contextWindowPercent ?? 80}%），单步最大输出 ${(st.effectiveOutputTokens ?? 0).toLocaleString()} tokens`
            return (
              <span className="dir-bar__meta only-desktop mono">
                {sessionModelOverride || st.model || '未配置模型'}
                {cu ? (
                  <>
                    <span aria-hidden="true"> · </span>
                    <span className="dir-ctx" data-tone={ctxTone} title={ctxTip}>
                      <span>上下文 {fmtTok(cu.usedTokens)}/{fmtTok(cu.effectiveContextTokens)} ({cu.usedPercent}%)</span>
                      <i className="dir-ctx__bar" aria-hidden="true"><b style={{ width: `${Math.min(100, cu.usedPercent)}%` }} /></i>
                    </span>
                  </>
                ) : st.effectiveContextTokens && st.modelContextWindow ? (
                  <>
                    <span aria-hidden="true"> · </span>
                    <span title={ctxTip}>
                      上下文 {Math.round(st.effectiveContextTokens / 1000)}k/{Math.round(st.modelContextWindow / 1000)}k
                    </span>
                  </>
                ) : null}
                {st.maxPromptKb ? <><span aria-hidden="true"> · </span><span>网关上限 {st.maxPromptKb}KB</span></> : null}
                <span aria-hidden="true"> · </span>
                <span data-ok={st.enabled}>{st.enabled ? '在线' : '已关闭'}</span>
              </span>
            )
          })()}
        </div>

        <div className="dir-bar__right">
          {activeSession && (activeSession.channel === 'wechat' || activeSession.channel === 'feishu' || activeSession.channel === 'qq') && (
            <label className="dir-sync only-desktop">
              <input type="checkbox" checked={syncChannel} onChange={e => setSyncChannel(e.target.checked)} />
              <span>同步{CHANNEL_LABEL[activeSession.channel]}</span>
            </label>
          )}
          {activeSession && (modelsPoll.d?.items?.length ?? 0) > 0 && (
            <select
              className="dir-modelsel only-desktop mono"
              aria-label="当前会话模型"
              title="为当前对话临时指定模型（不影响全局默认）"
              disabled={busy || sending}
              value={sessionModelOverride}
              onChange={e => changeSessionModel(e.target.value)}
            >
              <option value="">全局默认 ({st?.model || 'auto'})</option>
              {(modelsPoll.d?.items ?? []).map(m => (
                <option key={m.ref} value={m.ref}>{m.ref}</option>
              ))}
            </select>
          )}
          {activeSession && (
            <select
              className="dir-thinksel only-desktop"
              aria-label="思考深度等级"
              title="切换当前会话的推理思考深度（off ～ max）"
              disabled={busy || sending}
              value={sessionThinkingLevel}
              onChange={e => changeSessionThinking(e.target.value as ThinkingLevel)}
            >
              {THINKING_LEVELS.map(lv => (
                <option key={lv.value} value={lv.value}>思考：{lv.short}</option>
              ))}
            </select>
          )}
          <button
            type="button"
            className={msgSearchOpen ? 'ghost small dir-iconbtn is-active' : 'ghost small dir-iconbtn'}
            title="检索当前对话"
            aria-label="检索当前对话"
            onClick={() => setMsgSearchOpen(v => { if (v) setMsgSearch(''); return !v })}
          >
            <Icon name="search" size={15} />
          </button>
          <button type="button" className="dir-newbtn" onClick={openNewChatModal}>
            <Icon name="new" size={14} />
            <span>新建</span>
          </button>
          <button
            type="button"
            className={chatMenuOpen ? 'ghost small dir-iconbtn is-active' : 'ghost small dir-iconbtn'}
            aria-label="更多会话操作"
            aria-expanded={chatMenuOpen}
            onClick={() => setChatMenuOpen(v => !v)}
          >
            <Icon name="more" size={16} />
          </button>
          <button
            type="button"
            className={showProgress ? 'ghost small dir-iconbtn only-desktop is-active' : 'ghost small dir-iconbtn only-desktop'}
            title={showProgress ? '收起右侧任务进度' : '展开右侧任务进度'}
            aria-label={showProgress ? '收起右侧任务进度' : '展开右侧任务进度'}
            onClick={() => setShowProgress(v => !v)}
          >
            <Icon name="panelRight" size={16} />
            {progressAlertCount > 0 && !showProgress && <span className="dir-dotbadge">{progressAlertCount}</span>}
          </button>
        </div>
      </header>

      {activeSession && !/^(?:group:|room:|anonymous$|@all$)|@chatroom$/i.test(activeSession.userId)
        && activeSession.id === selectedId && (
        <BrowserHandoff key={selectedId} sessionId={selectedId} lastMessage={lastMsgId}
          running={sendingCurrent || !!matchedDetail?.busy} />
      )}

      {/* 会话内实时搜索栏 */}
      {msgSearchOpen && (
        <div className="dir-searchbar">
          <Icon name="search" size={14} />
          <input
            autoFocus
            value={msgSearch}
            onChange={e => setMsgSearch(e.target.value)}
            placeholder="在当前对话中筛选关键字…"
          />
          {msgSearch && <span className="meta">匹配 {filteredMessages.length}/{visibleMessages.length} 条</span>}
          <button type="button" className="ghost small" onClick={() => { setMsgSearch(''); setMsgSearchOpen(false) }}>关闭</button>
        </div>
      )}

      {/* 会话更多操作下拉条 */}
      {chatMenuOpen && (
        <div className="dir-menu" role="region" aria-label="会话操作">
          {matchedDetail?.contextUsage && (
            <div className="dir-ctx only-mobile mono" data-tone={matchedDetail.contextUsage.usedPercent >= 92 ? 'bad' : matchedDetail.contextUsage.usedPercent >= 75 ? 'warn' : 'ok'}>
              <span>已用上下文 {fmtTok(matchedDetail.contextUsage.usedTokens)} / {fmtTok(matchedDetail.contextUsage.effectiveContextTokens)} ({matchedDetail.contextUsage.usedPercent}%) · {matchedDetail.contextUsage.activeMessageCount} 条</span>
              <i className="dir-ctx__bar" aria-hidden="true"><b style={{ width: `${Math.min(100, matchedDetail.contextUsage.usedPercent)}%` }} /></i>
            </div>
          )}
          {activeSession && (activeSession.channel === 'wechat' || activeSession.channel === 'feishu' || activeSession.channel === 'qq') && (
            <label className="dir-sync only-mobile">
              <input type="checkbox" checked={syncChannel} onChange={e => setSyncChannel(e.target.checked)} />
              <span>同步{CHANNEL_LABEL[activeSession.channel]}</span>
            </label>
          )}
          {activeSession && (modelsPoll.d?.items?.length ?? 0) > 0 && (
            <select
              className="dir-modelsel only-mobile mono"
              aria-label="当前会话模型"
              disabled={busy || sending}
              value={sessionModelOverride}
              onChange={e => changeSessionModel(e.target.value)}
            >
              <option value="">模型：全局默认 ({st?.model || 'auto'})</option>
              {(modelsPoll.d?.items ?? []).map(m => (
                <option key={m.ref} value={m.ref}>{m.ref}</option>
              ))}
            </select>
          )}
          {activeSession && (
            <select
              className="dir-thinksel only-mobile"
              aria-label="思考深度等级"
              disabled={busy || sending}
              value={sessionThinkingLevel}
              onChange={e => changeSessionThinking(e.target.value as ThinkingLevel)}
            >
              {THINKING_LEVELS.map(lv => (
                <option key={lv.value} value={lv.value}>思考深度：{lv.label}</option>
              ))}
            </select>
          )}
          {activeSession && (
            <button
              type="button"
              className="ghost small only-mobile"
              onClick={() => {
                setChatMenuOpen(false)
                startRename(activeSession.id, activeSession.title || activeSession.userId)
              }}
            >
              重命名对话
            </button>
          )}
          <button type="button" className="ghost small" onClick={() => { setChatMenuOpen(false); setSessionsOpen(true) }}>
            历史会话 ({items.length})
          </button>
          {activeSession && (
            <button
              type="button"
              className={defaultSessionId === activeSession.id ? 'ghost small is-active' : 'ghost small'}
              disabled={busy}
              onClick={() => {
                setChatMenuOpen(false)
                void setDefaultSession(
                  defaultSessionId === activeSession.id ? null : activeSession.id,
                  activeSession.title || activeSession.userId,
                )
              }}
            >
              {defaultSessionId === activeSession.id ? '取消默认打开' : '设为默认打开'}
            </button>
          )}
          {activeSession && visibleMessages.length > 0 && (
            <button type="button" className="ghost small" onClick={() => { setChatMenuOpen(false); exportMarkdown() }}>
              导出 Markdown
            </button>
          )}
          <button type="button" className="ghost small" onClick={() => { setChatMenuOpen(false); setTemplatesOpen(true) }}>
            提示词模板库
          </button>
          {activeSession && visibleMessages.length > 0 && (
            <button
              type="button"
              className={manageMsgs ? 'ghost small is-active' : 'ghost small'}
              disabled={busy || sending}
              onClick={() => {
                setManageMsgs(v => { if (v) setPickedMsgIds([]); return !v })
                setChatMenuOpen(false)
              }}
            >
              {manageMsgs ? '退出删消息' : '批量删消息'}
            </button>
          )}
          {activeSession && (
            <button type="button" className="ghost small" disabled={busy || sending} onClick={() => { setChatMenuOpen(false); void compactCurrent() }}>
              压缩上下文
            </button>
          )}
          {activeSession && (
            <button type="button" className="ghost small" disabled={busy || sending} onClick={() => { setChatMenuOpen(false); void resetCurrent() }}>
              清空上下文
            </button>
          )}
          {activeSession && (
            <button type="button" className="ghost small danger" disabled={busy || sending} onClick={() => { setChatMenuOpen(false); void deleteSessionById(activeSession.id, activeSession.title || activeSession.userId) }}>
              删除当前会话
            </button>
          )}
          <a className="ghost small" href="#/settings/director" onClick={() => setChatMenuOpen(false)}>GY 智能体设置</a>
        </div>
      )}

      {/* 刷新/重连后检测到后台仍有进行中推理时提示 */}
      {!sending && matchedDetail?.busy && (
        <div className="dir-pendingwrap" role="status" aria-live="polite">
          <div className="dir-reconnect-bar">
            <div className="dir-reconnect-bar__left">
              <span className="dir__pulse" aria-hidden="true" />
              <b>GY 智能体正在后台运行本轮推理，已自动重连实时思考与输出流…</b>
            </div>
            <button type="button" className="danger small" disabled={busy} onClick={() => void abortRemoteBusy()}>立即中止</button>
          </div>
        </div>
      )}

      {/* 高危二次确认横幅 */}
      {(globalPending.length > 0 || approvalGrants.length > 0) && (
        <div className="dir-pendingwrap" role="region" aria-label="待确认高危操作">
          {globalPending.map(act => (
            <div key={act.id} className="dir-actcard">
              <div className="dir-actmain">
                <div className="dir-acthead">
                  <span className="dir-actcode mono">#{act.id}</span>
                  <b>{act.toolName}</b>
                  <span className="meta">发起于 {ago(act.createdAt)}</span>
                </div>
                <p>{act.summary}</p>
                {act.meta?.rememberable && act.meta.rememberScopeSummary && (
                  <p className="meta">可记住范围：{act.meta.rememberScopeSummary}</p>
                )}
              </div>
              <div className="dir-actbtns">
                <button type="button" className="primary small" disabled={busy} onClick={() => decideAction(act.id, 'approve')}>批准本次</button>
                {act.meta?.rememberable && (
                  <>
                    <button type="button" className="ghost small" disabled={busy} onClick={() => decideAction(act.id, 'approve_always')}>记住同类(7天)</button>
                    {(act.toolName === 'host_exec' || act.toolName === 'ssh_exec') && (
                      <button type="button" className="ghost small" disabled={busy} onClick={() => decideAction(act.id, 'approve_always', 'prefix')}>按命令前缀记住</button>
                    )}
                    {act.toolName === 'dispatch_ticket' && (
                      <button type="button" className="ghost small" disabled={busy} onClick={() => decideAction(act.id, 'approve_always', 'project')}>按项目记住</button>
                    )}
                    {(act.toolName === 'host_http_probe' || act.toolName === 'connector_call') && (
                      <button type="button" className="ghost small" disabled={busy} onClick={() => decideAction(act.id, 'approve_always', 'domain')}>按域名记住</button>
                    )}
                  </>
                )}
                <button type="button" className="danger small" disabled={busy} onClick={() => decideAction(act.id, 'reject')}>拒绝</button>
              </div>
            </div>
          ))}
          {approvalGrants.length > 0 && (
            <div className="dir-actcard">
              <div className="dir-actmain">
                <div className="dir-acthead">
                  <b>已记住的同类授权 ({approvalGrants.length})</b>
                  <button type="button" className="ghost small" onClick={() => setGrantsOpen(v => !v)}>
                    {grantsOpen ? '收起规则' : '查看/撤销'}
                  </button>
                  <a className="ghost small" href="#/secrets">策略与 Sentinel →</a>
                </div>
                {grantsOpen && (
                  <div style={{ display: 'grid', gap: 6, marginTop: 8 }}>
                    {approvalGrants.map(g => (
                      <div key={g.id} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                        <span className="meta">
                          {g.patternSummary} · 已放行 {g.usedCount} 次 · 有效期至 {new Date(g.expiresAt).toLocaleDateString('zh-CN')}
                        </span>
                        <button type="button" className="danger small" disabled={busy} onClick={() => revokeGrant(g.id)}>撤销</button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      )}

      {/* 批量删消息工具条 */}
      {manageMsgs && visibleMessages.length > 0 && (
        <div className="dir__bulkbar" role="region" aria-label="消息批量删除">
          <label className="dir__checkall">
            <input
              type="checkbox"
              checked={pickedMsgIds.length === visibleMessages.length && visibleMessages.length > 0}
              onChange={toggleAllMsgs}
            />
            <span>{pickedMsgIds.length === visibleMessages.length ? '取消全选' : '全选消息'} ({pickedMsgIds.length}/{visibleMessages.length})</span>
          </label>
          <div className="dir__bulkacts">
            <button type="button" className="danger small" disabled={busy || pickedMsgIds.length === 0} onClick={() => void deletePickedMsgs()}>
              删除所选 ({pickedMsgIds.length})
            </button>
            <button type="button" className="ghost small" onClick={() => { setManageMsgs(false); setPickedMsgIds([]) }}>取消</button>
          </div>
        </div>
      )}

      {/* 对话主滚动区 */}
      <div className="dir-feedwrap">
        <div className="dir-feed" ref={feedRef} onScroll={onFeedScroll}>
          <div className="dir-feed__inner">
            {activeSession?.summary && (
              <details className="dir-note">
                <summary>早期记忆摘要（已压缩）</summary>
                <p>{activeSession.summary}</p>
              </details>
            )}

            {pendingFollowups.length > 0 && (
              <div className="dir-note">
                <b>已登记自动续接（{pendingFollowups.length}）</b>
                {pendingFollowups.map(fw => (
                  <div key={fw.id} className="dir__fwrow">
                    <span>
                      <code className="mono">{fw.targetId.slice(0, 12)}</code> → {fw.instruction}
                    </span>
                    {fw.status === 'pending' && (
                      <button type="button" className="ghost small danger" disabled={busy} onClick={() => cancelFollowup(fw.id)}>取消</button>
                    )}
                  </div>
                ))}
              </div>
            )}

            {matchedDetail?.hasMore && (
              detailLimit < 300 ? (
                <button
                  type="button"
                  className="ghost small dir-loadmore"
                  onClick={() => setDetailLimit(prev => (prev < 140 ? 140 : prev < 240 ? 240 : 300))}
                >
                  加载更早消息（当前展示最近 {visibleMessages.length} 条）
                </button>
              ) : (
                <span className="meta dir-loadmore">更早消息已归档，当前展示最近 300 条</span>
              )
            )}

            {detailErr && <p className="warn dir__err">{detailErr}</p>}

            {visibleMessages.length === 0 && !sendingCurrent && !showLiveTurn && (!selectedId || matchedDetail !== null) && (
              <div className="dir-hero">
                <div className="dir-hero__head">
                  <GhosynMark size={44} className="dir-hero__mark" />
                  <h1>有什么可以帮你？</h1>
                  <p className="meta">查资料、整理文件，或把一个项目交给我。</p>
                </div>
                <div className="dir-starters">
                  {STARTER_CARDS.map(card => (
                    <button
                      key={card.title}
                      type="button"
                      className="dir-starter"
                      onClick={() => {
                        if (card.sendNow) {
                          const ctx = composerCtxRef.current?.build()
                          void sendMessage(card.prompt, undefined, ctx).then(ok => {
                            if (ok) composerCtxRef.current?.markSent()
                          })
                        } else {
                          fillInput(card.prompt)
                        }
                      }}
                    >
                      <Icon name={card.icon} size={20} />
                      <span className="dir-starter__body">
                        <b>{card.title}</b>
                        <span className="meta">{card.desc}</span>
                      </span>
                      <span className="dir-starter__action">
                        {card.sendNow ? <><span>立即查</span><Icon name="send" size={15} /></> : <Icon name="arrowUp" size={16} />}
                      </span>
                    </button>
                  ))}
                </div>
              </div>
            )}

            {filteredMessages.map((m, idx) => {
              const directBot = readMessageBotMeta(m, teamBots)
              const prevMsg = idx > 0 ? filteredMessages[idx - 1] : undefined
              const botBadge = directBot ?? (
                m.role === 'assistant' && prevMsg?.role === 'user'
                  ? readMessageBotMeta(prevMsg, teamBots)
                  : undefined
              )
              return (
                <MessageItem
                  key={m.id}
                  m={m}
                  botBadge={botBadge}
                  toolResultMap={toolResultMap}
                  manageMsgs={manageMsgs}
                  picked={pickedMsgSet.has(m.id)}
                  fullToolsLoaded={fullTools}
                  onLoadFullTools={handleLoadFullTools}
                  onTogglePick={toggleMsgPick}
                  onCopy={copyText}
                />
              )
            })}

            {selectedId && (visibleMessages.length > 0 || artifactNonce > 0) && (
              <SessionArtifactsPanel sessionId={selectedId} refreshNonce={artifactNonce + visibleMessages.length} />
            )}

            {!sendingCurrent && !showLiveTurn && !manageMsgs && (() => {
              const lastVisible = visibleMessages[visibleMessages.length - 1]
              if (!lastVisible || lastVisible.role !== 'assistant' || !lastVisible.content) return null
              const choices = extractQuickChoices(lastVisible.content)
              if (choices.length < 2) return null
              return (
                <div className="dir-choices" role="group" aria-label="快捷选择回复">
                  {choices.map(c => (
                    <button
                      key={c.text}
                      type="button"
                      className="dir-choice"
                      disabled={sending || busy}
                      onClick={() => {
                        const ctx = composerCtxRef.current?.build()
                        void sendMessage(c.text, undefined, ctx, selectedBotHandle || undefined).then(ok => {
                          if (ok) composerCtxRef.current?.markSent()
                        })
                      }}
                    >
                      {c.label}
                    </button>
                  ))}
                </div>
              )
            })()}

            {showLiveTurn && liveTurn && (
              <>
                {liveTurn.mode === 'send' && !liveUserAlreadyPersisted && (
                  <div className="dir-turn is-user">
                    <div className="dir-userbubble">
                      {(liveTurn.bot || summarizeContextTags(liveTurn.userContext).length > 0) && (
                        <div className="dir-msg-ctx">
                          {liveTurn.bot && (
                            <span className="dir-msg-ctxchip is-bot">
                              {liveTurn.bot.avatar} {liveTurn.bot.name} (@{liveTurn.bot.handle})
                            </span>
                          )}
                          {summarizeContextTags(liveTurn.userContext).map(tag => (
                            <span key={tag} className={tag.includes('完全权限') ? 'dir-msg-ctxchip is-bypass' : 'dir-msg-ctxchip'}>{tag}</span>
                          ))}
                        </div>
                      )}
                      {liveTurn.userText}
                    </div>
                    <span className="meta dir-turn__time">{liveTurn.doneReply !== undefined ? '刚刚' : '发送中…'}</span>
                  </div>
                )}

                <div className="dir-turn is-ai">
                  {liveTurn.bot && (
                    <div className="dir-rolebadge">
                      <span aria-hidden="true">{liveTurn.bot.avatar}</span>
                      <b>{liveTurn.bot.name}</b>
                      <span className="dir-rolebadge__handle mono">@{liveTurn.bot.handle}</span>
                    </div>
                  )}
                  <ThinkingActionTrack
                    isLive={liveTurn.doneReply === undefined}
                    thoughtText={liveTurn.thoughtText}
                    steps={liveTurn.steps}
                    durationMs={liveTurn.durationMs}
                    streamHasText={Boolean(liveTurn.streamText)}
                    onStop={liveTurn.mode === 'send' ? stopSending : () => void abortRemoteBusy()}
                  />
                  {(liveTurn.doneReply !== undefined || liveTurn.streamText) && (
                    <div className="dir-prose dir-stream__prose">
                      <Markdown text={liveTurn.doneReply ?? liveTurn.streamText} />
                      {liveTurn.doneReply === undefined && <span className="dir-stream__cursor" aria-hidden="true" />}
                    </div>
                  )}
                </div>
              </>
            )}
          </div>
        </div>

        {showJumpBottom && (
          <button type="button" className="dir-jump" onClick={() => scrollToBottom('smooth')} aria-label="回到底部最新消息">
            ↓ 最新消息
          </button>
        )}
      </div>

      {/* 底部雕塑悬浮输入框（独立 memo 组件，避免敲字重渲染历史消息） */}
      <DirectorComposer
        sending={sending}
        sessionId={selectedId || activeSession?.id}
        activeChannel={activeSession?.channel}
        thinkingLevel={sessionThinkingLevel}
        sessionPermissionMode={sessionPermissionMode}
        modelOverride={sessionModelOverride}
        gatewayModels={modelsPoll.d?.items ?? []}
        readyProjects={readyProjects}
        runners={runners}
        teamBots={teamBots}
        selectedBotHandle={selectedBotHandle}
        onSelectBotHandle={setSelectedBotHandle}
        draftSeed={draftSeed}
        focusNonce={focusNonce}
        contextGetterRef={composerCtxRef}
        onChangeSessionPermission={changeSessionPermission}
        onSend={sendMessage}
        onStop={stopSending}
        onOpenTemplates={() => setTemplatesOpen(true)}
        onOpenSandbox={() => setSandboxOpen(true)}
        onOpenMeeting={() => setMeetingOpen(true)}
        onNewChat={openNewChatModal}
      />
    </section>

    {sandboxOpen && (
      <CodeSandboxSheet
        sessionId={selectedId || activeSession?.id}
        onClose={() => setSandboxOpen(false)}
        onCreated={() => setArtifactNonce(n => n + 1)}
      />
    )}

    {meetingOpen && (
      <MeetingMinutesSheet onClose={() => setMeetingOpen(false)} />
    )}

    {/* 提示词与任务模板库 Sheet */}
    {templatesOpen && (
      <Sheet title="提示词与任务模板库" onClose={() => setTemplatesOpen(false)}>
        <div className="stack" style={{ gap: 10 }}>
          <div className="card" style={{ padding: 12 }}>
            <b style={{ display: 'block', marginBottom: 8 }}>新建自定义模板</b>
            <input value={newTplTitle} onChange={e => setNewTplTitle(e.target.value)} placeholder="模板标题（例如：发版前检查清单）" style={{ width: '100%', marginBottom: 8 }} />
            <textarea rows={2} value={newTplPrompt} onChange={e => setNewTplPrompt(e.target.value)} placeholder="模板正文，点击即可填入输入框" style={{ width: '100%', marginBottom: 8 }} />
            <button type="button" className="primary small" onClick={addCustomTemplate}>保存到本地模板库</button>
          </div>
          {[...customTemplates, ...BUILTIN_TEMPLATES].map(tpl => (
            <div key={tpl.id} className="card" style={{ padding: 12 }}>
              <div className="fx fx-between" style={{ gap: 8 }}>
                <div className="fx fx-wrap" style={{ gap: '2px 8px' }}>
                  <b>{tpl.title}</b>
                  <span className="muted">{tpl.category}</span>
                </div>
                <div className="fx" style={{ gap: 6 }}>
                  <button
                    type="button"
                    className="primary small"
                    onClick={() => {
                      fillInput(tpl.prompt)
                      setTemplatesOpen(false)
                    }}
                  >填入</button>
                  {!tpl.builtin && (
                    <button type="button" className="ghost small danger" onClick={() => removeCustomTemplate(tpl.id)}>删除</button>
                  )}
                </div>
              </div>
              <p className="meta" style={{ margin: '6px 0 0', whiteSpace: 'pre-wrap' }}>{tpl.prompt}</p>
            </div>
          ))}
        </div>
      </Sheet>
    )}

    {/* PC 端右侧实时任务执行与进度面板 */}
    {showProgress && (
      <aside className="dir-progress only-desktop" aria-label="任务执行与实时进度">
        <LiveProgressPanel
          missions={missions}
          onReloadMissions={missionsPoll.reload}
          onMissionOp={missionOp}
          onApproveMissionNode={approveMissionNode}
          onRetryMissionNode={retryMissionNode}
          onIntervene={fillInput}
          busy={busy}
        />
      </aside>
    )}

    {/* 历史会话抽屉 Sheet（含内联重命名、删除、批量删除） */}
    {sessionsOpen && (
      <Sheet title={`GY 智能体对话列表 (${items.length})`} onClose={() => { setSessionsOpen(false); setManageSessions(false); setPickedSessions([]); setRenamingId('') }}>
        <div className="dir-sheethead">
          <button type="button" className="primary small" onClick={() => { setSessionsOpen(false); openNewChatModal() }}>
            <Icon name="new" size={14} />新建智能体（网页 / 微信 / 飞书 / QQ）
          </button>
          {items.length > 0 && (
            <button
              type="button"
              className={manageSessions ? 'ghost small is-active' : 'ghost small'}
              disabled={busy}
              onClick={() => {
                setManageSessions(v => { if (v) setPickedSessions([]); return !v })
              }}
            >
              {manageSessions ? '完成' : '批量删除'}
            </button>
          )}
        </div>
        {items.length > 0 && (
          <div className="dir-defaultbar">
            <span className="meta">
              默认优先打开：
              <b>{defaultSessionItem ? `${CHANNEL_LABEL[defaultSessionItem.channel] || defaultSessionItem.channel} · ${defaultSessionItem.title || defaultSessionItem.userId}` : '自动（最近网页 / 飞书对话）'}</b>
            </span>
            {defaultSessionId && (
              <button
                type="button"
                className="ghost small"
                disabled={busy}
                onClick={() => void setDefaultSession(null)}
              >
                恢复自动
              </button>
            )}
          </div>
        )}
        {manageSessions && items.length > 0 && (
          <div className="dir__bulkbar">
            <label className="dir__checkall">
              <input type="checkbox" checked={pickedSessions.length === items.length && items.length > 0} onChange={toggleAllSessions} />
              <span>{pickedSessions.length === items.length ? '取消全选' : '全选'} ({pickedSessions.length}/{items.length})</span>
            </label>
            <button type="button" className="danger small" disabled={busy || pickedSessions.length === 0} onClick={() => void deletePickedSessions()}>
              删除 ({pickedSessions.length})
            </button>
          </div>
        )}
        {items.length === 0 ? (
          <Empty>还没有历史会话，点击上方「新建智能体」即可开始。</Empty>
        ) : (
          <div className="dir-sesslist">
            {items.map(s => {
              const picked = pickedSessions.includes(s.id)
              const active = !manageSessions && s.id === selectedId
              const isDefault = defaultSessionId === s.id
              const isRenaming = renamingId === s.id
              return (
                <div key={s.id} className="dir-sessitem">
                  {isRenaming ? (
                    <form
                      className="dir-sessrow is-on"
                      onSubmit={e => { e.preventDefault(); void submitRename(s.id) }}
                    >
                      <div className="fx" style={{ gap: 6 }}>
                        <input
                          autoFocus
                          style={{ flex: 1, minWidth: 0 }}
                          value={renameDraft}
                          onChange={e => setRenameDraft(e.target.value)}
                          onKeyDown={e => { if (e.key === 'Escape') setRenamingId('') }}
                        />
                        <button type="submit" className="primary small" disabled={busy || !renameDraft.trim()}>保存</button>
                        <button type="button" className="ghost small" onClick={() => setRenamingId('')}>取消</button>
                      </div>
                    </form>
                  ) : (
                    <>
                      <button
                        type="button"
                        className={['dir-sessrow', active ? 'is-on' : '', manageSessions && picked ? 'is-picked' : ''].filter(Boolean).join(' ')}
                        onClick={() => manageSessions ? toggleSessionPick(s.id) : pickSession(s.id)}
                      >
                        <div className="dir-sessrow__top">
                          {manageSessions && (
                            <input
                              type="checkbox"
                              className="dir__chk"
                              checked={picked}
                              onChange={() => toggleSessionPick(s.id)}
                              onClick={e => e.stopPropagation()}
                              aria-label={`选择会话 ${s.title || s.userId}`}
                            />
                          )}
                          <span className="dir-chan">{CHANNEL_LABEL[s.channel] || s.channel}</span>
                          <b>{s.title || s.userId}</b>
                          {isDefault && <span className="dir-defaultbadge">默认打开</span>}
                          {s.pendingActions > 0 && <span className="nb need">{s.pendingActions}</span>}
                        </div>
                        <span className="meta dir-sessrow__preview">{s.lastMessage || '（空会话）'}</span>
                        <span className="meta">{s.messageCount} 条消息 · {ago(s.updatedAt)}</span>
                      </button>
                      {!manageSessions && (
                        <div className="dir-sessitem__acts">
                          <button
                            type="button"
                            className={isDefault ? 'ghost small is-active' : 'ghost small'}
                            disabled={busy}
                            title={isDefault ? '取消默认优先打开' : '设为每次进入 GY 智能体优先打开的默认对话'}
                            aria-label={isDefault ? `取消默认 ${s.title || s.userId}` : `设为默认 ${s.title || s.userId}`}
                            onClick={() => void setDefaultSession(isDefault ? null : s.id, s.title || s.userId)}
                          >
                            {isDefault ? '取消默认' : '设为默认'}
                          </button>
                          <button
                            type="button"
                            className="ghost small"
                            title="重命名"
                            aria-label={`重命名 ${s.title || s.userId}`}
                            onClick={() => startRename(s.id, s.title || s.userId)}
                          >
                            改名
                          </button>
                          <button
                            type="button"
                            className="ghost small danger"
                            title="删除会话"
                            aria-label={`删除 ${s.title || s.userId}`}
                            onClick={() => void deleteSessionById(s.id, s.title || s.userId)}
                          >
                            删除
                          </button>
                        </div>
                      )}
                    </>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </Sheet>
    )}

    {/* 新建智能体通道选择弹窗（网页 / 微信 / 飞书 / QQ） */}
    {newChatOpen && (
      <Sheet title="新建智能体" onClose={() => setNewChatOpen(false)}>
        <div className="dir-newmodal">
          <div className="dir-chanpick" role="radiogroup" aria-label="选择智能体对话渠道">
            <button
              type="button"
              role="radio"
              aria-checked={newChatChannel === 'web'}
              className={newChatChannel === 'web' ? 'dir-chancard is-on' : 'dir-chancard'}
              onClick={() => setNewChatChannel('web')}
            >
              <Icon name="globe" size={18} />
              <div className="dir-chancard__body">
                <div className="dir-chancard__top">
                  <b>网页对话</b>
                  <span className="dir-chancard__dot" aria-hidden="true">{newChatChannel === 'web' && <Icon name="check" size={11} stroke={2.8} />}</span>
                </div>
                <span className="meta">独立控制台上下文，适合深度交互与拆解复杂任务</span>
              </div>
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={newChatChannel === 'wechat'}
              className={newChatChannel === 'wechat' ? 'dir-chancard is-on' : 'dir-chancard'}
              onClick={() => setNewChatChannel('wechat')}
            >
              <Icon name="wechat" size={18} />
              <div className="dir-chancard__body">
                <div className="dir-chancard__top">
                  <b>微信对话</b>
                  <span className="dir-chancard__dot" aria-hidden="true">{newChatChannel === 'wechat' && <Icon name="check" size={11} stroke={2.8} />}</span>
                </div>
                <span className="meta">使用已接入的微信身份，继续同一段对话</span>
              </div>
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={newChatChannel === 'feishu'}
              className={newChatChannel === 'feishu' ? 'dir-chancard is-on' : 'dir-chancard'}
              onClick={() => { setNewChatChannel('feishu'); setFeishuTarget(feishuSessions[0]?.userId || '') }}
            >
              <Icon name="feishu" size={18} />
              <div className="dir-chancard__body">
                <div className="dir-chancard__top">
                  <b>飞书对话</b>
                  <span className="dir-chancard__dot" aria-hidden="true">{newChatChannel === 'feishu' && <Icon name="check" size={11} stroke={2.8} />}</span>
                </div>
                <span className="meta">绑定飞书会话，GY 智能体回复与任务战报实时同步推送至飞书</span>
              </div>
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={newChatChannel === 'qq'}
              className={newChatChannel === 'qq' ? 'dir-chancard is-on' : 'dir-chancard'}
              onClick={() => { setNewChatChannel('qq'); setFeishuTarget(qqSessions[0]?.userId || '') }}
            >
              <Icon name="qq" size={18} />
              <div className="dir-chancard__body">
                <div className="dir-chancard__top">
                  <b>QQ 对话</b>
                  <span className="dir-chancard__dot" aria-hidden="true">{newChatChannel === 'qq' && <Icon name="check" size={11} stroke={2.8} />}</span>
                </div>
                <span className="meta">绑定 QQ 官方机器人，回复自动排版并在支持时附带可点击选项按钮</span>
              </div>
            </button>
          </div>

          {newChatChannel === 'wechat' ? (
            <WechatConversation
              sessions={items}
              directorEnabled={st?.enabled === true}
              refresh={sessionsPoll.reload}
              onClose={() => setNewChatOpen(false)}
              onOpen={id => {
                setWechatSyncId('')
                pickSession(id)
                setNewChatOpen(false)
                setFocusNonce(n => n + 1)
              }}
            />
          ) : <>
          <label className="field">
            <span>对话标题（可选）</span>
            <input
              value={newChatTitle}
              onChange={e => setNewChatTitle(e.target.value)}
              placeholder={newChatChannel === 'feishu' ? '例如：飞书日常调度' : newChatChannel === 'qq' ? '例如：QQ 日常调度' : '例如：前端重设计与测试'}
            />
          </label>

          {newChatChannel === 'feishu' && (
            <>
              {feishuSessions.length > 0 && (
                <div className="field">
                  <span>选择已有飞书接收对象</span>
                  <div className="dir-fspicks">
                    {feishuSessions.map(fs => (
                      <button
                        key={fs.id}
                        type="button"
                        className={feishuTarget === fs.userId ? 'dir-chip is-on' : 'dir-chip'}
                        onClick={() => setFeishuTarget(fs.userId)}
                      >
                        {fs.title || fs.userId}
                      </button>
                    ))}
                  </div>
                </div>
              )}
              <label className="field">
                <span>飞书接收 ID（open_id 或 chat_id）</span>
                <input
                  value={feishuTarget}
                  onChange={e => setFeishuTarget(e.target.value)}
                  placeholder="例如：ou_xxxxxxxx 或 oc_xxxxxxxx"
                />
                <small className="hint">如尚未在飞书发过消息，可先在飞书给机器人发一条「/状态」，系统会自动登记你的飞书 ID。</small>
              </label>
              <label className="check">
                <input type="checkbox" checked={feishuReset} onChange={e => setFeishuReset(e.target.checked)} />
                <span><b>清空该飞书会话短期上下文</b><small className="hint">若该飞书 ID 已有对话，开启后从全新话题开始</small></span>
              </label>
            </>
          )}

          {newChatChannel === 'qq' && (
            <>
              {qqSessions.length > 0 && (
                <div className="field">
                  <span>选择已有 QQ 接收对象</span>
                  <div className="dir-fspicks">
                    {qqSessions.map(qs => (
                      <button
                        key={qs.id}
                        type="button"
                        className={feishuTarget === qs.userId ? 'dir-chip is-on' : 'dir-chip'}
                        onClick={() => setFeishuTarget(qs.userId)}
                      >
                        {qs.title || qs.userId}
                      </button>
                    ))}
                  </div>
                </div>
              )}
              <label className="field">
                <span>QQ 接收 ID（用户 openid，群聊填 group:&lt;group_openid&gt;）</span>
                <input
                  value={feishuTarget}
                  onChange={e => setFeishuTarget(e.target.value)}
                  placeholder="例如：B1C2D3... 或 group:9A8B7C..."
                />
                <small className="hint">若不知道 openid，可先在 QQ 给机器人发送一条「/状态」，系统会自动创建会话。</small>
              </label>
              <label className="check">
                <input type="checkbox" checked={feishuReset} onChange={e => setFeishuReset(e.target.checked)} />
                <span><b>清空该 QQ 会话短期上下文</b><small className="hint">若该 QQ 会话已存在，开启后从全新话题开始</small></span>
              </label>
            </>
          )}

          <div className="actions dialog__actions">
            <button type="button" onClick={() => setNewChatOpen(false)}>取消</button>
            <button type="button" className="primary" disabled={busy} onClick={() => void createNewConversation()}>
              {busy ? '创建中…' : (newChatChannel === 'feishu' ? '开启飞书对话' : newChatChannel === 'qq' ? '开启 QQ 对话' : '开启网页对话')}
            </button>
          </div>
          </>}
        </div>
      </Sheet>
    )}
  </div>
}
