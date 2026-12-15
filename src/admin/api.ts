/**
 * Admin 控制台 JSON API 总入口与路由编排。
 *
 * 经 SuperAgent 2.0 架构拆解后，本文件仅负责：
 * - 统一鉴权（Session Cookie / CLI Bearer Token）与 CSRF 防护；
 * - 公共与会话路由（`/health`、`/login`、`/logout`、`/me`、`/password`）；
 * - 实时看板与概览（`/live/stream`、`/overview`、`/plugins`）；
 * - 将具体领域路由分发给 `src/admin/routes/*` 模块及 `PluginRegistry` 注册的子系统插件。
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import { checkCliToken, clientIp, type AdminAuth } from './auth.ts'
import {
  AdminError,
  type AdminHost,
  type AdminSettingsChange,
  type SettingsSection,
} from './host.ts'
import {
  API_PREFIX,
  clampInt,
  clearSessionCookie,
  cookieValue,
  decodeSegment,
  handleFilesInRoot,
  header,
  invalid,
  isWrite,
  issuesOf,
  labelSummary,
  parseJsonBody,
  securityHeaders,
  sendJson,
  sessionCookie,
} from './http.ts'
import type { Options, OptionsStore } from './options.ts'
import type { EventLog } from '../ledger/events.ts'
import type { Ledger } from '../ledger/ledger.ts'
import type { ProjectService } from '../projects/service.ts'
import type { CouncilService } from '../council/service.ts'
import type { ActivityLog } from '../executor/activity.ts'
import type { PiVersionService } from '../executor/pi-versions.ts'
import type { PiLauncherMode } from '../shared/api-types.ts'
import type { AiToolVersionService } from '../executor/ai-tool-versions.ts'
import type { DevEnvService } from '../executor/dev-env.ts'
import type { GoalService } from '../goal/service.ts'
import type { ContractStore } from '../contracts/store.ts'
import type { PentestService } from '../pentest/service.ts'
import type { DirectorService } from '../director/service.ts'
import type { PluginRegistry } from '../plugins/registry.ts'
import { apiKeyAllowsRoute, type ApiKeyScope, type ApiKeyStore } from './api-keys.ts'
import type { WebhookService } from './webhooks.ts'
import type { ModelHealthTracker } from '../gateway/health.ts'
import type { ExternalMcpManager } from '../mcp/external.ts'
import type { AdminRouteDeps, AdminRouteHandler } from './routes/types.ts'
import { handleProjectsRoutes } from './routes/projects.ts'
import { handleCouncilsAndRuntimeRoutes } from './routes/councils-runtime.ts'
import { handleToolsSyncRoutes } from './routes/tools-sync.ts'
import { handleTicketsAndAuditRoutes } from './routes/tickets.ts'
import { handleDirectorRoutes } from './routes/director.ts'
import { handleSettingsAndSystemRoutes } from './routes/settings.ts'
import { handlePentestRoutes } from './routes/pentest.ts'
import { handleWorkbenchRoutes } from './routes/workbench.ts'
import { handleHubRoutes } from './routes/hub.ts'
import type { RunnerRegistry } from '../executor/runner.ts'
import type { MultiRunnerExecutor } from '../executor/runner-executor.ts'
import type { CustomPluginManager } from '../plugins/custom-loader.ts'
import type { AgentPresetStore } from '../plugins/presets.ts'
import type { SkillStore } from '../skills/store.ts'
import type { ToolSyncService } from '../tools/sync-service.ts'
import type { ProxyProbeService } from '../tools/proxy-probe.ts'

export interface CreateAdminApiOptions {
  host: AdminHost
  auth: AdminAuth
  options: OptionsStore
  ledger: Ledger
  events: EventLog
  cliToken?: string
  onPolicyOrSettingsChange?: (change: AdminSettingsChange) => void
  projects?: ProjectService
  councils?: CouncilService
  activity?: Pick<ActivityLog, 'list'> & Partial<Pick<ActivityLog, 'subscribe' | 'getTerminal' | 'note'>>
  runners?: RunnerRegistry
  multiRunner?: MultiRunnerExecutor
  piLauncherMode?: PiLauncherMode
  piVersions?: PiVersionService
  aiTools?: AiToolVersionService
  devEnv?: DevEnvService
  goals?: Pick<GoalService, 'view' | 'set' | 'cancel' | 'brief' | 'buildReceipt' | 'recordEvidence' | 'listEvidences'>
    & Partial<Pick<GoalService, 'acceptManually' | 'verifyByAi'>>
  contracts?: ContractStore
  createTicketPr?: (ticketId: string, input: { repo: string; head: string; base?: string; title: string; body: string }) => Promise<{ ok: true; url: string; number: number } | { ok: false; message: string }>
  githubToken?: () => string | undefined
  pentest?: PentestService
  director?: DirectorService
  /** 子系统插件注册中心（记忆、技能、定时调度及未来扩展插件）。 */
  plugins?: PluginRegistry
  customPlugins?: CustomPluginManager
  presets?: AgentPresetStore
  skills?: SkillStore
  /** 分权 API Key 存储（支持多 Key + Scope 精细鉴权）。 */
  apiKeys?: ApiKeyStore
  /** 模型健康追踪与熔断器。 */
  modelHealth?: ModelHealthTracker
  /** 外部 MCP 客户端管理器。 */
  externalMcp?: ExternalMcpManager
  /** 入站/出站 Webhook 联动服务。 */
  webhooks?: WebhookService
  /** 跨工具统一 MCP/SKILL 同步与服务商策略服务。 */
  toolSync?: ToolSyncService
  /** 本地代理与 BaseURL 网关可行性探测服务。 */
  proxyProbe?: ProxyProbeService
  /** 脱敏函数（用于受控诊断终端输出脱敏）。 */
  redact?: (text: string) => string
  /** 受控诊断终端默认宿主机工作目录。 */
  defaultTerminalCwd?: string
}

export type AdminApi = (req: IncomingMessage, res: ServerResponse) => Promise<boolean>

interface AdminAlert {
  level: 'info' | 'warn' | 'error'
  code: string
  text: string
  link?: string
}

interface AuthState {
  authenticated: boolean
  via: 'cookie' | 'bearer' | 'apikey' | 'none'
  token?: string
  apiKeyId?: string
  apiKeyScopes?: ApiKeyScope[]
}

const LoginSchema = z.object({ password: z.string().min(1, '请输入口令') }).strict()
const PasswordSchema = z.object({
  old: z.string().min(1, '请输入当前口令'),
  new: z.string().min(1, '请输入新口令'),
}).strict()
const CreateApiKeySchema = z.object({
  name: z.string().trim().min(1, '请填写名称').max(80),
  scopes: z.array(z.enum(['read', 'tickets', 'projects', 'director', 'admin'])).min(1, '请至少选择一个权限范围').max(5),
  expiresInDays: z.number().int().min(1).max(3650).optional(),
}).strict()

const SECTION_NAMES: Record<SettingsSection, string> = {
  policy: '受理规则',
  executor: '执行配置',
  models: '模型',
  budget: '预算设置',
  pause: '接单开关',
  feishu: '飞书设置',
  qq: 'QQ 机器人设置',
  preview: '预览设置',
  projects: '项目设置',
  github: 'GitHub 设置',
  email: '邮箱设置',
  wechat: '微信设置',
  council: '会商设置',
  collab: '协作设置',
  goal: '目标设置',
  web: '搜索设置',
  ssh: 'SSH 连接',
  director: 'SA助手',
  proxy: '网络代理',
  mcp: '外部 MCP',
  webhooks: 'Webhook 联动',
}

function noteFor(section: SettingsSection, changed: string[], paused?: boolean): string {
  switch (section) {
    case 'executor':
      return changed.some(k => k === 'executor.maxWorkers' || k === 'executor.idleTimeoutMin' || k === 'executor.runnerTimeoutSec' || k === 'executor.defaultPermissionMode')
        ? '执行配置已保存并立即生效：正在运行的任务不会被打断，新回合按最新并发上限、超时与权限策略执行。'
        : '执行配置已保存；新的参数会在下一次启动任务时生效。'
    case 'models': return '模型设置已保存，新的调用立即使用新设置。'
    case 'budget': return '预算设置已保存并立即生效。'
    case 'feishu': return '飞书设置已保存，新收到的消息立即按新设置处理。'
    case 'qq': return 'QQ 机器人设置已保存，长连接与推送按钮策略立即按新设置生效。'
    case 'preview': return '预览设置已保存；已有的预览链接不会变，新启动的任务按新端口池分配。'
    case 'projects': return '项目设置已保存；下一次上传和解压按新上限执行，正在进行的任务不受影响。'
    case 'github': return 'GitHub 设置已保存；下一次启动任务时，启用的令牌会自动授权给新票。'
    case 'email': return '邮箱设置已保存，新收到的邮件立即按新设置处理。'
    case 'wechat': return '微信设置已保存，新收到的消息和推送立即按新设置生效。'
    case 'director': return 'SA助手设置已保存并立即生效。'
    case 'council': return '会商设置已保存；之后召集的会商按新角色、轮数和字数执行，正在进行的会商不受影响。'
    case 'collab': return '协作设置已保存；任务下一次启动执行者时按新角色和上限执行，正在进行的这一轮不受影响。'
    case 'goal': return '目标设置已保存；之后设定的目标按新的默认上限，判定模型和命令超时从下一次检查起生效。'
    case 'ssh': return 'SSH 连接已保存；任务下一次启动执行者时生效。'
    case 'proxy': return '代理设置已保存；GitHub、宿主机命令、联网搜索立即生效，容器任务从下一次启动执行者时生效。'
    case 'mcp': return '外部 MCP 配置已保存；SA助手下次发现或调用工具时立即生效。'
    case 'webhooks': return 'Webhook 联动配置已保存；新的入站触发与出站推送立即生效。'
    case 'web': return '搜索设置已保存；后端顺序和额度立即生效，开关从任务下一次启动执行者时生效。'
    case 'policy': return '受理规则已保存；新收到的消息按新规则判断，正在运行的任务不受影响。'
    case 'pause': return paused ? '已暂停接单；新任务会留在队列里，恢复后才会开始。' : '已恢复接单，新任务会正常受理。'
  }
}

function buildAlerts(facts: ReturnType<AdminHost['overview']>, budget: Options['budget'], todayUsd: number, generatedPassword: boolean): AdminAlert[] {
  const alerts: AdminAlert[] = []
  for (const ticket of facts.attentionTickets.slice(0, 5)) {
    const what = ticket.kind === 'failed' ? '失败了' : ticket.kind === 'blocked' ? '被卡住了' : '的消息没能送达'
    alerts.push({
      level: 'warn',
      code: `ticket.${ticket.kind}`,
      text: `任务「${ticket.title}」${what}，需要你处理。`,
      link: `#/tickets/${encodeURIComponent(ticket.id)}`,
    })
  }
  if (budget.enabled && budget.dailyUsd > 0) {
    const warnRatio = typeof budget.softWarnRatio === 'number' ? budget.softWarnRatio : 0.8
    if (todayUsd >= budget.dailyUsd) {
      alerts.push({
        level: 'error',
        code: 'budget.blocked',
        text: `今日费用 $${todayUsd.toFixed(4)} 已达到上限 $${budget.dailyUsd.toFixed(2)}，新的调用会被拦截。`,
        link: '#/settings/budget',
      })
    } else if (todayUsd >= budget.dailyUsd * warnRatio) {
      alerts.push({
        level: 'warn',
        code: 'budget.warning',
        text: `今日费用已用掉预算的 ${Math.round((todayUsd / budget.dailyUsd) * 100)}%，接近上限。`,
        link: '#/settings/budget',
      })
    }
  }
  if (facts.upstream.checkedAt !== undefined && !facts.upstream.ok) {
    alerts.push({ level: 'error', code: 'upstream.failed', text: '上游 AI 服务最近一次调用失败，请检查地址、模型或密钥。', link: '#/settings/models' })
  }
  if (facts.host.diskFreeGb < 10) {
    alerts.push({ level: 'warn', code: 'host.disk', text: `磁盘只剩 ${Math.round(facts.host.diskFreeGb)} GB，建议清理旧任务的工作区。`, link: '#/system' })
  }
  if (facts.paused) {
    alerts.push({ level: 'warn', code: 'policy.paused', text: '接单已暂停，新任务不会被受理。', link: '#/settings/policy' })
  }
  if (generatedPassword) {
    alerts.push({ level: 'warn', code: 'auth.generated', text: '你还在使用自动生成的管理口令，请尽快修改成只有你知道的口令。', link: '#/settings/account' })
  }
  const rank = { error: 0, warn: 1, info: 2 }
  alerts.sort((a, b) => rank[a.level] - rank[b.level])
  return alerts
}

const ROUTE_MODULES: readonly AdminRouteHandler[] = [
  handleProjectsRoutes,
  handleToolsSyncRoutes,
  handleCouncilsAndRuntimeRoutes,
  handleTicketsAndAuditRoutes,
  handleWorkbenchRoutes,
  handleHubRoutes,
  handleDirectorRoutes,
  handleSettingsAndSystemRoutes,
  handlePentestRoutes,
]

export function createAdminApi(options: CreateAdminApiOptions): AdminApi {
  const { host, auth, options: store, ledger, events, cliToken, onPolicyOrSettingsChange, goals, plugins } = options

  /** 汇总供 `/api/live/stream` 与 `/api/overview` 共享消费的实时扩展态势（SA 助手/待审批/插件/模型熔断/通道状态）。 */
  const collectExtendedTelemetry = (): Record<string, unknown> => {
    const plugSnaps = plugins?.collectBoardSnapshots() ?? {}
    const missionsSnap = plugSnaps.missions as {
      missions?: { running: number; waitingApproval: number; failed: number; active: Array<{ id: string; title: string; status: string; doneNodes: number; totalNodes: number }> }
      approvalNodes?: Array<{ missionId: string; missionTitle: string; nodeKey: string; nodeTitle: string; planVersion: number; prompt?: string }>
    } | undefined
    const schedulesSnap = plugSnaps.scheduler as {
      schedules?: { enabledCount: number; errorCount: number; nextRun?: { id: string; name: string; nextRunAt: string }; recentErrors: Array<{ id: string; name: string; lastSummary: string }> }
    } | undefined
    const evolutionSnap = plugSnaps.evolution as {
      evolutionItems?: Array<{ kind: 'skill_candidate' | 'plugin_proposal'; id: string; title: string; summary: string; version?: number; riskTags?: string[] }>
    } | undefined
    const remoteSnap = plugSnaps['remote-nodes'] as {
      remoteNodes?: { online: number; offline: number; queuedJobs: number }
    } | undefined

    // 1. SA 助手活跃轮次与待确认高危操作
    let directorSummary: { busyCount: number; busySessions: Array<{ sessionId: string; title: string; channel: string; startedAt: string }>; pendingFollowups: number } | undefined
    let directorActions: Array<{ id: string; sessionId: string; toolName: string; summary: string; expiresAt: string; rememberable?: boolean; rememberScopeSummary?: string }> = []
    if (options.director) {
      try {
        directorSummary = options.director.activeTurnSummary()
        directorActions = options.director.listPendingActions(undefined, true).slice(0, 10).map(a => ({
          id: a.id,
          sessionId: a.sessionId,
          toolName: a.toolName,
          summary: a.summary.slice(0, 200),
          expiresAt: a.expiresAt,
          ...(a.meta?.rememberable ? { rememberable: true } : {}),
          ...(a.meta?.rememberScopeSummary ? { rememberScopeSummary: a.meta.rememberScopeSummary } : {}),
        }))
      } catch { /* ignore */ }
    }

    // 2. AI 密钥申请（通过 listSecrets O(1) 判定是否已录入密钥库，杜绝假批准）
    let secretRequests: Array<{ id: string; ticketId: string; ticketTitle: string; name: string; why: string; existsInVault: boolean }> = []
    try {
      const pendingSecrets = host.secretRequests().filter(r => r.status === 'pending').slice(0, 10)
      if (pendingSecrets.length > 0) {
        const storedNames = new Set(host.listSecrets().map(s => s.name))
        secretRequests = pendingSecrets.map(r => ({
          id: r.id,
          ticketId: r.ticketId,
          ticketTitle: r.ticketTitle,
          name: r.name,
          why: r.why.slice(0, 200),
          existsInVault: storedNames.has(r.name),
        }))
      }
    } catch { /* ignore */ }

    const missionNodes = missionsSnap?.approvalNodes ?? []
    const evolutionItems = evolutionSnap?.evolutionItems ?? []
    const approvalsTotal = directorActions.length + missionNodes.length + secretRequests.length + evolutionItems.length

    // 3. 模型健康与熔断器摘要
    let modelHealth: { openCircuits: Array<{ ref: string; openUntil?: string; lastError?: string }>; halfOpenCount: number; degradedCount: number } | undefined
    if (options.modelHealth) {
      try {
        const list = options.modelHealth.snapshot()
        const openCircuits = list
          .filter(m => m.circuitState === 'open')
          .slice(0, 8)
          .map(m => ({
            ref: m.ref,
            ...(m.openUntil ? { openUntil: m.openUntil } : {}),
            ...(m.lastError ? { lastError: m.lastError.slice(0, 160) } : {}),
          }))
        const halfOpenCount = list.filter(m => m.circuitState === 'half_open').length
        const degradedCount = list.filter(m => m.circuitState === 'closed' && m.calls24h >= 3 && m.successRate < 0.7).length
        modelHealth = { openCircuits, halfOpenCount, degradedCount }
      } catch { /* ignore */ }
    }

    // 4. 外部通道异常摘要（仅输出存在异常的启用通道）
    const channelErrors: Array<{ channel: 'feishu' | 'qq' | 'wechat' | 'email'; message: string; canReconnect: boolean }> = []
    const pubOpts = store.getPublic()
    try {
      if (pubOpts.feishu.enabled) {
        const fs = host.feishuStatus()
        if (fs.state === 'error' || (fs.lastError && fs.state !== 'connected')) {
          channelErrors.push({ channel: 'feishu', message: (fs.lastError || '飞书通道未连接').slice(0, 160), canReconnect: true })
        }
      }
    } catch { /* ignore */ }
    try {
      if (pubOpts.qq?.enabled && host.qqStatus) {
        const qs = host.qqStatus()
        if (qs.state === 'error' || (qs.lastError && qs.state !== 'connected')) {
          channelErrors.push({ channel: 'qq', message: (qs.lastError || 'QQ 通道未连接').slice(0, 160), canReconnect: Boolean(host.reconnectQq) })
        }
      }
    } catch { /* ignore */ }
    try {
      if (pubOpts.wechat?.enabled && host.wechatStatus) {
        const ws = host.wechatStatus()
        if (ws.state === 'error' || (ws.lastError && ws.state !== 'connected')) {
          channelErrors.push({ channel: 'wechat', message: (ws.lastError || '微信通道异常').slice(0, 160), canReconnect: false })
        }
      }
    } catch { /* ignore */ }
    try {
      if (pubOpts.email.enabled) {
        const es = host.emailStatus()
        if (es.state === 'error' || (es.lastError && es.state !== 'connected')) {
          channelErrors.push({ channel: 'email', message: (es.lastError || '邮箱轮询异常').slice(0, 160), canReconnect: false })
        }
      }
    } catch { /* ignore */ }

    return {
      ...(directorSummary ? { director: directorSummary } : {}),
      approvals: {
        total: approvalsTotal,
        directorActions,
        missionNodes,
        secretRequests,
        ...(evolutionItems.length > 0 ? { evolutionItems } : {}),
      },
      ...(missionsSnap?.missions ? { missions: missionsSnap.missions } : {}),
      ...(schedulesSnap?.schedules ? { schedules: schedulesSnap.schedules } : {}),
      ...(modelHealth ? { modelHealth } : {}),
      ...(channelErrors.length > 0 ? { channels: { errors: channelErrors } } : {}),
      ...(remoteSnap?.remoteNodes ? { remoteNodes: remoteSnap.remoteNodes } : {}),
    }
  }

  /** 短 TTL 共享看板快照，防止多个并发 SSE 标签页重复查库。 */
  let cachedBoard: { at: number; body: string } | undefined
  const boardSnapshotJson = (): string => {
    const nowMs = Date.now()
    if (cachedBoard && nowMs - cachedBoard.at < 150) return cachedBoard.body
    const facts = host.overview()
    const totals = ledger.dayTotals()
    const budget = store.getPublic().budget
    const budgetUsedPct = budget.enabled && budget.dailyUsd > 0 ? totals.usd / budget.dailyUsd : 0
    const open = host.listTickets({ status: 'open', limit: 60, offset: 0 }).items.map(labelSummary).map(item => {
      const goal = goals?.brief(item.id)
      return goal ? { ...item, goal } : item
    })
    const ended = host.listTickets({ status: 'ended', limit: 8, offset: 0 }).items.map(labelSummary)
    const body = JSON.stringify({
      paused: facts.paused,
      slots: facts.slots,
      tickets: facts.tickets,
      usage: {
        todayUsd: totals.usd,
        todayCalls: totals.calls,
        dailyBudgetUsd: budget.dailyUsd,
        perTicketBudgetUsd: budget.perTicketUsd,
        perMissionBudgetUsd: budget.perMissionUsd,
        softWarnRatio: budget.softWarnRatio,
        budgetEnabled: budget.enabled,
        budgetUsedPct,
      },
      host: facts.host,
      upstream: facts.upstream,
      runningSteps: facts.runningSteps ?? [],
      open,
      ended,
      alerts: buildAlerts(facts, budget, totals.usd, !devAutoAuthEnabled() && auth.usingGeneratedPassword),
      ...collectExtendedTelemetry(),
    })
    cachedBoard = { at: nowMs, body }
    return body
  }

  function devAutoAuthEnabled(): boolean {
    return process.env.SA_DEV_AUTO_AUTH === '1' && !process.env.SA_ADMIN_PASSWORD
  }

  function authenticate(req: IncomingMessage): AuthState {
    const authHeader = header(req, 'authorization')
    if (checkCliToken(cliToken ?? '', authHeader)) return { authenticated: true, via: 'bearer' }
    if (options.apiKeys) {
      const apiKey = options.apiKeys.verifyHeader(authHeader)
      if (apiKey) return { authenticated: true, via: 'apikey', apiKeyId: apiKey.id, apiKeyScopes: apiKey.scopes }
    }
    const token = cookieValue(header(req, 'cookie'), 'sa_session')
    if (token !== undefined && auth.verify(token)) return { authenticated: true, via: 'cookie', token }
    if (devAutoAuthEnabled()) return { authenticated: true, via: 'cookie' }
    return { authenticated: false, via: 'none' }
  }

  function csrfOk(req: IncomingMessage, state: AuthState): boolean {
    if (state.via === 'bearer' || state.via === 'apikey') return true
    const contentType = header(req, 'content-type').toLowerCase()
    const simpleBody = /^application\/json(\s*;|$)/.test(contentType) || /^application\/octet-stream(\s*;|$)/.test(contentType)
    return header(req, 'x-sa-request') === '1' && simpleBody
  }

  function recordSettings(section: SettingsSection, changed: string[], text: string): void {
    try { events.add({ kind: 'admin.settings', level: 'info', text, data: { section, changed } }) }
    catch { /* 已持久化，审计失败不翻转结果 */ }
  }

  function notify(change: AdminSettingsChange): void {
    try { onPolicyOrSettingsChange?.(change) }
    catch { /* 缓存刷新失败不影响已落盘配置 */ }
  }

  function finishSettings(res: ServerResponse, section: SettingsSection, changed: string[], extra: Record<string, unknown> = {}): void {
    if (changed.length > 0) {
      recordSettings(section, changed, `修改了${SECTION_NAMES[section]}：${changed.join('、')}`)
      notify({ section, changed, ...(section === 'policy' ? { policy: host.getPolicy() } : {}) })
    }
    sendJson(res, 200, {
      ok: true,
      changed,
      ...(changed.length > 0 ? { note: noteFor(section, changed) } : {}),
      ...extra,
    })
  }

  function handleFiles(res: ServerResponse, id: string, requested: string, raw = false, download = false): void {
    const root = host.workspaceRoot(id)
    if (root === undefined) { sendJson(res, 404, { error: 'not_found', message: '找不到这张任务票。' }); return }
    handleFilesInRoot(res, root, requested, raw, download)
  }

  const deps: AdminRouteDeps = {
    host,
    auth,
    store,
    ledger,
    events,
    ...(options.projects ? { projects: options.projects } : {}),
    ...(options.councils ? { councils: options.councils } : {}),
    ...(options.activity ? { activity: options.activity } : {}),
    ...(options.runners ? { runners: options.runners } : {}),
    ...(options.multiRunner ? { multiRunner: options.multiRunner } : {}),
    ...(options.piLauncherMode ? { piLauncherMode: options.piLauncherMode } : {}),
    ...(options.piVersions ? { piVersions: options.piVersions } : {}),
    ...(options.aiTools ? { aiTools: options.aiTools } : {}),
    ...(options.devEnv ? { devEnv: options.devEnv } : {}),
    ...(options.goals ? { goals: options.goals } : {}),
    ...(options.contracts ? { contracts: options.contracts } : {}),
    ...(options.createTicketPr ? { createTicketPr: options.createTicketPr } : {}),
    ...(options.githubToken ? { githubToken: options.githubToken } : {}),
    ...(options.pentest ? { pentest: options.pentest } : {}),
    ...(options.director ? { director: options.director } : {}),
    ...(plugins ? { plugins } : {}),
    ...(options.customPlugins ? { customPlugins: options.customPlugins } : {}),
    ...(options.presets ? { presets: options.presets } : {}),
    ...(options.skills ? { skills: options.skills } : {}),
    ...(options.apiKeys ? { apiKeys: options.apiKeys } : {}),
    ...(options.modelHealth ? { modelHealth: options.modelHealth } : {}),
    ...(options.externalMcp ? { externalMcp: options.externalMcp } : {}),
    ...(options.webhooks ? { webhooks: options.webhooks } : {}),
    ...(options.toolSync ? { toolSync: options.toolSync } : {}),
    ...(options.proxyProbe ? { proxyProbe: options.proxyProbe } : {}),
    ...(options.redact ? { redact: options.redact } : {}),
    ...(options.defaultTerminalCwd ? { defaultTerminalCwd: options.defaultTerminalCwd } : {}),
    recordSettings,
    notify,
    finishSettings,
    noteFor,
    handleFiles,
  }

  const CHROME_EXT_ORIGIN_RE = /^chrome-extension:\/\/[a-z]{32}$/

  function applyExtensionCors(req: IncomingMessage, res: ServerResponse): boolean {
    const origin = header(req, 'origin')
    if (!origin || !CHROME_EXT_ORIGIN_RE.test(origin)) return false
    res.setHeader('access-control-allow-origin', origin)
    res.setHeader('access-control-allow-credentials', 'true')
    res.setHeader('access-control-allow-methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS')
    res.setHeader('access-control-allow-headers', 'content-type, authorization, x-sa-request, accept')
    res.setHeader('vary', 'Origin')
    return true
  }

  async function handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const method = (req.method ?? 'GET').toUpperCase()
    const isExtOrigin = applyExtensionCors(req, res)
    if (method === 'OPTIONS' && isExtOrigin) {
      res.writeHead(204, securityHeaders())
      res.end()
      return
    }
    const route = url.pathname.slice(API_PREFIX.length) || '/'
    const isHealth = route === '/health' && method === 'GET'
    const isLogin = route === '/login' && method === 'POST'
    // 外部回调/Webhook 路由自行验证 OAuth CSRF state 或 HMAC-SHA256/Secret 签名
    const isSelfVerifiedWebhook =
      (route === '/connectors/oauth/callback' && method === 'GET')
      || (route === '/im/telegram/webhook' && method === 'POST')
      || (route === '/im/slack/events' && method === 'POST')
      || (route === '/im/whatsapp/webhook' && (method === 'GET' || method === 'POST'))
    const state = authenticate(req)

    if (!isHealth && !isLogin && !isSelfVerifiedWebhook) {
      if (!state.authenticated) { sendJson(res, 401, { error: 'unauthorized', message: '请先登录后台。' }); return }
      if (state.via === 'apikey' && state.apiKeyScopes && !apiKeyAllowsRoute(state.apiKeyScopes, route, method)) {
        sendJson(res, 403, { error: 'forbidden', message: '当前 API Key 的权限范围不允许访问该接口。' })
        return
      }
      if (isWrite(method) && !csrfOk(req, state)) {
        sendJson(res, 403, { error: 'csrf', message: '请求缺少防止跨站伪造的标记，请刷新页面后重试。' })
        return
      }
    } else if (!isSelfVerifiedWebhook && isWrite(method) && !csrfOk(req, state)) {
      sendJson(res, 403, { error: 'csrf', message: '请求缺少防止跨站伪造的标记，请刷新页面后重试。' })
      return
    }

    // 公共与会话路由
    if (isHealth) { sendJson(res, 200, { ok: true, uptimeSec: host.info().uptimeSec }); return }
    if (isLogin) {
      const parsed = LoginSchema.safeParse(await parseJsonBody(req))
      if (!parsed.success) { invalid(res, issuesOf(parsed.error)); return }
      const ip = clientIp(req.socket.remoteAddress, req.headers['x-forwarded-for'])
      const result = auth.login(ip, parsed.data.password)
      if (!result.ok) {
        const retry = result.retryAfterSec === undefined ? {} : { retryAfterSec: result.retryAfterSec }
        const headers: Record<string, string> = {}
        if (result.retryAfterSec !== undefined) headers['retry-after'] = String(result.retryAfterSec)
        try {
          events.add({
            kind: 'admin.login_failed',
            level: 'warn',
            text: result.reason === 'locked' ? '登录尝试过多，已暂时锁定' : '有登录尝试但口令不正确',
            data: { reason: result.reason, ip },
          })
        } catch { /* best effort */ }
        if (result.reason === 'bad_password') {
          sendJson(res, 401, { error: 'bad_password', message: '口令不正确。' }, headers)
        } else {
          sendJson(res, 429, {
            error: result.reason,
            message: result.reason === 'locked' ? '尝试次数过多，请稍后再试。' : '登录尝试太频繁，请稍后再试。',
            ...retry,
          }, headers)
        }
        return
      }
      sendJson(res, 200, { ok: true }, { 'set-cookie': sessionCookie(result.token, req) })
      return
    }
    if (route === '/logout' && method === 'POST') {
      if (state.token !== undefined) auth.logout(state.token)
      sendJson(res, 200, { ok: true }, { 'set-cookie': clearSessionCookie(req) })
      return
    }
    if (route === '/me' && method === 'GET') {
      sendJson(res, 200, { authenticated: true, usingGeneratedPassword: !devAutoAuthEnabled() && auth.usingGeneratedPassword })
      return
    }
    if (route === '/password' && method === 'POST') {
      const parsed = PasswordSchema.safeParse(await parseJsonBody(req))
      if (!parsed.success) { invalid(res, issuesOf(parsed.error)); return }
      const result = auth.changePassword(parsed.data.old, parsed.data.new)
      if (!result.ok) {
        sendJson(res, 400, result.reason === 'bad_password'
          ? { error: 'bad_password', message: '当前口令不正确。' }
          : { error: 'too_short', message: '新口令至少需要 10 位。' })
        return
      }
      try { events.add({ kind: 'admin.password', level: 'warn', text: '管理口令已修改，所有登录已失效' }) }
      catch { /* best effort */ }
      sendJson(res, 200, { ok: true, relogin: true }, { 'set-cookie': clearSessionCookie(req) })
      return
    }

    // 实时看板 SSE 与概览
    if (route === '/live/stream' && method === 'GET') {
      res.writeHead(200, {
        ...securityHeaders(),
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store, no-transform',
        'x-accel-buffering': 'no',
        connection: 'keep-alive',
      })
      let previous = ''
      let beat = 0
      let seq = 0
      let coalesceTimer: ReturnType<typeof setTimeout> | undefined
      const push = (canPing = false): void => {
        if (res.writableEnded || res.destroyed) return
        const body = boardSnapshotJson()
        if (body !== previous) {
          previous = body
          seq += 1
          const withNow = `{"now":${JSON.stringify(new Date().toISOString())},${body.slice(1)}`
          res.write(`id: ${seq}\nevent: board\ndata: ${withNow}\n\n`)
          beat = 0
        } else if (canPing && ++beat % 5 === 0) {
          res.write(': ping\n\n')
        }
      }
      const schedulePush = (): void => {
        cachedBoard = undefined
        if (coalesceTimer || res.writableEnded || res.destroyed) return
        coalesceTimer = setTimeout(() => {
          coalesceTimer = undefined
          try { push(false) } catch { /* keep stream */ }
        }, 150)
        coalesceTimer.unref()
      }
      const LIVE_EVENT_PREFIXES = ['secret.', 'mission.', 'scheduler.', 'models.', 'admin.settings', 'plugin.', 'skill.', 'director.', 'ticket.', 'channel.', 'policy.']
      const unsubscribeActivity = options.activity?.subscribe?.('*', () => schedulePush())
      const unsubscribeEvents = events.onAdd?.(ev => {
        if (LIVE_EVENT_PREFIXES.some(p => ev.kind.startsWith(p))) {
          plugins?.invalidateBoardSnapshots()
          schedulePush()
        }
      })
      const unsubscribeDirectorTurn = options.director?.onTurnStateChange?.(() => schedulePush())
      const hasRealtimeSub = Boolean(unsubscribeActivity || unsubscribeEvents || unsubscribeDirectorTurn)
      res.write('retry: 3000\n\n')
      try { push(false) } catch { /* next tick */ }
      const fallbackMs = hasRealtimeSub ? 3000 : 1000
      const timer = setInterval(() => {
        try {
          if (hasRealtimeSub) {
            push(true)
          } else {
            if (res.writableEnded || res.destroyed) return
            const body = boardSnapshotJson()
            if (body !== previous) {
              previous = body
              seq += 1
              const withNow = `{"now":${JSON.stringify(new Date().toISOString())},${body.slice(1)}`
              res.write(`id: ${seq}\nevent: board\ndata: ${withNow}\n\n`)
              beat = 0
            } else if (++beat % 15 === 0) {
              res.write(': ping\n\n')
            }
          }
        } catch { /* keep stream */ }
      }, fallbackMs)
      timer.unref()
      const stopStream = (): void => {
        clearInterval(timer)
        if (coalesceTimer) { clearTimeout(coalesceTimer); coalesceTimer = undefined }
        unsubscribeActivity?.()
        unsubscribeEvents?.()
        unsubscribeDirectorTurn?.()
      }
      res.on('close', stopStream)
      res.on('error', stopStream)
      return
    }
    if (route === '/overview' && method === 'GET') {
      const facts = host.overview()
      const info = host.info()
      const totals = ledger.dayTotals()
      const budget = store.getPublic().budget
      const budgetUsedPct = budget.enabled && budget.dailyUsd > 0 ? totals.usd / budget.dailyUsd : 0
      sendJson(res, 200, {
        now: new Date().toISOString(),
        uptimeSec: info.uptimeSec,
        version: info.version,
        paused: facts.paused,
        acceptMode: facts.acceptMode,
        slots: facts.slots,
        tickets: facts.tickets,
        usage: {
          todayUsd: totals.usd,
          todayCalls: totals.calls,
          cacheHitRate: totals.hitRate,
          dailyBudgetUsd: budget.dailyUsd,
          perTicketBudgetUsd: budget.perTicketUsd,
          perMissionBudgetUsd: budget.perMissionUsd,
          softWarnRatio: budget.softWarnRatio,
          budgetEnabled: budget.enabled,
          budgetUsedPct,
        },
        host: facts.host,
        upstream: facts.upstream,
        ...(facts.runningSteps ? { runningSteps: facts.runningSteps } : {}),
        alerts: buildAlerts(facts, budget, totals.usd, !devAutoAuthEnabled() && auth.usingGeneratedPassword),
        ...collectExtendedTelemetry(),
        recent: events.recent(15),
      })
      return
    }

    // 全局跨模块搜索（工单 / SA助手消息 / 项目 / 记忆 / 活动日志）
    if (route === '/search' && method === 'GET') {
      const q = (url.searchParams.get('q') ?? '').trim()
      const perGroup = clampInt(url.searchParams.get('limit'), 8, 1, 30)
      if (!q) {
        sendJson(res, 200, { query: '', tickets: [], director: [], projects: [], events: [], memories: [] })
        return
      }
      const lq = q.toLowerCase()
      const tickets = host.listTickets({ status: 'all', q, limit: perGroup, offset: 0 }).items.map(labelSummary)
      const directorHits = options.director ? options.director.searchMessages(q, perGroup) : []
      const projectHits = options.projects
        ? options.projects.list()
          .filter(p => `${p.id} ${p.name}`.toLowerCase().includes(lq))
          .slice(0, perGroup)
          .map(p => ({ id: p.id, name: p.name, status: p.status, files: p.files }))
        : []
      const eventHits = events.recent(200)
        .filter(ev => `${ev.kind} ${ev.text}`.toLowerCase().includes(lq))
        .slice(0, perGroup)
      let memoryHits: unknown[] = []
      if (plugins) {
        try {
          const hit = await plugins.dispatchDirectorQuery(
            'memory_recall',
            { query: q, limit: perGroup },
            { sessionId: '', channel: 'web', userId: 'console' },
          )
          if (hit.matched && hit.result && typeof hit.result === 'object') {
            const items = (hit.result as { items?: unknown }).items
            if (Array.isArray(items)) memoryHits = items.slice(0, perGroup)
          }
        } catch { /* ignore */ }
      }
      sendJson(res, 200, {
        query: q,
        tickets,
        director: directorHits,
        projects: projectHits,
        events: eventHits,
        memories: memoryHits,
      })
      return
    }

    // 分权 API Key 管理（仅会话登录 / CLI Token / admin 作用域 Key 可访问）
    if (route === '/api-keys' && method === 'GET') {
      sendJson(res, 200, { items: options.apiKeys ? options.apiKeys.list() : [] })
      return
    }
    if (route === '/api-keys' && method === 'POST') {
      if (!options.apiKeys) {
        sendJson(res, 404, { error: 'not_found', message: '当前实例未启用 API Key 存储。' })
        return
      }
      const parsed = CreateApiKeySchema.safeParse(await parseJsonBody(req))
      if (!parsed.success) { invalid(res, issuesOf(parsed.error)); return }
      try {
        const created = options.apiKeys.create(parsed.data)
        try {
          events.add({
            kind: 'admin.api_key_created',
            level: 'info',
            text: `创建了 API Key「${created.item.name}」（作用域：${created.item.scopes.join(', ')}）`,
            data: { id: created.item.id, scopes: created.item.scopes },
          })
        } catch { /* best effort */ }
        sendJson(res, 201, { ok: true, key: created.key, item: created.item })
      } catch (error) {
        sendJson(res, 400, { error: 'invalid', message: error instanceof Error ? error.message : String(error) })
      }
      return
    }
    const apiKeyMatch = /^\/api-keys\/([^/]+)$/.exec(route)
    if (apiKeyMatch !== null && method === 'DELETE') {
      const id = decodeSegment(apiKeyMatch[1] ?? '')
      if (!id || !options.apiKeys || !options.apiKeys.revoke(id)) {
        sendJson(res, 404, { error: 'not_found', message: '找不到这个 API Key。' })
        return
      }
      try {
        events.add({ kind: 'admin.api_key_revoked', level: 'warn', text: `吊销了 API Key：${id}`, data: { id } })
      } catch { /* best effort */ }
      sendJson(res, 200, { ok: true, id })
      return
    }

    // 已加载子系统插件清单与热启停控制（停用后路由、工具、导航与后台任务同步退出）
    if (route === '/plugins' && method === 'GET') {
      sendJson(res, 200, { items: plugins ? plugins.list() : [] })
      return
    }
    const pluginToggle = /^\/plugins\/([^/]+)$/.exec(route)
    if (pluginToggle !== null && method === 'PUT') {
      const id = decodeSegment(pluginToggle[1] ?? '')
      if (!id || !plugins) { sendJson(res, 404, { error: 'not_found', message: '找不到这个插件。' }); return }
      const body = await parseJsonBody(req)
      const parsed = z.object({ enabled: z.boolean() }).strict().safeParse(body)
      if (!parsed.success) { invalid(res, issuesOf(parsed.error)); return }
      const updated = await plugins.setEnabled(id, parsed.data.enabled)
      if (!updated) { sendJson(res, 404, { error: 'not_found', message: '找不到这个插件。' }); return }
      try {
        events.add({
          kind: 'plugin.toggled',
          level: 'info',
          text: `${parsed.data.enabled ? '启用' : '停用'}插件「${updated.name}」(${updated.id})`,
          data: { pluginId: updated.id, enabled: updated.enabled },
        })
      } catch { /* ignore */ }
      sendJson(res, 200, { ok: true, item: updated })
      return
    }

    // 优先派发给已注册子系统插件（记忆、技能、定时调度等扩展）
    if (plugins) {
      const handled = await plugins.handleRoute({
        req,
        res,
        url,
        method,
        route,
        events,
        sendJson,
        parseJsonBody,
        invalid,
        decodeSegment,
        clampInt,
      })
      if (handled) return
    }

    // 分发给内置领域路由模块
    const routeReq = { req, res, url, method, route }
    for (const moduleHandler of ROUTE_MODULES) {
      if (await moduleHandler(deps, routeReq)) return
    }

    if (!process.env.VITEST) {
      console.warn(`superagentd: [404:api] ${method} ${url.pathname}`)
    }
    sendJson(res, 404, { error: 'not_found', message: '没有这个接口。' })
  }

  return async (req, res) => {
    let url: URL
    try { url = new URL(req.url ?? '/', 'http://admin.invalid') } catch { return false }
    if (url.pathname !== API_PREFIX && !url.pathname.startsWith(`${API_PREFIX}/`)) return false
    try {
      await handle(req, res, url)
    } catch (error) {
      if (res.headersSent) {
        if (!res.writableEnded) res.destroy()
        return true
      }
      if (error instanceof AdminError) {
        sendJson(res, error.status, {
          error: error.code,
          message: error.message,
          ...(error.issues === undefined ? {} : { issues: error.issues }),
        })
        return true
      }
      console.error(`superagentd: admin api ${req.method ?? 'GET'} ${url.pathname} failed:`, error)
      sendJson(res, 500, { error: 'internal', message: '后台处理请求时出错了，请稍后重试。' })
    }
    return true
  }
}
