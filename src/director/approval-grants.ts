/**
 * 分级记忆式审批规则存储（竞品 P0-2）：
 * - 对安全可记忆的工具调用，生成确定作用域的「记住同类（默认 7 天）」授权规则；
 * - 对高危破坏性、涉密或系统配置改动动作，强制禁止记忆，每次仍须人工二次确认；
 * - 命中有效授权规则时自动放行并递增使用计数，支持前端随时查看与一键撤销。
 */
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'

export type ApprovalScopeResult =
  | { rememberable: true; scopeKey: string; summary: string }
  | { rememberable: false; reason: string }

export interface ApprovalGrantRecord {
  id: string
  scopeKey: string
  toolName: string
  patternSummary: string
  ownerKey: string
  sessionId: string
  expiresAt: string
  createdAt: string
  usedCount: number
  lastUsedAt?: string
  revokedAt?: string
}

const DEFAULT_GRANT_TTL_HOURS = 24 * 7

/** 绝对不可记忆放行的高危、涉密、破坏性或全局配置修改工具。 */
const UNREMEMBERABLE_TOOLS = new Set([
  'secret_manage',
  'secret_request',
  'ticket_secrets',
  'ticket_delete',
  'tickets_batch_delete',
  'project_delete',
  'project_snapshot_delete',
  'project_restore',
  'cleanup_workspaces',
  'cleanup_orphans',
  'platform_set_paused',
  'budget_update',
  'settings_update',
  'ssh_manage',
  'wechat_qr_logout',
  'pi_remove',
  'devenv_remove',
  'security_delete_engagement',
  'system_backup',
])

const DANGEROUS_SHELL_RE = /\b(?:rm\s+-[^\n]*r[^\n]*f|rm\s+-rf|sudo\b|su\b|mkfs|dd\s+if=|chmod\s+777|chown\s+-R|shutdown\b|reboot\b|poweroff\b|halt\b|kill\s+-9\s+-1|iptables\s+-F|nft\s+flush|systemctl\s+(?:disable|mask))\b|(?:>|>>)\s*\/dev\/|curl\b[^\n]*\|\s*(?:sh|bash)|wget\b[^\n]*\|\s*(?:sh|bash)/i
const SHELL_META_RE = /[;&|`$<>()\n\r]/

function safeStr(v: unknown): string {
  return typeof v === 'string' ? v.trim() : ''
}

function firstCommandBin(cmd: string): string {
  const clean = cmd.trim()
  if (!clean) return ''
  const parts = clean.split(/\s+/)
  for (const p of parts) {
    if (!p || /^[A-Za-z_][A-Za-z0-9_]*=/.test(p)) continue
    return p.split('/').pop()?.split('\\').pop() || p
  }
  return ''
}

export type ApprovalScopeMode = 'auto' | 'exact' | 'prefix' | 'project' | 'domain'

/** 推导一次待确认动作的可记忆作用域（严格 fail-closed，高危/复杂注入命令一律禁止记忆）。 */
export function deriveApprovalScope(
  toolName: string,
  args: Record<string, unknown>,
  mode: ApprovalScopeMode = 'auto',
): ApprovalScopeResult {
  const cleanTool = toolName.trim()
  if (
    !cleanTool
    || UNREMEMBERABLE_TOOLS.has(cleanTool)
    || cleanTool.startsWith('security_')
    || /delete|remove|purge|wipe|destroy/i.test(cleanTool)
  ) {
    return { rememberable: false, reason: '涉及删除、密钥、权限或系统设置的高危操作必须每次单独确认。' }
  }

  if (Array.isArray(args.secrets) && args.secrets.length > 0) {
    return { rememberable: false, reason: '携带密钥授权的派单操作不可自动记忆放行。' }
  }

  if (cleanTool === 'host_exec' || cleanTool === 'ssh_exec') {
    const cmd = safeStr(args.command || args.cmd)
    if (!cmd) return { rememberable: false, reason: '缺少明确命令，无法生成安全授权规则。' }
    if (DANGEROUS_SHELL_RE.test(cmd) || SHELL_META_RE.test(cmd)) {
      return { rememberable: false, reason: '包含复合管道/重定向或高危系统指令，仅允许单次授权。' }
    }
    const bin = firstCommandBin(cmd)
    if (!bin) return { rememberable: false, reason: '无法识别可执行命令主程序。' }
    const loc = cleanTool === 'ssh_exec'
      ? `ssh:${safeStr(args.name || args.connection || args.host || 'default')}`
      : `cwd:${safeStr(args.cwd || 'default')}`
    const prefix = cmd.split(/\s+/).slice(0, 2).join(' ')
    if (mode === 'prefix') {
      return {
        rememberable: true,
        scopeKey: `${cleanTool}:prefix:${bin}`,
        summary: `按命令前缀「${bin}」放行同类${cleanTool === 'ssh_exec' ? '远程' : '宿主机'}命令`,
      }
    }
    return {
      rememberable: true,
      scopeKey: `${cleanTool}:${loc}:${bin}`,
      summary: `${cleanTool === 'ssh_exec' ? '远程主机' : '宿主机'}同类命令「${bin}」（位置：${loc.replace(/^(?:ssh|cwd):/, '')}，例：${prefix.slice(0, 40)}）`,
    }
  }

  if (cleanTool === 'service_control' || cleanTool === 'systemd') {
    const unit = safeStr(args.unit || args.service || args.name)
    const op = safeStr(args.op || args.action || args.command || 'control')
    if (!unit) return { rememberable: false, reason: '未指定目标服务单元名，不可宽泛记忆。' }
    return {
      rememberable: true,
      scopeKey: `svc:${op}:${unit}`,
      summary: `服务操作 ${op} ${unit}`,
    }
  }

  if (cleanTool === 'host_http_probe' || cleanTool === 'connector_call') {
    const rawUrl = safeStr(args.url)
    let domain = safeStr(args.connectorId)
    if (rawUrl) {
      try { domain = new URL(rawUrl).hostname.toLowerCase() } catch { domain = '' }
    }
    if (!domain) return { rememberable: false, reason: '缺少明确目标域名或连接器标识。' }
    return {
      rememberable: true,
      scopeKey: `domain:${cleanTool}:${domain}`,
      summary: `按域名放行 ${cleanTool} 访问 ${domain}`,
    }
  }

  if (cleanTool === 'dispatch_ticket') {
    const proj = safeStr(args.projectId) || safeStr(args.customDir) || 'workspace'
    const runner = safeStr(args.runnerId) || 'pi'
    if (mode === 'project') {
      return {
        rememberable: true,
        scopeKey: `dispatch:project:${proj}`,
        summary: `按项目放行向「${proj}」派发任务工单`,
      }
    }
    return {
      rememberable: true,
      scopeKey: `dispatch:${proj}:${runner}`,
      summary: `向「${proj}」以 ${runner} 引擎派发同类任务工单`,
    }
  }

  if (cleanTool === 'mcp_call_tool') {
    const serverId = safeStr(args.serverId)
    const targetTool = safeStr(args.toolName)
    if (!serverId || !targetTool) {
      return { rememberable: false, reason: '缺少明确 MCP 服务商或工具名。' }
    }
    return {
      rememberable: true,
      scopeKey: `mcp:${serverId}:${targetTool}`,
      summary: `调用外部 MCP 工具 ${serverId}.${targetTool}`,
    }
  }

  if (['ai_tool_install', 'pi_build', 'devenv_build', 'devenv_repack', 'host_http_probe', 'channel_reconnect'].includes(cleanTool)) {
    return {
      rememberable: true,
      scopeKey: `tool:${cleanTool}`,
      summary: `执行同类系统工具 ${cleanTool}`,
    }
  }

  return { rememberable: false, reason: '当前高危操作类型默认要求每次人工单独确认。' }
}

export class ApprovalGrantStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS director_approval_grants (
        id TEXT PRIMARY KEY,
        scope_key TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        pattern_summary TEXT NOT NULL,
        owner_key TEXT NOT NULL,
        session_id TEXT NOT NULL DEFAULT '',
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        used_count INTEGER NOT NULL DEFAULT 0,
        last_used_at TEXT NOT NULL DEFAULT '',
        revoked_at TEXT NOT NULL DEFAULT ''
      );
      CREATE INDEX IF NOT EXISTS director_approval_grants_lookup
        ON director_approval_grants (owner_key, scope_key, revoked_at, expires_at);
    `)
  }

  grant(input: {
    ownerKey: string
    sessionId?: string
    toolName: string
    args: Record<string, unknown>
    ttlHours?: number
    scopeMode?: ApprovalScopeMode
  }): { ok: true; grant: ApprovalGrantRecord; scope: ApprovalScopeResult } | { ok: false; reason: string } {
    const scope = deriveApprovalScope(input.toolName, input.args, input.scopeMode ?? 'auto')
    if (!scope.rememberable) {
      return { ok: false, reason: scope.reason }
    }
    const now = this.now()
    const nowIso = now.toISOString()
    const hours = Math.max(1, Math.min(24 * 90, Math.floor(input.ttlHours ?? DEFAULT_GRANT_TTL_HOURS)))
    const expiresAt = new Date(now.getTime() + hours * 3600_000).toISOString()
    const owner = input.ownerKey.trim() || 'console'

    const existing = this.db.prepare(`
      SELECT id FROM director_approval_grants
      WHERE owner_key = ? AND scope_key = ? AND revoked_at = '' AND expires_at > ?
      ORDER BY created_at DESC LIMIT 1
    `).get(owner, scope.scopeKey, nowIso) as { id?: string } | undefined

    if (existing?.id) {
      this.db.prepare(`
        UPDATE director_approval_grants
        SET expires_at = ?, pattern_summary = ?, session_id = ?
        WHERE id = ?
      `).run(expiresAt, scope.summary, input.sessionId ?? '', existing.id)
      const row = this.db.prepare('SELECT * FROM director_approval_grants WHERE id = ?').get(existing.id) as Record<string, unknown>
      return { ok: true, grant: this.rowToRecord(row), scope }
    }

    const id = `ag_${randomUUID().replace(/-/g, '').slice(0, 12)}`
    this.db.prepare(`
      INSERT INTO director_approval_grants (
        id, scope_key, tool_name, pattern_summary, owner_key, session_id, expires_at, created_at, used_count, last_used_at, revoked_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, '', '')
    `).run(id, scope.scopeKey, input.toolName, scope.summary, owner, input.sessionId ?? '', expiresAt, nowIso)
    const row = this.db.prepare('SELECT * FROM director_approval_grants WHERE id = ?').get(id) as Record<string, unknown>
    return { ok: true, grant: this.rowToRecord(row), scope }
  }

  match(ownerKey: string, toolName: string, args: Record<string, unknown>): { grant: ApprovalGrantRecord; scope: Extract<ApprovalScopeResult, { rememberable: true }> } | undefined {
    const baseScope = deriveApprovalScope(toolName, args, 'auto')
    if (!baseScope.rememberable) return undefined
    // 按从具体到宽泛（auto -> project/prefix/domain）依次匹配已记住范围授权
    const candidateScopes: Array<Extract<ApprovalScopeResult, { rememberable: true }>> = [baseScope]
    for (const extraMode of ['project', 'prefix', 'domain'] as const) {
      const alt = deriveApprovalScope(toolName, args, extraMode)
      if (alt.rememberable && !candidateScopes.some(s => s.scopeKey === alt.scopeKey)) {
        candidateScopes.push(alt)
      }
    }
    const owner = ownerKey.trim() || 'console'
    const nowIso = this.now().toISOString()
    const stmt = this.db.prepare(`
      SELECT * FROM director_approval_grants
      WHERE scope_key = ? AND (owner_key = ? OR owner_key = '*') AND revoked_at = '' AND expires_at > ?
      ORDER BY created_at DESC LIMIT 1
    `)
    for (const scope of candidateScopes) {
      const row = stmt.get(scope.scopeKey, owner, nowIso) as Record<string, unknown> | undefined
      if (!row) continue
      this.db.prepare(`
        UPDATE director_approval_grants SET used_count = used_count + 1, last_used_at = ? WHERE id = ?
      `).run(nowIso, String(row.id))
      const refreshed = this.db.prepare('SELECT * FROM director_approval_grants WHERE id = ?').get(String(row.id)) as Record<string, unknown>
      return { grant: this.rowToRecord(refreshed), scope }
    }
    return undefined
  }

  list(opts?: { ownerKey?: string; includeRevoked?: boolean }): ApprovalGrantRecord[] {
    const nowIso = this.now().toISOString()
    const clauses: string[] = []
    const params: string[] = []
    if (opts?.ownerKey) {
      clauses.push('owner_key = ?')
      params.push(opts.ownerKey.trim())
    }
    if (!opts?.includeRevoked) {
      clauses.push("revoked_at = '' AND expires_at > ?")
      params.push(nowIso)
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    const rows = this.db.prepare(`SELECT * FROM director_approval_grants ${where} ORDER BY created_at DESC LIMIT 100`).all(...params) as Record<string, unknown>[]
    return rows.map(r => this.rowToRecord(r))
  }

  revoke(id: string): boolean {
    const clean = id.trim()
    if (!clean) return false
    const nowIso = this.now().toISOString()
    const info = this.db.prepare(`
      UPDATE director_approval_grants SET revoked_at = ? WHERE id = ? AND revoked_at = ''
    `).run(nowIso, clean)
    return (info.changes ?? 0) > 0
  }

  private rowToRecord(row: Record<string, unknown>): ApprovalGrantRecord {
    return {
      id: String(row.id ?? ''),
      scopeKey: String(row.scope_key ?? ''),
      toolName: String(row.tool_name ?? ''),
      patternSummary: String(row.pattern_summary ?? ''),
      ownerKey: String(row.owner_key ?? ''),
      sessionId: String(row.session_id ?? ''),
      expiresAt: String(row.expires_at ?? ''),
      createdAt: String(row.created_at ?? ''),
      usedCount: Number(row.used_count ?? 0),
      ...(row.last_used_at ? { lastUsedAt: String(row.last_used_at) } : {}),
      ...(row.revoked_at ? { revokedAt: String(row.revoked_at) } : {}),
    }
  }
}
