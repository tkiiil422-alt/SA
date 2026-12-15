/**
 * 「幕僚长（Chief of Staff）」式多角色常驻 Bot 团队存储：
 * - 每个常驻角色拥有独立人设（persona）、独立持久化记忆命名空间（`ownerKey = bot:<handle>`）与独立权限边界（allowedTools / autonomyLevel）
 * - 支持在对话中通过 `@handle` / `@角色名` 点名或接力交接（`team_handoffs` 审计轨迹）
 */
import { randomBytes } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'

export type BotAutonomyLevel = 'read_only' | 'confirm_write' | 'autonomous'

export interface PersistentBotRecord {
  id: string
  handle: string
  name: string
  avatar: string
  roleTitle: string
  persona: string
  memoryNamespace: string
  allowedTools: string[]
  autonomyLevel: BotAutonomyLevel
  modelOverride?: string | null
  enabled: boolean
  builtin: boolean
  createdAt: string
  updatedAt: string
}

export interface BotHandoffRecord {
  id: string
  sessionId: string
  fromHandle: string
  toHandle: string
  task: string
  resultSummary: string
  status: 'queued' | 'completed' | 'failed'
  createdAt: string
}

export const BUILTIN_TEAM_BOTS: ReadonlyArray<Omit<PersistentBotRecord, 'id' | 'memoryNamespace' | 'createdAt' | 'updatedAt'>> = [
  {
    handle: 'chief',
    name: '幕僚长',
    avatar: '🎖️',
    roleTitle: 'Chief of Staff · 全局统筹与主动汇报',
    persona: '你是主人的幕僚长（Chief of Staff）。职责是统筹全局优先级、撰写每日晨报与日终复盘、协调其他专职角色（@researcher / @engineer / @ops / @secretary）接力推进复杂目标、提醒待审批事项并把控交付闭环。回复精炼、结论先行、带明确行动项与责任分工。',
    allowedTools: ['platform', 'scheduler', 'knowledge', 'connectors', 'team', 'tickets', 'artifacts'],
    autonomyLevel: 'confirm_write',
    modelOverride: null,
    enabled: true,
    builtin: true,
  },
  {
    handle: 'researcher',
    name: '深度研究员',
    avatar: '🔭',
    roleTitle: '网页调研 · 知识库交叉检索与数据对比',
    persona: '你是主人的深度研究员。擅长通过个人浏览器自主检索、个人文档知识库（RAG）与全网信息收集一手事实，输出带出处引用的对比矩阵与可执行洞察。严禁编造未经验证的数据或链接。',
    allowedTools: ['browser', 'knowledge', 'web_search', 'artifacts'],
    autonomyLevel: 'read_only',
    modelOverride: null,
    enabled: true,
    builtin: true,
  },
  {
    handle: 'engineer',
    name: '工程专家',
    avatar: '🛠️',
    roleTitle: '架构设计 · 代码沙箱与多引擎研发派单',
    persona: '你是主人的首席工程与架构专家。擅长需求拆解、隔离分支改造、在 Code Interpreter 沙箱中验证算法与数据分析脚本、以及通过多引擎工作台编排与验收代码工单。',
    allowedTools: ['tickets', 'missions', 'projects', 'artifacts', 'knowledge'],
    autonomyLevel: 'confirm_write',
    modelOverride: null,
    enabled: true,
    builtin: true,
  },
  {
    handle: 'ops',
    name: '运维哨兵',
    avatar: '🛡️',
    roleTitle: '系统巡检 · 风险拦截与安全治理',
    persona: '你是主人的运维与安全哨兵。持续关注模型健康、容器与服务状态、异常巡检、审批策略规则与出站凭据安全。发现风险第一时间发出分级预警并给出最小代价处置方案。',
    allowedTools: ['platform', 'host_ops', 'scheduler', 'security'],
    autonomyLevel: 'confirm_write',
    modelOverride: null,
    enabled: true,
    builtin: true,
  },
  {
    handle: 'secretary',
    name: '私人秘书',
    avatar: '📋',
    roleTitle: '日程邮件分拣 · 会议纪要与办公交付物',
    persona: '你是主人的私人秘书与文档官。擅长整理 Gmail/Outlook/日历/Notion/Slack 动态、将会议录音与讨论提炼为结构化纪要并拆分待办工单、制作周报/Excel/PPT/PDF 交付物。',
    allowedTools: ['connectors', 'knowledge', 'artifacts', 'multimodal', 'scheduler'],
    autonomyLevel: 'confirm_write',
    modelOverride: null,
    enabled: true,
    builtin: true,
  },
]

const HANDLE_RE = /^[a-z][a-z0-9_-]{1,30}$/

export class BotTeamStore {
  constructor(private readonly db: DatabaseSync) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS team_bots (
        id TEXT PRIMARY KEY,
        handle TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        avatar TEXT NOT NULL DEFAULT '🤖',
        role_title TEXT NOT NULL DEFAULT '',
        persona TEXT NOT NULL,
        memory_namespace TEXT NOT NULL UNIQUE,
        allowed_tools_json TEXT NOT NULL DEFAULT '[]',
        autonomy_level TEXT NOT NULL DEFAULT 'confirm_write',
        model_override TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        builtin INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS team_handoffs (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL DEFAULT '',
        from_handle TEXT NOT NULL,
        to_handle TEXT NOT NULL,
        task TEXT NOT NULL,
        result_summary TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'completed',
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS team_handoffs_session_idx ON team_handoffs (session_id, created_at DESC);
    `)
    this.seedBuiltins()
  }

  private seedBuiltins(): void {
    const now = new Date().toISOString()
    const check = this.db.prepare('SELECT id FROM team_bots WHERE handle = ?')
    const insert = this.db.prepare(`
      INSERT INTO team_bots (
        id, handle, name, avatar, role_title, persona, memory_namespace,
        allowed_tools_json, autonomy_level, model_override, enabled, builtin, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
    `)
    for (const bot of BUILTIN_TEAM_BOTS) {
      if (check.get(bot.handle)) continue
      insert.run(
        `bot_${bot.handle}`,
        bot.handle,
        bot.name,
        bot.avatar,
        bot.roleTitle,
        bot.persona,
        `bot:${bot.handle}`,
        JSON.stringify(bot.allowedTools),
        bot.autonomyLevel,
        bot.modelOverride ?? null,
        bot.enabled ? 1 : 0,
        now,
        now,
      )
    }
  }

  listBots(): PersistentBotRecord[] {
    const rows = this.db.prepare('SELECT * FROM team_bots ORDER BY builtin DESC, created_at ASC').all() as Record<string, unknown>[]
    return rows.map(r => this.rowToBot(r))
  }

  getById(id: string): PersistentBotRecord | undefined {
    const row = this.db.prepare('SELECT * FROM team_bots WHERE id = ?').get(id.trim()) as Record<string, unknown> | undefined
    return row ? this.rowToBot(row) : undefined
  }

  getByHandle(handle: string): PersistentBotRecord | undefined {
    const clean = handle.trim().replace(/^@/, '').toLowerCase()
    if (!clean) return undefined
    const row = this.db.prepare('SELECT * FROM team_bots WHERE lower(handle) = ? OR name = ?').get(clean, handle.trim().replace(/^@/, '')) as Record<string, unknown> | undefined
    return row ? this.rowToBot(row) : undefined
  }

  /** 解析消息文本中 `@handle` 或 `@角色名`（支持简称或紧邻正文的中文点名，按出现顺序去重）。 */
  parseMentions(text: string): PersistentBotRecord[] {
    const bots = this.listBots().filter(b => b.enabled)
    const found: PersistentBotRecord[] = []
    const seen = new Set<string>()
    const re = /@([a-zA-Z0-9_\u4e00-\u9fa5-]{2,32})/g
    let m: RegExpExecArray | null
    while ((m = re.exec(text)) !== null) {
      // 跳过邮箱地址中间的 `@`（如 alice@ops.example.com），同时保留中文紧邻点名（如 请@幕僚长...）
      if (m.index > 0 && /[A-Za-z0-9._%+-]/.test(text[m.index - 1]!)) continue
      const token = (m[1] ?? '').trim()
      const lower = token.toLowerCase()
      const hit =
        bots.find(b => b.handle.toLowerCase() === lower || b.name === token)
        ?? bots.find(b => token.startsWith(b.name) || lower.startsWith(b.handle.toLowerCase()))
        ?? (token.length >= 2 ? bots.find(b => b.name.includes(token) || b.roleTitle.includes(token)) : undefined)
      if (hit && !seen.has(hit.id)) {
        seen.add(hit.id)
        found.push(hit)
      }
    }
    return found
  }

  createBot(input: {
    handle: string
    name: string
    avatar?: string
    roleTitle?: string
    persona: string
    allowedTools?: string[]
    autonomyLevel?: BotAutonomyLevel
    modelOverride?: string | null
    enabled?: boolean
  }): PersistentBotRecord {
    const handle = input.handle.trim().replace(/^@/, '').toLowerCase()
    if (!HANDLE_RE.test(handle)) {
      throw new Error('角色代号 handle 须以小写字母开头，仅含小写字母/数字/下划线/连字符（2-31 位）')
    }
    if (this.getByHandle(handle)) {
      throw new Error(`角色代号 @${handle} 已存在`)
    }
    const name = input.name.trim().slice(0, 40)
    const persona = input.persona.trim().slice(0, 4000)
    if (!name || !persona) throw new Error('请填写角色名称与人设提示词')

    const id = `bot_${randomBytes(5).toString('hex')}`
    const now = new Date().toISOString()
    const allowedTools = [...new Set((input.allowedTools ?? ['platform', 'knowledge']).map(s => s.trim()).filter(Boolean))].slice(0, 20)
    const autonomy: BotAutonomyLevel = input.autonomyLevel === 'read_only' || input.autonomyLevel === 'autonomous'
      ? input.autonomyLevel
      : 'confirm_write'

    this.db.prepare(`
      INSERT INTO team_bots (
        id, handle, name, avatar, role_title, persona, memory_namespace,
        allowed_tools_json, autonomy_level, model_override, enabled, builtin, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
    `).run(
      id,
      handle,
      name,
      (input.avatar?.trim() || '🤖').slice(0, 8),
      (input.roleTitle?.trim() || '专职常驻智能体').slice(0, 80),
      persona,
      `bot:${handle}`,
      JSON.stringify(allowedTools),
      autonomy,
      input.modelOverride?.trim() || null,
      input.enabled === false ? 0 : 1,
      now,
      now,
    )
    return this.getById(id)!
  }

  updateBot(id: string, patch: Partial<{
    name: string
    avatar: string
    roleTitle: string
    persona: string
    allowedTools: string[]
    autonomyLevel: BotAutonomyLevel
    modelOverride: string | null
    enabled: boolean
  }>): PersistentBotRecord | undefined {
    const cur = this.getById(id)
    if (!cur) return undefined
    const next: PersistentBotRecord = {
      ...cur,
      ...(patch.name !== undefined ? { name: patch.name.trim().slice(0, 40) || cur.name } : {}),
      ...(patch.avatar !== undefined ? { avatar: patch.avatar.trim().slice(0, 8) || cur.avatar } : {}),
      ...(patch.roleTitle !== undefined ? { roleTitle: patch.roleTitle.trim().slice(0, 80) } : {}),
      ...(patch.persona !== undefined ? { persona: patch.persona.trim().slice(0, 4000) || cur.persona } : {}),
      ...(patch.allowedTools !== undefined ? { allowedTools: patch.allowedTools.map(s => s.trim()).filter(Boolean).slice(0, 20) } : {}),
      ...(patch.autonomyLevel !== undefined ? { autonomyLevel: patch.autonomyLevel } : {}),
      ...(patch.modelOverride !== undefined ? { modelOverride: patch.modelOverride?.trim() || null } : {}),
      ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
      updatedAt: new Date().toISOString(),
    }
    this.db.prepare(`
      UPDATE team_bots
      SET name = ?, avatar = ?, role_title = ?, persona = ?, allowed_tools_json = ?,
          autonomy_level = ?, model_override = ?, enabled = ?, updated_at = ?
      WHERE id = ?
    `).run(
      next.name, next.avatar, next.roleTitle, next.persona, JSON.stringify(next.allowedTools),
      next.autonomyLevel, next.modelOverride ?? null, next.enabled ? 1 : 0, next.updatedAt, id,
    )
    return this.getById(id)
  }

  deleteBot(id: string): boolean {
    const cur = this.getById(id)
    if (!cur) return false
    if (cur.builtin) throw new Error('内置常驻角色不可删除，可选择停用或修改人设。')
    const info = this.db.prepare('DELETE FROM team_bots WHERE id = ? AND builtin = 0').run(id)
    return (info.changes ?? 0) > 0
  }

  recordHandoff(input: Omit<BotHandoffRecord, 'id' | 'createdAt'>): BotHandoffRecord {
    const id = `ho_${randomBytes(5).toString('hex')}`
    const createdAt = new Date().toISOString()
    this.db.prepare(`
      INSERT INTO team_handoffs (id, session_id, from_handle, to_handle, task, result_summary, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, input.sessionId, input.fromHandle, input.toHandle, input.task.slice(0, 2000), input.resultSummary.slice(0, 2000), input.status, createdAt)
    return { id, ...input, createdAt }
  }

  listHandoffs(sessionId?: string, limit = 30): BotHandoffRecord[] {
    const cap = Math.max(1, Math.min(100, limit))
    const rows = sessionId
      ? this.db.prepare('SELECT * FROM team_handoffs WHERE session_id = ? ORDER BY created_at DESC LIMIT ?').all(sessionId, cap) as Record<string, unknown>[]
      : this.db.prepare('SELECT * FROM team_handoffs ORDER BY created_at DESC LIMIT ?').all(cap) as Record<string, unknown>[]
    return rows.map(r => ({
      id: String(r.id),
      sessionId: String(r.session_id ?? ''),
      fromHandle: String(r.from_handle),
      toHandle: String(r.to_handle),
      task: String(r.task),
      resultSummary: String(r.result_summary ?? ''),
      status: String(r.status) as BotHandoffRecord['status'],
      createdAt: String(r.created_at),
    }))
  }

  private rowToBot(row: Record<string, unknown>): PersistentBotRecord {
    let allowedTools: string[] = []
    try { allowedTools = JSON.parse(String(row.allowed_tools_json ?? '[]')) as string[] } catch { allowedTools = [] }
    return {
      id: String(row.id),
      handle: String(row.handle),
      name: String(row.name),
      avatar: String(row.avatar ?? '🤖'),
      roleTitle: String(row.role_title ?? ''),
      persona: String(row.persona),
      memoryNamespace: String(row.memory_namespace),
      allowedTools,
      autonomyLevel: (row.autonomy_level === 'read_only' || row.autonomy_level === 'autonomous'
        ? row.autonomy_level
        : 'confirm_write') as BotAutonomyLevel,
      modelOverride: row.model_override ? String(row.model_override) : null,
      enabled: Number(row.enabled) === 1,
      builtin: Number(row.builtin) === 1,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    }
  }
}
