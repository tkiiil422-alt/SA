/**
 * 自然语言策略规则编译器与确定性规则表（NL Policy Compiler + PolicyRuleStore）：
 * - 将主人自然语言安全策略（如「允许在项目 demo 里执行 git/npm 命令，但禁止向外部域名 POST」）编译为确定性规则表；
 * - 强制安全底线：任何规则不可绕过高危不可记忆黑名单（密钥删除/系统配置/rm -rf 等）；
 * - 裁决优先级：显式 `deny` 永远优先于 `allow`，其次按规则 `priority` 降序匹配。
 */
import { randomBytes } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { deriveApprovalScope } from '../director/approval-grants.ts'

export type PolicyEffect = 'allow' | 'deny' | 'confirm'

export interface PolicyRuleRecord {
  id: string
  name: string
  sourceText: string
  effect: PolicyEffect
  toolPattern: string
  projectScope?: string | null
  domainScope?: string | null
  commandPrefix?: string | null
  priority: number
  enabled: boolean
  hitCount: number
  lastHitAt?: string | null
  createdAt: string
  revokedAt?: string | null
}

export interface CompiledPolicyDraft {
  ok: boolean
  rejectedReason?: string
  name: string
  sourceText: string
  effect: PolicyEffect
  toolPattern: string
  projectScope: string | null
  domainScope: string | null
  commandPrefix: string | null
  priority: number
  explanation: string
}

export interface PolicyEvalResult {
  decision: 'allow' | 'deny' | 'confirm' | 'no_match'
  matchedRule?: PolicyRuleRecord
  reason: string
}

const FORBIDDEN_AUTO_ALLOW_RE = /(?:secret_manage|secret_request|project_delete|ticket_delete|settings_update|rm\s+-rf|sudo\b|mkfs|dd\s+if=|所有高危|全部危险|删除密钥|修改密码|绕过所有安全)/i

/** 将中文/英文自然语言策略编译为确定性安全策略规则（含安全底线审查）。 */
export function compileNaturalLanguagePolicy(rawText: string): CompiledPolicyDraft {
  const text = rawText.trim()
  if (!text) {
    return {
      ok: false,
      rejectedReason: '策略描述不能为空',
      name: '',
      sourceText: '',
      effect: 'confirm',
      toolPattern: '*',
      projectScope: null,
      domainScope: null,
      commandPrefix: null,
      priority: 50,
      explanation: '请输入自然语言策略描述。',
    }
  }

  const isDeny = /(?:禁止|严禁|拒绝|阻止|拦截|不允许|不得|never|deny|block|forbid)/i.test(text)
  const isConfirm = /(?:每次确认|人工确认|需要审批|二次确认|confirm|ask)/i.test(text)
  const isAllow = !isDeny && !isConfirm && /(?:允许|放行|自动放行|免确认|始终允许|always allow|allow)/i.test(text)
  const effect: PolicyEffect = isDeny ? 'deny' : isAllow ? 'allow' : 'confirm'

  // 若一句话同时含「允许...但禁止...」复合句，仅针对后半句禁止子句提取范围，避免把 deny 错绑到 allow 目标
  let scopeSource = text
  if (isDeny && /(?:但|但是|不过|并且|且)\s*(?:禁止|严禁|拒绝|阻止|拦截|不允许|不得)/i.test(text)) {
    const splitMatch = /(?:但|但是|不过|并且|且)\s*((?:禁止|严禁|拒绝|阻止|拦截|不允许|不得)[\s\S]*)$/i.exec(text)
    if (splitMatch?.[1]) scopeSource = splitMatch[1]
  }

  if (effect === 'allow' && FORBIDDEN_AUTO_ALLOW_RE.test(text)) {
    return {
      ok: false,
      rejectedReason: '安全红线拦截：禁止将涉密、删除项目/工单、修改系统设置或破坏性命令（如 rm -rf / sudo）编译为自动放行规则。',
      name: '被拒绝的危险策略',
      sourceText: text,
      effect: 'deny',
      toolPattern: '*',
      projectScope: null,
      domainScope: null,
      commandPrefix: null,
      priority: 100,
      explanation: '触碰平台不可绕过的安全红线，已自动拒绝编译。',
    }
  }

  // 解析项目范围
  const projMatch = /(?:项目|仓库|project)\s*[「『"']?([a-zA-Z0-9_.-]{2,48})[」』"']?/i.exec(scopeSource)
  const projectScope = projMatch?.[1] ?? null

  // 解析域名范围（支持多级子域名与通配符前缀）
  const domainMatch = /(?:域名|站点|网站|domain|host)\s*[「『"']?(?:https?:\/\/)?([a-zA-Z0-9*.-]+\.[a-zA-Z]{2,})[」』"']?/i.exec(scopeSource)
    || /\b((?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:com|org|net|io|dev|cn|ai|app|gov|edu|co|cloud|me|info|biz|example|local))\b/i.exec(scopeSource)
  const domainScope = domainMatch?.[1]?.toLowerCase() ?? null

  // 解析命令前缀
  const cmdMatch = /(?:命令|指令|command)\s*[「『"']?([a-zA-Z0-9._-]+(?:\s+[a-zA-Z0-9._-]+)?)[」』"']?/i.exec(scopeSource)
    || /\b(git(?:\s+(?:status|diff|log|push|pull|commit|checkout|branch|fetch))?|npm(?:\s+(?:test|run|install|ci|build))?|pnpm(?:\s+(?:test|run|install|build))?|yarn|pytest|vitest|cargo|go|docker|podman|kubectl|ls|cat|df|ps|curl)\b/i.exec(scopeSource)
  const commandPrefix = cmdMatch?.[1]?.trim() ?? null

  // 解析工具匹配模式
  let toolPattern = '*'
  if (commandPrefix || /(?:宿主机命令|shell|终端命令|host_exec)/i.test(scopeSource)) {
    toolPattern = 'host_exec'
  } else if (/ssh/i.test(scopeSource)) {
    toolPattern = 'ssh_exec'
  } else if (/(?:mcp)/i.test(scopeSource)) {
    toolPattern = 'mcp_call_tool'
  } else if (/(?:连接器|oauth|connector|api|http|post|外发)/i.test(scopeSource)) {
    toolPattern = domainScope ? 'connector_call|host_http_probe' : 'connector_call'
  } else if (/(?:工单|派单|dispatch)/i.test(scopeSource)) {
    toolPattern = 'dispatch_ticket'
  } else if (/(?:浏览器|browser|网页)/i.test(scopeSource)) {
    toolPattern = 'browser_*'
  } else if (/(?:桌面|desktop|gui)/i.test(scopeSource)) {
    toolPattern = 'desktop_action'
  }

  const priority = effect === 'deny' ? 100 : effect === 'confirm' ? 70 : 50
  const scopeDesc = [
    `工具=${toolPattern}`,
    projectScope ? `项目=${projectScope}` : '',
    domainScope ? `域名=${domainScope}` : '',
    commandPrefix ? `命令前缀=${commandPrefix}` : '',
  ].filter(Boolean).join(' · ')

  const effectLabel = effect === 'deny' ? '强制拦截（Deny）' : effect === 'allow' ? '按范围自动放行（Allow）' : '强制人工确认（Confirm）'
  return {
    ok: true,
    name: `${effectLabel.split('（')[0]}：${text.slice(0, 32)}`,
    sourceText: text,
    effect,
    toolPattern,
    projectScope,
    domainScope,
    commandPrefix,
    priority,
    explanation: `当命中 [${scopeDesc}] 时执行「${effectLabel}」（优先级 ${priority}）。`,
  }
}

function wildcardMatch(pattern: string, value: string): boolean {
  const patterns = pattern.split('|').map(p => p.trim()).filter(Boolean)
  for (const p of patterns) {
    if (p === '*' || p === value) return true
    if (p.endsWith('*') && value.startsWith(p.slice(0, -1))) return true
    if (p.startsWith('*.') && (value === p.slice(2) || value.endsWith(p.slice(1)))) return true
  }
  return false
}

const SHELL_CHAIN_RE = /[;&|`$<>()\n\r]/

/** 项目范围精确边界匹配：完全相等或匹配完整路径末段，防止 demo 误匹配 demo-prod。 */
function projectScopeMatches(projectVal: string, scope: string): boolean {
  const p = projectVal.trim().toLowerCase()
  const s = scope.trim().toLowerCase()
  if (!p || !s) return false
  if (p === s) return true
  const segments = p.split(/[\\/]+/).filter(Boolean)
  return segments.includes(s)
}

/** 命令前缀词边界匹配：防止 git 误匹配 git-evil；复合链式命令将在评估阶段对 allow 强制退回 confirm。 */
function matchesCommandHead(cmd: string, pre: string): boolean {
  if (cmd === pre) return true
  if (!cmd.startsWith(pre)) return false
  const next = cmd[pre.length] ?? ''
  return /[\s;&|<>()]/.test(next)
}

function commandPrefixMatches(commandVal: string, prefix: string, effect: PolicyEffect): boolean {
  const cmd = commandVal.trim().toLowerCase()
  const pre = prefix.trim().toLowerCase()
  if (!cmd || !pre) return false
  const startsWithBoundary = matchesCommandHead(cmd, pre)
  if (effect === 'allow') {
    return startsWithBoundary
  }
  // deny / confirm 同时拦截复合管道子命令中出现的目标命令前缀
  if (startsWithBoundary) return true
  const subCmds = cmd.split(/(?:&&|\|\||[;|\n])/).map(s => s.trim())
  return subCmds.some(sub => matchesCommandHead(sub, pre))
}

export class PolicyRuleStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS approval_policy_rules (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        source_text TEXT NOT NULL DEFAULT '',
        effect TEXT NOT NULL,
        tool_pattern TEXT NOT NULL,
        project_scope TEXT,
        domain_scope TEXT,
        command_prefix TEXT,
        priority INTEGER NOT NULL DEFAULT 50,
        enabled INTEGER NOT NULL DEFAULT 1,
        hit_count INTEGER NOT NULL DEFAULT 0,
        last_hit_at TEXT,
        created_at TEXT NOT NULL,
        revoked_at TEXT
      );
    `)
  }

  create(input: {
    name: string
    sourceText?: string
    effect: PolicyEffect
    toolPattern: string
    projectScope?: string | null
    domainScope?: string | null
    commandPrefix?: string | null
    priority?: number
    enabled?: boolean
  }): PolicyRuleRecord {
    const id = `pol_${randomBytes(5).toString('hex')}`
    const nowIso = this.now().toISOString()
    const priority = Math.max(1, Math.min(200, Math.floor(input.priority ?? (input.effect === 'deny' ? 100 : 50))))
    this.db.prepare(`
      INSERT INTO approval_policy_rules (
        id, name, source_text, effect, tool_pattern, project_scope, domain_scope, command_prefix,
        priority, enabled, hit_count, last_hit_at, created_at, revoked_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, NULL)
    `).run(
      id,
      input.name.trim().slice(0, 120),
      (input.sourceText ?? '').trim().slice(0, 500),
      input.effect,
      input.toolPattern.trim() || '*',
      input.projectScope?.trim() || null,
      input.domainScope?.trim().toLowerCase() || null,
      input.commandPrefix?.trim() || null,
      priority,
      input.enabled === false ? 0 : 1,
      nowIso,
    )
    return this.get(id)!
  }

  get(id: string): PolicyRuleRecord | undefined {
    const row = this.db.prepare('SELECT * FROM approval_policy_rules WHERE id = ?').get(id.trim()) as Record<string, unknown> | undefined
    return row ? this.rowToRecord(row) : undefined
  }

  list(opts?: { includeRevoked?: boolean }): PolicyRuleRecord[] {
    const where = opts?.includeRevoked ? '' : 'WHERE revoked_at IS NULL'
    const rows = this.db.prepare(`SELECT * FROM approval_policy_rules ${where} ORDER BY priority DESC, created_at DESC LIMIT 200`).all() as Record<string, unknown>[]
    return rows.map(r => this.rowToRecord(r))
  }

  setEnabled(id: string, enabled: boolean): PolicyRuleRecord | undefined {
    this.db.prepare('UPDATE approval_policy_rules SET enabled = ? WHERE id = ? AND revoked_at IS NULL').run(enabled ? 1 : 0, id.trim())
    return this.get(id)
  }

  revoke(id: string): boolean {
    const info = this.db.prepare('UPDATE approval_policy_rules SET revoked_at = ?, enabled = 0 WHERE id = ? AND revoked_at IS NULL')
      .run(this.now().toISOString(), id.trim())
    return (info.changes ?? 0) > 0
  }

  /** 确定性规则表评估：显式 deny 恒优于 allow；不可记忆高危动作恒禁止被 allow 规则绕过。 */
  evaluate(toolName: string, args: Record<string, unknown>, ctx?: { projectId?: string; dryRun?: boolean }): PolicyEvalResult {
    const activeRules = this.list().filter(r => r.enabled)
    const projectVal = String(args.projectId ?? args.customDir ?? ctx?.projectId ?? '').trim()
    const commandVal = String(args.command ?? args.cmd ?? '').trim()
    let domainVal = String(args.domain ?? args.host ?? '').trim().toLowerCase()
    if (!domainVal && typeof args.url === 'string') {
      try { domainVal = new URL(args.url).hostname.toLowerCase() } catch { domainVal = '' }
    }

    const matched: PolicyRuleRecord[] = []
    for (const rule of activeRules) {
      if (!wildcardMatch(rule.toolPattern, toolName)) continue
      if (rule.projectScope && !projectScopeMatches(projectVal, rule.projectScope)) continue
      if (rule.domainScope && (!domainVal || !wildcardMatch(rule.domainScope, domainVal))) continue
      if (rule.commandPrefix && !commandPrefixMatches(commandVal, rule.commandPrefix, rule.effect)) continue
      matched.push(rule)
    }

    if (matched.length === 0) {
      return { decision: 'no_match', reason: '未命中自定义策略规则，按默认安全等级处理。' }
    }

    // 1. Deny 规则绝对优先
    const denyRule = matched.find(r => r.effect === 'deny')
    if (denyRule) {
      this.recordHit(denyRule.id, ctx?.dryRun)
      return { decision: 'deny', matchedRule: denyRule, reason: `被策略规则「${denyRule.name}」拦截。` }
    }

    // 2. Confirm 规则优先于 Allow
    const confirmRule = matched.find(r => r.effect === 'confirm')
    if (confirmRule) {
      this.recordHit(confirmRule.id, ctx?.dryRun)
      return { decision: 'confirm', matchedRule: confirmRule, reason: `策略规则「${confirmRule.name}」要求人工确认。` }
    }

    // 3. Allow 规则仍受命令串联护栏与不可记忆安全红线兜底保护
    const allowRule = matched[0]!
    if (commandVal && SHELL_CHAIN_RE.test(commandVal)) {
      return {
        decision: 'confirm',
        matchedRule: allowRule,
        reason: `尽管命令前缀命中「${allowRule.name}」，但检测到复合命令串联/管道/重定向符，拒绝自动放行，仍须人工确认。`,
      }
    }
    const scopeCheck = deriveApprovalScope(toolName, args)
    if (!scopeCheck.rememberable) {
      return {
        decision: 'confirm',
        matchedRule: allowRule,
        reason: `尽管命中放行规则「${allowRule.name}」，但触发平台安全红线（${scopeCheck.reason}），仍须人工确认。`,
      }
    }
    this.recordHit(allowRule.id, ctx?.dryRun)
    return { decision: 'allow', matchedRule: allowRule, reason: `命中策略规则「${allowRule.name}」，自动放行。` }
  }

  private recordHit(id: string, dryRun?: boolean): void {
    if (dryRun) return
    this.db.prepare('UPDATE approval_policy_rules SET hit_count = hit_count + 1, last_hit_at = ? WHERE id = ?')
      .run(this.now().toISOString(), id)
  }

  private rowToRecord(row: Record<string, unknown>): PolicyRuleRecord {
    return {
      id: String(row.id),
      name: String(row.name),
      sourceText: String(row.source_text ?? ''),
      effect: String(row.effect) as PolicyEffect,
      toolPattern: String(row.tool_pattern),
      projectScope: row.project_scope ? String(row.project_scope) : null,
      domainScope: row.domain_scope ? String(row.domain_scope) : null,
      commandPrefix: row.command_prefix ? String(row.command_prefix) : null,
      priority: Number(row.priority ?? 50),
      enabled: Number(row.enabled) === 1,
      hitCount: Number(row.hit_count ?? 0),
      lastHitAt: row.last_hit_at ? String(row.last_hit_at) : null,
      createdAt: String(row.created_at),
      revokedAt: row.revoked_at ? String(row.revoked_at) : null,
    }
  }
}
