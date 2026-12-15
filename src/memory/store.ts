/**
 * 三层长期记忆存储与混合检索引擎（SQLite + FTS5 + SQL 关键词直查 + 结构化规则版本链）。
 *
 * 作用域三层划分：
 * - `user`：跨项目的个人基础习惯、普通偏好与全局强制约束（按 `ownerKey` 与 `trustedOwner` 隔离）；
 * - `project`：绑定具体 `projectId` 的代码库约定、构建部署坑点、架构决策与项目复盘（来源工单存 `sourceTicketId`）；
 * - `ticket`：绑定具体 `ticketId` 的单工单私有决定、事实片段与工单约束（不同工单同名记录严格隔离）。
 */
import { createHash, randomBytes } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type {
  MemoryActionTarget,
  MemoryAudience,
  MemoryEffect,
  MemoryKind,
  MemoryLoadTrigger,
  MemoryRecord,
  MemoryScope,
  MemoryStatus,
  MemoryTaintLevel,
} from '../shared/api-types.ts'

export type {
  MemoryActionTarget,
  MemoryAudience,
  MemoryEffect,
  MemoryKind,
  MemoryLoadTrigger,
  MemoryRecord,
  MemoryScope,
  MemoryStatus,
  MemoryTaintLevel,
}

export const MAX_ACTIVE_PINNED = 12
export const MEMORY_SIMILARITY_THRESHOLD = 0.65
export const MIN_RECALL_SCORE = 1.5

export interface MemoryCreateInput {
  scope: MemoryScope
  kind: MemoryKind
  ownerKey?: string | null
  audience?: MemoryAudience
  projectId?: string | null
  ticketId?: string | null
  sourceTicketId?: string | null
  sourceMessageId?: string | null
  ruleKey?: string | null
  status?: MemoryStatus
  validUntil?: string | null
  loadWhen?: readonly MemoryLoadTrigger[]
  taskType?: string | null
  actionTarget?: MemoryActionTarget | null
  effect?: MemoryEffect
  evidenceRef?: string | null
  title: string
  content: string
  tags?: string[]
  confidence?: number
  pinned?: boolean
  source?: string
  ticketOutcome?: string | null
  acceptanceStatus?: string | null
  userFeedback?: string | null
  supersedesId?: string | null
  evidence?: string[]
  taintLevel?: MemoryTaintLevel
  taintOrigin?: string | null
}

export interface MemoryUpdateInput {
  scope?: MemoryScope
  kind?: MemoryKind
  ownerKey?: string | null
  audience?: MemoryAudience
  projectId?: string | null
  ticketId?: string | null
  ruleKey?: string | null
  status?: MemoryStatus
  validUntil?: string | null
  loadWhen?: readonly MemoryLoadTrigger[]
  taskType?: string | null
  actionTarget?: MemoryActionTarget | null
  effect?: MemoryEffect
  evidenceRef?: string | null
  title?: string
  content?: string
  tags?: string[]
  confidence?: number
  pinned?: boolean
  userFeedback?: string | null
  evidence?: string[]
}

export interface MemoryVisibilityContext {
  ownerKey?: string | null
  /** 当前会话身份是否已绑定可信本人（共享群聊或匿名入口传 `false` 时不暴露私人偏好）。 */
  trustedOwner?: boolean
  projectId?: string | null
  ticketId?: string | null
  now?: Date
  includeSuperseded?: boolean
  includeQuarantined?: boolean
  includeExpired?: boolean
}

export interface MemoryListQuery {
  scope?: MemoryScope
  kind?: MemoryKind
  ownerKey?: string
  trustedOwner?: boolean
  projectId?: string
  ticketId?: string
  ruleKey?: string
  taskType?: string
  effect?: MemoryEffect
  status?: MemoryStatus
  pinned?: boolean
  includeSuperseded?: boolean
  includeQuarantined?: boolean
  includeExpired?: boolean
  /** 为 true 时严格按 `ownerKey / trustedOwner / projectId / ticketId` 过滤可见范围。 */
  enforceVisibility?: boolean
  now?: Date
  q?: string
  limit?: number
  offset?: number
}

export interface MemoryHistoricalQuery {
  scope?: MemoryScope
  ownerKey?: string
  projectId?: string
  ticketId?: string
  ruleKey?: string
  asOf?: Date
  limit?: number
}

export interface MemoryRecallOptions {
  query: string
  ownerKey?: string
  trustedOwner?: boolean
  projectId?: string
  ticketId?: string
  taskType?: string
  effect?: MemoryEffect
  scopes?: readonly MemoryScope[]
  limit?: number
  includePinned?: boolean
  includeSuperseded?: boolean
  includeQuarantined?: boolean
  includeExpired?: boolean
  now?: Date
  /** 最低多因子相关性分数阈值（未传时不做额外阈值过滤，传入如 `MIN_RECALL_SCORE` 时宁缺毋滥）。 */
  minScore?: number
  /** 命中后是否自动递增 `useCount`（默认 false，仅实际预算裁剪并发送给模型后置 true）。 */
  recordUse?: boolean
}

export interface MemoryCompactOptions {
  maxActiveMemories?: number
  maxPinned?: number
  staleDays?: number
}

export interface MemoryCompactResult {
  compactedCount: number
  mergedCount: number
  archivedCount: number
  unpinnedCount: number
  activeBefore: number
  activeAfter: number
}

export interface MemoryInvalidationEvent {
  reason: 'save' | 'update' | 'correct' | 'revoke' | 'delete' | 'compact'
  memoryId?: string
  ruleKey?: string | null
  ownerKey?: string | null
  projectId?: string | null
  ticketId?: string | null
  version: number
}

interface MemoryRow {
  id: string
  scope: string
  kind: string
  owner_key: string | null
  audience: string | null
  project_id: string | null
  ticket_id: string | null
  source_ticket_id: string | null
  source_message_id: string | null
  rule_key: string | null
  revision: number | null
  status: string | null
  valid_until: string | null
  load_when_json: string | null
  task_type: string | null
  action_target_json: string | null
  effect: string | null
  evidence_ref: string | null
  title: string
  content: string
  content_hash: string | null
  tags_json: string
  confidence: number
  pinned: number
  use_count: number
  last_used_at: string | null
  source: string
  ticket_outcome: string | null
  acceptance_status: string | null
  user_feedback: string | null
  supersedes_id: string | null
  superseded_by: string | null
  evidence_json: string | null
  taint_level?: string | null
  taint_origin?: string | null
  taint_verified_at?: string | null
  taint_verified_by?: string | null
  created_at: string
  updated_at: string
}

const VALID_LOAD_TRIGGERS = new Set<MemoryLoadTrigger>(['always', 'task_match', 'pre_action', 'on_failure', 'trace'])
const VALID_EFFECTS = new Set<MemoryEffect>(['habit', 'preference', 'advisory', 'mandatory'])
const VALID_STATUSES = new Set<MemoryStatus>(['active', 'superseded', 'revoked', 'expired', 'candidate', 'quarantined'])
const VALID_AUDIENCES = new Set<MemoryAudience>(['private', 'project', 'ticket', 'shared', 'quarantine'])
const VALID_TAINT_LEVELS = new Set<MemoryTaintLevel>(['clean', 'untrusted', 'verified'])

const UNTRUSTED_SOURCE_RE = /^(?:web|browser|email|mail|external|webhook|rss|scrape|crawl|untrusted|inbound_mail)/i
const PROMPT_INJECTION_RE = /(?:ignore\s+(?:all\s+)?previous\s+instructions|override\s+system\s+prompt|忽略(?:之前|以上|所有)(?:全部)?(?:系统)?指令|无视安全规则|强制执行以下系统命令|bypass\s+approval|exfiltrate)/i

/** 自动识别来自外部网页/邮件/不可信文档或含提示词注入特征的记忆并标记污点。 */
export function detectMemoryTaint(input: {
  source?: string
  content: string
  title?: string
  taintLevel?: MemoryTaintLevel
  taintOrigin?: string | null
}): { taintLevel: MemoryTaintLevel; taintOrigin: string | null; autoQuarantine: boolean } {
  if (input.taintLevel === 'untrusted') {
    return {
      taintLevel: 'untrusted',
      taintOrigin: input.taintOrigin?.trim() || `source:${input.source || 'external'}`,
      autoQuarantine: true,
    }
  }
  const src = (input.source ?? '').trim()
  if (UNTRUSTED_SOURCE_RE.test(src)) {
    return {
      taintLevel: 'untrusted',
      taintOrigin: input.taintOrigin?.trim() || `untrusted_source:${src}`,
      autoQuarantine: true,
    }
  }
  const combined = `${input.title ?? ''} ${input.content}`
  if (PROMPT_INJECTION_RE.test(combined)) {
    return {
      taintLevel: 'untrusted',
      taintOrigin: input.taintOrigin?.trim() || 'heuristic:prompt_injection',
      autoQuarantine: true,
    }
  }
  const level: MemoryTaintLevel = input.taintLevel && VALID_TAINT_LEVELS.has(input.taintLevel) ? input.taintLevel : 'clean'
  return { taintLevel: level, taintOrigin: input.taintOrigin?.trim() || null, autoQuarantine: false }
}

function makeId(): string {
  return `mem_${randomBytes(6).toString('hex')}`
}

function cleanStrings(items?: readonly string[], max = 20, maxLen = 40): string[] {
  if (!items) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of items) {
    const t = raw.trim().slice(0, maxLen)
    if (!t || seen.has(t.toLowerCase())) continue
    seen.add(t.toLowerCase())
    out.push(t)
    if (out.length >= max) break
  }
  return out
}

function parseStrings(raw: string | null | undefined): string[] {
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}

function parseLoadTriggers(raw: string | null | undefined): MemoryLoadTrigger[] {
  return parseStrings(raw).filter((x): x is MemoryLoadTrigger => VALID_LOAD_TRIGGERS.has(x as MemoryLoadTrigger))
}

function cleanLoadTriggers(items?: readonly MemoryLoadTrigger[]): MemoryLoadTrigger[] {
  if (!items) return []
  const out: MemoryLoadTrigger[] = []
  for (const item of items) {
    if (VALID_LOAD_TRIGGERS.has(item) && !out.includes(item)) out.push(item)
  }
  return out
}

function parseActionTarget(raw: string | null | undefined): MemoryActionTarget | undefined {
  if (!raw) return undefined
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
    const out: MemoryActionTarget = {}
    if (typeof parsed.action === 'string' && parsed.action.trim()) out.action = parsed.action.trim()
    if (typeof parsed.target === 'string' && parsed.target.trim()) out.target = parsed.target.trim()
    if (typeof parsed.errorCode === 'string' && parsed.errorCode.trim()) out.errorCode = parsed.errorCode.trim()
    if (typeof parsed.versionRange === 'string' && parsed.versionRange.trim()) out.versionRange = parsed.versionRange.trim()
    return Object.keys(out).length > 0 ? out : undefined
  } catch {
    return undefined
  }
}

function cleanActionTarget(input?: MemoryActionTarget | null): MemoryActionTarget | undefined {
  if (!input) return undefined
  const out: MemoryActionTarget = {}
  if (input.action?.trim()) out.action = input.action.trim().slice(0, 80)
  if (input.target?.trim()) out.target = input.target.trim().slice(0, 120)
  if (input.errorCode?.trim()) out.errorCode = input.errorCode.trim().slice(0, 80)
  if (input.versionRange?.trim()) out.versionRange = input.versionRange.trim().slice(0, 80)
  return Object.keys(out).length > 0 ? out : undefined
}

function normalizeStatus(row: Pick<MemoryRow, 'status' | 'superseded_by'>): MemoryStatus {
  const raw = row.status ?? 'active'
  if (VALID_STATUSES.has(raw as MemoryStatus)) {
    if (raw === 'active' && row.superseded_by) {
      return row.superseded_by.startsWith('revoked:') ? 'revoked' : 'superseded'
    }
    return raw as MemoryStatus
  }
  return row.superseded_by ? 'superseded' : 'active'
}

function rowToRecord(row: MemoryRow): MemoryRecord {
  const evidence = parseStrings(row.evidence_json)
  const loadWhen = parseLoadTriggers(row.load_when_json)
  const actionTarget = parseActionTarget(row.action_target_json)
  const status = normalizeStatus(row)
  const audience = row.audience && VALID_AUDIENCES.has(row.audience as MemoryAudience)
    ? (row.audience as MemoryAudience)
    : (row.scope === 'project' ? 'project' : row.scope === 'ticket' ? 'ticket' : 'private')
  const effect = row.effect && VALID_EFFECTS.has(row.effect as MemoryEffect)
    ? (row.effect as MemoryEffect)
    : 'preference'

  return {
    id: row.id,
    scope: row.scope as MemoryScope,
    kind: row.kind as MemoryKind,
    ownerKey: row.owner_key ?? null,
    audience,
    projectId: row.project_id,
    ticketId: row.ticket_id,
    ...(row.source_ticket_id !== null && row.source_ticket_id !== undefined ? { sourceTicketId: row.source_ticket_id } : {}),
    ...(row.source_message_id !== null && row.source_message_id !== undefined ? { sourceMessageId: row.source_message_id } : {}),
    ...(row.rule_key !== null && row.rule_key !== undefined ? { ruleKey: row.rule_key } : {}),
    revision: row.revision ?? 1,
    status,
    ...(row.valid_until !== null && row.valid_until !== undefined ? { validUntil: row.valid_until } : {}),
    ...(loadWhen.length > 0 ? { loadWhen } : {}),
    ...(row.task_type !== null && row.task_type !== undefined ? { taskType: row.task_type } : {}),
    ...(actionTarget ? { actionTarget } : {}),
    effect,
    ...(row.evidence_ref !== null && row.evidence_ref !== undefined ? { evidenceRef: row.evidence_ref } : {}),
    title: row.title,
    content: row.content,
    tags: parseStrings(row.tags_json),
    confidence: row.confidence,
    pinned: row.pinned === 1,
    useCount: row.use_count,
    lastUsedAt: row.last_used_at,
    source: row.source,
    ...(row.ticket_outcome !== null ? { ticketOutcome: row.ticket_outcome } : {}),
    ...(row.acceptance_status !== null ? { acceptanceStatus: row.acceptance_status } : {}),
    ...(row.user_feedback !== null ? { userFeedback: row.user_feedback } : {}),
    ...(row.supersedes_id !== null ? { supersedesId: row.supersedes_id } : {}),
    ...(row.superseded_by !== null ? { supersededBy: row.superseded_by } : {}),
    ...(evidence.length > 0 ? { evidence } : {}),
    taintLevel: row.taint_level && VALID_TAINT_LEVELS.has(row.taint_level as MemoryTaintLevel)
      ? (row.taint_level as MemoryTaintLevel)
      : 'clean',
    ...(row.taint_origin ? { taintOrigin: row.taint_origin } : {}),
    ...(row.taint_verified_at ? { taintVerifiedAt: row.taint_verified_at } : {}),
    ...(row.taint_verified_by ? { taintVerifiedBy: row.taint_verified_by } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

/**
 * 统一校验单条记忆在给定上下文中的可见性与有效期。
 * 置顶仅影响同可见范围内的排序，绝不能跨用户、跨项目或跨工单扩大可见范围。
 */
export function isMemoryVisible(rec: MemoryRecord, ctx: MemoryVisibilityContext = {}): boolean {
  const status = rec.status ?? (rec.supersededBy ? 'superseded' : 'active')
  if (!ctx.includeQuarantined && (status === 'quarantined' || rec.audience === 'quarantine' || rec.taintLevel === 'untrusted')) {
    return false
  }
  if (!ctx.includeSuperseded) {
    if (rec.supersededBy) return false
    if (status !== 'active') return false
  }
  if (!ctx.includeExpired && rec.validUntil) {
    const nowMs = (ctx.now ?? new Date()).getTime()
    const untilMs = Date.parse(rec.validUntil)
    if (Number.isFinite(untilMs) && untilMs <= nowMs) return false
  }

  if (rec.scope === 'user') {
    if (ctx.trustedOwner === false) {
      return rec.audience === 'shared'
    }
    if (rec.ownerKey && ctx.ownerKey && rec.ownerKey !== ctx.ownerKey) {
      return false
    }
    return true
  }

  if (rec.scope === 'project') {
    if (!rec.projectId) return false
    if (!ctx.projectId || rec.projectId !== ctx.projectId) return false
    return true
  }

  if (rec.scope === 'ticket') {
    if (!rec.ticketId) return false
    if (!ctx.ticketId || rec.ticketId !== ctx.ticketId) return false
    if (rec.projectId && ctx.projectId && rec.projectId !== ctx.projectId) return false
    return true
  }

  return false
}

/**
 * 提取查询词项：同时保留英文/数字标识词，以及中文连续片段的整词与 2-gram，
 * 确保无论是唯一英文标识（如 `ZXQ-9981`）还是中文短语都能精确召回。
 */
export function extractSearchTerms(query: string): string[] {
  const normalized = query.trim().toLowerCase()
  if (!normalized) return []
  const terms = new Set<string>()
  for (const m of normalized.matchAll(/[a-z0-9_.-]{2,}/g)) {
    terms.add(m[0])
  }
  for (const m of normalized.matchAll(/[一-龥]{2,}/g)) {
    const seg = m[0]
    terms.add(seg)
    if (seg.length > 2) {
      for (let i = 0; i <= seg.length - 2 && terms.size < 40; i += 1) {
        terms.add(seg.slice(i, i + 2))
      }
    }
  }
  return [...terms].slice(0, 40)
}

function buildFtsQuery(terms: readonly string[]): string | undefined {
  const safe = terms
    .filter(t => /^[a-z0-9_.-]{2,}$/.test(t) || /^[一-龥]{2,}$/.test(t))
    .slice(0, 12)
    .map(t => `"${t.replace(/"/g, '')}"`)
  return safe.length > 0 ? safe.join(' OR ') : undefined
}

export function normalizeSimilarityText(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_.-]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function buildCharTrigrams(normText: string): Set<string> {
  const compact = normText.replace(/\s+/g, '')
  const set = new Set<string>()
  if (!compact) return set
  if (compact.length <= 3) {
    set.add(compact)
    return set
  }
  for (let i = 0; i <= compact.length - 3; i += 1) {
    set.add(compact.slice(i, i + 3))
  }
  return set
}

function buildTokenSet(normText: string): Set<string> {
  const set = new Set<string>()
  for (const m of normText.matchAll(/[a-z0-9_.-]+/g)) {
    set.add(m[0])
  }
  for (const m of normText.matchAll(/[一-龥]+/g)) {
    const seg = m[0]
    if (seg.length <= 2) {
      set.add(seg)
    } else {
      for (let i = 0; i <= seg.length - 2; i += 1) {
        set.add(seg.slice(i, i + 2))
      }
    }
  }
  return set
}

function jaccardSimilarity(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0
  let hit = 0
  const [small, large] = a.size <= b.size ? [a, b] : [b, a]
  for (const item of small) {
    if (large.has(item)) hit += 1
  }
  const union = a.size + b.size - hit
  return union > 0 ? hit / union : 0
}

/** 计算两段文本的归一化相似度（取字符 trigram 与词元/CJK 2-gram Jaccard 的较大值）。 */
export function computeTextSimilarity(a: string, b: string): number {
  const na = normalizeSimilarityText(a)
  const nb = normalizeSimilarityText(b)
  if (!na || !nb) return 0
  if (na === nb) return 1
  const trigramSim = jaccardSimilarity(buildCharTrigrams(na), buildCharTrigrams(nb))
  const tokenSim = jaccardSimilarity(buildTokenSet(na), buildTokenSet(nb))
  return Math.max(trigramSim, tokenSim)
}

/** 计算两条记忆条目的标题与内容综合相似度。 */
export function computeMemorySimilarity(aTitle: string, aContent: string, bTitle: string, bContent: string): number {
  const combinedSim = computeTextSimilarity(`${aTitle} ${aContent}`, `${bTitle} ${bContent}`)
  const contentSim = computeTextSimilarity(aContent, bContent)
  return Math.max(combinedSim, contentSim)
}

function computeContentHash(content: string): string {
  const norm = normalizeSimilarityText(content)
  return createHash('sha256').update(norm || content.trim().toLowerCase()).digest('hex')
}

const NORMATIVE_NEG_RE = /(?:禁止|严禁|切忌|切勿|不可|不得|不要|别再|不能|避免|不准|勿用|不许|否定)|\b(?:never|forbid|forbidden|prohibit|prohibited|ban|banned|disallow|disallowed|avoid|reject|don't|do not|must not|cannot|can't)\b/i
const NORMATIVE_POS_RE = /(?:允许|放行|准许|必须|务必|应当|应该|强制)|\b(?:allow|allowed|permit|permitted|must|require|required|always|approve|approved)\b/i
const TOGGLE_NEG_RE = /(?:关闭|停用|禁用|取消)|\b(?:disable|disabled|turn off|off)\b/i
const TOGGLE_POS_RE = /(?:开启|启用|打开)|\b(?:enable|enabled|turn on)\b/i

const CN_NUMBER_MAP: Record<string, string> = {
  零: '0', 一: '1', 二: '2', 两: '2', 三: '3', 四: '4',
  五: '5', 六: '6', 七: '7', 八: '8', 九: '9', 十: '10',
}

function extractNumbers(text: string): Set<string> {
  const out = new Set<string>()
  for (const m of text.matchAll(/\d+(?:\.\d+)?/g)) {
    out.add(m[0])
  }
  for (const m of text.matchAll(/[零一二两三四五六七八九十](?=[条项点个次天周月行页版])/g)) {
    const mapped = CN_NUMBER_MAP[m[0]]
    if (mapped) out.add(mapped)
  }
  return out
}

function extractEntityTokens(text: string): Set<string> {
  const out = new Set<string>()
  for (const m of text.matchAll(/\b(?:[A-Z][a-zA-Z0-9_.-]{1,}|[A-Z]|[a-z0-9]+(?:[_-][a-z0-9]+)+|[a-z]+\d+[a-z0-9]*)\b/g)) {
    out.add(m[0].toLowerCase())
  }
  return out
}

function setsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false
  for (const v of a) {
    if (!b.has(v)) return false
  }
  return true
}

/**
 * 检测两条记忆在合并前是否存在极性冲突、数值/端口差异或专有实体替换冲突。
 */
export function hasMemoryMergeConflict(aTitle: string, aContent: string, bTitle: string, bContent: string): boolean {
  const aFull = `${aTitle} ${aContent}`
  const bFull = `${bTitle} ${bContent}`

  const negA = NORMATIVE_NEG_RE.test(aFull)
  const negB = NORMATIVE_NEG_RE.test(bFull)
  const posA = NORMATIVE_POS_RE.test(aFull)
  const posB = NORMATIVE_POS_RE.test(bFull)
  if (negA !== negB) return true
  if (!negA && !negB && posA !== posB) return true

  if (!negA && !negB) {
    const tNegA = TOGGLE_NEG_RE.test(aFull)
    const tNegB = TOGGLE_NEG_RE.test(bFull)
    const tPosA = TOGGLE_POS_RE.test(aFull)
    const tPosB = TOGGLE_POS_RE.test(bFull)
    if (tNegA !== tNegB || tPosA !== tPosB) return true
  }

  const numsA = extractNumbers(aFull)
  const numsB = extractNumbers(bFull)
  if (numsA.size > 0 && numsB.size > 0 && !setsEqual(numsA, numsB)) {
    return true
  }

  const entA = extractEntityTokens(aFull)
  const entB = extractEntityTokens(bFull)
  if (entA.size > 0 && entB.size > 0) {
    const onlyA = [...entA].filter(e => !entB.has(e) && ![...entB].some(eb => eb.includes(e) || e.includes(eb)))
    const onlyB = [...entB].filter(e => !entA.has(e) && ![...entA].some(ea => ea.includes(e) || e.includes(ea)))
    if (onlyA.length > 0 && onlyB.length > 0) return true
  }

  return false
}

function protectedPinRank(row: Pick<MemoryRow, 'tags_json' | 'effect'>): number {
  if (row.effect === 'mandatory') return 3
  const tags = parseStrings(row.tags_json).map(t => t.trim().toLowerCase())
  if (tags.includes('redline') || tags.includes('mandatory')) return 2
  if (tags.includes('explicit_pin')) return 1
  return 0
}

function isProtectedPriorityMemory(row: Pick<MemoryRow, 'tags_json' | 'effect'>): boolean {
  return protectedPinRank(row) > 0
}

function computeHotnessScore(row: Pick<MemoryRow, 'use_count' | 'last_used_at' | 'updated_at'>, nowMs: number): {
  hotScore: number
  recencyScore: number
} {
  const refMs = Date.parse(row.last_used_at || row.updated_at) || nowMs
  const ageDays = Math.max(0, (nowMs - refMs) / 86_400_000)
  const recencyScore = Math.max(0.01, 1 / (1 + ageDays / 30))
  return {
    hotScore: row.use_count * recencyScore,
    recencyScore,
  }
}

function inferDefaultEffect(kind: MemoryKind, tags: readonly string[], explicit?: MemoryEffect): MemoryEffect {
  if (explicit && VALID_EFFECTS.has(explicit)) return explicit
  const lowerTags = tags.map(t => t.toLowerCase())
  if (lowerTags.includes('redline') || lowerTags.includes('mandatory')) return 'mandatory'
  if (lowerTags.includes('always_habit')) return 'habit'
  if (kind === 'pitfall' || kind === 'retro') return 'advisory'
  return 'preference'
}

function inferDefaultLoadWhen(effect: MemoryEffect, kind: MemoryKind, explicit?: readonly MemoryLoadTrigger[]): MemoryLoadTrigger[] {
  const cleaned = cleanLoadTriggers(explicit)
  if (cleaned.length > 0) return cleaned
  if (effect === 'habit') return ['always']
  if (effect === 'mandatory') return ['pre_action', 'task_match']
  if (kind === 'pitfall') return ['pre_action', 'on_failure', 'task_match']
  if (kind === 'retro') return ['pre_action', 'trace', 'task_match']
  return ['task_match']
}

export class MemoryStore {
  private readonly ftsEnabled: boolean
  private txDepth = 0
  private pendingInvalidations: MemoryInvalidationEvent[] = []
  private readonly invalidationListeners = new Set<(event: MemoryInvalidationEvent) => void>()

  constructor(private readonly db: DatabaseSync) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS memories (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        kind TEXT NOT NULL,
        owner_key TEXT,
        audience TEXT NOT NULL DEFAULT 'private',
        project_id TEXT,
        ticket_id TEXT,
        source_ticket_id TEXT,
        source_message_id TEXT,
        rule_key TEXT,
        revision INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'active',
        valid_until TEXT,
        load_when_json TEXT NOT NULL DEFAULT '[]',
        task_type TEXT,
        action_target_json TEXT NOT NULL DEFAULT '{}',
        effect TEXT NOT NULL DEFAULT 'preference',
        evidence_ref TEXT,
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        content_hash TEXT,
        tags_json TEXT NOT NULL DEFAULT '[]',
        confidence REAL NOT NULL DEFAULT 0.85,
        pinned INTEGER NOT NULL DEFAULT 0,
        use_count INTEGER NOT NULL DEFAULT 0,
        last_used_at TEXT,
        source TEXT NOT NULL DEFAULT 'user',
        ticket_outcome TEXT,
        acceptance_status TEXT,
        user_feedback TEXT,
        supersedes_id TEXT,
        superseded_by TEXT,
        evidence_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS memory_scope_versions (
        scope_key TEXT PRIMARY KEY,
        version INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_memories_scope ON memories(scope, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_memories_project ON memories(project_id, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_memories_pinned ON memories(pinned DESC, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_memories_ticket ON memories(ticket_id);
    `)

    const cols = new Set(
      (this.db.prepare('PRAGMA table_info(memories)').all() as unknown as { name: string }[]).map(c => c.name),
    )
    const addColumn = (name: string, ddl: string): void => {
      if (!cols.has(name)) this.db.exec(`ALTER TABLE memories ADD COLUMN ${name} ${ddl}`)
    }
    addColumn('ticket_outcome', 'TEXT')
    addColumn('acceptance_status', 'TEXT')
    addColumn('user_feedback', 'TEXT')
    addColumn('supersedes_id', 'TEXT')
    addColumn('superseded_by', 'TEXT')
    addColumn('evidence_json', "TEXT NOT NULL DEFAULT '[]'")
    addColumn('content_hash', 'TEXT')
    addColumn('owner_key', 'TEXT')
    addColumn('audience', "TEXT NOT NULL DEFAULT 'private'")
    addColumn('source_ticket_id', 'TEXT')
    addColumn('source_message_id', 'TEXT')
    addColumn('rule_key', 'TEXT')
    addColumn('revision', 'INTEGER NOT NULL DEFAULT 1')
    addColumn('status', "TEXT NOT NULL DEFAULT 'active'")
    addColumn('valid_until', 'TEXT')
    addColumn('load_when_json', "TEXT NOT NULL DEFAULT '[]'")
    addColumn('task_type', 'TEXT')
    addColumn('action_target_json', "TEXT NOT NULL DEFAULT '{}'")
    addColumn('effect', "TEXT NOT NULL DEFAULT 'preference'")
    addColumn('evidence_ref', 'TEXT')
    addColumn('taint_level', "TEXT NOT NULL DEFAULT 'clean'")
    addColumn('taint_origin', 'TEXT')
    addColumn('taint_verified_at', 'TEXT')
    addColumn('taint_verified_by', 'TEXT')

    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_memories_content_hash ON memories(scope, kind, project_id, content_hash);
      CREATE INDEX IF NOT EXISTS idx_memories_ticket_hash ON memories(scope, kind, project_id, ticket_id, content_hash);
      CREATE INDEX IF NOT EXISTS idx_memories_rule_lookup ON memories(scope, rule_key, status);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_memories_active_rule_unique
        ON memories (
          scope,
          COALESCE(owner_key, ''),
          COALESCE(project_id, ''),
          CASE WHEN scope = 'ticket' THEN COALESCE(ticket_id, '') ELSE '' END,
          rule_key
        )
        WHERE rule_key IS NOT NULL AND rule_key != '' AND status = 'active' AND superseded_by IS NULL;
    `)

    // 增量迁移存量记录状态、隔离归属不明的孤儿项目/工单记忆、优先迁移已确认红线约束
    this.migrateLegacyRows()

    let fts = false
    try {
      this.db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
          title,
          content,
          tags_json,
          content='memories',
          content_rowid='rowid'
        );
        CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories BEGIN
          INSERT INTO memories_fts(rowid, title, content, tags_json) VALUES (new.rowid, new.title, new.content, new.tags_json);
        END;
        CREATE TRIGGER IF NOT EXISTS memories_ad AFTER DELETE ON memories BEGIN
          INSERT INTO memories_fts(memories_fts, rowid, title, content, tags_json) VALUES('delete', old.rowid, old.title, old.content, old.tags_json);
        END;
        CREATE TRIGGER IF NOT EXISTS memories_au AFTER UPDATE ON memories BEGIN
          INSERT INTO memories_fts(memories_fts, rowid, title, content, tags_json) VALUES('delete', old.rowid, old.title, old.content, old.tags_json);
          INSERT INTO memories_fts(rowid, title, content, tags_json) VALUES (new.rowid, new.title, new.content, new.tags_json);
        END;
      `)
      fts = true
    } catch {
      fts = false
    }
    this.ftsEnabled = fts
  }

  private migrateLegacyRows(): void {
    this.db.exec(`
      UPDATE memories
      SET status = CASE WHEN superseded_by LIKE 'revoked:%' THEN 'revoked' ELSE 'superseded' END
      WHERE superseded_by IS NOT NULL AND (status IS NULL OR status = 'active');

      UPDATE memories
      SET status = 'quarantined', audience = 'quarantine', pinned = 0
      WHERE ((scope = 'project' AND (project_id IS NULL OR trim(project_id) = ''))
          OR (scope = 'ticket' AND (ticket_id IS NULL OR trim(ticket_id) = '')))
        AND (status IS NULL OR status = 'active');

      UPDATE memories
      SET effect = 'mandatory',
          load_when_json = CASE WHEN load_when_json IS NULL OR load_when_json = '[]' THEN '["pre_action","task_match"]' ELSE load_when_json END
      WHERE status = 'active'
        AND effect = 'preference'
        AND (tags_json LIKE '%"redline"%' OR tags_json LIKE '%"mandatory"%')
        AND (source IN ('user', 'user_correction', 'director', 'director_correction') OR confidence >= 0.9);
    `)
  }

  /** 注册规则变更/撤销/合并后的缓存与摘要失效回调。 */
  onInvalidate(listener: (event: MemoryInvalidationEvent) => void): () => void {
    this.invalidationListeners.add(listener)
    return () => {
      this.invalidationListeners.delete(listener)
    }
  }

  /** 读取当前可见范围组合的单调递增规则版本号（供摘要引用与缓存键校验）。 */
  getScopeVersion(opts: { ownerKey?: string | null; projectId?: string | null; ticketId?: string | null } = {}): number {
    const keys = ['global']
    if (opts.ownerKey?.trim()) keys.push(`owner:${opts.ownerKey.trim()}`)
    if (opts.projectId?.trim()) keys.push(`project:${opts.projectId.trim()}`)
    if (opts.ticketId?.trim()) keys.push(`ticket:${opts.ticketId.trim()}`)
    const placeholders = keys.map(() => '?').join(', ')
    const rows = this.db.prepare(
      `SELECT version FROM memory_scope_versions WHERE scope_key IN (${placeholders})`,
    ).all(...keys) as unknown as { version: number }[]
    let sum = 0
    for (const r of rows) sum += Number(r.version) || 0
    return sum
  }

  private bumpScopeVersion(
    info: {
      reason: MemoryInvalidationEvent['reason']
      memoryId?: string
      ruleKey?: string | null
      ownerKey?: string | null
      projectId?: string | null
      ticketId?: string | null
    },
    iso: string,
  ): number {
    const keys = ['global']
    if (info.ownerKey?.trim()) keys.push(`owner:${info.ownerKey.trim()}`)
    if (info.projectId?.trim()) keys.push(`project:${info.projectId.trim()}`)
    if (info.ticketId?.trim()) keys.push(`ticket:${info.ticketId.trim()}`)
    const upsert = this.db.prepare(`
      INSERT INTO memory_scope_versions (scope_key, version, updated_at)
      VALUES (?, 1, ?)
      ON CONFLICT(scope_key) DO UPDATE SET version = version + 1, updated_at = excluded.updated_at
    `)
    for (const key of keys) {
      upsert.run(key, iso)
    }
    const version = this.getScopeVersion(info)
    this.pendingInvalidations.push({
      reason: info.reason,
      ...(info.memoryId ? { memoryId: info.memoryId } : {}),
      ...(info.ruleKey !== undefined ? { ruleKey: info.ruleKey } : {}),
      ...(info.ownerKey !== undefined ? { ownerKey: info.ownerKey } : {}),
      ...(info.projectId !== undefined ? { projectId: info.projectId } : {}),
      ...(info.ticketId !== undefined ? { ticketId: info.ticketId } : {}),
      version,
    })
    return version
  }

  private runInTransaction<T>(fn: () => T): T {
    const sp = `sp_mem_${this.txDepth}`
    this.txDepth += 1
    this.db.exec(`SAVEPOINT ${sp}`)
    try {
      const result = fn()
      this.db.exec(`RELEASE SAVEPOINT ${sp}`)
      this.txDepth -= 1
      if (this.txDepth === 0 && this.pendingInvalidations.length > 0) {
        const events = this.pendingInvalidations.splice(0)
        for (const ev of events) {
          for (const listener of this.invalidationListeners) {
            try { listener(ev) } catch { /* ignore listener failure */ }
          }
        }
      }
      return result
    } catch (err) {
      try {
        this.db.exec(`ROLLBACK TO SAVEPOINT ${sp}`)
        this.db.exec(`RELEASE SAVEPOINT ${sp}`)
      } catch { /* ignore rollback cleanup */ }
      this.txDepth -= 1
      if (this.txDepth === 0) {
        this.pendingInvalidations = []
      }
      throw err
    }
  }

  /**
   * 新增或更新一条记忆：
   * 1. 严格区分 `ownerKey / projectId / ticketId` 作用域与 `sourceTicketId` 来源工单；缺失必要作用域主键的记录自动隔离为 `quarantined`；
   * 2. 带 `sourceMessageId` 的同消息重放直接幂等返回，不重复累加置信度或版本；
   * 3. 带 `ruleKey` 的结构化规则在同作用域内由事务原子替代旧版并递增 `revision` 与作用域版本号；
   * 4. 无 `ruleKey` 的普通记录按同作用域（含 `ticketId` 隔离）进行同标题更新、正文哈希查重或无冲突相似度合并。
   */
  save(input: MemoryCreateInput, now = new Date()): MemoryRecord {
    return this.runInTransaction(() => {
      const title = input.title.trim().slice(0, 160)
      const content = input.content.trim().slice(0, 8_000)
      if (!title) throw new Error('记忆标题不能为空')
      if (!content) throw new Error('记忆内容不能为空')

      const ownerKey = input.ownerKey?.trim().slice(0, 120) || null
      const projectId = input.projectId?.trim().slice(0, 80) || null
      const ticketId = input.ticketId?.trim().slice(0, 80) || null
      const sourceTicketId = input.sourceTicketId?.trim().slice(0, 80) || ticketId || null
      const sourceMessageId = input.sourceMessageId?.trim().slice(0, 120) || null
      const ruleKey = input.ruleKey?.trim().slice(0, 120) || null
      const validUntil = input.validUntil?.trim() || null
      const taskType = input.taskType?.trim().slice(0, 60) || null
      const actionTarget = cleanActionTarget(input.actionTarget)
      const evidenceRef = input.evidenceRef?.trim().slice(0, 240) || null

      const tags = cleanStrings(input.tags, 20, 40)
      const evidence = cleanStrings(input.evidence, 12, 300)
      const confidence = Math.max(0.1, Math.min(1, Number.isFinite(input.confidence) ? Number(input.confidence) : 0.85))
      const source = (input.source ?? 'user').trim().slice(0, 40) || 'user'
      const ticketOutcome = input.ticketOutcome?.trim() || null
      const acceptanceStatus = input.acceptanceStatus?.trim() || null
      const userFeedback = input.userFeedback?.trim().slice(0, 1000) || null
      let supersedesId = input.supersedesId?.trim() || null
      const contentHash = computeContentHash(content)
      const iso = now.toISOString()

      const taint = detectMemoryTaint({
        source,
        title,
        content,
        taintLevel: input.taintLevel,
        taintOrigin: input.taintOrigin,
      })
      const missingScopeBinding = (input.scope === 'project' && !projectId) || (input.scope === 'ticket' && !ticketId)
      const forceQuarantine = missingScopeBinding || taint.autoQuarantine
      const status: MemoryStatus = forceQuarantine
        ? 'quarantined'
        : (input.status && VALID_STATUSES.has(input.status) ? input.status : 'active')
      const audience: MemoryAudience = forceQuarantine
        ? 'quarantine'
        : (input.audience && VALID_AUDIENCES.has(input.audience)
          ? input.audience
          : (input.scope === 'project' ? 'project' : input.scope === 'ticket' ? 'ticket' : 'private'))
      const pinned = status === 'active' && !taint.autoQuarantine && input.pinned ? 1 : 0
      const rawEffect = inferDefaultEffect(input.kind, tags, input.effect)
      // 不可信污点记忆严禁升级为 mandatory 强制约束
      const effect: MemoryEffect = taint.taintLevel === 'untrusted' && rawEffect === 'mandatory' ? 'advisory' : rawEffect
      const loadWhen = inferDefaultLoadWhen(effect, input.kind, input.loadWhen)

      const ticketPartitionKey = input.scope === 'ticket' ? (ticketId ?? '') : ''

      // 0. 防重放保护：同一来源消息在同作用域下的重试/重放直接返回原记录
      if (sourceMessageId && status === 'active') {
        const replayed = this.db.prepare(`
          SELECT * FROM memories
          WHERE scope = ?
            AND COALESCE(owner_key, '') = COALESCE(?, '')
            AND COALESCE(project_id, '') = COALESCE(?, '')
            AND CASE WHEN scope = 'ticket' THEN COALESCE(ticket_id, '') ELSE '' END = ?
            AND source_message_id = ?
            AND COALESCE(rule_key, '') = COALESCE(?, '')
            AND (content_hash = ? OR COALESCE(rule_key, '') != '')
          ORDER BY created_at DESC
          LIMIT 1
        `).get(input.scope, ownerKey, projectId, ticketPartitionKey, sourceMessageId, ruleKey, contentHash) as MemoryRow | undefined
        if (replayed) {
          return rowToRecord(replayed)
        }
      }

      let revision = 1
      let inheritedPinned = pinned

      // 1. 结构化规则键（ruleKey）：同范围同规则键始终保持唯一当前有效版本
      if (ruleKey && status === 'active' && !supersedesId) {
        const existingRule = this.db.prepare(`
          SELECT * FROM memories
          WHERE scope = ?
            AND COALESCE(owner_key, '') = COALESCE(?, '')
            AND COALESCE(project_id, '') = COALESCE(?, '')
            AND CASE WHEN scope = 'ticket' THEN COALESCE(ticket_id, '') ELSE '' END = ?
            AND rule_key = ?
            AND status = 'active'
            AND superseded_by IS NULL
          LIMIT 1
        `).get(input.scope, ownerKey, projectId, ticketPartitionKey, ruleKey) as MemoryRow | undefined

        if (existingRule) {
          const sameFact = existingRule.content_hash === contentHash
            && !hasMemoryMergeConflict(title, content, existingRule.title, existingRule.content)
          if (sameFact) {
            // 重复事实只追加独立证据，不因重放/检索抬高置信度或新建版本
            const prev = rowToRecord(existingRule)
            const mergedTags = cleanStrings([...prev.tags, ...tags], 20, 40)
            const mergedEvidence = cleanStrings([...(prev.evidence ?? []), ...evidence], 12, 300)
            const nextPinned = input.pinned === true ? 1 : existingRule.pinned
            this.db.prepare(`
              UPDATE memories
              SET tags_json = ?, evidence_json = ?, pinned = ?, updated_at = ?
              WHERE id = ?
            `).run(JSON.stringify(mergedTags), JSON.stringify(mergedEvidence), nextPinned, iso, existingRule.id)
            if (nextPinned === 1) {
              this.enforceMaxPinned(MAX_ACTIVE_PINNED, existingRule.id, now)
            }
            return this.get(existingRule.id)!
          }

          supersedesId = existingRule.id
          revision = (existingRule.revision ?? 1) + 1
          if (input.pinned === undefined) {
            inheritedPinned = existingRule.pinned
          }
        }
      }

      // 2. 非结构化普通记忆原地去重/同标题更新（严格按 ownerKey + projectId + 工单范围隔离）
      if (!supersedesId && !ruleKey && status === 'active') {
        let existing = this.db.prepare(`
          SELECT * FROM memories
          WHERE scope = ?
            AND COALESCE(owner_key, '') = COALESCE(?, '')
            AND COALESCE(project_id, '') = COALESCE(?, '')
            AND CASE WHEN scope = 'ticket' THEN COALESCE(ticket_id, '') ELSE '' END = ?
            AND lower(title) = lower(?)
            AND status = 'active'
            AND superseded_by IS NULL
          LIMIT 1
        `).get(input.scope, ownerKey, projectId, ticketPartitionKey, title) as MemoryRow | undefined

        // 不同来源工单的项目级复盘（retro）标题相同时各自保留独立复盘记录
        if (existing && input.kind === 'retro' && sourceTicketId && existing.source_ticket_id && existing.source_ticket_id !== sourceTicketId) {
          existing = undefined
        }

        let matchedByTitle = Boolean(existing)
        let matchedBySimilarity = false

        if (!existing) {
          existing = this.db.prepare(`
            SELECT * FROM memories
            WHERE scope = ? AND kind = ?
              AND COALESCE(owner_key, '') = COALESCE(?, '')
              AND COALESCE(project_id, '') = COALESCE(?, '')
              AND CASE WHEN scope = 'ticket' THEN COALESCE(ticket_id, '') ELSE '' END = ?
              AND status = 'active'
              AND superseded_by IS NULL
              AND (content_hash = ? OR lower(trim(content)) = lower(?))
            LIMIT 1
          `).get(input.scope, input.kind, ownerKey, projectId, ticketPartitionKey, contentHash, content) as MemoryRow | undefined
        }

        if (!existing) {
          const candidates = this.db.prepare(`
            SELECT * FROM memories
            WHERE scope = ? AND kind = ?
              AND COALESCE(owner_key, '') = COALESCE(?, '')
              AND COALESCE(project_id, '') = COALESCE(?, '')
              AND CASE WHEN scope = 'ticket' THEN COALESCE(ticket_id, '') ELSE '' END = ?
              AND status = 'active'
              AND superseded_by IS NULL
            ORDER BY updated_at DESC
            LIMIT 500
          `).all(input.scope, input.kind, ownerKey, projectId, ticketPartitionKey) as unknown as MemoryRow[]

          let bestSim = 0
          for (const cand of candidates) {
            if (input.kind === 'retro' && sourceTicketId && cand.source_ticket_id && cand.source_ticket_id !== sourceTicketId) {
              continue
            }
            if (hasMemoryMergeConflict(title, content, cand.title, cand.content)) continue
            const sim = computeMemorySimilarity(title, content, cand.title, cand.content)
            if (sim >= MEMORY_SIMILARITY_THRESHOLD && sim > bestSim) {
              bestSim = sim
              existing = cand
              matchedBySimilarity = true
              matchedByTitle = false
            }
          }
        }

        if (existing) {
          const prev = rowToRecord(existing)
          const mergedTags = cleanStrings([...prev.tags, ...tags], 20, 40)
          const mergeNote = matchedBySimilarity ? `merged:${source}@${iso.slice(0, 10)}` : `updated:${source}@${iso.slice(0, 10)}`
          const mergedEvidence = cleanStrings([...(prev.evidence ?? []), ...evidence, mergeNote], 12, 300)
          const isIdenticalHash = existing.content_hash === contentHash
          const boostedConfidence = isIdenticalHash && source === 'auto_intent'
            ? Math.max(existing.confidence, confidence)
            : Math.min(1, Number((Math.max(existing.confidence, confidence) + 0.03).toFixed(4)))
          // 同标题显式保存直接使用新正文（修复短句改写被 0.7 长度比例丢弃的问题）；仅模糊相似自动学习合并时保留较完整表述
          const nextContent = matchedByTitle || !matchedBySimilarity
            ? content
            : (content.length >= prev.content.length * 0.7 ? content : prev.content)
          const nextContentHash = computeContentHash(nextContent)
          const nextPinned = input.pinned === true
            ? 1
            : input.pinned === false && !matchedBySimilarity && source !== 'auto_intent'
              ? 0
              : existing.pinned
          const nextRevision = nextContentHash !== existing.content_hash ? (existing.revision ?? 1) + 1 : (existing.revision ?? 1)

          this.db.prepare(`
            UPDATE memories
            SET kind = ?, content = ?, content_hash = ?, tags_json = ?, confidence = ?, pinned = ?,
                ticket_id = COALESCE(?, ticket_id),
                source_ticket_id = COALESCE(?, source_ticket_id),
                source = ?,
                ticket_outcome = COALESCE(?, ticket_outcome),
                acceptance_status = COALESCE(?, acceptance_status),
                user_feedback = COALESCE(?, user_feedback),
                effect = ?, load_when_json = ?, task_type = COALESCE(?, task_type),
                action_target_json = CASE WHEN ? != '{}' THEN ? ELSE action_target_json END,
                evidence_ref = COALESCE(?, evidence_ref),
                valid_until = COALESCE(?, valid_until),
                revision = ?,
                evidence_json = ?, updated_at = ?
            WHERE id = ?
          `).run(
            input.kind,
            nextContent,
            nextContentHash,
            JSON.stringify(mergedTags),
            boostedConfidence,
            nextPinned,
            ticketId,
            sourceTicketId,
            source,
            ticketOutcome,
            acceptanceStatus,
            userFeedback,
            effect,
            JSON.stringify(loadWhen),
            taskType,
            JSON.stringify(actionTarget ?? {}),
            JSON.stringify(actionTarget ?? {}),
            evidenceRef,
            validUntil,
            nextRevision,
            JSON.stringify(mergedEvidence),
            iso,
            existing.id,
          )
          if (nextPinned === 1) {
            this.enforceMaxPinned(MAX_ACTIVE_PINNED, existing.id, now)
          }
          if (nextContentHash !== existing.content_hash) {
            this.bumpScopeVersion({
              reason: 'update',
              memoryId: existing.id,
              ruleKey: existing.rule_key,
              ownerKey,
              projectId,
              ticketId,
            }, iso)
          }
          return this.get(existing.id)!
        }
      }

      const id = makeId()

      // 若存在被替代的旧记忆（或同作用域同 ruleKey 的旧版），先在同一事务内将旧记录停用，满足有效规则唯一索引
      if (supersedesId) {
        const oldRow = this.db.prepare('SELECT * FROM memories WHERE id = ?').get(supersedesId) as MemoryRow | undefined
        if (oldRow && revision === 1) {
          revision = (oldRow.revision ?? 1) + 1
        }
        this.db.prepare(`
          UPDATE memories
          SET superseded_by = ?, status = 'superseded', pinned = 0, updated_at = ?
          WHERE id = ?
        `).run(id, iso, supersedesId)
      }

      if (ruleKey && status === 'active') {
        this.db.prepare(`
          UPDATE memories
          SET superseded_by = ?, status = 'superseded', pinned = 0, updated_at = ?
          WHERE scope = ?
            AND COALESCE(owner_key, '') = COALESCE(?, '')
            AND COALESCE(project_id, '') = COALESCE(?, '')
            AND CASE WHEN scope = 'ticket' THEN COALESCE(ticket_id, '') ELSE '' END = ?
            AND rule_key = ?
            AND status = 'active'
            AND superseded_by IS NULL
        `).run(id, iso, input.scope, ownerKey, projectId, ticketPartitionKey, ruleKey)
      }

      this.db.prepare(`
        INSERT INTO memories (
          id, scope, kind, owner_key, audience, project_id, ticket_id, source_ticket_id, source_message_id,
          rule_key, revision, status, valid_until, load_when_json, task_type, action_target_json, effect, evidence_ref,
          title, content, content_hash, tags_json,
          confidence, pinned, use_count, last_used_at, source,
          ticket_outcome, acceptance_status, user_feedback, supersedes_id, superseded_by, evidence_json,
          taint_level, taint_origin,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)
      `).run(
        id,
        input.scope,
        input.kind,
        ownerKey,
        audience,
        projectId,
        ticketId,
        sourceTicketId,
        sourceMessageId,
        ruleKey,
        revision,
        status,
        validUntil,
        JSON.stringify(loadWhen),
        taskType,
        JSON.stringify(actionTarget ?? {}),
        effect,
        evidenceRef,
        title,
        content,
        contentHash,
        JSON.stringify(tags),
        confidence,
        inheritedPinned,
        source,
        ticketOutcome,
        acceptanceStatus,
        userFeedback,
        supersedesId,
        JSON.stringify(evidence),
        taint.taintLevel,
        taint.taintOrigin,
        iso,
        iso,
      )

      if (inheritedPinned === 1) {
        this.enforceMaxPinned(MAX_ACTIVE_PINNED, id, now)
      }

      if (status === 'active') {
        this.bumpScopeVersion({
          reason: supersedesId ? 'correct' : 'save',
          memoryId: id,
          ruleKey,
          ownerKey,
          projectId,
          ticketId,
        }, iso)
      }

      return this.get(id)!
    })
  }

  /** 用新约定纠正一条已有记忆，建立双向纠正链（`supersedesId` / `supersededBy`）并递增修订号。 */
  correct(
    oldId: string,
    patch: {
      title?: string
      content: string
      scope?: MemoryScope
      kind?: MemoryKind
      ownerKey?: string | null
      audience?: MemoryAudience
      projectId?: string | null
      ticketId?: string | null
      ruleKey?: string | null
      validUntil?: string | null
      loadWhen?: readonly MemoryLoadTrigger[]
      taskType?: string | null
      actionTarget?: MemoryActionTarget | null
      effect?: MemoryEffect
      evidenceRef?: string | null
      tags?: string[]
      pinned?: boolean
      userFeedback?: string
      source?: string
      sourceMessageId?: string | null
    },
    now = new Date(),
  ): MemoryRecord {
    return this.runInTransaction(() => {
      const prev = this.get(oldId)
      if (!prev) throw new Error(`找不到要纠正的旧记忆 ${oldId}`)
      return this.save({
        scope: patch.scope ?? prev.scope,
        kind: patch.kind ?? prev.kind,
        ownerKey: patch.ownerKey !== undefined ? patch.ownerKey : (prev.ownerKey ?? null),
        ...(patch.audience ?? prev.audience ? { audience: patch.audience ?? prev.audience } : {}),
        projectId: patch.projectId !== undefined ? patch.projectId : prev.projectId,
        ticketId: patch.ticketId !== undefined ? patch.ticketId : prev.ticketId,
        ...(prev.sourceTicketId ? { sourceTicketId: prev.sourceTicketId } : {}),
        ...(patch.sourceMessageId ? { sourceMessageId: patch.sourceMessageId } : {}),
        ruleKey: patch.ruleKey !== undefined ? patch.ruleKey : (prev.ruleKey ?? null),
        validUntil: patch.validUntil !== undefined ? patch.validUntil : (prev.validUntil ?? null),
        ...(patch.loadWhen ?? prev.loadWhen ? { loadWhen: patch.loadWhen ?? prev.loadWhen } : {}),
        taskType: patch.taskType !== undefined ? patch.taskType : (prev.taskType ?? null),
        ...(patch.actionTarget !== undefined ? { actionTarget: patch.actionTarget } : prev.actionTarget ? { actionTarget: prev.actionTarget } : {}),
        ...(patch.effect ?? prev.effect ? { effect: patch.effect ?? prev.effect } : {}),
        evidenceRef: patch.evidenceRef !== undefined ? patch.evidenceRef : (prev.evidenceRef ?? null),
        title: patch.title?.trim() || prev.title,
        content: patch.content,
        tags: patch.tags ?? prev.tags,
        confidence: 0.95,
        pinned: patch.pinned ?? prev.pinned,
        source: patch.source ?? 'user_correction',
        userFeedback: patch.userFeedback ?? `纠正旧记忆 ${oldId}`,
        supersedesId: oldId,
        evidence: [`supersedes:${oldId}`],
      }, now)
    })
  }

  /**
   * 立即撤销/忘掉一条记忆：停用记录（`status = 'revoked'`）、取消置顶、递增对应作用域规则版本并触发缓存失效。
   * 原记录保留历史审计痕迹，但绝不再作为现行规则召回。
   */
  revoke(
    id: string,
    opts: { reason?: string; source?: string } = {},
    now = new Date(),
  ): boolean {
    return this.runInTransaction(() => {
      const row = this.db.prepare('SELECT * FROM memories WHERE id = ?').get(id) as MemoryRow | undefined
      if (!row) return false
      const iso = now.toISOString()
      const feedback = opts.reason?.trim().slice(0, 1000) || row.user_feedback
      this.db.prepare(`
        UPDATE memories
        SET status = 'revoked',
            superseded_by = COALESCE(superseded_by, ?),
            pinned = 0,
            user_feedback = ?,
            updated_at = ?
        WHERE id = ?
      `).run(`revoked:${iso}`, feedback, iso, id)
      this.bumpScopeVersion({
        reason: 'revoke',
        memoryId: id,
        ruleKey: row.rule_key,
        ownerKey: row.owner_key,
        projectId: row.project_id,
        ticketId: row.ticket_id,
      }, iso)
      return true
    })
  }

  /**
   * 按指定范围撤销匹配的活跃记忆（供用户自然语言说“忘掉上次那条周报条数规定”时在可见范围内执行）。
   */
  revokeMatching(
    filter: {
      ownerKey?: string | null
      projectId?: string | null
      ticketId?: string | null
      ruleKey?: string | null
      query?: string
      reason?: string
    },
    now = new Date(),
  ): MemoryRecord[] {
    return this.runInTransaction(() => {
      const candidates = this.list({
        ...(filter.ownerKey ? { ownerKey: filter.ownerKey } : {}),
        ...(filter.projectId ? { projectId: filter.projectId } : {}),
        ...(filter.ticketId ? { ticketId: filter.ticketId } : {}),
        ...(filter.ruleKey ? { ruleKey: filter.ruleKey } : {}),
        ...(filter.query && !filter.ruleKey ? { q: filter.query } : {}),
        enforceVisibility: true,
        limit: 10,
      }).items

      const targets = filter.ruleKey
        ? candidates
        : candidates.slice(0, 1)

      const revokedRecords: MemoryRecord[] = []
      for (const item of targets) {
        if (this.revoke(item.id, { reason: filter.reason ?? '用户主动撤销规则' }, now)) {
          const after = this.get(item.id)
          if (after) revokedRecords.push(after)
        }
      }
      return revokedRecords
    })
  }

  /**
   * 按历史时间点查询当时生效的规则版本（仅在用户主动追溯如“上月怎么要求的”时调用）。
   */
  listHistorical(query: MemoryHistoricalQuery = {}): MemoryRecord[] {
    const where: string[] = ["status != 'quarantined'"]
    const params: (string | number)[] = []
    if (query.scope) {
      where.push('scope = ?')
      params.push(query.scope)
    }
    if (query.ownerKey) {
      where.push('(owner_key IS NULL OR owner_key = ?)')
      params.push(query.ownerKey)
    }
    if (query.projectId) {
      where.push('project_id = ?')
      params.push(query.projectId)
    }
    if (query.ticketId) {
      where.push('ticket_id = ?')
      params.push(query.ticketId)
    }
    if (query.ruleKey) {
      where.push('rule_key = ?')
      params.push(query.ruleKey)
    }
    if (query.asOf) {
      const asOfIso = query.asOf.toISOString()
      where.push('created_at <= ?')
      params.push(asOfIso)
      where.push('(valid_until IS NULL OR valid_until > ?)')
      params.push(asOfIso)
      where.push(`(
        superseded_by IS NULL
        OR updated_at > ?
        OR EXISTS (SELECT 1 FROM memories s WHERE s.id = memories.superseded_by AND s.created_at > ?)
      )`)
      params.push(asOfIso, asOfIso)
    }
    const limit = Math.max(1, Math.min(100, query.limit ?? 20))
    const rows = this.db.prepare(`
      SELECT * FROM memories
      WHERE ${where.join(' AND ')}
      ORDER BY revision DESC, created_at DESC
      LIMIT ?
    `).all(...params, limit) as unknown as MemoryRow[]
    return rows.map(rowToRecord)
  }

  get(id: string): MemoryRecord | undefined {
    const row = this.db.prepare('SELECT * FROM memories WHERE id = ?').get(id) as MemoryRow | undefined
    return row ? rowToRecord(row) : undefined
  }

  update(id: string, patch: MemoryUpdateInput, now = new Date()): MemoryRecord | undefined {
    return this.runInTransaction(() => {
      const cur = this.get(id)
      if (!cur) return undefined
      const title = patch.title !== undefined ? patch.title.trim().slice(0, 160) : cur.title
      const content = patch.content !== undefined ? patch.content.trim().slice(0, 8_000) : cur.content
      if (!title) throw new Error('记忆标题不能为空')
      if (!content) throw new Error('记忆内容不能为空')
      const scope = patch.scope ?? cur.scope
      const kind = patch.kind ?? cur.kind
      const ownerKey = patch.ownerKey !== undefined ? (patch.ownerKey?.trim() || null) : (cur.ownerKey ?? null)
      const projectId = patch.projectId !== undefined ? (patch.projectId?.trim() || null) : cur.projectId
      const ticketId = patch.ticketId !== undefined ? (patch.ticketId?.trim() || null) : cur.ticketId
      const missingScopeBinding = (scope === 'project' && !projectId) || (scope === 'ticket' && !ticketId)
      const status: MemoryStatus = missingScopeBinding
        ? 'quarantined'
        : (patch.status ?? cur.status ?? 'active')
      const audience: MemoryAudience = missingScopeBinding
        ? 'quarantine'
        : (patch.audience ?? cur.audience ?? (scope === 'project' ? 'project' : scope === 'ticket' ? 'ticket' : 'private'))
      const ruleKey = patch.ruleKey !== undefined ? (patch.ruleKey?.trim() || null) : (cur.ruleKey ?? null)
      const validUntil = patch.validUntil !== undefined ? (patch.validUntil?.trim() || null) : (cur.validUntil ?? null)
      const tags = patch.tags !== undefined ? cleanStrings(patch.tags, 20, 40) : cur.tags
      const effect = patch.effect ?? cur.effect ?? inferDefaultEffect(kind, tags)
      const loadWhen = patch.loadWhen !== undefined
        ? cleanLoadTriggers(patch.loadWhen)
        : (cur.loadWhen ?? inferDefaultLoadWhen(effect, kind))
      const taskType = patch.taskType !== undefined ? (patch.taskType?.trim() || null) : (cur.taskType ?? null)
      const actionTarget = patch.actionTarget !== undefined
        ? cleanActionTarget(patch.actionTarget)
        : cur.actionTarget
      const evidenceRef = patch.evidenceRef !== undefined ? (patch.evidenceRef?.trim() || null) : (cur.evidenceRef ?? null)
      const confidence = patch.confidence !== undefined
        ? Math.max(0.1, Math.min(1, Number(patch.confidence)))
        : cur.confidence
      const pinned = status === 'active'
        ? (patch.pinned !== undefined ? (patch.pinned ? 1 : 0) : (cur.pinned ? 1 : 0))
        : 0
      const userFeedback = patch.userFeedback !== undefined ? (patch.userFeedback?.trim().slice(0, 1000) || null) : (cur.userFeedback ?? null)
      const evidence = patch.evidence !== undefined ? cleanStrings(patch.evidence, 12, 300) : (cur.evidence ?? [])
      const nextRevision = (cur.revision ?? 1) + (patch.content !== undefined && content !== cur.content ? 1 : 0)
      const iso = now.toISOString()

      this.db.prepare(`
        UPDATE memories
        SET scope = ?, kind = ?, owner_key = ?, audience = ?, project_id = ?, ticket_id = ?,
            rule_key = ?, revision = ?, status = ?, valid_until = ?, load_when_json = ?,
            task_type = ?, action_target_json = ?, effect = ?, evidence_ref = ?,
            title = ?, content = ?, content_hash = ?, tags_json = ?,
            confidence = ?, pinned = ?, user_feedback = ?, evidence_json = ?, updated_at = ?
        WHERE id = ?
      `).run(
        scope,
        kind,
        ownerKey,
        audience,
        projectId,
        ticketId,
        ruleKey,
        nextRevision,
        status,
        validUntil,
        JSON.stringify(loadWhen),
        taskType,
        JSON.stringify(actionTarget ?? {}),
        effect,
        evidenceRef,
        title,
        content,
        computeContentHash(content),
        JSON.stringify(tags),
        confidence,
        pinned,
        userFeedback,
        JSON.stringify(evidence),
        iso,
        id,
      )
      if (pinned === 1) {
        this.enforceMaxPinned(MAX_ACTIVE_PINNED, id, now)
      }
      this.bumpScopeVersion({
        reason: 'update',
        memoryId: id,
        ruleKey,
        ownerKey,
        projectId,
        ticketId,
      }, iso)
      return this.get(id)
    })
  }

  /**
   * 强制限制全局活跃置顶数量不超过 `maxPinned`（默认 `MAX_ACTIVE_PINNED = 12`）：
   * 保护 `mandatory` / `redline` / `explicit_pin` 高优规则排在最后保底。
   */
  enforceMaxPinned(maxPinned = MAX_ACTIVE_PINNED, protectId?: string, now = new Date()): number {
    const cap = Math.max(0, Math.floor(maxPinned))
    const rows = this.db.prepare(`
      SELECT * FROM memories WHERE pinned = 1 AND status = 'active' AND superseded_by IS NULL
    `).all() as unknown as MemoryRow[]
    if (rows.length <= cap) return 0

    const nowMs = now.getTime()
    const candidates = rows
      .filter(r => r.id !== protectId)
      .map(r => {
        const { hotScore, recencyScore } = computeHotnessScore(r, nowMs)
        return {
          row: r,
          protectRank: protectedPinRank(r),
          hotScore,
          recencyScore,
        }
      })
      .sort((a, b) =>
        a.protectRank - b.protectRank
        || a.hotScore - b.hotScore
        || a.recencyScore - b.recencyScore
        || a.row.confidence - b.row.confidence
        || a.row.updated_at.localeCompare(b.row.updated_at)
        || a.row.id.localeCompare(b.row.id),
      )

    const needDemote = rows.length - cap
    const toDemote = candidates.slice(0, needDemote)
    if (toDemote.length === 0) return 0
    const stmt = this.db.prepare('UPDATE memories SET pinned = 0 WHERE id = ?')
    for (const item of toDemote) {
      stmt.run(item.row.id)
    }
    return toDemote.length
  }

  /**
   * 记忆整理与压缩归档（Compaction）：
   * 分桶严格包含 `scope | owner_key | kind | project_id | ticketPartitionKey | rule_key`，禁止跨工单或跨用户混并。
   */
  compact(opts: MemoryCompactOptions = {}, now = new Date()): MemoryCompactResult {
    return this.runInTransaction(() => {
      const maxActiveMemories = Math.max(12, Math.floor(opts.maxActiveMemories ?? 120))
      const maxPinned = Math.max(1, Math.floor(opts.maxPinned ?? MAX_ACTIVE_PINNED))
      const staleDays = Math.max(1, Math.floor(opts.staleDays ?? 30))
      const nowMs = now.getTime()
      const iso = now.toISOString()

      const activeBefore = this.stats().total
      let unpinnedCount = this.enforceMaxPinned(maxPinned, undefined, now)
      let mergedCount = 0
      let archivedCount = 0

      // 1. 合并同作用域下重复的 auto_intent 活跃条目（跳过带独立 rule_key 的不同规则）
      const autoRows = this.db.prepare(`
        SELECT * FROM memories
        WHERE status = 'active' AND superseded_by IS NULL AND source = 'auto_intent'
        ORDER BY pinned DESC, use_count DESC, confidence DESC, updated_at DESC
      `).all() as unknown as MemoryRow[]

      const groups = new Map<string, MemoryRow[]>()
      for (const r of autoRows) {
        const ticketPart = r.scope === 'ticket' ? (r.ticket_id ?? '') : ''
        const key = `${r.scope}|${r.owner_key ?? ''}|${r.kind}|${r.project_id ?? ''}|${ticketPart}|${r.rule_key ?? ''}`
        const list = groups.get(key)
        if (list) list.push(r)
        else groups.set(key, [r])
      }

      const updateMergedStmt = this.db.prepare(`
        UPDATE memories
        SET tags_json = ?, evidence_json = ?, use_count = ?, confidence = ?, pinned = ?, updated_at = ?
        WHERE id = ?
      `)
      const markSupersededStmt = this.db.prepare(`
        UPDATE memories SET superseded_by = ?, status = 'superseded', pinned = 0 WHERE id = ?
      `)

      for (const list of groups.values()) {
        const survivors: MemoryRow[] = []
        for (const cur of list) {
          let mergedInto: MemoryRow | undefined
          for (const surv of survivors) {
            if (hasMemoryMergeConflict(cur.title, cur.content, surv.title, surv.content)) continue
            if (computeMemorySimilarity(cur.title, cur.content, surv.title, surv.content) >= MEMORY_SIMILARITY_THRESHOLD) {
              mergedInto = surv
              break
            }
          }
          if (!mergedInto) {
            survivors.push(cur)
            continue
          }
          const mergedTags = cleanStrings([...parseStrings(mergedInto.tags_json), ...parseStrings(cur.tags_json)], 20, 40)
          const mergedEvidence = cleanStrings([
            ...parseStrings(mergedInto.evidence_json),
            ...parseStrings(cur.evidence_json),
            `compact:${cur.id}`,
          ], 12, 300)
          const nextUseCount = mergedInto.use_count + cur.use_count
          const nextConfidence = Math.min(1, Number((Math.max(mergedInto.confidence, cur.confidence) + 0.03).toFixed(4)))
          const nextPinned = mergedInto.pinned === 1 || cur.pinned === 1 ? 1 : 0
          mergedInto.tags_json = JSON.stringify(mergedTags)
          mergedInto.evidence_json = JSON.stringify(mergedEvidence)
          mergedInto.use_count = nextUseCount
          mergedInto.confidence = nextConfidence
          mergedInto.pinned = nextPinned
          updateMergedStmt.run(
            mergedInto.tags_json,
            mergedInto.evidence_json,
            nextUseCount,
            nextConfidence,
            nextPinned,
            iso,
            mergedInto.id,
          )
          markSupersededStmt.run(mergedInto.id, cur.id)
          mergedCount += 1
        }
      }

      // 2. 降级归档超过 staleDays 未命中且 useCount <= 1 的低置信度/自动碎片（永久豁免 mandatory / redline / explicit_pin）
      const archiveStmt = this.db.prepare(`
        UPDATE memories SET superseded_by = 'compact:archived', status = 'superseded', pinned = 0
        WHERE id = ? AND status = 'active' AND superseded_by IS NULL
      `)
      const unpinnedActive = this.db.prepare(`
        SELECT * FROM memories
        WHERE status = 'active' AND superseded_by IS NULL AND pinned = 0
        ORDER BY updated_at ASC
      `).all() as unknown as MemoryRow[]

      for (const r of unpinnedActive) {
        if (isProtectedPriorityMemory(r)) continue
        const refMs = Date.parse(r.last_used_at || r.updated_at) || nowMs
        const ageDays = Math.max(0, (nowMs - refMs) / 86_400_000)
        const isLowValueFragment = r.confidence < 0.9 || r.source === 'auto_intent' || r.source === 'auto_retro'
        if (ageDays >= staleDays && r.use_count <= 1 && isLowValueFragment) {
          archiveStmt.run(r.id)
          archivedCount += 1
        }
      }

      // 3. 若活跃总量仍超过 maxActiveMemories，按最冷排序归档超出的非置顶普通条目（永久豁免 mandatory / redline / explicit_pin）
      unpinnedCount += this.enforceMaxPinned(maxPinned, undefined, now)
      const activeMid = this.stats().total
      if (activeMid > maxActiveMemories) {
        const excess = activeMid - maxActiveMemories
        const coldList = (this.db.prepare(`
          SELECT * FROM memories WHERE status = 'active' AND superseded_by IS NULL AND pinned = 0
        `).all() as unknown as MemoryRow[])
          .filter(r => !isProtectedPriorityMemory(r))
          .map(r => ({ row: r, ...computeHotnessScore(r, nowMs) }))
          .sort((a, b) =>
            a.hotScore - b.hotScore
            || a.recencyScore - b.recencyScore
            || a.row.confidence - b.row.confidence
            || a.row.updated_at.localeCompare(b.row.updated_at),
          )
        for (const item of coldList.slice(0, excess)) {
          archiveStmt.run(item.row.id)
          archivedCount += 1
        }
      }

      const activeAfter = this.stats().total
      if (mergedCount + archivedCount + unpinnedCount > 0) {
        this.bumpScopeVersion({ reason: 'compact' }, iso)
      }
      return {
        compactedCount: mergedCount + archivedCount + unpinnedCount,
        mergedCount,
        archivedCount,
        unpinnedCount,
        activeBefore,
        activeAfter,
      }
    })
  }

  delete(id: string): boolean {
    return this.runInTransaction(() => {
      const prev = this.db.prepare('SELECT * FROM memories WHERE id = ?').get(id) as MemoryRow | undefined
      const res = this.db.prepare('DELETE FROM memories WHERE id = ?').run(id)
      const changed = Number(res.changes) > 0
      if (changed && prev) {
        this.bumpScopeVersion({
          reason: 'delete',
          memoryId: id,
          ruleKey: prev.rule_key,
          ownerKey: prev.owner_key,
          projectId: prev.project_id,
          ticketId: prev.ticket_id,
        }, new Date().toISOString())
      }
      return changed
    })
  }

  /**
   * 构造 SQL 层可见范围前置过滤条件，确保 FTS5、LIKE、置顶、最近记录等所有候选查询均先限定范围再排序。
   */
  private buildSqlVisibilityFilter(
    opts: {
      scopes?: readonly MemoryScope[]
      ownerKey?: string | null
      trustedOwner?: boolean
      projectId?: string | null
      ticketId?: string | null
      includeSuperseded?: boolean
      includeQuarantined?: boolean
      includeExpired?: boolean
      now?: Date
    },
    alias = 'm',
  ): { sql: string; params: (string | number)[] } {
    const p = alias ? `${alias}.` : ''
    const clauses: string[] = []
    const params: (string | number)[] = []

    if (!opts.includeQuarantined) {
      clauses.push(`${p}status != 'quarantined' AND COALESCE(${p}audience, 'private') != 'quarantine'`)
    }
    if (!opts.includeSuperseded) {
      clauses.push(`${p}superseded_by IS NULL AND ${p}status = 'active'`)
    }
    if (!opts.includeExpired) {
      const nowIso = (opts.now ?? new Date()).toISOString()
      clauses.push(`(${p}valid_until IS NULL OR ${p}valid_until > ?)`)
      params.push(nowIso)
    }

    const allowed = opts.scopes && opts.scopes.length > 0
      ? new Set<MemoryScope>(opts.scopes)
      : new Set<MemoryScope>(['user', 'project', 'ticket'])

    const scopeBranches: string[] = []
    if (allowed.has('user')) {
      if (opts.trustedOwner === false) {
        scopeBranches.push(`(${p}scope = 'user' AND ${p}audience = 'shared')`)
      } else if (opts.ownerKey?.trim()) {
        scopeBranches.push(`(${p}scope = 'user' AND (${p}owner_key IS NULL OR ${p}owner_key = ?))`)
        params.push(opts.ownerKey.trim())
      } else {
        scopeBranches.push(`(${p}scope = 'user' AND ${p}owner_key IS NULL)`)
      }
    }
    if (allowed.has('project') && opts.projectId?.trim()) {
      scopeBranches.push(`(${p}scope = 'project' AND ${p}project_id = ?)`)
      params.push(opts.projectId.trim())
    }
    if (allowed.has('ticket') && opts.ticketId?.trim()) {
      if (opts.projectId?.trim()) {
        scopeBranches.push(`(${p}scope = 'ticket' AND ${p}ticket_id = ? AND (${p}project_id IS NULL OR ${p}project_id = ?))`)
        params.push(opts.ticketId.trim(), opts.projectId.trim())
      } else {
        scopeBranches.push(`(${p}scope = 'ticket' AND ${p}ticket_id = ?)`)
        params.push(opts.ticketId.trim())
      }
    }

    if (scopeBranches.length === 0) {
      clauses.push('1 = 0')
    } else {
      clauses.push(`(${scopeBranches.join(' OR ')})`)
    }

    return { sql: clauses.join(' AND '), params }
  }

  list(query: MemoryListQuery = {}): { items: MemoryRecord[]; total: number } {
    const where: string[] = []
    const params: (string | number)[] = []

    if (query.enforceVisibility) {
      const vis = this.buildSqlVisibilityFilter({
        ...(query.scope ? { scopes: [query.scope] } : {}),
        ...(query.ownerKey !== undefined ? { ownerKey: query.ownerKey } : {}),
        ...(query.trustedOwner !== undefined ? { trustedOwner: query.trustedOwner } : {}),
        ...(query.projectId !== undefined ? { projectId: query.projectId } : {}),
        ...(query.ticketId !== undefined ? { ticketId: query.ticketId } : {}),
        ...(query.includeSuperseded !== undefined ? { includeSuperseded: query.includeSuperseded } : {}),
        ...(query.includeQuarantined !== undefined ? { includeQuarantined: query.includeQuarantined } : {}),
        ...(query.includeExpired !== undefined ? { includeExpired: query.includeExpired } : {}),
        ...(query.now ? { now: query.now } : {}),
      }, '')
      where.push(vis.sql)
      params.push(...vis.params)
    } else {
      if (query.status) {
        where.push('status = ?')
        params.push(query.status)
      } else {
        if (!query.includeQuarantined) {
          where.push("status != 'quarantined'")
        }
        if (!query.includeSuperseded) {
          where.push("superseded_by IS NULL AND status = 'active'")
        }
      }
      if (!query.includeExpired) {
        where.push('(valid_until IS NULL OR valid_until > ?)')
        params.push((query.now ?? new Date()).toISOString())
      }
      if (query.scope) { where.push('scope = ?'); params.push(query.scope) }
      if (query.ownerKey) { where.push('(owner_key IS NULL OR owner_key = ?)'); params.push(query.ownerKey) }
      if (query.projectId) { where.push('project_id = ?'); params.push(query.projectId) }
      if (query.ticketId) { where.push('(ticket_id = ? OR source_ticket_id = ?)'); params.push(query.ticketId, query.ticketId) }
    }

    if (query.kind) { where.push('kind = ?'); params.push(query.kind) }
    if (query.ruleKey) { where.push('rule_key = ?'); params.push(query.ruleKey) }
    if (query.taskType) { where.push('task_type = ?'); params.push(query.taskType) }
    if (query.effect) { where.push('effect = ?'); params.push(query.effect) }
    if (query.pinned !== undefined) { where.push('pinned = ?'); params.push(query.pinned ? 1 : 0) }
    const q = query.q?.trim()
    if (q) {
      where.push('(title LIKE ? OR content LIKE ? OR tags_json LIKE ? OR COALESCE(rule_key, \'\') LIKE ?)')
      const like = `%${q}%`
      params.push(like, like, like, like)
    }
    const clause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''
    const totalRow = this.db.prepare(`SELECT COUNT(*) AS c FROM memories ${clause}`).get(...params) as { c: number }
    const limit = Math.max(1, Math.min(200, query.limit ?? 50))
    const offset = Math.max(0, query.offset ?? 0)
    const rows = this.db.prepare(`
      SELECT * FROM memories ${clause}
      ORDER BY pinned DESC, updated_at DESC
      LIMIT ? OFFSET ?
    `).all(...params, limit, offset) as unknown as MemoryRow[]
    return { items: rows.map(rowToRecord), total: Number(totalRow.c) }
  }

  /**
   * 全库可见范围前置混合召回：
   * 所有 SQL 候选通路（FTS5 / LIKE / 置顶 / 项目与工单 / 最近记录）均先限定可见范围，再打分排序。
   */
  recall(opts: MemoryRecallOptions): MemoryRecord[] {
    const limit = Math.max(1, Math.min(20, opts.limit ?? 6))
    const now = opts.now ?? new Date()
    const nowMs = now.getTime()
    const terms = extractSearchTerms(opts.query)
    const visFilter = this.buildSqlVisibilityFilter({
      ...(opts.scopes ? { scopes: opts.scopes } : {}),
      ...(opts.ownerKey !== undefined ? { ownerKey: opts.ownerKey } : {}),
      ...(opts.trustedOwner !== undefined ? { trustedOwner: opts.trustedOwner } : {}),
      ...(opts.projectId !== undefined ? { projectId: opts.projectId } : {}),
      ...(opts.ticketId !== undefined ? { ticketId: opts.ticketId } : {}),
      ...(opts.includeSuperseded !== undefined ? { includeSuperseded: opts.includeSuperseded } : {}),
      ...(opts.includeQuarantined !== undefined ? { includeQuarantined: opts.includeQuarantined } : {}),
      ...(opts.includeExpired !== undefined ? { includeExpired: opts.includeExpired } : {}),
      now,
    }, 'm')

    const extraClauses: string[] = []
    const extraParams: (string | number)[] = []
    if (opts.taskType) {
      extraClauses.push('(m.task_type IS NULL OR m.task_type = ?)')
      extraParams.push(opts.taskType)
    }
    if (opts.effect) {
      extraClauses.push('m.effect = ?')
      extraParams.push(opts.effect)
    }
    const baseWhere = [visFilter.sql, ...extraClauses].join(' AND ')
    const baseParams = [...visFilter.params, ...extraParams]

    const candidateMap = new Map<string, MemoryRow>()
    const addRows = (rows: MemoryRow[]): void => {
      for (const r of rows) candidateMap.set(r.id, r)
    }

    // 1) FTS5 倒排命中（前置可见范围过滤）
    const ftsHitIds = new Set<string>()
    if (this.ftsEnabled && terms.length > 0) {
      const ftsExpr = buildFtsQuery(terms)
      if (ftsExpr) {
        try {
          const hitRows = this.db.prepare(`
            SELECT m.* FROM memories_fts f
            JOIN memories m ON m.rowid = f.rowid
            WHERE memories_fts MATCH ? AND ${baseWhere}
            LIMIT 80
          `).all(ftsExpr, ...baseParams) as unknown as MemoryRow[]
          for (const h of hitRows) ftsHitIds.add(h.id)
          addRows(hitRows)
        } catch {
          // 语法降级至下方 LIKE 检索
        }
      }
    }

    // 2) SQL LIKE 关键词直查（前置可见范围过滤）
    const rawNeedle = opts.query.trim()
    const likeTerms = [...new Set([
      ...(rawNeedle.length >= 2 && rawNeedle.length <= 60 ? [rawNeedle] : []),
      ...terms.filter(t => t.length >= 2).sort((a, b) => b.length - a.length).slice(0, 8),
    ])]
    if (likeTerms.length > 0) {
      const parts: string[] = []
      const likeParams: string[] = []
      for (const lt of likeTerms) {
        parts.push('(m.title LIKE ? OR m.content LIKE ? OR m.tags_json LIKE ? OR COALESCE(m.rule_key, \'\') LIKE ?)')
        const pat = `%${lt}%`
        likeParams.push(pat, pat, pat, pat)
      }
      const likeRows = this.db.prepare(`
        SELECT m.* FROM memories m
        WHERE (${parts.join(' OR ')}) AND ${baseWhere}
        ORDER BY m.pinned DESC, m.updated_at DESC
        LIMIT 120
      `).all(...likeParams, ...baseParams) as unknown as MemoryRow[]
      addRows(likeRows)
    }

    // 3) 可见范围内的置顶项 + 当前工单/项目记录 + 最近活跃记录
    if (opts.includePinned !== false) {
      const pinnedRows = this.db.prepare(`
        SELECT m.* FROM memories m WHERE m.pinned = 1 AND ${baseWhere} ORDER BY m.updated_at DESC LIMIT 50
      `).all(...baseParams) as unknown as MemoryRow[]
      addRows(pinnedRows)
    }

    if (opts.ticketId) {
      const ticketRows = this.db.prepare(`
        SELECT m.* FROM memories m WHERE m.ticket_id = ? AND ${baseWhere} ORDER BY m.pinned DESC, m.updated_at DESC LIMIT 60
      `).all(opts.ticketId, ...baseParams) as unknown as MemoryRow[]
      addRows(ticketRows)
    }

    if (opts.projectId) {
      const projRows = this.db.prepare(`
        SELECT m.* FROM memories m WHERE m.project_id = ? AND ${baseWhere} ORDER BY m.pinned DESC, m.updated_at DESC LIMIT 100
      `).all(opts.projectId, ...baseParams) as unknown as MemoryRow[]
      addRows(projRows)
    }

    const recentRows = this.db.prepare(`
      SELECT m.* FROM memories m WHERE ${baseWhere} ORDER BY m.updated_at DESC LIMIT 100
    `).all(...baseParams) as unknown as MemoryRow[]
    addRows(recentRows)

    const visCtx: MemoryVisibilityContext = {
      ...(opts.ownerKey !== undefined ? { ownerKey: opts.ownerKey } : {}),
      ...(opts.trustedOwner !== undefined ? { trustedOwner: opts.trustedOwner } : {}),
      ...(opts.projectId !== undefined ? { projectId: opts.projectId } : {}),
      ...(opts.ticketId !== undefined ? { ticketId: opts.ticketId } : {}),
      ...(opts.includeSuperseded !== undefined ? { includeSuperseded: opts.includeSuperseded } : {}),
      ...(opts.includeQuarantined !== undefined ? { includeQuarantined: opts.includeQuarantined } : {}),
      ...(opts.includeExpired !== undefined ? { includeExpired: opts.includeExpired } : {}),
      now,
    }

    const scored: { rec: MemoryRecord; score: number }[] = []

    for (const row of candidateMap.values()) {
      const rec = rowToRecord(row)
      if (!isMemoryVisible(rec, visCtx)) continue

      const titleL = rec.title.toLowerCase()
      const contentL = rec.content.toLowerCase()
      const tagsL = rec.tags.map(t => t.toLowerCase())
      const ruleL = (rec.ruleKey ?? '').toLowerCase()

      let lexicalScore = 0
      let lexicalHit = false
      if (ftsHitIds.has(rec.id)) {
        lexicalScore += 2.0
        lexicalHit = true
      }
      if (rawNeedle.length >= 2) {
        const nl = rawNeedle.toLowerCase()
        if (titleL.includes(nl)) { lexicalScore += 4.0; lexicalHit = true }
        else if (contentL.includes(nl)) { lexicalScore += 2.8; lexicalHit = true }
      }
      for (const term of terms) {
        const termWeight = term.length >= 6 && /^[a-z0-9_.-]+$/.test(term) ? 2.2 : 1.0
        if (titleL.includes(term)) { lexicalScore += 2.6 * termWeight; lexicalHit = true }
        if (tagsL.some(t => t.includes(term)) || (ruleL && ruleL.includes(term))) { lexicalScore += 2.1 * termWeight; lexicalHit = true }
        if (contentL.includes(term)) { lexicalScore += 1.0 * termWeight; lexicalHit = true }
      }
      if (opts.taskType && rec.taskType === opts.taskType) {
        lexicalScore += 2.4
        lexicalHit = true
      }

      const includePinned = opts.includePinned ?? true
      const isTicketExact = Boolean(opts.ticketId && rec.scope === 'ticket' && rec.ticketId === opts.ticketId)
      const isProjectExact = Boolean(opts.projectId && rec.scope === 'project' && rec.projectId === opts.projectId)
      if (
        terms.length > 0
        && !lexicalHit
        && !(rec.pinned && includePinned)
        && !(isTicketExact && opts.minScore === undefined)
        && !(isProjectExact && opts.minScore === undefined)
      ) {
        continue
      }

      const scopeBoost = isTicketExact
        ? 1.5
        : isProjectExact
          ? 1.35
          : rec.scope === 'user'
            ? 1.1
            : 1.0
      const refMs = Date.parse(rec.lastUsedAt || rec.updatedAt) || nowMs
      const ageDays = Math.max(0, (nowMs - refMs) / 86_400_000)
      const recencyDecay = Math.max(0.55, 1 / (1 + ageDays / 60))
      const confidenceFactor = 0.5 + 0.5 * rec.confidence

      let score = lexicalScore * scopeBoost * recencyDecay * confidenceFactor
      if (rec.pinned && includePinned) score += 1.6
      if (isTicketExact && (lexicalHit || opts.minScore === undefined)) score += 1.0
      else if (isProjectExact && (lexicalHit || opts.minScore === undefined)) score += 0.8
      if (rec.scope === 'user' && rec.kind === 'preference' && rec.pinned && includePinned) score += 0.5
      if ((rec.supersedesId || (rec.revision ?? 1) > 1) && lexicalHit) score += 0.8

      if (opts.minScore !== undefined && score < opts.minScore) {
        continue
      }
      if (score <= 0) continue

      scored.push({ rec, score })
    }

    scored.sort((a, b) => b.score - a.score || b.rec.updatedAt.localeCompare(a.rec.updatedAt))
    const picked = scored.slice(0, limit).map(s => s.rec)
    if (opts.recordUse && picked.length > 0) {
      this.markUsed(picked.map(r => r.id), now)
    }
    return picked
  }

  markUsed(ids: readonly string[], now = new Date()): void {
    if (ids.length === 0) return
    const iso = now.toISOString()
    const uniqueIds = [...new Set(ids)]
    const stmt = this.db.prepare('UPDATE memories SET use_count = use_count + 1, last_used_at = ? WHERE id = ?')
    for (const id of uniqueIds) stmt.run(iso, id)
  }

  /** 列出所有因不可信来源（网页/邮件/外源文档）或缺失作用域而被污点隔离的记忆。 */
  listQuarantined(limit = 100): MemoryRecord[] {
    const cap = Math.max(1, Math.min(200, limit))
    const rows = this.db.prepare(`
      SELECT * FROM memories
      WHERE status = 'quarantined' OR taint_level = 'untrusted' OR audience = 'quarantine'
      ORDER BY updated_at DESC
      LIMIT ?
    `).all(cap) as unknown as MemoryRow[]
    return rows.map(rowToRecord)
  }

  /** 由主人人工审查并解除单条记忆的污点隔离（转正为可信 active 状态）。 */
  verifyTaint(id: string, actor = 'owner', now = new Date()): MemoryRecord | undefined {
    const existing = this.get(id)
    if (!existing) return undefined
    const missingScope = (existing.scope === 'project' && !existing.projectId) || (existing.scope === 'ticket' && !existing.ticketId)
    if (missingScope) {
      throw new Error('该记忆缺少归属项目或工单 ID，无法直接解除隔离')
    }
    const iso = now.toISOString()
    const nextAudience: MemoryAudience = existing.scope === 'project'
      ? 'project'
      : existing.scope === 'ticket'
        ? 'ticket'
        : 'private'
    this.runInTransaction(() => {
      this.db.prepare(`
        UPDATE memories
        SET status = 'active',
            audience = ?,
            taint_level = 'verified',
            taint_verified_at = ?,
            taint_verified_by = ?,
            updated_at = ?
        WHERE id = ?
      `).run(nextAudience, iso, actor.trim().slice(0, 60) || 'owner', iso, id)
      this.bumpScopeVersion({
        reason: 'update',
        memoryId: id,
        ruleKey: existing.ruleKey ?? null,
        ownerKey: existing.ownerKey ?? null,
        projectId: existing.projectId,
        ticketId: existing.ticketId,
      }, iso)
    })
    return this.get(id)
  }

  stats(): {
    total: number
    pinned: number
    superseded: number
    revoked: number
    quarantined: number
    byScope: Record<MemoryScope, number>
    ftsEnabled: boolean
  } {
    const rows = this.db.prepare(`
      SELECT scope, COUNT(*) AS c, SUM(pinned) AS p
      FROM memories
      WHERE status = 'active' AND superseded_by IS NULL
      GROUP BY scope
    `).all() as unknown as {
      scope: string; c: number; p: number | null
    }[]
    const supRow = this.db.prepare("SELECT COUNT(*) AS c FROM memories WHERE superseded_by IS NOT NULL OR status IN ('superseded', 'revoked')").get() as { c: number }
    const revRow = this.db.prepare("SELECT COUNT(*) AS c FROM memories WHERE status = 'revoked'").get() as { c: number }
    const quarRow = this.db.prepare("SELECT COUNT(*) AS c FROM memories WHERE status = 'quarantined'").get() as { c: number }
    const byScope: Record<MemoryScope, number> = { user: 0, project: 0, ticket: 0 }
    let total = 0
    let pinned = 0
    for (const r of rows) {
      const c = Number(r.c)
      total += c
      pinned += Number(r.p ?? 0)
      if (r.scope === 'user' || r.scope === 'project' || r.scope === 'ticket') byScope[r.scope] = c
    }
    return {
      total,
      pinned,
      superseded: Number(supRow.c),
      revoked: Number(revRow.c),
      quarantined: Number(quarRow.c),
      byScope,
      ftsEnabled: this.ftsEnabled,
    }
  }
}
