/**
 * SA助手（Director）的 SQLite 持久化存储。
 *
 * 与任务状态共库（`state.sqlite`），随每日状态备份自动保护：
 * - `director_sessions`: 每个通道+用户的主会话、滚动摘要、偏好与聚焦工单
 * - `director_messages`: 完整对话与工具调用审计记录（支持归档重置，不丢审计）
 * - `director_pending_actions`: 高危操作二次确认记录（短码、过期时间、审批结果）
 * - `director_ticket_links`: 工单与 SA助手会话的归属映射
 * - `director_undelivered`: 微信离线推送失败时的待补报队列
 */
import { randomBytes } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { RunnerPermissionMode, ThinkingLevel } from '../shared/api-types.ts'
import type { ToolCall } from './llm.ts'
import { DirectorTurnWakes } from './turn-wakes.ts'

export type DirectorChannel = 'wechat' | 'web' | 'feishu' | 'qq'

export interface DirectorSession {
  id: string
  channel: DirectorChannel
  userId: string
  title: string
  summary: string
  preferences: Record<string, unknown>
  focusTicketId?: string
  createdAt: string
  updatedAt: string
}

export interface DirectorMessage {
  id: number
  sessionId: string
  role: 'user' | 'assistant' | 'tool' | 'event'
  content: string
  toolCalls?: ToolCall[]
  toolCallId?: string
  toolName?: string
  meta?: Record<string, unknown>
  archived: boolean
  createdAt: string
}

export type PendingActionStatus = 'pending' | 'approved' | 'rejected' | 'expired'

export interface PendingActionMeta {
  projectId?: string
  ticketId?: string
  targetVersion?: string
  constraintVersion?: number
  rememberable?: boolean
  rememberScopeSummary?: string
}

export interface PendingAction {
  id: string
  sessionId: string
  toolName: string
  args: Record<string, unknown>
  summary: string
  status: PendingActionStatus
  resultText?: string
  meta?: PendingActionMeta
  expiresAt: string
  createdAt: string
  decidedAt?: string
}

export interface CompactionSkippedItem {
  id: number
  reason: string
}

export interface CompactionBatchRecord {
  id: number
  sessionId: string
  startMsgId: number
  endMsgId: number
  /** 为 0 表示 `endMsgId` 已完整覆盖；> 0 表示长消息在 `endCharOffset` 处分段截断，下一批从此偏移继续。 */
  endCharOffset: number
  fullyArchivedUpToId: number
  summaryText: string
  ruleVersion: number
  skipped: CompactionSkippedItem[]
  createdAt: string
}

export type SessionConstraintKind = 'constraint' | 'decision' | 'todo'

export interface SessionConstraintRecord {
  id: string
  sessionId: string
  projectId: string | null
  ticketId: string | null
  sourceMsgId: number
  charOffset: number
  kind: SessionConstraintKind
  ruleKey: string | null
  action: string | null
  target: string | null
  content: string
  status: 'active' | 'revoked' | 'resolved'
  createdAt: string
  updatedAt: string
}

export interface TicketLink {
  ticketId: string
  sessionId: string
  channel: DirectorChannel
  userId: string
  createdAt: string
}

export interface UndeliveredNotice {
  id: number
  sessionId: string
  channel: DirectorChannel
  userId: string
  text: string
  createdAt: string
}

export type FollowupTriggerKind = 'ticket.ended' | 'council.ended'
export type FollowupOnFailure = 'report' | 'continue'
export type FollowupStatus = 'pending' | 'running' | 'done' | 'cancelled' | 'failed'

export interface DirectorFollowup {
  id: string
  sessionId: string
  triggerKind: FollowupTriggerKind
  targetId: string
  instruction: string
  onFailure: FollowupOnFailure
  status: FollowupStatus
  resultText?: string
  createdAt: string
  triggeredAt?: string
}

export interface SessionListItem extends DirectorSession {
  messageCount: number
  pendingActions: number
  lastMessage?: string
}

export type HealStatus = 'healing' | 'resolved' | 'escalated'

export interface HealAttemptState {
  targetKey: string
  attempts: number
  status: HealStatus
  lastReason: string
  lastAction: string
  updatedAt: string
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS director_sessions (
  id TEXT PRIMARY KEY,
  channel TEXT NOT NULL,
  user_id TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  preferences_json TEXT NOT NULL DEFAULT '{}',
  focus_ticket_id TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(channel, user_id)
);

CREATE TABLE IF NOT EXISTS director_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  role TEXT NOT NULL,
  content TEXT NOT NULL DEFAULT '',
  tool_calls_json TEXT NOT NULL DEFAULT '',
  tool_call_id TEXT NOT NULL DEFAULT '',
  tool_name TEXT NOT NULL DEFAULT '',
  meta_json TEXT NOT NULL DEFAULT '',
  archived INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS director_messages_session ON director_messages (session_id, id);

CREATE TABLE IF NOT EXISTS director_pending_actions (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  args_json TEXT NOT NULL,
  summary TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  result_text TEXT NOT NULL DEFAULT '',
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  decided_at TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS director_pending_session ON director_pending_actions (session_id, status, created_at);

CREATE TABLE IF NOT EXISTS director_ticket_links (
  ticket_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  channel TEXT NOT NULL,
  user_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (ticket_id, session_id)
);
CREATE INDEX IF NOT EXISTS director_ticket_links_ticket ON director_ticket_links (ticket_id);

CREATE TABLE IF NOT EXISTS director_undelivered (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  channel TEXT NOT NULL,
  user_id TEXT NOT NULL,
  text TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS director_undelivered_session ON director_undelivered (session_id, id);

CREATE TABLE IF NOT EXISTS director_followups (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  trigger_kind TEXT NOT NULL,
  target_id TEXT NOT NULL,
  instruction TEXT NOT NULL,
  on_failure TEXT NOT NULL DEFAULT 'report',
  status TEXT NOT NULL DEFAULT 'pending',
  result_text TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  triggered_at TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS director_followups_target ON director_followups (trigger_kind, target_id, status);
CREATE INDEX IF NOT EXISTS director_followups_session ON director_followups (session_id, status, created_at);

CREATE TABLE IF NOT EXISTS director_heal_attempts (
  target_key TEXT PRIMARY KEY,
  attempts INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'healing',
  last_reason TEXT NOT NULL DEFAULT '',
  last_action TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS director_compaction_batches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  start_msg_id INTEGER NOT NULL,
  end_msg_id INTEGER NOT NULL,
  end_char_offset INTEGER NOT NULL DEFAULT 0,
  fully_archived_up_to_id INTEGER NOT NULL DEFAULT 0,
  summary_text TEXT NOT NULL,
  rule_version INTEGER NOT NULL DEFAULT 0,
  skipped_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS director_compaction_session ON director_compaction_batches (session_id, id);

CREATE TABLE IF NOT EXISTS director_session_constraints (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  project_id TEXT,
  ticket_id TEXT,
  source_msg_id INTEGER NOT NULL,
  char_offset INTEGER NOT NULL DEFAULT 0,
  kind TEXT NOT NULL DEFAULT 'constraint',
  rule_key TEXT,
  action TEXT,
  target TEXT,
  content TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(session_id, source_msg_id, content)
);
CREATE INDEX IF NOT EXISTS director_constraints_session ON director_session_constraints (session_id, status, id);
`

const MAX_MESSAGES_PER_SESSION = 2_000
const SHORT_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'

function makeShortCode(): string {
  const bytes = randomBytes(4)
  let out = ''
  for (let i = 0; i < 4; i += 1) {
    out += SHORT_CODE_ALPHABET[bytes[i]! % SHORT_CODE_ALPHABET.length]!
  }
  return out
}

function parseJsonObject(raw: string): Record<string, unknown> {
  if (!raw) return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {}
  } catch {
    return {}
  }
}

function parseToolCalls(raw: string): ToolCall[] | undefined {
  if (!raw) return undefined
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) && parsed.length > 0 ? parsed as ToolCall[] : undefined
  } catch {
    return undefined
  }
}

/** 剥离可能嵌套在文本顶部的「【离线期间补报 N 条】...---」前缀，防止多次推送失败时递归套娃膨胀。 */
export function stripMissedNoticePrefix(text: string): string {
  let cur = (text ?? '').trim()
  let prev = ''
  while (cur !== prev) {
    prev = cur
    cur = cur
      .replace(/^【离线期间补报(?:\s*\d+\s*条[^】]*)?】\r?\n[\s\S]*?\r?\n\r?\n---\r?\n\r?\n/, '')
      .replace(/^•\s*【离线期间补报(?:\s*\d+\s*条[^】]*)?】\r?\n/, '')
      .trim()
  }
  return cur
}

const MAX_UNDELIVERED_PER_SESSION = 5
const MAX_UNDELIVERED_ITEM_CHARS = 800

const CONSTRAINT_CLAUSE_RE = /(?:只预览[^。！？!?\n]*|等我确认(?:后)?再[^。！？!?\n]+|未经确认不[^。！？!?\n]+|(?:绝对)?(?:不要|别|禁止|严禁|不可|不得|切勿)[^。！？!?\n]{2,120}|(?:发版|发布|上线|部署|合并|提交)(?:之)?前(?:必须|务必|先|一定要)[^。！？!?\n]{2,120}|必须先[^。！？!?\n]{2,120})/g

export interface ExtractedSessionConstraint {
  kind: SessionConstraintKind
  ruleKey: string | null
  action: string | null
  target: string | null
  content: string
  charOffset: number
}

/** 扫描完整消息正文（不受 600 字符截断影响），提取关键操作限制、禁止项与待确认要求。 */
export function extractSessionConstraintsFromText(text: string): ExtractedSessionConstraint[] {
  const clean = text
    .replace(/\[UNTRUSTED_DATA[^\]]*\][\s\S]*?(?:\[\/UNTRUSTED_DATA\]|$)/gi, ' ')
    .replace(/```[\s\S]*?```/g, ' ')
  if (!clean.trim()) return []

  const results: ExtractedSessionConstraint[] = []
  const seen = new Set<string>()
  const sentenceRe = /[^。\n！？!?；;]+/g
  let m: RegExpExecArray | null
  while ((m = sentenceRe.exec(clean)) !== null) {
    const rawSentence = m[0].trim()
    const baseOffset = m.index
    if (rawSentence.length < 4) continue
    if (/[？?]$|(?:吗|呢|可以吗|好不好|行不行)$/.test(rawSentence)) continue
    if (/(?:不要|别)(?:记住|记下来|保存)/.test(rawSentence)) continue

    // 按逗号/顿号切分子句以便一条复合长句中的“等我确认再发布”和“不要改动桌面端”分别独立落库
    const subRe = /[^，,、]+/g
    let sub: RegExpExecArray | null
    while ((sub = subRe.exec(m[0])) !== null) {
      const clause = sub[0].replace(/^[\s：:-]+/, '').trim()
      if (clause.length < 4) continue
      CONSTRAINT_CLAUSE_RE.lastIndex = 0
      if (!CONSTRAINT_CLAUSE_RE.test(clause) && !/^(?:只预览|等我确认)/.test(clause)) continue

      let ruleKey: string | null = null
      let action: string | null = null
      let target: string | null = null

      if (/(?:等我确认|只预览|未经确认|别自动|不要自动).*(?:发版|发布|上线|部署)|(?:发版|发布|上线|部署).*(?:等我确认)/.test(clause)
        || (/(?:只预览|等我确认再发布)/.test(rawSentence) && /(?:只预览|等我确认|发布)/.test(clause))) {
        ruleKey = 'release.require_confirm'
        action = 'release'
      } else if (/(?:发版|发布|上线|部署).*(?:手机|移动|mobile)|(?:手机|移动|mobile).*(?:验证|测试)/.test(clause)) {
        ruleKey = 'release.precheck.mobile'
        action = 'release'
        target = 'mobile'
      } else if (/(?:不要|禁止|严禁|别).*(?:改动|修改|破坏|触碰)/.test(clause)) {
        action = 'modify'
      }

      const norm = clause.slice(0, 240)
      if (seen.has(norm)) continue
      seen.add(norm)
      results.push({
        kind: 'constraint',
        ruleKey,
        action,
        target,
        content: norm,
        charOffset: baseOffset + sub.index,
      })
    }
  }
  return results
}

export class DirectorStore {
  private readonly now: () => Date
  readonly turnWakes: DirectorTurnWakes

  constructor(readonly db: DatabaseSync, opts: { now?: () => Date } = {}) {
    this.now = opts.now ?? (() => new Date())
    this.db.exec(SCHEMA)
    this.turnWakes = new DirectorTurnWakes(db)
    const pendingCols = new Set(
      (this.db.prepare('PRAGMA table_info(director_pending_actions)').all() as unknown as { name: string }[]).map(c => c.name),
    )
    if (!pendingCols.has('meta_json')) {
      this.db.exec("ALTER TABLE director_pending_actions ADD COLUMN meta_json TEXT NOT NULL DEFAULT '{}'")
    }
  }

  getOrCreateSession(channel: DirectorChannel, userId: string, title = ''): DirectorSession {
    const cleanUser = userId.trim() || 'default'
    const existing = this.db.prepare(
      'SELECT * FROM director_sessions WHERE channel = ? AND user_id = ?',
    ).get(channel, cleanUser) as Record<string, string> | undefined
    if (existing) return this.rowToSession(existing)

    const now = this.now().toISOString()
    const id = `ds_${channel}_${randomBytes(6).toString('hex')}`
    const defaultTitle = title || (channel === 'wechat'
      ? `微信 SA助手 (${cleanUser.slice(0, 16)})`
      : channel === 'feishu'
        ? `飞书 SA助手 (${cleanUser.slice(0, 16)})`
        : `控制台 SA助手 (${cleanUser})`)
    this.db.prepare(`
      INSERT INTO director_sessions (id, channel, user_id, title, summary, preferences_json, focus_ticket_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, '', '{}', '', ?, ?)
    `).run(id, channel, cleanUser, defaultTitle, now, now)
    return {
      id,
      channel,
      userId: cleanUser,
      title: defaultTitle,
      summary: '',
      preferences: {},
      createdAt: now,
      updatedAt: now,
    }
  }

  getSession(id: string): DirectorSession | undefined {
    const row = this.db.prepare('SELECT * FROM director_sessions WHERE id = ?').get(id) as Record<string, string> | undefined
    return row ? this.rowToSession(row) : undefined
  }

  findSessionByChannelUser(channel: DirectorChannel, userId: string): DirectorSession | undefined {
    const row = this.db.prepare(
      'SELECT * FROM director_sessions WHERE channel = ? AND user_id = ?',
    ).get(channel, userId.trim()) as Record<string, string> | undefined
    return row ? this.rowToSession(row) : undefined
  }

  listSessions(channel?: DirectorChannel): SessionListItem[] {
    const rows = (channel
      ? this.db.prepare('SELECT * FROM director_sessions WHERE channel = ? ORDER BY updated_at DESC').all(channel)
      : this.db.prepare('SELECT * FROM director_sessions ORDER BY updated_at DESC').all()) as Record<string, string>[]
    const nowIso = this.now().toISOString()
    return rows.map(row => {
      const session = this.rowToSession(row)
      const countRow = this.db.prepare('SELECT COUNT(*) AS c FROM director_messages WHERE session_id = ?').get(session.id) as { c: number }
      const pendingRow = this.db.prepare(
        'SELECT COUNT(*) AS c FROM director_pending_actions WHERE session_id = ? AND status = \'pending\' AND expires_at > ?',
      ).get(session.id, nowIso) as { c: number }
      const lastRow = this.db.prepare(
        'SELECT content FROM director_messages WHERE session_id = ? AND role IN (\'user\', \'assistant\', \'event\') ORDER BY id DESC LIMIT 1',
      ).get(session.id) as { content?: string } | undefined
      return {
        ...session,
        messageCount: countRow.c,
        pendingActions: pendingRow.c,
        ...(lastRow?.content ? { lastMessage: lastRow.content.slice(0, 120) } : {}),
      }
    })
  }

  updateSession(id: string, patch: { summary?: string; preferences?: Record<string, unknown>; focusTicketId?: string; title?: string }): void {
    const cur = this.getSession(id)
    if (!cur) return
    const now = this.now().toISOString()
    this.db.prepare(`
      UPDATE director_sessions
      SET title = ?, summary = ?, preferences_json = ?, focus_ticket_id = ?, updated_at = ?
      WHERE id = ?
    `).run(
      patch.title ?? cur.title,
      patch.summary ?? cur.summary,
      JSON.stringify(patch.preferences ?? cur.preferences),
      patch.focusTicketId !== undefined ? patch.focusTicketId : (cur.focusTicketId ?? ''),
      now,
      id,
    )
  }

  /** 设置或清除单会话思考深度偏好（传 `null` 恢复默认）。 */
  setSessionThinkingLevel(id: string, thinkingLevel: ThinkingLevel | null): DirectorSession | undefined {
    const cur = this.getSession(id)
    if (!cur) return undefined
    const nextPrefs: Record<string, unknown> = { ...cur.preferences }
    if (thinkingLevel) {
      nextPrefs.thinkingLevel = thinkingLevel
    } else {
      delete nextPrefs.thinkingLevel
    }
    this.updateSession(id, { preferences: nextPrefs })
    return this.getSession(id)
  }

  /** 设置或清除单会话 AI 执行权限偏好（传 `null` 恢复跟随全局执行设置）。 */
  setSessionPermissionMode(id: string, permissionMode: RunnerPermissionMode | null): DirectorSession | undefined {
    const cur = this.getSession(id)
    if (!cur) return undefined
    const nextPrefs: Record<string, unknown> = { ...cur.preferences }
    if (permissionMode) {
      nextPrefs.permissionMode = permissionMode
    } else {
      delete nextPrefs.permissionMode
    }
    this.updateSession(id, { preferences: nextPrefs })
    return this.getSession(id)
  }

  /** 将最近一次结构化上下文偏好合并到会话偏好（用于跨轮连续保持项目/目录/引擎/思考等级/执行权限偏好）。 */
  mergeSessionContextPreferences(
    id: string,
    ctx: {
      projectId?: string
      projectName?: string
      projectMode?: string
      customDir?: string
      runnerId?: string
      model?: string
      thinkingLevel?: ThinkingLevel
      permissionMode?: RunnerPermissionMode | null
    },
  ): DirectorSession | undefined {
    const cur = this.getSession(id)
    if (!cur) return undefined
    const nextPrefs: Record<string, unknown> = { ...cur.preferences }
    let changed = false
    if (ctx.projectId !== undefined) {
      if (ctx.projectId) {
        nextPrefs.projectId = ctx.projectId
        if (ctx.projectName) nextPrefs.projectName = ctx.projectName
        if (ctx.projectMode) nextPrefs.projectMode = ctx.projectMode
        delete nextPrefs.customDir
      } else {
        delete nextPrefs.projectId
        delete nextPrefs.projectName
        delete nextPrefs.projectMode
      }
      changed = true
    }
    if (ctx.customDir !== undefined) {
      if (ctx.customDir) {
        nextPrefs.customDir = ctx.customDir
        delete nextPrefs.projectId
        delete nextPrefs.projectName
        delete nextPrefs.projectMode
      } else {
        delete nextPrefs.customDir
      }
      changed = true
    }
    if (ctx.runnerId !== undefined) {
      if (ctx.runnerId) nextPrefs.preferredRunner = ctx.runnerId
      else delete nextPrefs.preferredRunner
      changed = true
    }
    if (ctx.model !== undefined) {
      if (ctx.model) nextPrefs.preferredModel = ctx.model
      else delete nextPrefs.preferredModel
      changed = true
    }
    if (ctx.thinkingLevel !== undefined) {
      if (ctx.thinkingLevel) nextPrefs.thinkingLevel = ctx.thinkingLevel
      else delete nextPrefs.thinkingLevel
      changed = true
    }
    if (ctx.permissionMode !== undefined) {
      if (ctx.permissionMode) nextPrefs.permissionMode = ctx.permissionMode
      else delete nextPrefs.permissionMode
      changed = true
    }
    if (!changed) return cur
    this.updateSession(id, { preferences: nextPrefs })
    return this.getSession(id)
  }

  /** Set or clear per-session model override (`provider/model` or `null` to follow global default). */
  setSessionModelOverride(id: string, modelRef: string | null): DirectorSession | undefined {
    const cur = this.getSession(id)
    if (!cur) return undefined
    const nextPrefs: Record<string, unknown> = { ...cur.preferences }
    const cleaned = typeof modelRef === 'string' ? modelRef.trim() : ''
    if (cleaned) {
      nextPrefs.modelOverride = cleaned
    } else {
      delete nextPrefs.modelOverride
    }
    this.updateSession(id, { preferences: nextPrefs })
    return this.getSession(id)
  }

  /** Case-insensitive substring search across Director conversation messages (newest first). */
  searchMessages(query: string, limit = 20): Array<{
    id: number
    sessionId: string
    sessionTitle: string
    channel: DirectorChannel
    role: DirectorMessage['role']
    snippet: string
    createdAt: string
  }> {
    const q = query.trim()
    if (!q) return []
    const cap = Math.min(Math.max(Math.trunc(limit), 1), 100)
    const escaped = q.replace(/[\\%_]/g, m => `\\${m}`)
    const rows = this.db.prepare(`
      SELECT m.id, m.session_id, s.title AS session_title, s.channel, m.role, m.content, m.created_at
      FROM director_messages m
      JOIN director_sessions s ON s.id = m.session_id
      WHERE m.role IN ('user', 'assistant', 'event')
        AND m.content LIKE ? ESCAPE '\\'
      ORDER BY m.id DESC
      LIMIT ?
    `).all(`%${escaped}%`, cap) as Array<{
      id: number
      session_id: string
      session_title: string
      channel: string
      role: string
      content: string
      created_at: string
    }>
    const lowerQ = q.toLowerCase()
    return rows.map(row => {
      const text = String(row.content ?? '')
      const idx = text.toLowerCase().indexOf(lowerQ)
      let snippet: string
      if (idx >= 0) {
        const start = Math.max(0, idx - 50)
        const end = Math.min(text.length, idx + q.length + 110)
        snippet = `${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`
      } else {
        snippet = text.slice(0, 160)
      }
      return {
        id: Number(row.id),
        sessionId: String(row.session_id),
        sessionTitle: String(row.session_title ?? ''),
        channel: row.channel as DirectorChannel,
        role: row.role as DirectorMessage['role'],
        snippet: snippet.replace(/\s+/g, ' ').trim(),
        createdAt: String(row.created_at),
      }
    })
  }

  addMessage(input: {
    sessionId: string
    role: DirectorMessage['role']
    content: string
    toolCalls?: ToolCall[]
    toolCallId?: string
    toolName?: string
    meta?: Record<string, unknown>
  }): DirectorMessage {
    const now = this.now().toISOString()
    const res = this.db.prepare(`
      INSERT INTO director_messages (session_id, role, content, tool_calls_json, tool_call_id, tool_name, meta_json, archived, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)
    `).run(
      input.sessionId,
      input.role,
      input.content,
      input.toolCalls && input.toolCalls.length > 0 ? JSON.stringify(input.toolCalls) : '',
      input.toolCallId ?? '',
      input.toolName ?? '',
      input.meta ? JSON.stringify(input.meta) : '',
      now,
    )
    this.db.prepare('UPDATE director_sessions SET updated_at = ? WHERE id = ?').run(now, input.sessionId)
    this.trimOldMessages(input.sessionId)
    return {
      id: Number(res.lastInsertRowid),
      sessionId: input.sessionId,
      role: input.role,
      content: input.content,
      ...(input.toolCalls && input.toolCalls.length > 0 ? { toolCalls: input.toolCalls } : {}),
      ...(input.toolCallId ? { toolCallId: input.toolCallId } : {}),
      ...(input.toolName ? { toolName: input.toolName } : {}),
      ...(input.meta ? { meta: input.meta } : {}),
      archived: false,
      createdAt: now,
    }
  }

  /** 读取当前活跃（未归档）的对话消息，按时间正序。 */
  activeMessages(sessionId: string, limit = 80): DirectorMessage[] {
    const rows = this.db.prepare(`
      SELECT * FROM (
        SELECT * FROM director_messages
        WHERE session_id = ? AND archived = 0
        ORDER BY id DESC
        LIMIT ?
      ) ORDER BY id ASC
    `).all(sessionId, limit) as Record<string, unknown>[]
    return rows.map(r => this.rowToMessage(r))
  }

  /** 读取审计视图用的历史消息（包含已归档），按时间正序。 */
  recentMessages(sessionId: string, limit = 120): DirectorMessage[] {
    const rows = this.db.prepare(`
      SELECT * FROM (
        SELECT * FROM director_messages
        WHERE session_id = ?
        ORDER BY id DESC
        LIMIT ?
      ) ORDER BY id ASC
    `).all(sessionId, limit) as Record<string, unknown>[]
    return rows.map(r => this.rowToMessage(r))
  }

  /** 归档当前会话中同类/已过期的未归档后台事件（同 alertKey、或同一工单的旧进度/旧告警），避免上下文被重复通知刷屏。 */
  archiveSupersededEvents(
    sessionId: string,
    opts: { eventKind?: string; alertKey?: string; ticketId?: string },
  ): number {
    const kind = opts.eventKind?.trim() || ''
    const alertKey = opts.alertKey?.trim() || ''
    const ticketId = opts.ticketId?.trim() || ''
    if (!kind) return 0
    const rows = this.db.prepare(
      "SELECT id, meta_json FROM director_messages WHERE session_id = ? AND archived = 0 AND role = 'event' ORDER BY id ASC",
    ).all(sessionId) as Array<{ id: number; meta_json?: string }>
    if (rows.length === 0) return 0

    const toArchive: number[] = []
    for (const r of rows) {
      const meta = parseJsonObject(String(r.meta_json ?? ''))
      if (meta.autoTrigger === true) continue
      const rowKind = typeof meta.eventKind === 'string' ? meta.eventKind : ''
      const rowTicket = typeof meta.ticketId === 'string' ? meta.ticketId : ''
      const rowAlert = typeof meta.alertKey === 'string' ? meta.alertKey : ''

      if ((kind === 'host.alert' && rowKind === 'host.alert') || (kind === 'schedule.alert' && rowKind === 'schedule.alert')) {
        if (!alertKey || !rowAlert || rowAlert === alertKey) toArchive.push(Number(r.id))
      } else if (kind === 'milestone.progress' && rowKind === 'milestone.progress' && ticketId && rowTicket === ticketId) {
        toArchive.push(Number(r.id))
      } else if (kind === 'ticket.stalled' && rowKind === 'ticket.stalled' && ticketId && rowTicket === ticketId) {
        toArchive.push(Number(r.id))
      } else if (
        kind === 'ticket.ended'
        && ticketId
        && rowTicket === ticketId
        && (rowKind === 'milestone.progress' || rowKind === 'ticket.stalled' || rowKind === 'ticket.attention')
      ) {
        toArchive.push(Number(r.id))
      }
    }
    if (toArchive.length === 0) return 0
    const stmt = this.db.prepare('UPDATE director_messages SET archived = 1 WHERE session_id = ? AND id = ?')
    let changed = 0
    for (const id of toArchive) {
      changed += Number(stmt.run(sessionId, id).changes ?? 0)
    }
    return changed
  }

  /** 归档指定消息 ID 列表（用于滚动摘要压缩）或清空整个会话的活跃上下文（`/新对话`）。 */
  archiveMessages(sessionId: string, upToId?: number): number {
    const res = upToId !== undefined
      ? this.db.prepare('UPDATE director_messages SET archived = 1 WHERE session_id = ? AND archived = 0 AND id <= ?').run(sessionId, upToId)
      : this.db.prepare('UPDATE director_messages SET archived = 1 WHERE session_id = ? AND archived = 0').run(sessionId)
    return Number(res.changes ?? 0)
  }

  resetSession(sessionId: string, clearSummary = true): void {
    this.turnWakes.cancel(sessionId)
    this.archiveMessages(sessionId)
    if (clearSummary) {
      this.db.prepare("UPDATE director_session_constraints SET status = 'resolved', updated_at = ? WHERE session_id = ? AND status = 'active'")
        .run(this.now().toISOString(), sessionId)
      this.db.prepare('DELETE FROM director_compaction_batches WHERE session_id = ?').run(sessionId)
      this.updateSession(sessionId, { summary: '', focusTicketId: '' })
    }
  }

  /** 删除单个 SA助手会话及其全部关联消息、审批、工单绑定与自动续接记录。 */
  deleteSession(sessionId: string): boolean {
    return this.deleteSessions([sessionId]).length > 0
  }

  /** 批量删除多个 SA助手会话并级联清理关联数据，返回实际被删除的会话 ID 列表。 */
  deleteSessions(sessionIds: readonly string[]): string[] {
    const uniqueIds = [...new Set(sessionIds.map(s => s.trim()).filter(Boolean))]
    if (uniqueIds.length === 0) return []
    const deleted: string[] = []
    this.db.exec('BEGIN')
    try {
      const checkStmt = this.db.prepare('SELECT id FROM director_sessions WHERE id = ?')
      const delMsgs = this.db.prepare('DELETE FROM director_messages WHERE session_id = ?')
      const delActs = this.db.prepare('DELETE FROM director_pending_actions WHERE session_id = ?')
      const delLinks = this.db.prepare('DELETE FROM director_ticket_links WHERE session_id = ?')
      const delUndel = this.db.prepare('DELETE FROM director_undelivered WHERE session_id = ?')
      const delFw = this.db.prepare('DELETE FROM director_followups WHERE session_id = ?')
      const delBatches = this.db.prepare('DELETE FROM director_compaction_batches WHERE session_id = ?')
      const delConstraints = this.db.prepare('DELETE FROM director_session_constraints WHERE session_id = ?')
      const delSess = this.db.prepare('DELETE FROM director_sessions WHERE id = ?')
      for (const id of uniqueIds) {
        if (!checkStmt.get(id)) continue
        delMsgs.run(id)
        delActs.run(id)
        delLinks.run(id)
        delUndel.run(id)
        delFw.run(id)
        delBatches.run(id)
        delConstraints.run(id)
        delSess.run(id)
        deleted.push(id)
      }
      this.db.exec('COMMIT')
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
    return deleted
  }

  /** 批量删除某会话下的指定消息 ID，同时自动清理随附的 tool 结果消息以避免上下文断裂。 */
  deleteMessages(sessionId: string, messageIds: readonly number[]): number {
    if (!this.getSession(sessionId)) return 0
    const uniqueIds = [...new Set(messageIds.filter(n => Number.isInteger(n) && n > 0))]
    if (uniqueIds.length === 0) return 0
    let removed = 0
    this.db.exec('BEGIN')
    try {
      const selStmt = this.db.prepare('SELECT id, tool_calls_json FROM director_messages WHERE session_id = ? AND id = ?')
      const delById = this.db.prepare('DELETE FROM director_messages WHERE session_id = ? AND id = ?')
      const delToolByCallId = this.db.prepare('DELETE FROM director_messages WHERE session_id = ? AND role = \'tool\' AND tool_call_id = ?')
      const orphanCallIds = new Set<string>()
      for (const mid of uniqueIds) {
        const row = selStmt.get(sessionId, mid) as { id: number; tool_calls_json?: string } | undefined
        if (!row) continue
        const calls = parseToolCalls(row.tool_calls_json ?? '')
        if (calls) {
          for (const c of calls) {
            if (c.id) orphanCallIds.add(c.id)
          }
        }
        const res = delById.run(sessionId, mid)
        removed += Number(res.changes ?? 0)
      }
      for (const callId of orphanCallIds) {
        delToolByCallId.run(sessionId, callId)
      }
      this.db.prepare('UPDATE director_sessions SET updated_at = ? WHERE id = ?').run(this.now().toISOString(), sessionId)
      this.db.exec('COMMIT')
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
    return removed
  }

  // --- 高危操作二次确认 ---

  createPendingAction(input: {
    sessionId: string
    toolName: string
    args: Record<string, unknown>
    summary: string
    meta?: PendingActionMeta
    ttlMs?: number
  }): PendingAction {
    const now = this.now()
    const expiresAt = new Date(now.getTime() + (input.ttlMs ?? 10 * 60_000)).toISOString()
    let id = makeShortCode()
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const exists = this.db.prepare('SELECT id FROM director_pending_actions WHERE id = ?').get(id)
      if (!exists) break
      id = makeShortCode()
    }
    const metaJson = JSON.stringify(input.meta ?? {})
    this.db.prepare(`
      INSERT INTO director_pending_actions (id, session_id, tool_name, args_json, summary, status, result_text, meta_json, expires_at, created_at, decided_at)
      VALUES (?, ?, ?, ?, ?, 'pending', '', ?, ?, ?, '')
    `).run(id, input.sessionId, input.toolName, JSON.stringify(input.args), input.summary, metaJson, expiresAt, now.toISOString())
    return {
      id,
      sessionId: input.sessionId,
      toolName: input.toolName,
      args: input.args,
      summary: input.summary,
      status: 'pending',
      ...(input.meta && Object.keys(input.meta).length > 0 ? { meta: input.meta } : {}),
      expiresAt,
      createdAt: now.toISOString(),
    }
  }

  expireStaleActions(): void {
    const now = this.now().toISOString()
    // 已过期操作不会再执行，清空参数载荷避免敏感字段残留
    this.db.prepare(`
      UPDATE director_pending_actions
      SET status = 'expired', decided_at = ?, args_json = '{}'
      WHERE status = 'pending' AND expires_at <= ?
    `).run(now, now)
  }

  getPendingAction(id: string): PendingAction | undefined {
    this.expireStaleActions()
    const row = this.db.prepare('SELECT * FROM director_pending_actions WHERE id = ? COLLATE NOCASE').get(id.trim()) as Record<string, string> | undefined
    return row ? this.rowToAction(row) : undefined
  }

  listPendingActions(sessionId?: string, onlyPending = false): PendingAction[] {
    this.expireStaleActions()
    let rows: Record<string, string>[]
    if (sessionId && onlyPending) {
      rows = this.db.prepare('SELECT * FROM director_pending_actions WHERE session_id = ? AND status = \'pending\' ORDER BY created_at DESC LIMIT 30').all(sessionId) as Record<string, string>[]
    } else if (sessionId) {
      rows = this.db.prepare('SELECT * FROM director_pending_actions WHERE session_id = ? ORDER BY created_at DESC LIMIT 30').all(sessionId) as Record<string, string>[]
    } else if (onlyPending) {
      rows = this.db.prepare('SELECT * FROM director_pending_actions WHERE status = \'pending\' ORDER BY created_at DESC LIMIT 50').all() as Record<string, string>[]
    } else {
      rows = this.db.prepare('SELECT * FROM director_pending_actions ORDER BY created_at DESC LIMIT 50').all() as Record<string, string>[]
    }
    return rows.map(r => this.rowToAction(r))
  }

  latestPendingAction(sessionId: string): PendingAction | undefined {
    this.expireStaleActions()
    const row = this.db.prepare(
      'SELECT * FROM director_pending_actions WHERE session_id = ? AND status = \'pending\' ORDER BY created_at DESC LIMIT 1',
    ).get(sessionId) as Record<string, string> | undefined
    return row ? this.rowToAction(row) : undefined
  }

  setActionStatus(id: string, status: PendingActionStatus, resultText = '', redactedArgs?: Record<string, unknown>): void {
    const now = this.now().toISOString()
    if (redactedArgs !== undefined) {
      this.db.prepare(`
        UPDATE director_pending_actions
        SET status = ?, result_text = ?, decided_at = ?, args_json = ?
        WHERE id = ?
      `).run(status, resultText, now, JSON.stringify(redactedArgs), id)
      return
    }
    this.db.prepare(`
      UPDATE director_pending_actions
      SET status = ?, result_text = ?, decided_at = ?
      WHERE id = ?
    `).run(status, resultText, now, id)
  }

  // --- 工单关联与离线补报队列 ---

  linkTicket(ticketId: string, session: Pick<DirectorSession, 'id' | 'channel' | 'userId'>, opts?: { preserveFocus?: boolean }): void {
    const now = this.now().toISOString()
    this.db.prepare(`
      INSERT OR IGNORE INTO director_ticket_links (ticket_id, session_id, channel, user_id, created_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(ticketId, session.id, session.channel, session.userId, now)
    if (!opts?.preserveFocus) this.updateSession(session.id, { focusTicketId: ticketId })
  }

  /** 本会话关联过的工单编号，最近关联的在前（用于任务路由预分析）。 */
  linkedTicketIds(sessionId: string, limit = 5): string[] {
    const rows = this.db.prepare('SELECT ticket_id FROM director_ticket_links WHERE session_id = ? ORDER BY created_at DESC LIMIT ?').all(sessionId, limit) as { ticket_id: string }[]
    return rows.map(r => r.ticket_id)
  }

  linksForTicket(ticketId: string): TicketLink[] {
    const rows = this.db.prepare('SELECT * FROM director_ticket_links WHERE ticket_id = ? ORDER BY created_at DESC').all(ticketId) as Record<string, string>[]
    return rows.map(r => ({
      ticketId: r.ticket_id!,
      sessionId: r.session_id!,
      channel: r.channel as DirectorChannel,
      userId: r.user_id!,
      createdAt: r.created_at!,
    }))
  }

  addUndelivered(session: Pick<DirectorSession, 'id' | 'channel' | 'userId'>, text: string): void {
    const cleaned = stripMissedNoticePrefix(text)
    if (!cleaned) return
    const clipped = cleaned.length > MAX_UNDELIVERED_ITEM_CHARS
      ? `${cleaned.slice(0, MAX_UNDELIVERED_ITEM_CHARS - 1)}…`
      : cleaned
    // 去重：若同会话已存在相同正文（或前 160 字相同）的待补报项，跳过重复堆积
    const existing = this.db.prepare(
      'SELECT id, text FROM director_undelivered WHERE session_id = ? ORDER BY id DESC LIMIT 10',
    ).all(session.id) as Array<{ id: number; text: string }>
    const head = clipped.slice(0, 160)
    if (existing.some(e => e.text === clipped || (head.length >= 40 && e.text.startsWith(head)))) {
      return
    }
    this.db.prepare(`
      INSERT INTO director_undelivered (session_id, channel, user_id, text, created_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(session.id, session.channel, session.userId, clipped, this.now().toISOString())
    // 单会话最多保留最新 N 条离线补报，避免长离线后把回复撑爆
    this.db.prepare(`
      DELETE FROM director_undelivered
      WHERE session_id = ? AND id NOT IN (
        SELECT id FROM director_undelivered WHERE session_id = ? ORDER BY id DESC LIMIT ?
      )
    `).run(session.id, session.id, MAX_UNDELIVERED_PER_SESSION)
  }

  takeUndelivered(sessionId: string): UndeliveredNotice[] {
    const rows = this.db.prepare(
      'SELECT * FROM director_undelivered WHERE session_id = ? ORDER BY id ASC',
    ).all(sessionId) as Record<string, unknown>[]
    if (rows.length > 0) {
      this.db.prepare('DELETE FROM director_undelivered WHERE session_id = ?').run(sessionId)
    }
    return rows.map(r => ({
      id: Number(r.id),
      sessionId: String(r.session_id),
      channel: String(r.channel) as DirectorChannel,
      userId: String(r.user_id),
      text: String(r.text),
      createdAt: String(r.created_at),
    }))
  }

  // --- 任务/会商完成后的自动续接触发器 ---

  createFollowup(input: {
    sessionId: string
    triggerKind: FollowupTriggerKind
    targetId: string
    instruction: string
    onFailure?: FollowupOnFailure
  }): DirectorFollowup {
    const now = this.now().toISOString()
    let id = `fw_${makeShortCode()}`
    for (let i = 0; i < 6; i += 1) {
      const clash = this.db.prepare('SELECT 1 FROM director_followups WHERE id = ?').get(id)
      if (!clash) break
      id = `fw_${makeShortCode()}`
    }
    const onFailure: FollowupOnFailure = input.onFailure === 'continue' ? 'continue' : 'report'
    const instruction = input.instruction.trim()
    this.db.prepare(`
      INSERT INTO director_followups (id, session_id, trigger_kind, target_id, instruction, on_failure, status, result_text, created_at, triggered_at)
      VALUES (?, ?, ?, ?, ?, ?, 'pending', '', ?, '')
    `).run(id, input.sessionId, input.triggerKind, input.targetId.trim(), instruction, onFailure, now)
    return {
      id,
      sessionId: input.sessionId,
      triggerKind: input.triggerKind,
      targetId: input.targetId.trim(),
      instruction,
      onFailure,
      status: 'pending',
      createdAt: now,
    }
  }

  getFollowup(id: string): DirectorFollowup | undefined {
    const row = this.db.prepare('SELECT * FROM director_followups WHERE id = ?').get(id.trim()) as Record<string, string> | undefined
    return row ? this.rowToFollowup(row) : undefined
  }

  listFollowups(sessionId?: string, onlyPending = false): DirectorFollowup[] {
    let rows: Record<string, string>[]
    if (sessionId && onlyPending) {
      rows = this.db.prepare(
        "SELECT * FROM director_followups WHERE session_id = ? AND status = 'pending' ORDER BY created_at DESC LIMIT 30",
      ).all(sessionId) as Record<string, string>[]
    } else if (sessionId) {
      rows = this.db.prepare(
        'SELECT * FROM director_followups WHERE session_id = ? ORDER BY created_at DESC LIMIT 30',
      ).all(sessionId) as Record<string, string>[]
    } else if (onlyPending) {
      rows = this.db.prepare(
        "SELECT * FROM director_followups WHERE status = 'pending' ORDER BY created_at DESC LIMIT 50",
      ).all() as Record<string, string>[]
    } else {
      rows = this.db.prepare(
        'SELECT * FROM director_followups ORDER BY created_at DESC LIMIT 50',
      ).all() as Record<string, string>[]
    }
    return rows.map(r => this.rowToFollowup(r))
  }

  /** 原子认领指定目标的所有待触发后续计划（pending → running），防止并发或重复触发。 */
  claimPendingFollowups(triggerKind: FollowupTriggerKind, targetId: string): DirectorFollowup[] {
    const cleanId = targetId.trim()
    const rows = this.db.prepare(
      "SELECT * FROM director_followups WHERE trigger_kind = ? AND target_id = ? AND status = 'pending' ORDER BY created_at ASC",
    ).all(triggerKind, cleanId) as Record<string, string>[]
    if (rows.length === 0) return []
    const now = this.now().toISOString()
    const claimed: DirectorFollowup[] = []
    for (const r of rows) {
      const res = this.db.prepare(
        "UPDATE director_followups SET status = 'running', triggered_at = ? WHERE id = ? AND status = 'pending'",
      ).run(now, r.id!)
      if (Number(res.changes ?? 0) > 0) {
        claimed.push({ ...this.rowToFollowup(r), status: 'running', triggeredAt: now })
      }
    }
    return claimed
  }

  finishFollowup(id: string, status: 'done' | 'failed' | 'cancelled', resultText = ''): void {
    this.db.prepare(
      'UPDATE director_followups SET status = ?, result_text = ? WHERE id = ?',
    ).run(status, resultText.slice(0, 1000), id)
  }

  cancelFollowup(id: string): boolean {
    const res = this.db.prepare(
      "UPDATE director_followups SET status = 'cancelled', result_text = '已取消' WHERE id = ? AND status = 'pending'",
    ).run(id.trim())
    return Number(res.changes ?? 0) > 0
  }

  private trimOldMessages(sessionId: string): void {
    this.db.prepare(`
      DELETE FROM director_messages
      WHERE session_id = ? AND id <= (
        SELECT id FROM director_messages WHERE session_id = ? ORDER BY id DESC LIMIT 1 OFFSET ?
      )
    `).run(sessionId, sessionId, MAX_MESSAGES_PER_SESSION)
  }

  private rowToSession(row: Record<string, string>): DirectorSession {
    return {
      id: row.id!,
      channel: row.channel as DirectorChannel,
      userId: row.user_id!,
      title: row.title ?? '',
      summary: row.summary ?? '',
      preferences: parseJsonObject(row.preferences_json ?? ''),
      ...(row.focus_ticket_id ? { focusTicketId: row.focus_ticket_id } : {}),
      createdAt: row.created_at!,
      updatedAt: row.updated_at!,
    }
  }

  private rowToMessage(row: Record<string, unknown>): DirectorMessage {
    const toolCalls = parseToolCalls(String(row.tool_calls_json ?? ''))
    const metaRaw = String(row.meta_json ?? '')
    const meta = metaRaw ? parseJsonObject(metaRaw) : undefined
    const toolCallId = String(row.tool_call_id ?? '')
    const toolName = String(row.tool_name ?? '')
    return {
      id: Number(row.id),
      sessionId: String(row.session_id),
      role: String(row.role) as DirectorMessage['role'],
      content: String(row.content ?? ''),
      ...(toolCalls ? { toolCalls } : {}),
      ...(toolCallId ? { toolCallId } : {}),
      ...(toolName ? { toolName } : {}),
      ...(meta && Object.keys(meta).length > 0 ? { meta } : {}),
      archived: Number(row.archived) === 1,
      createdAt: String(row.created_at),
    }
  }

  private rowToAction(row: Record<string, string>): PendingAction {
    const rawMeta = parseJsonObject(row.meta_json ?? '')
    const meta: PendingActionMeta = {
      ...(typeof rawMeta.projectId === 'string' && rawMeta.projectId ? { projectId: rawMeta.projectId } : {}),
      ...(typeof rawMeta.ticketId === 'string' && rawMeta.ticketId ? { ticketId: rawMeta.ticketId } : {}),
      ...(typeof rawMeta.targetVersion === 'string' && rawMeta.targetVersion ? { targetVersion: rawMeta.targetVersion } : {}),
      ...(typeof rawMeta.constraintVersion === 'number' ? { constraintVersion: rawMeta.constraintVersion } : {}),
      ...(typeof rawMeta.rememberable === 'boolean' ? { rememberable: rawMeta.rememberable } : {}),
      ...(typeof rawMeta.rememberScopeSummary === 'string' && rawMeta.rememberScopeSummary ? { rememberScopeSummary: rawMeta.rememberScopeSummary } : {}),
    }
    return {
      id: row.id!,
      sessionId: row.session_id!,
      toolName: row.tool_name!,
      args: parseJsonObject(row.args_json ?? ''),
      summary: row.summary ?? '',
      status: row.status as PendingActionStatus,
      ...(row.result_text ? { resultText: row.result_text } : {}),
      ...(Object.keys(meta).length > 0 ? { meta } : {}),
      expiresAt: row.expires_at!,
      createdAt: row.created_at!,
      ...(row.decided_at ? { decidedAt: row.decided_at } : {}),
    }
  }

  // --- 长会话安全压缩覆盖批次与独立任务约束记录 ---

  extractAndSaveMessageConstraints(
    sessionId: string,
    input: {
      id: number
      content: string
      projectId?: string | null
      ticketId?: string | null
    },
  ): SessionConstraintRecord[] {
    const extracted = extractSessionConstraintsFromText(input.content)
    if (extracted.length === 0) return []
    const iso = this.now().toISOString()
    const mentionedTicket = /\b(T\d+|[0-9a-f]{8,32})\b/i.exec(input.content)?.[1] ?? null
    const ticketId = input.ticketId?.trim() || mentionedTicket || null
    const projectId = input.projectId?.trim() || null
    const insertStmt = this.db.prepare(`
      INSERT INTO director_session_constraints (
        id, session_id, project_id, ticket_id, source_msg_id, char_offset,
        kind, rule_key, action, target, content, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)
      ON CONFLICT(session_id, source_msg_id, content) DO NOTHING
    `)
    for (const item of extracted) {
      const cid = `sc_${randomBytes(6).toString('hex')}`
      insertStmt.run(
        cid,
        sessionId,
        projectId,
        ticketId,
        input.id,
        item.charOffset,
        item.kind,
        item.ruleKey,
        item.action,
        item.target,
        item.content,
        iso,
        iso,
      )
    }
    return this.listSessionConstraints(sessionId, {
      ...(projectId ? { projectId } : {}),
      ...(ticketId ? { ticketId } : {}),
    })
  }

  listSessionConstraints(
    sessionId: string,
    filter: {
      projectId?: string | null
      ticketId?: string | null
      action?: string | null
      includeInactive?: boolean
    } = {},
  ): SessionConstraintRecord[] {
    const where: string[] = ['session_id = ?']
    const params: (string | number)[] = [sessionId]
    if (!filter.includeInactive) {
      where.push("status = 'active'")
    }
    if (filter.projectId) {
      where.push('(project_id IS NULL OR project_id = ?)')
      params.push(filter.projectId)
    }
    if (filter.ticketId) {
      where.push('(ticket_id IS NULL OR ticket_id = ?)')
      params.push(filter.ticketId)
    }
    if (filter.action) {
      where.push('(action IS NULL OR action = ?)')
      params.push(filter.action)
    }
    const rows = this.db.prepare(`
      SELECT * FROM director_session_constraints
      WHERE ${where.join(' AND ')}
      ORDER BY id ASC
    `).all(...params) as unknown as Record<string, unknown>[]
    return rows.map(r => ({
      id: String(r.id),
      sessionId: String(r.session_id),
      projectId: r.project_id !== null && r.project_id !== undefined ? String(r.project_id) : null,
      ticketId: r.ticket_id !== null && r.ticket_id !== undefined ? String(r.ticket_id) : null,
      sourceMsgId: Number(r.source_msg_id),
      charOffset: Number(r.char_offset ?? 0),
      kind: (String(r.kind || 'constraint') as SessionConstraintKind),
      ruleKey: r.rule_key !== null && r.rule_key !== undefined ? String(r.rule_key) : null,
      action: r.action !== null && r.action !== undefined ? String(r.action) : null,
      target: r.target !== null && r.target !== undefined ? String(r.target) : null,
      content: String(r.content ?? ''),
      status: (String(r.status || 'active') as 'active' | 'revoked' | 'resolved'),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }))
  }

  latestCompactionBatch(sessionId: string): CompactionBatchRecord | undefined {
    const row = this.db.prepare(`
      SELECT * FROM director_compaction_batches WHERE session_id = ? ORDER BY id DESC LIMIT 1
    `).get(sessionId) as Record<string, unknown> | undefined
    return row ? this.rowToCompactionBatch(row) : undefined
  }

  listCompactionBatches(sessionId: string): CompactionBatchRecord[] {
    const rows = this.db.prepare(`
      SELECT * FROM director_compaction_batches WHERE session_id = ? ORDER BY id ASC
    `).all(sessionId) as unknown as Record<string, unknown>[]
    return rows.map(r => this.rowToCompactionBatch(r))
  }

  private rowToCompactionBatch(row: Record<string, unknown>): CompactionBatchRecord {
    let skipped: CompactionSkippedItem[] = []
    try {
      const parsed = JSON.parse(String(row.skipped_json ?? '[]'))
      if (Array.isArray(parsed)) skipped = parsed as CompactionSkippedItem[]
    } catch { /* ignore */ }
    return {
      id: Number(row.id),
      sessionId: String(row.session_id),
      startMsgId: Number(row.start_msg_id),
      endMsgId: Number(row.end_msg_id),
      endCharOffset: Number(row.end_char_offset ?? 0),
      fullyArchivedUpToId: Number(row.fully_archived_up_to_id ?? 0),
      summaryText: String(row.summary_text ?? ''),
      ruleVersion: Number(row.rule_version ?? 0),
      skipped,
      createdAt: String(row.created_at),
    }
  }

  /**
   * 原子提交单批对话压缩：
   * 同一事务内落盘提取出的任务约束、批次起止覆盖记录、更新后的会话摘要，并仅归档完整覆盖的连续前缀（`id <= fullyArchivedUpToId`）。
   * 任一环节失败则整批回滚，未覆盖或约束落库失败的消息绝不标为已归档。
   */
  commitCompactionBatch(input: {
    sessionId: string
    startMsgId: number
    endMsgId: number
    endCharOffset: number
    fullyArchivedUpToId: number
    summaryText: string
    ruleVersion?: number
    skipped?: readonly CompactionSkippedItem[]
    constraintMessages?: ReadonlyArray<{ id: number; content: string; projectId?: string | null; ticketId?: string | null }>
  }): { batchId: number; archivedCount: number } {
    const sp = `sp_compact_${randomBytes(4).toString('hex')}`
    const iso = this.now().toISOString()
    this.db.exec(`SAVEPOINT ${sp}`)
    try {
      for (const msg of input.constraintMessages ?? []) {
        this.extractAndSaveMessageConstraints(input.sessionId, msg)
      }
      const batchRes = this.db.prepare(`
        INSERT INTO director_compaction_batches (
          session_id, start_msg_id, end_msg_id, end_char_offset, fully_archived_up_to_id,
          summary_text, rule_version, skipped_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        input.sessionId,
        input.startMsgId,
        input.endMsgId,
        Math.max(0, Math.floor(input.endCharOffset)),
        Math.max(0, Math.floor(input.fullyArchivedUpToId)),
        input.summaryText,
        input.ruleVersion ?? 0,
        JSON.stringify(input.skipped ?? []),
        iso,
      )
      this.updateSession(input.sessionId, { summary: input.summaryText })
      const archivedCount = input.fullyArchivedUpToId > 0
        ? this.archiveMessages(input.sessionId, input.fullyArchivedUpToId)
        : 0
      this.db.exec(`RELEASE SAVEPOINT ${sp}`)
      return {
        batchId: Number(batchRes.lastInsertRowid ?? 0),
        archivedCount,
      }
    } catch (err) {
      try {
        this.db.exec(`ROLLBACK TO SAVEPOINT ${sp}`)
        this.db.exec(`RELEASE SAVEPOINT ${sp}`)
      } catch { /* ignore */ }
      throw err
    }
  }

  private rowToFollowup(row: Record<string, string>): DirectorFollowup {
    return {
      id: row.id!,
      sessionId: row.session_id!,
      triggerKind: row.trigger_kind as FollowupTriggerKind,
      targetId: row.target_id!,
      instruction: row.instruction ?? '',
      onFailure: row.on_failure === 'continue' ? 'continue' : 'report',
      status: row.status as FollowupStatus,
      ...(row.result_text ? { resultText: row.result_text } : {}),
      createdAt: row.created_at!,
      ...(row.triggered_at ? { triggeredAt: row.triggered_at } : {}),
    }
  }

  // --- 主动自愈状态追踪（重启不丢计数，防死循环） ---

  getHealState(targetKey: string): HealAttemptState | undefined {
    const row = this.db.prepare('SELECT * FROM director_heal_attempts WHERE target_key = ?').get(targetKey) as Record<string, unknown> | undefined
    if (!row) return undefined
    return {
      targetKey: String(row.target_key),
      attempts: Number(row.attempts ?? 0),
      status: String(row.status ?? 'healing') as HealStatus,
      lastReason: String(row.last_reason ?? ''),
      lastAction: String(row.last_action ?? ''),
      updatedAt: String(row.updated_at ?? ''),
    }
  }

  recordHealAttempt(targetKey: string, reason: string, action = ''): HealAttemptState {
    const now = this.now().toISOString()
    const existing = this.getHealState(targetKey)
    const nextAttempts = (existing?.attempts ?? 0) + 1
    this.db.prepare(`
      INSERT INTO director_heal_attempts (target_key, attempts, status, last_reason, last_action, updated_at)
      VALUES (?, ?, 'healing', ?, ?, ?)
      ON CONFLICT(target_key) DO UPDATE SET
        attempts = excluded.attempts,
        status = 'healing',
        last_reason = excluded.last_reason,
        last_action = CASE WHEN excluded.last_action != '' THEN excluded.last_action ELSE director_heal_attempts.last_action END,
        updated_at = excluded.updated_at
    `).run(targetKey, nextAttempts, reason.slice(0, 600), action.slice(0, 600), now)
    return {
      targetKey,
      attempts: nextAttempts,
      status: 'healing',
      lastReason: reason.slice(0, 600),
      lastAction: action ? action.slice(0, 600) : (existing?.lastAction ?? ''),
      updatedAt: now,
    }
  }

  updateHealAction(targetKey: string, action: string): void {
    const now = this.now().toISOString()
    this.db.prepare('UPDATE director_heal_attempts SET last_action = ?, updated_at = ? WHERE target_key = ?')
      .run(action.slice(0, 600), now, targetKey)
  }

  markHealResolved(targetKey: string, summary = ''): void {
    const now = this.now().toISOString()
    this.db.prepare(`
      UPDATE director_heal_attempts
      SET status = 'resolved', last_action = CASE WHEN ? != '' THEN ? ELSE last_action END, updated_at = ?
      WHERE target_key = ?
    `).run(summary.slice(0, 600), summary.slice(0, 600), now, targetKey)
  }

  markHealEscalated(targetKey: string, reason = ''): void {
    const now = this.now().toISOString()
    this.db.prepare(`
      INSERT INTO director_heal_attempts (target_key, attempts, status, last_reason, last_action, updated_at)
      VALUES (?, 0, 'escalated', ?, '', ?)
      ON CONFLICT(target_key) DO UPDATE SET
        status = 'escalated',
        last_reason = CASE WHEN excluded.last_reason != '' THEN excluded.last_reason ELSE director_heal_attempts.last_reason END,
        updated_at = excluded.updated_at
    `).run(targetKey, reason.slice(0, 600), now)
  }
}
