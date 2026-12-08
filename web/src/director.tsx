/**
 * 总控助手主工作台（默认首页 #/director）：
 * - PC 端：左侧宽幅总控主对话画布（~62%）+ 右侧实时任务执行与进度面板（~38%，可折叠）
 * - 手机端：打开即总控对话 + 顶部可展开实时进度条（零臃肿 5 格底栏）
 * - 新开对话支持自由选择「网页对话」或「飞书对话」（自动关联/输入飞书 ID 并默认同步推送）
 * - 完整保留：SSE 流式推理与中途停止、会话历史与批量删除、消息批量删除、高危操作审批、自动续接、上下文约束与 DAG 计划审批
 */
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { API, del, get, post, put } from './api'
import { usePluginState } from './components/AppShell'
import { usePoll, ago, money } from './hooks'
import { useLive } from './useLive'
import { Icon } from './icons'
import { Empty, Markdown, Sheet, bytes, confirmAction, toast, useAction } from './ui'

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
import { LiveProgressPanel } from './live-progress'
import type {
  DirectorProgressEvent,
  MissionListResponse,
  MissionNodeRecord,
  MissionRecord,
  ProjectWorkspaceMode,
} from '../../src/shared/api-types.ts'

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
  expiresAt: string
  createdAt: string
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

const CHANNEL_LABEL: Record<string, string> = { wechat: '微信', web: '网页', feishu: '飞书', qq: 'QQ' }

function fmtTok(n: number): string {
  if (n >= 100_000) return `${Math.round(n / 1000)}k`
  if (n >= 10_000) return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}k`
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`
  return String(n)
}

const STARTER_CARDS: { title: string; desc: string; tag: string; prompt: string; sendNow?: boolean }[] = [
  {
    title: '多步 DAG 拆解与并发开发',
    desc: '出方案 → 并行 worktree 子任务 → 汇总测试 → 人工批准',
    tag: 'DAG 编排',
    prompt: '请先分析需求并用 DAG 任务计划拆解：出方案 → 并行子任务（使用 worktree 隔离分支） → 汇总测试 → 等我批准。具体需求如下：\n',
  },
  {
    title: '网页改动 + 浏览器自检交付',
    desc: '修改功能并运行 browser_verify 留证截图与交付回执',
    tag: '研发工厂',
    prompt: '请修改指定项目的网页功能，要求提交表单后刷新页面数据仍然存在，并运行 browser_verify 完成断言与截图留证，最后提交审查与交付回执。具体修改：\n',
  },
  {
    title: '全平台健康与花费体检',
    desc: '一键排查活跃工单、定时巡检、主机负载与今日花费',
    tag: '秒查现状',
    prompt: '请排查当前所有进行中任务、定时巡检状态、今日花费与异常告警，给我一份简明汇总。',
    sendNow: true,
  },
  {
    title: '沉淀我的偏好与工作口径',
    desc: '告诉总控长期习惯，自动写入主人意图画像并持续遵循',
    tag: '越用越懂',
    prompt: '记住我的长期习惯：以后所有汇报先给核心结论再列明细，修改代码前必须先跑单测并附验证结果。',
  },
]

const QUICK_CHIPS: { label: string; cmd?: string; fill?: string }[] = [
  { label: '/状态', cmd: '/状态' },
  { label: '/计划', cmd: '/计划' },
  { label: '/帮助', cmd: '/帮助' },
  { label: 'DAG 拆解', fill: STARTER_CARDS[0]!.prompt },
]

interface SessionDetailState {
  session: SessionItem
  messages: DirMessage[]
  pendingActions: PendingAct[]
  followups?: PendingFollowup[]
  contextUsage?: DirectorContextUsageView
  hasMore?: boolean
  busy?: boolean
}

interface PendingTurn {
  userText: string
  createdAt: string
  streamText: string
  doneReply?: string
}

function detailSignature(res: SessionDetailState | null, limit: number): string {
  if (!res?.session) return ''
  const msgs = res.messages ?? []
  const last = msgs.length > 0 ? msgs[msgs.length - 1] : undefined
  const actSig = (res.pendingActions ?? []).map(a => `${a.id}:${a.status}`).join(',')
  const fwSig = (res.followups ?? []).map(f => `${f.id}:${f.status}`).join(',')
  return [
    res.session.id,
    res.session.updatedAt,
    res.session.summary || '',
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

interface MessageItemProps {
  m: DirMessage
  toolResultMap: Map<string, DirMessage>
  manageMsgs: boolean
  picked: boolean
  onTogglePick: (id: number) => void
  onCopy: (text: string) => void
}

const MessageItem = memo(function MessageItem({
  m,
  toolResultMap,
  manageMsgs,
  picked,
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
    inner = (
      <div className={m.archived ? 'dir-turn is-user is-arch' : 'dir-turn is-user'}>
        <div className="dir-userbubble">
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
          {m.content}
        </div>
        <span className="meta dir-turn__time">{ago(m.createdAt)}</span>
      </div>
    )
  } else {
    const calls = m.toolCalls ?? []
    inner = (
      <div className={m.archived ? 'dir-turn is-ai is-arch' : 'dir-turn is-ai'}>
        {calls.length > 0 && (
          <details className="dir-trace">
            <summary>
              <span className="dir-trace__dot" aria-hidden="true" />
              <span>已调用 {calls.length} 项工具：{calls.map(c => {
                const act = typeof c.arguments?.action === 'string' ? c.arguments.action : ''
                return act ? `${c.name}(${act})` : c.name
              }).join('、')}</span>
            </summary>
            <div className="dir-trace__list">
              {calls.map(c => {
                const res = toolResultMap.get(c.id)
                const ok = res?.meta?.ok !== false
                return <div key={c.id} className="dir-trace__item">
                  <div className="dir-trace__head">
                    <b className="mono">{c.name}{typeof c.arguments?.action === 'string' ? `.${c.arguments.action}` : ''}</b>
                    <span className="meta mono" data-tone={ok ? 'done' : 'bad'}>
                      {ok ? '成功' : '失败'}{typeof res?.meta?.ms === 'number' ? ` · ${res.meta.ms}ms` : ''}
                    </span>
                  </div>
                  <pre className="mono">{JSON.stringify(c.arguments ?? {}, null, 2)}</pre>
                  {res && <pre className="mono dir-trace__out">{res.content.slice(0, 1200)}{res.content.length > 1200 ? '\n…（已折叠）' : ''}</pre>}
                </div>
              })}
            </div>
          </details>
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
  && prev.m.id === next.m.id
  && prev.m.archived === next.m.archived
  && prev.m.content === next.m.content
  && (prev.m.toolCalls?.length ?? 0) === (next.m.toolCalls?.length ?? 0)
  && prev.toolResultMap === next.toolResultMap)

interface DirectorComposerProps {
  sending: boolean
  activeChannel?: string
  readyProjects: { id: string; name: string }[]
  draftSeed: { id: number; text: string } | null
  focusNonce: number
  onSend: (text: string, attachments?: DirectorAttachmentDraft[]) => Promise<boolean>
  onStop: () => void
  onOpenTemplates: () => void
}

const DirectorComposer = memo(function DirectorComposer({
  sending,
  activeChannel,
  readyProjects,
  draftSeed,
  focusNonce,
  onSend,
  onStop,
  onOpenTemplates,
}: DirectorComposerProps) {
  const [input, setInput] = useState('')
  const [attachments, setAttachments] = useState<DirectorAttachmentDraft[]>([])
  const [dragging, setDragging] = useState(false)
  const [ctxOpen, setCtxOpen] = useState(false)
  const [bindProjectId, setBindProjectId] = useState('')
  const [bindMode, setBindMode] = useState<ProjectWorkspaceMode>('worktree')
  const [strategy, setStrategy] = useState<'auto' | 'plan_first' | 'council_first'>('auto')
  const [requireVerify, setRequireVerify] = useState(true)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)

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

  const composeWithContext = (raw: string): string => {
    if (raw.startsWith('/')) return raw
    const hints: string[] = []
    if (bindProjectId) {
      const proj = readyProjects.find(p => p.id === bindProjectId)
      hints.push(`目标项目：${proj ? `${proj.name} (${proj.id})` : bindProjectId}，挂载模式：${bindMode}`)
    }
    if (strategy === 'plan_first') hints.push('执行策略：请先通过 mission_create(autoStart:false) 生成 DAG 方案供我确认，不要立即启动')
    if (strategy === 'council_first') hints.push('执行策略：请先发起多角色会商（council_start）敲定方案再实施')
    if (requireVerify && (bindProjectId || strategy !== 'auto')) {
      hints.push('验收要求：必须建立任务约定并附带客观验收证据（测试命令/浏览器自检/数据核对）后方可交付')
    }
    if (hints.length === 0) return raw
    return `[需求上下文约束]\n- ${hints.join('\n- ')}\n\n${raw}`
  }

  const activeContextTags: string[] = []
  if (bindProjectId) {
    const pName = readyProjects.find(p => p.id === bindProjectId)?.name || bindProjectId
    activeContextTags.push(`${pName} · ${bindMode}`)
  }
  if (strategy === 'plan_first') activeContextTags.push('先出 DAG 方案')
  if (strategy === 'council_first') activeContextTags.push('先多角色会商')

  const submit = async (overrideCmd?: string) => {
    const raw = (overrideCmd ?? input).trim()
    const currentAtts = overrideCmd ? [] : attachments
    if ((!raw && currentAtts.length === 0) || sending) return
    const text = overrideCmd ? raw : (raw ? composeWithContext(raw) : '')
    if (!overrideCmd) {
      setInput('')
      setAttachments([])
    }
    const ok = await onSend(text, currentAtts.length > 0 ? currentAtts : undefined)
    if (!ok && !overrideCmd) {
      setInput(prev => (prev ? prev : raw))
      if (currentAtts.length > 0) setAttachments(prev => (prev.length > 0 ? prev : currentAtts))
    }
  }

  return (
    <div className="dir-dock">
      <div className="dir-dock__inner">
        {ctxOpen && (
          <div className="dir-ctxpanel">
            <label className="dir-ctxfield">
              <span>目标项目</span>
              <select value={bindProjectId} onChange={e => setBindProjectId(e.target.value)}>
                <option value="">不限定项目</option>
                {readyProjects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            </label>
            {bindProjectId && (
              <label className="dir-ctxfield">
                <span>代码模式</span>
                <select value={bindMode} onChange={e => setBindMode(e.target.value as ProjectWorkspaceMode)}>
                  <option value="worktree">worktree 隔离分支</option>
                  <option value="copy">copy 独立副本</option>
                  <option value="direct">direct 直接改原件</option>
                </select>
              </label>
            )}
            <label className="dir-ctxfield">
              <span>执行策略</span>
              <select value={strategy} onChange={e => setStrategy(e.target.value as any)}>
                <option value="auto">自动理解并派发</option>
                <option value="plan_first">先出 DAG 方案确认</option>
                <option value="council_first">先多角色会商</option>
              </select>
            </label>
            <label className="dir-ctxcheck">
              <input type="checkbox" checked={requireVerify} onChange={e => setRequireVerify(e.target.checked)} />
              <span>要求客观证据验收</span>
            </label>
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
            rows={1}
            value={input}
            onChange={e => setInput(e.target.value)}
            onPaste={e => {
              const items = Array.from(e.clipboardData?.items ?? [])
              const files = items.filter(it => it.kind === 'file').map(it => it.getAsFile()).filter((f): f is File => f !== null)
              if (files.length > 0) {
                e.preventDefault()
                void addFiles(files)
              }
            }}
            onKeyDown={e => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && (input.trim() || attachments.length > 0)) {
                if (window.innerWidth >= 960 || e.ctrlKey || e.metaKey) {
                  e.preventDefault()
                  void submit()
                }
              }
            }}
            placeholder={activeChannel === 'feishu' ? '发消息给总控（支持粘贴截图/拖入日志，将同步推送至飞书）…' : activeChannel === 'qq' ? '发消息给总控（支持粘贴截图/拖入日志，将同步推送至 QQ）…' : '向总控下达目标、粘贴截图或拖入日志文件…'}
          />
          <div className="dir-box__bar">
            <div className="dir-box__chips">
              <button
                type="button"
                className="dir-chip"
                disabled={sending}
                title="上传截图、日志或代码文件（也可直接 Ctrl+V 粘贴或拖拽到输入框）"
                onClick={() => fileInputRef.current?.click()}
              >
                <Icon name="paperclip" size={13} />
                <span>附件{attachments.length > 0 ? ` (${attachments.length})` : ''}</span>
              </button>
              <button
                type="button"
                className="dir-chip"
                disabled={sending}
                onClick={onOpenTemplates}
              >
                <span>模板库</span>
              </button>
              <button
                type="button"
                className={ctxOpen || activeContextTags.length > 0 ? 'dir-chip is-on' : 'dir-chip'}
                onClick={() => setCtxOpen(v => !v)}
              >
                <Icon name="settings" size={13} />
                <span>约束{activeContextTags.length > 0 ? ` (${activeContextTags.length})` : ''}</span>
              </button>
              {activeContextTags.map(tag => <span key={tag} className="dir-ctxtag">{tag}</span>)}
              {QUICK_CHIPS.map(ch => (
                <button
                  key={ch.label}
                  type="button"
                  className="dir-chip"
                  disabled={sending}
                  onClick={() => ch.cmd ? void submit(ch.cmd) : (setInput(ch.fill || ''), setTimeout(() => textareaRef.current?.focus(), 20))}
                >
                  {ch.label}
                </button>
              ))}
            </div>
            {sending ? (
              <button type="button" className="dir-send is-stop" onClick={onStop} aria-label="停止推理">
                <Icon name="x" size={16} />
              </button>
            ) : (
              <button type="button" className="dir-send" disabled={!input.trim() && attachments.length === 0} onClick={() => void submit()} aria-label="发送消息">
                <Icon name="arrowUp" size={17} stroke={2.1} />
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  )
})

export function Director() {
  const { disabled: disabledPlugins, ready: pluginsReady } = usePluginState()
  const missionsEnabled = pluginsReady && !disabledPlugins.has('missions')
  const sessionsPoll = usePoll<{ status: any; items: SessionItem[]; pendingActions: PendingAct[] }>('api/director/sessions', 6000)
  const missionsPoll = usePoll<MissionListResponse>(missionsEnabled ? 'api/missions?limit=12' : null, 6000)
  const projectsPoll = usePoll<{ items: { id: string; name: string; status: string }[] }>('api/projects', 30000)
  const { board } = useLive()

  const [selectedId, setSelectedId] = useState<string>('')
  const [detailLimit, setDetailLimit] = useState(60)
  const [detail, setDetail] = useState<SessionDetailState | null>(null)
  const [detailErr, setDetailErr] = useState('')
  const [syncChannel, setSyncChannel] = useState(true)
  const [sending, setSending] = useState(false)
  const [streamEvents, setStreamEvents] = useState<DirectorProgressEvent[]>([])
  const [pendingTurn, setPendingTurn] = useState<PendingTurn | null>(null)
  const [draftSeed, setDraftSeed] = useState<{ id: number; text: string } | null>(null)
  const [focusNonce, setFocusNonce] = useState(0)

  // 面板与抽屉开关
  const [showProgress, setShowProgress] = useState(true)
  const [mobileProgressOpen, setMobileProgressOpen] = useState(false)
  const [sessionsOpen, setSessionsOpen] = useState(false)
  const [newChatOpen, setNewChatOpen] = useState(false)
  const [newChatChannel, setNewChatChannel] = useState<'web' | 'feishu' | 'qq'>('web')
  const [newChatTitle, setNewChatTitle] = useState('')
  const [feishuTarget, setFeishuTarget] = useState('')
  const [feishuReset, setFeishuReset] = useState(false)

  // 更多操作与滚动状态
  const [chatMenuOpen, setChatMenuOpen] = useState(false)
  const [showJumpBottom, setShowJumpBottom] = useState(false)
  const [msgSearchOpen, setMsgSearchOpen] = useState(false)
  const [msgSearch, setMsgSearch] = useState('')
  const [templatesOpen, setTemplatesOpen] = useState(false)
  const [customTemplates, setCustomTemplates] = useState<PromptTemplate[]>(loadCustomTemplates)
  const [newTplTitle, setNewTplTitle] = useState('')
  const [newTplPrompt, setNewTplPrompt] = useState('')
  const modelsPoll = usePoll<{ default?: string; items?: Array<{ ref: string; providerName?: string; label?: string }> }>('api/models', 60000)

  // 从 Ctrl+K 全局搜索跳转指定总控会话
  useEffect(() => {
    const applyPending = (sid?: string) => {
      if (!sid) return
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
  const detailAbortRef = useRef<AbortController | null>(null)
  const detailSigRef = useRef('')
  const detailLimitRef = useRef(60)
  const sendingRef = useRef(false)
  const streamTextRef = useRef('')
  const streamRafRef = useRef<number | null>(null)
  const stickToBottomRef = useRef(true)
  const lastSessionScrolledRef = useRef('')
  const lastMsgIdRef = useRef(0)
  const seedSeqRef = useRef(0)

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
  const items = useMemo(
    () => (removedSessionIds.length > 0 ? rawItems.filter(s => !removedSessionIds.includes(s.id)) : rawItems),
    [rawItems, removedSessionIds],
  )
  const feishuSessions = useMemo(() => items.filter(s => s.channel === 'feishu'), [items])
  const qqSessions = useMemo(() => items.filter(s => s.channel === 'qq'), [items])
  const st = sessionsPoll.d?.status
  const globalPending = sessionsPoll.d?.pendingActions ?? []
  const missions = missionsEnabled ? (missionsPoll.d?.items ?? []) : []
  const readyProjects = useMemo(
    () => (projectsPoll.d?.items ?? []).filter(p => p.status === 'ready').map(p => ({ id: p.id, name: p.name })),
    [projectsPoll.d],
  )

  const openTickets = board?.open ?? []
  const needCount = openTickets.filter(t => t.needsPerson).length
  const runningSteps = board?.runningSteps ?? []
  const runningCount = runningSteps.length
  const slotsMax = board?.slots.max ?? 0
  const todayUsd = board?.usage.todayUsd ?? 0
  const waitingApprovals = missions.reduce((sum, m) => sum + m.nodes.filter(n => n.status === 'waiting_approval').length, 0)
  const progressAlertCount = needCount + waitingApprovals

  // 同步外部「新开对话」事件（来自左轨 / 抽屉 / ⌘K，兼容冷启动懒加载 sessionStorage 兜底）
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
    if (selectedId && items.length > 0 && !items.some(s => s.id === selectedId)) {
      const next = items.find(s => s.channel === 'web') ?? items[0]!
      setDetailLimit(60)
      detailLimitRef.current = 60
      detailSigRef.current = ''
      setSelectedId(next.id)
      return
    }
    if (selectedId && sessionsPoll.d && items.length === 0) {
      detailSigRef.current = ''
      setSelectedId('')
      setDetail(null)
      return
    }
    if (!selectedId && items.length > 0) {
      const preferred = items.find(s => s.channel === 'web') ?? items.find(s => s.channel === 'feishu') ?? items[0]!
      setSelectedId(preferred.id)
    }
  }, [items, selectedId, sessionsPoll.d])

  useEffect(() => {
    if (pickedSessions.length === 0) return
    const valid = new Set(items.map(s => s.id))
    const next = pickedSessions.filter(id => valid.has(id))
    if (next.length !== pickedSessions.length) setPickedSessions(next)
  }, [items, pickedSessions])

  useEffect(() => {
    setManageMsgs(false)
    setPickedMsgIds([])
  }, [selectedId])

  const loadDetail = useCallback(async (sid: string, limit = detailLimitRef.current, force = false) => {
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
      const res = await get<SessionDetailState>(`api/director/sessions/${encodeURIComponent(sid)}?limit=${limit}`, ctl.signal)
      if (ctl.signal.aborted) return
      const nextSig = detailSignature(res, limit)
      if (force || nextSig !== detailSigRef.current) {
        detailSigRef.current = nextSig
        setDetail(res)
      }
      setDetailErr(prev => (prev ? '' : prev))
    } catch (e: any) {
      if (e?.name === 'AbortError' || ctl.signal.aborted) return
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
    void loadDetail(selectedId, detailLimit, false)
    const intervalMs = detail?.busy && !sending ? 3000 : 8000
    const t = setInterval(() => {
      if (!document.hidden && !sendingRef.current) {
        void loadDetail(selectedId, detailLimitRef.current, false)
      }
    }, intervalMs)
    return () => {
      clearInterval(t)
      detailAbortRef.current?.abort()
      if (detailAbortRef.current) detailAbortRef.current = null
    }
  }, [selectedId, detailLimit, detail?.busy, sending, loadDetail])

  useEffect(() => () => {
    abortRef.current?.abort()
    detailAbortRef.current?.abort()
    if (streamRafRef.current !== null) cancelAnimationFrame(streamRafRef.current)
  }, [])

  // 承接其他页转交的总控指令
  useEffect(() => {
    try {
      const handoff = sessionStorage.getItem('sa-director-handoff')
      if (handoff && handoff.trim()) {
        sessionStorage.removeItem('sa-director-handoff')
        setDraftSeed({ id: ++seedSeqRef.current, text: handoff })
      }
    } catch { /* ignore */ }
  }, [])

  const activeSession = detail?.session ?? items.find(s => s.id === selectedId)
  const messages = detail?.messages ?? []
  const visibleMessages = useMemo(() => messages.filter(m => m.role !== 'tool'), [messages])
  const lastMsgId = visibleMessages.length > 0 ? visibleMessages[visibleMessages.length - 1]!.id : 0
  const detailSessionId = detail?.session?.id ?? ''

  useEffect(() => {
    setChatMenuOpen(false)
    lastSessionScrolledRef.current = ''
    lastMsgIdRef.current = 0
    stickToBottomRef.current = true
    setShowJumpBottom(false)
  }, [selectedId])

  useLayoutEffect(() => {
    if (!detailSessionId && !sending && !pendingTurn) return
    const isInitial = detailSessionId !== '' && lastSessionScrolledRef.current !== detailSessionId && visibleMessages.length > 0
    const hasNew = lastMsgId > lastMsgIdRef.current

    if (isInitial) {
      lastSessionScrolledRef.current = detailSessionId
      lastMsgIdRef.current = lastMsgId
      scrollToBottom('auto')
      const raf = requestAnimationFrame(() => scrollToBottom('auto'))
      return () => cancelAnimationFrame(raf)
    }

    if (hasNew || sending || pendingTurn) {
      lastMsgIdRef.current = lastMsgId
      if (stickToBottomRef.current || sending || pendingTurn) {
        const raf = requestAnimationFrame(() => scrollToBottom(sending || pendingTurn ? 'auto' : 'smooth'))
        return () => cancelAnimationFrame(raf)
      }
    }
  }, [detailSessionId, visibleMessages.length, lastMsgId, sending, streamEvents.length, pendingTurn])

  useEffect(() => {
    const vv = window.visualViewport
    if (!vv) return
    const onResize = () => {
      if (stickToBottomRef.current) scrollToBottom('auto')
    }
    vv.addEventListener('resize', onResize)
    return () => vv.removeEventListener('resize', onResize)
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
        detailSigRef.current = ''
        setSelectedId(res.session.id)
        if (newChatChannel === 'feishu' || newChatChannel === 'qq') setSyncChannel(true)
        await loadDetail(res.session.id, 60, true)
      }
      setNewChatOpen(false)
      setSessionsOpen(false)
      sessionsPoll.reload()
      setFocusNonce(n => n + 1)
    }, newChatChannel === 'feishu'
      ? '已开启飞书总控对话（回复将自动同步飞书）'
      : newChatChannel === 'qq'
        ? '已开启 QQ 总控对话（回复将自动同步推送至 QQ）'
        : '已开启全新网页对话')
  }

  const stopSending = useCallback(() => {
    const sid = selectedId || activeSession?.id
    abortRef.current?.abort()
    abortRef.current = null
    if (streamRafRef.current !== null) {
      cancelAnimationFrame(streamRafRef.current)
      streamRafRef.current = null
    }
    sendingRef.current = false
    setSending(false)
    setStreamEvents([])
    setPendingTurn(null)
    if (sid) {
      void post(`api/director/sessions/${encodeURIComponent(sid)}/abort`, {}).catch(() => undefined)
      setTimeout(() => { void loadDetail(sid, detailLimitRef.current, true) }, 400)
    }
    toast('已发送中止信号')
  }, [selectedId, activeSession?.id, loadDetail])

  const abortRemoteBusy = useCallback(async () => {
    const sid = selectedId || activeSession?.id
    if (!sid) return
    await run(async () => {
      await post(`api/director/sessions/${encodeURIComponent(sid)}/abort`, {})
      await loadDetail(sid, detailLimitRef.current, true)
      sessionsPoll.reload()
    }, '已中止后台进行中的推理')
  }, [selectedId, activeSession?.id, run, loadDetail, sessionsPoll.reload])

  const sendMessage = useCallback(async (text: string, attachments?: DirectorAttachmentDraft[]): Promise<boolean> => {
    const clean = text.trim()
    const cleanAtts = (attachments ?? []).slice(0, 6)
    if ((!clean && cleanAtts.length === 0) || sendingRef.current) return false
    detailAbortRef.current?.abort()
    detailAbortRef.current = null
    sendingRef.current = true
    setSending(true)
    setStreamEvents([])
    streamTextRef.current = ''
    if (streamRafRef.current !== null) {
      cancelAnimationFrame(streamRafRef.current)
      streamRafRef.current = null
    }
    const optimisticLabel = cleanAtts.length > 0
      ? `${clean || '请分析附带的文件/图片。'}\n\n[附件 ${cleanAtts.length} 个：${cleanAtts.map(a => a.name).join('、')}]`
      : clean
    setPendingTurn({ userText: optimisticLabel, createdAt: new Date().toISOString(), streamText: '' })
    setChatMenuOpen(false)
    setMobileProgressOpen(false)
    stickToBottomRef.current = true
    requestAnimationFrame(() => scrollToBottom('auto'))

    const targetChannel = activeSession?.channel ?? 'web'
    const targetUserId = activeSession?.userId ?? 'console'
    const imChannel = targetChannel === 'wechat' || targetChannel === 'feishu' || targetChannel === 'qq'
    const payload = {
      text: clean,
      channel: targetChannel,
      userId: targetUserId,
      deliverToWechat: imChannel ? syncChannel : false,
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
    const fallbackSid = selectedId || activeSession?.id || ''

    const processChunk = (chunk: string): any => {
      const dataLine = chunk.split(/\r?\n/).find(l => l.startsWith('data:'))
      if (!dataLine) return undefined
      let ev: DirectorProgressEvent
      try {
        ev = JSON.parse(dataLine.slice(5).trim()) as DirectorProgressEvent
      } catch {
        return undefined
      }
      if (ev.type === 'done') return ev.result
      if (ev.type === 'error') throw new Error(ev.message)
      if (ev.type === 'text_delta') {
        streamTextRef.current += ev.delta
        if (streamRafRef.current === null) {
          streamRafRef.current = requestAnimationFrame(() => {
            streamRafRef.current = null
            const nextText = streamTextRef.current
            setPendingTurn(prev => (prev ? { ...prev, streamText: nextText } : prev))
          })
        }
        return undefined
      }
      if (ev.type === 'thinking' && streamTextRef.current) {
        streamTextRef.current = ''
        if (streamRafRef.current !== null) {
          cancelAnimationFrame(streamRafRef.current)
          streamRafRef.current = null
        }
        setPendingTurn(prev => (prev && prev.streamText ? { ...prev, streamText: '' } : prev))
      }
      setStreamEvents(prev => [...prev.slice(-14), ev])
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

      if (usedSse && !finalResult && !ctl.signal.aborted) {
        if (fallbackSid) await loadDetail(fallbackSid, detailLimitRef.current, true)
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
        setPendingTurn(prev => (prev ? { ...prev, streamText: replyText, doneReply: replyText } : prev))
      }

      if (imChannel && syncChannel && finalResult) {
        const label = CHANNEL_LABEL[targetChannel] || targetChannel
        if (finalResult.wechatDelivered === true) toast(`回复已同步推送到${label}`)
        else if (finalResult.wechatDelivered === false) toast(`回复已生成，但推送${label}失败：${finalResult.wechatError || '未知错误'}`, true)
      }
      if (finalResult?.sessionId) {
        const sid = String(finalResult.sessionId)
        await loadDetail(sid, detailLimitRef.current, true)
        setSelectedId(sid)
      }
      sessionsPoll.reload()
      missionsPoll.reload()
      requestAnimationFrame(() => scrollToBottom('auto'))
      return true
    } catch (e: any) {
      if (e?.name === 'AbortError') return true
      if (e?.code === 'SSE_IDLE_TIMEOUT') {
        ctl.abort()
        if (fallbackSid) await loadDetail(fallbackSid, detailLimitRef.current, true)
        sessionsPoll.reload()
        toast(e.message, true)
        return false
      }
      toast(e?.message || '发送失败', true)
      if (fallbackSid) void loadDetail(fallbackSid, detailLimitRef.current, true)
      return false
    } finally {
      if (abortRef.current === ctl) abortRef.current = null
      if (streamRafRef.current !== null) {
        cancelAnimationFrame(streamRafRef.current)
        streamRafRef.current = null
      }
      sendingRef.current = false
      setSending(false)
      setStreamEvents([])
      setPendingTurn(null)
    }
  }, [activeSession?.channel, activeSession?.userId, activeSession?.id, selectedId, syncChannel, loadDetail, sessionsPoll.reload, missionsPoll.reload])

  const pickSession = (id: string) => {
    if (id !== selectedId) {
      setDetailLimit(60)
      detailLimitRef.current = 60
      detailSigRef.current = ''
      setDetailErr('')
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

  const resetCurrent = async () => {
    if (!selectedId) return
    if (!await confirmAction('清空当前会话的短期记忆？历史审计记录会保留，仅重新开始对话上下文。', { title: '清空上下文', okLabel: '确认清空' })) return
    await run(() => post(`api/director/sessions/${encodeURIComponent(selectedId)}/reset`, {}), '已清空当前对话上下文', () => {
      detailSigRef.current = ''
      void loadDetail(selectedId, detailLimitRef.current, true)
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
    if (!await confirmAction(`永久删除已选中的 ${count} 个总控对话及其全部历史消息？此操作不可撤销。`, { title: '批量删除对话', okLabel: `删除 ${count} 个`, danger: true })) return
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

  const deleteCurrentSession = async () => {
    if (!selectedId) return
    const title = activeSession?.title || activeSession?.userId || selectedId
    if (!await confirmAction(`永久删除对话「${title}」及其全部消息记录？此操作不可撤销。`, { title: '删除对话', okLabel: '永久删除', danger: true })) return
    const targetId = selectedId
    await run(() => del(`api/director/sessions/${encodeURIComponent(targetId)}`), '已删除当前对话', () => {
      setRemovedSessionIds(prev => [...new Set([...prev, targetId])])
      detailSigRef.current = ''
      setSelectedId('')
      setDetail(null)
      setPickedSessions(prev => prev.filter(x => x !== targetId))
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
      void loadDetail(targetSessionId, detailLimitRef.current, true)
      sessionsPoll.reload()
    })
  }

  const decideAction = (id: string, decision: 'approve' | 'reject') => run(async () => {
    const r = await post(`api/director/actions/${encodeURIComponent(id)}/decide`, { decision })
    const summaryLine = typeof r?.message === 'string' && r.message.trim()
      ? r.message.trim().split(/\r?\n/)[0]!.slice(0, 120)
      : (decision === 'approve' ? '已批准执行' : '已拒绝')
    toast(summaryLine, !r?.ok)
  }, undefined, () => {
    sessionsPoll.reload()
    if (selectedId) void loadDetail(selectedId, detailLimitRef.current, true)
  })

  const cancelFollowup = (id: string) => run(async () => {
    await post(`api/director/followups/${encodeURIComponent(id)}/cancel`, {})
    toast(`已取消自动续接 #${id}`)
  }, undefined, () => {
    sessionsPoll.reload()
    if (selectedId) void loadDetail(selectedId, detailLimitRef.current, true)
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

  const pendingFollowups = (detail?.followups ?? []).filter(f => f.status === 'pending' || f.status === 'running')
  const firstRunning = runningSteps[0]
  const firstRunningTitle = firstRunning ? (openTickets.find(t => t.id === firstRunning.id)?.title || '') : ''
  const sessionModelOverride = typeof (detail?.session?.preferences?.modelOverride ?? activeSession?.preferences?.modelOverride) === 'string'
    ? String(detail?.session?.preferences?.modelOverride ?? activeSession?.preferences?.modelOverride)
    : ''
  const filteredMessages = useMemo(() => {
    const q = msgSearch.trim().toLowerCase()
    if (!q) return visibleMessages
    return visibleMessages.filter(m => m.content.toLowerCase().includes(q))
  }, [visibleMessages, msgSearch])

  const changeSessionModel = (nextModel: string) => {
    const sid = selectedId || activeSession?.id
    if (!sid) return
    void run(async () => {
      await put(`api/director/sessions/${encodeURIComponent(sid)}/model`, { model: nextModel || null })
      toast(nextModel ? `当前会话已切换至 ${nextModel}` : '当前会话已恢复使用全局默认总控模型')
      await loadDetail(sid, detailLimitRef.current, true)
      sessionsPoll.reload()
    })
  }

  const exportMarkdown = () => {
    const title = activeSession?.title || activeSession?.userId || 'director-chat'
    const lines = [
      `# ${title}`,
      '',
      `> 导出时间：${new Date().toLocaleString('zh-CN')} · 共 ${visibleMessages.length} 条记录`,
      '',
    ]
    for (const m of visibleMessages) {
      const who = m.role === 'user' ? '我' : m.role === 'assistant' ? '总控助手' : '平台事件'
      lines.push(`## ${who} (${new Date(m.createdAt).toLocaleString('zh-CN')})`, '', m.content, '')
    }
    const blob = new Blob([lines.join('\n')], { type: 'text/markdown;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `${title.replace(/[^\w一-龥-]+/g, '_').slice(0, 48) || 'director-chat'}.md`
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

    {/* 左侧宽幅主舞台：总控对话画布 */}
    <section className="dir-stage" aria-label="总控助手对话">
      {/* 轻盈顶栏 */}
      <header className="dir-bar">
        <div className="dir-bar__left">
          <button
            type="button"
            className="dir-sessbtn"
            onClick={() => setSessionsOpen(true)}
            title="切换或管理历史对话"
          >
            <span className="dir-chan">{CHANNEL_LABEL[activeSession?.channel || 'web'] || '网页'}</span>
            <b>{activeSession ? (activeSession.title || activeSession.userId) : '新网页对话'}</b>
            <Icon name="chevronDown" size={14} />
          </button>
          {st && (() => {
            const cu = detail?.contextUsage
            const ctxPct = cu ? cu.usedPercent : 0
            const ctxTone = ctxPct >= 92 ? 'bad' : ctxPct >= 75 ? 'warn' : 'ok'
            const ctxTip = cu
              ? `当前对话上下文已用 ${cu.usedTokens.toLocaleString()} / ${cu.effectiveContextTokens.toLocaleString()} tokens（${cu.usedPercent}%）\n• 系统提示词：~${cu.systemTokens.toLocaleString()} tokens\n• 活跃对话历史：~${cu.historyTokens.toLocaleString()} tokens（${cu.activeMessageCount} 条，${Math.round(cu.activeBytes / 1024)} KB）${cu.lastPromptTokens ? `\n• 上次网关实测输入：${cu.lastPromptTokens.toLocaleString()} tokens` : ''}\n• 自动压缩阈值：${cu.compactTriggerTokens.toLocaleString()} tokens（模型窗口 ${cu.modelContextWindow.toLocaleString()}）`
              : `有效上下文 ${(st.effectiveContextTokens ?? 0).toLocaleString()} / 模型上限 ${(st.modelContextWindow ?? 0).toLocaleString()} tokens（${st.contextWindowPercent ?? 80}%），单步最大输出 ${(st.effectiveOutputTokens ?? 0).toLocaleString()} tokens`
            return (
              <span className="dir-bar__meta only-desktop mono">
                {st.model || '未配置模型'}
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
            <span>新对话</span>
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
          {detail?.contextUsage && (
            <div className="dir-ctx only-mobile mono" data-tone={detail.contextUsage.usedPercent >= 92 ? 'bad' : detail.contextUsage.usedPercent >= 75 ? 'warn' : 'ok'}>
              <span>已用上下文 {fmtTok(detail.contextUsage.usedTokens)} / {fmtTok(detail.contextUsage.effectiveContextTokens)} ({detail.contextUsage.usedPercent}%) · {detail.contextUsage.activeMessageCount} 条</span>
              <i className="dir-ctx__bar" aria-hidden="true"><b style={{ width: `${Math.min(100, detail.contextUsage.usedPercent)}%` }} /></i>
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
          <button type="button" className="ghost small" onClick={() => { setChatMenuOpen(false); setSessionsOpen(true) }}>
            历史会话 ({items.length})
          </button>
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
            <button type="button" className="ghost small" disabled={busy || sending} onClick={() => { setChatMenuOpen(false); void resetCurrent() }}>
              清空上下文
            </button>
          )}
          {activeSession && (
            <button type="button" className="ghost small danger" disabled={busy || sending} onClick={() => { setChatMenuOpen(false); void deleteCurrentSession() }}>
              删除当前会话
            </button>
          )}
          <a className="ghost small" href="#/settings/director" onClick={() => setChatMenuOpen(false)}>总控设置</a>
        </div>
      )}

      {/* 刷新/重连后检测到后台仍有进行中推理时提示 */}
      {!sending && detail?.busy && (
        <div className="dir-pendingwrap" role="status" aria-live="polite">
          <div className="dir-actcard">
            <div className="dir-actmain">
              <div className="dir-acthead">
                <span className="dir__pulse" aria-hidden="true" />
                <b>总控仍在后台处理消息中…</b>
              </div>
              <p>页面正在每 3 秒自动同步最新进展；如疑似卡住可直接点击右侧立即中止。</p>
            </div>
            <div className="dir-actbtns">
              <button type="button" className="danger small" disabled={busy} onClick={() => void abortRemoteBusy()}>立即中止</button>
            </div>
          </div>
        </div>
      )}

      {/* 高危二次确认横幅 */}
      {globalPending.length > 0 && (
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
              </div>
              <div className="dir-actbtns">
                <button type="button" className="primary small" disabled={busy} onClick={() => decideAction(act.id, 'approve')}>批准执行</button>
                <button type="button" className="danger small" disabled={busy} onClick={() => decideAction(act.id, 'reject')}>拒绝</button>
              </div>
            </div>
          ))}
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

            {detail?.hasMore && (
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

            {visibleMessages.length === 0 && !sending && !pendingTurn && (
              <div className="dir-hero">
                <div className="dir-hero__head">
                  <h1>有什么可以帮你？</h1>
                  <p className="meta">直接交代目标、查询进度或沉淀偏好。我会结合实时工位、项目代码与你的长期习惯自动推进。</p>
                </div>
                <div className="dir-starters">
                  {STARTER_CARDS.map(card => (
                    <button
                      key={card.title}
                      type="button"
                      className="dir-starter"
                      onClick={() => card.sendNow ? void sendMessage(card.prompt) : fillInput(card.prompt)}
                    >
                      <div className="dir-starter__top">
                        <b>{card.title}</b>
                        <span className="meta">{card.tag}</span>
                      </div>
                      <span className="meta">{card.desc}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}

            {filteredMessages.map(m => (
              <MessageItem
                key={m.id}
                m={m}
                toolResultMap={toolResultMap}
                manageMsgs={manageMsgs}
                picked={pickedMsgSet.has(m.id)}
                onTogglePick={toggleMsgPick}
                onCopy={copyText}
              />
            ))}

            {!sending && !pendingTurn && !manageMsgs && (() => {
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
                      onClick={() => { void sendMessage(c.text) }}
                    >
                      {c.label}
                    </button>
                  ))}
                </div>
              )
            })()}

            {pendingTurn && (
              <>
                <div className="dir-turn is-user">
                  <div className="dir-userbubble">{pendingTurn.userText}</div>
                  <span className="meta dir-turn__time">{pendingTurn.doneReply !== undefined ? '刚刚' : '发送中…'}</span>
                </div>
                {(sending || pendingTurn.doneReply !== undefined || pendingTurn.streamText) && (
                  <div className="dir-turn is-ai">
                    {(pendingTurn.doneReply !== undefined || pendingTurn.streamText) && (
                      <div className="dir-prose dir-stream__prose">
                        <Markdown text={pendingTurn.doneReply ?? pendingTurn.streamText} />
                        {sending && pendingTurn.doneReply === undefined && <span className="dir-stream__cursor" aria-hidden="true" />}
                      </div>
                    )}
                    {sending && pendingTurn.doneReply === undefined && (
                      <div className="dir-stream">
                        <div className="dir-stream__head">
                          <span className="dir__pulse" aria-hidden="true" />
                          <b>{pendingTurn.streamText ? '正在流式生成回复…' : '总控正在推理与调度…'}</b>
                          <button type="button" className="ghost small danger" onClick={stopSending}>停止</button>
                        </div>
                        {streamEvents.length > 0 && (
                          <ul className="dir-stream__list mono">
                            {streamEvents.map((ev, i) => (
                              <li key={i}>
                                {ev.type === 'start' && `已连接模型 ${ev.model || ''}`}
                                {ev.type === 'thinking' && `第 ${ev.step} 轮 · ${ev.message}`}
                                {ev.type === 'tool_start' && `调用 ${ev.name}${ev.action ? `(${ev.action})` : ''}…`}
                                {ev.type === 'tool_done' && `${ev.ok ? '✓' : '✗'} ${ev.name}${ev.action ? `(${ev.action})` : ''} (${ev.ms}ms) ${ev.summary}`}
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                    )}
                  </div>
                )}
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
        activeChannel={activeSession?.channel}
        readyProjects={readyProjects}
        draftSeed={draftSeed}
        focusNonce={focusNonce}
        onSend={sendMessage}
        onStop={stopSending}
        onOpenTemplates={() => setTemplatesOpen(true)}
      />
    </section>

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

    {/* 历史会话抽屉 Sheet */}
    {sessionsOpen && (
      <Sheet title={`对话列表 (${items.length})`} onClose={() => { setSessionsOpen(false); setManageSessions(false); setPickedSessions([]) }}>
        <div className="dir-sheethead">
          <button type="button" className="primary small" onClick={() => { setSessionsOpen(false); openNewChatModal() }}>
            <Icon name="new" size={14} />新开对话（网页 / 飞书）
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
          <Empty>还没有历史会话，点击上方「新开对话」即可开始。</Empty>
        ) : (
          <div className="dir-sesslist">
            {items.map(s => {
              const picked = pickedSessions.includes(s.id)
              const active = !manageSessions && s.id === selectedId
              return <button
                key={s.id}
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
                  {s.pendingActions > 0 && <span className="nb need">{s.pendingActions}</span>}
                </div>
                <span className="meta dir-sessrow__preview">{s.lastMessage || '（空会话）'}</span>
                <span className="meta">{s.messageCount} 条消息 · {ago(s.updatedAt)}</span>
              </button>
            })}
          </div>
        )}
      </Sheet>
    )}

    {/* 新开对话通道选择弹窗（网页对话 / 飞书对话） */}
    {newChatOpen && (
      <Sheet title="新开总控对话" onClose={() => setNewChatOpen(false)}>
        <div className="dir-newmodal">
          <div className="dir-chanpick" role="radiogroup" aria-label="选择对话通道">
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
                <span className="meta">绑定飞书会话，总控回复与任务战报实时同步推送至飞书</span>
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
        </div>
      </Sheet>
    )}
  </div>
}
