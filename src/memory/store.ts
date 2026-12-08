/**
 * 三层长期记忆存储与混合检索引擎（SQLite + FTS5 + SQL 关键词直查 + 纠正链）。
 *
 * 作用域三层划分：
 * - `user`：跨项目的全局偏好、常用环境、沟通习惯、系统约束；
 * - `project`：绑定具体 `projectId` 的代码库约定、构建部署坑点、架构决策；
 * - `ticket`：单次工单提炼的复盘经验（`retro`）与事实片段，分别记录工单终态、验收结果与用户反馈。
 *
 * 召回保证：
 * - 不再受“最近 N 条”候选截断限制：通过 FTS5 倒排 + SQL LIKE 直查 + 项目全量 + 置顶四路并集取候选，
 *   即便后续写入 300+ 条无关记录，含唯一关键词的旧记忆依然可稳定召回，且严格遵守 `projectId` 作用域隔离；
 * - 已被更新记忆纠正替代（`superseded_by IS NOT NULL`）的旧记忆自动退出默认召回。
 */
import { createHash, randomBytes } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { MemoryKind, MemoryRecord, MemoryScope } from '../shared/api-types.ts'

export type { MemoryKind, MemoryRecord, MemoryScope }

export const MAX_ACTIVE_PINNED = 12
export const MEMORY_SIMILARITY_THRESHOLD = 0.65
export const MIN_RECALL_SCORE = 1.5

export interface MemoryCreateInput {
  scope: MemoryScope
  kind: MemoryKind
  projectId?: string | null
  ticketId?: string | null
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
}

export interface MemoryUpdateInput {
  scope?: MemoryScope
  kind?: MemoryKind
  projectId?: string | null
  title?: string
  content?: string
  tags?: string[]
  confidence?: number
  pinned?: boolean
  userFeedback?: string | null
  evidence?: string[]
}

export interface MemoryListQuery {
  scope?: MemoryScope
  kind?: MemoryKind
  projectId?: string
  pinned?: boolean
  includeSuperseded?: boolean
  q?: string
  limit?: number
  offset?: number
}

export interface MemoryRecallOptions {
  query: string
  projectId?: string
  scopes?: readonly MemoryScope[]
  limit?: number
  includePinned?: boolean
  includeSuperseded?: boolean
  /** 最低多因子相关性分数阈值（未传时不做额外阈值过滤，传入如 `MIN_RECALL_SCORE` 时宁缺毋滥）。 */
  minScore?: number
  /** 命中后是否自动递增 `useCount`（默认 false，仅实际注入 Prompt 时置 true）。 */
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

interface MemoryRow {
  id: string
  scope: string
  kind: string
  project_id: string | null
  ticket_id: string | null
  title: string
  content: string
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
  created_at: string
  updated_at: string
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

function rowToRecord(row: MemoryRow): MemoryRecord {
  const evidence = parseStrings(row.evidence_json)
  return {
    id: row.id,
    scope: row.scope as MemoryScope,
    kind: row.kind as MemoryKind,
    projectId: row.project_id,
    ticketId: row.ticket_id,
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
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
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
  for (const m of normalized.matchAll(/[\u4e00-\u9fa5]{2,}/g)) {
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
    .filter(t => /^[a-z0-9_.-]{2,}$/.test(t) || /^[\u4e00-\u9fa5]{2,}$/.test(t))
    .slice(0, 12)
    .map(t => `"${t.replace(/"/g, '')}"`)
  return safe.length > 0 ? safe.join(' OR ') : undefined
}

function normalizeSimilarityText(text: string): string {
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
  for (const m of normText.matchAll(/[\u4e00-\u9fa5]+/g)) {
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

function extractNumbers(text: string): Set<string> {
  const out = new Set<string>()
  for (const m of text.matchAll(/\d+(?:\.\d+)?/g)) {
    out.add(m[0])
  }
  return out
}

function extractEntityTokens(text: string): Set<string> {
  const out = new Set<string>()
  // 提取专有英文词（首字母大写/全大写）、带连接符/下划线/数字的标识符及独立大写字母代号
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
 * 检测两条记忆在合并前是否存在极性冲突、数值/端口差异或专有实体替换冲突：
 * - 极性冲突（如“禁止使用 rm -rf” vs “允许使用 rm -rf”、“关闭调试” vs “开启调试”）禁止合并；
 * - 关键数字/端口冲突（如 `8081` vs `8082`、`3001` vs `3002`）禁止合并；
 * - 对称专有实体冲突（如 `Alpha` vs `Beta`、`Redis` vs `MySQL`）禁止合并。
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

function protectedPinRank(tagsJsonOrArr: string | readonly string[]): number {
  const tags = (typeof tagsJsonOrArr === 'string' ? parseStrings(tagsJsonOrArr) : tagsJsonOrArr)
    .map(t => t.trim().toLowerCase())
  if (tags.includes('redline')) return 2
  if (tags.includes('explicit_pin')) return 1
  return 0
}

function isProtectedPriorityMemory(tagsJsonOrArr: string | readonly string[]): boolean {
  return protectedPinRank(tagsJsonOrArr) > 0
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

export class MemoryStore {
  private readonly ftsEnabled: boolean

  constructor(private readonly db: DatabaseSync) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS memories (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        kind TEXT NOT NULL,
        project_id TEXT,
        ticket_id TEXT,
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
      CREATE INDEX IF NOT EXISTS idx_memories_scope ON memories(scope, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_memories_project ON memories(project_id, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_memories_pinned ON memories(pinned DESC, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_memories_ticket ON memories(ticket_id);
    `)

    // 兼容已存在的旧版 memories 表：增量补充新增列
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
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_memories_content_hash ON memories(scope, kind, project_id, content_hash)')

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

  /**
   * 新增一条记忆；若未指定 `supersedesId`：
   * 1. 同作用域/同项目存在未过时的同名标题时原地合并更新；
   * 2. 同 `scope + kind + projectId` 下标题/内容相似度 >= `MEMORY_SIMILARITY_THRESHOLD` (0.65) 时原地合并（提升 `confidence` 与 `evidence`），不新增重复条目；
   * 3. 全局活跃置顶数量严格受 `MAX_ACTIVE_PINNED` (12) 限制，超出时自动将最冷置顶降级为 `pinned = false`。
   */
  save(input: MemoryCreateInput, now = new Date()): MemoryRecord {
    const title = input.title.trim().slice(0, 160)
    const content = input.content.trim().slice(0, 8_000)
    if (!title) throw new Error('记忆标题不能为空')
    if (!content) throw new Error('记忆内容不能为空')
    const projectId = input.projectId?.trim() || null
    const ticketId = input.ticketId?.trim() || null
    const tags = cleanStrings(input.tags, 20, 40)
    const evidence = cleanStrings(input.evidence, 12, 300)
    const confidence = Math.max(0.1, Math.min(1, Number.isFinite(input.confidence) ? Number(input.confidence) : 0.85))
    const pinned = input.pinned ? 1 : 0
    const source = (input.source ?? 'user').trim().slice(0, 40) || 'user'
    const ticketOutcome = input.ticketOutcome?.trim() || null
    const acceptanceStatus = input.acceptanceStatus?.trim() || null
    const userFeedback = input.userFeedback?.trim().slice(0, 1000) || null
    const supersedesId = input.supersedesId?.trim() || null
    const contentHash = computeContentHash(content)
    const iso = now.toISOString()

    // 若非显式纠正旧记忆，按同标题、精确内容哈希或无冲突的高相似度原地合并活跃记忆
    if (!supersedesId) {
      let existing = this.db.prepare(`
        SELECT * FROM memories
        WHERE scope = ? AND COALESCE(project_id, '') = COALESCE(?, '')
          AND lower(title) = lower(?) AND superseded_by IS NULL
        LIMIT 1
      `).get(input.scope, projectId, title) as MemoryRow | undefined

      let matchedBySimilarity = false
      if (!existing) {
        // 精确正文哈希 / 规范化正文查重（不设 250 条截断，防止海量记忆下完全重复条目漏合并）
        existing = this.db.prepare(`
          SELECT * FROM memories
          WHERE scope = ? AND kind = ? AND COALESCE(project_id, '') = COALESCE(?, '')
            AND superseded_by IS NULL
            AND (content_hash = ? OR lower(trim(content)) = lower(?))
          LIMIT 1
        `).get(input.scope, input.kind, projectId, contentHash, content) as MemoryRow | undefined
      }

      if (!existing) {
        const candidates = this.db.prepare(`
          SELECT * FROM memories
          WHERE scope = ? AND kind = ? AND COALESCE(project_id, '') = COALESCE(?, '')
            AND superseded_by IS NULL
          ORDER BY updated_at DESC
          LIMIT 500
        `).all(input.scope, input.kind, projectId) as unknown as MemoryRow[]

        let bestSim = 0
        for (const cand of candidates) {
          if (hasMemoryMergeConflict(title, content, cand.title, cand.content)) continue
          const sim = computeMemorySimilarity(title, content, cand.title, cand.content)
          if (sim >= MEMORY_SIMILARITY_THRESHOLD && sim > bestSim) {
            bestSim = sim
            existing = cand
            matchedBySimilarity = true
          }
        }
      }

      if (existing) {
        const prev = rowToRecord(existing)
        const mergedTags = cleanStrings([...prev.tags, ...tags], 20, 40)
        const mergeNote = matchedBySimilarity ? `merged:${source}@${iso.slice(0, 10)}` : `updated:${source}@${iso.slice(0, 10)}`
        const mergedEvidence = cleanStrings([...(prev.evidence ?? []), ...evidence, mergeNote], 12, 300)
        const boostedConfidence = Math.min(1, Number((Math.max(existing.confidence, confidence) + 0.03).toFixed(4)))
        const nextContent = content.length >= prev.content.length * 0.7 ? content : prev.content
        const nextContentHash = computeContentHash(nextContent)
        const nextPinned = input.pinned === true
          ? 1
          : input.pinned === false && !matchedBySimilarity && source !== 'auto_intent'
            ? 0
            : existing.pinned
        this.db.prepare(`
          UPDATE memories
          SET kind = ?, content = ?, content_hash = ?, tags_json = ?, confidence = ?, pinned = ?,
              ticket_id = COALESCE(?, ticket_id), source = ?,
              ticket_outcome = COALESCE(?, ticket_outcome),
              acceptance_status = COALESCE(?, acceptance_status),
              user_feedback = COALESCE(?, user_feedback),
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
          source,
          ticketOutcome,
          acceptanceStatus,
          userFeedback,
          JSON.stringify(mergedEvidence),
          iso,
          existing.id,
        )
        if (nextPinned === 1) {
          this.enforceMaxPinned(MAX_ACTIVE_PINNED, existing.id, now)
        }
        return this.get(existing.id)!
      }
    }

    const id = makeId()
    this.db.prepare(`
      INSERT INTO memories (
        id, scope, kind, project_id, ticket_id, title, content, content_hash, tags_json,
        confidence, pinned, use_count, last_used_at, source,
        ticket_outcome, acceptance_status, user_feedback, supersedes_id, superseded_by, evidence_json,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?, ?, ?, ?, NULL, ?, ?, ?)
    `).run(
      id, input.scope, input.kind, projectId, ticketId, title, content, contentHash,
      JSON.stringify(tags), confidence, pinned, source,
      ticketOutcome, acceptanceStatus, userFeedback, supersedesId,
      JSON.stringify(evidence), iso, iso,
    )

    // 如果本条记忆纠正了旧记忆，把旧记忆标为已被替代并取消其置顶，保证下一次召回自动生效新约定
    if (supersedesId) {
      this.db.prepare(`
        UPDATE memories SET superseded_by = ?, pinned = 0, updated_at = ? WHERE id = ?
      `).run(id, iso, supersedesId)
    }

    if (pinned === 1) {
      this.enforceMaxPinned(MAX_ACTIVE_PINNED, id, now)
    }

    return this.get(id)!
  }

  /** 用新约定纠正一条已有记忆，建立双向纠正链（`supersedesId` / `supersededBy`）。 */
  correct(
    oldId: string,
    patch: { title?: string; content: string; scope?: MemoryScope; kind?: MemoryKind; projectId?: string | null; tags?: string[]; pinned?: boolean; userFeedback?: string; source?: string },
    now = new Date(),
  ): MemoryRecord {
    const prev = this.get(oldId)
    if (!prev) throw new Error(`找不到要纠正的旧记忆 ${oldId}`)
    return this.save({
      scope: patch.scope ?? prev.scope,
      kind: patch.kind ?? prev.kind,
      projectId: patch.projectId !== undefined ? patch.projectId : prev.projectId,
      ticketId: prev.ticketId,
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
  }

  get(id: string): MemoryRecord | undefined {
    const row = this.db.prepare('SELECT * FROM memories WHERE id = ?').get(id) as MemoryRow | undefined
    return row ? rowToRecord(row) : undefined
  }

  update(id: string, patch: MemoryUpdateInput, now = new Date()): MemoryRecord | undefined {
    const cur = this.get(id)
    if (!cur) return undefined
    const title = patch.title !== undefined ? patch.title.trim().slice(0, 160) : cur.title
    const content = patch.content !== undefined ? patch.content.trim().slice(0, 8_000) : cur.content
    if (!title) throw new Error('记忆标题不能为空')
    if (!content) throw new Error('记忆内容不能为空')
    const scope = patch.scope ?? cur.scope
    const kind = patch.kind ?? cur.kind
    const projectId = patch.projectId !== undefined ? (patch.projectId?.trim() || null) : cur.projectId
    const tags = patch.tags !== undefined ? cleanStrings(patch.tags, 20, 40) : cur.tags
    const confidence = patch.confidence !== undefined
      ? Math.max(0.1, Math.min(1, Number(patch.confidence)))
      : cur.confidence
    const pinned = patch.pinned !== undefined ? (patch.pinned ? 1 : 0) : (cur.pinned ? 1 : 0)
    const userFeedback = patch.userFeedback !== undefined ? (patch.userFeedback?.trim().slice(0, 1000) || null) : (cur.userFeedback ?? null)
    const evidence = patch.evidence !== undefined ? cleanStrings(patch.evidence, 12, 300) : (cur.evidence ?? [])
    const iso = now.toISOString()

    this.db.prepare(`
      UPDATE memories
      SET scope = ?, kind = ?, project_id = ?, title = ?, content = ?, content_hash = ?, tags_json = ?,
          confidence = ?, pinned = ?, user_feedback = ?, evidence_json = ?, updated_at = ?
      WHERE id = ?
    `).run(scope, kind, projectId, title, content, computeContentHash(content), JSON.stringify(tags), confidence, pinned, userFeedback, JSON.stringify(evidence), iso, id)
    if (pinned === 1) {
      this.enforceMaxPinned(MAX_ACTIVE_PINNED, id, now)
    }
    return this.get(id)
  }

  /**
   * 强制限制全局活跃置顶数量不超过 `maxPinned`（默认 `MAX_ACTIVE_PINNED = 12`）：
   * 超出时优先淘汰普通置顶（保护 `tags` 含 `redline` 与 `explicit_pin` 的高优规则排在最后保底），
   * 并按 `useCount * recencyScore` 从冷到热降级为 `pinned = false`（不删除，仍可按需召回）。
   */
  enforceMaxPinned(maxPinned = MAX_ACTIVE_PINNED, protectId?: string, now = new Date()): number {
    const cap = Math.max(0, Math.floor(maxPinned))
    const rows = this.db.prepare(`
      SELECT * FROM memories WHERE pinned = 1 AND superseded_by IS NULL
    `).all() as unknown as MemoryRow[]
    if (rows.length <= cap) return 0

    const nowMs = now.getTime()
    const candidates = rows
      .filter(r => r.id !== protectId)
      .map(r => {
        const { hotScore, recencyScore } = computeHotnessScore(r, nowMs)
        return {
          row: r,
          protectRank: protectedPinRank(r.tags_json),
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
   * 1. 强制把全局置顶数裁剪至 `maxPinned` 以内；
   * 2. 合并同作用域下重复/高度相似的 `auto_intent` 活跃条目；
   * 3. 将超过 `staleDays` 未被命中且 `useCount <= 1` 的低置信度/自动碎片降级归档（从热检索隔离）；
   * 4. 若活跃总量仍超过 `maxActiveMemories`，按热度淘汰最冷的非置顶碎片至归档。
   */
  compact(opts: MemoryCompactOptions = {}, now = new Date()): MemoryCompactResult {
    const maxActiveMemories = Math.max(12, Math.floor(opts.maxActiveMemories ?? 120))
    const maxPinned = Math.max(1, Math.floor(opts.maxPinned ?? MAX_ACTIVE_PINNED))
    const staleDays = Math.max(1, Math.floor(opts.staleDays ?? 30))
    const nowMs = now.getTime()
    const iso = now.toISOString()

    const activeBefore = this.stats().total
    let unpinnedCount = this.enforceMaxPinned(maxPinned, undefined, now)
    let mergedCount = 0
    let archivedCount = 0

    // 1. 合并重复的 auto_intent 活跃条目
    const autoRows = this.db.prepare(`
      SELECT * FROM memories
      WHERE superseded_by IS NULL AND source = 'auto_intent'
      ORDER BY pinned DESC, use_count DESC, confidence DESC, updated_at DESC
    `).all() as unknown as MemoryRow[]

    const groups = new Map<string, MemoryRow[]>()
    for (const r of autoRows) {
      const key = `${r.scope}|${r.kind}|${r.project_id ?? ''}`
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
      UPDATE memories SET superseded_by = ?, pinned = 0 WHERE id = ?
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

    // 2. 降级归档超过 staleDays 未命中且 useCount <= 1 的低置信度/自动碎片（豁免 redline / explicit_pin 高优规则）
    const archiveStmt = this.db.prepare(`
      UPDATE memories SET superseded_by = 'compact:archived', pinned = 0 WHERE id = ? AND superseded_by IS NULL
    `)
    const unpinnedActive = this.db.prepare(`
      SELECT * FROM memories
      WHERE superseded_by IS NULL AND pinned = 0
      ORDER BY updated_at ASC
    `).all() as unknown as MemoryRow[]

    const remainingUnpinned: MemoryRow[] = []
    for (const r of unpinnedActive) {
      if (isProtectedPriorityMemory(r.tags_json)) {
        remainingUnpinned.push(r)
        continue
      }
      const refMs = Date.parse(r.last_used_at || r.updated_at) || nowMs
      const ageDays = Math.max(0, (nowMs - refMs) / 86_400_000)
      const isLowValueFragment = r.confidence < 0.9 || r.source === 'auto_intent' || r.source === 'auto_retro'
      if (ageDays >= staleDays && r.use_count <= 1 && isLowValueFragment) {
        archiveStmt.run(r.id)
        archivedCount += 1
      } else {
        remainingUnpinned.push(r)
      }
    }

    // 3. 若活跃总量仍超过 maxActiveMemories，按最冷排序归档超出的非置顶普通条目（豁免 redline / explicit_pin）
    unpinnedCount += this.enforceMaxPinned(maxPinned, undefined, now)
    const activeMid = this.stats().total
    if (activeMid > maxActiveMemories) {
      const excess = activeMid - maxActiveMemories
      const coldList = (this.db.prepare(`
        SELECT * FROM memories WHERE superseded_by IS NULL AND pinned = 0
      `).all() as unknown as MemoryRow[])
        .filter(r => !isProtectedPriorityMemory(r.tags_json))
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
    return {
      compactedCount: mergedCount + archivedCount + unpinnedCount,
      mergedCount,
      archivedCount,
      unpinnedCount,
      activeBefore,
      activeAfter,
    }
  }

  delete(id: string): boolean {
    const res = this.db.prepare('DELETE FROM memories WHERE id = ?').run(id)
    return Number(res.changes) > 0
  }

  list(query: MemoryListQuery = {}): { items: MemoryRecord[]; total: number } {
    const where: string[] = []
    const params: (string | number)[] = []
    if (!query.includeSuperseded) where.push('superseded_by IS NULL')
    if (query.scope) { where.push('scope = ?'); params.push(query.scope) }
    if (query.kind) { where.push('kind = ?'); params.push(query.kind) }
    if (query.projectId) { where.push('project_id = ?'); params.push(query.projectId) }
    if (query.pinned !== undefined) { where.push('pinned = ?'); params.push(query.pinned ? 1 : 0) }
    const q = query.q?.trim()
    if (q) {
      where.push('(title LIKE ? OR content LIKE ? OR tags_json LIKE ?)')
      const like = `%${q}%`
      params.push(like, like, like)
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
   * 全库无截断智能召回：
   * 候选集 = FTS5 全库倒排命中 ∪ SQL LIKE 关键词直查命中 ∪ 全部置顶项 ∪ 当前项目全部记忆 ∪ 最近 100 条活跃记录。
   * 彻底修复超过 300 条后旧记忆被截断漏召的问题，同时严格保证项目作用域不串台且跳过已被纠正替代的旧记忆。
   */
  recall(opts: MemoryRecallOptions): MemoryRecord[] {
    const limit = Math.max(1, Math.min(20, opts.limit ?? 6))
    const terms = extractSearchTerms(opts.query)
    const allowedScopes = opts.scopes && opts.scopes.length > 0 ? new Set(opts.scopes) : undefined
    const activeClause = opts.includeSuperseded ? '1=1' : 'm.superseded_by IS NULL'

    const candidateMap = new Map<string, MemoryRow>()
    const addRows = (rows: MemoryRow[]): void => {
      for (const r of rows) candidateMap.set(r.id, r)
    }

    // 1) FTS5 全库倒排命中（不受时间与条数截断！）
    const ftsHitIds = new Set<string>()
    if (this.ftsEnabled && terms.length > 0) {
      const ftsExpr = buildFtsQuery(terms)
      if (ftsExpr) {
        try {
          const hitRows = this.db.prepare(`
            SELECT m.* FROM memories_fts f
            JOIN memories m ON m.rowid = f.rowid
            WHERE memories_fts MATCH ? AND ${activeClause}
            LIMIT 80
          `).all(ftsExpr) as unknown as MemoryRow[]
          for (const h of hitRows) ftsHitIds.add(h.id)
          addRows(hitRows)
        } catch {
          // 语法降级至下方的 LIKE 检索
        }
      }
    }

    // 2) SQL LIKE 关键词直查（解决无空格中文短语或特殊符号唯一标识词，全库扫描绝不漏掉 300 条以前的记忆！）
    const rawNeedle = opts.query.trim()
    const likeTerms = [...new Set([
      ...(rawNeedle.length >= 2 && rawNeedle.length <= 60 ? [rawNeedle] : []),
      ...terms.filter(t => t.length >= 2).sort((a, b) => b.length - a.length).slice(0, 8),
    ])]
    if (likeTerms.length > 0) {
      const parts: string[] = []
      const params: string[] = []
      for (const lt of likeTerms) {
        parts.push('(m.title LIKE ? OR m.content LIKE ? OR m.tags_json LIKE ?)')
        const pat = `%${lt}%`
        params.push(pat, pat, pat)
      }
      const likeRows = this.db.prepare(`
        SELECT m.* FROM memories m
        WHERE (${parts.join(' OR ')}) AND ${activeClause}
        ORDER BY m.pinned DESC, m.updated_at DESC
        LIMIT 120
      `).all(...params) as unknown as MemoryRow[]
      addRows(likeRows)
    }

    // 3) 全部置顶项 + 当前项目记忆 + 最近 100 条活跃记录
    const pinnedRows = this.db.prepare(`
      SELECT m.* FROM memories m WHERE m.pinned = 1 AND ${activeClause} ORDER BY m.updated_at DESC LIMIT 50
    `).all() as unknown as MemoryRow[]
    addRows(pinnedRows)

    if (opts.projectId) {
      const projRows = this.db.prepare(`
        SELECT m.* FROM memories m WHERE m.project_id = ? AND ${activeClause} ORDER BY m.pinned DESC, m.updated_at DESC LIMIT 100
      `).all(opts.projectId) as unknown as MemoryRow[]
      addRows(projRows)
    }

    const recentRows = this.db.prepare(`
      SELECT m.* FROM memories m WHERE ${activeClause} ORDER BY m.updated_at DESC LIMIT 100
    `).all() as unknown as MemoryRow[]
    addRows(recentRows)

    const nowMs = Date.now()
    const scored: { rec: MemoryRecord; score: number }[] = []

    for (const row of candidateMap.values()) {
      const rec = rowToRecord(row)
      if (!opts.includeSuperseded && rec.supersededBy) continue
      if (allowedScopes && !allowedScopes.has(rec.scope)) continue
      // 严格项目范围隔离：绑定到某 projectId 的记忆绝不泄露给其他项目或无项目上下文
      if (rec.scope === 'project' && rec.projectId) {
        if (!opts.projectId || rec.projectId !== opts.projectId) continue
      }

      const titleL = rec.title.toLowerCase()
      const contentL = rec.content.toLowerCase()
      const tagsL = rec.tags.map(t => t.toLowerCase())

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
        if (tagsL.some(t => t.includes(term))) { lexicalScore += 2.1 * termWeight; lexicalHit = true }
        if (contentL.includes(term)) { lexicalScore += 1.0 * termWeight; lexicalHit = true }
      }

      const includePinned = opts.includePinned ?? true
      if (terms.length > 0 && !lexicalHit && !(rec.pinned && includePinned) && !(opts.projectId && rec.projectId === opts.projectId && opts.minScore === undefined)) {
        continue
      }

      // 多因子打分：词法相关性 * 作用域加权 * 时间衰减 * 置信度 + 置顶/纠正加成
      const scopeBoost = opts.projectId && rec.projectId === opts.projectId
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
      if (opts.projectId && rec.projectId === opts.projectId && (lexicalHit || opts.minScore === undefined)) score += 0.8
      if (rec.scope === 'user' && rec.kind === 'preference' && rec.pinned && includePinned) score += 0.5
      // 用户主动纠正生成的新约定给予高优先级加成
      if (rec.supersedesId && lexicalHit) score += 0.8

      if (opts.minScore !== undefined && score < opts.minScore) {
        continue
      }
      if (score <= 0) continue

      scored.push({ rec, score })
    }

    scored.sort((a, b) => b.score - a.score || b.rec.updatedAt.localeCompare(a.rec.updatedAt))
    const picked = scored.slice(0, limit).map(s => s.rec)
    if (opts.recordUse && picked.length > 0) {
      this.markUsed(picked.map(r => r.id))
    }
    return picked
  }

  markUsed(ids: readonly string[], now = new Date()): void {
    if (ids.length === 0) return
    const iso = now.toISOString()
    const stmt = this.db.prepare('UPDATE memories SET use_count = use_count + 1, last_used_at = ? WHERE id = ?')
    for (const id of ids) stmt.run(iso, id)
  }

  stats(): { total: number; pinned: number; superseded: number; byScope: Record<MemoryScope, number>; ftsEnabled: boolean } {
    const rows = this.db.prepare('SELECT scope, COUNT(*) AS c, SUM(pinned) AS p FROM memories WHERE superseded_by IS NULL GROUP BY scope').all() as unknown as {
      scope: string; c: number; p: number | null
    }[]
    const supRow = this.db.prepare('SELECT COUNT(*) AS c FROM memories WHERE superseded_by IS NOT NULL').get() as { c: number }
    const byScope: Record<MemoryScope, number> = { user: 0, project: 0, ticket: 0 }
    let total = 0
    let pinned = 0
    for (const r of rows) {
      const c = Number(r.c)
      total += c
      pinned += Number(r.p ?? 0)
      if (r.scope === 'user' || r.scope === 'project' || r.scope === 'ticket') byScope[r.scope] = c
    }
    return { total, pinned, superseded: Number(supRow.c), byScope, ftsEnabled: this.ftsEnabled }
  }
}
