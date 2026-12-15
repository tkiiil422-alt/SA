/**
 * 单机多执行器统一工单 `Executor` 适配器（MultiRunnerExecutor · SuperAgent 3.0）。
 *
 * 将 `RegisteredScriptRunner`（0 Token 确定性脚本）、`ClaudeCodeRunner`、`CodexRunner`、`OpenCodeRunner`
 * 完整接入核心 `Engine` 的工单生命周期（`start` / `deliver` / `stop` / `resume`），实现：
 * - 持久化外部引擎会话/线程 ID（`external_session_id`）、模型、工作目录与运行状态；
 * - 实时流式事件桥接至 `ActivityLog`（thinking/text delta、工具输出、终端流、diff、精确用量）并写账 `Ledger`；
 * - 完整处理运行中追加追问（`deliver`）、实时改向（`steer`）、队列排队（`follow_up`）、引擎热交接（`handoff`）
 *   以及目标门禁（`GoalService.gate` 的 `pass` / `replace` / `reply` 多轮续跑回环）。
 */
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { Assignment, EngineForExecutor, Executor, Ticket, Trigger, WorkerReport } from '../core/index.ts'
import type { SyncToolId, ThinkingLevel, ToolProviderMode, ToolProxyPreferredStrategy } from '../shared/api-types.ts'
import { validateCustomDir } from '../shared/path-guard.ts'
import { listTicketUploadedAttachments } from '../admin/workbench-attachments.ts'
import { discoverWebPreview } from '../admin/preview.ts'
import { buildHostRunnerEnvPrompt } from '../projects/agents-md.ts'
import { buildBaseUrlGatewayEnv } from '../tools/proxy-probe.ts'
import { normalizeSyncToolId } from '../tools/sync-service.ts'
import { stripGatewayEnv } from './adapters.ts'
import { formatDurationZh, normalizePermissionMode } from './cli-compat.ts'
import { buildSharedHostDevEnv, inspectSharedEnv } from './dev-env.ts'
import type { RunnerPermissionMode, RunnerRegistry, RunnerStreamEvent } from './runner.ts'
import type { Ledger } from '../ledger/ledger.ts'
import type { EventLog } from '../ledger/events.ts'
import type { ActivityLog } from './activity.ts'
import type { GoalService } from '../goal/service.ts'

export type TicketRunnerStatus = 'idle' | 'running' | 'completed' | 'failed' | 'cancelled'

const TICKET_WRAPPER_PATTERNS: readonly RegExp[] = [
  /^This ticket ended earlier \([^)]*\)\. A person reopened it[\s\S]*?\n\nInstruction:\s*([\s\S]+)$/,
  /^A person switched the model for this ticket[\s\S]*?\n\nInstruction:\s*([\s\S]+)$/,
  /^Your last turn stopped \([^)]*\)\. A person sent a new instruction[\s\S]*?\n\nInstruction:\s*([\s\S]+)$/,
  /^A person sent a new instruction on this ticket:\s*([\s\S]+)$/,
]

/**
 * 剥离核心引擎在重开、换模、续跑或追问时注入的英文系统前置包装，仅保留用户真实指令文本。
 * 供 `activity.recordUser` 记录纯净对话气泡使用，不影响发往底层 AI 引擎的完整提示词。
 */
export function stripTicketInstructionWrapper(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  for (const re of TICKET_WRAPPER_PATTERNS) {
    const match = re.exec(trimmed)
    if (match?.[1]) return match[1].trim()
  }
  return trimmed
}

const FAKE_SUCCESS_STDERR_RE = /(?:api\s*error|authentication[_\s]*error|invalid\s+api\s*key|please\s+run\s+\/login|not\s+logged\s+in|credit\s+balance|quota|rate\s*limit|permission[_\s]*error|unauthorized|forbidden|econnrefused|enotfound|etimedout|timed?\s*out|enoent|fatal|traceback|unhandled|exception|\b(?:401|403|429|500|502|503|504)\b)/i
const FAKE_SUCCESS_STDOUT_RE = /(?:^(?:api\s*error\s*[:：]\s*(?:4\d\d|5\d\d)|error\s*[:：]\s*(?:econnrefused|enotfound|etimedout|fetch\s+failed|401|403|429|50[0234])|execution\s+error\s*[:：]|fatal\s+error\s*[:：]|⚠\s*failed\s+to\s+construct\s+executor)|invalid\s+api\s*key|please\s+run\s+\/login|not\s+logged\s+in|credit\s+balance\s+is\s+too\s+low|you['’]ve\s+hit\s+your\s+limit|overloaded_error|authentication_error|your\s+message\s+(?:came\s+through|appears\s+to\s+be|is)\s+empty|^(?:(?:hi|hey|hello)[!.,\s]*)?(?:how\s+(?:can|may)\s+i\s+(?:help|assist)\s+you(?:\s+today)?|what\s+can\s+i\s+help\s+you\s+with(?:\s+today)?)[!?.]*$|^(?:抱歉|对不起|很抱歉|sorry)[^\n]{0,40}(?:没有权限|无权限|无法执行|未登录|尚未登录|缺少.{0,16}(?:api|密钥|key|token|权限)|无法完成该任务))/i

/**
 * 兜底识别 CLI 以退出码 0 结束、但实际未执行任务或仅吐出 API/鉴权/网关报错的「假成功」结果。
 * 为避免误杀正常完工汇报：只要本轮有实际工具调用或文件产物，仅在 stdout 为空且 stderr 明确报错时才拦截。
 */
export function detectFakeSuccessOutcome(input: {
  ok: boolean
  stdout: string
  stderr: string
  artifacts: readonly string[]
  hadSubstantiveTools: boolean
}): string | undefined {
  if (!input.ok) return undefined
  const out = (input.stdout || '').trim()
  const err = (input.stderr || '').trim()
  const hasArtifacts = input.artifacts.length > 0

  if (!out && !hasArtifacts && err && FAKE_SUCCESS_STDERR_RE.test(err)) {
    return `进程虽返回退出码 0，但无任何正文产出且 stderr 报错：${err.slice(0, 200)}`
  }
  if (!input.hadSubstantiveTools && !hasArtifacts && out.length > 0 && out.length <= 420 && FAKE_SUCCESS_STDOUT_RE.test(out)) {
    return `进程虽返回退出码 0，但未执行任何工具且输出命中异常/拒绝特征：${out.slice(0, 200)}`
  }
  return undefined
}

export interface TicketRunnerSelection {
  runnerId: string
  scriptId?: string
  scriptParams?: Record<string, unknown>
  model?: string
  thinkingLevel?: ThinkingLevel
  customDir?: string
  permissionMode?: RunnerPermissionMode
  reviewMode?: boolean
  resumeSessionId?: string
  forkSession?: boolean
  /** 工作台新建对话时预上传暂存的附件 stageId 列表。 */
  attachmentStageIds?: string[]
}

export interface TicketRunnerMeta {
  triggerId: string
  ticketId?: string
  runnerId: string
  scriptId?: string
  scriptParams?: Record<string, unknown>
  externalSessionId?: string
  model?: string
  thinkingLevel?: ThinkingLevel
  permissionMode?: RunnerPermissionMode
  status: TicketRunnerStatus
  cwd?: string
  customDir?: string
  updatedAt?: string
}

export interface ToolProviderRuntimeConfig {
  mode: ToolProviderMode
  providerId?: string
  model?: string
  preferredStrategy?: ToolProxyPreferredStrategy
  /** 当策略为 `local_mitm_proxy` 时提供的受控代理与局部 CA 环境变量。 */
  proxyEnv?: Record<string, string>
  /** 本地网关地址（如 `http://127.0.0.1:18082`），用于 `env_baseurl_gateway` 回退。 */
  gatewayBaseUrl?: string
}

export interface MultiRunnerExecutorDeps {
  db: DatabaseSync
  engine: () => EngineForExecutor
  runners: RunnerRegistry
  ledger: Ledger
  events: EventLog
  activity?: ActivityLog
  goals?: () => (Pick<GoalService, 'gate' | 'recordEvidence'> & Partial<Pick<GoalService, 'beginEvidenceAttempt'>>) | undefined
  afterCommit?: (fn: () => void) => void
  stateDir?: string
  workspaceRoot: string
  prepareProject?: (ticketId: string, triggerIds: readonly string[]) => Promise<{ directTree?: string; worktreeGitDir?: string; warning?: string } | unknown>
  getTrigger?: (triggerId: string) => Trigger | undefined
  getTicket?: (ticketId: string) => Ticket | undefined
  listOpenTickets?: () => Ticket[]
  /** 预算检查：返回 false 时立即暂停本轮执行（同时覆盖官方直连 CLI 与第三方网关）。 */
  checkBudget?: (ticketId: string) => boolean
  /** 反查工单所属的 DAG 任务计划 ID（供账本三级预算归因）。 */
  resolveMissionId?: (ticketId: string) => string | undefined
  proxyEnv?: () => Record<string, string>
  sharedDevEnv?: () => Record<string, string>
  resolveRunnerModel?: (runnerId: string, model: string | undefined) => string | undefined
  getCustomDir?: (ticketId: string) => string | undefined
  onHandoff?: (ticketId: string, toRunnerId: string, opts?: { model?: string; thinkingLevel?: ThinkingLevel; permissionMode?: RunnerPermissionMode; customDir?: string }) => void
  onConfigUpdated?: (ticketId: string, patch: { model?: string; thinkingLevel?: ThinkingLevel; permissionMode?: RunnerPermissionMode }) => void
  /** 读取执行器动态超时配置（总超时毫秒 0=不限，静默看门狗毫秒 0=关闭）。 */
  getExecutionTimeouts?: () => { timeoutMs: number; idleTimeoutMs: number }
  /** 读取平台默认执行权限档位（未在工单显式指定时生效）。 */
  getDefaultPermissionMode?: () => RunnerPermissionMode | undefined
  /** 分配任务级预览端口列表（由 runtime `PreviewStore` 提供）。 */
  allocatePreviewPorts?: (ticketId: string) => Promise<number[]>
  /** 任务结束时释放端口占位。 */
  releasePreviewPorts?: (ticketId: string) => void
  /** 注册/更新实时端口预览。 */
  registerLivePreview?: (ticketId: string, port: number, title?: string) => { ok: boolean; url?: string; path?: string }
  /** 注册/更新静态目录网页预览。 */
  registerStaticPreview?: (ticketId: string, opts: { staticDir: string; entryFile?: string; title?: string }) => { ok: boolean; url?: string; path?: string }
  /** 为支持的 CLI（如 Claude Code）准备受控 MCP 配置与一次性清理句柄。 */
  prepareHostMcpConfig?: (ticketId: string, assignmentId: string) => { configPath: string; cleanup: () => void } | undefined
  /** 为三方服务商回退网关签发短生命周期工单令牌，并在工单回合结束时调用 cleanup 回收。 */
  prepareGatewayToken?: (ticketId: string, assignmentId: string) => { token: string; cleanup: () => void } | undefined
  /** 解析当前 AI 工具的服务商双模式运行态配置（official vs third_party 及本地代理/网关回退策略）。 */
  resolveToolProviderRuntime?: (toolId: SyncToolId) => ToolProviderRuntimeConfig | undefined
  /** 读取工单绑定的项目元数据（copy / direct / worktree）。 */
  getProjectMeta?: (ticketId: string) => { withProject: boolean; mode: 'copy' | 'direct' | 'worktree'; name?: string } | undefined
  /** 是否全局开启网页预览功能。 */
  isPreviewEnabled?: () => boolean
  collectPromptSections?: (ticket: Ticket) => string[]
  onError?: (error: unknown) => void
}

interface RunnerRow {
  trigger_id: string
  ticket_id: string | null
  runner_id: string
  script_id: string | null
  script_params_json: string
  external_session_id: string | null
  model: string | null
  thinking_level: string | null
  permission_mode: string | null
  status: string | null
  cwd: string | null
  custom_dir: string | null
  updated_at: string | null
}

interface ActiveRun {
  abort: AbortController
  steered: boolean
  stoppedByUser: boolean
  assignmentId: string
  overrideModel?: string
  overrideThinkingLevel?: ThinkingLevel
  overridePermissionMode?: RunnerPermissionMode
}

/** 放宽单工单内部续跑轮次上限，避免长耗时多阶段目标门禁任务在 20 轮被提前打断。 */
const MAX_TURNS = 100
const MAX_AGENTS_MD_CHARS = 6000
const STATUS_VALUES: readonly TicketRunnerStatus[] = ['idle', 'running', 'completed', 'failed', 'cancelled']

/** 官方直连 CLI 未直接上报美元费用时，按主流模型公开单价（USD / 1M tokens）兜底估算，消除预算熔断盲区。 */
export function estimateOfficialCliCostUsd(
  model: string | undefined,
  usage?: { inputTokens?: number; cachedTokens?: number; outputTokens?: number },
): number {
  if (!usage) return 0
  const hit = Math.max(0, usage.cachedTokens ?? 0)
  const miss = Math.max(0, usage.inputTokens ?? 0)
  const out = Math.max(0, usage.outputTokens ?? 0)
  if (hit === 0 && miss === 0 && out === 0) return 0
  const m = (model ?? '').toLowerCase()
  if (/(?:^|[-_/:])free$/i.test(m)) return 0
  const rates = /opus|fable/.test(m)
    ? { input: 5, cacheRead: 0.5, output: 25 }
    : /haiku|flash|mini|nano/.test(m)
      ? { input: 0.8, cacheRead: 0.08, output: 4 }
      : { input: 3, cacheRead: 0.3, output: 15 }
  return (hit * rates.cacheRead + miss * rates.input + out * rates.output) / 1_000_000
}

export class MultiRunnerExecutor implements Executor {
  private readonly running = new Map<string, ActiveRun>()
  private readonly pendingPrompts = new Map<string, string[]>()
  private readonly selectionExtras = new Map<string, { permissionMode?: RunnerPermissionMode; reviewMode?: boolean; forkSession?: boolean }>()

  constructor(private readonly deps: MultiRunnerExecutorDeps) {
    this.deps.db.exec(`
      CREATE TABLE IF NOT EXISTS ticket_runners (
        trigger_id TEXT PRIMARY KEY,
        runner_id TEXT NOT NULL,
        script_id TEXT,
        script_params_json TEXT NOT NULL DEFAULT '{}'
      );
    `)
    this.ensureSchemaColumns()
  }

  private ensureSchemaColumns(): void {
    const cols = this.deps.db.prepare('PRAGMA table_info(ticket_runners)').all() as Array<{ name?: string }>
    const existing = new Set(cols.map(c => c.name).filter((n): n is string => typeof n === 'string'))
    const additions: Array<[string, string]> = [
      ['ticket_id', 'TEXT'],
      ['external_session_id', 'TEXT'],
      ['model', 'TEXT'],
      ['thinking_level', 'TEXT'],
      ['permission_mode', 'TEXT'],
      ['status', "TEXT NOT NULL DEFAULT 'idle'"],
      ['cwd', 'TEXT'],
      ['custom_dir', 'TEXT'],
      ['updated_at', 'TEXT'],
    ]
    for (const [col, ddl] of additions) {
      if (!existing.has(col)) {
        this.deps.db.exec(`ALTER TABLE ticket_runners ADD COLUMN ${col} ${ddl}`)
      }
    }
    this.deps.db.exec('CREATE INDEX IF NOT EXISTS idx_ticket_runners_ticket ON ticket_runners(ticket_id)')
  }

  private nowIso(): string {
    return new Date().toISOString()
  }

  private rowToMeta(row: RunnerRow): TicketRunnerMeta {
    let scriptParams: Record<string, unknown> = {}
    try { scriptParams = JSON.parse(row.script_params_json) } catch { /* ignore */ }
    const status = STATUS_VALUES.includes(row.status as TicketRunnerStatus) ? (row.status as TicketRunnerStatus) : 'idle'
    const thinkingLevel = row.thinking_level as ThinkingLevel | null
    const permissionMode = normalizePermissionMode(row.permission_mode)
    return {
      triggerId: row.trigger_id,
      ...(row.ticket_id ? { ticketId: row.ticket_id } : {}),
      runnerId: row.runner_id,
      ...(row.script_id ? { scriptId: row.script_id } : {}),
      ...(Object.keys(scriptParams).length > 0 ? { scriptParams } : {}),
      ...(row.external_session_id ? { externalSessionId: row.external_session_id } : {}),
      ...(row.model ? { model: row.model } : {}),
      ...(thinkingLevel ? { thinkingLevel } : {}),
      ...(permissionMode ? { permissionMode } : {}),
      status,
      ...(row.cwd ? { cwd: row.cwd } : {}),
      ...(row.custom_dir ? { customDir: row.custom_dir } : {}),
      ...(row.updated_at ? { updatedAt: row.updated_at } : {}),
    }
  }

  /** 为新提交的触发器绑定非默认执行器（`script` / `claude-code` / `codex` / `opencode` / `agy`）。 */
  setSelection(triggerId: string, sel: TicketRunnerSelection): void {
    const runnerId = sel.runnerId.trim()
    if (!runnerId || runnerId === 'pi') return
    const perm = normalizePermissionMode(sel.permissionMode) ?? null
    this.deps.db.prepare(`
      INSERT OR REPLACE INTO ticket_runners (
        trigger_id, ticket_id, runner_id, script_id, script_params_json, external_session_id, model, thinking_level, permission_mode, status, cwd, custom_dir, updated_at
      )
      VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, 'idle', ?, ?, ?)
    `).run(
      triggerId,
      runnerId,
      sel.scriptId?.trim() || null,
      JSON.stringify(sel.scriptParams ?? {}),
      sel.resumeSessionId?.trim() || null,
      sel.model?.trim() || null,
      sel.thinkingLevel || null,
      perm,
      sel.customDir?.trim() || null,
      sel.customDir?.trim() || null,
      this.nowIso(),
    )
    if (sel.permissionMode || sel.reviewMode || sel.forkSession) {
      this.selectionExtras.set(triggerId, {
        ...(sel.permissionMode ? { permissionMode: sel.permissionMode } : {}),
        ...(sel.reviewMode ? { reviewMode: true } : {}),
        ...(sel.forkSession ? { forkSession: true } : {}),
      })
    } else {
      this.selectionExtras.delete(triggerId)
    }
  }

  getSelection(triggerId: string): TicketRunnerSelection | undefined {
    const row = this.deps.db.prepare('SELECT * FROM ticket_runners WHERE trigger_id = ?')
      .get(triggerId) as RunnerRow | undefined
    if (!row) return undefined
    let scriptParams: Record<string, unknown> = {}
    try { scriptParams = JSON.parse(row.script_params_json) } catch { /* ignore */ }
    const extras = this.selectionExtras.get(triggerId)
    const dbPerm = normalizePermissionMode(row.permission_mode)
    return {
      runnerId: row.runner_id,
      ...(row.script_id ? { scriptId: row.script_id } : {}),
      ...(Object.keys(scriptParams).length > 0 ? { scriptParams } : {}),
      ...(row.model ? { model: row.model } : {}),
      ...(row.thinking_level ? { thinkingLevel: row.thinking_level as ThinkingLevel } : {}),
      ...(dbPerm ? { permissionMode: dbPerm } : {}),
      ...(row.custom_dir ? { customDir: row.custom_dir } : {}),
      ...(row.external_session_id ? { resumeSessionId: row.external_session_id } : {}),
      ...(extras ?? {}),
    }
  }

  /** 按工单编号查询关联的外部执行器元数据。 */
  getRunnerMeta(ticketId: string): TicketRunnerMeta | undefined {
    const byTicket = this.deps.db.prepare('SELECT * FROM ticket_runners WHERE ticket_id = ? LIMIT 1')
      .get(ticketId) as RunnerRow | undefined
    if (byTicket) return this.rowToMeta(byTicket)
    const ticket = this.deps.getTicket?.(ticketId)
    if (!ticket) return undefined
    const byTrigger = this.deps.db.prepare('SELECT * FROM ticket_runners WHERE trigger_id = ? LIMIT 1')
      .get(ticket.origin.triggerId) as RunnerRow | undefined
    return byTrigger ? this.rowToMeta(byTrigger) : undefined
  }

  listRunnerMeta(): TicketRunnerMeta[] {
    const rows = this.deps.db.prepare('SELECT * FROM ticket_runners ORDER BY updated_at DESC, trigger_id DESC LIMIT 200')
      .all() as unknown as RunnerRow[]
    return rows.map(r => this.rowToMeta(r))
  }

  handles(ticket: { origin: { triggerId: string }; id?: string }): boolean {
    if (ticket.id) {
      const byTicket = this.deps.db.prepare('SELECT runner_id FROM ticket_runners WHERE ticket_id = ? LIMIT 1')
        .get(ticket.id) as { runner_id?: string } | undefined
      if (byTicket?.runner_id) return byTicket.runner_id !== 'pi'
    }
    const sel = this.getSelection(ticket.origin.triggerId)
    return sel !== undefined && sel.runnerId !== 'pi'
  }

  handlesTicketId(ticketId: string): boolean {
    const meta = this.getRunnerMeta(ticketId)
    return meta !== undefined && meta.runnerId !== 'pi'
  }

  isRunning(ticketId: string): boolean {
    return this.running.has(ticketId)
  }

  runningCount(): number {
    return this.running.size
  }

  /** 更新已绑定外部执行器的模型、思考等级或执行权限（用于追问、steer 与交接）。 */
  updateSelectionConfig(
    ticketId: string,
    patch: { model?: string | null; thinkingLevel?: ThinkingLevel | null; permissionMode?: RunnerPermissionMode | null },
  ): void {
    const meta = this.getRunnerMeta(ticketId)
    if (!meta) return
    const nextModel = patch.model === undefined ? (meta.model ?? null) : (patch.model?.trim() || null)
    const nextThinking = patch.thinkingLevel === undefined ? (meta.thinkingLevel ?? null) : (patch.thinkingLevel || null)
    const nextPerm = patch.permissionMode === undefined
      ? (meta.permissionMode ?? null)
      : (normalizePermissionMode(patch.permissionMode) ?? null)
    this.deps.db.prepare(`
      UPDATE ticket_runners
      SET model = ?, thinking_level = ?, permission_mode = ?, updated_at = ?
      WHERE trigger_id = ?
    `).run(nextModel, nextThinking, nextPerm, this.nowIso(), meta.triggerId)
    const active = this.running.get(ticketId)
    if (active) {
      if (patch.model !== undefined && patch.model) active.overrideModel = patch.model
      if (patch.thinkingLevel !== undefined && patch.thinkingLevel) active.overrideThinkingLevel = patch.thinkingLevel
      if (patch.permissionMode !== undefined && patch.permissionMode) active.overridePermissionMode = patch.permissionMode
    }
    this.deps.onConfigUpdated?.(ticketId, {
      ...(patch.model ? { model: patch.model } : {}),
      ...(patch.thinkingLevel ? { thinkingLevel: patch.thinkingLevel } : {}),
      ...(patch.permissionMode ? { permissionMode: patch.permissionMode } : {}),
    })
  }

  /** 运行中实时改向（`steer`）或排队追加（`follow_up`），支持同步更新模型、思考等级或执行权限。 */
  steer(
    ticketId: string,
    text: string,
    mode: 'steer' | 'follow_up' = 'steer',
    opts?: { model?: string; thinkingLevel?: ThinkingLevel; permissionMode?: RunnerPermissionMode },
  ): { ok: boolean; mode: 'steer' | 'follow_up' } {
    const trimmed = text.trim()
    const active = this.running.get(ticketId)
    if (!trimmed || !active) return { ok: false, mode }
    if (opts?.model || opts?.thinkingLevel || opts?.permissionMode) {
      this.updateSelectionConfig(ticketId, {
        ...(opts.model ? { model: opts.model } : {}),
        ...(opts.thinkingLevel ? { thinkingLevel: opts.thinkingLevel } : {}),
        ...(opts.permissionMode ? { permissionMode: opts.permissionMode } : {}),
      })
    }
    const meta = this.getRunnerMeta(ticketId)
    const cleanUserText = stripTicketInstructionWrapper(trimmed) || trimmed
    this.deps.activity?.recordUser(ticketId, cleanUserText, { mode, runnerId: meta?.runnerId })
    if (opts?.model || opts?.thinkingLevel) {
      this.deps.activity?.setRunnerMeta(ticketId, {
        runnerId: meta?.runnerId ?? 'multi',
        ...(meta?.externalSessionId ? { sessionId: meta.externalSessionId } : {}),
        ...(opts.model ? { model: opts.model } : meta?.model ? { model: meta.model } : {}),
      })
    }
    const queue = this.pendingPrompts.get(ticketId) ?? []
    if (mode === 'follow_up') {
      queue.push(trimmed)
      this.pendingPrompts.set(ticketId, queue)
      this.deps.activity?.note(ticketId, `已加入后续排队指令：${trimmed.slice(0, 80)}`)
      return { ok: true, mode }
    }
    queue.unshift(trimmed)
    this.pendingPrompts.set(ticketId, queue)
    active.steered = true
    this.deps.activity?.note(ticketId, `收到实时改向指令，正在中断当前回合并按新要求续跑：${trimmed.slice(0, 80)}`)
    active.abort.abort()
    return { ok: true, mode }
  }

  /** 将工单切换至另一执行引擎（如 `pi` ↔ `claude-code` ↔ `codex` ↔ `opencode` ↔ `agy`）。 */
  handoff(
    ticketId: string,
    toRunnerId: string,
    opts?: { model?: string; thinkingLevel?: ThinkingLevel; permissionMode?: RunnerPermissionMode; customDir?: string; note?: string },
  ): { ok: true; fromRunnerId: string; toRunnerId: string } {
    const target = toRunnerId.trim()
    if (!target || (target !== 'pi' && !this.deps.runners.get(target))) {
      throw new Error(`未知或未注册的执行器：${target || '(空)'}`)
    }
    const ticket = this.deps.getTicket?.(ticketId)
    const existing = this.getRunnerMeta(ticketId)
    const fromRunnerId = existing?.runnerId ?? 'pi'
    const active = this.running.get(ticketId)
    if (active) {
      active.stoppedByUser = true
      active.abort.abort()
      this.running.delete(ticketId)
    }
    this.pendingPrompts.delete(ticketId)

    if (target === 'pi') {
      this.deps.db.prepare('DELETE FROM ticket_runners WHERE ticket_id = ? OR trigger_id = ?')
        .run(ticketId, existing?.triggerId ?? ticket?.origin.triggerId ?? '')
      this.deps.onHandoff?.(ticketId, target, opts)
      this.deps.activity?.note(ticketId, `执行引擎已交接：${fromRunnerId} -> pi${opts?.note ? `（${opts.note.slice(0, 80)}）` : ''}`)
      return { ok: true, fromRunnerId, toRunnerId: target }
    }

    const triggerId = existing?.triggerId ?? ticket?.origin.triggerId
    if (!triggerId) {
      throw new Error(`找不到工单 ${ticketId} 对应的触发记录`)
    }
    const nextThinking = opts?.thinkingLevel ?? existing?.thinkingLevel ?? null
    const nextPerm = target === 'script'
      ? null
      : (normalizePermissionMode(opts?.permissionMode) ?? existing?.permissionMode ?? null)
    const inheritedCustomDir = opts?.customDir?.trim() || existing?.customDir || this.deps.getCustomDir?.(ticketId) || null
    const nextCwd = inheritedCustomDir ?? existing?.cwd ?? null
    this.deps.db.prepare(`
      INSERT OR REPLACE INTO ticket_runners (
        trigger_id, ticket_id, runner_id, script_id, script_params_json, external_session_id, model, thinking_level, permission_mode, status, cwd, custom_dir, updated_at
      )
      VALUES (?, ?, ?, NULL, '{}', NULL, ?, ?, ?, 'idle', ?, ?, ?)
    `).run(
      triggerId,
      ticketId,
      target,
      opts?.model?.trim() || null,
      nextThinking,
      nextPerm,
      nextCwd,
      inheritedCustomDir,
      this.nowIso(),
    )
    this.selectionExtras.delete(triggerId)
    this.deps.onHandoff?.(ticketId, target, {
      ...opts,
      ...(inheritedCustomDir ? { customDir: inheritedCustomDir } : {}),
    })
    this.deps.activity?.note(ticketId, `执行引擎已交接：${fromRunnerId} -> ${target}${opts?.model ? `（${opts.model}）` : ''}`)
    return { ok: true, fromRunnerId, toRunnerId: target }
  }

  /** 进程重启后恢复由本执行器托管的未完结工单。 */
  resume(): void {
    const open = this.deps.listOpenTickets?.() ?? []
    for (const ticket of open) {
      if (!this.handles(ticket) || this.running.has(ticket.id)) continue
      const latest = ticket.assignments[ticket.assignments.length - 1]
      if (!latest) continue
      if (latest.state === 'pending') {
        this.start(ticket, latest)
      } else if (latest.state === 'running') {
        try {
          this.deps.engine().assignmentInterrupted(ticket.id, latest.id)
        } catch {
          // 工单状态已在并发回调中流转，忽略
        }
      }
    }
  }

  start(ticket: Ticket, assignment: Assignment): void {
    const meta = this.getRunnerMeta(ticket.id)
    const triggerId = meta?.triggerId ?? ticket.origin.triggerId
    const sel = meta ?? this.getSelection(triggerId)
    if (!sel || sel.runnerId === 'pi') return
    const launch = (): void => {
      if (this.running.has(ticket.id)) return
      const currentMeta = this.getSelection(triggerId) ?? sel
      const active: ActiveRun = {
        abort: new AbortController(),
        steered: false,
        stoppedByUser: false,
        assignmentId: assignment.id,
      }
      this.running.set(ticket.id, active)
      void this.runTicket(ticket, assignment, currentMeta, triggerId, active).catch(err => {
        if (active.stoppedByUser || this.running.get(ticket.id) !== active) return
        this.deps.onError?.(err)
        this.updateStatus(triggerId, ticket.id, 'failed')
        this.reportSafely(ticket.id, {
          state: 'failed',
          summary: `执行器 ${currentMeta.runnerId} 运行异常：${err instanceof Error ? err.message : String(err)}`,
        })
      }).finally(() => {
        if (this.running.get(ticket.id) === active) {
          this.running.delete(ticket.id)
        }
      })
    }
    if (this.deps.afterCommit) this.deps.afterCommit(launch)
    else setImmediate(launch)
  }

  deliver(ticket: Ticket, assignment: Assignment): void {
    const resume = (): void => {
      const latest = this.deps.getTicket?.(ticket.id) ?? ticket
      const newPrompts = this.extractUndeliveredPrompts(latest)
      if (latest.undelivered.length > 0) {
        try {
          this.deps.engine().inputsDelivered(ticket.id, assignment.id, [...latest.undelivered])
          this.deps.engine().inputsRead(ticket.id, [...latest.undelivered])
        } catch { /* ignore */ }
      }
      if (newPrompts.length > 0) {
        const cleanUserPrompts = newPrompts.map(stripTicketInstructionWrapper).filter(Boolean).join('\n\n')
        if (cleanUserPrompts) {
          this.deps.activity?.recordUser(ticket.id, cleanUserPrompts, { mode: 'follow_up', runnerId: this.getRunnerMeta(ticket.id)?.runnerId })
        }
        const q = this.pendingPrompts.get(ticket.id) ?? []
        q.push(...newPrompts)
        this.pendingPrompts.set(ticket.id, q)
      }
      if (this.running.has(ticket.id)) {
        if (newPrompts.length > 0) {
          this.deps.activity?.note(ticket.id, `已排队追加新消息（当前回合完成后自动续跑 ${newPrompts.length} 条）`)
        }
        return
      }
      this.start(latest, assignment)
    }
    if (this.deps.afterCommit) this.deps.afterCommit(resume)
    else setImmediate(resume)
  }

  stop(ticket: Ticket, _assignment: Assignment, _reason?: string): void {
    const active = this.running.get(ticket.id)
    if (active) {
      active.stoppedByUser = true
      active.abort.abort()
      this.running.delete(ticket.id)
    }
    const meta = this.getRunnerMeta(ticket.id)
    if (meta) this.updateStatus(meta.triggerId, ticket.id, 'cancelled')
  }

  close(): void {
    for (const [, active] of this.running) {
      active.stoppedByUser = true
      active.abort.abort()
    }
    this.running.clear()
    this.pendingPrompts.clear()
  }

  private extractUndeliveredPrompts(ticket: Ticket): string[] {
    if (ticket.undelivered.length === 0) return []
    const waiting = new Set(ticket.undelivered)
    const out: string[] = []
    for (const inp of ticket.inputs) {
      if (!waiting.has(inp.id)) continue
      if (inp.kind === 'trigger' || inp.kind === 'resumed') {
        const text = this.deps.getTrigger?.(inp.triggerId)?.text ?? ('note' in inp ? inp.note : undefined)
        if (text?.trim()) out.push(text.trim())
      } else if (inp.kind === 'text' || inp.kind === 'note') {
        if (inp.text.trim()) out.push(inp.text.trim())
      }
    }
    return out
  }

  private updateStatus(
    triggerId: string,
    ticketId: string,
    status: TicketRunnerStatus,
    extra?: { externalSessionId?: string; model?: string; cwd?: string },
  ): void {
    try {
      this.deps.db.prepare(`
        UPDATE ticket_runners
        SET ticket_id = COALESCE(ticket_id, ?),
            status = ?,
            external_session_id = COALESCE(?, external_session_id),
            model = COALESCE(?, model),
            cwd = COALESCE(?, cwd),
            updated_at = ?
        WHERE trigger_id = ?
      `).run(
        ticketId,
        status,
        extra?.externalSessionId ?? null,
        extra?.model ?? null,
        extra?.cwd ?? null,
        this.nowIso(),
        triggerId,
      )
    } catch { /* best effort */ }
  }

  private readProjectAgentsPrompt(ws: string, cwd: string): string {
    if (resolve(cwd) === resolve(ws)) return ''
    const wsAgents = resolve(join(ws, 'AGENTS.md'))
    const cwdAgents = resolve(join(cwd, 'AGENTS.md'))
    if (cwdAgents === wsAgents || !existsSync(cwdAgents)) return ''
    try {
      const content = readFileSync(cwdAgents, 'utf8').trim()
      if (content) return content.slice(0, MAX_AGENTS_MD_CHARS)
    } catch { /* ignore */ }
    return ''
  }

  private bridgeStreamEvent(
    ticketId: string,
    triggerId: string,
    runnerId: string,
    state: { sessionId?: string; model?: string },
    ev: RunnerStreamEvent,
    active?: ActiveRun,
  ): void {
    if (active && (active.stoppedByUser || this.running.get(ticketId) !== active)) return
    const activity = this.deps.activity
    switch (ev.type) {
      case 'session': {
        state.sessionId = ev.sessionId
        if (ev.model) state.model = ev.model
        this.updateStatus(triggerId, ticketId, 'running', {
          externalSessionId: ev.sessionId,
          ...(state.model ? { model: state.model } : {}),
        })
        activity?.setRunnerMeta(ticketId, {
          runnerId,
          sessionId: ev.sessionId,
          ...(state.model ? { model: state.model } : {}),
        })
        activity?.note(ticketId, `引擎 [${runnerId}] 外部会话就绪：${ev.sessionId}`)
        return
      }
      case 'thought_delta':
        activity?.emitDelta(ticketId, {
          kind: 'thought',
          runnerId,
          ...(state.sessionId ? { sessionId: state.sessionId } : {}),
          ...(ev.model || state.model ? { model: ev.model ?? state.model } : {}),
          text: ev.text,
        })
        return
      case 'text_delta':
        activity?.emitDelta(ticketId, {
          kind: 'message',
          runnerId,
          ...(state.sessionId ? { sessionId: state.sessionId } : {}),
          ...(ev.model || state.model ? { model: ev.model ?? state.model } : {}),
          text: ev.text,
        })
        return
      case 'thought':
        activity?.recordThought(ticketId, ev.text, {
          runnerId,
          ...(ev.model || state.model ? { model: ev.model ?? state.model } : {}),
        })
        return
      case 'message':
        activity?.recordSay(ticketId, ev.text, {
          runnerId,
          ...(ev.model || state.model ? { model: ev.model ?? state.model } : {}),
        })
        return
      case 'tool_start':
        activity?.recordToolStart(ticketId, {
          ...(ev.callId ? { callId: ev.callId } : {}),
          tool: ev.tool,
          summary: ev.summary ?? ev.tool,
          runnerId,
          ...(ev.model || state.model ? { model: ev.model ?? state.model } : {}),
        })
        return
      case 'tool_output':
        activity?.recordToolUpdate(ticketId, {
          ...(ev.callId ? { callId: ev.callId } : {}),
          ...(ev.tool ? { tool: ev.tool } : {}),
          output: ev.text,
          runnerId,
        })
        return
      case 'tool_end':
        activity?.recordToolEnd(ticketId, {
          ...(ev.callId ? { callId: ev.callId } : {}),
          tool: ev.tool,
          ...(ev.text ? { output: ev.text } : {}),
          ...(ev.failed !== undefined ? { failed: ev.failed } : {}),
          runnerId,
        })
        return
      case 'diff':
        activity?.recordDiff(ticketId, ev.files, ev.summary, { runnerId })
        return
      case 'usage':
        if (ev.model) state.model = ev.model
        activity?.recordUsage(ticketId, ev.usage, {
          runnerId,
          ...(ev.model || state.model ? { model: ev.model ?? state.model } : {}),
        })
        return
      case 'stderr_line':
        activity?.appendTerminal(ticketId, ev.text.endsWith('\n') ? ev.text : `${ev.text}\n`, 'stderr')
        return
    }
  }

  private async runTicket(
    ticket: Ticket,
    assignment: Assignment,
    sel: TicketRunnerSelection,
    triggerId: string,
    active: ActiveRun,
  ): Promise<void> {
    const latestInitial = this.deps.getTicket?.(ticket.id) ?? ticket
    const undeliveredAtStart = this.extractUndeliveredPrompts(latestInitial)
    const latestAssignment = latestInitial.assignments.find(a => a.id === assignment.id) ?? assignment

    try {
      // 仅当 assignment 处于 pending 时调用 assignmentStarted；若是 deliver() 唤醒 running 工单则跳过
      if (latestAssignment.state === 'pending') {
        this.deps.engine().assignmentStarted(ticket.id, assignment.id)
      }
      if (latestInitial.undelivered.length > 0) {
        this.deps.engine().inputsDelivered(ticket.id, assignment.id, [...latestInitial.undelivered])
        this.deps.engine().inputsRead(ticket.id, [...latestInitial.undelivered])
      }
    } catch {
      // 若工单已被提前停止或已完成则直接退出
      return
    }

    const ws = join(this.deps.workspaceRoot, ticket.id)
    const outDir = join(ws, 'output')
    mkdirSync(outDir, { recursive: true })
    this.updateStatus(triggerId, ticket.id, 'running')

    let prepared: { directTree?: string; worktreeGitDir?: string } | undefined
    if (this.deps.prepareProject) {
      const triggerIds = [
        latestInitial.origin.triggerId,
        ...latestInitial.inputs.flatMap(i => i.kind === 'trigger' ? [i.triggerId] : []),
      ]
      const raw = await this.deps.prepareProject(ticket.id, triggerIds).catch(() => undefined)
      if (raw && typeof raw === 'object') {
        prepared = raw as { directTree?: string; worktreeGitDir?: string }
      }
    }

    const projectSubdir = join(ws, 'project')
    let cwd: string
    if (sel.customDir) {
      const checked = validateCustomDir(sel.customDir, {
        ...(this.deps.stateDir ? { stateDir: this.deps.stateDir } : {}),
        workspaceRoot: this.deps.workspaceRoot,
      })
      if (!checked.ok) {
        this.updateStatus(triggerId, ticket.id, 'failed')
        this.reportSafely(ticket.id, { state: 'failed', summary: `自定义工作目录校验失败：${checked.message}` })
        return
      }
      cwd = checked.realPath
    } else {
      // script 执行器保留工作区根 `ws`（兼容既有 `project/...` 相对路径参数）；Agent CLI 执行器优先切入项目目录
      cwd = sel.runnerId === 'script'
        ? (prepared?.directTree && existsSync(prepared.directTree) ? prepared.directTree : ws)
        : (prepared?.directTree && existsSync(prepared.directTree)
            ? prepared.directTree
            : existsSync(projectSubdir)
              ? projectSubdir
              : ws)
      mkdirSync(cwd, { recursive: true })
    }
    this.updateStatus(triggerId, ticket.id, 'running', { cwd })

    const adapter = this.deps.runners.get(sel.runnerId)
    if (!adapter || !adapter.runOnce) {
      this.updateStatus(triggerId, ticket.id, 'failed')
      this.reportSafely(ticket.id, { state: 'failed', summary: `找不到支持一次性运行的执行器：${sel.runnerId}` })
      return
    }

    const metaState: { sessionId?: string; model?: string } = {
      ...(sel.resumeSessionId ? { sessionId: sel.resumeSessionId } : {}),
      ...(sel.model ? { model: sel.model } : {}),
    }
    this.deps.activity?.setRunnerMeta(ticket.id, {
      runnerId: sel.runnerId,
      ...(metaState.sessionId ? { sessionId: metaState.sessionId } : {}),
      ...(metaState.model ? { model: metaState.model } : {}),
    })

    const previewEnabled = adapter.kind === 'agent'
      && (this.deps.isPreviewEnabled
        ? this.deps.isPreviewEnabled()
        : Boolean(this.deps.registerStaticPreview || this.deps.registerLivePreview))

    let previewPorts: number[] = []
    let hostMcp: { configPath: string; cleanup: () => void } | undefined
    let gatewayTokenHandle: { token: string; cleanup: () => void } | undefined
    const announcedPreviews = new Set<string>()
    let livePreviewTimer: ReturnType<typeof setInterval> | undefined

    try {
      if (previewEnabled && this.deps.allocatePreviewPorts) {
        try {
          previewPorts = await this.deps.allocatePreviewPorts(ticket.id)
        } catch {
          previewPorts = []
        }
      }
      if (sel.runnerId === 'claude-code' && this.deps.prepareHostMcpConfig) {
        try {
          hostMcp = this.deps.prepareHostMcpConfig(ticket.id, assignment.id)
        } catch {
          hostMcp = undefined
        }
      }

      const baseSharedEnv = adapter.kind === 'agent'
        ? (this.deps.sharedDevEnv ? this.deps.sharedDevEnv() : buildSharedHostDevEnv({ ensureDirs: true }).env)
        : undefined
      const projectMeta = this.deps.getProjectMeta?.(ticket.id)
      const sharedSnapshot = adapter.kind === 'agent'
        ? inspectSharedEnv(
            baseSharedEnv?.SA_SHARED_CACHE_DIR ?? process.env.SA_CACHE_ROOT ?? join(homedir(), 'superagent-cache'),
            baseSharedEnv?.SA_SHARED_TOOLS_DIR ?? process.env.SA_TOOLS_ROOT ?? join(homedir(), 'superagent-tools'),
          )
        : undefined
      const effectiveMode: 'copy' | 'direct' | 'worktree' = projectMeta?.mode
        ?? (prepared?.directTree ? 'direct' : prepared?.worktreeGitDir ? 'worktree' : 'copy')
      const hasProject = Boolean(
        projectMeta?.withProject
        || (prepared?.directTree && existsSync(prepared.directTree))
        || existsSync(projectSubdir),
      )
      const hostEnvPrompt = adapter.kind === 'agent'
        ? buildHostRunnerEnvPrompt({
            runnerId: sel.runnerId,
            cwd,
            workspaceDir: ws,
            outputDir: outDir,
            withProject: hasProject,
            mode: effectiveMode,
            isCustomDir: Boolean(sel.customDir),
            previewPorts,
            hasMcpPreview: Boolean(hostMcp),
            ...(sharedSnapshot ? { shared: sharedSnapshot } : {}),
          })
        : ''
      const uploadedFiles = adapter.kind === 'agent' ? listTicketUploadedAttachments(ws) : []
      const uploadsPrompt = uploadedFiles.length > 0
        ? [
            '## 本工单用户上传附件目录（已真实落盘，可直接读取/分析）',
            `- 附件目录：\`${join(ws, 'uploads')}\``,
            ...uploadedFiles.map(f => {
              const sizeStr = f.size >= 1024 * 1024 ? `${(f.size / (1024 * 1024)).toFixed(1)} MB` : f.size >= 1024 ? `${(f.size / 1024).toFixed(1)} KB` : `${f.size} B`
              return `- \`${f.savedName}\`（${f.isImage ? '图片' : '文件'}，${sizeStr}）：\`${f.hostPath}\``
            }),
            '- 如用户提及截图、图片或上传的文件，请直接使用 Read / 视觉 / 文件工具读取上述真实路径。',
          ].join('\n')
        : ''
      const projectAgentsMd = this.readProjectAgentsPrompt(ws, cwd)
      const rawPluginSections = this.deps.collectPromptSections?.(latestInitial) ?? []
      // 最小任务上下文护栏：限制执行器插件上下文总长，防止无关大型清单撑爆 Worker 提示词
      let usedPluginChars = 0
      const pluginSections: string[] = []
      for (const sec of rawPluginSections) {
        const trimmed = sec.trim()
        if (!trimmed) continue
        if (usedPluginChars + trimmed.length > 8_000) {
          const remain = 8_000 - usedPluginChars
          if (remain >= 200) pluginSections.push(`${trimmed.slice(0, remain)}…`)
          break
        }
        pluginSections.push(trimmed)
        usedPluginChars += trimmed.length
      }
      const combinedSystemPrompt = [hostEnvPrompt, uploadsPrompt, projectAgentsMd, ...pluginSections].filter(Boolean).join('\n\n')

      const drainedInit = this.pendingPrompts.get(ticket.id)?.splice(0) ?? []
      let nextPrompt = drainedInit.length > 0
        ? drainedInit.join('\n\n')
        : undeliveredAtStart.length > 0
          ? undeliveredAtStart.join('\n\n')
          : (this.deps.getTrigger?.(latestInitial.origin.triggerId)?.text ?? latestInitial.title)

      const rawPromptSources = drainedInit.length > 0
        ? drainedInit
        : undeliveredAtStart.length > 0
          ? undeliveredAtStart
          : [this.deps.getTrigger?.(latestInitial.origin.triggerId)?.text ?? latestInitial.title]
      const cleanInitPrompts = rawPromptSources.map(stripTicketInstructionWrapper).filter(Boolean)
      const hasReopenedWrapper = rawPromptSources.some(src => stripTicketInstructionWrapper(src) !== src.trim())
      const cleanRecordText = cleanInitPrompts.join('\n\n') || nextPrompt

      this.deps.activity?.recordUser(ticket.id, cleanRecordText, {
        mode: hasReopenedWrapper ? 'reply' : 'initial',
        runnerId: sel.runnerId,
      })
      this.deps.activity?.note(ticket.id, `多执行器分流：由 [${sel.runnerId}] 接管执行（目录：${cwd}）`)
      const extras = this.selectionExtras.get(triggerId)
      this.selectionExtras.delete(triggerId)

      const publishDiscoveredPreview = async (sinceMs: number): Promise<void> => {
        if (!previewEnabled || active.stoppedByUser) return
        try {
          const found = await discoverWebPreview({
            workspaceDir: ws,
            cwd,
            sinceMs,
            allocatedPorts: previewPorts,
          })
          if (!found) return
          if (found.kind === 'port' && this.deps.registerLivePreview) {
            const k = `port:${found.port}`
            if (announcedPreviews.has(k)) return
            const res = this.deps.registerLivePreview(ticket.id, found.port, found.title)
            if (res.ok) {
              announcedPreviews.add(k)
              this.deps.activity?.note(ticket.id, `🌐 检测到服务端口 ${found.port} 已监听，已自动开启在线预览${res.url ? `：${res.url}` : ''}`)
            }
            return
          }
          if (found.kind === 'static' && this.deps.registerStaticPreview) {
            const k = `static:${found.staticDir}:${found.entryFile}`
            if (announcedPreviews.has(k)) return
            const res = this.deps.registerStaticPreview(ticket.id, {
              staticDir: found.staticDir,
              entryFile: found.entryFile,
              title: found.title,
            })
            if (res.ok) {
              announcedPreviews.add(k)
              this.deps.activity?.note(ticket.id, `🌐 已自动开启网页预览「${found.title}」${res.url ? `：${res.url}` : ''}`)
            }
          }
        } catch { /* 预览自动扫描不影响主任务执行 */ }
      }

      for (let turn = 0; turn < MAX_TURNS; turn += 1) {
        if (active.stoppedByUser) return

        const turnStartedAt = Date.now()
        const latestDbMeta = this.getRunnerMeta(ticket.id)
        if (active.overrideModel) {
          metaState.model = active.overrideModel
          active.overrideModel = undefined
        } else if (latestDbMeta?.model && turn === 0) {
          metaState.model = latestDbMeta.model
        }
        const effectiveThinking = active.overrideThinkingLevel ?? latestDbMeta?.thinkingLevel ?? sel.thinkingLevel
        active.overrideThinkingLevel = undefined
        const effectivePermission = active.overridePermissionMode
          ?? latestDbMeta?.permissionMode
          ?? extras?.permissionMode
          ?? sel.permissionMode
          ?? this.deps.getDefaultPermissionMode?.()
        active.overridePermissionMode = undefined
        const effectiveModel = this.deps.resolveRunnerModel
          ? this.deps.resolveRunnerModel(sel.runnerId, metaState.model)
          : metaState.model

        const resumeId = metaState.sessionId
        // Codex / OpenCode / AGY 无独立 --append-system-prompt 参数，首次非 resume 启动时统一精简前置工作区上下文
        const needsPromptPrepend = sel.runnerId === 'codex' || sel.runnerId === 'opencode' || sel.runnerId === 'agy'
        const turnPrompt = (
          needsPromptPrepend &&
          !resumeId &&
          turn === 0 &&
          combinedSystemPrompt &&
          !extras?.reviewMode
        )
          ? `[工作区上下文指令]\n${combinedSystemPrompt}\n\n[当前任务]\n${nextPrompt}`
          : nextPrompt

        const recoveryId = `exec_${ticket.id}_${assignment.id}_t${turn}`
        const attemptId = this.deps.goals?.()?.beginEvidenceAttempt?.(ticket.id)
        let proxyEnv = this.deps.proxyEnv?.() ? { ...this.deps.proxyEnv()! } : undefined
        const sharedEnv = adapter.kind === 'agent'
          ? (this.deps.sharedDevEnv ? this.deps.sharedDevEnv() : buildSharedHostDevEnv({ ensureDirs: true }).env)
          : undefined
        let runEnv: Record<string, string> | undefined = adapter.kind === 'agent'
          ? {
              ...(sharedEnv ?? {}),
              SA_WORKTREE_ID: ticket.id,
              ...(previewPorts.length > 0
                ? {
                    SA_PREVIEW_PORTS: previewPorts.join(','),
                    SA_PORT_BASE: String(previewPorts[0]),
                  }
                : {}),
            }
          : undefined

        // 按模型服务商双模式策略注入或隔离代理与网关环境变量
        const syncToolId = normalizeSyncToolId(sel.runnerId)
        const providerRuntime = adapter.kind === 'agent' && syncToolId
          ? this.deps.resolveToolProviderRuntime?.(syncToolId)
          : undefined
        if (providerRuntime?.mode === 'official') {
          if (runEnv) runEnv = stripGatewayEnv(runEnv)
          if (proxyEnv) proxyEnv = stripGatewayEnv(proxyEnv)
        } else if (providerRuntime?.mode === 'third_party' && syncToolId) {
          const strategy = providerRuntime.preferredStrategy ?? 'env_baseurl_gateway'
          if (
            strategy === 'local_mitm_proxy'
            && providerRuntime.proxyEnv
            && Object.keys(providerRuntime.proxyEnv).length > 0
          ) {
            proxyEnv = { ...(proxyEnv ?? {}), ...providerRuntime.proxyEnv }
            runEnv = {
              ...(runEnv ?? {}),
              ...(syncToolId === 'claude-code' ? { ANTHROPIC_API_KEY: 'ghosyn-local-mitm' } : {}),
              ...(syncToolId === 'codex' || syncToolId === 'opencode' ? { OPENAI_API_KEY: 'ghosyn-local-mitm' } : {}),
              ...(syncToolId === 'agy' ? { GEMINI_API_KEY: 'ghosyn-local-mitm', OPENAI_API_KEY: 'ghosyn-local-mitm' } : {}),
            }
          } else if (providerRuntime.gatewayBaseUrl && providerRuntime.providerId) {
            if (!gatewayTokenHandle && this.deps.prepareGatewayToken) {
              gatewayTokenHandle = this.deps.prepareGatewayToken(ticket.id, assignment.id)
            }
            const token = gatewayTokenHandle?.token ?? ''
            if (token) {
              const gwEnv = buildBaseUrlGatewayEnv(syncToolId, providerRuntime.gatewayBaseUrl, providerRuntime.providerId, token)
              runEnv = { ...(runEnv ?? {}), ...gwEnv }
            }
          }
        }
        const execTimeouts = this.deps.getExecutionTimeouts?.()

        if (previewEnabled && previewPorts.length > 0 && this.deps.registerLivePreview) {
          let probing = false
          livePreviewTimer = setInterval(() => {
            if (probing || active.stoppedByUser) return
            probing = true
            void discoverWebPreview({
              workspaceDir: ws,
              cwd,
              sinceMs: turnStartedAt,
              allocatedPorts: previewPorts,
            }).then(found => {
              if (found?.kind === 'port' && this.deps.registerLivePreview) {
                const k = `port:${found.port}`
                if (!announcedPreviews.has(k)) {
                  const res = this.deps.registerLivePreview(ticket.id, found.port, found.title)
                  if (res.ok) {
                    announcedPreviews.add(k)
                    this.deps.activity?.note(ticket.id, `🌐 检测到服务端口 ${found.port} 已就绪，已开启在线预览${res.url ? `：${res.url}` : ''}`)
                  }
                }
              }
            }).catch(() => undefined).finally(() => {
              probing = false
            })
          }, 6_000)
          livePreviewTimer.unref?.()
        }

        // 执行前预算门禁：防止官方直连 CLI 在超预算后继续空转烧额度
        if (this.deps.checkBudget && !this.deps.checkBudget(ticket.id)) {
          this.updateStatus(triggerId, ticket.id, 'cancelled')
          this.deps.activity?.note(ticket.id, '已达到预算上限，本轮执行器调用已暂停。')
          return
        }

        const billingMode = providerRuntime?.mode === 'official'
          ? 'official_reported'
          : 'gateway'

        let result
        let turnHadTool = false
        try {
          result = await adapter.runOnce({
            id: `${assignment.id}_t${turn}`,
            cwd,
            prompt: turnPrompt,
            ...(sel.scriptId ? { scriptId: sel.scriptId } : {}),
            ...(sel.scriptParams ? { scriptParams: sel.scriptParams } : {}),
            artifactsDir: outDir,
            ...(runEnv && Object.keys(runEnv).length > 0 ? { env: runEnv } : {}),
            ...(proxyEnv && Object.keys(proxyEnv).length > 0 ? { proxyEnv } : {}),
            ...(execTimeouts !== undefined ? { timeoutMs: execTimeouts.timeoutMs, idleTimeoutMs: execTimeouts.idleTimeoutMs } : {}),
            signal: active.abort.signal,
            recoveryId,
            ...(effectiveModel ? { model: effectiveModel } : {}),
            ...(effectiveThinking ? { thinkingLevel: effectiveThinking } : {}),
            ...(resumeId ? { resumeSessionId: resumeId } : {}),
            ...(turn === 0 && extras?.forkSession ? { forkSession: true } : {}),
            ...(turn === 0 && extras?.reviewMode ? { reviewMode: true } : {}),
            ...(effectivePermission ? { permissionMode: effectivePermission } : {}),
            ...(hostMcp ? { mcpConfigPath: hostMcp.configPath } : {}),
            ...(combinedSystemPrompt && sel.runnerId === 'claude-code' ? { appendSystemPrompt: combinedSystemPrompt } : {}),
            onEvent: ev => {
              if (ev.type === 'tool_start' || ev.type === 'tool_end' || ev.type === 'diff') turnHadTool = true
              this.bridgeStreamEvent(ticket.id, triggerId, sel.runnerId, metaState, ev, active)
            },
          })
        } finally {
          if (livePreviewTimer) {
            clearInterval(livePreviewTimer)
            livePreviewTimer = undefined
          }
        }

        // 若在 runOnce 期间已被 handoff / stop / 新回合抢占中止，严禁覆写新回合写入的模型与状态
        if (active.stoppedByUser || this.running.get(ticket.id) !== active) {
          if (result.costUsd > 0 || result.usage) {
            const effectiveModel = result.model || metaState.model || sel.scriptId || sel.runnerId
            const useEstimate = billingMode === 'official_reported' && result.costUsd <= 0
            const recordedCost = useEstimate
              ? estimateOfficialCliCostUsd(effectiveModel, result.usage)
              : result.costUsd
            const missionId = this.deps.resolveMissionId?.(ticket.id)
            try {
              this.deps.ledger.record({
                at: this.nowIso(),
                ticketId: ticket.id,
                agent: `runner:${sel.runnerId}`,
                provider: sel.runnerId,
                model: effectiveModel,
                status: result.ok ? 200 : 500,
                promptHit: result.usage?.cachedTokens ?? 0,
                promptMiss: result.usage?.inputTokens ?? 0,
                completion: result.usage?.outputTokens ?? 0,
                costUsd: recordedCost,
                latencyMs: result.durationMs,
                ...(missionId ? { missionId } : {}),
                billingMode: useEstimate ? 'official_estimated' : billingMode,
              })
            } catch { /* best effort */ }
          }
          return
        }

        if (result.sessionId) metaState.sessionId = result.sessionId
        if (result.model) metaState.model = result.model
        this.updateStatus(triggerId, ticket.id, 'running', {
          ...(metaState.sessionId ? { externalSessionId: metaState.sessionId } : {}),
          ...(metaState.model ? { model: metaState.model } : {}),
        })

        if (result.costUsd > 0 || result.usage) {
          const effectiveModel = metaState.model || sel.scriptId || sel.runnerId
          const useEstimate = billingMode === 'official_reported' && result.costUsd <= 0
          const recordedCost = useEstimate
            ? estimateOfficialCliCostUsd(effectiveModel, result.usage)
            : result.costUsd
          const missionId = this.deps.resolveMissionId?.(ticket.id)
          try {
            this.deps.ledger.record({
              at: this.nowIso(),
              ticketId: ticket.id,
              agent: `runner:${sel.runnerId}`,
              provider: sel.runnerId,
              model: effectiveModel,
              status: result.ok ? 200 : 500,
              promptHit: result.usage?.cachedTokens ?? 0,
              promptMiss: result.usage?.inputTokens ?? 0,
              completion: result.usage?.outputTokens ?? 0,
              costUsd: recordedCost,
              latencyMs: result.durationMs,
              ...(missionId ? { missionId } : {}),
              billingMode: useEstimate ? 'official_estimated' : billingMode,
            })
          } catch { /* best effort */ }
          // 记录完费用后立即触发预算软预警 / 硬熔断检查
          try { this.deps.checkBudget?.(ticket.id) } catch { /* best effort */ }
        }

        if (active.stoppedByUser) return

        await publishDiscoveredPreview(turnStartedAt)

        // 被 steer() 实时中断改向：重置 AbortController，立即消费队首改向指令续跑
        if (active.steered) {
          active.steered = false
          active.abort = new AbortController()
          const steeredPrompts = this.pendingPrompts.get(ticket.id)?.splice(0) ?? []
          if (steeredPrompts.length > 0) {
            nextPrompt = steeredPrompts.join('\n\n')
            continue
          }
        }

        if (result.cancelled) {
          this.updateStatus(triggerId, ticket.id, 'cancelled')
          this.reportSafely(ticket.id, { state: 'dropped', summary: `执行器 ${sel.runnerId} 已被中止取消。` })
          return
        }

        // 若执行期间收到追问/follow_up 队列消息，先消费再交由目标门禁评估
        const queuedFollowUps = this.pendingPrompts.get(ticket.id)?.splice(0) ?? []
        if (queuedFollowUps.length > 0) {
          nextPrompt = queuedFollowUps.join('\n\n')
          continue
        }

        const fakeSuccessReason = detectFakeSuccessOutcome({
          ok: result.ok,
          stdout: result.stdout || '',
          stderr: result.stderr || '',
          artifacts: result.artifacts,
          hadSubstantiveTools: turnHadTool,
        })
        const effectiveOk = result.ok && !result.timedOut && !fakeSuccessReason
        // 任务执行状态不是独立验收。只在排除中止、改向、旧执行和假成功后记录遥测。
        if (active.stoppedByUser || this.running.get(ticket.id) !== active) return
        this.deps.goals?.()?.recordEvidence(ticket.id, {
          kind: adapter.kind === 'script' ? 'data' : 'command',
          runId: recoveryId,
          artifactVersion: 'unverified',
          passed: effectiveOk,
          summary: `[${sel.runnerId}${sel.scriptId ? `:${sel.scriptId}` : ''}·仅执行记录] ${(fakeSuccessReason || result.stdout || result.stderr || (effectiveOk ? '运行结束' : '执行失败')).slice(0, 320)}`,
        }, { source: 'runner', attemptId: attemptId ?? '' })
        const durLabel = result.durationMs >= 60_000 ? formatDurationZh(result.durationMs) : `${result.durationMs}ms`
        const statusText = effectiveOk
          ? '执行完成'
          : fakeSuccessReason
            ? '执行异常（假成功拦截）'
            : result.timedOut
              ? (result.timeoutReason === 'idle' ? '静默超时中止' : '总时长超时中止')
              : '执行失败'
        const summaryText = [
          `[${sel.runnerId}${sel.scriptId ? `:${sel.scriptId}` : ''}] ${statusText}（耗时 ${durLabel}，费用 $${result.costUsd.toFixed(4)}）`,
          fakeSuccessReason ? `拦截原因：${fakeSuccessReason}` : '',
          result.stdout ? result.stdout.slice(0, 1200) : '',
          !effectiveOk && result.stderr ? `错误输出：${result.stderr.slice(0, 600)}` : '',
          result.artifacts.length > 0 ? `生成产物：${result.artifacts.join('、')}` : '',
        ].filter(Boolean).join('\n')

        const report: WorkerReport = {
          state: effectiveOk ? 'ready' : 'failed',
          summary: summaryText,
        }

        const goals = this.deps.goals?.()
        if (!goals) {
          this.updateStatus(triggerId, ticket.id, effectiveOk ? 'completed' : 'failed')
          this.reportSafely(ticket.id, report)
          return
        }

        const decision = await goals.gate(ticket.id, report)
        if (active.stoppedByUser || this.running.get(ticket.id) !== active) return
        if (decision.action === 'pass') {
          this.updateStatus(triggerId, ticket.id, effectiveOk ? 'completed' : 'failed')
          this.reportSafely(ticket.id, report)
          return
        }
        if (decision.action === 'replace') {
          this.reportSafely(ticket.id, decision.report)
          if (decision.report.state === 'progress' && decision.reply.trim()) {
            nextPrompt = decision.reply.trim()
            this.deps.activity?.note(ticket.id, `目标门禁未达标，自动带反馈续跑第 ${turn + 2} 轮`)
            continue
          }
          this.updateStatus(triggerId, ticket.id, decision.report.state === 'ready' ? 'completed' : 'failed')
          return
        }
        // decision.action === 'reply'：按门禁反馈自动续跑下一轮
        nextPrompt = decision.reply.trim() || '请按目标门禁反馈继续完善并验证。'
        this.deps.activity?.note(ticket.id, `目标门禁要求补充修复，自动开启第 ${turn + 2} 轮`)
      }

      this.updateStatus(triggerId, ticket.id, 'failed')
      this.reportSafely(ticket.id, {
        state: 'blocked',
        summary: `执行器 ${sel.runnerId} 已连续运行 ${MAX_TURNS} 轮仍未收敛，请人工确认后续指令。`,
        question: '是否继续执行或调整约束条件？',
      })
    } finally {
      if (livePreviewTimer) {
        clearInterval(livePreviewTimer)
        livePreviewTimer = undefined
      }
      if (previewPorts.length > 0) {
        try { this.deps.releasePreviewPorts?.(ticket.id) } catch { /* ignore */ }
      }
      if (hostMcp) {
        try { hostMcp.cleanup() } catch { /* ignore */ }
      }
      if (gatewayTokenHandle) {
        try { gatewayTokenHandle.cleanup() } catch { /* ignore */ }
      }
    }
  }

  private reportSafely(ticketId: string, report: WorkerReport): void {
    try {
      this.deps.engine().report(ticketId, report)
    } catch {
      // 工单可能已结束或被人工停止
    }
  }
}
