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
  MIN_RECALL_SCORE,
  type MemoryCompactOptions,
  type MemoryCompactResult,
  type MemoryKind,
  type MemoryScope,
  type MemoryStore,
} from './store.ts'
import { normalizeSyncTools, type SkillRecord, type SkillScope, type SkillStore } from '../skills/store.ts'
import { issuesOf } from '../admin/http.ts'
import { buildCompactIntentSummary, buildOwnerIntentProfile } from '../director/intent-learner.ts'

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
  compact: (opts?: MemoryCompactOptions) => MemoryCompactResult
}

const PLUGIN_HANDLES = new WeakMap<SubsystemPlugin, MemoryPluginInternalHandle>()

/** 读取记忆与技能插件最近一次注入统计与整理计数（无副作用，供 `/api/director/status` 使用）。 */
export function getMemoryPluginStats(plugin: SubsystemPlugin | undefined): MemoryPluginPromptStats | undefined {
  return plugin ? PLUGIN_HANDLES.get(plugin)?.getStats() : undefined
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
const SkillScopeSchema = z.enum(['director', 'worker', 'both'])
const SyncToolInputSchema = z.enum(['pi', 'pi-cli', 'claude-code', 'codex', 'opencode', 'agy'])

const MemoryCreateSchema = z.object({
  scope: ScopeSchema.default('user'),
  kind: KindSchema.default('fact'),
  projectId: z.string().trim().max(64).nullable().optional(),
  ticketId: z.string().trim().max(64).nullable().optional(),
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
          scope: parsed.data.scope,
          kind: parsed.data.kind,
          ...(parsed.data.projectId !== undefined ? { projectId: parsed.data.projectId } : {}),
          ...(parsed.data.ticketId !== undefined ? { ticketId: parsed.data.ticketId } : {}),
          title: redact(parsed.data.title),
          content: redact(parsed.data.content),
          ...(parsed.data.tags ? { tags: parsed.data.tags } : {}),
          ...(parsed.data.confidence !== undefined ? { confidence: parsed.data.confidence } : {}),
          ...(parsed.data.pinned !== undefined ? { pinned: parsed.data.pinned } : {}),
          source: 'user',
        })
        try { events.add({ kind: 'memory.saved', level: 'info', text: `保存记忆「${item.title}」`, data: { id: item.id, scope: item.scope } }) } catch { /* ignore */ }
        sendJson(res, 200, { ok: true, item })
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
      memory_search: args => {
        const query = str(args.query) || str(args.q)
        const projectId = str(args.projectId) || undefined
        const limit = Math.max(1, Math.min(20, Number(args.limit) || 8))
        const items = query
          ? memories.recall({ query, ...(projectId ? { projectId } : {}), limit, recordUse: true })
          : memories.list({ ...(projectId ? { projectId } : {}), limit }).items
        return { items, stats: memories.stats() }
      },
      memory_list: args => {
        const rawScope = args.scope
        const rawKind = args.kind
        const projectId = str(args.projectId) || undefined
        const q = str(args.q) || undefined
        const limit = Math.max(1, Math.min(100, Number(args.limit) || 30))
        return {
          ...memories.list({
            ...(rawScope === 'user' || rawScope === 'project' || rawScope === 'ticket' ? { scope: rawScope } : {}),
            ...(rawKind === 'preference' || rawKind === 'fact' || rawKind === 'pitfall' || rawKind === 'decision' || rawKind === 'retro' ? { kind: rawKind } : {}),
            ...(projectId ? { projectId } : {}),
            ...(q ? { q } : {}),
            limit,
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
      memory_save: args => {
        const title = str(args.title)
        const content = str(args.content)
        if (!title || !content) throw new Error('memory_save 需要提供 title 和 content')
        const item = memories.save({
          scope: parseScope(args.scope, args.projectId ? 'project' : 'user'),
          kind: parseKind(args.kind, 'preference'),
          projectId: str(args.projectId) || null,
          title: redact(title),
          content: redact(content),
          tags: strArr(args.tags),
          ...(typeof args.pinned === 'boolean' ? { pinned: args.pinned } : {}),
          ...(typeof args.confidence === 'number' && Number.isFinite(args.confidence) ? { confidence: Math.max(0.1, Math.min(1, args.confidence)) } : {}),
          source: str(args.source).slice(0, 40) || 'director',
        })
        return { ok: true, item }
      },
      memory_update: args => {
        const id = str(args.id)
        if (!id) throw new Error('memory_update 缺少 id')
        const updated = memories.update(id, {
          ...(args.title !== undefined ? { title: redact(str(args.title)) } : {}),
          ...(args.content !== undefined ? { content: redact(str(args.content)) } : {}),
          ...(args.scope !== undefined ? { scope: parseScope(args.scope, 'user') } : {}),
          ...(args.kind !== undefined ? { kind: parseKind(args.kind, 'fact') } : {}),
          ...(args.tags !== undefined ? { tags: strArr(args.tags) } : {}),
          ...(typeof args.pinned === 'boolean' ? { pinned: args.pinned } : {}),
        })
        if (!updated) throw new Error(`找不到记忆 ${id}`)
        return { ok: true, item: updated }
      },
      memory_correct: args => {
        const oldId = str(args.oldId) || str(args.id)
        const content = str(args.content)
        if (!oldId || !content) throw new Error('memory_correct 需要提供 oldId 和纠正后的 content')
        const item = memories.correct(oldId, {
          ...(str(args.title) ? { title: redact(str(args.title)) } : {}),
          content: redact(content),
          ...(args.scope !== undefined ? { scope: parseScope(args.scope, 'user') } : {}),
          ...(args.kind !== undefined ? { kind: parseKind(args.kind, 'preference') } : {}),
          ...(args.tags !== undefined ? { tags: strArr(args.tags) } : {}),
          ...(typeof args.pinned === 'boolean' ? { pinned: args.pinned } : {}),
          ...(str(args.reason) ? { userFeedback: redact(str(args.reason)) } : {}),
          source: 'director_correction',
        })
        return { ok: true, item }
      },
      memory_delete: args => {
        const id = str(args.id)
        if (!id) throw new Error('memory_delete 缺少 id')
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
      const userMessage = ctx.userMessage?.trim() ?? ''
      const userMessageLower = userMessage.toLowerCase()
      const projectId = ctx.focusTicketId ? getTicketSummary?.(ctx.focusTicketId)?.projectId : undefined

      // 1. 分层有界记忆检索（Core Pinned <= 4 条 / Recall Top-K <= 4 条 / Compact Intent Summary <= 500 字）
      const pinnedAll = memories.list({ pinned: true, limit: 12 }).items
      const sortedPinned = [...pinnedAll].sort((a, b) => {
        const aProj = projectId && a.projectId === projectId ? 1 : 0
        const bProj = projectId && b.projectId === projectId ? 1 : 0
        return bProj - aProj || b.useCount - a.useCount || b.confidence - a.confidence || b.updatedAt.localeCompare(a.updatedAt)
      })
      const corePinned = sortedPinned.slice(0, 4)
      const pinnedIds = new Set(corePinned.map(m => m.id))

      const recalled = userMessage
        ? memories.recall({
          query: userMessage,
          ...(projectId ? { projectId } : {}),
          limit: 6,
          includePinned: false,
          minScore: MIN_RECALL_SCORE,
          recordUse: true,
        })
          .filter(m => !pinnedIds.has(m.id))
          .slice(0, 4)
        : []

      // 仅读取少量活跃条目生成紧凑摘要（<= 500 字），不再全量拉取 120 条拼接
      const sampleActive = memories.list({ limit: 16 }).items
      const compactSummary = buildCompactIntentSummary(sampleActive, { maxChars: 500, excludeIds: pinnedIds })

      // 2. Skill 渐进式披露：L1 目录索引（<= 12 条 / <= 1_200 字）+ L2 按需激活（<= Top-2 / 单条 <= 1_600 / 总长 <= 2_800 字）
      const allSkills = skills.list({ scope: 'director', enabled: true, limit: 100 }).items
      const terms = userMessage ? extractSearchTerms(userMessage) : []
      const rankedSkills = allSkills
        .map(skill => ({ skill, ...scoreSkillRelevance(skill, userMessageLower, terms, projectId) }))
        .sort((a, b) =>
          b.l2Score - a.l2Score
          || b.l1Score - a.l1Score
          || b.skill.useCount - a.skill.useCount
          || b.skill.updatedAt.localeCompare(a.skill.updatedAt),
        )

      const l2Matched = userMessage
        ? rankedSkills.filter(r => r.l2Score > 0).slice(0, SKILL_L2_MAX_ITEMS).map(r => r.skill)
        : []
      if (l2Matched.length > 0) {
        skills.markUsed(l2Matched.map(s => s.id))
      }

      const l2Lines: string[] = []
      if (l2Matched.length > 0) {
        l2Lines.push('### 本轮按需激活的技能 SOP（L2 完整指令）')
        let l2Used = l2Lines[0]!.length
        for (const sk of l2Matched) {
          const header = `#### [${sk.slug}] ${sk.name} (v${sk.activeVersion})`
          const remainForBody = Math.min(SKILL_L2_ITEM_MAX_CHARS, SKILL_L2_MAX_CHARS - l2Used - header.length - 4)
          if (remainForBody < 60) break
          const body = sk.content.trim().slice(0, remainForBody)
          l2Lines.push(header, body)
          l2Used += header.length + body.length + 2
        }
      }
      const l2Section = clampSectionLines(l2Lines, SKILL_L2_MAX_CHARS)

      // 当 L2 激活较大 SOP 正文时，为确保整个插件与系统总预算可控，适当收紧记忆与 L1 篇幅以优先保住 L2 正文
      const l1Budget = l2Section.length > 1_800 ? 700 : SKILL_L1_MAX_CHARS
      const l1MaxItems = l2Section.length > 2_000 ? 6 : SKILL_L1_MAX_ITEMS
      const l1Candidates = rankedSkills.slice(0, l1MaxItems).map(r => r.skill)
      const l1OverflowHintReserve = allSkills.length > l1Candidates.length ? 85 : 0
      const l1ContentBudget = Math.max(200, l1Budget - l1OverflowHintReserve)
      const l1Lines: string[] = []
      let skillsIndexed = 0
      if (allSkills.length > 0) {
        l1Lines.push('### 可用技能目录索引（L1，需细节请调用 `skill_search` / `skill_get`）')
        let used = l1Lines[0]!.length
        for (const sk of l1Candidates) {
          const tr = sk.triggers.slice(0, 3).join(',') || '按需'
          const summary = (sk.description || '已沉淀 SOP').replace(/\s+/g, ' ').trim().slice(0, 40)
          const line = `- [${sk.slug}] ${sk.name} | 触发词: ${tr} | ${summary}`
          if (used + 1 + line.length > l1ContentBudget) break
          l1Lines.push(line)
          used += 1 + line.length
          skillsIndexed += 1
        }
        if (allSkills.length > skillsIndexed) {
          l1Lines.push(`- （共 ${allSkills.length} 个启用技能，仅显示前 ${skillsIndexed} 项；更多请调用 \`skill_search\` / \`skill_get\`）`)
        }
      }
      const l1Section = clampSectionLines(l1Lines, l1Budget)

      const memBudget = l2Section.length > 1_600
        ? Math.max(900, Math.min(MEMORY_SECTION_MAX_CHARS, 3_600 - l2Section.length - l1Section.length))
        : MEMORY_SECTION_MAX_CHARS
      const memItemMaxChars = memBudget < 1_500 ? 130 : 200
      const recallItemMaxChars = memBudget < 1_500 ? 140 : 220

      const memLines: string[] = [
        '## 长期记忆与技能库（已启用 · 分层有界注入）',
        '- 查询：`platform_query` 支持 `memory_search`、`memory_list`、`skill_search`、`skill_get({slug|id})`；写入：`subsystem_action` 支持 `memory_save`、`memory_update`、`memory_correct`、`memory_delete`、`skill_save`、`skill_delete`。',
      ]
      if (corePinned.length > 0) {
        memLines.push('', '### 核心置顶规则（Core Pinned）')
        for (const m of corePinned) {
          memLines.push(`- [${SCOPE_LABEL[m.scope]}·${KIND_LABEL[m.kind]}] **${m.title}**：${m.content.replace(/\s+/g, ' ').slice(0, memItemMaxChars)}`)
        }
      }
      if (recalled.length > 0) {
        memLines.push('', '### 按需召回记忆（Recall Top-K）')
        for (const m of recalled) {
          memLines.push(`- [${SCOPE_LABEL[m.scope]}·${KIND_LABEL[m.kind]}] **${m.title}**：${m.content.replace(/\s+/g, ' ').slice(0, recallItemMaxChars)}`)
        }
      }
      if (compactSummary) {
        memLines.push('', compactSummary)
      }
      const memorySection = clampSectionLines(memLines, memBudget)

      statsState.pinnedInjected = corePinned.length
      statsState.recalledInjected = recalled.length
      statsState.skillsIndexed = skillsIndexed
      statsState.skillsLoadedFull = l2Matched.length
      statsState.activeMemories = memories.stats().total

      return [memorySection, l1Section, l2Section].filter(Boolean).join('\n\n')
    },

    workerPromptSection: ctx => {
      const queryText = [ctx.title ?? '', ctx.promptText ?? ''].join(' ').trim()
      const recalled = memories.recall({
        query: queryText,
        ...(ctx.projectId ? { projectId: ctx.projectId } : {}),
        limit: 6,
        includePinned: true,
        recordUse: true,
      })
      const matchedSkills = queryText ? skills.match(queryText, 'worker', 3, true) : []
      if (recalled.length === 0 && matchedSkills.length === 0) {
        return [
          '## 平台长期记忆与技能工具',
          '- 你可以调用 MCP 工具 `sa_memory_search` 检索历史避坑经验与用户偏好，调用 `sa_memory_save` 沉淀新发现的重要项目约定或踩坑解法，调用 `sa_skill_get` 查阅可复用 SOP。',
        ].join('\n')
      }

      const lines: string[] = [
        '## 平台长期记忆与相关技能（自动召回，供执行参考）',
        '- 过程中可随时调用 MCP 工具 `sa_memory_search`、`sa_memory_save`、`sa_skill_get` 读写长期经验。',
      ]
      if (recalled.length > 0) {
        lines.push('', '### 相关历史记忆与项目避坑')
        for (const m of recalled) {
          lines.push(`- [${SCOPE_LABEL[m.scope]}·${KIND_LABEL[m.kind]}] **${m.title}**：${m.content.slice(0, 380)}`)
        }
      }
      if (matchedSkills.length > 0) {
        lines.push('', '### 匹配的参考技能（SOP）')
        let budget = 3600
        for (const sk of matchedSkills) {
          skills.recordTicketUse(ctx.ticketId, sk)
          const body = sk.content.slice(0, Math.min(1400, budget))
          if (!body) break
          budget -= body.length
          lines.push(`#### ${sk.name} (\`${sk.slug}@v${sk.activeVersion}\`)`, body)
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
          ...(ctx.projectId ? { projectId: ctx.projectId } : {}),
          ...(args.scope ? { scopes: [args.scope] } : {}),
          limit: args.limit ?? 6,
          recordUse: true,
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
        const scope: MemoryScope = args.scope ?? (ctx.projectId ? 'project' : 'ticket')
        const saved = memories.save({
          scope,
          kind: args.kind ?? 'pitfall',
          projectId: scope === 'project' ? (ctx.projectId ?? null) : null,
          ticketId: ctx.ticketId,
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
          title: `${outcomeLabel}：${redact(info.title).slice(0, 120)}`,
          content: summary.slice(0, 1800),
          tags,
          confidence: acceptanceStatus === 'met' ? 0.85 : isSuccess ? 0.72 : 0.65,
          source: 'auto_retro',
          ticketOutcome: outcome,
          acceptanceStatus,
          evidence: [`ticket:${event.data.ticketId}`, `outcome:${outcome}`, `acceptance:${acceptanceStatus}`],
        })
      }
      if (afterCommit) afterCommit(runRetro)
      else runRetro()
    },
  }

  PLUGIN_HANDLES.set(plugin, {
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
