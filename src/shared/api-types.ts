/**
 * 前后端共享的 API 契约类型定义（纯类型，零运行时开销）。
 *
 * 供后端 `src/admin/*`、`src/memory/*`、`src/skills/*`、`src/scheduler/*`、`src/plugins/*`
 * 与前端 `web/src/*` 共同引用，逐步消除跨端 `any` 漂移。
 */

export type PluginCategory = 'office' | 'coding' | 'planning' | 'design' | 'core' | 'integration' | 'custom'

/** 已加载子系统插件的运行态摘要。 */
export interface PluginDescriptor {
  id: string
  name: string
  description: string
  version: string
  enabled: boolean
  category?: PluginCategory
  source?: 'builtin' | 'custom'
  routesPrefix?: string
  directorActions: string[]
  workerTools: string[]
}

/** 三层长期记忆作用域。 */
export type MemoryScope = 'user' | 'project' | 'ticket'

/** 记忆条目分类。 */
export type MemoryKind = 'preference' | 'fact' | 'pitfall' | 'decision' | 'retro'

/** 记忆可见受众级别。 */
export type MemoryAudience = 'private' | 'project' | 'ticket' | 'shared' | 'quarantine'

/** 记忆生命周期状态。 */
export type MemoryStatus = 'active' | 'superseded' | 'revoked' | 'expired' | 'candidate' | 'quarantined'

/** 记忆约束效力级别：跨任务常驻习惯 / 普通偏好 / 经验提醒 / 经确认强制限制。 */
export type MemoryEffect = 'habit' | 'preference' | 'advisory' | 'mandatory'

/** 不可信外部来源记忆污点标记级别：可信 / 未验证外部污点 / 经主人复核可信。 */
export type MemoryTaintLevel = 'clean' | 'untrusted' | 'verified'

/** 记忆按需加载时机标签。 */
export type MemoryLoadTrigger = 'always' | 'task_match' | 'pre_action' | 'on_failure' | 'trace'

/** 结构化动作与目标触发条件。 */
export interface MemoryActionTarget {
  action?: string
  target?: string
  errorCode?: string
  versionRange?: string
}

/** 单条长期记忆记录。 */
export interface MemoryRecord {
  id: string
  scope: MemoryScope
  kind: MemoryKind
  ownerKey?: string | null
  audience?: MemoryAudience
  projectId: string | null
  ticketId: string | null
  /** 证据来源工单号（与可见范围 `ticketId` 解耦，项目级复盘携带来源工单但不缩窄为工单私有）。 */
  sourceTicketId?: string | null
  /** 触发写入的原始消息标识（用于防重放与溯源）。 */
  sourceMessageId?: string | null
  /** 可独立纠正的原子规则键（如 `weekly_report.item_count`、`release.precheck.mobile`）。 */
  ruleKey?: string | null
  /** 同一规则键下的递增修订号（从 1 开始）。 */
  revision?: number
  /** 当前生命周期状态。 */
  status?: MemoryStatus
  /** 有效截止时间（ISO 字符串，过期后自动退出活跃召回）。 */
  validUntil?: string | null
  /** 按需加载触发时机。 */
  loadWhen?: MemoryLoadTrigger[]
  /** 关联任务类型（如 `weekly_report`、`release`、`coding`）。 */
  taskType?: string | null
  /** 动作、对象、错误码与版本适用条件。 */
  actionTarget?: MemoryActionTarget
  /** 规则效力级别。 */
  effect?: MemoryEffect
  /** 关键证据引用。 */
  evidenceRef?: string | null
  title: string
  content: string
  tags: string[]
  confidence: number
  pinned: boolean
  useCount: number
  lastUsedAt: string | null
  source: string
  /** 关联工单真实终态（completed / merged / closed / dropped / stopped / failed）。 */
  ticketOutcome?: string | null
  /** 关联工单验收状态（met / unmet / not_checked）。 */
  acceptanceStatus?: string | null
  /** 用户针对该次任务或记忆的反馈说明。 */
  userFeedback?: string | null
  /** 本条记忆纠正/替代的旧记忆 ID。 */
  supersedesId?: string | null
  /** 若已被更新的记忆纠正替代，记录替代者 ID。 */
  supersededBy?: string | null
  /** 推断型经验关联的客观证据摘要。 */
  evidence?: string[]
  /** 污点来源隔离等级（来自网页/邮件等不可信外部内容的记忆自动打污点并隔离）。 */
  taintLevel?: MemoryTaintLevel
  /** 污点来源标识（如 `web_page:https://...`、`email:sender@...`）。 */
  taintOrigin?: string | null
  /** 主人人工复核解除污点的时间与操作者。 */
  taintVerifiedAt?: string | null
  taintVerifiedBy?: string | null
  createdAt: string
  updatedAt: string
}

/** 记忆列表与召回响应。 */
export interface MemoryListResponse {
  items: MemoryRecord[]
  total: number
}

/** 技能适用范围。 */
export type SkillScope = 'director' | 'worker' | 'both'

/** 支持统一跨工具 MCP/SKILL 同步与服务商策略绑定的目标 AI 工具标识。 */
export type SyncToolId = 'pi' | 'claude-code' | 'codex' | 'opencode' | 'agy'

/** 单条可复用技能/SOP 记录。 */
export interface SkillRecord {
  id: string
  slug: string
  name: string
  description: string
  scope: SkillScope
  triggers: string[]
  tags: string[]
  content: string
  enabled: boolean
  /** 启用并同步分发到的目标 AI 工具列表。 */
  enabledTools?: SyncToolId[]
  /** 可选：命中该技能时默认优先使用的执行器 ID（如 `pi` / `script` / `claude-code` / `opencode`）。 */
  preferredRunnerId?: string | null
  activeVersion: number
  previousVersion: number | null
  useCount: number
  lastUsedAt: string | null
  createdAt: string
  updatedAt: string
}

export interface SkillVersionRecord {
  skillId: string
  version: number
  status: 'active' | 'previous' | 'candidate' | 'rejected' | 'rolled_back'
  content: string
  triggers: string[]
  source: string
  reason: string
  evalReport?: Record<string, unknown> | null
  createdAt: string
}

/** 评测业务指标汇总（持续跟踪进化效果）。 */
export interface BenchmarkMetrics {
  totalTasks: number
  passedTasks: number
  firstPassAcceptanceRate: number
  humanInterventions: number
  totalCostUsd: number
  costPerPassingTaskUsd: number | null
  postAcceptanceReworkRate: number
}

/** 插件改进提案记录。 */
export interface PluginProposalRecord {
  id: string
  gapKey: string
  pluginName: string
  summary: string
  occurrences: number
  externalWritePermissions: string[]
  irreversibleMigration: boolean
  requiresUserApproval: boolean
  status: 'pending_approval' | 'approved' | 'dispatched' | 'rejected' | 'rolled_out'
  approvedBy: string | null
  missionId: string | null
  ticketId: string | null
  createdAt: string
  updatedAt: string
}

export interface SkillListResponse {
  items: SkillRecord[]
  total: number
}

/** 主动调度触发方式。 */
export type ScheduleTriggerKind = 'cron' | 'interval' | 'once'

/** 主动调度执行动作类型。 */
export type ScheduleActionKind = 'dispatch_ticket' | 'director_prompt' | 'http_watch' | 'browser_routine'

/** 定时任务或条件巡检配置。 */
export interface ScheduleRecord {
  id: string
  name: string
  description: string
  enabled: boolean
  triggerKind: ScheduleTriggerKind
  /** 5 段标准 Cron（分 时 日 月 周），triggerKind='cron' 时有效。 */
  cronExpr: string | null
  /** 间隔秒数，triggerKind='interval' 时有效（最小 30 秒）。 */
  intervalSec: number | null
  /** 一次性触发 ISO 时间，triggerKind='once' 时有效。 */
  runAt: string | null
  /** 调度动作类型。 */
  actionKind: ScheduleActionKind
  /** 动作参数（工单 prompt / director 指令 / http_watch URL 与检测规则）。 */
  actionConfig: Record<string, unknown>
  /** 系统处于全局暂停（paused）时是否跳过。 */
  respectPause: boolean
  nextRunAt: string | null
  lastRunAt: string | null
  lastStatus: 'never' | 'running' | 'ok' | 'skipped' | 'changed' | 'error'
  lastSummary: string
  runCount: number
  failCount: number
  createdAt: string
  updatedAt: string
}

/** 单次调度执行历史记录。 */
export interface ScheduleRunRecord {
  id: string
  scheduleId: string
  startedAt: string
  finishedAt: string | null
  status: 'running' | 'ok' | 'skipped' | 'changed' | 'error'
  /** 三态分列：派发状态。 */
  dispatchStatus: 'pending' | 'dispatched' | 'skipped' | 'failed'
  /** 三态分列：执行状态。 */
  executionStatus: 'pending' | 'running' | 'succeeded' | 'failed' | 'skipped'
  /** 三态分列：验收状态。 */
  acceptanceStatus: 'not_required' | 'pending' | 'passed' | 'failed'
  /** 本次运行实际采用的任务约定版本号（保留历史口径，不受后续修改影响）。 */
  contractVersion: number | null
  summary: string
  ticketId: string | null
  error: string | null
  durationMs: number | null
}

export interface ScheduleListResponse {
  items: ScheduleRecord[]
  total: number
  now: string
}

export interface ScheduleRunsResponse {
  items: ScheduleRunRecord[]
}

/** 控制台顶部实时看板（SSE `/api/live/stream`）。 */
export interface LiveRunningStep {
  id: string
  summary: string
  kind: string
  at: string
  tool?: string
  status?: string
  since?: string
  model?: string
  runnerId?: string
  sessionId?: string
  phase?: string
  costUsd?: number
  diffFiles?: number
  diffAdded?: number
  diffRemoved?: number
  agents?: { role: string; name?: string; model?: string; state: string }[]
}

export interface ActivityDeltaEvent {
  ticketId: string
  seq: number
  at: string
  kind: 'thought' | 'message' | 'tool_output' | 'usage' | 'status'
  runnerId?: string
  sessionId?: string
  model?: string
  tool?: string
  callId?: string
  text?: string
  usage?: { inputTokens?: number; cachedTokens?: number; outputTokens?: number; costUsd?: number }
}

/** 统一的思考深度等级（按具体执行器与模型自动降级/映射）。 */
export type ThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'

/** 统一的 AI 工具执行权限档位（从只读规划到最高级完全执行所有权限）。 */
export type RunnerPermissionMode =
  | 'plan'
  | 'manual'
  | 'acceptEdits'
  | 'auto'
  | 'bypassPermissions'
  | 'dontAsk'

/** AI 工具 CLI 参数与调用协议兼容画像（供前端展示与 SA助手自检诊断）。 */
export interface RunnerCompatInfo {
  binary: string
  invocation: string
  outputProtocol: 'stream-json' | 'jsonl' | 'rpc' | 'script'
  thinkingParam?: string
  permissionMapping: Partial<Record<RunnerPermissionMode, string>>
  supportsResume: boolean
  supportsFork: boolean
  supportsReview?: boolean
  supportsSystemPrompt: 'flag' | 'prepend' | 'none'
  supportsStdinPrompt: boolean
  detectedFlags?: string[]
}

/** 执行引擎推荐模型条目。 */
export interface RunnerModelOption {
  id: string
  label: string
  alias?: string
  description?: string
  supportsThinking?: boolean
  defaultThinking?: ThinkingLevel
}

/** 扩展后的模型清单条目（`GET /api/models`）。 */
export interface ConsoleModelOption {
  ref: string
  provider: string
  providerName: string
  model: string
  label: string
  description?: string
  enabled: boolean
  thinkingLevelMap?: Record<string, string | null>
  supportsThinking?: boolean
}

/** 宿主机目录浏览条目与响应（`GET /api/system/dirs`）。 */
export interface HostDirItem {
  name: string
  path: string
  hasGit: boolean
  /** 是否允许直接挂载为工单工作目录（含状态目录父目录等场景仅可向下浏览）。 */
  canSelect?: boolean
}

export interface HostDirsResponse {
  current: string
  parent: string | null
  home: string
  workspaceRoot: string
  /** 当前目录本身是否可直接选中挂载为工单工作目录。 */
  canSelect?: boolean
  /** 当 `canSelect === false` 时给出的简体中文提示原因。 */
  browseOnlyReason?: string
  items: HostDirItem[]
  presets: Array<{ label: string; path: string }>
}

/** 宿主机新建目录响应（`POST /api/system/dirs`）。 */
export interface HostDirCreateResponse {
  ok: true
  dir: HostDirItem
}

/** 多引擎工作台真实文件/图片附件上传响应（`POST /api/workbench/attachments`）。 */
export interface WorkbenchAttachmentUploadResponse {
  ok: true
  staged: boolean
  stageId?: string
  ticketId?: string
  name: string
  savedName: string
  mimeType: string
  size: number
  isImage: boolean
  hostPath: string
  workspaceRelPath: string
  containerPath: string
  previewUrl: string
}

export interface WorkbenchFleetItem {
  ticketId: string
  title: string
  status: 'open' | 'ended'
  stage: string
  stageLabel: string
  needsPerson: boolean
  question?: string
  outcome?: string
  runnerId: string
  externalSessionId?: string
  model?: string
  thinkingLevel?: ThinkingLevel
  permissionMode?: RunnerPermissionMode
  cwd?: string
  projectId?: string
  projectName?: string
  projectMode?: ProjectWorkspaceMode
  createdAt: string
  updatedAt: string
  startedAt?: string
  costUsd: number
  currentStep?: {
    summary: string
    kind: string
    tool?: string
    status?: string
    at: string
    detail?: string
    agents?: { role: string; name?: string; model?: string; state: string }[]
  }
  diffStats?: {
    files: number
    added: number
    removed: number
  }
}

export interface WorkbenchFleetResponse {
  now: string
  slots: { used: number; max: number; reservedForPerson: number }
  runners: RunnerDescriptor[]
  items: WorkbenchFleetItem[]
}

/** On-demand search over saved tickets; live telemetry stays on /workbench/fleet. */
export interface WorkbenchHistoryResponse {
  items: WorkbenchFleetItem[]
  total: number
  /** Current rank, not a stable continuation when the archive changes. */
  offset: number
  limit: number
  hasMore: boolean
  /** Pass as cursor with the same filters instead of offset. Null at end; absent on older servers. */
  nextCursor?: string | null
}

/** Project history projects one row per ticket from its latest actual dispatch, never a chat transcript. */
export type ProjectRunStatus = 'dispatched' | 'running' | 'waiting' | 'completed' | 'partial' | 'stopped' | 'failed' | 'unverified'

export interface ProjectRunRecord {
  id: string
  ticketId: string
  title: string
  dispatchedAt: string
  /** A failed attempt can remain open for retry. Only a real ticket end has a timestamp. */
  endedAt: string | null
  status: ProjectRunStatus
  statusLabel: string
  result: string
  runnerId?: string
  runnerLabel?: string
  durationSec?: number
  durationText?: string
  costUsd?: number
  canAccept?: boolean
  acceptanceMode?: 'manual' | 'ai' | 'command' | null
  /** Current workspace metadata only when explicitly requesting view=files. Not historical evidence. */
  files?: DeliveryReceipt['deliverables']
}

export interface ProjectRunRecordsResponse {
  projectId: string
  view?: 'files'
  items: ProjectRunRecord[]
  nextCursor: string | null
}

export interface AgentPresetRecord {
  id: string
  name: string
  description: string
  rolePrompt: string
  defaultRunnerId: string
  defaultModel?: string
  pluginIds: string[]
  skillSlugs: string[]
  builtin?: boolean
  createdAt?: string
}

export interface HubSummaryResponse {
  presets: AgentPresetRecord[]
  plugins: PluginDescriptor[]
  customPlugins: unknown[]
  templates: Array<{ id: string; title: string; description: string; manifest: unknown }>
  runners: RunnerDescriptor[]
  skillsCount: number
  externalMcpCount: number
}

export interface LiveBoardTicket {
  id: string
  title: string
  status: string
  outcome?: string
  needsPerson?: boolean
  question?: string
  stageLabel?: string
  updatedAt: string
  costUsd: number
  goal?: { status: string; rounds: number; roundCap: number }
  [key: string]: any
}

export interface LiveBoardSnapshot {
  now: string
  paused: boolean
  slots: { used: number; max: number; reservedForPerson?: number }
  tickets: { open: number; running: number; needsPerson: number; endedToday: number }
  usage: {
    todayUsd: number
    todayCalls?: number
    dailyBudgetUsd?: number
    perTicketBudgetUsd?: number
    perMissionBudgetUsd?: number
    softWarnRatio?: number
    budgetEnabled?: boolean
    budgetUsedPct?: number
  }
  upstream?: { ok: boolean; model?: string; provider?: string }
  runningSteps: LiveRunningStep[]
  open: LiveBoardTicket[]
  ended: LiveBoardTicket[]
  alerts: { level: string; code?: string; text: string; link?: string }[]
  /** 宿主机实时脉搏（可选，向后兼容）。 */
  host?: { load1: number; cpuCount: number; memUsedPct: number; diskFreeGb: number }
  /** SA 助手后台活跃思考轮次与待触发自动续接。 */
  director?: {
    busyCount: number
    busySessions: Array<{ sessionId: string; title: string; channel: string; startedAt: string }>
    pendingFollowups: number
  }
  /** 全平台统一待人工拍板/审批聚合队列。 */
  approvals?: {
    total: number
    directorActions: Array<{ id: string; sessionId: string; toolName: string; summary: string; expiresAt: string; rememberable?: boolean; rememberScopeSummary?: string }>
    missionNodes: Array<{ missionId: string; missionTitle: string; nodeKey: string; nodeTitle: string; planVersion: number; prompt?: string }>
    secretRequests: Array<{ id: string; ticketId: string; ticketTitle: string; name: string; why: string; existsInVault: boolean }>
    evolutionItems?: Array<{
      kind: 'skill_candidate' | 'plugin_proposal'
      id: string
      title: string
      summary: string
      version?: number
      riskTags?: string[]
    }>
  }
  /** DAG 任务计划实时摘要。 */
  missions?: {
    running: number
    waitingApproval: number
    failed: number
    active: Array<{ id: string; title: string; status: string; doneNodes: number; totalNodes: number }>
  }
  /** 主动定时与巡检摘要。 */
  schedules?: {
    enabledCount: number
    errorCount: number
    nextRun?: { id: string; name: string; nextRunAt: string }
    recentErrors: Array<{ id: string; name: string; lastSummary: string }>
  }
  /** 模型健康与熔断器摘要。 */
  modelHealth?: {
    openCircuits: Array<{ ref: string; openUntil?: string; lastError?: string }>
    halfOpenCount: number
    degradedCount: number
  }
  /** 外部通道连接异常摘要。 */
  channels?: {
    errors: Array<{ channel: 'feishu' | 'qq' | 'wechat' | 'email'; message: string; canReconnect: boolean }>
  }
  /** 远程执行节点摘要（仅启用 remote-nodes 插件时存在）。 */
  remoteNodes?: { online: number; offline: number; queuedJobs: number }
}

/** 扩展后的项目挂载模式：`copy` 独立副本、`direct` 原件直改、`worktree` Git 并发隔离分支。 */
export type ProjectWorkspaceMode = 'copy' | 'direct' | 'worktree'

/** DAG 任务计划（Mission）整体状态。 */
export type MissionStatus = 'draft' | 'running' | 'paused' | 'completed' | 'failed' | 'cancelled'

/** 单个任务节点类型。 */
export type MissionNodeKind = 'ticket' | 'council' | 'director' | 'approval'

/** 单个任务节点状态。 */
export type MissionNodeStatus = 'pending' | 'dispatching' | 'running' | 'waiting_approval' | 'completed' | 'failed' | 'skipped' | 'cancelled'

/** 单个任务节点配置（强类型化，支持多 AI 工具协同、项目挂载与脚本参数）。 */
export interface MissionNodeConfig {
  runnerId?: 'pi' | 'claude-code' | 'codex' | 'opencode' | 'agy' | 'script'
  model?: string
  thinkingLevel?: ThinkingLevel
  permissionMode?: RunnerPermissionMode
  customDir?: string
  inheritUpstreamWorkdir?: boolean
  projectId?: string
  projectMode?: ProjectWorkspaceMode
  collab?: boolean
  goal?: Record<string, unknown>
  scriptId?: string
  scriptParams?: Record<string, unknown>
  [key: string]: unknown
}

export interface MissionNodeRecord {
  id: string
  missionId: string
  key: string
  title: string
  kind: MissionNodeKind
  prompt: string
  dependsOn: string[]
  config: Record<string, unknown>
  status: MissionNodeStatus
  /** 稳定执行 ID：派单前先落盘，用于进程中断后对账找回原工单/外部动作，防止重复执行。 */
  executionId: string | null
  ticketId: string | null
  councilId: string | null
  /** 关联工单当前使用的执行引擎 ID（只读回显字段）。 */
  runnerId?: string
  /** 关联工单当前使用的模型标识（只读回显字段）。 */
  model?: string
  /** 关联工单当前运行状态（只读回显字段）。 */
  ticketStatus?: string
  /** 关联工单累计费用（美元，只读回显字段）。 */
  costUsd?: number
  /** 节点实际产出的文件路径或产物引用（直接透传给下游节点）。 */
  artifacts: string[]
  /** 代码改动类节点的产出提交 SHA（透传给下游节点核对或合并）。 */
  commitSha: string | null
  /** 人工审批绑定的真实操作人身份。 */
  approvedBy: string | null
  /** 人工审批绑定的计划版本号。 */
  approvedPlanVersion: number | null
  /** 审批幂等键，防止重复提交触发二次执行。 */
  approvalIdempotencyKey: string | null
  outputSummary: string
  error: string | null
  retries: number
  startedAt: string | null
  finishedAt: string | null
  orderIndex: number
}

export interface MissionRecord {
  id: string
  sessionId: string | null
  title: string
  goal: string
  status: MissionStatus
  planVersion: number
  autoStart: boolean
  summary: string
  /** 该计划全部节点累计花费（美元，只读聚合字段）。 */
  costUsd?: number
  createdAt: string
  updatedAt: string
  nodes: MissionNodeRecord[]
}

/** 远程执行节点与作业状态。 */
export interface RemoteNodeRecord {
  id: string
  name: string
  sshConnection: string | null
  capabilities: string[]
  status: 'online' | 'offline' | 'draining'
  maxJobs: number
  lastHeartbeatAt: string | null
  createdAt: string
  updatedAt: string
}

export interface RemoteJobRecord {
  id: string
  executionId: string
  ticketId: string | null
  nodeId: string | null
  requiredCapabilities: string[]
  payload: Record<string, unknown>
  status: 'queued' | 'claimed' | 'running' | 'completed' | 'failed' | 'cancelled'
  leaseUntil: string | null
  artifacts: { path: string; sha256: string; bytes: number }[]
  summary: string
  error: string | null
  attempts: number
  createdAt: string
  updatedAt: string
}

export interface MissionListResponse {
  items: MissionRecord[]
  total: number
}

/** 工单代码改动 Diff 审查视图。 */
export interface TicketDiffFile {
  path: string
  status: string
  additions: number
  deletions: number
}

export interface TicketReviewComment {
  id: string
  ticketId: string
  file: string
  line: number
  commitSha: string
  treeFingerprint: string
  comment: string
  status: 'open' | 'resolved'
  createdAt: string
  threadId?: string
  parentId?: string
  side?: 'old' | 'new'
  author?: 'human' | 'agent' | 'pr'
}

export interface TicketFileDiffResponse {
  available: boolean
  path: string
  diff: string
  truncated: boolean
  reason?: string
}

export interface TicketReviewState {
  ticketId: string
  reviewedSha: string
  reviewedFingerprint: string
  decision: 'approved' | 'changes_requested'
  note: string
  reviewedAt: string
}

export interface TicketDiffResponse {
  available: boolean
  reason?: string
  mode?: ProjectWorkspaceMode
  branch?: string
  baseRef?: string
  headSha?: string
  treeFingerprint?: string
  projectId?: string
  projectName?: string
  canMerge?: boolean
  files: TicketDiffFile[]
  diff: string
  truncated: boolean
  reviews?: TicketReviewComment[]
  reviewState?: TicketReviewState | null
  /** 审查后代码若发生变化则为 true，合并前需要重新校验。 */
  needsReverify?: boolean
  staleReason?: string
}

/** 浏览器自检步骤与结果。 */
export interface BrowserVerifyStep {
  action: 'goto' | 'fill' | 'click' | 'submit' | 'reload' | 'wait' | 'assertText' | 'assertNotText' | 'assertVisible' | 'assertValue' | 'assertStatus'
  url?: string
  selector?: string
  name?: string
  value?: string
  text?: string
  status?: number
  ms?: number
}

export interface BrowserVerifyAssertion {
  stepIndex: number
  action: string
  passed: boolean
  detail: string
}

export interface BrowserVerifyResult {
  runId: string
  ok: boolean
  engine: 'playwright' | 'http-dom'
  url: string
  finalUrl: string
  statusCode: number
  assertions: BrowserVerifyAssertion[]
  consoleErrors: string[]
  screenshots: string[]
  tracePath?: string
  durationMs: number
  summary: string
}

/** 多执行器描述信息（`GET /api/runners`，向后兼容扩展能力字段）。 */
export interface RunnerDescriptor {
  id: string
  name: string
  kind: 'agent' | 'script'
  available: boolean
  detail?: string
  description?: string
  supportsThinking?: boolean
  thinkingLevels?: ThinkingLevel[]
  supportsCustomDir?: boolean
  supportedPermissionModes?: RunnerPermissionMode[]
  defaultPermissionMode?: RunnerPermissionMode
  compat?: RunnerCompatInfo
  recommendedModels?: RunnerModelOption[]
}

/** SA助手流式思考与工具调用进度事件（SSE `/api/director/chat/stream`，纯增量扩展）。 */
export type DirectorProgressEvent =
  | { type: 'start'; sessionId: string; model?: string }
  | { type: 'thinking'; step: number; message: string }
  | { type: 'thought_delta'; step: number; delta: string }
  | { type: 'text_delta'; step: number; delta: string }
  | { type: 'tool_start'; step: number; name: string; action?: string; summary: string }
  | { type: 'tool_done'; step: number; name: string; action?: string; ok: boolean; ms: number; summary: string; pendingActionId?: string }
  | { type: 'done'; result: Record<string, unknown>; durationMs?: number; toolCallsCount?: number; aborted?: boolean }
  | { type: 'error'; message: string }

/** 统一任务约定（Task Contract）：跨对话、Web、定时调度与 DAG 共用。 */
export type ContractTargetKind = 'ticket' | 'schedule' | 'mission'
export type AmendmentScope = 'once' | 'project' | 'preference'

export interface ContractCriterion {
  id: string
  text: string
  required: boolean
}

export interface TaskContractRecord {
  id: string
  targetKind: ContractTargetKind
  targetId: string
  version: number
  projectId: string | null
  goal: string
  deliverables: string[]
  criteria: ContractCriterion[]
  assumptions: string[]
  budgetUsd: number | null
  allowedScope: string
  amendmentScope: AmendmentScope
  amendmentReason: string
  createdAt: string
  updatedAt: string
}

export interface TaskContractVersionRecord {
  contractId: string
  version: number
  goal: string
  deliverables: string[]
  criteria: ContractCriterion[]
  assumptions: string[]
  budgetUsd: number | null
  allowedScope: string
  amendmentScope: AmendmentScope
  reason: string
  createdAt: string
}

/** 逐项验收证据记录：标明执行 ID、产物版本与客观验证结果。 */
export interface VerificationEvidence {
  id: string
  kind: 'command' | 'file' | 'git' | 'browser' | 'data' | 'judge'
  criterionId?: string
  runId: string
  artifactVersion: string
  passed: boolean
  summary: string
  detail?: string
  at: string
}

/** 面向用户的交付回执：一眼看到交付物、逐条通过情况、证据与是否需要人工决策。 */
export interface DeliveryReceipt {
  ticketId: string
  contractVersion: number | null
  status: 'verified' | 'partial' | 'failed' | 'pending'
  deliverables: { path: string; size?: number; kind?: string }[]
  criteria: {
    id: string
    text: string
    required: boolean
    status: 'passed' | 'failed' | 'pending'
    evidences: VerificationEvidence[]
  }[]
  evidences: VerificationEvidence[]
  pendingItems: string[]
  needsDecision: boolean
  decisionPrompt?: string
  generatedAt: string
}

/** 宿主机多 AI 命令行工具受控标识。 */
export type AiToolId = 'claude-code' | 'codex' | 'pi-cli' | 'opencode' | 'agy'

/** npm Registry 单个可安装版本条目。 */
export interface AiToolReleaseView {
  version: string
  publishedAt?: string
}

/** 单个 AI CLI 工具的后台安装 / 升级 / 切版本任务状态。 */
export interface AiToolJobView {
  toolId: AiToolId
  pkg: string
  targetVersion: string
  mirrors: boolean
  state: 'running' | 'done' | 'failed'
  startedAt: string
  endedAt?: string
  installedVersion?: string
  log: string[]
  error?: string
}

/** 单个 AI CLI 工具的本机检测、登录配置状态与可用版本视图。 */
export interface AiToolStatusView {
  id: AiToolId
  name: string
  runnerId: string
  description: string
  color: string
  bin: string
  binPath?: string
  pkg: string
  /** 安装来源：`npm` 表示走全局 npm 包版本管理；`binary` 表示官方独立二进制脚本/自更新。 */
  installKind?: 'npm' | 'binary'
  installHint?: string
  installed: boolean
  version?: string
  versionError?: string
  configured: boolean
  configHint: string
  latest?: string
  latestPublishedAt?: string
  upgrade?: string
  releases: AiToolReleaseView[]
  registryError?: string
  checkedAt?: string
  job?: AiToolJobView
  compat?: RunnerCompatInfo
}

/** 实际启动命令的分类；不传命令、PATH 或敏感环境变量。 */
export type PiLauncherMode = 'host' | 'container' | 'custom'

/** `GET /api/tools/status` 统一响应。旧版可能未报告模式，缺省不推断。 */
export interface AiToolsStatusResponse {
  npmPrefix?: string
  checkedAt: string
  tools: AiToolStatusView[]
  piLauncherMode?: PiLauncherMode
  piSharedEnabled?: boolean
  piContainer?: unknown
}

/* ==================== R1: 工作台文件检查器共享类型 ==================== */

/** 工单文件浏览器允许的作用域。 */
export type TicketFileScope = 'project' | 'workspace' | 'output'

/** 工单目录树单层条目。 */
export interface TicketFileTreeEntry {
  name: string
  path: string
  kind: 'dir' | 'file'
  size: number
  mtime: string
  ext?: string
  hasChildren?: boolean
  ignored?: boolean
}

/** `GET /api/tickets/:id/files/tree` 响应结构。 */
export interface TicketFileTreeResponse {
  scope: TicketFileScope
  availableScopes: TicketFileScope[]
  rootLabel: string
  path: string
  items: TicketFileTreeEntry[]
  truncated: boolean
}

/** `GET /api/tickets/:id/files/content` 响应结构。 */
export interface TicketFileContentResponse {
  ok: boolean
  kind: 'text' | 'image' | 'binary'
  path: string
  size: number
  mime: string
  language?: string
  content?: string
  truncated?: boolean
  rawUrl?: string
  downloadUrl?: string
  mtime?: string
}

/** `PUT /api/tickets/:id/files/content` 请求体。 */
export interface TicketFileSaveRequest {
  scope: TicketFileScope
  path: string
  content: string
  expectedMtime?: string
}

/** `PUT /api/tickets/:id/files/content` 响应体。 */
export interface TicketFileSaveResponse {
  ok: boolean
  path: string
  size: number
  mtime: string
}

/** 工单可用浏览根目录元信息。 */
export interface TicketBrowseRootsInfo {
  availableScopes: TicketFileScope[]
  roots: Partial<Record<TicketFileScope, { path: string; label: string }>>
}

/* ==================== R2: SA 助手记忆与技能预算可观测指标 ==================== */

/** `/api/director/status` 扩展返回的上下文注入统计。 */
export interface MemoryContextStats {
  pinnedInjected: number
  recalledInjected: number
  skillsIndexed: number
  skillsLoadedFull: number
  totalPluginChars: number
  budgetChars: number
  compactedCount: number
}

/* ==================== R3: 统一 MCP/SKILL 跨工具同步与服务商双模式 ==================== */

/** AI 工具模型服务商接入模式：`official`（官方账号登录）或 `third_party`（系统配置的三方服务商）。 */
export type ToolProviderMode = 'official' | 'third_party'

/** 三方服务商模式下推荐的本地路由策略。 */
export type ToolProxyPreferredStrategy = 'local_mitm_proxy' | 'env_baseurl_gateway' | 'native_config_override'

/** 单个 AI 工具的模型服务商绑定配置。 */
export interface ToolProviderBinding {
  mode: ToolProviderMode
  providerId?: string
  model?: string
  /** 可选模型名重写映射（如将官方 CLI 默认发起的 `claude-sonnet-*` 改写为三方服务商模型 ID）。 */
  modelOverride?: Record<string, string>
}

/** 全局及分工具的模型服务商双模式策略配置（持久化于 `tool-provider-policy.json`）。 */
export interface ToolProviderPolicyConfig {
  defaultMode: ToolProviderMode
  defaultProviderId?: string
  defaultModel?: string
  tools: Partial<Record<SyncToolId, ToolProviderBinding>>
  updatedAt?: string
}

/** 单个工具的本地代理与 BaseURL 网关实测能力结论。 */
export interface ToolProxyCapability {
  toolId: SyncToolId
  mitmSupported: boolean
  baseUrlEnvSupported: boolean
  preferredStrategy: ToolProxyPreferredStrategy
  testedAt: string
  reason: string
}

/** 单个工具执行 `POST /api/tools/proxy-probe` 的两阶段实测明细。 */
export interface ToolProxyProbeResult {
  toolId: SyncToolId
  installed: boolean
  binPath?: string
  mitmChannel: {
    ok: boolean
    status?: number
    intercepted?: boolean
    upstreamModel?: string
    error?: string
    latencyMs: number
  }
  baseUrlChannel: {
    ok: boolean
    status?: number
    gatewayReached?: boolean
    error?: string
    latencyMs: number
  }
  capability: ToolProxyCapability
}

/** `POST /api/tools/proxy-probe` 响应体。 */
export interface ToolProxyProbeResponse {
  ok: boolean
  testedAt: string
  results: ToolProxyProbeResult[]
  capabilities: Partial<Record<SyncToolId, ToolProxyCapability>>
}

/** 单个 AI 工具的原生 MCP/SKILL 同步路径探测与受管状态摘要。 */
export interface ToolSyncTargetSummary {
  toolId: SyncToolId
  label: string
  mcpPath: string
  mcpExists: boolean
  mcpFormat: 'json' | 'jsonc' | 'toml'
  skillsDir: string
  skillsDirExists: boolean
  managedMcpIds: string[]
  managedSkillSlugs: string[]
  pathDetected: boolean
  warning?: string
}

/** MCP 服务跨工具勾选视图。 */
export interface ToolMcpAssignmentItem {
  id: string
  name: string
  transport: 'http' | 'sse' | 'stdio'
  enabled: boolean
  tools: SyncToolId[]
}

/** SKILL 跨工具勾选视图。 */
export interface ToolSkillAssignmentItem {
  id: string
  slug: string
  name: string
  description: string
  scope: SkillScope
  enabled: boolean
  enabledTools: SyncToolId[]
}

/** `GET /api/tools/sync/state` 完整状态响应。 */
export interface ToolSyncStateResponse {
  tools: ToolSyncTargetSummary[]
  mcps: ToolMcpAssignmentItem[]
  skills: ToolSkillAssignmentItem[]
  policy: ToolProviderPolicyConfig
  proxyCapabilities: Partial<Record<SyncToolId, ToolProxyCapability>>
  lastSyncedAt?: string
}

/** `PUT /api/tools/assignments` 批量更新勾选请求体。 */
export interface ToolAssignmentUpdateRequest {
  mcps?: Array<{ id: string; tools: Array<SyncToolId | 'pi-cli'> }>
  skills?: Array<{ id: string; enabledTools: Array<SyncToolId | 'pi-cli'> }>
}

/** `POST /api/tools/sync/preview` 单项 Diff 预览条目。 */
export interface ToolSyncPreviewItem {
  toolId: SyncToolId
  kind: 'mcp' | 'skill'
  targetPath: string
  action: 'create' | 'update' | 'delete' | 'unchanged' | 'error'
  diff: string
  added: string[]
  removed: string[]
  error?: string
}

/** `POST /api/tools/sync/preview` 响应体。 */
export interface ToolSyncPreviewResponse {
  ok: boolean
  items: ToolSyncPreviewItem[]
  warnings: string[]
}

/** 单个工具执行同步的结果。 */
export interface ToolSyncExecuteResult {
  toolId: SyncToolId
  ok: boolean
  mcpUpdated: boolean
  skillsWritten: string[]
  skillsRemoved: string[]
  backupPaths: string[]
  error?: string
  warnings: string[]
}

/** `POST /api/tools/sync` 同步执行响应体。 */
export interface ToolSyncExecuteResponse {
  ok: boolean
  syncedAt: string
  results: ToolSyncExecuteResult[]
  state: ToolSyncStateResponse
}


