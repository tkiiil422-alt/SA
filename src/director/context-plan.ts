/**
 * Director 按需上下文组装与分区预算引擎（方案 V2 第一章、第四章、第五章）。
 *
 * 硬性分区规则：
 * 1. 常驻个人基础习惯（`habitsSection`）：仅跨任务习惯，日常目标 <= 200 token，硬上限 <= 400 token（含标题与格式），允许 0；
 * 2. 必要约束与待解决事项（`mandatorySection`）：与可选记忆独立计量，绝不因 150 条习惯或可选 4 条上限被挤掉；
 * 3. 本轮可选记忆（`optionalMemoriesSection`）：默认 0 条，命中才加载，常规最多 4 条，硬上限 <= 600 token（含标题与格式）；
 * 4. 技能按需发现（`skillsBodySection` / `skillsIndexSection`）：问候不扫描技能库；无匹配时 0 目录 0 正文；
 *    弱匹配最多 3 条短索引；单技能明确点名只取 1 项且不重复列目录；常规强匹配最多 2 项；
 * 5. 跨来源统一去重：跨强制约束、常驻习惯、可选召回、旧会话摘要与历史工具消息去重，同一事实最多保留 1 份；
 * 6. 预算裁剪后再计数：候选查询一律 `recordUse: false`，仅在 `recordUse === true` 时对最终入选条目计数一次。
 */
import {
  computeTextSimilarity,
  isMemoryVisible,
  MIN_RECALL_SCORE,
  normalizeSimilarityText,
  type MemoryKind,
  type MemoryRecord,
  type MemoryScope,
  type MemoryStore,
} from '../memory/store.ts'
import type { DirectorTurnIntentKind, EphemeralTurnDirective } from '../plugins/types.ts'
import type { SkillStore } from '../skills/store.ts'
import {
  analyzeUserIntent,
  inferTaskTypeFromText,
  type KnownProjectRef,
  type UserIntentAnalysis,
} from './intent-learner.ts'
import type { AgentMessage, ToolDefinition } from './llm.ts'
import type { DirectorFollowup, DirectorSession, DirectorStore, PendingAction } from './store.ts'
import { buildDirectorSystemPrompt } from './prompt.ts'

export const HABIT_TARGET_TOKENS = 200
export const HABIT_MAX_TOKENS = 400
export const OPTIONAL_MEMORY_TARGET_TOKENS = 300
export const OPTIONAL_MEMORY_MAX_TOKENS = 600
export const OPTIONAL_MEMORY_MAX_ITEMS = 4
export const SKILL_WEAK_INDEX_MAX_ITEMS = 3
export const SKILL_STRONG_MAX_ITEMS = 2
export const SKILL_L2_ITEM_MAX_CHARS = 1_600
export const SKILL_L2_TOTAL_MAX_CHARS = 2_800

const SCOPE_LABEL: Record<MemoryScope, string> = { user: '全局', project: '项目', ticket: '工单' }
const KIND_LABEL: Record<MemoryKind, string> = {
  preference: '偏好',
  fact: '事实',
  pitfall: '避坑',
  decision: '决策',
  retro: '复盘',
}

export interface ContextSelectionDecision {
  id: string
  source: 'memory' | 'skill' | 'session_constraint' | 'ephemeral'
  included: boolean
  actuallySent?: boolean
  partition?: 'mandatory' | 'habits' | 'optional_memory' | 'skill_body' | 'skill_index'
  reason: string
}

export interface ContextPlanPartitionReport {
  tokenMethod: 'estimated'
  actuallySent: boolean
  baseSystemTokens: number
  habitsTokens: number
  mandatoryTokens: number
  optionalMemoryTokens: number
  skillsTokens: number
  summaryTokens: number
  liveSnapshotTokens: number
  otherPluginsTokens: number
  toolsTokens: number
  historyTokens: number
  totalInputTokens: number
  utf8Bytes: number
  skillsScanned: boolean
  decisions: ContextSelectionDecision[]
}

export interface ContextPlanSections {
  habitsSection: string
  mandatorySection: string
  optionalMemoriesSection: string
  skillsIndexSection: string
  skillsBodySection: string
  combinedMemorySkillSection: string
  sanitizedSummary: string
}

export interface ContextPlanFlags {
  /** 可独立关闭新按需记忆排序（回滚时仍保留范围隔离、撤销过滤与强制约束保底）。 */
  enableOnDemandMemory?: boolean
  /** `enableOnDemandMemory` 的回滚开关别名。 */
  enableV2Ranking?: boolean
  /** 可独立关闭按需技能局部发现。 */
  enableSkillDiscovery?: boolean
  /** `enableSkillDiscovery` 的回滚开关别名。 */
  enableOnDemandSkills?: boolean
}

export interface PlanDirectorMemoryInput {
  userMessage: string
  channel: 'wechat' | 'web' | 'feishu' | 'qq'
  userId: string
  ownerKey?: string
  trustedOwner?: boolean
  projectId?: string | null
  ticketId?: string | null
  focusTicketId?: string | null
  intentKind?: DirectorTurnIntentKind
  taskType?: string | null
  ephemeralDirectives?: readonly EphemeralTurnDirective[]
  session?: DirectorSession
  memories?: MemoryStore
  skills?: SkillStore
  store?: DirectorStore
  knownProjects?: readonly KnownProjectRef[]
  getTicketSummary?: (ticketId: string) => { title: string; projectId?: string } | undefined
  recordUse?: boolean
  flags?: ContextPlanFlags
  featureFlags?: ContextPlanFlags
  now?: Date
}

export interface PlanDirectorContextInput extends PlanDirectorMemoryInput {
  session: DirectorSession
  pendingActions?: readonly PendingAction[]
  pendingFollowups?: readonly DirectorFollowup[]
  extraPrompt?: string
  confirmHighRisk?: boolean
  systemAutonomy?: 'confirm_all' | 'confirm_destructive' | 'full'
  sessionContext?: Parameters<typeof buildDirectorSystemPrompt>[0]['sessionContext']
  liveSnapshot?: string
  routingAdvice?: string
  otherPluginSections?: readonly string[]
  /** Production registry allocates whole optional partitions after reserving core plugin space. */
  collectPlugins?: (optional: readonly string[]) => { sections: string[]; acceptedMemory?: string[] }
  thinkingLevel?: Parameters<typeof buildDirectorSystemPrompt>[0]['thinkingLevel']
  omitToolCheatSheet?: boolean
  messages?: readonly AgentMessage[]
  tools?: readonly ToolDefinition[]
  intentAnalysis?: UserIntentAnalysis
  actuallySent?: boolean
}

export interface PlannedMemoryAndSkillsResult {
  intentKind: DirectorTurnIntentKind
  taskType: string | null
  readOnly: boolean
  quotedOrHypothetical: boolean
  resolvedProjectId: string | undefined
  resolvedTicketId: string | undefined
  sections: ContextPlanSections
  selectedMandatoryIds: string[]
  selectedHabitIds: string[]
  selectedOptionalIds: string[]
  selectedSkillIds: string[]
  selectedSkillSlugs: string[]
  indexedSkillCount: number
  skillsScanned: boolean
  decisions: ContextSelectionDecision[]
  dedupFingerprints: Array<{ id: string; normContent: string; rawContent: string; markers: string[] }>
}

export interface PlanDirectorContextResult extends PlannedMemoryAndSkillsResult {
  system: string
  messages: AgentMessage[]
  tools: readonly ToolDefinition[]
  report: ContextPlanPartitionReport
}

/** 与项目 `estimateTextTokens` 一致的中英混合 Token 估算器（标注 `estimated`）。 */
export function estimatePlanTokens(text: string): number {
  if (!text) return 0
  let cjk = 0
  let nonCjk = 0
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (
      (code >= 0x4e00 && code <= 0x9fff)
      || (code >= 0x3400 && code <= 0x4dbf)
      || (code >= 0x3000 && code <= 0x30ff)
      || (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk += 1
    } else {
      nonCjk += 1
    }
  }
  return Math.ceil(cjk + nonCjk * 0.35)
}

function utf8ByteLength(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

function extractBracketMarkers(text: string): string[] {
  const out: string[] = []
  for (const m of text.matchAll(/\[[A-Z0-9_:-]{4,40}\]/g)) {
    out.push(m[0])
  }
  return out
}

/**
 * 判断一条 `scope === 'user'` 记忆是否属于跨所有任务生效的基础个人习惯：
 * - 显式标注 `effect === 'habit'` 或 `loadWhen` 含 `'always'`；
 * - 或历史遗留无 `taskType` 的置顶个人偏好，且标题/正文不属于具体业务领域（如周报、日报、发版、发票、编码工具）。
 * 置顶的“周报只写三条”会因识别出 `weekly_report` 任务类型而归回按需加载，绝不混入常驻习惯。
 */
export function isCrossTaskPersonalHabit(rec: MemoryRecord): boolean {
  if (rec.scope !== 'user' || rec.effect === 'mandatory') return false
  if (rec.taskType) return false
  const inferredTask = inferTaskTypeFromText(`${rec.title} ${rec.content}`)
  if (inferredTask !== null) return false
  if (rec.effect === 'habit' || rec.loadWhen?.includes('always')) return true
  if (rec.kind === 'preference' && rec.pinned) return true
  return false
}

function formatCompactMemoryLine(rec: MemoryRecord, maxChars: number): string {
  const cleanBody = rec.content.replace(/\s+/g, ' ').trim()
  const clipped = cleanBody.length <= maxChars ? cleanBody : `${cleanBody.slice(0, maxChars - 1)}…`
  const ev = rec.evidenceRef ? ` [证据:${rec.evidenceRef}]` : ''
  return `- [${SCOPE_LABEL[rec.scope]}·${KIND_LABEL[rec.kind]}] **${rec.title}**：${clipped}${ev}`
}

function packLinesWithinTokenCap(
  header: string,
  candidates: ReadonlyArray<{ id: string; line: string }>,
  maxTokens: number,
  maxItems?: number,
): { section: string; includedIds: string[]; excludedIds: string[] } {
  if (candidates.length === 0) return { section: '', includedIds: [], excludedIds: [] }
  const lines: string[] = [header]
  const includedIds: string[] = []
  const excludedIds: string[] = []

  for (const cand of candidates) {
    if (maxItems !== undefined && includedIds.length >= maxItems) {
      excludedIds.push(cand.id)
      continue
    }
    const trial = [...lines, cand.line].join('\n')
    if (estimatePlanTokens(trial) <= maxTokens) {
      lines.push(cand.line)
      includedIds.push(cand.id)
    } else {
      excludedIds.push(cand.id)
    }
  }

  if (includedIds.length === 0) {
    return { section: '', includedIds: [], excludedIds: candidates.map(c => c.id) }
  }
  return { section: lines.join('\n'), includedIds, excludedIds }
}

function deduplicateMemoryRecords(records: readonly MemoryRecord[], allowFuzzy = true): {
  kept: MemoryRecord[]
  dropped: Array<{ id: string; reason: string }>
} {
  const byRuleGroup = new Map<string, MemoryRecord>()
  const noRuleList: MemoryRecord[] = []
  const dropped: Array<{ id: string; reason: string }> = []

  for (const rec of records) {
    if (rec.ruleKey) {
      const groupKey = `${rec.scope}|${rec.ownerKey ?? ''}|${rec.projectId ?? ''}|${rec.scope === 'ticket' ? (rec.ticketId ?? '') : ''}|${rec.ruleKey}`
      const prev = byRuleGroup.get(groupKey)
      if (!prev) {
        byRuleGroup.set(groupKey, rec)
      } else {
        const prevRev = prev.revision ?? 1
        const curRev = rec.revision ?? 1
        if (curRev > prevRev || (curRev === prevRev && rec.updatedAt > prev.updatedAt)) {
          dropped.push({ id: prev.id, reason: `superseded_by_newer_revision:${rec.id}` })
          byRuleGroup.set(groupKey, rec)
        } else {
          dropped.push({ id: rec.id, reason: `duplicate_older_revision:${prev.id}` })
        }
      }
    } else {
      noRuleList.push(rec)
    }
  }

  const ordered = [...byRuleGroup.values(), ...noRuleList]
  const kept: MemoryRecord[] = []
  const seenIds = new Set<string>()
  const seenNorms: string[] = []

  for (const rec of ordered) {
    if (seenIds.has(rec.id)) {
      dropped.push({ id: rec.id, reason: 'duplicate_id' })
      continue
    }
    const norm = normalizeSimilarityText(rec.content)
    const isContentDup = norm.length > 0 && seenNorms.some(prevNorm =>
      prevNorm === norm || (allowFuzzy && norm.length >= 12 && computeTextSimilarity(prevNorm, norm) >= 0.88),
    )
    if (isContentDup) {
      dropped.push({ id: rec.id, reason: 'duplicate_normalized_content' })
      continue
    }
    seenIds.add(rec.id)
    if (norm) seenNorms.push(norm)
    kept.push(rec)
  }

  return { kept, dropped }
}

/**
 * 规划记忆与技能分区（可供 `memory-skills` 插件与 `planDirectorContext` 共用）。
 */
export function planDirectorMemoryAndSkills(input: PlanDirectorMemoryInput): PlannedMemoryAndSkillsResult {
  const now = input.now ?? new Date()
  const rawMessage = input.userMessage?.trim() ?? ''
  const trustedOwner = input.trustedOwner ?? (!input.userId.startsWith('group:') && input.userId !== 'anonymous')
  const ownerKey = input.ownerKey ?? (trustedOwner ? input.userId : undefined)

  // 解析项目与工单归属；若显式选择的 projectId 与旧 focusTicketId 所属项目冲突，隔离旧 focus 防止串项目
  const explicitProjectId = input.projectId?.trim() || undefined
  const sessionPrefProject = typeof input.session?.preferences?.projectId === 'string' && input.session.preferences.projectId.trim()
    ? input.session.preferences.projectId.trim()
    : undefined
  const rawFocusTicket = input.ticketId?.trim() || input.focusTicketId?.trim() || input.session?.focusTicketId?.trim() || undefined
  const focusTicketProject = rawFocusTicket ? input.getTicketSummary?.(rawFocusTicket)?.projectId : undefined

  const baseProjectId = explicitProjectId ?? sessionPrefProject ?? focusTicketProject
  const focusConflictsWithProject = Boolean(explicitProjectId && focusTicketProject && explicitProjectId !== focusTicketProject)
  const resolvedTicketId = focusConflictsWithProject ? undefined : rawFocusTicket

  const analysis = analyzeUserIntent(rawMessage, {
    ...(input.knownProjects ? { knownProjects: input.knownProjects } : {}),
    currentProjectId: baseProjectId ?? null,
  })
  const intentKind = input.intentKind ?? (rawMessage ? analysis.intentKind : 'chat')
  const taskType = input.taskType !== undefined ? input.taskType : analysis.taskType
  const resolvedProjectId = analysis.projectId ?? baseProjectId
  const ephemeralDirectives = input.ephemeralDirectives ?? analysis.ephemeralDirectives
  const overriddenRuleKeys = new Set(
    ephemeralDirectives.map(d => d.ruleKey).filter((k): k is string => Boolean(k)),
  )

  const visCtx = {
    ...(ownerKey ? { ownerKey } : {}),
    trustedOwner,
    ...(resolvedProjectId ? { projectId: resolvedProjectId } : {}),
    ...(resolvedTicketId ? { ticketId: resolvedTicketId } : {}),
    now,
  }

  const decisions: ContextSelectionDecision[] = []
  const userNorm = normalizeSimilarityText(rawMessage)

  // 1. 常驻个人基础习惯（<= 400 token，允许 0）
  const userVisiblePrefs = trustedOwner && input.memories
    ? input.memories.list({
        scope: 'user',
        ...(ownerKey ? { ownerKey } : {}),
        trustedOwner,
        enforceVisibility: true,
        now,
        limit: 160,
      }).items.filter(m => isMemoryVisible(m, visCtx) && isCrossTaskPersonalHabit(m))
    : []

  const dedupedHabits = deduplicateMemoryRecords(userVisiblePrefs)
  for (const d of dedupedHabits.dropped) {
    decisions.push({ id: d.id, source: 'memory', included: false, partition: 'habits', reason: d.reason })
  }
  const sortedHabits = [...dedupedHabits.kept]
    .filter(m => {
      if (m.ruleKey && overriddenRuleKeys.has(m.ruleKey)) {
        decisions.push({ id: m.id, source: 'memory', included: false, partition: 'habits', reason: 'overridden_by_ephemeral_directive' })
        return false
      }
      const mNorm = normalizeSimilarityText(m.content)
      if (userNorm && mNorm.length >= 10 && userNorm.includes(mNorm)) {
        decisions.push({ id: m.id, source: 'memory', included: false, partition: 'habits', reason: 'already_stated_in_user_message' })
        return false
      }
      return true
    })
    .sort((a, b) =>
      Number(b.pinned) - Number(a.pinned)
      || (b.revision ?? 1) - (a.revision ?? 1)
      || b.confidence - a.confidence
      || b.useCount - a.useCount
      || b.updatedAt.localeCompare(a.updatedAt),
    )

  const habitPack = packLinesWithinTokenCap(
    '### 常驻个人基础习惯（估算 ≤400 token）',
    sortedHabits.map(m => ({ id: m.id, line: formatCompactMemoryLine(m, 140) })),
    HABIT_MAX_TOKENS,
  )
  for (const id of habitPack.includedIds) {
    decisions.push({ id, source: 'memory', included: true, partition: 'habits', reason: 'cross_task_always_habit' })
  }
  for (const id of habitPack.excludedIds) {
    decisions.push({ id, source: 'memory', included: false, partition: 'habits', reason: 'habit_budget_400_exceeded' })
  }

  // 独立问候快速收口：不加载业务偏好、项目避坑、历史摘要、实时快照，也不扫描技能库！
  if (intentKind === 'greeting') {
    if (input.recordUse && habitPack.includedIds.length > 0) {
      input.memories?.markUsed(habitPack.includedIds, now)
    }
    const selectedHabitRecords = sortedHabits.filter(m => habitPack.includedIds.includes(m.id))
    return {
      intentKind,
      taskType: null,
      readOnly: true,
      quotedOrHypothetical: false,
      resolvedProjectId,
      resolvedTicketId,
      sections: {
        habitsSection: habitPack.section,
        mandatorySection: '',
        optionalMemoriesSection: '',
        skillsIndexSection: '',
        skillsBodySection: '',
        combinedMemorySkillSection: habitPack.section,
        sanitizedSummary: '',
      },
      selectedMandatoryIds: [],
      selectedHabitIds: habitPack.includedIds,
      selectedOptionalIds: [],
      selectedSkillIds: [],
      selectedSkillSlugs: [],
      indexedSkillCount: 0,
      skillsScanned: false,
      decisions,
      dedupFingerprints: selectedHabitRecords.map(r => ({
        id: r.id,
        normContent: normalizeSimilarityText(r.content),
        rawContent: r.content.trim(),
        markers: extractBracketMarkers(r.content),
      })),
    }
  }

  // 2. 必要强制约束与本轮临时要求（独立保底，不受可选 4 条 / 600 token 挤出）
  // Page through every visible hard rule; similar wording can still mean different limits.
  const rawMandatory: MemoryRecord[] = []
  if (input.memories) {
    let offset = 0
    for (;;) {
      const page = input.memories.list({ ...visCtx, effect: 'mandatory', enforceVisibility: true, limit: 200, offset })
      rawMandatory.push(...page.items.filter(m => isMemoryVisible(m, visCtx)))
      offset += page.items.length
      if (!page.items.length || offset >= page.total) break
    }
  }
  const dedupedMandatory = deduplicateMemoryRecords(rawMandatory, false)
  for (const d of dedupedMandatory.dropped) {
    decisions.push({ id: d.id, source: 'memory', included: false, partition: 'mandatory', reason: d.reason })
  }

  const sessionConstraints = input.store && input.session
    ? input.store.listSessionConstraints(input.session.id, {
        ...(resolvedProjectId ? { projectId: resolvedProjectId } : {}),
        ...(resolvedTicketId ? { ticketId: resolvedTicketId } : {}),
      }).filter(sc => (!sc.projectId || sc.projectId === resolvedProjectId)
        && (!sc.ticketId || sc.ticketId === resolvedTicketId))
    : []

  const mandatoryLines: string[] = []
  const selectedMandatoryIds: string[] = []
  const occupiedNorms = new Set<string>(
    sortedHabits
      .filter(m => habitPack.includedIds.includes(m.id))
      .map(m => normalizeSimilarityText(m.content))
      .filter(Boolean),
  )

  for (const m of dedupedMandatory.kept) {
    const norm = normalizeSimilarityText(m.content)
    if (norm) occupiedNorms.add(norm)
    selectedMandatoryIds.push(m.id)
    mandatoryLines.push(formatCompactMemoryLine(m, Infinity))
    decisions.push({ id: m.id, source: 'memory', included: true, partition: 'mandatory', reason: 'mandatory_constraint_floor' })
  }

  const hardContents = new Set(dedupedMandatory.kept.map(m => m.content.trim()))
  for (const sc of sessionConstraints) {
    const sameSource = dedupedMandatory.kept.some(m =>
      m.sourceMessageId === `${input.session?.id}:${sc.sourceMsgId}` && m.content.includes(sc.content))
    if (hardContents.has(sc.content.trim()) || sameSource) {
      decisions.push({ id: sc.id, source: 'session_constraint', included: false, partition: 'mandatory', reason: 'duplicate_hard_constraint' })
      continue
    }
    hardContents.add(sc.content.trim())
    const norm = normalizeSimilarityText(sc.content)
    if (norm) occupiedNorms.add(norm)
    mandatoryLines.push(`- [会话任务约束#${sc.sourceMsgId}] ${sc.content}`)
    decisions.push({ id: sc.id, source: 'session_constraint', included: true, partition: 'mandatory', reason: 'persisted_session_constraint' })
  }

  for (let i = 0; i < ephemeralDirectives.length; i += 1) {
    const ed = ephemeralDirectives[i]!
    mandatoryLines.push(`- [本轮临时要求·仅本次有效] ${ed.content}${ed.ruleKey ? `（临时覆盖规则 ${ed.ruleKey}）` : ''}`)
    decisions.push({ id: `ephemeral_${i + 1}`, source: 'ephemeral', included: true, partition: 'mandatory', reason: 'current_turn_override' })
  }

  const mandatorySection = mandatoryLines.length > 0
    ? ['### 必须遵守的强制约束与本轮指示（独立保底）', ...mandatoryLines].join('\n')
    : ''

  // 3. 本轮按需可选记忆（默认 0 条，命中才加载，最多 4 条，上限 <= 600 token）
  const alreadySelectedIds = new Set<string>([...habitPack.includedIds, ...selectedMandatoryIds])
  let optionalCandidates: MemoryRecord[] = []

  const effectiveFlags: ContextPlanFlags = {
    ...(input.flags ?? {}),
    ...(input.featureFlags ?? {}),
  }
  const onDemandMemoryEnabled = effectiveFlags.enableOnDemandMemory !== false && effectiveFlags.enableV2Ranking !== false
  const skillDiscoveryEnabled = effectiveFlags.enableSkillDiscovery !== false && effectiveFlags.enableOnDemandSkills !== false

  if (input.memories && rawMessage && onDemandMemoryEnabled) {
    const byTaskType = taskType
      ? input.memories.list({
          ...(ownerKey ? { ownerKey } : {}),
          trustedOwner,
          ...(resolvedProjectId ? { projectId: resolvedProjectId } : {}),
          ...(resolvedTicketId ? { ticketId: resolvedTicketId } : {}),
          taskType,
          enforceVisibility: true,
          now,
          limit: 12,
        }).items
      : []

    const byRecall = input.memories.recall({
      query: rawMessage,
      ...(ownerKey ? { ownerKey } : {}),
      trustedOwner,
      ...(resolvedProjectId ? { projectId: resolvedProjectId } : {}),
      ...(resolvedTicketId ? { ticketId: resolvedTicketId } : {}),
      ...(taskType ? { taskType } : {}),
      includePinned: false,
      minScore: MIN_RECALL_SCORE,
      limit: 10,
      now,
      recordUse: false,
    })

    // 检查可见置顶记录中与当前任务类型或关键词真正相关的非习惯项（置顶只提高同任务范围内的优先级，绝不跨任务强塞）
    const relevantPinned = input.memories.list({
      ...(ownerKey ? { ownerKey } : {}),
      trustedOwner,
      ...(resolvedProjectId ? { projectId: resolvedProjectId } : {}),
      ...(resolvedTicketId ? { ticketId: resolvedTicketId } : {}),
      pinned: true,
      enforceVisibility: true,
      now,
      limit: 16,
    }).items.filter(m => {
      if (alreadySelectedIds.has(m.id) || isCrossTaskPersonalHabit(m)) return false
      const mTask = m.taskType ?? inferTaskTypeFromText(`${m.title} ${m.content}`)
      if (taskType && mTask === taskType) return true
      if (mTask && mTask !== taskType) return false
      return byRecall.some(r => r.id === m.id)
    })

    optionalCandidates = [...relevantPinned, ...byTaskType, ...byRecall]
  }

  const filteredOptionalPre = optionalCandidates.filter(m => {
    if (!isMemoryVisible(m, visCtx)) return false
    if (alreadySelectedIds.has(m.id)) return false
    if (isCrossTaskPersonalHabit(m)) return false
    if (m.ruleKey && overriddenRuleKeys.has(m.ruleKey)) {
      decisions.push({ id: m.id, source: 'memory', included: false, partition: 'optional_memory', reason: 'overridden_by_ephemeral_directive' })
      return false
    }
    const mTask = m.taskType ?? inferTaskTypeFromText(`${m.title} ${m.content}`)
    if (mTask && taskType && mTask !== taskType) {
      decisions.push({ id: m.id, source: 'memory', included: false, partition: 'optional_memory', reason: `task_type_mismatch:${mTask}!=${taskType}` })
      return false
    }
    if (mTask && !taskType && !rawMessage.toLowerCase().includes(m.title.toLowerCase().slice(0, 6))) {
      // 当前请求无该特定任务类型时，排除绑定特定任务（如周报）的偏好
      const recallConfirmed = m.kind === 'pitfall' || m.kind === 'retro' || m.kind === 'fact'
      if (!recallConfirmed) {
        decisions.push({ id: m.id, source: 'memory', included: false, partition: 'optional_memory', reason: `untriggered_task_preference:${mTask}` })
        return false
      }
    }
    const norm = normalizeSimilarityText(m.content)
    if (norm && occupiedNorms.has(norm)) {
      decisions.push({ id: m.id, source: 'memory', included: false, partition: 'optional_memory', reason: 'duplicate_of_mandatory_or_habit' })
      return false
    }
    if (userNorm && norm.length >= 12 && userNorm.includes(norm)) {
      decisions.push({ id: m.id, source: 'memory', included: false, partition: 'optional_memory', reason: 'already_stated_in_user_message' })
      return false
    }
    return true
  })

  const dedupedOptional = deduplicateMemoryRecords(filteredOptionalPre)
  for (const d of dedupedOptional.dropped) {
    decisions.push({ id: d.id, source: 'memory', included: false, partition: 'optional_memory', reason: d.reason })
  }

  const optionalPack = packLinesWithinTokenCap(
    '### 本轮相关记忆与经验（按需命中 · 估算 ≤600 token）',
    dedupedOptional.kept.map(m => ({
      id: m.id,
      line: formatCompactMemoryLine(m, m.kind === 'retro' || m.kind === 'pitfall' ? 180 : 200),
    })),
    OPTIONAL_MEMORY_MAX_TOKENS,
    OPTIONAL_MEMORY_MAX_ITEMS,
  )
  for (const id of optionalPack.includedIds) {
    decisions.push({ id, source: 'memory', included: true, partition: 'optional_memory', reason: 'task_or_query_matched' })
  }
  for (const id of optionalPack.excludedIds) {
    decisions.push({ id, source: 'memory', included: false, partition: 'optional_memory', reason: 'optional_budget_600_or_top4_exceeded' })
  }

  // 4. 技能按需发现（无匹配时 0 目录、0 正文；已展开正文不重复列目录）
  let skillsBodySection = ''
  let skillsIndexSection = ''
  const selectedSkillIds: string[] = []
  const selectedSkillSlugs: string[] = []
  let indexedSkillCount = 0
  let skillsScanned = false

  if (input.skills && skillDiscoveryEnabled && (rawMessage.length > 0 || intentKind === 'catalog_browse')) {
    skillsScanned = true
    const discovered = input.skills.discover({
      query: rawMessage,
      scope: 'director',
      ...(resolvedProjectId ? { projectId: resolvedProjectId } : {}),
      ...(taskType ? { taskType } : {}),
      browseAll: intentKind === 'catalog_browse',
      limit: intentKind === 'catalog_browse' ? 12 : 8,
    })

    const strongHits = discovered.filter(d => d.strongScore > 0)
    const singlePointNamed = strongHits.length >= 1
      && strongHits[0]!.explicitPointNamed
      && strongHits.filter(d => d.explicitPointNamed || d.strongScore >= 6).length === 1

    const maxExpand = singlePointNamed ? 1 : SKILL_STRONG_MAX_ITEMS
    const toExpand = strongHits.slice(0, maxExpand).map(d => d.skill)

    if (toExpand.length > 0) {
      const l2Lines: string[] = ['### 本轮按需激活的技能 SOP（L2 完整指令以 skill_get 返回的对应版本为准）']
      let usedChars = l2Lines[0]!.length
      for (const sk of toExpand) {
        const header = `#### [${sk.slug}] ${sk.name} (v${sk.activeVersion})`
        const remain = Math.min(SKILL_L2_ITEM_MAX_CHARS, SKILL_L2_TOTAL_MAX_CHARS - usedChars - header.length - 4)
        if (remain < 60) {
          decisions.push({ id: sk.id, source: 'skill', included: false, partition: 'skill_body', reason: 'skill_l2_char_budget_exhausted' })
          continue
        }
        const full = sk.content.trim()
        const note = '\n…（节选，执行前用 skill_get 读取完整步骤并核对版本）'
        const body = full.length > remain ? full.slice(0, Math.max(0, remain - note.length)) + note : full
        l2Lines.push(header, body)
        usedChars += header.length + body.length + 2
        selectedSkillIds.push(sk.id)
        selectedSkillSlugs.push(sk.slug)
        decisions.push({ id: sk.id, source: 'skill', included: true, partition: 'skill_body', reason: singlePointNamed ? 'explicit_point_named_skill' : 'strong_trigger_match' })
      }
      if (selectedSkillIds.length > 0) {
        skillsBodySection = l2Lines.join('\n')
      }
    }

    // 单技能明确点名时不附带冗余目录；否则仅对未展开的剩余匹配项输出最多 3 条弱匹配短索引（显式浏览时最多 12 条）
    if (!singlePointNamed) {
      const expandedSet = new Set(selectedSkillIds)
      const indexCap = intentKind === 'catalog_browse' ? 12 : SKILL_WEAK_INDEX_MAX_ITEMS
      const indexCandidates = discovered
        .filter(d => !expandedSet.has(d.skill.id))
        .slice(0, indexCap)
        .map(d => d.skill)

      if (indexCandidates.length > 0) {
        const idxLines: string[] = ['### 相关技能候选索引（需完整步骤请调用 `skill_get({slug})`）']
        for (const sk of indexCandidates) {
          const tr = sk.triggers.slice(0, 3).join(',') || '按需'
          const summary = (sk.description || '已沉淀 SOP').replace(/\s+/g, ' ').trim().slice(0, 42)
          idxLines.push(`- [${sk.slug}] ${sk.name} | 触发词: ${tr} | ${summary}`)
          indexedSkillCount += 1
          decisions.push({ id: sk.id, source: 'skill', included: true, partition: 'skill_index', reason: intentKind === 'catalog_browse' ? 'explicit_catalog_browse' : 'weak_skill_match_index' })
        }
        skillsIndexSection = idxLines.join('\n')
      }
    }
  }

  // 5. 预算裁剪完成后再统一记使用（预览/状态查询 recordUse: false 时绝不虚增热度）
  const finalMemoryIds = [...new Set([...selectedMandatoryIds, ...habitPack.includedIds, ...optionalPack.includedIds])]
  if (input.recordUse) {
    if (finalMemoryIds.length > 0) {
      input.memories?.markUsed(finalMemoryIds, now)
    }
    if (input.skills && selectedSkillIds.length > 0) {
      input.skills.markUsed(selectedSkillIds, now)
    }
  }

  // 收集已注入记忆的指纹，用于对旧摘要与历史工具输出做跨来源去重
  const allSelectedRecords: MemoryRecord[] = [
    ...dedupedMandatory.kept.filter(m => selectedMandatoryIds.includes(m.id)),
    ...sortedHabits.filter(m => habitPack.includedIds.includes(m.id)),
    ...dedupedOptional.kept.filter(m => optionalPack.includedIds.includes(m.id)),
  ]
  const dedupFingerprints = allSelectedRecords.map(r => ({
    id: r.id,
    normContent: normalizeSimilarityText(r.content),
    rawContent: r.content.trim(),
    markers: extractBracketMarkers(r.content),
  }))
  for (const sc of sessionConstraints) {
    dedupFingerprints.push({
      id: sc.id, normContent: normalizeSimilarityText(sc.content),
      rawContent: sc.content.trim(), markers: extractBracketMarkers(sc.content),
    })
  }

  // 清理旧会话摘要中与现行记忆重复的行，以及版本过期后可能把已纠正/撤销偏好改回去的旧偏好描述
  const rawSummary = input.session?.summary?.trim() ?? ''
  let sanitizedSummary = ''
  if (rawSummary) {
    const latestBatch = input.store && input.session ? input.store.latestCompactionBatch(input.session.id) : undefined
    const currentGlobalVer = input.memories?.getScopeVersion({}) ?? 0
    const batchMatchesSummary = Boolean(latestBatch && latestBatch.summaryText.trim() === rawSummary)
    const ruleVersionAdvanced = !batchMatchesSummary
      || (currentGlobalVer > 0 && latestBatch!.ruleVersion < currentGlobalVer)

    // 收集当前不可见（跨项目/跨工单）、已被替代/撤销、被临时要求覆盖，或属于其他任务类型的偏好记忆指纹，防止旧摘要把失效或串任务偏好带回上下文
    const blockedSummaryFingerprints = (input.memories?.list({ includeSuperseded: true, limit: 200 }).items ?? [])
      .filter(m => {
        if (!isMemoryVisible(m, visCtx)) return true
        if (m.ruleKey && overriddenRuleKeys.has(m.ruleKey)) return true
        const mTask = m.taskType ?? inferTaskTypeFromText(`${m.title} ${m.content}`)
        if (m.kind === 'preference' && mTask && mTask !== taskType) return true
        return false
      })
      .map(r => {
        const raw = r.content.trim()
        const corePhrase = raw
          .replace(/\[[^\]]+\]/g, '')
          .replace(/^(?:以后|今后|往后|下次|每次|默认|统一|请记住|记住)[，,：\s]*/, '')
          .trim()
        return {
          normContent: normalizeSimilarityText(r.content),
          rawContent: raw,
          corePhrase,
          markers: extractBracketMarkers(r.content),
        }
      })

    const shouldDropSummaryClause = (clause: string): boolean => {
      const trimmed = clause.trim()
      if (!trimmed) return true
      const bodyOnly = trimmed.replace(/^(?:早期|历史|阶段)?(?:会话|对话|进展|压缩)?摘要[：:]\s*/, '').trim()
      const clauseNorm = normalizeSimilarityText(bodyOnly)
      const matchesInjected = dedupFingerprints.some(fp => {
        const core = fp.rawContent.replace(/^(?:以后|今后|往后|下次|每次|默认|统一|请记住|记住)[，,：\s]*/, '').trim()
        return (fp.rawContent.length >= 5 && bodyOnly.includes(fp.rawContent))
          || (core.length >= 5 && bodyOnly.includes(core))
          || fp.markers.some(mk => bodyOnly.includes(mk))
          || (fp.normContent.length >= 10 && clauseNorm.length >= 10 && computeTextSimilarity(fp.normContent, clauseNorm) >= 0.85)
      })
      if (matchesInjected) return true
      const matchesBlocked = blockedSummaryFingerprints.some(fp =>
        (fp.rawContent.length >= 5 && bodyOnly.includes(fp.rawContent))
        || (fp.corePhrase.length >= 5 && bodyOnly.includes(fp.corePhrase))
        || fp.markers.some(mk => bodyOnly.includes(mk))
        || (fp.normContent.length >= 10 && clauseNorm.length >= 10 && computeTextSimilarity(fp.normContent, clauseNorm) >= 0.85),
      )
      if (matchesBlocked) return true
      // 若规则版本已发生纠正或撤销，剥离旧摘要中未携带现行版本校验的个人偏好分句（如旧“周报三条”），避免覆盖新规则
      if (ruleVersionAdvanced && /(?:偏好|习惯|周报.*[一二两三四五六七八九十\d]+条|默认用)/.test(bodyOnly)) {
        return true
      }
      return false
    }

    const cleanedLines = rawSummary
      .split('\n')
      .map(line => {
        const trimmed = line.trim()
        if (!trimmed) return ''
        const prefixMatch = /^(?:早期|历史|阶段)?(?:会话|对话|进展|压缩)?摘要[：:]\s*/.exec(trimmed)
        const withoutPrefix = prefixMatch ? trimmed.slice(prefixMatch[0].length) : trimmed
        const subClauses = withoutPrefix.split(/(?<=[；;。！？])/).map(c => c.trim()).filter(Boolean)
        if (subClauses.length <= 1) {
          return shouldDropSummaryClause(trimmed) ? '' : trimmed
        }
        const keptClauses = subClauses.filter(c => !shouldDropSummaryClause(c))
        if (keptClauses.length === 0) return ''
        return `${prefixMatch ? prefixMatch[0] : ''}${keptClauses.join('')}`.trim()
      })
      .filter(Boolean)
    sanitizedSummary = cleanedLines.join('\n').trim()
  }

  const activeSectionBlocks = [
    mandatorySection,
    habitPack.section,
    optionalPack.section,
    skillsIndexSection,
    skillsBodySection,
  ].filter(Boolean)

  const combinedMemorySkillSection = activeSectionBlocks.length > 0
    ? ['## 长期记忆与按需技能上下文', ...activeSectionBlocks].join('\n\n')
    : ''

  return {
    intentKind,
    taskType,
    readOnly: analysis.readOnly,
    quotedOrHypothetical: analysis.quotedOrHypothetical,
    resolvedProjectId,
    resolvedTicketId,
    sections: {
      habitsSection: habitPack.section,
      mandatorySection,
      optionalMemoriesSection: optionalPack.section,
      skillsIndexSection,
      skillsBodySection,
      combinedMemorySkillSection,
      sanitizedSummary,
    },
    selectedMandatoryIds,
    selectedHabitIds: habitPack.includedIds,
    selectedOptionalIds: optionalPack.includedIds,
    selectedSkillIds,
    selectedSkillSlugs,
    indexedSkillCount,
    skillsScanned,
    decisions,
    dedupFingerprints,
  }
}

export function deduplicateHistoryMessages(
  messages: readonly AgentMessage[],
  fingerprints: PlannedMemoryAndSkillsResult['dedupFingerprints'],
): AgentMessage[] {
  if (messages.length === 0 || fingerprints.length === 0) return [...messages]
  // 找到最后一条用户消息下标，绝不篡改用户当前原文
  let lastUserIdx = -1
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === 'user') {
      lastUserIdx = i
      break
    }
  }

  return messages.map((msg, idx) => {
    if (idx === lastUserIdx || msg.role === 'user') return msg
    let nextContent = msg.content
    let changed = false
    for (const fp of fingerprints) {
      if (fp.rawContent.length >= 8 && nextContent.includes(fp.rawContent)) {
        nextContent = nextContent.split(fp.rawContent).join(`[已合并至现行记忆 ${fp.id}]`)
        changed = true
      }
      for (const mk of fp.markers) {
        if (nextContent.includes(mk)) {
          nextContent = nextContent.split(mk).join(`[引用 ${fp.id}]`)
          changed = true
        }
      }
    }
    return changed ? { ...msg, content: nextContent } : msg
  })
}

/**
 * 统一规划单次发送给主助手模型的完整请求（`system` + `messages` + `tools`）与各分区用量明细。
 */
export function planDirectorContext(input: PlanDirectorContextInput): PlanDirectorContextResult {
  const memPlan = planDirectorMemoryAndSkills({ ...input, recordUse: false })
  const isGreeting = memPlan.intentKind === 'greeting'
  const isPureWriting = memPlan.intentKind === 'writing' && !/(?:工单|任务|项目|发版|上线|日志|状态|进度)/.test(input.userMessage)
  const effectiveLiveSnapshot = isGreeting || isPureWriting ? '' : (input.liveSnapshot?.trim() ?? '')
  const effectiveRoutingAdvice = isGreeting || isPureWriting ? '' : (input.routingAdvice?.trim() ?? '')
  const parts = memPlan.sections
  const optional = [
    parts.habitsSection, parts.optionalMemoriesSection, parts.skillsBodySection, parts.skillsIndexSection,
  ].filter(Boolean)
  const collected = input.collectPlugins?.(optional)
  const accepted = new Set(collected?.acceptedMemory ?? optional)
  const delivered = new Set<ContextSelectionDecision['partition']>()
  if (parts.mandatorySection) delivered.add('mandatory')
  if (accepted.has(parts.habitsSection)) delivered.add('habits')
  else { parts.habitsSection = ''; memPlan.selectedHabitIds = [] }
  if (accepted.has(parts.optionalMemoriesSection)) delivered.add('optional_memory')
  else { parts.optionalMemoriesSection = ''; memPlan.selectedOptionalIds = [] }
  if (accepted.has(parts.skillsBodySection)) delivered.add('skill_body')
  else { parts.skillsBodySection = ''; memPlan.selectedSkillIds = []; memPlan.selectedSkillSlugs = [] }
  if (accepted.has(parts.skillsIndexSection)) delivered.add('skill_index')
  else { parts.skillsIndexSection = ''; memPlan.indexedSkillCount = 0 }

  memPlan.decisions = memPlan.decisions.map(d => d.included && !delivered.has(d.partition)
    ? { ...d, included: false, reason: 'omitted_by_plugin_budget' } : d)
  const usedIds = new Set(memPlan.decisions.filter(d => d.included && d.source !== 'skill').map(d => d.id))
  memPlan.dedupFingerprints = memPlan.dedupFingerprints.filter(fp => usedIds.has(fp.id))
  if (input.recordUse) {
    const ids = [...memPlan.selectedMandatoryIds, ...memPlan.selectedHabitIds, ...memPlan.selectedOptionalIds]
    if (ids.length) input.memories?.markUsed(ids, input.now)
    if (memPlan.selectedSkillIds.length) input.skills?.markUsed(memPlan.selectedSkillIds, input.now)
  }
  // Hard limits bypass the optional plugin quota and are never truncated by the registry.
  const effectiveOtherPlugins = collected
    ? collected.sections.filter(section => !accepted.has(section))
    : isGreeting ? [] : [...(input.otherPluginSections ?? [])].filter(s => s.trim().length > 0)
  if (collected) parts.combinedMemorySkillSection = [parts.mandatorySection, ...accepted].filter(Boolean).join('\n\n')
  const pluginSections = [parts.combinedMemorySkillSection, ...effectiveOtherPlugins].filter(Boolean)

  const sessionForPrompt: DirectorSession = {
    ...input.session,
    summary: isGreeting ? '' : memPlan.sections.sanitizedSummary,
    ...(isGreeting ? { focusTicketId: '' } : {}),
  }

  const system = buildDirectorSystemPrompt({
    nowIso: (input.now ?? new Date()).toISOString(),
    channel: input.channel,
    session: sessionForPrompt,
    pendingActions: isGreeting ? [] : (input.pendingActions ?? []),
    ...(isGreeting || !input.pendingFollowups ? {} : { pendingFollowups: input.pendingFollowups }),
    ...(input.extraPrompt ? { extraPrompt: input.extraPrompt } : {}),
    ...(input.confirmHighRisk !== undefined ? { confirmHighRisk: input.confirmHighRisk } : {}),
    ...(input.systemAutonomy ? { systemAutonomy: input.systemAutonomy } : {}),
    ...(input.sessionContext ? { sessionContext: input.sessionContext } : {}),
    ...(input.thinkingLevel ? { thinkingLevel: input.thinkingLevel } : {}),
    ...(input.omitToolCheatSheet ? { omitToolCheatSheet: true } : {}),
    ...(effectiveLiveSnapshot ? { liveSnapshot: effectiveLiveSnapshot } : {}),
    ...(effectiveRoutingAdvice ? { routingAdvice: effectiveRoutingAdvice } : {}),
    ...(pluginSections.length > 0 ? { pluginSections } : {}),
  })

  const deduplicatedMessages = deduplicateHistoryMessages(input.messages ?? [], memPlan.dedupFingerprints)
  const tools = input.tools ?? []
  const toolsJson = tools.length > 0 ? JSON.stringify(tools) : ''

  const habitsTokens = estimatePlanTokens(memPlan.sections.habitsSection)
  const mandatoryTokens = estimatePlanTokens(memPlan.sections.mandatorySection)
  const optionalMemoryTokens = estimatePlanTokens(memPlan.sections.optionalMemoriesSection)
  const skillsTokens = estimatePlanTokens(
    [memPlan.sections.skillsIndexSection, memPlan.sections.skillsBodySection].filter(Boolean).join('\n\n'),
  )
  const summaryTokens = estimatePlanTokens(sessionForPrompt.summary)
  const liveSnapshotTokens = estimatePlanTokens(effectiveLiveSnapshot)
  const otherPluginsTokens = estimatePlanTokens(effectiveOtherPlugins.join('\n\n'))
  const totalSystemTokens = estimatePlanTokens(system)
  const baseSystemTokens = Math.max(
    0,
    totalSystemTokens
      - habitsTokens
      - mandatoryTokens
      - optionalMemoryTokens
      - skillsTokens
      - summaryTokens
      - liveSnapshotTokens
      - otherPluginsTokens,
  )
  const toolsTokens = tools.length > 0 ? estimatePlanTokens(toolsJson) : 0
  const historyTokens = deduplicatedMessages.reduce(
    (sum, m) => sum + estimatePlanTokens(m.content) + (m.role === 'assistant' && m.toolCalls ? estimatePlanTokens(JSON.stringify(m.toolCalls)) : 0) + 6,
    0,
  )
  const totalInputTokens = totalSystemTokens + toolsTokens + historyTokens
  const totalBytes = utf8ByteLength(system)
    + utf8ByteLength(toolsJson)
    + deduplicatedMessages.reduce((sum, m) => sum + utf8ByteLength(m.content) + (m.role === 'assistant' && m.toolCalls ? utf8ByteLength(JSON.stringify(m.toolCalls)) : 0), 0)

  return {
    ...memPlan,
    system,
    messages: deduplicatedMessages,
    tools,
    report: {
      tokenMethod: 'estimated',
      baseSystemTokens,
      habitsTokens,
      mandatoryTokens,
      optionalMemoryTokens,
      skillsTokens,
      summaryTokens,
      liveSnapshotTokens,
      otherPluginsTokens,
      toolsTokens,
      historyTokens,
      totalInputTokens,
      utf8Bytes: totalBytes,
      actuallySent: Boolean(input.actuallySent),
      skillsScanned: memPlan.skillsScanned,
      decisions: memPlan.decisions.map(d => ({
        ...d,
        actuallySent: Boolean(input.actuallySent) && d.included,
      })),
    },
  }
}

export interface LegacyVsV2SelectionDiff {
  legacyTokens: number
  v2Tokens: number
  savedTokens: number
  legacyMemoryIds: string[]
  v2MemoryIds: string[]
  legacySkillSlugs: string[]
  v2SkillSlugs: string[]
  decisions: ContextSelectionDecision[]
}

/**
 * 本地零副作用对比旧全量注入（Top4 Pinned + Top5 偏好摘要 + 全量 L1 技能目录 + 匹配 L2）与 V2 按需选择：
 * - 不请求模型、不执行任何外部工具、强制 `recordUse: false` 不增加任何记忆或技能使用计数。
 */
export function compareLegacyAndV2ContextSelection(
  input: Omit<PlanDirectorMemoryInput, 'recordUse'> & { memories: MemoryStore },
): LegacyVsV2SelectionDiff {
  const v2 = planDirectorMemoryAndSkills({ ...input, recordUse: false })
  const allMemories = input.memories.list({ limit: 100 }).items
  const legacyPinned = allMemories.filter(m => m.pinned).slice(0, 4)
  const legacyProfile = allMemories.filter(m => m.kind === 'preference' || m.kind === 'pitfall' || m.kind === 'decision').slice(0, 5)
  const legacyRecalled = input.userMessage.trim()
    ? input.memories.recall({ query: input.userMessage, limit: 6, recordUse: false })
    : []
  const legacyMemMap = new Map<string, MemoryRecord>()
  for (const m of [...legacyPinned, ...legacyProfile, ...legacyRecalled]) {
    legacyMemMap.set(m.id, m)
  }
  const legacySkills = input.skills ? input.skills.list({ enabled: true, limit: 50 }).items : []
  const legacyMatchedL2 = input.skills && input.userMessage.trim()
    ? input.skills.match(input.userMessage, 'director', 2, false)
    : []

  const legacyTextBlocks: string[] = []
  if (legacyMemMap.size > 0) {
    legacyTextBlocks.push(
      '## 长期记忆（旧常驻拼接基线）',
      ...[...legacyMemMap.values()].map(m => `- [${m.scope}/${m.kind}] **${m.title}**：${m.content.slice(0, 260)}`),
    )
  }
  if (legacySkills.length > 0) {
    legacyTextBlocks.push(
      '## 可用技能索引（旧 L1 全量目录）',
      ...legacySkills.map(s => `- /${s.slug}（${s.name}）：${s.description} [触发词: ${s.triggers.join('、')}]`),
    )
  }
  for (const s of legacyMatchedL2) {
    legacyTextBlocks.push(`### 技能正文 /${s.slug}\n${s.content.slice(0, SKILL_L2_ITEM_MAX_CHARS)}`)
  }

  const legacyTokens = estimatePlanTokens(legacyTextBlocks.join('\n'))
  const v2Tokens = estimatePlanTokens(v2.sections.combinedMemorySkillSection)
  const v2MemoryIds = [...new Set([...v2.selectedMandatoryIds, ...v2.selectedHabitIds, ...v2.selectedOptionalIds])]

  return {
    legacyTokens,
    v2Tokens,
    savedTokens: legacyTokens - v2Tokens,
    legacyMemoryIds: [...legacyMemMap.keys()],
    v2MemoryIds,
    legacySkillSlugs: legacySkills.map(s => s.slug),
    v2SkillSlugs: v2.selectedSkillSlugs,
    decisions: v2.decisions,
  }
}
