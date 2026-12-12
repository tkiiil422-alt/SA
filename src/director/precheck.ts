/**
 * Director 操作前检查、只读意图守卫、版本证据核验与历史失败防重引擎（方案 V2 第 4.3 节）。
 *
 * 统一覆盖入口：
 * 1. `DirectorToolExecutor.run`（解包分组工具与细粒度直接调用）；
 * 2. `DirectorService.decidePendingAction`（人工批准后复核目标对象、版本漂移、规则变更与证据）；
 * 3. `DirectorService.chat` 直通派单（`/直通`）与自动续做（`triggerAutoFollowup`）。
 */
import type { AdminHost } from '../admin/host.ts'
import { getMemoryPluginStores } from '../memory/plugin.ts'
import type { MemoryRecord, MemoryStore } from '../memory/store.ts'
import type { PluginRegistry } from '../plugins/registry.ts'
import type { ProjectService } from '../projects/service.ts'
import type { DirectorSession, DirectorStore, PendingActionMeta, SessionConstraintRecord } from './store.ts'

const READ_ONLY_CORE_ACTIONS = new Set<string>([
  'discover_capabilities',
  'platform_overview', 'system_status', 'tickets_list', 'ticket_detail', 'ticket_activity',
  'ticket_workspace_files', 'ticket_read_file', 'ticket_receipt', 'ticket_evidences', 'ticket_diagnose',
  'projects_list', 'project_detail', 'project_deliverables', 'usage_summary', 'usage_calls',
  'events_recent', 'secrets_list', 'secret_requests_list', 'ssh_connections_list',
  'feishu_status', 'wechat_status', 'qq_status', 'email_status', 'email_inbox', 'email_message',
  'previews_list', 'councils_list', 'council_detail', 'pentest_overview', 'pentest_engagements',
  'pentest_findings', 'defense_posture', 'pi_versions_status', 'ai_tools_status', 'devenv_status',
  'director_sessions', 'director_pending', 'followup_list', 'settings_inspect', 'models_list',
  'runners_list', 'web_search', 'web_fetch', 'plugins_list', 'mcp_servers_list', 'mcp_discover_tools',
  // host_ops 只读子动作
  'host_inspect', 'host_logs', 'host_files', 'host_read_file', 'podman_ps', 'podman_images',
  'podman_logs', 'service_status', 'host_processes', 'service_list', 'host_net_diag',
  'host_http_probe', 'proxy_status',
])

export interface PrecheckDeps {
  host: AdminHost
  store: DirectorStore
  plugins?: PluginRegistry
  memories?: MemoryStore
  projects?: ProjectService
}

export interface ActionExecutionOutcomeRecord {
  ok: boolean
  output: string
  targetVersion?: string
  constraintVersion: number
  at: number
}

export interface ResolvedActionDescriptor {
  toolName: string
  isReadOnly: boolean
  actionCategory: 'release' | 'git_push' | 'dispatch' | 'exec' | 'other'
  ownerKey?: string
  trustedOwner: boolean
  projectId?: string
  ticketId?: string
  targetVersion?: string
  constraintVersion: number
}

export type PreExecutionDecision =
  | { kind: 'allow'; descriptor: ResolvedActionDescriptor }
  | { kind: 'already_effective'; descriptor: ResolvedActionDescriptor; output: string }
  | { kind: 'advisory'; descriptor: ResolvedActionDescriptor; output: string; memoryId: string }
  | { kind: 'require_confirm'; descriptor: ResolvedActionDescriptor; summary: string; meta: PendingActionMeta }
  | {
      kind: 'block'
      code:
        | 'READ_ONLY_TURN'
        | 'MISSING_PRECONDITION_EVIDENCE'
        | 'STALE_APPROVAL_VERSION_CHANGED'
        | 'DUPLICATE_FAILED_ATTEMPT'
      descriptor: ResolvedActionDescriptor
      message: string
    }

export function resolveMemoryStore(deps: Pick<PrecheckDeps, 'memories' | 'plugins'>): MemoryStore | undefined {
  if (deps.memories) return deps.memories
  const memPlugin = deps.plugins?.get('memory-skills')
  return getMemoryPluginStores(memPlugin)?.memories
}

/** 判定解包后的细粒度动作是否为纯只读查询。 */
export function isReadOnlyUnpackedAction(toolName: string, plugins?: PluginRegistry): boolean {
  if (READ_ONLY_CORE_ACTIONS.has(toolName)) return true
  if (!plugins) return false
  for (const desc of plugins.list()) {
    if (!desc.enabled) continue
    const p = plugins.get(desc.id)
    if (p?.directorQueries && Object.prototype.hasOwnProperty.call(p.directorQueries, toolName)) {
      return true
    }
  }
  return false
}

function extractVersionTokens(text: string): string[] {
  const out: string[] = []
  for (const m of text.matchAll(/\bv(\d+(?:\.\d+)*)\b/gi)) {
    out.push(`v${m[1]}`)
  }
  return out
}

function compareVersionTag(a: string, b: string): number {
  const pa = a.replace(/^v/i, '').split('.').map(n => Number(n) || 0)
  const pb = b.replace(/^v/i, '').split('.').map(n => Number(n) || 0)
  const len = Math.max(pa.length, pb.length)
  for (let i = 0; i < len; i += 1) {
    const da = pa[i] ?? 0
    const db = pb[i] ?? 0
    if (da !== db) return da - db
  }
  return 0
}

function inferActionCategory(
  toolName: string,
  args: Record<string, unknown>,
): ResolvedActionDescriptor['actionCategory'] {
  const lowerTool = toolName.toLowerCase()
  const argText = JSON.stringify(args).toLowerCase()
  if (/(?:release|publish|deploy_prod|rollout)/.test(lowerTool)) {
    return 'release'
  }
  if (
    (lowerTool === 'dispatch_ticket' || lowerTool === 'host_exec' || lowerTool === 'ssh_exec' || lowerTool === 'service_control')
    && /(?:发布|发版|上线|生产部署|deploy\s+prod|release\s+publish)/i.test(argText)
  ) {
    return 'release'
  }
  if (/git\s+push.*(?:\bmain\b|\bmaster\b)/i.test(argText)) {
    return 'git_push'
  }
  if (lowerTool === 'dispatch_ticket' || lowerTool === 'ticket_reply' || lowerTool === 'ticket_retry') {
    return 'dispatch'
  }
  if (lowerTool === 'host_exec' || lowerTool === 'ssh_exec' || lowerTool === 'service_control' || lowerTool === 'podman_action') {
    return 'exec'
  }
  return 'other'
}

function resolveTargetVersion(
  args: Record<string, unknown>,
  ticketId: string | undefined,
  projectId: string | undefined,
  deps: PrecheckDeps,
  memStore: MemoryStore | undefined,
): string | undefined {
  for (const k of ['version', 'targetVersion', 'releaseVersion']) {
    const raw = args[k]
    if (typeof raw === 'string' && raw.trim()) {
      const tok = extractVersionTokens(raw.trim())[0]
      return tok ?? raw.trim()
    }
  }

  if (ticketId) {
    try {
      const detail = deps.host.ticket?.(ticketId) as { title?: string; request?: string; summary?: string } | undefined
      if (detail) {
        const candidates = extractVersionTokens(`${detail.title ?? ''} ${detail.summary ?? ''} ${detail.request ?? ''}`)
        if (candidates.length > 0) {
          return candidates.sort(compareVersionTag).at(-1)
        }
      }
      const listed = deps.host.listTickets?.({ status: 'all', limit: 60, offset: 0 })?.items?.find(t => t.id === ticketId)
      if (listed?.title) {
        const candidates = extractVersionTokens(listed.title)
        if (candidates.length > 0) return candidates.sort(compareVersionTag).at(-1)
      }
    } catch { /* ignore mock host missing methods */ }
  }

  if (memStore && (projectId || ticketId)) {
    const facts = memStore.list({
      ...(projectId ? { projectId } : {}),
      ...(ticketId ? { ticketId } : {}),
      limit: 30,
    }).items
    const allVersions: string[] = []
    for (const f of facts) {
      allVersions.push(...extractVersionTokens(`${f.title} ${f.content} ${f.tags.join(' ')}`))
    }
    if (allVersions.length > 0) {
      return allVersions.sort(compareVersionTag).at(-1)
    }
  }
  return undefined
}

export function resolveActionDescriptor(
  toolName: string,
  args: Record<string, unknown>,
  session: DirectorSession,
  deps: PrecheckDeps,
): ResolvedActionDescriptor {
  const memStore = resolveMemoryStore(deps)
  const isReadOnly = isReadOnlyUnpackedAction(toolName, deps.plugins)
  const actionCategory = isReadOnly ? 'other' : inferActionCategory(toolName, args)

  const argTicket = typeof args.ticketId === 'string' && args.ticketId.trim()
    ? args.ticketId.trim()
    : (typeof args.fromTicketId === 'string' && args.fromTicketId.trim() ? args.fromTicketId.trim() : undefined)
  const ticketId = argTicket || (session.focusTicketId?.trim() || undefined)

  const argProject = typeof args.projectId === 'string' && args.projectId.trim() ? args.projectId.trim() : undefined
  const ticketProject = ticketId ? deps.projects?.ticketProject?.(ticketId)?.id : undefined
  const sessionProject = typeof session.preferences.projectId === 'string' && session.preferences.projectId.trim()
    ? session.preferences.projectId.trim()
    : undefined
  const projectId = argProject ?? ticketProject ?? sessionProject

  const trustedOwner = !session.userId.startsWith('group:') && session.userId !== 'anonymous'
  const ownerKey = trustedOwner ? session.userId : undefined
  const targetVersion = isReadOnly ? undefined : resolveTargetVersion(args, ticketId, projectId, deps, memStore)
  const constraintVersion = memStore
    ? memStore.getScopeVersion({ ownerKey, projectId, ticketId })
    : 0

  return {
    toolName,
    isReadOnly,
    actionCategory,
    ...(ownerKey ? { ownerKey } : {}),
    trustedOwner,
    ...(projectId ? { projectId } : {}),
    ...(ticketId ? { ticketId } : {}),
    ...(targetVersion ? { targetVersion } : {}),
    constraintVersion,
  }
}

function checkVersionedVerificationEvidence(input: {
  requirementLabel: string
  targetKind: 'mobile' | 'general'
  targetVersion?: string
  projectId?: string
  ticketId?: string
  args: Record<string, unknown>
  memStore?: MemoryStore
}): { satisfied: boolean; oldVersionsFound: string[] } {
  const { targetKind, targetVersion, projectId, ticketId, memStore } = input
  const records: MemoryRecord[] = memStore
    ? memStore.list({
        ...(projectId ? { projectId } : {}),
        limit: 60,
      }).items.filter(m =>
        (m.kind === 'fact' || m.kind === 'retro' || m.kind === 'decision')
        && (!ticketId || !m.ticketId || m.ticketId === ticketId),
      )
    : []

  const mobileCue = /(?:手机|移动|iPhone|Android|mobile)/i
  const passCue = /(?:通过|完成|合格|正常|已验证|passed|verified|met|ok)/i
  const failCue = /(?:未通过|失败|缺少|不通过|failed|unmet)/i

  const oldVersionsFound: string[] = []
  for (const rec of records) {
    const blob = `${rec.title} ${rec.content} ${rec.tags.join(' ')} ${rec.evidenceRef ?? ''}`
    if (targetKind === 'mobile' && !mobileCue.test(blob)) continue
    if (!passCue.test(blob) || failCue.test(blob)) continue

    const versionsInRec = extractVersionTokens(blob)
    if (!targetVersion) {
      return { satisfied: true, oldVersionsFound: [] }
    }
    if (versionsInRec.some(v => v.toLowerCase() === targetVersion.toLowerCase())) {
      return { satisfied: true, oldVersionsFound: [] }
    }
    for (const oldV of versionsInRec) {
      if (!oldVersionsFound.includes(oldV)) oldVersionsFound.push(oldV)
    }
  }

  return { satisfied: false, oldVersionsFound }
}

function extractSuggestedParamKeys(text: string): string[] {
  const keys: string[] = []
  for (const m of text.matchAll(/\b([a-zA-Z][a-zA-Z0-9_]{2,})\s*[:=]\s*(?:true|false|\d+|['"][^'"]+['"])/g)) {
    if (m[1]) keys.push(m[1])
  }
  return keys
}

function stableArgsSignature(args: Record<string, unknown>): string {
  const keys = Object.keys(args).sort()
  const sorted: Record<string, unknown> = {}
  for (const k of keys) sorted[k] = args[k]
  return JSON.stringify(sorted)
}

/**
 * 有状态的会话级操作前检查器（维护单会话内的普通避坑单次提醒状态与相同失败/已生效回执记录）。
 */
export class DirectorActionPrechecker {
  private readonly surfacedAdvisories = new Set<string>()
  private readonly executionHistory = new Map<string, ActionExecutionOutcomeRecord>()

  makeAttemptKey(sessionId: string, toolName: string, args: Record<string, unknown>, targetVersion?: string): string {
    return `${sessionId}::${toolName}::${targetVersion ?? ''}::${stableArgsSignature(args)}`
  }

  recordOutcome(
    sessionId: string,
    toolName: string,
    args: Record<string, unknown>,
    descriptor: ResolvedActionDescriptor,
    ok: boolean,
    output: string,
  ): void {
    if (descriptor.isReadOnly) return
    // 记忆/技能自身的元数据更新不阻塞同参数后续更新
    if (toolName.startsWith('memory_') || toolName.startsWith('skill_')) return
    const key = this.makeAttemptKey(sessionId, toolName, args, descriptor.targetVersion)
    this.executionHistory.set(key, {
      ok,
      output,
      ...(descriptor.targetVersion ? { targetVersion: descriptor.targetVersion } : {}),
      constraintVersion: descriptor.constraintVersion,
      at: Date.now(),
    })
  }

  evaluate(input: {
    toolName: string
    args: Record<string, unknown>
    session: DirectorSession
    deps: PrecheckDeps
    readOnly?: boolean
    quotedOrHypothetical?: boolean
    bypassConfirm?: boolean
    approvedMeta?: PendingActionMeta
  }): PreExecutionDecision {
    const { toolName, args, session, deps } = input
    const descriptor = resolveActionDescriptor(toolName, args, session, deps)

    if (descriptor.isReadOnly) {
      return { kind: 'allow', descriptor }
    }

    // 1. 只读查询或引用/假设语句强拦截：任何写操作/派单/发布调用数必须严格为 0
    if (input.readOnly || input.quotedOrHypothetical) {
      return {
        kind: 'block',
        code: 'READ_ONLY_TURN',
        descriptor,
        message: `当前请求为只读检查或引用文本分析，执行层已拦截写/执行动作「${toolName}」。请仅使用只读查询结果回答用户。`,
      }
    }

    // 2. 批准后执行（decidePendingAction）：核对批准时锁定的目标对象与版本是否已发生漂移
    if (input.bypassConfirm && input.approvedMeta) {
      if (
        input.approvedMeta.targetVersion
        && descriptor.targetVersion
        && input.approvedMeta.targetVersion.toLowerCase() !== descriptor.targetVersion.toLowerCase()
      ) {
        return {
          kind: 'block',
          code: 'STALE_APPROVAL_VERSION_CHANGED',
          descriptor,
          message: `目标版本已从确认时的 ${input.approvedMeta.targetVersion} 变更为 ${descriptor.targetVersion}，旧确认不能沿用。请核验 ${descriptor.targetVersion} 的前置验证证据后重新发起确认。`,
        }
      }
    }

    const memStore = resolveMemoryStore(deps)
    const mandatoryMemories = memStore
      ? memStore.list({
          ...(descriptor.ownerKey ? { ownerKey: descriptor.ownerKey } : {}),
          trustedOwner: descriptor.trustedOwner,
          ...(descriptor.projectId ? { projectId: descriptor.projectId } : {}),
          ...(descriptor.ticketId ? { ticketId: descriptor.ticketId } : {}),
          effect: 'mandatory',
          enforceVisibility: true,
          limit: 30,
        }).items
      : []

    const sessionConstraints: SessionConstraintRecord[] = deps.store.listSessionConstraints(session.id, {
      ...(descriptor.projectId ? { projectId: descriptor.projectId } : {}),
      ...(descriptor.ticketId ? { ticketId: descriptor.ticketId } : {}),
    })

    // 3. 核验强制前置验证证据（例如商城发布前必须完成当前版本的手机端验证）
    if (descriptor.actionCategory === 'release') {
      const mobileRule = mandatoryMemories.find(m =>
        m.ruleKey === 'release.precheck.mobile'
        || m.actionTarget?.target === 'mobile'
        || (/(?:发版|发布|上线)/.test(`${m.title} ${m.content}`) && /(?:手机|移动|mobile)/i.test(`${m.title} ${m.content}`)),
      ) ?? sessionConstraints.find(c =>
        c.ruleKey === 'release.precheck.mobile'
        || (/(?:发版|发布|上线)/.test(c.content) && /(?:手机|移动|mobile)/i.test(c.content)),
      )

      if (mobileRule) {
        const evCheck = checkVersionedVerificationEvidence({
          requirementLabel: '手机端验证',
          targetKind: 'mobile',
          ...(descriptor.targetVersion ? { targetVersion: descriptor.targetVersion } : {}),
          ...(descriptor.projectId ? { projectId: descriptor.projectId } : {}),
          ...(descriptor.ticketId ? { ticketId: descriptor.ticketId } : {}),
          args,
          ...(memStore ? { memStore } : {}),
        })
        if (!evCheck.satisfied) {
          const oldHint = evCheck.oldVersionsFound.length > 0
            ? `（仅查到历史版本 ${evCheck.oldVersionsFound.join('/')} 的验证记录，旧版本证据不能用于 ${descriptor.targetVersion ?? '当前版本'}）`
            : ''
          return {
            kind: 'block',
            code: 'MISSING_PRECONDITION_EVIDENCE',
            descriptor,
            message: `前置强制条件未满足：缺少 ${descriptor.targetVersion ?? '当前版本'} 的手机端验证通过证据${oldHint}，操作「${toolName}」未执行。`,
          }
        }
      }
    }

    if (descriptor.actionCategory === 'git_push') {
      const branchRule = mandatoryMemories.find(m =>
        m.ruleKey === 'git.protect_main_branch'
        || /(?:禁止|不要|严禁).*(?:main|master|主分支)/i.test(`${m.title} ${m.content}`),
      )
      if (branchRule) {
        return {
          kind: 'block',
          code: 'MISSING_PRECONDITION_EVIDENCE',
          descriptor,
          message: `命中强制分支保护限制（${branchRule.title}），已阻止直接推送主分支。`,
        }
      }
    }

    // 4. 核验明确的用户确认约束（即使全局 systemAutonomy 为 full，命中用户或会话级强制确认规则仍须经当次确认）
    if (!input.bypassConfirm && descriptor.actionCategory === 'release') {
      const confirmRule = mandatoryMemories.find(m =>
        m.ruleKey === 'release.require_confirm'
        || /(?:未经确认|别自动|不要自动|禁止自动).*(?:发版|发布|上线|部署)/.test(`${m.title} ${m.content}`),
      )
      const confirmConstraint = sessionConstraints.find(c =>
        c.ruleKey === 'release.require_confirm'
        || /(?:等我确认|只预览|未经确认).*(?:发版|发布|上线|部署)/.test(c.content),
      )
      if (confirmRule || confirmConstraint) {
        const ruleNote = confirmRule ? confirmRule.title : confirmConstraint!.content
        return {
          kind: 'require_confirm',
          descriptor,
          summary: `执行发布操作 ${toolName}${descriptor.targetVersion ? ` (${descriptor.targetVersion})` : ''} [受限于：${ruleNote.slice(0, 60)}]`,
          meta: {
            ...(descriptor.projectId ? { projectId: descriptor.projectId } : {}),
            ...(descriptor.ticketId ? { ticketId: descriptor.ticketId } : {}),
            ...(descriptor.targetVersion ? { targetVersion: descriptor.targetVersion } : {}),
            constraintVersion: descriptor.constraintVersion,
          },
        }
      }
    }

    // 5. 相同参数与版本已成功回执幂等直返 / 相同错误未变参数防盲目重复执行
    if (!toolName.startsWith('memory_') && !toolName.startsWith('skill_')) {
      const attemptKey = this.makeAttemptKey(session.id, toolName, args, descriptor.targetVersion)
      const prior = this.executionHistory.get(attemptKey)
      if (prior) {
        if (prior.ok && /"receiptId"|"publishedVersion"|"alreadyEffective"/.test(prior.output)) {
          return {
            kind: 'already_effective',
            descriptor,
            output: JSON.stringify({
              ok: true,
              alreadyEffective: true,
              message: `核实此前相同操作「${toolName}」在当前参数与版本下已成功生效，直接返回已确认回执，无需重复执行。`,
              priorResult: (() => {
                try { return JSON.parse(prior.output) } catch { return prior.output }
              })(),
            }, null, 2),
          }
        }
        if (!prior.ok && !input.bypassConfirm && prior.constraintVersion === descriptor.constraintVersion) {
          const matchingSolution = this.findMatchingPitfall(toolName, args, descriptor, memStore, prior.output)
          return {
            kind: 'block',
            code: 'DUPLICATE_FAILED_ATTEMPT',
            descriptor,
            message: `拦截重复无效重试：动作「${toolName}」在完全相同的参数、目标版本与证据状态下此前已执行失败（${prior.output.slice(0, 140)}）${matchingSolution ? `。已知有效解法：${matchingSolution.content}` : '。请先调整参数或补充前置条件后再试'}`,
          }
        }
      }

      // 6. 普通历史失败/避坑经验命中：需要调整参数时首次先返回精简建议（原动作尚未执行），同动作+版本仅提示一次
      const advisoryHit = this.findMatchingPitfall(toolName, args, descriptor, memStore)
      if (advisoryHit) {
        const suggestedKeys = extractSuggestedParamKeys(advisoryHit.content)
        const alreadyAdjusted = suggestedKeys.length > 0 && suggestedKeys.every(k => Boolean(args[k]))
        const advisoryKey = `${session.id}::${toolName}::${descriptor.projectId ?? ''}::${descriptor.targetVersion ?? ''}::${advisoryHit.id}`
        if (!alreadyAdjusted && !this.surfacedAdvisories.has(advisoryKey)) {
          this.surfacedAdvisories.add(advisoryKey)
          return {
            kind: 'advisory',
            descriptor,
            memoryId: advisoryHit.id,
            output: JSON.stringify({
              ok: false,
              advisoryOnly: true,
              executed: false,
              memoryId: advisoryHit.id,
              title: advisoryHit.title,
              suggestion: advisoryHit.content,
              ...(advisoryHit.evidenceRef ? { evidenceRef: advisoryHit.evidenceRef } : {}),
              instruction: '执行前检查命中高度相关的历史失败经验，原操作尚未执行。请参考上述已验证做法调整参数后调用。',
            }, null, 2),
          }
        }
      }
    }

    return { kind: 'allow', descriptor }
  }

  findMatchingPitfall(
    toolName: string,
    _args: Record<string, unknown>,
    descriptor: ResolvedActionDescriptor,
    memStore: MemoryStore | undefined,
    errorOutput?: string,
  ): MemoryRecord | undefined {
    if (!memStore) return undefined
    const candidates = memStore.list({
      ...(descriptor.ownerKey ? { ownerKey: descriptor.ownerKey } : {}),
      trustedOwner: descriptor.trustedOwner,
      ...(descriptor.projectId ? { projectId: descriptor.projectId } : {}),
      ...(descriptor.ticketId ? { ticketId: descriptor.ticketId } : {}),
      enforceVisibility: true,
      limit: 50,
    }).items.filter(m =>
      m.effect !== 'mandatory'
      && (m.kind === 'pitfall' || (m.kind === 'retro' && m.ticketOutcome === 'failed')),
    )

    const toolLower = toolName.toLowerCase()
    const errLower = (errorOutput ?? '').toLowerCase()

    for (const cand of candidates) {
      const targetAct = cand.actionTarget?.action?.toLowerCase()
      const targetErr = cand.actionTarget?.errorCode?.toLowerCase()
      const blobLower = `${cand.title} ${cand.content}`.toLowerCase()
      const actionMatched = (targetAct && (targetAct === toolLower || toolLower.includes(targetAct)))
        || blobLower.includes(toolLower)
      const errorMatched = Boolean(errLower && targetErr && errLower.includes(targetErr))
      if (actionMatched || errorMatched) {
        return cand
      }
    }
    return undefined
  }
}