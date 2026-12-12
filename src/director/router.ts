/**
 * SA助手的「任务路由预分析」：主人说了一句新要求，到底该
 *   - 在某张旧工单上原地续做（`ticket_reply`，已结束的也会重新打开，Pi 续接原会话与工作区），
 *   - 分叉出新工单继承旧会话（`dispatch_ticket(fromTicketId)`，旧工作区已清理时用），
 *   - 还是直接新建工单，
 *   - 或者拿不准、需要先问主人？
 *
 * 这里的判断全部是代码级的、零 Token 的：用文本相似度、「刚才那个」之类的指代词、当前聚焦工单、本会话最近
 * 关联的工单、工单状态（运行中/已结束/工作区是否还在/Pi 会话是否还在）打分，给出结构化建议。结果以只读
 * 提示的形式注入 SA助手的系统提示词，也可以用 `platform_query(task_route)` 显式查询；最终执行仍由模型结合事实决定。
 *
 * 执行原则：低风险且有把握 → 直接执行并事后一句话汇报；拿不准、涉及高风险动作、只读状态询问、或要重开被主人手动停止
 * 的工单 → 不自动派单（需询问时在回复里带「续做 xxx」「新建任务」引号选项，QQ/飞书会自动变成可点击按钮）。
 */
import type { AdminHost, TicketDetailView, TicketSummaryView } from '../admin/host.ts'
import { listPiSessionFiles } from '../executor/pi-sessions.ts'

export type RoutingTicketState = 'running' | 'waiting_person' | 'ended' | 'stopped'

export interface RoutingTicket {
  id: string
  title: string
  status: 'open' | 'ended'
  /** 工单当前的执行状态（用于展示与决策）。 */
  state: RoutingTicketState
  updatedAt: string
  /** 创建这张工单时主人的原始需求（截断）。 */
  requestText: string
  workspaceExists: boolean
  hasSession: boolean
}

export type RoutingAction = 'continue' | 'fork' | 'new' | 'ask'

export interface RoutingCandidate {
  ticketId: string
  title: string
  state: RoutingTicketState
  /** 0~1，综合相关度。 */
  score: number
  reasons: string[]
  /** 如果选中它，该怎么做。 */
  action: 'continue' | 'fork' | 'new'
  workspaceExists: boolean
  hasSession: boolean
}

export interface RoutingAdvice {
  action: RoutingAction
  /** 建议续做/分叉的工单；`new`/`ask` 时可能没有。 */
  ticketId?: string
  /** 0~1，对 `action` 的把握程度。 */
  confidence: number
  /** 消息里是否出现「刚才那个/继续/再加」之类的承接指代。 */
  followUpCue: boolean
  /** 消息里是否出现「新建/另外/全新」之类的明确新开意图。 */
  newCue: boolean
  /** 消息里是否带有删除、部署、重启等高风险动作词。 */
  risk: boolean
  /** 低风险、非只读且有把握，可直接执行并事后汇报；否则不自动执行。 */
  autoExecute: boolean
  candidates: RoutingCandidate[]
  reason: string
  /** `ask` 时给主人的可点击选项（引号包裹，QQ/飞书自动变按钮）。 */
  askLine?: string
}

const FOLLOW_UP_CUE = /(刚才|刚刚|上一个|上个|之前(的|那|做的|说的)|那个(任务|工单|需求|功能|项目|页面|脚本|报告)?|这个(任务|工单)|继续|接着|在.{0,12}基础上|基础上|再(加|做|改|补|优化|调整|来)|追加|补充(一下|个|点)?|顺便|还有一点|返工|重做|重新做|改一下|修改一下|还是那个|同一个|上次|昨天|昨日|前天|续做|沿用)/
const NEW_CUE = /(新建|另外(一个|的)?|重新开(一个|个)|全新|新的任务|换一个|另起|单独(开|做|建|来)|不相关|无关)/
const RISK_CUE = /(删除|清空|清理|格式化|drop\s+table|rm\s+-rf|生产环境|线上|部署|发布|重启|覆盖|回滚|force|强制|转账|付款|密钥|密码|卸载)/i
const FOLLOW_UP_PREFIX_RE = /^(?:请|帮我|麻烦)?(?:继续|接着|续做|跟进)(?:做|处理|排查|看|弄|改)?(?:一下)?(?:昨天|昨日|前天|上次|之前|刚才|刚刚)?(?:那个|那张|的)?\s*/
const STOP_BIGRAMS = new Set([
  '一个', '这个', '那个', '可以', '需要', '帮我', '我要', '请你', '一下', '怎么', '什么', '现在', '然后', '但是', '如果',
  '因为', '所以', '已经', '还是', '继续', '接着', '续做', '之前', '刚才', '刚刚', '昨天', '昨日', '前天', '上次', '基础', '上面',
  '我们', '你们', '他们', '的话', '是不', '不是', '有没', '没有', '能不', '不能', '可不', '为什', '那些', '这些', '一些', '一点',
  '再加', '加个', '再做', '再改', '做个', '改一', '一改', '下吧', '麻烦', '谢谢', '好的', '就是', '这样', '那样', '任务', '工单',
])

/** 把文本切成「中文双字词 + 英文单词」集合，用来粗略度量两段话是不是在说同一件事。 */
export function tokenize(text: string): Set<string> {
  const tokens = new Set<string>()
  const lower = text.toLowerCase()
  for (const run of lower.match(/[一-鿿]+/g) ?? []) {
    for (let i = 0; i < run.length - 1; i++) {
      const bigram = run.slice(i, i + 2)
      if (!STOP_BIGRAMS.has(bigram)) tokens.add(bigram)
    }
  }
  for (const word of lower.match(/[a-z0-9][a-z0-9_.-]{2,}/g) ?? []) tokens.add(word)
  return tokens
}

function extractTopicTokens(text: string): Set<string> {
  const stripped = text.trim().replace(FOLLOW_UP_PREFIX_RE, '').trim()
  if (stripped && stripped !== text.trim()) {
    const topic = tokenize(stripped)
    if (topic.size > 0) return topic
  }
  return tokenize(text)
}

/** 请求里的词有多大比例出现在文档里（0~1）。 */
function coverage(request: Set<string>, doc: Set<string>): number {
  if (request.size === 0 || doc.size === 0) return 0
  let hit = 0
  for (const token of request) if (doc.has(token)) hit += 1
  return hit / request.size
}

const shortId = (id: string): string => (id.length > 12 ? id.slice(0, 8) : id)

function escapeRegex(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** 提取消息中可能显式点名的工单编号或十六进制前缀（支持 T17、tk_xxx 及 6~32 位 hex）。 */
function extractExplicitTicketTokens(text: string): string[] {
  const out = new Set<string>()
  for (const m of text.matchAll(/(?:^|[^A-Za-z0-9_-])(T\d{1,8}|[A-Za-z]{1,4}_[A-Za-z0-9_-]{1,32}|[0-9a-fA-F]{6,32})(?=$|[^A-Za-z0-9_-])/g)) {
    if (m[1]) out.add(m[1])
  }
  return [...out]
}

/** 消息里是否明确点名了某张工单（完整编号、T17 类短编号，或至少 6 位的十六进制前缀）。 */
function mentionsTicket(text: string, id: string): boolean {
  if (!id) return false
  if (id.length >= 4 && text.includes(id)) return true
  if (/^(?:T\d+|[A-Za-z]{1,4}_[A-Za-z0-9_-]+)$/.test(id)) {
    const boundaryRe = new RegExp(`(?:^|[^A-Za-z0-9_-])${escapeRegex(id)}(?=$|[^A-Za-z0-9_-])`, 'i')
    if (boundaryRe.test(text)) return true
  }
  const lower = text.toLowerCase()
  for (const token of lower.match(/[0-9a-f]{6,32}/g) ?? []) {
    if (id.toLowerCase().startsWith(token)) return true
  }
  return false
}

function describeState(ticket: RoutingTicket): string {
  switch (ticket.state) {
    case 'running': return '运行中'
    case 'waiting_person': return '等主人回复'
    case 'stopped': return '已被手动停止'
    case 'ended': return ticket.workspaceExists ? '已结束（工作区还在）' : '已结束（工作区已清理）'
  }
}

/** 选中某张工单后该怎么做，由它的状态决定。 */
function actionFor(ticket: RoutingTicket): RoutingCandidate['action'] {
  if (ticket.status === 'open') return 'continue'
  if (ticket.workspaceExists) return 'continue'
  return ticket.hasSession ? 'fork' : 'new'
}

export interface RoutingInput {
  text: string
  tickets: readonly RoutingTicket[]
  focusTicketId?: string
  /** 本会话最近关联的工单，最新的在前。 */
  linkedTicketIds?: readonly string[]
  /** 当前请求是否为只读状态/发版条件查询（只读恢复上下文，不授权自动执行）。 */
  readOnly?: boolean
  now: Date
}

export function adviseTaskRouting(input: RoutingInput): RoutingAdvice {
  const text = input.text.trim()
  const followUpCue = FOLLOW_UP_CUE.test(text)
  const newCue = NEW_CUE.test(text)
  const risk = RISK_CUE.test(text)
  const readOnly = input.readOnly === true
  const request = extractTopicTokens(text)
  const linked = [...(input.linkedTicketIds ?? [])]

  const scored: RoutingCandidate[] = input.tickets.map(ticket => {
    const reasons: string[] = []
    let score = 0
    if (mentionsTicket(text, ticket.id)) {
      reasons.push('你明确提到了这张工单的编号')
      score = 1
    } else {
      const sim = coverage(request, tokenize(`${ticket.title}\n${ticket.requestText}`))
      score += 0.6 * Math.min(1, sim * 2.5)
      if (sim >= 0.2) reasons.push(`内容相关度 ${Math.round(Math.min(1, sim * 2.5) * 100)}%`)
      const linkedRank = linked.indexOf(ticket.id)
      if (input.focusTicketId === ticket.id) {
        score += followUpCue ? 0.5 : 0.15
        reasons.push(followUpCue ? '是你刚才在聊的聚焦工单，且这句话带承接语气' : '是当前聚焦工单')
      } else if (linkedRank === 0) {
        score += followUpCue ? 0.25 : 0.1
        reasons.push('是本会话最近关联的工单')
      } else if (linkedRank > 0 && linkedRank < 3) {
        score += followUpCue ? 0.12 : 0.05
        reasons.push('本会话里提过这张工单')
      }
      const ageMs = input.now.getTime() - Date.parse(ticket.updatedAt)
      if (Number.isFinite(ageMs)) {
        if (ageMs < 2 * 3600_000) { score += 0.1; reasons.push('2 小时内有动静') }
        else if (ageMs < 24 * 3600_000) { score += 0.05; reasons.push('24 小时内有动静') }
      }
      if (followUpCue && sim > 0) score += 0.05
      if (newCue) score *= 0.5
    }
    return {
      ticketId: ticket.id,
      title: ticket.title,
      state: ticket.state,
      score: Math.min(1, Math.round(score * 100) / 100),
      reasons,
      action: actionFor(ticket),
      workspaceExists: ticket.workspaceExists,
      hasSession: ticket.hasSession,
    }
  }).sort((a, b) => b.score - a.score)

  const byId = new Map(input.tickets.map(t => [t.id, t]))
  const top = scored[0]
  const second = scored[1]
  const shown = scored.filter(c => c.score >= 0.2).slice(0, 3)
  const base = { followUpCue, newCue, risk, candidates: shown }

  const askBetween = (cands: RoutingCandidate[], why: string): RoutingAdvice => {
    const options: string[] = []
    for (const c of cands.slice(0, 2)) options.push(`${c.action === 'fork' ? '分叉' : '续做'} ${shortId(c.ticketId)}`)
    options.push('新建任务')
    return {
      ...base,
      action: 'ask',
      confidence: top ? top.score : 0,
      autoExecute: false,
      reason: why,
      askLine: `请回复${options.map(o => `「${o}」`).join('或')}`,
      ...(top ? { ticketId: top.ticketId } : {}),
    }
  }

  // 没有任何像样的候选：带承接语气但找不到对象 → 问；否则当作全新任务。
  if (!top || top.score < 0.35) {
    if (followUpCue && !newCue && scored.length > 0) {
      const recent = [...scored].sort((a, b) => (byId.get(b.ticketId)?.updatedAt ?? '').localeCompare(byId.get(a.ticketId)?.updatedAt ?? ''))
      return askBetween(recent.slice(0, 2), '消息带有「接着/之前那个」的承接语气，但没有哪张旧工单足够匹配，不确定指的是哪一张')
    }
    return {
      ...base,
      candidates: [],
      action: 'new',
      confidence: top ? Math.min(0.9, 1 - top.score) : 0.9,
      autoExecute: !risk && !readOnly,
      reason: readOnly
        ? '当前为只读状态查询，不自动新建或派发工单'
        : risk
          ? '没有相关旧工单，按新任务处理；但内容涉及高风险动作，先向主人确认方案'
          : '没有明显相关的旧工单，按全新任务处理',
    }
  }

  const margin = top.score - (second?.score ?? 0)
  const confident = top.score >= 0.6 && margin >= 0.15
  if (!confident) {
    const near = scored.filter(c => top.score - c.score <= 0.15 && c.score >= 0.35)
    return askBetween(near.length > 0 ? near : [top], near.length > 1
      ? '有多张旧工单都可能是主人指的，不好擅自选择'
      : '找到了可能相关的旧工单，但把握不够，需要主人确认是续做还是新建')
  }

  const ticket = byId.get(top.ticketId)!
  // 主人手动停掉的工单：重开它违背当时的意图，必须先问。
  if (ticket.state === 'stopped') {
    return {
      ...askBetween([top], `最相关的工单 ${shortId(top.ticketId)} 曾被主人手动停止，重新打开前需要确认`),
      confidence: top.score,
    }
  }
  const action = top.action
  const why = action === 'continue'
    ? (ticket.status === 'open' ? '最相关的工单还在进行中，新要求直接交给它' : '最相关的工单已结束但工作区还在，原地重新打开续做（Pi 续接原会话与工作区）')
    : action === 'fork'
      ? '最相关的工单工作区已清理，但 Pi 会话还在：分叉出新工单继承它的会话历史'
      : '最相关的工单工作区和会话都已清理，无法续接，按新任务处理并在需求里引用它的结论'
  return {
    ...base,
    action,
    ticketId: top.ticketId,
    confidence: top.score,
    autoExecute: !risk && !readOnly,
    reason: readOnly
      ? `${why}；当前为只读查询，仅恢复上下文供核对，不自动执行`
      : risk
        ? `${why}；但内容涉及高风险动作，先向主人确认方案再执行`
        : why,
  }
}

/** 渲染成注入系统提示词的中文段落。 */
export function formatRoutingAdvice(advice: RoutingAdvice, tickets: readonly RoutingTicket[]): string {
  const byId = new Map(tickets.map(t => [t.id, t]))
  const lines: string[] = [
    '以下是代码对主人这句话做的「新任务 vs 续做旧工单」预分析（只在主人是在**提需求/要做事**时参考；纯查询、闲聊请忽略；事实以工具查询为准）：',
  ]
  if (advice.candidates.length > 0) {
    lines.push('相关旧工单（按相关度）：')
    advice.candidates.forEach((c, i) => {
      const ticket = byId.get(c.ticketId)
      const act = c.action === 'continue' ? '原地续做' : c.action === 'fork' ? '分叉承接' : '新建引用'
      lines.push(`  ${i + 1}. ${c.ticketId}「${c.title.slice(0, 30)}」[${ticket ? describeState(ticket) : c.state}] 相关度 ${Math.round(c.score * 100)}%（${c.reasons.join('；') || '弱相关'}）→ ${act}`)
    })
  }
  const label = advice.action === 'continue' ? '原地续做旧工单（ticket_manage → ticket_reply）'
    : advice.action === 'fork' ? '分叉承接旧工单（dispatch_ticket 填 fromTicketId）'
      : advice.action === 'new' ? '新建工单（dispatch_ticket）'
        : '拿不准，先问主人'
  lines.push(`系统建议：${label}${advice.ticketId && advice.action !== 'new' && advice.action !== 'ask' ? `，目标工单 ${advice.ticketId}` : ''}（把握 ${Math.round(advice.confidence * 100)}%）。理由：${advice.reason}。`)
  if (advice.action === 'ask') {
    lines.push(`执行方式：**不要擅自执行**。用一条简短消息说清候选和你的倾向，并在末尾原样附上：${advice.askLine}（系统会把引号里的选项变成可点击按钮；主人回复后按其选择执行，回复里的 8 位编号对应上面候选的完整编号）。`)
  } else if (advice.autoExecute) {
    lines.push('执行方式：低风险且有把握，**直接执行**，执行后用一句话告诉主人你选了续做/分叉/新建以及原因，主人觉得不对再纠正。')
  } else if (advice.risk) {
    lines.push('执行方式：涉及高风险动作，先用一条简短消息说明你打算怎么做并请主人确认，再动手。')
  } else {
    lines.push('执行方式：当前为只读状态查询，仅参考相关工单上下文回答问题，**不要自动派单、续做或执行变更动作**。')
  }
  return lines.join('\n')
}

/** 路由所需的最小宿主能力（便于测试与解耦）。 */
export type RoutingHost = Pick<AdminHost, 'listTickets' | 'ticket'> & Partial<Pick<AdminHost, 'piConfigDir'>>

function stateOf(summary: TicketSummaryView): RoutingTicketState {
  if (summary.status === 'ended') return summary.outcome === 'stopped' ? 'stopped' : 'ended'
  return summary.needsPerson ? 'waiting_person' : 'running'
}

export interface CollectRoutingTicketsOptions {
  host: RoutingHost
  text: string
  focusTicketId?: string
  linkedTicketIds?: readonly string[]
  projectId?: string
  resolveTicketProjectId?: (ticketId: string) => string | undefined
  now: Date
  limit?: number
}

/**
 * 从宿主取候选工单并补全判断所需的细节：
 * 1. 显式点名 ID、当前聚焦工单、最近关联工单先按 ID 独立读取并校验，不因跌出最近 60 条窗口而丢失；
 * 2. 若首页 60 条内无可靠命中且总工单数 > 60，按需向后分页扫描标题摘要找回跨天任务；
 * 3. 若显式指定了 `projectId`，严格过滤归属其他项目的工单，只在当前可见项目范围内排序。
 */
export function collectRoutingTickets(opts: CollectRoutingTicketsOptions): RoutingTicket[] {
  const activeProjectId = opts.projectId?.trim() || undefined
  const linked = opts.linkedTicketIds ?? []
  const explicitTokens = extractExplicitTicketTokens(opts.text)
  const request = extractTopicTokens(opts.text)

  const detailCache = new Map<string, TicketDetailView | null>()
  const getDetail = (id: string): TicketDetailView | undefined => {
    if (detailCache.has(id)) return detailCache.get(id) ?? undefined
    try {
      const d = opts.host.ticket(id)
      detailCache.set(id, d ?? null)
      return d
    } catch {
      detailCache.set(id, null)
      return undefined
    }
  }

  const isProjectVisible = (ticketId: string, detail?: TicketDetailView): boolean => {
    if (!activeProjectId) return true
    const detailProjId = (detail as { project?: { id?: string } } | undefined)?.project?.id
    const resolvedProj = detailProjId ?? opts.resolveTicketProjectId?.(ticketId)
    if (resolvedProj && resolvedProj !== activeProjectId) return false
    return true
  }

  const firstPage = opts.host.listTickets({ status: 'all', limit: 60, offset: 0 })
  const summaryMap = new Map<string, TicketSummaryView>()
  for (const item of firstPage.items) {
    summaryMap.set(item.id, item)
  }

  // 1. 先按 ID 独立加载显式点名、focusTicketId 与本会话关联工单
  const priorityIds = new Set<string>()
  if (opts.focusTicketId) priorityIds.add(opts.focusTicketId)
  for (const id of linked.slice(0, 5)) {
    if (id) priorityIds.add(id)
  }
  for (const tok of explicitTokens) {
    priorityIds.add(tok)
  }
  for (const pid of priorityIds) {
    if (!summaryMap.has(pid)) {
      const detail = getDetail(pid)
      if (detail) {
        summaryMap.set(detail.id, detail)
      }
    }
  }

  const scoreSummary = (summary: TicketSummaryView): number => {
    if (mentionsTicket(opts.text, summary.id)) return 1.2
    let score = 0.6 * Math.min(1, coverage(request, tokenize(summary.title)) * 2.5)
    if (summary.id === opts.focusTicketId) score += 0.4
    else if (linked.includes(summary.id)) score += 0.2
    const age = opts.now.getTime() - Date.parse(summary.updatedAt)
    if (Number.isFinite(age) && age < 24 * 3600_000) score += 0.05
    return score
  }

  let prelim = [...summaryMap.values()]
    .filter(s => isProjectVisible(s.id))
    .map(summary => ({ summary, score: scoreSummary(summary) }))
    .sort((a, b) => b.score - a.score || b.summary.updatedAt.localeCompare(a.summary.updatedAt))

  // 2. 若存在超过前 60 条的更多历史工单，且当前页缺少高置信匹配（或含未匹配的 hex 前缀），向后分页检索
  const totalAvailable = firstPage.total ?? firstPage.items.length
  const hasUnmatchedHexPrefix = explicitTokens.some(
    tok => /^[0-9a-f]{6,32}$/i.test(tok) && ![...summaryMap.keys()].some(id => id.toLowerCase().startsWith(tok.toLowerCase())),
  )
  const bestContentScore = prelim[0]?.score ?? 0
  if (
    totalAvailable > firstPage.items.length
    && (hasUnmatchedHexPrefix || ((request.size > 0 || FOLLOW_UP_CUE.test(opts.text)) && bestContentScore < 0.45))
  ) {
    const maxOffset = Math.min(totalAvailable, 360)
    for (let offset = 60; offset < maxOffset; offset += 60) {
      const page = opts.host.listTickets({ status: 'all', limit: 60, offset })
      if (!page.items || page.items.length === 0) break
      for (const item of page.items) {
        if (!summaryMap.has(item.id)) summaryMap.set(item.id, item)
      }
    }
    prelim = [...summaryMap.values()]
      .filter(s => isProjectVisible(s.id))
      .map(summary => ({ summary, score: scoreSummary(summary) }))
      .sort((a, b) => b.score - a.score || b.summary.updatedAt.localeCompare(a.summary.updatedAt))
  }

  const picked: TicketSummaryView[] = prelim.slice(0, opts.limit ?? 8).map(item => item.summary)
  for (const id of [opts.focusTicketId, ...linked.slice(0, 2)]) {
    const summary = id ? summaryMap.get(id) : undefined
    if (summary && isProjectVisible(summary.id) && !picked.some(p => p.id === summary.id)) {
      picked.push(summary)
    }
  }

  const out: RoutingTicket[] = []
  for (const summary of picked) {
    const detail = getDetail(summary.id)
    if (!isProjectVisible(summary.id, detail)) continue
    let hasSession = false
    try {
      const dir = opts.host.piConfigDir?.(summary.id)
      hasSession = dir ? listPiSessionFiles(dir).length > 0 : false
    } catch {
      hasSession = false
    }
    const latestReportText = detail?.reports?.length ? (detail.reports[detail.reports.length - 1]?.summary ?? '') : ''
    const combinedRequestText = [detail?.prompt?.text ?? '', latestReportText]
      .filter(Boolean)
      .join('\n')
      .slice(0, 600)
    out.push({
      id: summary.id,
      title: summary.title,
      status: summary.status,
      state: stateOf(summary),
      updatedAt: summary.updatedAt,
      requestText: combinedRequestText,
      workspaceExists: detail?.workspace?.exists ?? false,
      hasSession,
    })
  }
  return out
}

/** 一步到位：采集 + 分析 + 渲染。 */
export function routeTask(opts: {
  host: RoutingHost
  text: string
  focusTicketId?: string
  linkedTicketIds?: readonly string[]
  projectId?: string
  resolveTicketProjectId?: (ticketId: string) => string | undefined
  readOnly?: boolean
  now: Date
}): { advice: RoutingAdvice; tickets: RoutingTicket[]; prompt: string } {
  const tickets = collectRoutingTickets(opts)
  const advice = adviseTaskRouting({
    text: opts.text,
    tickets,
    ...(opts.focusTicketId ? { focusTicketId: opts.focusTicketId } : {}),
    ...(opts.linkedTicketIds ? { linkedTicketIds: opts.linkedTicketIds } : {}),
    ...(opts.readOnly !== undefined ? { readOnly: opts.readOnly } : {}),
    now: opts.now,
  })
  return { advice, tickets, prompt: formatRoutingAdvice(advice, tickets) }
}
