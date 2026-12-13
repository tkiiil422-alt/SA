/**
 * 长期记忆与可进化技能库子系统插件（Memory & Skills Plugin）。
 *
 * 通过 `SubsystemPlugin` 协议零侵入式接入：
 * - HTTP API：`/api/memories/*`、`/api/skills/*`
 * - Director：自动召回注入长期偏好/话题记忆/技能目录 + 完整增删改查工具
 * - Worker：工单启动注入项目记忆与匹配技能 + 受工单令牌保护的 MCP 工具（`sa_memory_search`、`sa_memory_save`、`sa_skill_get`）
 * - 领域事件：监听 `ticket.ended` 自动沉淀工单复盘经验（`retro`）
 */
import { z } from 'zod'
import type { SubsystemPlugin } from '../plugins/types.ts'
import {
  extractSearchTerms,
  isMemoryVisible,
  MIN_RECALL_SCORE,
  type MemoryActionTarget,
  type MemoryAudience,
  type MemoryCompactOptions,
  type MemoryCompactResult,
  type MemoryEffect,
  type MemoryKind,
  type MemoryLoadTrigger,
  type MemoryScope,
  type MemoryStatus,
  type MemoryStore,
} from './store.ts'
import { normalizeSyncTools, type SkillRecord, type SkillScope, type SkillStore } from '../skills/store.ts'
import { issuesOf } from '../admin/http.ts'
import { planDirectorMemoryAndSkills, type PlannedMemoryAndSkillsResult } from '../director/context-plan.ts'
import { buildOwnerIntentProfile } from '../director/intent-learner.ts'

export const MEMORY_SECTION_MAX_CHARS = 2_400
export const SKILL_L1_MAX_ITEMS = 12
export const SKILL_L1_MAX_CHARS = 1_200
export const SKILL_L2_MAX_ITEMS = 2
export const SKILL_L2_ITEM_MAX_CHARS = 1_600
export const SKILL_L2_MAX_CHARS = 2_800

export interface MemoryPluginPromptStats {
  pinnedInjected: number
  recalledInjected: number
  skillsIndexed: number
  skillsLoadedFull: number
  compactedCount: number
  activeMemories: number
}

interface MemoryPluginInternalHandle {
  getStats: () => MemoryPluginPromptStats
  recordPlan: (planned: PlannedMemoryAndSkillsResult) => void
  compact: (opts?: MemoryCompactOptions) => MemoryCompactResult
  memories: MemoryStore
  skills: SkillStore
}

const PLUGIN_HANDLES = new WeakMap<SubsystemPlugin, MemoryPluginInternalHandle>()

/** 读取记忆与技能插件最近一次注入统计与整理计数（无副作用，供 `/api/director/status` 使用）。 */
export function getMemoryPluginStats(plugin: SubsystemPlugin | undefined): MemoryPluginPromptStats | undefined {
  return plugin ? PLUGIN_HANDLES.get(plugin)?.getStats() : undefined
}

/** 读取记忆与技能插件绑定的底层 `MemoryStore` 与 `SkillStore`（供执行前检查与上下文规划模块复用）。 */
export function getMemoryPluginStores(plugin: SubsystemPlugin | undefined): { memories: MemoryStore; skills: SkillStore } | undefined {
  const handle = plugin ? PLUGIN_HANDLES.get(plugin) : undefined
  return handle ? { memories: handle.memories, skills: handle.skills } : undefined
}

/** Update counters from the same final selection that Director sent, without invoking another recall. */
export function recordMemoryPluginPlan(plugin: SubsystemPlugin | undefined, planned: PlannedMemoryAndSkillsResult): void {
  if (plugin) PLUGIN_HANDLES.get(plugin)?.recordPlan(planned)
}

/** 通过插件实例触发记忆 Compaction 整理并累计 `compactedCount`。 */
export function compactMemoryPlugin(
  plugin: SubsystemPlugin | undefined,
  opts?: MemoryCompactOptions,
): MemoryCompactResult | undefined {
  return plugin ? PLUGIN_HANDLES.get(plugin)?.compact(opts) : undefined
}

export interface MemoryPluginDeps {
  memories: MemoryStore
  skills: SkillStore
  redact: (text: string) => string
  /** 根据 ticketId 查工单摘要、真实终态与目标验收状态（用于 `ticket.ended` 自动复盘沉淀）。 */
  getTicketSummary?: (ticketId: string) => {
    title: string
    outcome?: string
    acceptanceStatus?: 'met' | 'unmet' | 'not_checked'
    summary?: string
    projectId?: string
  } | undefined
  /** 将复盘动作安排在数据库事务提交后执行。 */
  afterCommit?: (fn: () => void) => void
}

const ScopeSchema = z.enum(['user', 'project', 'ticket'])
const KindSchema = z.enum(['preference', 'fact', 'pitfall', 'decision', 'retro'])
const AudienceSchema = z.enum(['private', 'project', 'ticket', 'shared', 'quarantine'])
const StatusSchema = z.enum(['active', 'superseded', 'revoked', 'expired', 'candidate', 'quarantined'])
const EffectSchema = z.enum(['habit', 'preference', 'advisory', 'mandatory'])
const LoadTriggerSchema = z.enum(['always', 'task_match', 'pre_action', 'on_failure', 'trace'])
const ActionTargetSchema = z.object({
  action: z.string().trim().max(80).optional(),
  target: z.string().trim().max(120).optional(),
  errorCode: z.string().trim().max(80).optional(),
  versionRange: z.string().trim().max(80).optional(),
}).strict()
const SkillScopeSchema = z.enum(['director', 'worker', 'both'])
const SyncToolInputSchema = z.enum(['pi', 'pi-cli', 'claude-code', 'codex', 'opencode', 'agy'])

const MemoryV2ExtFields = {
  ownerKey: z.string().trim().max(120).nullable().optional(),
  audience: AudienceSchema.optional(),
  sourceTicketId: z.string().trim().max(64).nullable().optional(),
  sourceMessageId: z.string().trim().max(120).nullable().optional(),
  ruleKey: z.string().trim().max(120).nullable().optional(),
  status: StatusSchema.optional(),
  validUntil: z.string().trim().max(64).nullable().optional(),
  loadWhen: z.array(LoadTriggerSchema).max(6).optional(),
  taskType: z.string().trim().max(60).nullable().optional(),
  actionTarget: ActionTargetSchema.nullable().optional(),
  effect: EffectSchema.optional(),
  evidenceRef: z.string().trim().max(240).nullable().optional(),
}

const MemoryCreateSchema = z.object({
  scope: ScopeSchema.default('user'),
  kind: KindSchema.default('fact'),
  projectId: z.string().trim().max(64).nullable().optional(),
  ticketId: z.string().trim().max(64).nullable().optional(),
  ...MemoryV2ExtFields,
  title: z.string().trim().min(1, '请填写记忆标题').max(160, '标题不能超过 160 字'),
  content: z.string().trim().min(1, '请填写记忆内容').max(8000, '内容不能超过 8000 字'),
  tags: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
  confidence: z.number().min(0.1).max(1).optional(),
  pinned: z.boolean().optional(),
}).strict()

const MemoryUpdateSchema = z.object({
  scope: ScopeSchema.optional(),
  kind: KindSchema.optional(),
  projectId: z.string().trim().max(64).nullable().optional(),
  ticketId: z.string().trim().max(64).nullable().optional(),
  ...MemoryV2ExtFields,
  title: z.string().trim().min(1, '标题不能为空').max(160).optional(),
  content: z.string().trim().min(1, '内容不能为空').max(8000).optional(),
  tags: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
  confidence: z.number().min(0.1).max(1).optional(),
  pinned: z.boolean().optional(),
}).strict()

export const SkillCreateSchema = z.object({
  slug: z.string().trim().max(60).optional(),
  name: z.string().trim().min(1, '请填写技能名称').max(120),
  description: z.string().trim().max(400).default(''),
  scope: SkillScopeSchema.default('both'),
  triggers: z.array(z.string().trim().min(1).max(60)).max(20).default([]),
  tags: z.array(z.string().trim().min(1).max(40)).max(20).default([]),
  content: z.string().trim().min(1, '请填写技能步骤内容').max(20_000),
  enabled: z.boolean().default(true),
  enabledTools: z.array(SyncToolInputSchema).max(10).optional(),
  preferredRunnerId: z.string().trim().max(40).nullable().optional(),
}).strict()

export const SkillUpdateSchema = SkillCreateSchema.partial().strict()

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function clampSectionLines(lines: readonly string[], maxChars: number): string {
  if (lines.length === 0 || maxChars <= 0) return ''
  const out: string[] = []
  let used = 0
  for (const line of lines) {
    const addLen = out.length === 0 ? line.length : line.length + 1
    if (used + addLen > maxChars) {
      const remain = maxChars - used - (out.length === 0 ? 1 : 2)
      if (remain >= 20 && out.length > 0) {
        out.push(`${line.slice(0, remain)}…`)
      }
      break
    }
    out.push(line)
    used += addLen
  }
  return out.join('\n').slice(0, maxChars)
}

function scoreSkillRelevance(
  skill: SkillRecord,
  userMessageLower: string,
  terms: readonly string[],
  projectId?: string,
): { l1Score: number; l2Score: number } {
  let l2Score = 0
  let l1Score = 0

  if (userMessageLower) {
    const slugLower = skill.slug.toLowerCase()
    // 兼容 `/slug` 触发语法
    const slashRe = new RegExp(`(?:^|[\\s(\\[【])/${escapeRegExp(slugLower)}(?=$|[\\s.,!?。，！？)\\]】])`, 'i')
    if (slashRe.test(userMessageLower)) {
      l2Score += 12
    }
    for (const trig of skill.triggers) {
      const tl = trig.trim().toLowerCase()
      if (!tl) continue
      if (userMessageLower.includes(tl)) {
        l2Score += 6
      }
    }
    for (const tag of skill.tags) {
      const tl = tag.trim().toLowerCase()
      if (tl.length < 2) continue
      if (/^[a-z0-9_-]{2,4}$/.test(tl)) {
        const wordRe = new RegExp(`(?:^|[^a-z0-9_-])${escapeRegExp(tl)}(?=$|[^a-z0-9_-])`, 'i')
        if (wordRe.test(userMessageLower)) l2Score += 3
      } else if (userMessageLower.includes(tl)) {
        l2Score += 3
      }
    }
    l1Score += l2Score * 2
    const nameL = skill.name.toLowerCase()
    const descL = skill.description.toLowerCase()
    if (userMessageLower.includes(slugLower) || userMessageLower.includes(nameL)) l1Score += 5
    for (const term of terms) {
      if (nameL.includes(term)) l1Score += 2.4
      if (descL.includes(term)) l1Score += 1.2
    }
  }

  if (projectId) {
    const projLower = projectId.toLowerCase()
    if (skill.tags.some(t => t.toLowerCase() === projLower) || skill.triggers.some(t => t.toLowerCase() === projLower)) {
      l1Score += 3
    }
  }
  l1Score += Math.min(2, skill.useCount * 0.1)
  return { l1Score, l2Score: l2Score > 0 ? l2Score + Math.min(0.5, skill.useCount * 0.01) : 0 }
}

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')
const strArr = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map(x => x.trim()) : [])
const parseScope = (v: unknown, fallback: MemoryScope): MemoryScope => (v === 'user' || v === 'project' || v === 'ticket' ? v : fallback)
const parseKind = (v: unknown, fallback: MemoryKind): MemoryKind => (v === 'preference' || v === 'fact' || v === 'pitfall' || v === 'decision' || v === 'retro' ? v : fallback)
const parseSkillScope = (v: unknown, fallback: SkillScope): SkillScope => (v === 'director' || v === 'worker' || v === 'both' ? v : fallback)

function parseDynamicV2Fields(args: Record<string, unknown>): {
  audience?: MemoryAudience
  status?: MemoryStatus
  effect?: MemoryEffect
  loadWhen?: MemoryLoadTrigger[]
  actionTarget?: MemoryActionTarget
  ruleKey?: string | null
  taskType?: string | null
  validUntil?: string | null
  evidenceRef?: string | null
} {
  const out: ReturnType<typeof parseDynamicV2Fields> = {}
  const aud = args.audience
  if (aud === 'private' || aud === 'project' || aud === 'ticket' || aud === 'shared' || aud === 'quarantine') out.audience = aud
  const st = args.status
  if (st === 'active' || st === 'superseded' || st === 'revoked' || st === 'expired' || st === 'candidate' || st === 'quarantined') out.status = st
  const eff = args.effect
  if (eff === 'habit' || eff === 'preference' || eff === 'advisory' || eff === 'mandatory') out.effect = eff
  if (Array.isArray(args.loadWhen)) {
    const lw = args.loadWhen.filter((x): x is MemoryLoadTrigger =>
      x === 'always' || x === 'task_match' || x === 'pre_action' || x === 'on_failure' || x === 'trace')
    if (lw.length > 0) out.loadWhen = lw
  }
  if (args.actionTarget && typeof args.actionTarget === 'object' && !Array.isArray(args.actionTarget)) {
    const raw = args.actionTarget as Record<string, unknown>
    const at: MemoryActionTarget = {}
    if (str(raw.action)) at.action = str(raw.action)
    if (str(raw.target)) at.target = str(raw.target)
    if (str(raw.errorCode)) at.errorCode = str(raw.errorCode)
    if (str(raw.versionRange)) at.versionRange = str(raw.versionRange)
    if (Object.keys(at).length > 0) out.actionTarget = at
  }
  if (args.ruleKey !== undefined) out.ruleKey = str(args.ruleKey) || null
  if (args.taskType !== undefined) out.taskType = str(args.taskType) || null
  if (args.validUntil !== undefined) out.validUntil = str(args.validUntil) || null
  if (args.evidenceRef !== undefined) out.evidenceRef = str(args.evidenceRef) || null
  return out
}

const SCOPE_LABEL: Record<MemoryScope, string> = { user: '全局', project: '项目', ticket: '工单' }
const KIND_LABEL: Record<MemoryKind, string> = {
  preference: '偏好',
  fact: '事实',
  pitfall: '避坑',
  decision: '决策',
  retro: '复盘',
}

export function createMemoryAndSkillsPlugin(deps: MemoryPluginDeps): SubsystemPlugin {
  const { memories, skills, redact, getTicketSummary, afterCommit } = deps
  const resolveDirectorBounds = (
    args: Record<string, unknown>,
    ctx: { userId: string; ownerKey?: string; trustedOwner?: boolean; projectId?: string | null; ticketId?: string | null; focusTicketId?: string | null },
  ) => {
    const rawHostTicket = (ctx.ticketId ?? ctx.focusTicketId) ?? ''
    const hostTicketId = typeof rawHostTicket === 'string' && rawHostTicket.trim() ? rawHostTicket.trim() : undefined
    const rawHostProject = ctx.projectId ?? ''
    const hostProjectId = (typeof rawHostProject === 'string' && rawHostProject.trim() ? rawHostProject.trim() : undefined)
      ?? (hostTicketId ? getTicketSummary?.(hostTicketId)?.projectId : undefined)
    const trustedOwner = ctx.trustedOwner ?? (!ctx.userId.startsWith('group:') && ctx.userId !== 'anonymous')
    const ownerKey = ctx.ownerKey ?? (trustedOwner ? ctx.userId : undefined)

    // V2 第四章第 2 节：模型生成的用户、项目与工单过滤参数只能缩小宿主允许的范围，绝不能扩大或跨范围切换
    const reqOwnerKey = str(args.ownerKey) || str(args.userId) || undefined
    const reqProjectId = str(args.projectId) || undefined
    const reqTicketId = str(args.ticketId) || undefined
    const reqScope = str(args.scope) || undefined

    if ((reqOwnerKey && (!trustedOwner || !ownerKey || reqOwnerKey !== ownerKey))
      || (reqProjectId && (!hostProjectId || reqProjectId !== hostProjectId))
      || (reqTicketId && (!hostTicketId || reqTicketId !== hostTicketId))
      || (reqScope === 'user' && !trustedOwner)
      || (reqScope === 'project' && !hostProjectId)
      || (reqScope === 'ticket' && !hostTicketId)) {
      return { denied: true, vis: { trustedOwner: false } }
    }

    return {
      denied: false,
      vis: {
        ...(ownerKey ? { ownerKey } : {}),
        trustedOwner,
        ...(hostProjectId ? { projectId: hostProjectId } : {}),
        ...(hostTicketId ? { ticketId: hostTicketId } : {}),
      },
    }
  }
  const statsState: MemoryPluginPromptStats = {
    pinnedInjected: 0,
    recalledInjected: 0,
    skillsIndexed: 0,
    skillsLoadedFull: 0,
    compactedCount: 0,
    activeMemories: memories.stats().total,
  }

  const plugin: SubsystemPlugin = {
    id: 'memory-skills',
    name: '长期记忆与技能库',
    description: '三层持久化记忆（全局偏好 / 项目经验 / 工单复盘）与可复用 SOP 技能库，支持混合召回、自动注入与工单复盘沉淀',
    version: '2.0.0',
    routesPrefix: '/memories',

    handleRoute: async ctx => {
      const { req, res, url, method, route, sendJson, parseJsonBody, invalid, decodeSegment, clampInt, events } = ctx

      // ---- 长期记忆 API ----
      if (route === '/memories' && method === 'GET') {
        const rawScope = url.searchParams.get('scope')
        const rawKind = url.searchParams.get('kind')
        const projectId = url.searchParams.get('projectId') || undefined
        const pinnedRaw = url.searchParams.get('pinned')
        const q = url.searchParams.get('q') || undefined
        const limit = clampInt(url.searchParams.get('limit'), 50, 1, 200)
        const offset = clampInt(url.searchParams.get('offset'), 0, 0, 100_000)
        const resList = memories.list({
          ...(rawScope === 'user' || rawScope === 'project' || rawScope === 'ticket' ? { scope: rawScope } : {}),
          ...(rawKind === 'preference' || rawKind === 'fact' || rawKind === 'pitfall' || rawKind === 'decision' || rawKind === 'retro' ? { kind: rawKind } : {}),
          ...(projectId ? { projectId } : {}),
          ...(pinnedRaw === '1' ? { pinned: true } : pinnedRaw === '0' ? { pinned: false } : {}),
          ...(q ? { q } : {}),
          limit,
          offset,
        })
        sendJson(res, 200, { ...resList, stats: memories.stats() })
        return true
      }

      if (route === '/memories/recall' && method === 'GET') {
        const q = url.searchParams.get('q') ?? ''
        const projectId = url.searchParams.get('projectId') || undefined
        const limit = clampInt(url.searchParams.get('limit'), 8, 1, 20)
        const items = memories.recall({ query: q, ...(projectId ? { projectId } : {}), limit, recordUse: false })
        sendJson(res, 200, { items })
        return true
      }

      if (route === '/memories/profile' && method === 'GET') {
        const all = memories.list({ limit: 200 }).items
        const profile = buildOwnerIntentProfile(all)
        sendJson(res, 200, {
          preferences: profile.preferences,
          decisions: profile.decisions,
          pitfalls: profile.pitfalls,
          recentCorrections: profile.recentCorrections,
          autoLearnedCount: profile.autoLearnedCount,
          totalActive: profile.totalActive,
        })
        return true
      }

      if (route === '/memories' && method === 'POST') {
        const parsed = MemoryCreateSchema.safeParse(await parseJsonBody(req))
        if (!parsed.success) { invalid(res, issuesOf(parsed.error)); return true }
        const item = memories.save({
          ...parsed.data,
          title: redact(parsed.data.title),
          content: redact(parsed.data.content),
          source: 'user',
        })
        try { events.add({ kind: 'memory.saved', level: 'info', text: `保存记忆「${item.title}」`, data: { id: item.id, scope: item.scope } }) } catch { /* ignore */ }
        sendJson(res, 200, { ok: true, item })
        return true
      }

      const revokeMatch = /^\/memories\/([^/]+)\/revoke$/.exec(route)
      if (revokeMatch !== null && method === 'POST') {
        const id = decodeSegment(revokeMatch[1] ?? '')
        if (!id) { sendJson(res, 400, { error: 'invalid_path', message: '记忆编号不合法。' }); return true }
        const body = (await parseJsonBody(req).catch(() => ({}))) as Record<string, unknown>
        const reason = typeof body?.reason === 'string' ? redact(body.reason.trim()) : undefined
        if (!memories.revoke(id, { ...(reason ? { reason } : {}), source: 'user' })) {
          sendJson(res, 404, { error: 'not_found', message: '找不到这条记忆。' })
          return true
        }
        sendJson(res, 200, { ok: true, item: memories.get(id) })
        return true
      }

      const correctMatch = /^\/memories\/([^/]+)\/correct$/.exec(route)
      if (correctMatch !== null && method === 'POST') {
        const oldId = decodeSegment(correctMatch[1] ?? '')
        if (!oldId) { sendJson(res, 400, { error: 'invalid_path', message: '记忆编号不合法。' }); return true }
        const body = await parseJsonBody(req)
        const parsed = z.object({
          title: z.string().trim().min(1).max(160).optional(),
          content: z.string().trim().min(1, '请填写纠正后的内容').max(8000),
          scope: ScopeSchema.optional(),
          kind: KindSchema.optional(),
          projectId: z.string().trim().max(64).nullable().optional(),
          tags: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
          pinned: z.boolean().optional(),
          userFeedback: z.string().trim().max(1000).optional(),
        }).strict().safeParse(body)
        if (!parsed.success) { invalid(res, issuesOf(parsed.error)); return true }
        try {
          const item = memories.correct(oldId, {
            ...(parsed.data.title ? { title: redact(parsed.data.title) } : {}),
            content: redact(parsed.data.content),
            ...(parsed.data.scope ? { scope: parsed.data.scope } : {}),
            ...(parsed.data.kind ? { kind: parsed.data.kind } : {}),
            ...(parsed.data.projectId !== undefined ? { projectId: parsed.data.projectId } : {}),
            ...(parsed.data.tags ? { tags: parsed.data.tags } : {}),
            ...(parsed.data.pinned !== undefined ? { pinned: parsed.data.pinned } : {}),
            ...(parsed.data.userFeedback ? { userFeedback: redact(parsed.data.userFeedback) } : {}),
          })
          sendJson(res, 200, { ok: true, item })
        } catch (error) {
          sendJson(res, 404, { error: 'not_found', message: error instanceof Error ? error.message : String(error) })
        }
        return true
      }

      const memMatch = /^\/memories\/([^/]+)$/.exec(route)
      if (memMatch !== null) {
        const id = decodeSegment(memMatch[1] ?? '')
        if (!id) { sendJson(res, 400, { error: 'invalid_path', message: '记忆编号不合法。' }); return true }
        if (method === 'GET') {
          const item = memories.get(id)
          if (!item) { sendJson(res, 404, { error: 'not_found', message: '找不到这条记忆。' }); return true }
          sendJson(res, 200, { item })
          return true
        }
        if (method === 'PUT') {
          const parsed = MemoryUpdateSchema.safeParse(await parseJsonBody(req))
          if (!parsed.success) { invalid(res, issuesOf(parsed.error)); return true }
          const item = memories.update(id, {
            ...(parsed.data.scope !== undefined ? { scope: parsed.data.scope } : {}),
            ...(parsed.data.kind !== undefined ? { kind: parsed.data.kind } : {}),
            ...(parsed.data.projectId !== undefined ? { projectId: parsed.data.projectId } : {}),
            ...(parsed.data.title !== undefined ? { title: redact(parsed.data.title) } : {}),
            ...(parsed.data.content !== undefined ? { content: redact(parsed.data.content) } : {}),
            ...(parsed.data.tags !== undefined ? { tags: parsed.data.tags } : {}),
            ...(parsed.data.confidence !== undefined ? { confidence: parsed.data.confidence } : {}),
            ...(parsed.data.pinned !== undefined ? { pinned: parsed.data.pinned } : {}),
          })
          if (!item) { sendJson(res, 404, { error: 'not_found', message: '找不到这条记忆。' }); return true }
          sendJson(res, 200, { ok: true, item })
          return true
        }
        if (method === 'DELETE') {
          if (!memories.delete(id)) { sendJson(res, 404, { error: 'not_found', message: '找不到这条记忆。' }); return true }
          sendJson(res, 200, { ok: true })
          return true
        }
        sendJson(res, 404, { error: 'not_found', message: '没有这个接口。' })
        return true
      }

      // ---- 技能库 API ----
      if (route === '/skills' && method === 'GET') {
        const rawScope = url.searchParams.get('scope')
        const enabledRaw = url.searchParams.get('enabled')
        const q = url.searchParams.get('q') || undefined
        const limit = clampInt(url.searchParams.get('limit'), 100, 1, 200)
        sendJson(res, 200, skills.list({
          ...(rawScope === 'director' || rawScope === 'worker' || rawScope === 'both' ? { scope: rawScope } : {}),
          ...(enabledRaw === '1' ? { enabled: true } : enabledRaw === '0' ? { enabled: false } : {}),
          ...(q ? { q } : {}),
          limit,
        }))
        return true
      }

      if (route === '/skills' && method === 'POST') {
        const parsed = SkillCreateSchema.safeParse(await parseJsonBody(req))
        if (!parsed.success) { invalid(res, issuesOf(parsed.error)); return true }
        const item = skills.save({
          ...(parsed.data.slug ? { slug: parsed.data.slug } : {}),
          name: parsed.data.name,
          description: parsed.data.description,
          scope: parsed.data.scope,
          triggers: parsed.data.triggers,
          tags: parsed.data.tags,
          content: redact(parsed.data.content),
          enabled: parsed.data.enabled,
          ...(parsed.data.enabledTools !== undefined ? { enabledTools: normalizeSyncTools(parsed.data.enabledTools) } : {}),
          ...(parsed.data.preferredRunnerId !== undefined ? { preferredRunnerId: parsed.data.preferredRunnerId } : {}),
        })
        try { events.add({ kind: 'skill.saved', level: 'info', text: `保存技能「${item.name}」(${item.slug})`, data: { id: item.id, slug: item.slug } }) } catch { /* ignore */ }
        sendJson(res, 200, { ok: true, item })
        return true
      }

      const skillMatch = /^\/skills\/([^/]+)$/.exec(route)
      if (skillMatch !== null) {
        const id = decodeSegment(skillMatch[1] ?? '')
        if (!id) { sendJson(res, 400, { error: 'invalid_path', message: '技能编号不合法。' }); return true }
        if (method === 'GET') {
          const item = skills.get(id) ?? skills.getBySlug(id)
          if (!item) { sendJson(res, 404, { error: 'not_found', message: '找不到这个技能。' }); return true }
          sendJson(res, 200, { item })
          return true
        }
        if (method === 'PUT') {
          const parsed = SkillUpdateSchema.safeParse(await parseJsonBody(req))
          if (!parsed.success) { invalid(res, issuesOf(parsed.error)); return true }
          const item = skills.update(id, {
            ...(parsed.data.slug !== undefined ? { slug: parsed.data.slug } : {}),
            ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
            ...(parsed.data.description !== undefined ? { description: parsed.data.description } : {}),
            ...(parsed.data.scope !== undefined ? { scope: parsed.data.scope } : {}),
            ...(parsed.data.triggers !== undefined ? { triggers: parsed.data.triggers } : {}),
            ...(parsed.data.tags !== undefined ? { tags: parsed.data.tags } : {}),
            ...(parsed.data.content !== undefined ? { content: redact(parsed.data.content) } : {}),
            ...(parsed.data.enabled !== undefined ? { enabled: parsed.data.enabled } : {}),
            ...(parsed.data.enabledTools !== undefined ? { enabledTools: normalizeSyncTools(parsed.data.enabledTools) } : {}),
            ...(parsed.data.preferredRunnerId !== undefined ? { preferredRunnerId: parsed.data.preferredRunnerId } : {}),
          })
          if (!item) { sendJson(res, 404, { error: 'not_found', message: '找不到这个技能。' }); return true }
          sendJson(res, 200, { ok: true, item })
          return true
        }
        if (method === 'DELETE') {
          if (!skills.delete(id)) { sendJson(res, 404, { error: 'not_found', message: '找不到这个技能。' }); return true }
          sendJson(res, 200, { ok: true })
          return true
        }
        sendJson(res, 404, { error: 'not_found', message: '没有这个接口。' })
        return true
      }

      return false
    },

    directorQueries: {
      memory_search: (args, ctx) => {
        const bounds = resolveDirectorBounds(args, ctx)
        if (bounds.denied) return { items: [], stats: memories.stats() }
        const query = str(args.query) || str(args.q)
        const rawScope = args.scope
        const scopes: MemoryScope[] | undefined = rawScope === 'user' || rawScope === 'project' || rawScope === 'ticket' ? [rawScope] : undefined
        const limit = Math.max(1, Math.min(20, Number(args.limit) || 8))
        const items = query
          ? memories.recall({ query, ...bounds.vis, ...(scopes ? { scopes } : {}), limit, recordUse: false })
          : memories.list({ ...(scopes?.[0] ? { scope: scopes[0] } : {}), ...bounds.vis, enforceVisibility: true, limit }).items
        return { items, stats: memories.stats() }
      },
      memory_list: (args, ctx) => {
        const bounds = resolveDirectorBounds(args, ctx)
        if (bounds.denied) return { items: [], total: 0, stats: memories.stats() }
        const rawScope = args.scope
        const rawKind = args.kind
        const q = str(args.q) || undefined
        const limit = Math.max(1, Math.min(100, Number(args.limit) || 30))
        const offset = Math.max(0, Number(args.offset) || 0)
        return {
          ...memories.list({
            ...(rawScope === 'user' || rawScope === 'project' || rawScope === 'ticket' ? { scope: rawScope } : {}),
            ...(rawKind === 'preference' || rawKind === 'fact' || rawKind === 'pitfall' || rawKind === 'decision' || rawKind === 'retro' ? { kind: rawKind } : {}),
            ...bounds.vis,
            enforceVisibility: true,
            ...(q ? { q } : {}),
            limit,
            offset,
          }),
          stats: memories.stats(),
        }
      },
      skill_list: args => {
        const q = str(args.q) || undefined
        const rawScope = args.scope
        const includeContent = args.includeContent === true
        const res = skills.list({
          ...(rawScope === 'director' || rawScope === 'worker' || rawScope === 'both' ? { scope: rawScope } : {}),
          ...(q ? { q } : {}),
          limit: Math.max(1, Math.min(100, Number(args.limit) || 50)),
        })
        if (includeContent) return res
        // 默认只返回紧凑元信息索引，避免把几十个技能的 100KB+ Markdown 全文一次性灌入对话上下文
        return {
          total: res.total,
          hint: '默认仅返回技能摘要索引；查看单个技能完整 SOP 请调用 skill_get({slug}) 或传 includeContent:true。',
          items: res.items.map(sk => ({
            id: sk.id,
            slug: sk.slug,
            name: sk.name,
            description: sk.description,
            scope: sk.scope,
            enabled: sk.enabled,
            triggers: sk.triggers,
            tags: sk.tags,
            enabledTools: sk.enabledTools,
            useCount: sk.useCount,
            contentChars: sk.content.length,
            updatedAt: sk.updatedAt,
          })),
        }
      },
      skill_search: args => {
        const query = str(args.query) || str(args.q)
        const rawScope = args.scope
        const scope = rawScope === 'worker' ? 'worker' : 'director'
        const limit = Math.max(1, Math.min(20, Number(args.limit) || 8))
        const items = query
          ? skills.match(query, scope, limit, false)
          : skills.list({ scope, enabled: true, limit }).items
        return {
          items: items.map(sk => ({
            id: sk.id,
            slug: sk.slug,
            name: sk.name,
            description: sk.description,
            scope: sk.scope,
            triggers: sk.triggers,
            tags: sk.tags,
            enabled: sk.enabled,
            enabledTools: sk.enabledTools ?? [],
            useCount: sk.useCount,
          })),
        }
      },
      skill_get: args => {
        const key = str(args.slug) || str(args.id) || str(args.name)
        if (!key) return { ok: false, error: '请提供技能 slug 或 id' }
        const hit = skills.get(key) ?? skills.getBySlug(key) ?? skills.match(key, 'director', 1, true)[0]
        if (!hit) return { ok: false, error: `未找到技能「${key}」` }
        skills.markUsed([hit.id])
        return { ok: true, item: hit }
      },
    },

    directorActions: {
      memory_save: (args, ctx) => {
        const title = str(args.title)
        const content = str(args.content)
        if (!title || !content) throw new Error('memory_save 需要提供 title 和 content')
        const bounds = resolveDirectorBounds(args, ctx)
        if (bounds.denied) throw new Error('memory_save 超出当前宿主授权的用户/项目/工单范围')
        const hostTicketId = bounds.vis.ticketId ?? null
        const hostProjectId = bounds.vis.projectId ?? null
        const scope = parseScope(args.scope, hostTicketId && str(args.ticketId) ? 'ticket' : hostProjectId ? 'project' : 'user')
        if (scope === 'user' && !bounds.vis.trustedOwner) {
          throw new Error('当前非可信本人会话，禁止写入个人偏好')
        }
        if (scope === 'project' && !hostProjectId) {
          throw new Error('当前未绑定目标项目，禁止写入项目范围记忆')
        }
        if (scope === 'ticket' && !hostTicketId) {
          throw new Error('当前未绑定目标工单，禁止写入工单范围记忆')
        }
        const ownerKey = scope === 'user' ? (bounds.vis.ownerKey ?? null) : null
        const item = memories.save({
          scope,
          kind: parseKind(args.kind, 'preference'),
          ownerKey,
          projectId: scope === 'user' ? null : hostProjectId,
          ticketId: scope === 'ticket' ? hostTicketId : null,
          sourceTicketId: str(args.sourceTicketId) || hostTicketId || null,
          sourceMessageId: str(args.sourceMessageId) || null,
          ...parseDynamicV2Fields(args),
          title: redact(title),
          content: redact(content),
          tags: strArr(args.tags),
          evidence: strArr(args.evidence),
          ...(typeof args.pinned === 'boolean' ? { pinned: args.pinned } : {}),
          ...(typeof args.confidence === 'number' && Number.isFinite(args.confidence) ? { confidence: Math.max(0.1, Math.min(1, args.confidence)) } : {}),
          source: str(args.source).slice(0, 40) || 'director',
        })
        return { ok: true, item }
      },
      memory_update: (args, ctx) => {
        const id = str(args.id)
        if (!id) throw new Error('memory_update 缺少 id')
        const bounds = resolveDirectorBounds({}, ctx)
        const existing = memories.get(id)
        if (!existing || !isMemoryVisible(existing, bounds.vis)) throw new Error(`找不到记忆 ${id} 或超出当前授权范围`)
        const updated = memories.update(id, {
          ...(args.title !== undefined ? { title: redact(str(args.title)) } : {}),
          ...(args.content !== undefined ? { content: redact(str(args.content)) } : {}),
          ...(args.scope !== undefined ? { scope: parseScope(args.scope, existing.scope) } : {}),
          ...(args.kind !== undefined ? { kind: parseKind(args.kind, existing.kind) } : {}),
          ...parseDynamicV2Fields(args),
          ...(args.tags !== undefined ? { tags: strArr(args.tags) } : {}),
          ...(typeof args.pinned === 'boolean' ? { pinned: args.pinned } : {}),
        })
        if (!updated) throw new Error(`找不到记忆 ${id}`)
        return { ok: true, item: updated }
      },
      memory_correct: (args, ctx) => {
        const oldId = str(args.oldId) || str(args.id)
        const content = str(args.content)
        if (!oldId || !content) throw new Error('memory_correct 需要提供 oldId 和纠正后的 content')
        const bounds = resolveDirectorBounds({}, ctx)
        const existing = memories.get(oldId)
        if (!existing || !isMemoryVisible(existing, bounds.vis)) throw new Error(`找不到原记忆 ${oldId} 或超出当前授权范围`)
        const item = memories.correct(oldId, {
          ...(str(args.title) ? { title: redact(str(args.title)) } : {}),
          content: redact(content),
          ...(args.scope !== undefined ? { scope: parseScope(args.scope, existing.scope) } : {}),
          ...(args.kind !== undefined ? { kind: parseKind(args.kind, existing.kind) } : {}),
          ...parseDynamicV2Fields(args),
          ...(args.tags !== undefined ? { tags: strArr(args.tags) } : {}),
          ...(typeof args.pinned === 'boolean' ? { pinned: args.pinned } : {}),
          ...(str(args.reason) ? { userFeedback: redact(str(args.reason)) } : {}),
          ...(str(args.sourceMessageId) ? { sourceMessageId: str(args.sourceMessageId) } : {}),
          source: 'director_correction',
        })
        return { ok: true, item }
      },
      memory_revoke: (args, ctx) => {
        const id = str(args.id)
        const reason = str(args.reason) ? redact(str(args.reason)) : undefined
        if (id) {
          const hostBounds = resolveDirectorBounds({}, ctx)
          const existing = memories.get(id)
          if (!existing || !isMemoryVisible(existing, hostBounds.vis)) {
            return { ok: false, id, error: '找不到该记忆或超出当前授权范围' }
          }
          return { ok: memories.revoke(id, { ...(reason ? { reason } : {}), source: 'director_revoke' }), id }
        }
        const bounds = resolveDirectorBounds(args, ctx)
        if (bounds.denied) return { ok: false, count: 0, items: [] }
        const revoked = memories.revokeMatching({
          ...(bounds.vis.ownerKey ? { ownerKey: bounds.vis.ownerKey } : {}),
          ...(bounds.vis.projectId ? { projectId: bounds.vis.projectId } : {}),
          ...(bounds.vis.ticketId ? { ticketId: bounds.vis.ticketId } : {}),
          ...(str(args.ruleKey) ? { ruleKey: str(args.ruleKey) } : {}),
          ...(str(args.query) ? { query: str(args.query) } : {}),
          ...(reason ? { reason } : {}),
        })
        return { ok: revoked.length > 0, count: revoked.length, items: revoked }
      },
      memory_delete: (args, ctx) => {
        const id = str(args.id)
        if (!id) throw new Error('memory_delete 缺少 id')
        const hostBounds = resolveDirectorBounds({}, ctx)
        const existing = memories.get(id)
        if (!existing || !isMemoryVisible(existing, hostBounds.vis)) {
          throw new Error(`找不到记忆 ${id} 或超出当前授权范围`)
        }
        return { ok: memories.delete(id), id }
      },
      skill_save: args => {
        const name = str(args.name)
        const content = str(args.content)
        if (!name || !content) throw new Error('skill_save 需要提供 name 和 content')
        const rawTools = Array.isArray(args.enabledTools)
          ? args.enabledTools.filter((x): x is string => typeof x === 'string')
          : undefined
        const item = skills.save({
          ...(str(args.slug) ? { slug: str(args.slug) } : {}),
          name,
          description: str(args.description),
          scope: parseSkillScope(args.scope, 'both'),
          triggers: strArr(args.triggers),
          tags: strArr(args.tags),
          content: redact(content),
          enabled: typeof args.enabled === 'boolean' ? args.enabled : true,
          ...(rawTools !== undefined ? { enabledTools: normalizeSyncTools(rawTools) } : {}),
          ...(args.preferredRunnerId !== undefined ? { preferredRunnerId: str(args.preferredRunnerId) || null } : {}),
        })
        return { ok: true, item }
      },
      skill_delete: args => {
        const id = str(args.id)
        const target = id ? skills.get(id) : (str(args.slug) ? skills.getBySlug(str(args.slug)) : undefined)
        if (!target) throw new Error('找不到要删除的技能')
        return { ok: skills.delete(target.id), id: target.id, slug: target.slug }
      },
    },

    directorPromptSection: ctx => {
      const planned = planDirectorMemoryAndSkills({
        userMessage: ctx.userMessage ?? '',
        channel: ctx.channel,
        userId: ctx.userId,
        ...(ctx.ownerKey ? { ownerKey: ctx.ownerKey } : {}),
        ...(ctx.trustedOwner !== undefined ? { trustedOwner: ctx.trustedOwner } : {}),
        ...(ctx.projectId !== undefined ? { projectId: ctx.projectId } : {}),
        ...(ctx.ticketId !== undefined ? { ticketId: ctx.ticketId } : {}),
        ...(ctx.focusTicketId !== undefined ? { focusTicketId: ctx.focusTicketId } : {}),
        ...(ctx.intentKind ? { intentKind: ctx.intentKind } : {}),
        ...(ctx.taskType !== undefined ? { taskType: ctx.taskType } : {}),
        ...(ctx.ephemeralDirectives ? { ephemeralDirectives: ctx.ephemeralDirectives } : {}),
        memories,
        skills,
        ...(getTicketSummary ? { getTicketSummary } : {}),
        recordUse: ctx.recordUse === true,
      })

      recordMemoryPluginPlan(plugin, planned)

      return planned.sections.combinedMemorySkillSection || undefined
    },

    workerPromptSection: ctx => {
      const queryText = [ctx.title ?? '', ctx.promptText ?? ''].join(' ').trim()
      const shouldRecordUse = ctx.recordUse !== false
      const visBounds = {
        ...(ctx.ownerKey ? { ownerKey: ctx.ownerKey } : {}),
        trustedOwner: ctx.trustedOwner ?? false,
        ...(ctx.projectId ? { projectId: ctx.projectId } : {}),
        ticketId: ctx.ticketId,
      }
      // 1. 独立保底提取当前项目/工单适用的强制约束（mandatory），无需先匹配关键词，也不被普通热门记忆挤掉
      const mandatoryItems = memories.list({
        ...visBounds,
        effect: 'mandatory',
        enforceVisibility: true,
        limit: 8,
      }).items
      const mandatoryIds = new Set(mandatoryItems.map(m => m.id))

      // 2. 按任务相关性检索最小必要的项目/工单经验，移除无条件全局置顶灌入
      const recalledOptional = queryText
        ? memories.recall({
            query: queryText,
            ...visBounds,
            scopes: ctx.projectId ? ['ticket', 'project'] : ['ticket'],
            limit: 6,
            includePinned: false,
            minScore: MIN_RECALL_SCORE,
            recordUse: false,
          }).filter(m => !mandatoryIds.has(m.id)).slice(0, 4)
        : []

      const selectedMemories = [...mandatoryItems, ...recalledOptional]
      if (shouldRecordUse && selectedMemories.length > 0) {
        memories.markUsed(selectedMemories.map(m => m.id))
      }

      const matchedSkills = queryText ? skills.match(queryText, 'worker', 2, false) : []
      if (selectedMemories.length === 0 && matchedSkills.length === 0) {
        return [
          '## 平台长期记忆与技能工具',
          '- 你可以调用 MCP 工具 `sa_memory_search` 检索当前授权范围内的避坑经验，调用 `sa_memory_save` 沉淀项目约定或踩坑解法，调用 `sa_skill_get` 查阅 SOP。',
        ].join('\n')
      }

      const lines: string[] = [
        '## 平台任务约束与相关经验（最小上下文按需注入）',
        '- 过程中可按需调用 MCP 工具 `sa_memory_search`、`sa_memory_save`、`sa_skill_get`。',
      ]
      if (mandatoryItems.length > 0) {
        lines.push('', '### 必须遵守的强制约束（Mandatory）')
        for (const m of mandatoryItems) {
          const ev = m.evidenceRef ? `（证据引用: ${m.evidenceRef}）` : ''
          lines.push(`- [${SCOPE_LABEL[m.scope]}·强制] **${m.title}**：${m.content.slice(0, 320)}${ev}`)
        }
      }
      if (recalledOptional.length > 0) {
        lines.push('', '### 相关历史记忆与项目避坑')
        for (const m of recalledOptional) {
          const ev = m.evidenceRef ? `（证据引用: ${m.evidenceRef}）` : ''
          lines.push(`- [${SCOPE_LABEL[m.scope]}·${KIND_LABEL[m.kind]}] **${m.title}**：${m.content.slice(0, 360)}${ev}`)
        }
      }
      if (matchedSkills.length > 0) {
        lines.push('', '### 匹配的参考技能（SOP）')
        let budget = 3200
        const usedSkillIds: string[] = []
        for (const sk of matchedSkills) {
          const body = sk.content.slice(0, Math.min(1400, budget))
          if (!body) break
          budget -= body.length
          usedSkillIds.push(sk.id)
          skills.recordTicketUse(ctx.ticketId, sk)
          lines.push(`#### ${sk.name} (\`${sk.slug}@v${sk.activeVersion}\`)`, body)
        }
        if (shouldRecordUse && usedSkillIds.length > 0) {
          skills.markUsed(usedSkillIds)
        }
      }
      return lines.join('\n')
    },

    registerWorkerMcpTools: (server, ctx) => {
      server.registerTool('sa_memory_search', {
        description: 'Search long-term platform memories (user preferences, project pitfalls, architecture decisions, and past ticket retrospectives).',
        inputSchema: z.strictObject({
          query: z.string().trim().min(1).max(400).describe('Keywords or topic to search.'),
          scope: z.enum(['user', 'project', 'ticket']).optional().describe('Optional scope filter.'),
          limit: z.number().int().min(1).max(15).optional().describe('Max records to return (default 6).'),
        }),
      }, async args => {
        const items = memories.recall({
          query: args.query,
          ...(ctx.ownerKey ? { ownerKey: ctx.ownerKey } : {}),
          trustedOwner: ctx.trustedOwner ?? false,
          ...(ctx.projectId ? { projectId: ctx.projectId } : {}),
          ticketId: ctx.ticketId,
          ...(args.scope ? { scopes: [args.scope] } : {}),
          limit: args.limit ?? 6,
          recordUse: false,
        })
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              items: items.map(m => ({
                id: m.id,
                scope: m.scope,
                kind: m.kind,
                title: m.title,
                content: m.content,
                tags: m.tags,
                pinned: m.pinned,
              })),
            }),
          }],
        }
      })

      server.registerTool('sa_memory_save', {
        description: 'Save a durable engineering pitfall, architecture decision, or project convention into long-term memory so future tickets avoid repeating mistakes. Never store secrets.',
        inputSchema: z.strictObject({
          title: z.string().trim().min(1).max(160).describe('Concise title summarizing the lesson or fact.'),
          content: z.string().trim().min(1).max(4000).describe('Actionable details, commands, or constraints.'),
          scope: z.enum(['user', 'project', 'ticket']).optional().describe('Defaults to project when bound to a project, otherwise ticket.'),
          kind: z.enum(['preference', 'fact', 'pitfall', 'decision', 'retro']).optional().describe('Defaults to pitfall.'),
          tags: z.array(z.string().trim().min(1).max(40)).max(10).optional(),
        }),
      }, async args => {
        // 禁止外部执行器写入本人 user 偏好或产生无项目的孤儿 project 记录
        const requestedScope = args.scope === 'user' ? undefined : args.scope
        const scope: MemoryScope = requestedScope === 'project' && ctx.projectId
          ? 'project'
          : (requestedScope === 'ticket' ? 'ticket' : (ctx.projectId ? 'project' : 'ticket'))
        const saved = memories.save({
          scope,
          kind: args.kind === 'preference' ? 'decision' : (args.kind ?? 'pitfall'),
          projectId: ctx.projectId ?? null,
          ticketId: scope === 'ticket' ? ctx.ticketId : null,
          sourceTicketId: ctx.ticketId,
          effect: 'advisory',
          title: redact(args.title),
          content: redact(args.content),
          ...(args.tags ? { tags: args.tags } : {}),
          source: 'worker',
        })
        return {
          content: [{ type: 'text', text: JSON.stringify({ saved: true, id: saved.id, scope: saved.scope, title: saved.title }) }],
        }
      })

      server.registerTool('sa_skill_get', {
        description: 'Look up a reusable platform SOP / Skill by slug or topic keywords.',
        inputSchema: z.strictObject({
          query: z.string().trim().min(1).max(200).describe('Skill slug, name, or keywords.'),
        }),
      }, async args => {
        const hit = skills.getBySlug(args.query) ?? skills.get(args.query) ?? skills.match(args.query, 'worker', 1, true)[0]
        if (!hit) {
          return { content: [{ type: 'text', text: JSON.stringify({ found: false, available: skills.list({ scope: 'worker', enabled: true, limit: 20 }).items.map(s => ({ slug: s.slug, name: s.name })) }) }] }
        }
        skills.markUsed([hit.id])
        return {
          content: [{ type: 'text', text: JSON.stringify({ found: true, slug: hit.slug, name: hit.name, description: hit.description, content: hit.content }) }],
        }
      })
    },

    onDomainEvent: event => {
      if (event.type !== 'ticket.ended' || !getTicketSummary) return
      const runRetro = (): void => {
        const info = getTicketSummary(event.data.ticketId)
        if (!info) return
        const outcome = info.outcome ?? 'closed'
        // 人工主动停止的工单不产生复盘噪音
        if (outcome === 'stopped') return
        const summary = redact((info.summary ?? '').trim())
        if (summary.length < 12) return

        // 严格按真实工单终态分类，绝不把 closed / dropped / failed 误标为 completed
        const labelMap: Record<string, string> = {
          completed: '完工复盘',
          merged: '已合并复盘',
          closed: '已关闭记录',
          dropped: '已放弃教训',
          failed: '失败教训',
        }
        const outcomeLabel = labelMap[outcome] ?? `结束记录(${outcome})`
        const acceptanceStatus = info.acceptanceStatus ?? 'not_checked'
        const isSuccess = outcome === 'completed' || outcome === 'merged'
        const tags = [
          `outcome:${outcome}`,
          `acceptance:${acceptanceStatus}`,
          ...(isSuccess ? ['completed'] : [outcome]),
          'auto-retro',
        ]
        memories.save({
          scope: info.projectId ? 'project' : 'ticket',
          kind: 'retro',
          projectId: info.projectId ?? null,
          ticketId: event.data.ticketId,
          sourceTicketId: event.data.ticketId,
          effect: 'advisory',
          title: `${outcomeLabel}：${redact(info.title).slice(0, 120)}`,
          content: summary.slice(0, 1800),
          tags,
          confidence: acceptanceStatus === 'met' ? 0.85 : isSuccess ? 0.72 : 0.65,
          source: 'auto_retro',
          ticketOutcome: outcome,
          acceptanceStatus,
          evidenceRef: `ticket:${event.data.ticketId}`,
          evidence: [`ticket:${event.data.ticketId}`, `outcome:${outcome}`, `acceptance:${acceptanceStatus}`],
        })
      }
      if (afterCommit) afterCommit(runRetro)
      else runRetro()
    },
  }

  PLUGIN_HANDLES.set(plugin, {
    memories,
    skills,
    recordPlan: planned => {
      statsState.pinnedInjected = planned.selectedMandatoryIds.length + planned.selectedHabitIds.length
      statsState.recalledInjected = planned.selectedOptionalIds.length
      statsState.skillsIndexed = planned.indexedSkillCount
      statsState.skillsLoadedFull = planned.selectedSkillIds.length
    },
    getStats: () => ({
      ...statsState,
      activeMemories: memories.stats().total,
    }),
    compact: opts => {
      const res = memories.compact(opts)
      statsState.compactedCount += res.compactedCount
      statsState.activeMemories = res.activeAfter
      return res
    },
  })

  return plugin
}
