/**
 * SA助手（Director）核心服务：
 * - 多轮对话与原生 Tool Calling 主循环
 * - 微信/飞书/QQ 短窗防抖聚合、按用户串行队列、typing 心跳保活
 * - 零成本快捷口令（/状态、/计划、/帮助、/新对话、/确认、/取消、/直通、/SA、/助手、/总控）
 * - 高危操作代码级二次确认执行器
 * - 自动滑动窗口 + 异步滚动摘要压缩 + 活跃轮次有界流式缓冲重连
 */
import { findModel, formatRef, parseRef, type DirectorOptions, type ModelRef } from '../admin/options.ts'
import { callModel, detectDisguisedUpstreamError, type ModelTarget } from '../assessor/model-call.ts'
import type { ModelHealthTracker } from '../gateway/health.ts'
import { costOf } from '../gateway/pricing.ts'
import type { Usage } from '../gateway/usage.ts'
import { callToolModel, measureToolModelPayload, type AgentMessage, type DirectorAttachment, type ToolCall, type ToolModelRequest } from './llm.ts'
import { buildDirectorSystemPrompt } from './prompt.ts'
import { asksForLoginSecret, explicitLoginEntry, handoffMessage, loginContext, loginHelp, privateLogin, unsafeLoginLink } from './login-handoff.ts'
import { routeTask } from './router.ts'
import { redactPendingAction, redactToolCallArgs } from './settings-patch.ts'
import { DirectorStore, stripMissedNoticePrefix, type DirectorChannel, type DirectorFollowup, type DirectorMessage, type DirectorSession, type FollowupTriggerKind, type PendingAction, type SessionListItem } from './store.ts'
import { DirectorToolExecutor, type DirectorToolsDeps, type ToolRunResult } from './tools.ts'
import type { DirectorProgressEvent, MemoryContextStats, RunnerPermissionMode, ThinkingLevel } from '../shared/api-types.ts'
import { normalizePermissionMode } from '../executor/cli-compat.ts'
import { compactMemoryPlugin, getMemoryPluginStats, getMemoryPluginStores, recordMemoryPluginPlan } from '../memory/plugin.ts'
import { computeTextSimilarity, MEMORY_SIMILARITY_THRESHOLD } from '../memory/store.ts'
import { TOTAL_PLUGIN_SECTIONS_MAX_CHARS } from '../plugins/registry.ts'
import { getBrowserPluginSessionStatus } from '../browser/plugin.ts'
import {
  buildPendingActionCard,
  buildSettledCard,
  type FeishuCardActionEvent,
  type FeishuCardCallbackResponse,
} from '../sources/feishu-cards.ts'
import {
  buildQqChoicePayload,
  buildQqPendingActionPayload,
  extractQqChoiceButtons,
  formatTextForQq,
  type QqKeyboard,
  type QqMarkdown,
} from '../sources/qq-cards.ts'
import type { QqInteractionEvent, QqInteractionResponse } from '../sources/qq.ts'
import { detectToolResultFailure } from './command-outcome.ts'
import { planDirectorContext, deduplicateHistoryMessages, type ContextPlanPartitionReport } from './context-plan.ts'
import { analyzeUserIntent, type UserIntentAnalysis } from './intent-learner.ts'
import { isReadOnlyUnpackedAction, resolveMemoryStore } from './precheck.ts'
import { ApprovalGrantStore, deriveApprovalScope, type ApprovalGrantRecord, type ApprovalScopeMode } from './approval-grants.ts'
import { getBotTeamStore } from '../team/plugin.ts'
import type { TurnWake } from './turn-wakes.ts'

export interface DirectorServiceDeps extends Omit<DirectorToolsDeps, 'store' | 'onAudit'> {
  goals?: NonNullable<DirectorToolsDeps['goals']> & Partial<Pick<import('../goal/service.ts').GoalService, 'currentEvidence'>>
  store: DirectorStore
  sendWechat?: (input: { to?: string; title?: string; text: string }) => Promise<void>
  sendWechatTyping?: (to?: string, status?: 1 | 2) => Promise<void>
  /** 飞书私聊发送：`to` 为用户 open_id；`replyTo` 为要回复的原消息 ID（对话回复时使用）。 */
  sendFeishu?: (input: { to: string; text: string; replyTo?: string }) => Promise<void>
  /** 飞书交互式按钮卡片发送（支持确认/拒绝/审批/重试一键点击）。 */
  sendFeishuCard?: (input: {
    to: string
    replyTo?: string
    card: Record<string, unknown>
    fallbackText?: string
  }) => Promise<{ messageId?: string }>
  /** 飞书交互卡片原位更新（异步执行完成后将「处理中」更新为最终结果）。 */
  updateFeishuCard?: (messageId: string, card: Record<string, unknown>) => Promise<void>
  /** 飞书卡片按钮点击鉴权：检查点击人是否在飞书允许操作员白名单中。 */
  feishuAllowCheck?: (openId: string) => boolean
  /** QQ 官方机器人消息发送（支持单聊/群聊、被动回复 msg_id、原生交互按钮 Keyboard 与 Markdown 降级）。 */
  sendQq?: (input: {
    to: string
    chatType?: 'c2c' | 'group'
    text: string
    replyTo?: string
    keyboard?: QqKeyboard
    markdown?: QqMarkdown
  }) => Promise<void>
  /** QQ 按钮点击鉴权：检查点击人是否在 QQ 允许名单中。 */
  qqAllowCheck?: (openId: string) => boolean
  /** 审批密钥申请（供飞书卡片按钮直接调用）。 */
  decideSecretRequest?: (requestId: string, decision: 'approve' | 'reject') => Promise<{ ok: boolean; message: string }>
  /** 批准 DAG 人工审批节点（供飞书卡片按钮直接调用）。 */
  approveMissionNode?: (missionId: string, nodeKey: string, opts: {
    actorId: string
    planVersion: number
    idempotencyKey: string
    note?: string
  }) => Promise<{ ok: boolean; message: string }>
  /** 取消 DAG 计划（供飞书卡片按钮直接调用）。 */
  cancelMission?: (missionId: string) => Promise<{ ok: boolean; message: string }>
  /** 当用户在微信使用 `/直通 <内容>` 时，回调走原有直接建单链路（可选）。 */
  directWechatFallback?: (input: { from: string; chatId: string; messageId: string; text: string }) => void
  callTool?: typeof callToolModel
  callPlain?: typeof callModel
  now?: () => Date
  onError?: (error: unknown) => void
  /** 模型健康追踪与熔断器（可选；接入后自动避开熔断模型并按多级备选降级）。 */
  health?: ModelHealthTracker
  /** QQ 长耗时对话自动回执延迟（毫秒，默认 12000，设 0 关闭）。 */
  qqWorkingAckMs?: number
}

export interface DirectorChatContext {
  projectId?: string
  projectName?: string
  projectMode?: 'copy' | 'worktree' | 'direct'
  customDir?: string
  runnerId?: string
  model?: string
  thinkingLevel?: ThinkingLevel
  /** AI 工具执行权限偏好；显式传 `null` 表示清除当前会话的权限覆盖并恢复全局默认。 */
  permissionMode?: RunnerPermissionMode | null
  strategy?: 'auto' | 'plan_first' | 'council_first'
  requireVerify?: boolean
  /** 随身工作舱透传的当前聚焦工单 ID 与页面路由上下文（不污染正文）。 */
  focusTicketId?: string
  pageRoute?: string
  pageLabel?: string
}

export interface DirectorChatInput {
  /** Server-only: not part of the request schema. No API keys or automatic jobs. */
  browserBinding?: string
  channel: DirectorChannel
  userId: string
  /** 可选：显式指定已有会话 ID（未传则按 channel + userId 查找或创建）。 */
  sessionId?: string
  text: string
  /** 本轮附带的图片（base64 dataUrl）或文本/代码/日志附件。 */
  attachments?: DirectorAttachment[]
  /** 可选：本轮思考深度覆盖（透传给 SA助手模型推理与派单默认偏好）。 */
  thinkingLevel?: ThinkingLevel
  /** 可选：结构化上下文约束（存入消息 meta.context，不污染用户消息正文）。 */
  context?: DirectorChatContext
  /** 仅用于 `/直通` 时的微信上下文透传。 */
  wechatMeta?: { chatId: string; messageId: string }
  /** 从控制台向微信/飞书会话发消息时，是否同步把 SA助手回复推送到该通道。 */
  deliverToWechat?: boolean
  /** 内部使用：标记消息来源于真实认证过的飞书/微信/QQ 入站队列（HTTP 请求不可传此字段）。 */
  verifiedImInbound?: boolean
  /** 内部使用：仅当定时任务明确启用了受控浏览器巡检时由调度运行时开启。 */
  allowScheduledBrowser?: boolean
  /** 内部使用：指定本轮常驻角色 Bot handle（如 `@chief` / `@researcher`）。 */
  botHandle?: string
  /** 内部使用：由任务/会商完成、故障自愈、定时巡检、DAG 节点或闭环汇报事件自动唤醒 SA助手。 */
  autoTrigger?: { eventKind: FollowupTriggerKind | 'auto_heal' | 'heal_resolved' | 'turn_resume' | 'schedule' | 'mission_node'; targetId: string; followupIds?: string[]; reportOnly?: boolean; resumeDepth?: number; resumeGeneration?: number; resumeSourceId?: number }
  /** 实时流式思考与工具调用进度回调（供 SSE `/api/director/chat/stream` 消费）。 */
  onProgress?: (ev: DirectorProgressEvent) => void
  /** 客户端断开或点击停止时触发中止。 */
  signal?: AbortSignal
}

export interface DirectorToolAudit {
  name: string
  args: Record<string, unknown>
  ok: boolean
  ms: number
  summary: string
  pendingActionId?: string
}

export interface DirectorChatResult {
  sessionId: string
  reply: string
  toolsUsed: DirectorToolAudit[]
  pendingActions: PendingAction[]
  model?: string
  shortcut?: string
  modelFailed?: boolean
  /** 本轮因超时或模型故障中断，已自动排队续跑。 */
  resumeScheduled?: boolean
  wechatDelivered?: boolean
  wechatError?: string
}

export interface DirectorContextUsage {
  usedTokens: number
  historyTokens: number
  systemTokens: number
  lastPromptTokens?: number
  effectiveContextTokens: number
  modelContextWindow: number
  compactTriggerTokens: number
  usedPercent: number
  activeMessageCount: number
  activeBytes: number
}

export interface DirectorSessionDetail {
  session: DirectorSession
  messages: DirectorMessage[]
  pendingActions: PendingAction[]
  followups: DirectorFollowup[]
  contextUsage?: DirectorContextUsage
  /** 是否还有未加载的更早历史消息。 */
  hasMore?: boolean
  /** 当前会话是否仍有正在进行中的推理或工具执行轮次。 */
  busy?: boolean
  /** 若当前忙碌，记录本轮开始时间（ISO）。 */
  busySince?: string
}

export interface DirectorStatus {
  enabled: boolean
  model: string
  modelContextWindow: number
  contextWindowPercent: number
  effectiveContextTokens: number
  effectiveOutputTokens: number
  maxPromptKb?: number
  notifyScope: DirectorOptions['notifyScope']
  confirmHighRisk: boolean
  sessions: number
  pendingActions: number
  pendingFollowups: number
  todayUsd: number
  dailyUsd: number
  /** SA 助手三层记忆、技能渐进披露与插件提示词预算统计。 */
  memoryContextStats?: MemoryContextStats
}

export interface DirectorContextBudget {
  modelContextWindow: number
  modelMaxTokens: number
  contextWindowPercent: number
  effectiveContextTokens: number
  effectiveOutputTokens: number
  maxPromptBytes: number
  maxHistoryMessages: number
  toolOutputLiveChars: number
  toolOutputHistoryChars: number
  compactTriggerTokens: number
  compactKeepTokens: number
  summaryMaxChars: number
  summaryMaxTokens: number
}

/** 识别上游中转网关达到字节上限后静默截断末尾消息时模型的典型反馈。 */
const UPSTREAM_TAIL_TRUNCATED_RE = /(?:上下文|对话|消息|输入).{0,12}(?:末尾|尾部).{0,8}被截断|(?:末尾|尾部)被截断.{0,16}\d+\s*(?:字节|bytes)|truncated\s+(?:at\s+the\s+end|tail|\d[\d,]*\s*bytes)|your\s+message\s+(?:came\s+through|appears\s+to\s+be|is)\s+empty/i

/** 识别上游长上下文退化/截断尾部后吐出的典型英文空洞问候复读。 */
const DEGENERATED_GREETING_RE = /^(?:(?:hi|hey|hello|good\s+(?:morning|afternoon|evening))[!.,\s]*)?(?:how\s+(?:can|may)\s+i\s+(?:help|assist)\s+you(?:\s+today)?|what\s+can\s+i\s+help\s+you\s+with(?:\s+today)?)[!?.]*$/i

/** 判断用户本轮输入本身是否为简单寒暄（若是则允许简短问候回复，不误判退化）。 */
const USER_SIMPLE_GREETING_RE = /^(?:hi|hey|hello|yo|你好|您好|在吗|哈喽|早|早安|晚安|嗨)[!！?？.,。\s]*$/i

/** 识别非对话/媒体生成类模型（如 music / video / tts / embedding），防止故障降级时误选导致 403/400。 */
export function isNonChatModelId(modelId: string): boolean {
  const id = modelId.trim().toLowerCase()
  if (!id) return true
  return /(?:^|[-_/:.])(?:music|video|audio|tts|whisper|embed|embedding|embeddings|rerank|reranker|imagen|dall-?e|veo|lyria|moderation|transcribe)(?:$|[-_/:.])/.test(id)
}

/** 检测本轮回复是否疑似长上下文撞墙/尾部静默截断导致的退化复读或空文本。 */
export function isContextCollapseReply(input: {
  reply: string
  userText: string
  step: number
  toolsUsedCount: number
  sentBytes: number
  messageCount: number
}): boolean {
  if (input.step !== 0 || input.toolsUsedCount > 0) return false
  const trimmed = input.reply.trim()
  if (UPSTREAM_TAIL_TRUNCATED_RE.test(trimmed)) {
    return input.messageCount > 2 && input.sentBytes > 16_384
  }
  const hasHeavyContext = input.sentBytes > 24_000 || input.messageCount > 8
  if (!hasHeavyContext) return false
  if (!trimmed) return true
  if (DEGENERATED_GREETING_RE.test(trimmed) && !USER_SIMPLE_GREETING_RE.test(input.userText.trim())) {
    return true
  }
  return false
}

/** 判断历史落库的助手回复是否属于无效的退化复读/中断占位，构造窗口时自动剔除避免污染后续上下文。 */
function isNoisyDegeneratedHistoryReply(content: string): boolean {
  const t = content.trim()
  if (!t) return true
  if (DEGENERATED_GREETING_RE.test(t)) return true
  if (UPSTREAM_TAIL_TRUNCATED_RE.test(t) && t.length < 180) return true
  if (t === '已完成检查，但模型未返回文字说明，请补充告诉我你最关注哪部分。') return true
  if (t === '已按你的操作中止本轮推理。') return true
  return false
}

/** 识别定时巡检输出中的「一切正常 / 保持静默不打扰主人」结论，用于避免静默巡检推送打扰与主会话污染。 */
export function isSilentScheduleReply(reply: string): boolean {
  const t = reply.trim()
  if (!t) return true
  if (isNoisyDegeneratedHistoryReply(t)) return true
  return /(?:保持静默|不打扰主人|无需发送.{0,8}(?:通知|告警|推送|消息)|未触发告警.{0,12}(?:无需|保持静默)|巡检结论[：:].{0,24}(?:一切正常|暂无新动态|无异常|无未处理告警))/.test(t)
}

/** 自动模式下单会话默认活跃上下文软上限（避免 1M 声明窗口把多轮上下文撑到 300K+ 触发退化与慢响应；手动配置 maxContextTokens 时仍尊重用户设定）。 */
const DEFAULT_AUTO_CONTEXT_CAP_TOKENS = 200_000
/** 当服务商未显式配置 maxPromptKb 时，默认启用的安全请求体字节护栏（512 KB，远低于常见 ~900KB–1MB 网关截断线）。 */
const DEFAULT_SAFE_PROMPT_BYTES = 512 * 1024

/** 计算当前轮次生效的请求体字节上限：优先服务商 maxPromptKb；若用户手动放开了 maxContextTokens，则同步按比例放宽字节护栏。 */
function resolveRuntimePromptByteCeiling(
  ctxBudget: DirectorContextBudget,
  directorOpts: { maxContextTokens?: number },
): number {
  if (ctxBudget.maxPromptBytes > 0) return ctxBudget.maxPromptBytes
  if ((directorOpts.maxContextTokens ?? 0) > 0) {
    return Math.max(DEFAULT_SAFE_PROMPT_BYTES, Math.floor(ctxBudget.effectiveContextTokens * 3))
  }
  return DEFAULT_SAFE_PROMPT_BYTES
}
/** 历史上下文中最多保留的后台事件条数（高信号去重后）。 */
const MAX_CONTEXT_BACKGROUND_EVENTS = 8
/** 历史后台事件单条最大字符数。 */
const MAX_CONTEXT_EVENT_CHARS = 600
/** 最近 N 个用户轮次保留较完整的工具输出，更早轮次衰减到更紧凑摘要。 */
const RECENT_FULL_TOOL_TURNS = 2
/** 较早历史轮次中单条工具输出的衰减上限（字符数）。 */
const AGED_TOOL_OUTPUT_MAX_CHARS = 1_500

/** 计算文本的 UTF-8 字节长度。 */
export function utf8Bytes(text: string): number {
  return text ? Buffer.byteLength(text, 'utf8') : 0
}

/** 估算单条 AgentMessage 序列化为网关 JSON 载荷时的字节占用（含结构字段冗余）。 */
function agentMessageBytes(m: AgentMessage): number {
  return utf8Bytes(m.content)
    + ('toolCalls' in m && m.toolCalls ? utf8Bytes(JSON.stringify(m.toolCalls)) : 0)
    + 192
}

/** 保守估算文本占用的 Token 数：中日韩表意字符按 1.0/字，其余字符按 0.35/字符向上取整。 */
export function estimateTextTokens(text: string): number {
  if (!text) return 0
  let cjk = 0
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (
      (code >= 0x4e00 && code <= 0x9fff)
      || (code >= 0x3400 && code <= 0x4dbf)
      || (code >= 0x3000 && code <= 0x30ff)
      || (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk += 1
    }
  }
  const nonCjk = text.length - cjk
  return Math.ceil(cjk + nonCjk * 0.35)
}

/** 按当前模型上下文与 SA助手配置计算有效上下文预算；未显式设置 maxContextTokens 时自动封顶在安全甜点区（默认 ≤200K）避免 1M 模型长对话退化。 */
export function computeDirectorContextBudget(
  model: { contextWindow: number; maxTokens: number; maxPromptKb?: number },
  cfg: Pick<DirectorOptions, 'contextWindowPercent' | 'maxContextTokens' | 'maxOutputTokens'>,
): DirectorContextBudget {
  const pct = Math.max(10, Math.min(95, Math.round(cfg.contextWindowPercent ?? 80)))
  const ratio = pct / 100
  const modelContextWindow = Math.max(4_096, Math.floor(model.contextWindow || 128_000))
  const modelMaxTokens = Math.max(256, Math.floor(model.maxTokens || 4_096))

  const effectiveContextTokens = (cfg.maxContextTokens ?? 0) > 0
    ? Math.max(4_096, Math.min(cfg.maxContextTokens!, Math.floor(modelContextWindow * 0.95)))
    : Math.max(4_096, Math.min(DEFAULT_AUTO_CONTEXT_CAP_TOKENS, Math.floor(modelContextWindow * ratio)))

  const headroom = Math.max(4_096, modelContextWindow - effectiveContextTokens)
  const autoOutput = Math.min(modelMaxTokens, Math.max(1_024, Math.floor(modelMaxTokens * ratio)))
  const requestedOutput = (cfg.maxOutputTokens ?? 0) > 0
    ? Math.min(cfg.maxOutputTokens!, modelMaxTokens)
    : autoOutput
  const effectiveOutputTokens = Math.min(modelMaxTokens, Math.max(1_024, Math.min(requestedOutput, headroom)))

  const maxPromptBytes = (model.maxPromptKb ?? 0) > 0 ? Math.floor(model.maxPromptKb! * 1024) : 0
  const maxHistoryMessages = Math.max(36, Math.min(120, Math.floor(effectiveContextTokens / 1_500)))
  let toolOutputLiveChars = Math.max(12_000, Math.min(48_000, Math.floor(effectiveContextTokens * 0.2)))
  let toolOutputHistoryChars = Math.max(1_600, Math.min(4_000, Math.floor(effectiveContextTokens * 0.02)))
  if (maxPromptBytes > 0) {
    toolOutputLiveChars = Math.max(4_000, Math.min(toolOutputLiveChars, Math.floor(maxPromptBytes * 0.25)))
    toolOutputHistoryChars = Math.max(1_200, Math.min(toolOutputHistoryChars, Math.floor(maxPromptBytes * 0.04)))
  }
  const compactTriggerTokens = Math.max(8_000, Math.floor(effectiveContextTokens * 0.65))
  const compactKeepTokens = Math.max(4_000, Math.floor(effectiveContextTokens * 0.25))
  const summaryMaxChars = Math.max(1_500, Math.min(4_500, Math.floor(effectiveContextTokens * 0.02)))
  const summaryMaxTokens = Math.min(modelMaxTokens, Math.min(4_096, Math.max(600, Math.ceil(summaryMaxChars / 2))))

  return {
    modelContextWindow,
    modelMaxTokens,
    contextWindowPercent: pct,
    effectiveContextTokens,
    effectiveOutputTokens,
    maxPromptBytes,
    maxHistoryMessages,
    toolOutputLiveChars,
    toolOutputHistoryChars,
    compactTriggerTokens,
    compactKeepTokens,
    summaryMaxChars,
    summaryMaxTokens,
  }
}

const MAX_TOOL_OUTPUT_IN_HISTORY = 2400
const ACTIVE_WINDOW_MESSAGES = 36
const COMPACT_TRIGGER_MESSAGES = 44
const COMPACT_KEEP_TAIL = 16
const TURN_TIMEOUT_MS = 240_000
/** SA助手单次工具调用上限提高至 60 分钟（与 host_exec/ssh_exec 3600s 对齐），避免长耗时运维命令被提前腰斩。 */
const TOOL_RUN_TIMEOUT_MS = 3_600_000

async function runToolWithAbort(
  runPromise: Promise<ToolRunResult>,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<ToolRunResult> {
  if (signal.aborted) return { ok: false, output: '已按你的操作中止该工具调用。' }
  return await new Promise<ToolRunResult>(resolve => {
    let settled = false
    const done = (res: ToolRunResult): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      resolve(res)
    }
    const onAbort = (): void => done({ ok: false, output: '已按你的操作中止该工具调用。' })
    const timer = setTimeout(() => {
      done({ ok: false, output: `工具执行超过 ${Math.round(timeoutMs / 1000)} 秒未返回，已自动中止以释放当前会话。` })
    }, timeoutMs)
    timer.unref?.()
    signal.addEventListener('abort', onAbort, { once: true })
    runPromise.then(done, err => done({
      ok: false,
      output: `工具执行异常：${err instanceof Error ? err.message : String(err)}`,
    }))
  })
}
/** 单次用户请求因超时/模型故障中断后最多自动续跑次数。 */
const MAX_TURN_RESUMES = 3
const TYPING_PULSE_MS = 8_000

const CONFIRM_RE = /^\/?(?:确认|同意|批准|ok|yes)(?:\s+#?([A-Za-z0-9]{4}))?$/i
const APPROVE_ALWAYS_RE = /^\/?(?:记住(?:同类)?|始终(?:批准|同意))(?:\s+#?([A-Za-z0-9]{4}))?[。！! ]*$/i
const CANCEL_RE = /^\/?(?:取消|拒绝|放弃|cancel|no)(?:\s+#?([A-Za-z0-9]{4}))?$/i
const STATUS_RE = /^\/(?:状态|status)$/i
const PLANS_RE = /^\/(?:计划|dag|missions?)$/i
const HELP_RE = /^\/(?:帮助|help|\?)$/i
const RESET_RE = /^\/(?:新对话|重置|清空|reset|new)$/i
const COMPACT_RE = /^\/(?:压缩|精简|compact)$/i
const STOP_RE = /^\/(?:停止|中断|打断|stop|abort)$/i
const DIRECT_RE = /^\/(?:直通|直接派单|task)\s+([\s\S]+)$/i
/** 保留 `/总控` 作为 `/SA`、`/助手` 的向后兼容斜杠命令别名。 */
const SA_ALIAS_SOLO_RE = /^\/(?:SA|助手|总控)$/i
const SA_ALIAS_CMD_RE = /^\/(?:SA|助手|总控)\s+([\s\S]+)$/i

const READ_ONLY_HOST_ACTIONS = new Set([
  'host_inspect', 'host_logs', 'host_files', 'host_read_file', 'host_processes',
  'podman_ps', 'podman_images', 'podman_logs', 'service_status', 'service_list',
  'host_net_diag', 'host_http_probe', 'proxy_status',
])

const READ_ONLY_SUBSYSTEM_ACTIONS = new Set([
  'memory_recall', 'skill_list', 'contracts_list', 'schedules_list',
  'missions_list', 'evolution_benchmarks', 'plugin_proposals_list',
])

function isReadOnlyToolCall(tc: ToolCall): boolean {
  if (tc.name === 'platform_query') {
    const act = typeof tc.arguments.action === 'string' ? tc.arguments.action.trim() : ''
    return !act.startsWith('browser_')
  }
  if (tc.name === 'host_ops') {
    const act = typeof tc.arguments.action === 'string' ? tc.arguments.action.trim() : ''
    return READ_ONLY_HOST_ACTIONS.has(act)
  }
  if (tc.name === 'subsystem_action') {
    const act = typeof tc.arguments.action === 'string' ? tc.arguments.action.trim() : ''
    return READ_ONLY_SUBSYSTEM_ACTIONS.has(act)
  }
  return false
}

/** 归一化只读轮询输出中的易变遥测字段，避免 uptimeSec / calls 等变化掩盖实质空轮询。 */
function normalizePollOutput(text: string): string {
  return text
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g, '<TS>')
    .replace(/"(?:calls|uptimeSec|latencyMs|promptTokens|completionTokens|freeMemMb)":\s*\d+/g, '"<N>":0')
    .replace(/"costUsd":\s*[0-9.]+/g, '"costUsd":0')
    .replace(/"loadAvg":\s*\[[^\]]*\]/g, '"loadAvg":[]')
}

const HALLUCINATION_RE = /工具未挂载|未挂载.{0,24}(?:工具|host_ops|platform_query|subsystem_action|dispatch_ticket)|unknown\s+tool|manage_task/i

/** 计算不会拆散 `assistant(toolCalls)` 与配对 `tool` 消息的安全压缩切分下标（未找到则返回 -1）。 */
export function findSafeCompactCutIndex(active: readonly DirectorMessage[], keepTail: number, minCut = 4): number {
  let cutIndex = active.length - keepTail
  const floor = Math.max(1, minCut)
  if (cutIndex <= floor) return -1
  while (cutIndex > floor) {
    const cur = active[cutIndex]!
    const prev = active[cutIndex - 1]!
    const safeStart = cur.role === 'user' || cur.role === 'event'
    const prevClean = prev.role !== 'assistant' || !prev.toolCalls || prev.toolCalls.length === 0
    if (safeStart && prevClean) return cutIndex
    cutIndex -= 1
  }
  return -1
}

function buildToolAuditFallbackSummary(toolsUsed: readonly DirectorToolAudit[], maxSteps: number, reasonText: string): string {
  const recent = toolsUsed.slice(-10).map((t, idx) => {
    const act = typeof t.args.action === 'string' && t.args.action ? `(${t.args.action})` : ''
    const status = t.ok ? '✅' : '❌'
    return `${idx + 1}. ${status} \`${t.name}${act}\`：${safeSummary(t.summary || (t.ok ? '已完成' : '失败'), 120)}`
  })
  return [
    `本轮已执行完成 ${toolsUsed.length} 次工具调用${toolsUsed.length >= maxSteps ? `（已达单轮 ${maxSteps} 步上限自动收口）` : ''}，${reasonText}：`,
    ...recent,
    '',
    '如需继续推进剩余事项，请直接回复具体要求或「继续」。',
  ].join('\n')
}

function safeSummary(text: string, max = 140): string {
  const one = text.replace(/\s+/g, ' ').trim()
  return one.length <= max ? one : `${one.slice(0, max - 1)}…`
}

const PERMISSION_MODE_LABELS: Record<RunnerPermissionMode, string> = {
  plan: '仅规划只读',
  manual: '谨慎受限',
  acceptEdits: '自动编辑',
  auto: '智能全自动',
  dontAsk: '免确认',
  bypassPermissions: '完全权限（最高权限：完全执行所有操作）',
}

function formatContextConstraintPrefix(rawContext: unknown): string {
  if (!rawContext || typeof rawContext !== 'object' || Array.isArray(rawContext)) return ''
  const ctx = rawContext as Record<string, unknown>
  const hints: string[] = []
  const projectId = typeof ctx.projectId === 'string' ? ctx.projectId.trim() : ''
  const projectName = typeof ctx.projectName === 'string' ? ctx.projectName.trim() : ''
  const projectMode = typeof ctx.projectMode === 'string' ? ctx.projectMode.trim() : ''
  const customDir = typeof ctx.customDir === 'string' ? ctx.customDir.trim() : ''
  const runnerId = typeof ctx.runnerId === 'string' ? ctx.runnerId.trim() : ''
  const model = typeof ctx.model === 'string' ? ctx.model.trim() : ''
  const thinkingLevel = typeof ctx.thinkingLevel === 'string' ? ctx.thinkingLevel.trim() : ''
  const permissionMode = typeof ctx.permissionMode === 'string' ? normalizePermissionMode(ctx.permissionMode) : undefined
  const strategy = typeof ctx.strategy === 'string' ? ctx.strategy.trim() : ''
  const requireVerify = ctx.requireVerify === true

  if (projectId) {
    hints.push(`目标项目：${projectName ? `${projectName} (${projectId})` : projectId}${projectMode ? `，挂载模式：${projectMode}` : ''}`)
  }
  if (customDir) {
    hints.push(`宿主机自定义目录（customDir）：${customDir}`)
  }
  if (runnerId) {
    hints.push(`指定执行引擎（runnerId）：${runnerId}`)
  }
  if (model) {
    hints.push(`指定模型（model）：${model}`)
  }
  if (thinkingLevel) {
    hints.push(`思考深度（thinkingLevel）：${thinkingLevel}`)
  }
  if (permissionMode && runnerId !== 'script') {
    hints.push(`执行权限（permissionMode）：${permissionMode}（${PERMISSION_MODE_LABELS[permissionMode]}）`)
  }
  if (strategy === 'plan_first') {
    hints.push('执行策略：请先通过 mission_create(autoStart:false) 生成 DAG 方案供确认，不要立即启动')
  } else if (strategy === 'council_first') {
    hints.push('执行策略：请先发起多角色会商（council_start）敲定方案再实施')
  }
  if (requireVerify) {
    hints.push('验收要求：必须建立任务约定并附带客观验收证据（测试命令/浏览器自检/数据核对）后方可交付')
  }
  if (hints.length === 0) return ''
  return `[结构化会话上下文]\n- ${hints.join('\n- ')}`
}

function clipHistoricalToolOutput(content: string, maxChars: number): string {
  if (content.length <= maxChars) return content
  const headLen = Math.max(200, Math.floor(maxChars * 0.7))
  const tailLen = Math.max(120, maxChars - headLen - 28)
  if (headLen + tailLen + 28 >= content.length) return content.slice(0, maxChars)
  return `${content.slice(0, headLen)}\n…（历史工具输出已省略 ${content.length - headLen - tailLen} 字）…\n${content.slice(-tailLen)}`
}

function isBackgroundPassiveEvent(msg: DirectorMessage): boolean {
  return msg.role === 'event' && msg.meta?.autoTrigger !== true
}

function eventDedupeKey(msg: DirectorMessage): string | undefined {
  if (!isBackgroundPassiveEvent(msg)) return undefined
  const kind = typeof msg.meta?.eventKind === 'string' ? msg.meta.eventKind : ''
  if (!kind) return undefined
  if (kind === 'host.alert') {
    const alertKey = typeof msg.meta?.alertKey === 'string' && msg.meta.alertKey
      ? msg.meta.alertKey
      : msg.content.split(/\r?\n/)[0]?.slice(0, 48) ?? 'host.alert'
    return `host.alert:${alertKey}`
  }
  const ticketId = typeof msg.meta?.ticketId === 'string' ? msg.meta.ticketId : ''
  if (ticketId) return `${kind}:${ticketId}`
  return undefined
}

/**
 * 将数据库中的活跃消息整理成合法、可缓存的 AgentMessage 列表：
 * - 自动过滤瞬态进度播报（`milestone.progress` / `ephemeral`）、去重同类重复告警与过期旧状态，并合并相邻后台通知块；
 * - 若用户消息附带 `meta.context`，仅在发往模型的消息中附带结构化上下文（保持 `DirectorMessage.content` 纯净，且兼容历史 `[需求上下文约束]`）；
 * - 确保第一条必须是 `user`，绝不以孤立的 `tool` 或 `assistant` 开头；
 * - 容错处理历史上可能夹在 `assistant(toolCalls)` 与 `tool` 之间的插队 `event`，确保工具配对完整不丢失；
 * - 对较早轮次的历史工具输出按新旧衰减裁剪，同时剔除历史退化复读/伪装报错回复。
 */
export function buildConversationWindow(
  messages: readonly DirectorMessage[],
  maxItemsOrOpts: number | { maxItems?: number; maxTokens?: number; maxBytes?: number; maxToolOutputChars?: number } = ACTIVE_WINDOW_MESSAGES,
): AgentMessage[] {
  const maxItems = typeof maxItemsOrOpts === 'number'
    ? maxItemsOrOpts
    : (maxItemsOrOpts.maxItems ?? ACTIVE_WINDOW_MESSAGES)
  const maxTokens = typeof maxItemsOrOpts === 'number' ? undefined : maxItemsOrOpts.maxTokens
  const maxBytes = typeof maxItemsOrOpts === 'number' ? undefined : maxItemsOrOpts.maxBytes
  const maxToolOutputChars = Math.max(
    500,
    typeof maxItemsOrOpts === 'number'
      ? MAX_TOOL_OUTPUT_IN_HISTORY
      : (maxItemsOrOpts.maxToolOutputChars ?? MAX_TOOL_OUTPUT_IN_HISTORY),
  )

  // 1. 预过滤噪声与重复后台事件（瞬态里程碑不进上下文；同 alertKey/同工单旧事件只留最新一条；工单已结束则丢弃旧告警）
  const endedTickets = new Set<string>()
  const latestEventIdByKey = new Map<string, number>()
  const passiveEventIds: number[] = []
  for (const m of messages) {
    if (!isBackgroundPassiveEvent(m)) continue
    const kind = typeof m.meta?.eventKind === 'string' ? m.meta.eventKind : ''
    const ticketId = typeof m.meta?.ticketId === 'string' ? m.meta.ticketId : ''
    if (kind === 'ticket.ended' && ticketId) endedTickets.add(ticketId)
  }
  for (const m of messages) {
    if (!isBackgroundPassiveEvent(m)) continue
    if (m.meta?.ephemeral === true) continue
    const kind = typeof m.meta?.eventKind === 'string' ? m.meta.eventKind : ''
    if (kind === 'milestone.progress') continue
    const ticketId = typeof m.meta?.ticketId === 'string' ? m.meta.ticketId : ''
    if (ticketId && endedTickets.has(ticketId) && (kind === 'ticket.stalled' || kind === 'ticket.attention')) {
      continue
    }
    const key = eventDedupeKey(m)
    if (key) latestEventIdByKey.set(key, m.id)
    passiveEventIds.push(m.id)
  }
  const keptPassiveSet = new Set<number>()
  for (let idx = passiveEventIds.length - 1; idx >= 0 && keptPassiveSet.size < MAX_CONTEXT_BACKGROUND_EVENTS; idx -= 1) {
    const id = passiveEventIds[idx]!
    const msg = messages.find(x => x.id === id)
    if (!msg) continue
    const key = eventDedupeKey(msg)
    if (key && latestEventIdByKey.get(key) !== id) continue
    keptPassiveSet.add(id)
  }

  const cleanedSource = messages.filter(m => {
    if (!isBackgroundPassiveEvent(m)) return true
    return keptPassiveSet.has(m.id)
  })

  const tail = cleanedSource.length > maxItems ? cleanedSource.slice(-maxItems) : [...cleanedSource]
  // 跳过开头的非 user/event 消息，确保首条不是悬空的 tool 或 assistant
  let start = 0
  while (start < tail.length && tail[start]!.role !== 'user' && tail[start]!.role !== 'event') {
    start += 1
  }
  const sliced = tail.slice(start)

  // 计算每个下标属于第几个用户/自动唤醒轮次，用于对较早轮次的历史工具输出做新旧衰减
  let totalTurns = 0
  const turnIndexAt: number[] = new Array(sliced.length).fill(0)
  for (let i = 0; i < sliced.length; i += 1) {
    const m = sliced[i]!
    if (m.role === 'user' || (m.role === 'event' && m.meta?.autoTrigger === true)) {
      totalTurns += 1
    }
    turnIndexAt[i] = totalTurns
  }
  const recentTurnThreshold = Math.max(1, totalTurns - RECENT_FULL_TOOL_TURNS + 1)

  const groups: Array<{ msgs: AgentMessage[]; isPassiveEvent?: boolean }> = []

  const pushPassiveEvent = (content: string): void => {
    const clipped = content.length > MAX_CONTEXT_EVENT_CHARS
      ? `${content.slice(0, MAX_CONTEXT_EVENT_CHARS - 1)}…`
      : content
    const prev = groups[groups.length - 1]
    if (prev?.isPassiveEvent && prev.msgs.length === 1 && prev.msgs[0]!.role === 'user') {
      prev.msgs[0] = { role: 'user', content: `${prev.msgs[0]!.content}\n\n---\n\n${clipped}` }
      return
    }
    groups.push({ isPassiveEvent: true, msgs: [{ role: 'user', content: `[平台后台事件通知]\n${clipped}` }] })
  }

  for (let i = 0; i < sliced.length; i += 1) {
    const msg = sliced[i]!
    if (msg.role === 'user') {
      const ctxPrefix = formatContextConstraintPrefix(msg.meta?.context)
      const content = ctxPrefix && !msg.content.startsWith('[需求上下文约束]')
        ? `${ctxPrefix}\n\n${msg.content}`
        : msg.content
      groups.push({ msgs: [{ role: 'user', content }] })
    } else if (msg.role === 'event') {
      if (isBackgroundPassiveEvent(msg)) {
        pushPassiveEvent(msg.content)
      } else {
        groups.push({ msgs: [{ role: 'user', content: `[平台后台事件通知]\n${msg.content}` }] })
      }
    } else if (msg.role === 'assistant') {
      if (msg.toolCalls && msg.toolCalls.length > 0) {
        // 收集紧随其后的匹配 tool 结果；兼容历史上可能夹在中间的后台 event（将其挪到工具对之后，防止撕裂配对）
        const expected = new Set(msg.toolCalls.map(tc => tc.id))
        const results: AgentMessage[] = []
        const interleavedEvents: string[] = []
        const isRecentTurn = (turnIndexAt[i] ?? totalTurns) >= recentTurnThreshold
        const toolCap = isRecentTurn ? maxToolOutputChars : Math.min(maxToolOutputChars, AGED_TOOL_OUTPUT_MAX_CHARS)
        let j = i + 1
        while (j < sliced.length) {
          const cand = sliced[j]!
          if (cand.role === 'tool') {
            if (cand.toolCallId && expected.has(cand.toolCallId)) {
              results.push({
                role: 'tool',
                toolCallId: cand.toolCallId,
                name: cand.toolName || 'tool',
                content: clipHistoricalToolOutput(cand.content, toolCap),
              })
              expected.delete(cand.toolCallId)
            }
            j += 1
            continue
          }
          if (expected.size > 0 && isBackgroundPassiveEvent(cand)) {
            interleavedEvents.push(cand.content)
            j += 1
            continue
          }
          break
        }
        if (expected.size === 0) {
          groups.push({ msgs: [{ role: 'assistant', content: msg.content, toolCalls: msg.toolCalls }, ...results] })
        } else if (msg.content.trim() && !detectDisguisedUpstreamError(msg.content) && !isNoisyDegeneratedHistoryReply(msg.content)) {
          groups.push({ msgs: [{ role: 'assistant', content: msg.content }] })
        }
        for (const evText of interleavedEvents) {
          pushPassiveEvent(evText)
        }
        i = j - 1
      } else if (!detectDisguisedUpstreamError(msg.content) && !isNoisyDegeneratedHistoryReply(msg.content)) {
        groups.push({ msgs: [{ role: 'assistant', content: stripMissedNoticePrefix(msg.content) || msg.content }] })
      }
    }
    // 悬空的 tool 消息自然跳过
  }

  const msgGroups = groups.map(g => g.msgs)
  const hasTokenCap = maxTokens !== undefined && maxTokens > 0
  const hasByteCap = maxBytes !== undefined && maxBytes > 0
  if ((!hasTokenCap && !hasByteCap) || msgGroups.length === 0) {
    return msgGroups.flat()
  }

  const groupTokens = (g: readonly AgentMessage[]): number => g.reduce((acc, m) => (
    acc + estimateTextTokens(m.content) + ('toolCalls' in m && m.toolCalls ? estimateTextTokens(JSON.stringify(m.toolCalls)) : 0) + 16
  ), 0)
  const groupBytes = (g: readonly AgentMessage[]): number => g.reduce((acc, m) => acc + agentMessageBytes(m), 0)

  const selected: AgentMessage[][] = []
  let usedTokens = 0
  let usedBytes = 0
  for (let i = msgGroups.length - 1; i >= 0; i -= 1) {
    const g = msgGroups[i]!
    const gt = groupTokens(g)
    const gb = groupBytes(g)
    if (
      selected.length > 0
      && ((hasTokenCap && usedTokens + gt > maxTokens!) || (hasByteCap && usedBytes + gb > maxBytes!))
    ) {
      break
    }
    selected.unshift(g)
    usedTokens += gt
    usedBytes += gb
  }
  while (selected.length > 1 && selected[0]![0]?.role !== 'user') {
    selected.shift()
  }
  return selected.flat()
}

/**
 * 在发送上游请求前按 UTF-8 字节上限安全裁剪消息列表：
 * - 优先按对话轮次（从 user 开始直到下一条 user 前）从最旧头部丢弃，始终保留最新 user 提问及其工具链；
 * - 若当前轮次自身仍超字节预算，从旧到新压缩较早的 `tool` 输出（优先保住最新工具结果），必要时再从本轮最早的 tool 对清理，绝不拆散配对或丢弃最后一条 user。
 */
export function trimConversationToBudget(messages: readonly AgentMessage[], maxBytes: number): AgentMessage[] {
  if (maxBytes <= 0 || messages.length === 0) return [...messages]
  const bytesOf = (list: readonly AgentMessage[]): number => list.reduce((sum, m) => sum + agentMessageBytes(m), 0)
  if (bytesOf(messages) <= maxBytes) return [...messages]

  // 先跳过游离在首条 user 之前的消息
  let start = 0
  while (start < messages.length && messages[start]!.role !== 'user') {
    start += 1
  }
  if (start >= messages.length) return []

  // 按轮次打包：每个 user 消息开启一个轮次（包含其后的 assistant / tool 直至下一条 user）
  const turns: AgentMessage[][] = []
  for (let i = start; i < messages.length; i += 1) {
    const msg = messages[i]!
    if (msg.role === 'user' || turns.length === 0) {
      turns.push([msg])
    } else {
      turns[turns.length - 1]!.push(msg)
    }
  }

  let usedBytes = turns.reduce((acc, t) => acc + bytesOf(t), 0)
  while (turns.length > 1 && usedBytes > maxBytes) {
    const dropped = turns.shift()!
    usedBytes -= bytesOf(dropped)
  }

  const current = turns.flat().map(m => ({ ...m }))
  usedBytes = bytesOf(current)
  if (usedBytes <= maxBytes) return current

  const TOOL_SUFFIX = '…（已按请求体字节上限压缩旧工具输出）'
  const suffixBytes = utf8Bytes(TOOL_SUFFIX)
  const lastToolIdx = (() => {
    for (let k = current.length - 1; k >= 0; k -= 1) {
      if (current[k]!.role === 'tool') return k
    }
    return -1
  })()

  const shrinkToolAt = (idx: number): void => {
    const msg = current[idx]!
    if (msg.role !== 'tool') return
    const curBytes = agentMessageBytes(msg)
    const curContentBytes = utf8Bytes(msg.content)
    const needDrop = usedBytes - maxBytes
    if (needDrop <= 0 || curContentBytes <= 400) return
    const targetContentBytes = Math.max(400, curContentBytes - needDrop)
    const keepBytes = Math.max(200, targetContentBytes - suffixBytes)
    if (keepBytes >= curContentBytes) return
    let cutChars = Math.min(
      msg.content.length,
      Math.max(120, Math.floor(msg.content.length * (keepBytes / Math.max(1, curContentBytes)))),
    )
    while (cutChars > 120 && utf8Bytes(msg.content.slice(0, cutChars)) > keepBytes) {
      cutChars = Math.max(120, Math.floor(cutChars * 0.85))
    }
    const shrunkContent = `${msg.content.slice(0, cutChars)}${TOOL_SUFFIX}`
    if (utf8Bytes(shrunkContent) < curContentBytes) {
      current[idx] = { ...msg, content: shrunkContent }
      usedBytes -= curBytes - agentMessageBytes(current[idx]!)
    }
  }

  for (let i = 0; i < current.length && usedBytes > maxBytes; i += 1) {
    if (i === lastToolIdx) continue
    if (current[i]!.role === 'tool') shrinkToolAt(i)
  }
  if (usedBytes > maxBytes && lastToolIdx >= 0) {
    shrinkToolAt(lastToolIdx)
  }

  // 若单轮内大量多步工具调用压缩后仍超预算，在保留首条 user 的前提下丢弃最早的 [assistant, ...tools] 原子块
  if (usedBytes > maxBytes && current.length > 1) {
    const headUser = current[0]!
    const blocks: AgentMessage[][] = []
    for (let i = 1; i < current.length; i += 1) {
      const msg = current[i]!
      if (msg.role === 'assistant' && msg.toolCalls && msg.toolCalls.length > 0) {
        const blk: AgentMessage[] = [msg]
        let j = i + 1
        while (j < current.length && current[j]!.role === 'tool') {
          blk.push(current[j]!)
          j += 1
        }
        blocks.push(blk)
        i = j - 1
      } else {
        blocks.push([msg])
      }
    }
    while (blocks.length > 1 && usedBytes > maxBytes) {
      const dropped = blocks.shift()!
      usedBytes -= bytesOf(dropped)
    }
    return [headUser, ...blocks.flat()]
  }

  return current
}

interface PendingInboundBatch {
  channel: InboundChannel
  userId: string
  chatId: string
  lastMessageId: string
  texts: string[]
  timer?: ReturnType<typeof setTimeout>
}

/** 可以收发对话的即时通讯通道。 */
type InboundChannel = 'wechat' | 'feishu' | 'qq'
const CHANNEL_LABEL: Record<InboundChannel, string> = { wechat: '微信', feishu: '飞书', qq: 'QQ' }

function parseQqTarget(userId: string): { to: string; chatType: 'c2c' | 'group' } {
  if (userId.startsWith('group:')) return { to: userId.slice(6), chatType: 'group' }
  return { to: userId, chatType: 'c2c' }
}

function unwrapUntrustedData(raw: string): string {
  const trimmed = raw.trim()
  const m = /^\[UNTRUSTED_DATA:[^\]]+\]\r?\n([\s\S]*?)\r?\n\[\/UNTRUSTED_DATA\]$/i.exec(trimmed)
  return (m ? m[1]! : trimmed).trim()
}

function truncateHeadTail(text: string, maxChars = 600): string {
  const clean = text.trim()
  if (clean.length <= maxChars) return clean
  const headLen = Math.floor(maxChars * 0.35)
  const tailLen = maxChars - headLen - 20
  const omitted = clean.length - headLen - tailLen
  return `${clean.slice(0, headLen).trimEnd()}\n…（中间省略 ${omitted} 字符）…\n${clean.slice(-tailLen).trimStart()}`
}

/** 将高危工具执行的原始返回值整理为面向主人的准确、可读结果说明（绝不丢弃退出码、报错与关键输出）。 */
function formatPendingActionOutcome(
  action: PendingAction,
  executed: ToolRunResult,
  redact: (text: string) => string,
): string {
  const rawClean = redact(unwrapUntrustedData(executed.output))
  const details: string[] = []

  if (rawClean) {
    let parsed: Record<string, unknown> | undefined
    if (rawClean.startsWith('{') && rawClean.endsWith('}')) {
      try {
        const obj = JSON.parse(rawClean) as unknown
        if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
          parsed = obj as Record<string, unknown>
        }
      } catch { /* fallback to plain text */ }
    }

    if (parsed) {
      if (typeof parsed.error === 'string' && parsed.error.trim()) {
        details.push(`• 错误原因：${parsed.error.trim()}`)
      }
      if (typeof parsed.message === 'string' && parsed.message.trim()) {
        details.push(`• 执行说明：${parsed.message.trim()}`)
      }
      if (typeof parsed.ticketId === 'string' && parsed.ticketId.trim()) {
        details.push(`• 关联工单：${parsed.ticketId.trim()}`)
      }
      if (action.toolName === 'dispatch_ticket' && parsed.onCompleteRegistered === true && typeof parsed.followupId === 'string') {
        details.push(`• 已登记自动续接：${parsed.followupId}（等待工单结束，尚未执行）`)
      }
      if (typeof parsed.section === 'string' && parsed.section.trim()) {
        details.push(`• 配置分区：${parsed.section.trim()}`)
      }
      if (Array.isArray(parsed.changed)) {
        const changed = parsed.changed.map(v => String(v)).filter(Boolean)
        details.push(`• 变更项：${changed.length > 0 ? changed.slice(0, 12).join('、') : '无实际变更'}`)
      }
      if (Array.isArray(parsed.deleted)) {
        details.push(`• 已删除：${parsed.deleted.length} 项`)
      }
      if (typeof parsed.freedBytes === 'number' && Number.isFinite(parsed.freedBytes)) {
        details.push(`• 释放空间：${(parsed.freedBytes / 1024 / 1024).toFixed(2)} MB`)
      }
      if (typeof parsed.paused === 'boolean') {
        details.push(`• 平台接单状态：${parsed.paused ? '已暂停' : '已恢复接单'}`)
      }
      if (typeof parsed.image === 'string' && parsed.image.trim()) {
        details.push(`• 镜像：${parsed.image.trim()}`)
      }
      if (typeof parsed.name === 'string' && parsed.name.trim() && (action.toolName === 'ssh_manage' || action.toolName === 'secret_manage')) {
        details.push(`• 目标对象：${parsed.name.trim()}`)
      }
      if (typeof parsed.code === 'number' && Number.isFinite(parsed.code)) {
        details.push(`• 退出码：${parsed.code}`)
      }
      const cmdOut = typeof parsed.output === 'string'
        ? parsed.output.trim()
        : typeof parsed.out === 'string'
          ? parsed.out.trim()
          : ''
      if (cmdOut) {
        details.push(`• 返回输出：\n${truncateHeadTail(cmdOut, 480)}`)
      }
      if (details.length === 0) {
        details.push(truncateHeadTail(rawClean, 480))
      }
    } else {
      details.push(truncateHeadTail(rawClean, 600))
    }
  }

  const body = details.length > 0
    ? details.join('\n')
    : (executed.ok ? '操作已成功完成（命令无额外输出）。' : '操作执行失败且未返回详细日志，请检查控制台事件记录。')

  if (!executed.ok) {
    return `❌ 执行失败 #${action.id}（${action.toolName}）：${action.summary}\n【执行结果】\n${body}`
  }
  if (action.toolName === 'dispatch_ticket') {
    return `✅ 已派发工单 #${action.id}（审批编号，非任务完成通知）\n${body}`
  }
  return `✅ 已执行 #${action.id}（${action.toolName}）：${action.summary}\n【执行结果】\n${body}`
}

const QQ_WORKING_ACK_DEFAULT_MS = 12_000
const QQ_QUEUE_ACK_COOLDOWN_MS = 15_000
const MAX_TURN_STREAM_EVENTS = 200
const TURN_STREAM_TTL_MS = 30_000

interface TurnStreamState {
  turnToken: number
  active: boolean
  events: DirectorProgressEvent[]
  listeners: Set<(ev: DirectorProgressEvent) => void>
  cleanupTimer?: ReturnType<typeof setTimeout>
}

export class DirectorService {
  readonly store: DirectorStore
  readonly approvalGrants: ApprovalGrantStore
  readonly tools: DirectorToolExecutor
  private readonly doCallTool: typeof callToolModel
  private readonly doCallPlain: typeof callModel
  private readonly doNow: () => Date
  private readonly debounceMap = new Map<string, PendingInboundBatch>()
  private readonly userQueues = new Map<string, Promise<void>>()
  private readonly activeTurns = new Map<string, { token: number; startedAt: number; capMs: number; done: Promise<void>; resolveDone: () => void }>()
  private readonly sessionManualEpoch = new Map<string, number>()
  private readonly turnStateListeners = new Set<() => void>()
  private readonly activeControllers = new Map<string, AbortController>()
  private readonly turnStreams = new Map<string, TurnStreamState>()
  private readonly deferredEvents = new Map<string, Array<{ text: string; meta?: Record<string, unknown> }>>()
  private readonly compacting = new Set<string>()
  private readonly cardActionLocks = new Set<string>()
  private readonly decidingActions = new Set<string>()
  private readonly qqAckSentAt = new Map<string, number>()
  private readonly resumeTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly recentAutoIntents = new Map<string, { sessionId: string; content: string; at: number }>()
  private readonly lastContextDiagnostics = new Map<string, ContextPlanPartitionReport>()
  private turnSeq = 0
  private lastMemoryCompactAt = 0
  private closed = false

  constructor(private readonly deps: DirectorServiceDeps) {
    this.store = deps.store
    this.doCallTool = deps.callTool ?? callToolModel
    this.doCallPlain = deps.callPlain ?? callModel
    this.doNow = deps.now ?? (() => new Date())
    this.approvalGrants = new ApprovalGrantStore(this.store.db, this.doNow)
    this.tools = new DirectorToolExecutor({
      ...deps,
      store: deps.store,
      approvalGrants: this.approvalGrants,
      onAudit: event => this.logEvent(event.kind, event.level, event.text, event.data),
    })
    this.maybeCompactMemoriesIfNeeded(true)
    for (const wake of this.store.turnWakes.pending(Date.now())) this.armTurnWake(wake)
  }

  close(): void {
    this.closed = true
    for (const batch of this.debounceMap.values()) {
      if (batch.timer) clearTimeout(batch.timer)
    }
    this.debounceMap.clear()
    for (const t of this.resumeTimers.values()) clearTimeout(t)
    this.resumeTimers.clear()
    for (const st of this.turnStreams.values()) {
      if (st.cleanupTimer) clearTimeout(st.cleanupTimer)
      st.listeners.clear()
    }
    this.turnStreams.clear()
    for (const ctl of this.activeControllers.values()) ctl.abort(new Error('service_closed'))
    this.activeControllers.clear()
    for (const info of this.activeTurns.values()) info.resolveDone()
    this.activeTurns.clear()
    this.turnStateListeners.clear()
    this.deferredEvents.clear()
    this.lastContextDiagnostics.clear()
  }

  /** 获取指定会话最近一次真实发送给主助手模型的分区上下文计量与选择原因诊断（不含私密记忆正文）。 */
  getLastContextDiagnostics(sessionId: string): ContextPlanPartitionReport | undefined {
    return this.lastContextDiagnostics.get(sessionId)
  }

  /** 订阅 SA 助手后台推理启停事件（供 `/api/live/stream` 实时同步小宠物思考状态）。 */
  onTurnStateChange(listener: () => void): () => void {
    this.turnStateListeners.add(listener)
    return () => { this.turnStateListeners.delete(listener) }
  }

  private notifyTurnStateChange(): void {
    for (const fn of this.turnStateListeners) {
      try { fn() } catch { /* ignore */ }
    }
  }

  /** O(1) 返回当前后台推理中的 SA 助手会话摘要与待触发续接总数（供实时看板与悬浮宠物消费）。 */
  activeTurnSummary(): {
    busyCount: number
    busySessions: Array<{ sessionId: string; title: string; channel: string; startedAt: string }>
    pendingFollowups: number
  } {
    const busySessions: Array<{ sessionId: string; title: string; channel: string; startedAt: string }> = []
    for (const [sid, info] of this.activeTurns.entries()) {
      const sess = this.store.getSession(sid)
      busySessions.push({
        sessionId: sid,
        title: sess?.title || sess?.userId || sid.slice(0, 14),
        channel: sess?.channel || 'web',
        startedAt: new Date(info.startedAt).toISOString(),
      })
    }
    const pendingFollowups = this.store.listFollowups(undefined, true).length
    return {
      busyCount: busySessions.length,
      busySessions,
      pendingFollowups,
    }
  }

  /**
   * 微信入站入口：支持短窗防抖聚合 + 按用户严格串行排队 + 思考期 typing 心跳。
   * 返回 Promise 以便测试或调用方等待整批完成（正常线上可 fire-and-forget）。
   */
  handleWechatInbound(input: { from: string; chatId: string; messageId: string; text: string }): void {
    this.handleInbound('wechat', input)
  }

  /** 飞书私聊入站入口：与微信共用防抖聚合与串行队列，回复以卡片形式回到原消息下。 */
  handleFeishuInbound(input: { from: string; chatId: string; messageId: string; text: string }): void {
    this.handleInbound('feishu', input)
  }

  /** QQ 官方机器人入站入口（单聊使用 openId，群聊使用 `group:<group_openid>` 作为会话身份）。 */
  handleQqInbound(input: { from: string; chatId: string; messageId: string; text: string; chatType?: 'c2c' | 'group' }): void {
    const userId = input.chatType === 'group' && input.chatId ? `group:${input.chatId}` : input.from
    this.handleInbound('qq', {
      from: userId,
      chatId: input.chatId,
      messageId: input.messageId,
      text: input.text,
    })
  }

  private handleInbound(channel: InboundChannel, input: { from: string; chatId: string; messageId: string; text: string }): void {
    if (this.closed) return
    const text = input.text.trim()
    if (!text) return
    const cfg = this.deps.options.get().director
    const key = `${channel}:${input.from}`

    // 快捷口令不等待防抖，立刻响应
    const normalizedCmd = SA_ALIAS_CMD_RE.exec(text)?.[1]?.trim() ?? text
    const immediate = STATUS_RE.test(normalizedCmd) || PLANS_RE.test(normalizedCmd) || HELP_RE.test(normalizedCmd)
      || SA_ALIAS_SOLO_RE.test(text) || RESET_RE.test(normalizedCmd) || COMPACT_RE.test(normalizedCmd) || STOP_RE.test(normalizedCmd)
      || DIRECT_RE.test(normalizedCmd) || CONFIRM_RE.test(normalizedCmd) || APPROVE_ALWAYS_RE.test(normalizedCmd) || CANCEL_RE.test(normalizedCmd)
      || this.userQueues.has(key)
      || cfg.debounceMs <= 0

    if (immediate) {
      const existing = this.debounceMap.get(key)
      if (existing) {
        if (existing.timer) clearTimeout(existing.timer)
        this.debounceMap.delete(key)
        this.enqueueTurn(channel, input.from, input.chatId, input.messageId, [...existing.texts, text].join('\n'))
      } else {
        this.enqueueTurn(channel, input.from, input.chatId, input.messageId, text)
      }
      return
    }

    let batch = this.debounceMap.get(key)
    if (!batch) {
      batch = { channel, userId: input.from, chatId: input.chatId, lastMessageId: input.messageId, texts: [] }
      this.debounceMap.set(key, batch)
    }
    batch.texts.push(text)
    batch.chatId = input.chatId
    batch.lastMessageId = input.messageId
    if (batch.timer) clearTimeout(batch.timer)
    batch.timer = setTimeout(() => {
      const ready = this.debounceMap.get(key)
      this.debounceMap.delete(key)
      if (!ready || this.closed) return
      this.enqueueTurn(ready.channel, ready.userId, ready.chatId, ready.lastMessageId, ready.texts.join('\n'))
    }, cfg.debounceMs)
    batch.timer.unref?.()
  }

  /** 等待所有排队中的微信轮次处理完毕（主要用于单元测试）。 */
  async drain(): Promise<void> {
    await Promise.allSettled([...this.userQueues.values()])
  }

  /** 该通道是否配置了发送能力。 */
  private canDeliver(channel: string): channel is InboundChannel {
    return (channel === 'wechat' && Boolean(this.deps.sendWechat))
      || (channel === 'feishu' && Boolean(this.deps.sendFeishu))
      || (channel === 'qq' && Boolean(this.deps.sendQq))
  }

  /** 向指定 IM 通道投递一条消息（供定时巡检告警推送等跨模块复用，失败时可选写入离线补报队列）。 */
  async deliverChannelMessage(
    channel: DirectorChannel,
    userId: string,
    text: string,
    opts?: { queueUndeliveredOnFailure?: boolean; session?: Pick<DirectorSession, 'id' | 'channel' | 'userId'> },
  ): Promise<{ delivered: boolean; error?: string }> {
    const clean = text.trim()
    if (!clean || !this.canDeliver(channel)) return { delivered: false }
    try {
      await this.deliverTo(channel, userId, clean)
      return { delivered: true }
    } catch (err) {
      const msg = this.deps.redact(err instanceof Error ? err.message : String(err))
      if (opts?.queueUndeliveredOnFailure && opts.session) {
        this.store.addUndelivered(opts.session, clean)
      }
      this.deps.onError?.(err)
      return { delivered: false, error: msg }
    }
  }

  /** 把一段文字（或在飞书/QQ端升级为可点击按钮消息）发到指定通道的用户。 */
  private async deliverTo(
    channel: InboundChannel,
    userId: string,
    text: string,
    replyTo?: string,
    newPendingActions: readonly PendingAction[] = [],
  ): Promise<void> {
    if (channel === 'wechat') {
      if (!this.deps.sendWechat) throw new Error('微信发送未配置')
      await this.deps.sendWechat({ to: userId, text })
      return
    }
    if (channel === 'qq') {
      if (!this.deps.sendQq) throw new Error('QQ 发送未配置')
      const target = parseQqTarget(userId)
      const qqCfg = this.deps.options.get().qq
      const allowButtons = qqCfg?.interactiveButtons !== false
      if (allowButtons && newPendingActions.length > 0) {
        const first = newPendingActions[0]!
        const firstPayload = buildQqPendingActionPayload({
          actionId: first.id,
          toolName: first.toolName,
          summary: first.summary,
          expiresAt: first.expiresAt,
          replyBody: text,
          rememberable: first.meta?.rememberable === true,
        })
        await this.deps.sendQq({
          to: target.to,
          chatType: target.chatType,
          ...(replyTo ? { replyTo } : {}),
          ...firstPayload,
        })
        for (const extra of newPendingActions.slice(1, 4)) {
          const extraPayload = buildQqPendingActionPayload({
            actionId: extra.id,
            toolName: extra.toolName,
            summary: extra.summary,
            expiresAt: extra.expiresAt,
            rememberable: extra.meta?.rememberable === true,
          })
          await this.deps.sendQq({
            to: target.to,
            chatType: target.chatType,
            ...extraPayload,
          })
        }
        return
      }
      if (allowButtons) {
        const choices = extractQqChoiceButtons(text)
        if (choices.length >= 2) {
          const choicePayload = buildQqChoicePayload(text, choices)
          await this.deps.sendQq({
            to: target.to,
            chatType: target.chatType,
            ...(replyTo ? { replyTo } : {}),
            ...choicePayload,
          })
          return
        }
      }
      await this.deps.sendQq({
        to: target.to,
        chatType: target.chatType,
        ...(replyTo ? { replyTo } : {}),
        text: formatTextForQq(text),
      })
      return
    }
    const cfg = this.deps.options.get().director
    if (cfg.feishuInteractiveCards !== false && this.deps.sendFeishuCard && newPendingActions.length > 0) {
      const first = newPendingActions[0]!
      await this.deps.sendFeishuCard({
        to: userId,
        ...(replyTo ? { replyTo } : {}),
        card: buildPendingActionCard({
          actionId: first.id,
          toolName: first.toolName,
          summary: first.summary,
          expiresAt: first.expiresAt,
          replyBody: text,
          rememberable: first.meta?.rememberable === true,
        }),
        fallbackText: text,
      })
      for (const extra of newPendingActions.slice(1, 4)) {
        await this.deps.sendFeishuCard({
          to: userId,
          card: buildPendingActionCard({
            actionId: extra.id,
            toolName: extra.toolName,
            summary: extra.summary,
            expiresAt: extra.expiresAt,
            rememberable: extra.meta?.rememberable === true,
          }),
          fallbackText: `待确认高危操作 #${extra.id}（${extra.toolName}）：${extra.summary}。回复「/确认 ${extra.id}」执行。`,
        })
      }
      return
    }
    if (!this.deps.sendFeishu) throw new Error('飞书发送未配置')
    await this.deps.sendFeishu({ to: userId, text, ...(replyTo ? { replyTo } : {}) })
  }

  /** 从本轮工具审计或回复正文中提取需要附带一键确认按钮的待确认高危操作列表（含本轮新建及回复中点名催办的未决短码）。 */
  private createdActionsOf(res: DirectorChatResult): PendingAction[] {
    const ids = new Set(res.toolsUsed.map(t => t.pendingActionId).filter((v): v is string => Boolean(v)))
    if (res.reply && res.pendingActions.length > 0) {
      for (const m of res.reply.matchAll(/#([A-Z0-9]{4,8})\b/gi)) {
        const ref = m[1]?.toUpperCase()
        if (ref) ids.add(ref)
      }
    }
    if (ids.size === 0) return []
    return res.pendingActions.filter(a => ids.has(a.id.toUpperCase()) && a.status === 'pending')
  }

  private enqueueTurn(channel: InboundChannel, userId: string, chatId: string, messageId: string, combinedText: string): void {
    const queueKey = `${channel}:${userId}`
    const wasBusy = this.userQueues.has(queueKey)
    const normalizedCmd = SA_ALIAS_CMD_RE.exec(combinedText)?.[1]?.trim() ?? combinedText
    const isInstantShortcut = STATUS_RE.test(normalizedCmd) || PLANS_RE.test(normalizedCmd) || HELP_RE.test(normalizedCmd)
      || SA_ALIAS_SOLO_RE.test(combinedText) || RESET_RE.test(normalizedCmd) || COMPACT_RE.test(normalizedCmd) || STOP_RE.test(normalizedCmd)
      || CONFIRM_RE.test(normalizedCmd) || APPROVE_ALWAYS_RE.test(normalizedCmd) || CANCEL_RE.test(normalizedCmd)
    const qqAckDelayMs = this.deps.qqWorkingAckMs ?? QQ_WORKING_ACK_DEFAULT_MS

    // /停止 始终带外即时执行，绝不被卡死的旧队列阻塞
    if (STOP_RE.test(normalizedCmd)) {
      const session = this.store.getOrCreateSession(channel, userId)
      const stopped = this.abortSession(session.id)
      const reply = stopped
        ? '🛑 已发送中止信号，正在中断当前进行中的推理，请稍候 1–2 秒后即可发送新指令。'
        : 'ℹ️ 当前没有正在执行的推理轮次，直接发消息即可。'
      if (this.canDeliver(channel)) {
        const replyId = (channel === 'feishu' || channel === 'qq') && messageId ? messageId : undefined
        void this.deliverTo(channel, userId, reply, replyId).catch(() => undefined)
      }
      return
    }

    // 队列忙碌时，只读快捷口令（/状态、/计划、/帮助）带外即时返回，避免被长推理卡住
    if (wasBusy && (STATUS_RE.test(normalizedCmd) || PLANS_RE.test(normalizedCmd) || HELP_RE.test(normalizedCmd) || SA_ALIAS_SOLO_RE.test(combinedText))) {
      void (async () => {
        try {
          const session = this.store.getOrCreateSession(channel, userId)
          const reply = STATUS_RE.test(normalizedCmd)
            ? this.formatQuickStatus(session.id)
            : PLANS_RE.test(normalizedCmd)
              ? await this.formatQuickPlans()
              : this.formatQuickHelp()
          if (this.canDeliver(channel)) {
            const replyId = (channel === 'feishu' || channel === 'qq') && messageId ? messageId : undefined
            await this.deliverTo(channel, userId, reply, replyId)
          }
        } catch (err) {
          this.deps.onError?.(err)
        }
      })()
      return
    }

    // 队列忙碌时发送任何新人工指令：立即向当前轮次发送抢占中止信号，让旧轮次秒退并立刻处理新消息
    if (wasBusy && !isInstantShortcut) {
      const activeSess = this.store.getOrCreateSession(channel, userId)
      this.cancelTurnWake(activeSess.id)
      const ctl = this.activeControllers.get(activeSess.id)
      if (ctl && !ctl.signal.aborted) {
        this.activeControllers.delete(activeSess.id)
        ctl.abort(new Error('preempted'))
      }
    }

    const prev = this.userQueues.get(queueKey) ?? Promise.resolve()
    const next = prev.catch(() => undefined).then(async () => {
      if (this.closed) return
      const typing = channel === 'wechat' ? this.deps.sendWechatTyping : undefined
      let pulse: ReturnType<typeof setInterval> | undefined
      let qqWorkingTimer: ReturnType<typeof setTimeout> | undefined
      if (typing) {
        void typing(userId).catch(() => undefined)
        pulse = setInterval(() => {
          void typing(userId).catch(() => undefined)
        }, TYPING_PULSE_MS)
        pulse.unref?.()
      }
      // QQ 长耗时轮次兜底回执：若思考或工具调用超过 12 秒尚未收口，发送一次轻量受理提示
      if (channel === 'qq' && !isInstantShortcut && qqAckDelayMs > 0 && this.canDeliver('qq')) {
        const target = parseQqTarget(userId)
        qqWorkingTimer = setTimeout(() => {
          if (this.closed) return
          const nowMs = Date.now()
          const lastAck = this.qqAckSentAt.get(queueKey) ?? 0
          if (nowMs - lastAck < QQ_QUEUE_ACK_COOLDOWN_MS) return
          this.qqAckSentAt.set(queueKey, nowMs)
          void this.deps.sendQq?.({
            to: target.to,
            chatType: target.chatType,
            ...(messageId ? { replyTo: messageId } : {}),
            text: '⏳ 已收到，SA助手正在查询与整理回复，请稍候…',
          }).catch(() => undefined)
        }, qqAckDelayMs)
        qqWorkingTimer.unref?.()
      }
      const label = CHANNEL_LABEL[channel]
      try {
        const res = await this.chat({
          channel,
          userId,
          text: combinedText,
          verifiedImInbound: true,
          ...(channel === 'wechat' ? { wechatMeta: { chatId, messageId } } : {}),
        })
        if (qqWorkingTimer) { clearTimeout(qqWorkingTimer); qqWorkingTimer = undefined }
        if (res.reply && this.canDeliver(channel)) {
          try {
            const replyId = (channel === 'feishu' || channel === 'qq') && messageId ? messageId : undefined
            await this.deliverTo(channel, userId, res.reply, replyId, this.createdActionsOf(res))
          } catch (sendErr) {
            const msg = this.deps.redact(sendErr instanceof Error ? sendErr.message : String(sendErr))
            this.logEvent(`director.${channel}_send_failed`, 'warn', `SA助手回复${label}发送失败：${msg.slice(0, 80)}`, { userId, sessionId: res.sessionId })
            const sess = this.store.getSession(res.sessionId)
            if (sess) {
              const cleanReply = res.reply.replace(/^(?:【离线期间补报 \d+ 条】\n[\s\S]*?\n\n---\n\n)+/, '').trim()
              if (cleanReply) this.store.addUndelivered(sess, cleanReply)
            }
            this.deps.onError?.(sendErr)
          }
        }
      } catch (error) {
        this.deps.onError?.(error)
        const errMsg = this.deps.redact(error instanceof Error ? error.message : String(error))
        if (this.canDeliver(channel)) {
          const replyId = (channel === 'feishu' || channel === 'qq') && messageId ? messageId : undefined
          await this.deliverTo(channel, userId, `SA助手处理消息时遇到异常：${errMsg.slice(0, 200)}`, replyId)
            .catch(() => undefined)
        }
      } finally {
        if (qqWorkingTimer) clearTimeout(qqWorkingTimer)
        if (pulse) clearInterval(pulse)
        if (typing) {
          void typing(userId, 2).catch(() => undefined)
        }
      }
    })
    this.userQueues.set(queueKey, next)
    void next.finally(() => {
      if (this.userQueues.get(queueKey) === next) this.userQueues.delete(queueKey)
    })
  }

  /** 同步执行一轮 SA助手对话（微信、飞书、Web 后台与单测共用）。 */
  async chat(input: DirectorChatInput): Promise<DirectorChatResult> {
    const rawText = input.text.trim()
    const aliasSolo = !input.autoTrigger && SA_ALIAS_SOLO_RE.test(rawText)
    const aliasBody = !input.autoTrigger ? SA_ALIAS_CMD_RE.exec(rawText)?.[1]?.trim() : undefined
    const text = aliasBody || rawText
    const session = (input.sessionId ? this.store.getSession(input.sessionId) : undefined)
      ?? this.store.getOrCreateSession(input.channel, input.userId)
    // The stored channel is history, not proof of this turn's transport.
    // Console-opened private conversations carry an HTTP cookie binding; verified native IM inbound turns carry `im:` binding.
    const consoleBrowserBinding = !input.autoTrigger && !input.wechatMeta && input.channel === session.channel && input.userId === session.userId
      && ['web', 'wechat', 'qq', 'feishu'].includes(session.channel)
      ? input.browserBinding : undefined
    const imBrowserBinding = !consoleBrowserBinding && !input.autoTrigger && input.verifiedImInbound === true
      && ['wechat', 'feishu', 'qq'].includes(session.channel)
      && input.channel === session.channel && input.userId === session.userId
      && !input.userId.startsWith('group:') && input.userId !== 'anonymous'
      ? `im:${session.channel}:${session.userId}` : undefined
    const scheduledBrowserBinding = !consoleBrowserBinding && !imBrowserBinding
      && input.autoTrigger?.eventKind === 'schedule'
      && input.allowScheduledBrowser === true
      && session.channel === 'web'
      && session.userId === `schedule:${input.autoTrigger.targetId}`
      ? session.userId : undefined
    const browserBinding = consoleBrowserBinding ?? imBrowserBinding ?? scheduledBrowserBinding
    let consoleBrowserTurn = false
    const cfg = this.deps.options.get().director
    const trustedOwnerForPrompt = !input.userId.startsWith('group:') && input.userId !== 'anonymous'
    /** 个人私聊且设置中已显式开启「完全自主 + 免高危确认」时，放开过度的登录/链接强拦截，避免误杀本机 CLI 登录与 OAuth 回调。 */
    const personalFullAutonomy = trustedOwnerForPrompt
      && cfg.systemAutonomy === 'full'
      && cfg.confirmHighRisk === false

    // 若会话刚刚被客户端中止而 finally 尚在微任务收尾，先短暂让出一次事件循环避免误判并发忙碌
    if (!input.autoTrigger && this.activeTurns.has(session.id) && this.activeControllers.get(session.id)?.signal.aborted) {
      await new Promise(resolve => setTimeout(resolve, 80))
    }

    // 只读追问不改变原请求；新指令使旧代次失效。停止/重置由下方 abortSession 统一处理。
    if (!input.autoTrigger && text && !STOP_RE.test(text) && !RESET_RE.test(text)
      && !STATUS_RE.test(text) && !HELP_RE.test(text) && !PLANS_RE.test(text) && !aliasSolo
      && !this.activeTurns.has(session.id) && this.store.turnWakes.get(session.id)) {
      const replacement = /(?:改成|改为|改做|不要再|先别|停止|中止|撤销|取消|换成|别再)/.test(text)
      if (replacement || !analyzeUserIntent(text).readOnly) this.cancelTurnWake(session.id)
    }

    // 拉取此前推送失败的离线积压通知，附在回复顶部确保不漏重要动态
    const missed = this.store.takeUndelivered(session.id)
    const missedPrefix = missed.length > 0
      ? `【离线期间补报 ${missed.length} 条】\n${missed.map(m => `• ${m.text}`).join('\n')}\n\n---\n\n`
      : ''

    const finish = async (rawRes: DirectorChatResult): Promise<DirectorChatResult> => {
      const res: DirectorChatResult = {
        ...rawRes,
        pendingActions: rawRes.pendingActions.map(redactPendingAction),
      }
      if (!consoleBrowserTurn && input.deliverToWechat === true && res.reply && this.canDeliver(input.channel)) {
        const channel = input.channel
        try {
          await this.deliverTo(channel, input.userId, res.reply, undefined, this.createdActionsOf(res))
          return { ...res, wechatDelivered: true }
        } catch (err) {
          const msg = this.deps.redact(err instanceof Error ? err.message : String(err))
          this.logEvent(`director.${channel}_send_failed`, 'warn', `SA助手同步推送${CHANNEL_LABEL[channel]}失败：${msg.slice(0, 80)}`, { userId: input.userId, sessionId: res.sessionId })
          return { ...res, wechatDelivered: false, wechatError: msg }
        }
      }
      return res
    }

    if (!text) {
      return finish({
        sessionId: session.id,
        reply: `${missedPrefix}收到空消息，请问需要查询平台状态还是派发任务？`,
        toolsUsed: [],
        pendingActions: this.store.listPendingActions(session.id, true),
      })
    }

    if (!input.autoTrigger && !personalFullAutonomy && unsafeLoginLink(text)) {
      consoleBrowserTurn = true
      const reply = '登录地址包含账号、临时参数或片段，未打开。请从专用浏览器手动进入官网，或提供不含凭据的普通 HTTPS 入口（仅允许 ?p=login）。' + privateLogin
      this.store.addMessage({ sessionId: session.id, role: 'user', content: '[含敏感参数的登录链接已省略]' })
      this.store.addMessage({ sessionId: session.id, role: 'assistant', content: reply })
      return finish({ sessionId: session.id, reply: missedPrefix + reply, toolsUsed: [], pendingActions: this.store.listPendingActions(session.id, true) })
    }

    // 1. 零成本快捷口令处理（系统自动续接唤醒跳过快捷口令解析）
    if (!input.autoTrigger && STATUS_RE.test(text)) {
      const reply = `${missedPrefix}${this.formatQuickStatus(session.id)}`
      this.store.addMessage({ sessionId: session.id, role: 'user', content: rawText })
      this.store.addMessage({ sessionId: session.id, role: 'assistant', content: reply, meta: { shortcut: 'status' } })
      return finish({ sessionId: session.id, reply, toolsUsed: [], pendingActions: this.store.listPendingActions(session.id, true), shortcut: 'status' })
    }

    if (!input.autoTrigger && PLANS_RE.test(text)) {
      const reply = `${missedPrefix}${await this.formatQuickPlans()}`
      this.store.addMessage({ sessionId: session.id, role: 'user', content: rawText })
      this.store.addMessage({ sessionId: session.id, role: 'assistant', content: reply, meta: { shortcut: 'plans' } })
      return finish({ sessionId: session.id, reply, toolsUsed: [], pendingActions: this.store.listPendingActions(session.id, true), shortcut: 'plans' })
    }

    if (!input.autoTrigger && (HELP_RE.test(text) || aliasSolo)) {
      const reply = `${missedPrefix}${this.formatQuickHelp()}`
      this.store.addMessage({ sessionId: session.id, role: 'user', content: rawText })
      this.store.addMessage({ sessionId: session.id, role: 'assistant', content: reply, meta: { shortcut: 'help' } })
      return finish({ sessionId: session.id, reply, toolsUsed: [], pendingActions: this.store.listPendingActions(session.id, true), shortcut: 'help' })
    }

    if (!input.autoTrigger && STOP_RE.test(text)) {
      const stopped = this.abortSession(session.id)
      const reply = `${missedPrefix}${stopped ? '🛑 已中止当前进行中的推理轮次，可随时发起新对话。' : 'ℹ️ 当前没有正在执行的推理轮次。'}`
      this.store.addMessage({ sessionId: session.id, role: 'user', content: rawText })
      this.store.addMessage({ sessionId: session.id, role: 'assistant', content: reply, meta: { shortcut: 'stop' } })
      return finish({ sessionId: session.id, reply, toolsUsed: [], pendingActions: this.store.listPendingActions(session.id, true), shortcut: 'stop' })
    }

    if (!input.autoTrigger && RESET_RE.test(text)) {
      this.abortSession(session.id)
      this.store.resetSession(session.id, true)
      const reply = `${missedPrefix}已清空当前短期对话上下文，我们可以重新开始。历史记录仍保留在控制台审计中。`
      this.store.addMessage({ sessionId: session.id, role: 'assistant', content: '已清空当前短期对话上下文，我们可以重新开始。历史记录仍保留在控制台审计中。', meta: { shortcut: 'reset' } })
      return finish({ sessionId: session.id, reply, toolsUsed: [], pendingActions: this.store.listPendingActions(session.id, true), shortcut: 'reset' })
    }

    if (!input.autoTrigger && COMPACT_RE.test(text)) {
      const compacted = await this.compactSession(session.id, { force: true })
      const body = compacted.message
      const reply = `${missedPrefix}${body}`
      this.store.addMessage({ sessionId: session.id, role: 'user', content: rawText, meta: { shortcut: 'compact' } })
      this.store.addMessage({ sessionId: session.id, role: 'assistant', content: body, meta: { shortcut: 'compact', archived: compacted.archived } })
      return finish({ sessionId: session.id, reply, toolsUsed: [], pendingActions: this.store.listPendingActions(session.id, true), shortcut: 'compact' })
    }

    const directMatch = !input.autoTrigger ? DIRECT_RE.exec(text) : null
    if (directMatch) {
      const taskText = directMatch[1]!.trim()
      this.store.addMessage({ sessionId: session.id, role: 'user', content: rawText, meta: { shortcut: 'direct' } })
      const directPrecheck = this.tools.prechecker.evaluate({
        toolName: 'dispatch_ticket',
        args: { prompt: taskText },
        session,
        deps: {
          host: this.deps.host,
          store: this.store,
          ...(this.deps.plugins ? { plugins: this.deps.plugins } : {}),
          ...(this.deps.memories ? { memories: this.deps.memories } : {}),
          ...(this.deps.projects ? { projects: this.deps.projects } : {}),
          ...(this.deps.goals ? { goals: this.deps.goals } : {}),
        },
      })
      if (directPrecheck.kind === 'block') {
        const reply = `${missedPrefix}⚠️ 执行前检查已拦截直通派单：${directPrecheck.message}`
        this.store.addMessage({ sessionId: session.id, role: 'assistant', content: reply, meta: { shortcut: 'direct', blocked: true } })
        return finish({ sessionId: session.id, reply, toolsUsed: [], pendingActions: this.store.listPendingActions(session.id, true), shortcut: 'direct' })
      }
      if (directPrecheck.kind === 'require_confirm') {
        const pending = this.store.createPendingAction({
          sessionId: session.id,
          toolName: 'dispatch_ticket',
          args: { prompt: taskText },
          summary: directPrecheck.summary,
          meta: directPrecheck.meta,
        })
        const reply = `${missedPrefix}该直通任务命中强制确认限制，已生成待确认操作 #${pending.id}（${directPrecheck.summary}）。请回复「/确认 ${pending.id}」后执行。`
        this.store.addMessage({ sessionId: session.id, role: 'assistant', content: reply, meta: { shortcut: 'direct', pendingActionId: pending.id } })
        return finish({ sessionId: session.id, reply, toolsUsed: [], pendingActions: this.store.listPendingActions(session.id, true), shortcut: 'direct' })
      }
      if (input.channel === 'wechat' && input.wechatMeta && this.deps.directWechatFallback) {
        this.deps.directWechatFallback({
          from: input.userId,
          chatId: input.wechatMeta.chatId,
          messageId: input.wechatMeta.messageId,
          text: taskText,
        })
        const reply = `${missedPrefix}已按直通模式提交任务，进入平台受理队列。`
        this.store.addMessage({ sessionId: session.id, role: 'assistant', content: reply, meta: { shortcut: 'direct' } })
        return finish({ sessionId: session.id, reply, toolsUsed: [], pendingActions: this.store.listPendingActions(session.id, true), shortcut: 'direct' })
      }
      const created = await this.deps.host.createTicket(taskText)
      if (created.ticketId) this.store.linkTicket(created.ticketId, session)
      const reply = `${missedPrefix}${created.ticketId ? `已直接创建并派发工单 ${created.ticketId}。` : '已提交直通任务。'}`
      this.store.addMessage({ sessionId: session.id, role: 'assistant', content: reply, meta: { shortcut: 'direct', ticketId: created.ticketId } })
      return finish({ sessionId: session.id, reply, toolsUsed: [], pendingActions: this.store.listPendingActions(session.id, true), shortcut: 'direct' })
    }

    // 2. 高危操作二次确认快捷处理（仅当该会话存在待确认动作且非自动唤醒时命中）
    const rememberMatch = !input.autoTrigger ? APPROVE_ALWAYS_RE.exec(text) : null
    const confirmMatch = !input.autoTrigger && !rememberMatch ? CONFIRM_RE.exec(text) : null
    const approveMatch = rememberMatch || confirmMatch
    if (approveMatch) {
      const code = approveMatch[1]?.toUpperCase()
      const target = code ? this.store.getPendingAction(code) : this.store.latestPendingAction(session.id)
      if (target && target.sessionId === session.id && target.status === 'pending') {
        this.store.addMessage({ sessionId: session.id, role: 'user', content: rawText })
        const decided = await this.decidePendingAction(target.id, rememberMatch ? 'approve_always' : 'approve', { source: 'chat' })
        const failure = detectToolResultFailure(target.toolName, decided.ok, decided.output ?? decided.message)
        // 派单可能已在执行端受理，但没有本地回执。自动重试会造成重复工单。
        const needHeal = failure.failed && cfg.autoHeal && !this.closed && target.toolName !== 'dispatch_ticket'
        if (needHeal) {
          // chat() 可能处于 userQueues 队列中，延后到微任务/下一轮事件循环再触发自愈，严禁原地 await 造成队列自锁
          setImmediate(() => {
            void this.scheduleActionAutoHeal(session, target, decided, this.canDeliver(session.channel))
          })
        }
        const reply = `${missedPrefix}${decided.message}${needHeal ? '\n\n🔧 检测到执行存在异常，SA助手已自动启动排查与修复，完成后会立即汇报结果。' : ''}`
        this.store.addMessage({ sessionId: session.id, role: 'assistant', content: reply, meta: { shortcut: 'confirm', actionId: target.id } })
        return finish({ sessionId: session.id, reply, toolsUsed: [], pendingActions: this.store.listPendingActions(session.id, true), shortcut: 'confirm' })
      }
      if (code) {
        const reply = `${missedPrefix}未找到可确认的待办操作 #${code}（可能已执行、已取消或已过期）。`
        return finish({ sessionId: session.id, reply, toolsUsed: [], pendingActions: this.store.listPendingActions(session.id, true), shortcut: 'confirm' })
      }
    }

    const cancelMatch = !input.autoTrigger ? CANCEL_RE.exec(text) : null
    if (cancelMatch) {
      const code = cancelMatch[1]?.toUpperCase()
      const target = code ? this.store.getPendingAction(code) : this.store.latestPendingAction(session.id)
      if (target && target.sessionId === session.id && target.status === 'pending') {
        this.store.addMessage({ sessionId: session.id, role: 'user', content: rawText })
        const decided = await this.decidePendingAction(target.id, 'reject')
        const reply = `${missedPrefix}${decided.message}`
        this.store.addMessage({ sessionId: session.id, role: 'assistant', content: reply, meta: { shortcut: 'cancel', actionId: target.id } })
        return finish({ sessionId: session.id, reply, toolsUsed: [], pendingActions: this.store.listPendingActions(session.id, true), shortcut: 'cancel' })
      }
    }

    // 3. 单会话并发与即时抢占控制：
    // - 后台自动唤醒（autoTrigger）若撞上正在运行的轮次，等待前序轮次落盘；若等待期间主人已发起新对话则静默让路；
    // - 手动新消息撞上仍在运行的旧轮次时，立即抢占中止旧轮次并等待其安全落库工具闭合后立刻处理新消息。
    if (input.autoTrigger) {
      const startEpoch = this.sessionManualEpoch.get(session.id) ?? 0
      let waitRounds = 0
      while (this.activeTurns.has(session.id) && !this.closed && waitRounds < 20) {
        waitRounds += 1
        await this.activeTurns.get(session.id)?.done
      }
      if (this.closed || (this.sessionManualEpoch.get(session.id) ?? 0) !== startEpoch) {
        return finish({
          sessionId: session.id,
          reply: '',
          toolsUsed: [],
          pendingActions: this.store.listPendingActions(session.id, true),
        })
      }
    } else {
      this.sessionManualEpoch.set(session.id, (this.sessionManualEpoch.get(session.id) ?? 0) + 1)
      for (let attempt = 0; attempt < 2 && this.activeTurns.has(session.id) && !this.closed; attempt += 1) {
        await this.preemptSession(session.id)
      }
      if (this.activeTurns.has(session.id)) {
        return finish({
          sessionId: session.id,
          reply: `${missedPrefix}⏳ 上一轮工具收尾尚未退出，请 1 秒后再试或点击「停止」。`,
          toolsUsed: [],
          pendingActions: this.store.listPendingActions(session.id, true),
        })
      }
    }

    // 4. 预算闸门检查
    const budgetCheck = this.checkBudget()
    if (!budgetCheck.ok) {
      const reply = `${missedPrefix}${budgetCheck.reason}（仍可使用 /状态 查看实时面板，或到后台调高预算上限）。`
      this.store.addMessage({ sessionId: session.id, role: 'user', content: rawText })
      this.store.addMessage({ sessionId: session.id, role: 'assistant', content: reply })
      return finish({ sessionId: session.id, reply, toolsUsed: [], pendingActions: this.store.listPendingActions(session.id, true) })
    }

    // 4. 解析模型配置（优先尊重会话级模型覆盖，并参考健康熔断状态）
    const resolved = this.resolveModel(session)
    if (!resolved) {
      const reply = `${missedPrefix}SA助手当前没有可用的模型，请先在后台「设置 → 模型 / SA助手」启用至少一个模型服务商。`
      return finish({ sessionId: session.id, reply, toolsUsed: [], pendingActions: this.store.listPendingActions(session.id, true) })
    }

    // 5. 写入本轮触发消息（保留纯净正文并将结构化 context 写入 meta.context）并组装历史上下文
    const effectiveThinkingLevel = input.thinkingLevel
      ?? input.context?.thinkingLevel
      ?? (typeof session.preferences?.thinkingLevel === 'string' ? session.preferences.thinkingLevel as ThinkingLevel : undefined)
    const rawContext = input.context && Object.keys(input.context).length > 0 ? input.context : undefined
    const cleanedContext: DirectorChatContext | undefined = (() => {
      if (!rawContext) return undefined
      const copy: DirectorChatContext = { ...rawContext }
      if (copy.permissionMode === null) delete copy.permissionMode
      return Object.keys(copy).length > 0 ? copy : undefined
    })()
    const structuredContext = cleanedContext
    const incomingAttachments = (input.attachments ?? []).slice(0, 6)
    const attachmentMeta = incomingAttachments.length > 0
      ? incomingAttachments.map(att => ({
        name: att.name,
        mimeType: att.mimeType,
        ...(typeof att.size === 'number' ? { size: att.size } : {}),
        isImage: att.mimeType.startsWith('image/') && Boolean(att.dataUrl),
      }))
      : undefined
    let turnIntentAnalysis: UserIntentAnalysis | undefined
    let resumeSourceId = input.autoTrigger?.resumeSourceId
    const reportOnly = (input.autoTrigger?.eventKind === 'ticket.ended' || input.autoTrigger?.eventKind === 'council.ended')
      && (input.autoTrigger.reportOnly === true || !input.autoTrigger.followupIds?.length)
    if (input.autoTrigger?.eventKind === 'turn_resume' || reportOnly) {
      // A wake carries no new permission. Never redispatch a write from replayed history.
      turnIntentAnalysis = { ...analyzeUserIntent(text), readOnly: true, intentKind: 'status_query' }
    }
    if (input.autoTrigger) {
      this.store.addMessage({
        sessionId: session.id,
        role: 'event',
        content: text,
        meta: {
          autoTrigger: true,
          eventKind: input.autoTrigger.eventKind,
          targetId: input.autoTrigger.targetId,
          ...(input.autoTrigger.followupIds?.length ? { followupIds: input.autoTrigger.followupIds } : {}),
        },
      })
      this.logEvent('director.followup_triggered', 'info', `SA助手自动唤醒续接（${input.autoTrigger.targetId}）`, {
        sessionId: session.id,
        channel: input.channel,
        eventKind: input.autoTrigger.eventKind,
        targetId: input.autoTrigger.targetId,
      })
    } else {
      // Preserve the scope that produced each message. Later compaction must not rebind it
      // to whatever happens to be the current project at that time.
      const focus = rawContext?.focusTicketId?.trim() || session.focusTicketId
      const focusProject = focus ? this.deps.projects?.ticketProject?.(focus)?.id : undefined
      const currentSessionProjectId = typeof session.preferences.projectId === 'string'
        ? session.preferences.projectId : focusProject
      const known = this.deps.projects?.list?.() ?? []
      const knownProjects = known.map(({ id, name }) => ({
        id, name: known.some(other => other.id !== id && other.name === name) ? '' : name,
      }))
      const intentAnalysis = analyzeUserIntent(text, {
        knownProjects: structuredContext?.projectId !== undefined ? [] : knownProjects,
        currentProjectId: structuredContext?.projectId ?? currentSessionProjectId ?? null,
      })
      turnIntentAnalysis = intentAnalysis
      const activeProjForConstraints = structuredContext?.projectId ?? intentAnalysis.projectId ?? currentSessionProjectId ?? null
      const activeFocusForConstraints = structuredContext?.projectId === ''
        || (activeProjForConstraints && focusProject && activeProjForConstraints !== focusProject) ? null : focus || null
      const teamStoreForUser = getBotTeamStore(this.deps.plugins?.get('chief-team'))
      // 消息中显式 `@botHandle` 点名优先于常驻切换栏粘性 botHandle
      const userTurnBotRaw = teamStoreForUser
        ? (teamStoreForUser.parseMentions(text)[0] ?? (input.botHandle ? teamStoreForUser.getByHandle(input.botHandle) : undefined))
        : undefined
      const userTurnBot = userTurnBotRaw && userTurnBotRaw.enabled ? userTurnBotRaw : undefined
      const userMeta: Record<string, unknown> = {
        turnScope: { projectId: activeProjForConstraints, ticketId: activeFocusForConstraints,
          extractConstraints: !intentAnalysis.quotedOrHypothetical && !intentAnalysis.readOnly },
        ...(attachmentMeta ? { attachments: attachmentMeta } : {}),
        ...(structuredContext ? { context: structuredContext } : {}),
        ...(effectiveThinkingLevel ? { thinkingLevel: effectiveThinkingLevel } : {}),
        ...(userTurnBot ? {
          bot: {
            handle: userTurnBot.handle,
            name: userTurnBot.name,
            avatar: userTurnBot.avatar,
            roleTitle: userTurnBot.roleTitle,
          },
        } : {}),
      }
      const userMsg = this.store.addMessage({
        sessionId: session.id,
        role: 'user',
        content: text,
        ...(Object.keys(userMeta).length > 0 ? { meta: userMeta } : {}),
      })
      resumeSourceId = userMsg.id
      if (rawContext?.focusTicketId && rawContext.focusTicketId.trim()) {
        this.store.updateSession(session.id, { focusTicketId: rawContext.focusTicketId.trim() })
      }
      if (rawContext || input.thinkingLevel !== undefined) {
        this.store.mergeSessionContextPreferences(session.id, {
          ...(rawContext?.projectId !== undefined ? { projectId: rawContext.projectId } : {}),
          ...(rawContext?.projectName !== undefined ? { projectName: rawContext.projectName } : {}),
          ...(rawContext?.projectMode !== undefined ? { projectMode: rawContext.projectMode } : {}),
          ...(rawContext?.customDir !== undefined ? { customDir: rawContext.customDir } : {}),
          ...(rawContext?.runnerId !== undefined ? { runnerId: rawContext.runnerId } : {}),
          ...(rawContext?.model !== undefined ? { model: rawContext.model } : {}),
          ...(effectiveThinkingLevel !== undefined ? { thinkingLevel: effectiveThinkingLevel } : {}),
          ...(rawContext?.permissionMode !== undefined ? { permissionMode: rawContext.permissionMode } : {}),
        })
      }
      this.logEvent('director.message', 'info', `SA助手收到消息（${input.channel}）`, {
        sessionId: session.id,
        channel: input.channel,
        ...(attachmentMeta ? { attachmentCount: attachmentMeta.length } : {}),
      })
      // 0 Token 意图分析与同步落库：区分身份范围、项目绑定、撤销指令、临时指示与持久化偏好/强制约束
      if (intentAnalysis.projectId && structuredContext?.projectId === undefined) {
        this.store.mergeSessionContextPreferences(session.id, {
          projectId: intentAnalysis.projectId,
          ...(intentAnalysis.projectName ? { projectName: intentAnalysis.projectName } : {}),
        })
      }
      if (!intentAnalysis.quotedOrHypothetical && !intentAnalysis.readOnly) {
        this.store.extractAndSaveMessageConstraints(session.id, {
          id: userMsg.id,
          content: text,
          projectId: activeProjForConstraints,
          ticketId: activeFocusForConstraints,
        })
      }
      if (intentAnalysis.learningOptOut) {
        const curPrefs = (this.store.getSession(session.id) ?? session).preferences
        this.store.updateSession(session.id, { preferences: { ...curPrefs, learningDisabled: true } })
      }
      const trustedOwner = !input.userId.startsWith('group:') && input.userId !== 'anonymous'
      const learningDisabled = Boolean((this.store.getSession(session.id) ?? session).preferences.learningDisabled)
      if (this.deps.plugins && trustedOwner && !learningDisabled) {
        const activeProjId = activeProjForConstraints
        const pCtx = {
          sessionId: session.id,
          channel: input.channel,
          userId: input.userId,
          ownerKey: input.userId,
          trustedOwner,
          projectId: activeProjId,
          focusTicketId: activeFocusForConstraints ?? '',
        }
        for (const rev of intentAnalysis.revokeSignals) {
          await this.deps.plugins.dispatchDirectorAction(
            'memory_revoke',
            {
              ...(rev.ruleKey ? { ruleKey: rev.ruleKey } : {}),
              query: rev.query,
              ...(rev.projectId ? { projectId: rev.projectId } : {}),
              reason: `用户主动撤销：${rev.rawText.slice(0, 120)}`,
            },
            pCtx,
          ).catch(() => undefined)
        }

        const nowMs = this.doNow().getTime()
        const cooldownMs = 10 * 60_000
        for (const [k, entry] of this.recentAutoIntents.entries()) {
          if (nowMs - entry.at > cooldownMs) this.recentAutoIntents.delete(k)
        }
        let learnedThisTurn = 0
        for (const sig of intentAnalysis.saveSignals) {
          if (learnedThisTurn >= 4) break
          // A task prohibition is not a global personal habit just because its text
          // omitted the project name. Prefer the bound ticket unless a project was named.
          const taskBound = sig.effect === 'mandatory' || sig.kind === 'pitfall' || sig.kind === 'decision'
          const targetTicketId = taskBound && !sig.projectId ? activeFocusForConstraints : null
          const targetProjectId = sig.projectId ?? (taskBound ? activeProjId : null)
          const targetScope = targetTicketId ? 'ticket' : targetProjectId ? 'project' : 'user'
          const learnedScope = JSON.stringify([session.id, targetProjectId, targetTicketId])
          const dedupKey = `${learnedScope}:${sig.kind}:${sig.ruleKey ?? sig.content.toLowerCase()}`
          const alreadyRecent = !sig.ruleKey && [...this.recentAutoIntents.values()].some(
            entry =>
              entry.sessionId === learnedScope
              && nowMs - entry.at <= cooldownMs
              && computeTextSimilarity(entry.content, sig.content) >= MEMORY_SIMILARITY_THRESHOLD,
          )
          if (!sig.explicitCommit && (this.recentAutoIntents.has(dedupKey) || alreadyRecent)) continue
          if (this.recentAutoIntents.size >= 200) {
            const oldestKey = this.recentAutoIntents.keys().next().value
            if (oldestKey) this.recentAutoIntents.delete(oldestKey)
          }
          this.recentAutoIntents.set(dedupKey, { sessionId: learnedScope, content: sig.content, at: nowMs })
          learnedThisTurn += 1

          const allowPin = sig.pinned && (sig.tags.includes('redline') || sig.tags.includes('explicit_pin'))
          try {
            const r = await this.deps.plugins.dispatchDirectorAction(
              'memory_save',
              {
                scope: targetScope,
                kind: sig.kind,
                ...(targetScope === 'user' ? { ownerKey: input.userId } : {}),
                ...(targetProjectId ? { projectId: targetProjectId } : {}),
                ...(targetTicketId ? { ticketId: targetTicketId } : {}),
                ...(sig.ruleKey ? { ruleKey: sig.ruleKey } : {}),
                ...(sig.taskType ? { taskType: sig.taskType } : {}),
                ...(sig.effect ? { effect: sig.effect } : {}),
                ...(sig.loadWhen ? { loadWhen: sig.loadWhen } : {}),
                ...(sig.actionTarget ? { actionTarget: sig.actionTarget } : {}),
                sourceMessageId: `${session.id}:${userMsg.id}`,
                title: sig.title,
                content: sig.content,
                tags: sig.tags,
                pinned: allowPin,
                confidence: sig.confidence,
                source: 'auto_intent',
              },
              pCtx,
            )
            if (r.matched) {
              this.logEvent('director.intent_learned', 'info', `已自动学习主人偏好：${sig.title}`, {
                sessionId: session.id,
                kind: sig.kind,
                scope: targetScope,
                ...(sig.ruleKey ? { ruleKey: sig.ruleKey } : {}),
                pinned: allowPin,
              })
              this.maybeCompactMemoriesIfNeeded(false)
            }
          } catch {
            // ignore plugin error
          }
        }
      }
    }

    let activeModel = resolved
    let ctxBudget = computeDirectorContextBudget(activeModel, cfg)
    const freshSession = this.store.getSession(session.id) ?? session
    const ownerKeyForPrompt = trustedOwnerForPrompt ? input.userId : undefined
    const autoTriggerTicketId = input.autoTrigger?.eventKind === 'ticket.ended' && input.autoTrigger.targetId
      ? input.autoTrigger.targetId.trim()
      : undefined
    // A background completion never inherits a foreground project, even if its own project disappeared.
    const resolveTurnScope = (current: DirectorSession) => {
      const prefs = { ...current.preferences }
      const focus = autoTriggerTicketId || current.focusTicketId || undefined
      const linked = focus ? this.deps.projects?.ticketProject?.(focus) : undefined
      const cleared = structuredContext?.projectId === ''
      const selected = typeof prefs.projectId === 'string' ? prefs.projectId.trim() : ''
      const projectId = autoTriggerTicketId ? linked?.id
        : cleared ? undefined : structuredContext?.projectId || selected || linked?.id
      const ticketId = autoTriggerTicketId || (cleared || (projectId && linked?.id && projectId !== linked.id) ? undefined : focus)
      if (autoTriggerTicketId || cleared || (selected && selected !== projectId)) {
        for (const key of ['projectId', 'projectName', 'projectMode', 'customDir']) delete prefs[key]
        if (autoTriggerTicketId) delete prefs.permissionMode
      }
      if (projectId) prefs.projectId = projectId
      if (autoTriggerTicketId && linked?.name) prefs.projectName = linked.name
      const changedProject = typeof session.preferences.projectId === 'string' && session.preferences.projectId !== projectId
      if (changedProject && projectId && !structuredContext?.projectName) {
        prefs.projectName = this.deps.projects?.list?.().find(project => project.id === projectId)?.name
      }
      const scopedSession: DirectorSession = {
        ...current, preferences: prefs, focusTicketId: ticketId ?? '',
        ...(autoTriggerTicketId || changedProject ? { summary: '' } : {}),
      }
      return { projectId, ticketId, session: scopedSession, changedProject }
    }
    let scope = resolveTurnScope(freshSession)
    const effectiveIntent = turnIntentAnalysis ?? analyzeUserIntent(text, {
      knownProjects: this.deps.projects?.list?.()?.map(p => ({ id: p.id, name: p.name })) ?? [],
      currentProjectId: scope.projectId ?? null,
    })
    const isBrowserActiveForSession = () => {
      const st = getBrowserPluginSessionStatus(this.deps.plugins?.get('personal-browser'), session.id)
      return st?.state === 'active' || st?.state === 'human' || st?.state === 'starting'
    }
    const isGreetingTurn = !input.autoTrigger && effectiveIntent.intentKind === 'greeting'
    const isPureWritingTurn = !input.autoTrigger
      && !isBrowserActiveForSession()
      && effectiveIntent.intentKind === 'writing'
      && !/(?:工单|任务|项目|发版|上线|日志|状态|进度)/.test(text)
    const turnNow = this.doNow()
    const teamStore = getBotTeamStore(this.deps.plugins?.get('chief-team'))
    // 消息中显式 `@botHandle` 点名优先于粘性 botHandle，确保在激活某角色时点名另一角色仍精确生效
    const activeBot = teamStore
      ? (teamStore.parseMentions(text)[0] ?? (input.botHandle ? teamStore.getByHandle(input.botHandle) : undefined))
      : undefined
    const activeEnabledBot = activeBot && activeBot.enabled ? activeBot : undefined
    const botReadOnly = activeEnabledBot?.autonomyLevel === 'read_only'
    const botForceConfirm = !personalFullAutonomy && activeEnabledBot?.autonomyLevel === 'confirm_write'

    const toolsUsed: DirectorToolAudit[] = []
    const toolsForScope = () => isGreetingTurn ? [] : this.tools.definitions({
      userMessage: text,
      projectId: scope.projectId,
      ticketId: scope.ticketId,
      focusDomains: this.collectFocusDomains(scope.session, text, toolsUsed, !autoTriggerTicketId && !scope.changedProject),
      compact: true,
      readOnly: effectiveIntent.readOnly || botReadOnly,
      intentKind: effectiveIntent.intentKind,
      browserEligible: Boolean(browserBinding && (trustedOwnerForPrompt || scheduledBrowserBinding)),
      browserActive: isBrowserActiveForSession(),
    })
    const initialTools = toolsForScope()
    const memoryPlugin = this.deps.plugins?.get('memory-skills')
    const pluginStores = getMemoryPluginStores(memoryPlugin)
    const memories = this.deps.memories ?? pluginStores?.memories
    const skills = this.deps.skills ?? pluginStores?.skills
    const usedMemories = new Set<string>()
    const usedSkills = new Set<string>()
    let routingAdvice: string | undefined
    let liveSnapshot = ''
    const refreshScopeFacts = async (includeSnapshot = true) => {
      routingAdvice = undefined
      liveSnapshot = ''
      if (isGreetingTurn || isPureWritingTurn || autoTriggerTicketId) return
      if (!input.autoTrigger && text.length >= 4 && !text.startsWith('/')) {
        try {
          routingAdvice = routeTask({
            host: this.deps.host,
            text,
            ...(scope.ticketId ? { focusTicketId: scope.ticketId } : {}),
            linkedTicketIds: this.store.linkedTicketIds(session.id),
            ...(scope.projectId ? { projectId: scope.projectId } : {}),
            ...(this.deps.projects?.ticketProject
              ? { resolveTicketProjectId: (id: string) => this.deps.projects?.ticketProject?.(id)?.id }
              : {}),
            readOnly: effectiveIntent.readOnly,
            now: this.doNow(),
          }).prompt
        } catch { /* 路由预分析只是辅助，任何异常都不能影响对话 */ }
      }
      if (includeSnapshot) liveSnapshot = await this.buildLiveSnapshot({ projectId: scope.projectId, focusTicketId: scope.ticketId })
    }
    await refreshScopeFacts()

    // Resolve one final selection for both the provider and diagnostics; plugin preview is not delivery.
    const assemble = (tools: typeof initialTools) => {
      const pluginEnabled = !memoryPlugin || this.deps.plugins?.isEnabled(memoryPlugin)
      const inject = {
        browserConsole: Boolean(consoleBrowserBinding),
        browserIm: Boolean(imBrowserBinding),
        browserScheduled: Boolean(scheduledBrowserBinding),
        sessionId: session.id,
        channel: input.channel,
        userId: input.userId,
        ownerKey: ownerKeyForPrompt,
        trustedOwner: trustedOwnerForPrompt,
        ...(activeEnabledBot ? { botHandle: activeEnabledBot.handle } : {}),
        projectId: scope.projectId,
        ticketId: scope.ticketId,
        focusTicketId: scope.ticketId ?? '',
        userMessage: text,
        intentKind: effectiveIntent.intentKind,
        taskType: effectiveIntent.taskType,
        readOnly: effectiveIntent.readOnly || botReadOnly,
        quotedOrHypothetical: effectiveIntent.quotedOrHypothetical,
        ephemeralDirectives: effectiveIntent.ephemeralDirectives,
        recordUse: false,
      }
      const registry = this.deps.plugins
      return planDirectorContext({
        ...inject,
        session: scope.session, store: this.store,
        memories: pluginEnabled ? memories : undefined, skills: pluginEnabled ? skills : undefined,
        now: turnNow, tools, liveSnapshot, routingAdvice,
        pendingActions: autoTriggerTicketId ? [] : this.store.listPendingActions(session.id, true),
        pendingFollowups: autoTriggerTicketId ? [] : this.store.listFollowups(session.id, true),
        extraPrompt: cfg.extraPrompt, confirmHighRisk: cfg.confirmHighRisk, systemAutonomy: cfg.systemAutonomy,
        omitToolCheatSheet: !tools.length,
        thinkingLevel: effectiveThinkingLevel,
        ...(registry ? { collectPlugins: (optional: readonly string[]) =>
          registry.collectDirectorPromptSectionsWithStats(inject, TOTAL_PLUGIN_SECTIONS_MAX_CHARS, optional) } : {}),
        ...(!autoTriggerTicketId && structuredContext ? {
          sessionContext: {
            ...(structuredContext.projectId ? { projectId: structuredContext.projectId } : {}),
            ...(structuredContext.projectName ? { projectName: structuredContext.projectName } : {}),
            ...(structuredContext.projectMode ? { projectMode: structuredContext.projectMode } : {}),
            ...(structuredContext.customDir ? { customDir: structuredContext.customDir } : {}),
            ...(structuredContext.runnerId ? { preferredRunner: structuredContext.runnerId } : {}),
            ...(structuredContext.model ? { preferredModel: structuredContext.model } : {}),
            ...(structuredContext.permissionMode ? { permissionMode: structuredContext.permissionMode } : {}),
            ...(structuredContext.strategy ? { strategy: structuredContext.strategy } : {}),
            ...(structuredContext.requireVerify !== undefined ? { requireVerify: structuredContext.requireVerify } : {}),
            ...(structuredContext.pageRoute ? { pageRoute: structuredContext.pageRoute } : {}),
            ...(structuredContext.pageLabel ? { pageLabel: structuredContext.pageLabel } : {}),
          },
        } : {}),
      })
    }
    let planned = assemble(initialTools)
    const updateTurnDiagnostics = (
      measured: { utf8Bytes: number; estimatedInputTokens: number },
      req: ToolModelRequest,
      actuallySent: boolean,
    ): void => {
      const historyTokens = req.messages.reduce(
        (sum, m) => sum + estimateTextTokens(m.content)
          + (m.role === 'assistant' && m.toolCalls ? estimateTextTokens(JSON.stringify(m.toolCalls)) : 0) + 12, 0,
      )
      this.lastContextDiagnostics.set(session.id, {
        ...planned.report,
        actuallySent,
        toolsTokens: req.tools.length ? estimateTextTokens(JSON.stringify(req.tools)) : 0,
        historyTokens, totalInputTokens: measured.estimatedInputTokens, utf8Bytes: measured.utf8Bytes,
        decisions: planned.report.decisions.map(d => ({ ...d, actuallySent: actuallySent && d.included })),
      })
      if (!actuallySent) return
      recordMemoryPluginPlan(memoryPlugin, planned)
      if (input.autoTrigger) return
      const memoryIds = [...planned.selectedMandatoryIds, ...planned.selectedHabitIds, ...planned.selectedOptionalIds]
        .filter(id => !usedMemories.has(id))
      const skillIds = planned.selectedSkillIds.filter(id => !usedSkills.has(id))
      if (memoryIds.length) memories?.markUsed(memoryIds, this.doNow())
      if (skillIds.length) skills?.markUsed(skillIds, this.doNow())
      memoryIds.forEach(id => usedMemories.add(id))
      skillIds.forEach(id => usedSkills.add(id))
    }
    const fitsMandatoryEnvelope = (payload: { utf8Bytes: number; estimatedInputTokens: number }) =>
      !planned.sections.mandatorySection || (payload.utf8Bytes <= resolveRuntimePromptByteCeiling(ctxBudget, cfg)
        && payload.estimatedInputTokens <= ctxBudget.effectiveContextTokens)
    const tooLarge = '当前模型的上下文预算不足以安全保留全部强制约束，已暂停后续操作。请缩小本次任务范围或改用更大上下文的模型。'
    const toolDefsJson = initialTools.length ? JSON.stringify(initialTools) : ''
    const systemTokens = estimateTextTokens(planned.system) + (toolDefsJson ? estimateTextTokens(toolDefsJson) : 0)
    const historyTokenBudget = Math.max(2_048, ctxBudget.effectiveContextTokens - systemTokens)
    let fixedPromptBytes = utf8Bytes(planned.system) + utf8Bytes(toolDefsJson) + 4_096
    const effectivePromptByteCeiling = resolveRuntimePromptByteCeiling(ctxBudget, cfg)
    let runtimeByteBudget: number | undefined = Math.max(8_192, effectivePromptByteCeiling - fixedPromptBytes)
    const recent = this.store.activeMessages(session.id, isGreetingTurn || autoTriggerTicketId ? 1 : ctxBudget.maxHistoryMessages + 40)
    let visible = !scope.changedProject
    const active = recent.filter(message => {
      if (message.role === 'user') {
        const binding = (message.meta?.turnScope ?? message.meta?.context) as { projectId?: string; ticketId?: string } | undefined
        visible = (!binding?.projectId || binding.projectId === scope.projectId)
          && (!binding?.ticketId || binding.ticketId === scope.ticketId)
          && (!scope.changedProject || binding?.projectId === (scope.projectId ?? ''))
      } else if (message.role === 'event' && message.meta?.autoTrigger) {
        visible = message.meta.eventKind !== 'ticket.ended' || message.meta.targetId === scope.ticketId
      }
      return visible
    })
    // Deduplicate archived context only. Never alter current tool replies or their evidence.
    const conversation = deduplicateHistoryMessages(buildConversationWindow(active, {
      maxItems: isGreetingTurn ? 1 : ctxBudget.maxHistoryMessages,
      maxTokens: historyTokenBudget,
      maxBytes: runtimeByteBudget,
      maxToolOutputChars: ctxBudget.toolOutputHistoryChars,
    }), planned.dedupFingerprints)
    if (incomingAttachments.length > 0) {
      for (let i = conversation.length - 1; i >= 0; i -= 1) {
        const msg = conversation[i]
        if (msg && msg.role === 'user') {
          conversation[i] = { ...msg, attachments: incomingAttachments }
          break
        }
      }
    }

    const maxRetries = Math.max(0, Math.min(20, cfg.maxRetries ?? 5))
    // 支持高推理模型长时间思考：单步上限最高 1 小时；若用户将 firstByteTimeoutSec 设为 0 则同步关闭流式空闲看门狗
    const stepTimeoutMs = Math.max(30_000, Math.min(3_600_000, (cfg.stepTimeoutSec ?? 1800) * 1000))
    const firstByteTimeoutMs = cfg.firstByteTimeoutSec === 0
      ? 0
      : Math.max(5_000, Math.min(3_600_000, (cfg.firstByteTimeoutSec ?? 1500) * 1000))
    const streamIdleTimeoutMs = firstByteTimeoutMs === 0
      ? 0
      : Math.min(300_000, firstByteTimeoutMs)
    const turnTimeoutMs = Math.max(TURN_TIMEOUT_MS, stepTimeoutMs + 300_000)
    const turnStartedAt = Date.now()
    const turnHardCapMs = Math.max(TOOL_RUN_TIMEOUT_MS + stepTimeoutMs + 300_000, stepTimeoutMs * 4 + 300_000)
    let deadline = turnStartedAt + turnTimeoutMs
    const maxSteps = Math.max(1, Math.min(50, cfg.maxToolSteps))
    const sessionKey = `director-${input.channel}-${input.userId}`
    const triedModels = new Set<string>([activeModel.ref])
    let shrinkRetries = 0
    let needsForcedCompact = false
    let startEmitted = false
    let lastPromptTokens: number | undefined
    let finalReply = ''
    let modelFailed = false
    /** 本轮提前中断原因：超时 / 模型失败，用于决定是否自动续跑。 */
    let interruptedBy: 'deadline' | 'model_failed' | undefined
    let toolsUnsupportedHit = false
    const readOnlyPollMap = new Map<string, { totalCount: number; sameOutputCount: number; lastNormalizedOutput: string }>()

    let turnThought = ''
    let streamTerminalSent = false
    const turnToken = ++this.turnSeq
    const emitProgress = (ev: DirectorProgressEvent): void => {
      this.pushTurnStreamEvent(session.id, turnToken, ev)
      input.onProgress?.(ev)
    }

    const turnAbort = new AbortController()
    const isPreempted = (): boolean =>
      turnAbort.signal.aborted
      && turnAbort.signal.reason instanceof Error
      && turnAbort.signal.reason.message === 'preempted'
    const onInputAbort = (): void => turnAbort.abort(input.signal?.reason)
    if (input.signal) {
      if (input.signal.aborted) turnAbort.abort(input.signal.reason)
      else input.signal.addEventListener('abort', onInputAbort, { once: true })
    }
    let resolveTurnDone!: () => void
    const turnDone = new Promise<void>(resolve => {
      resolveTurnDone = resolve
    })
    this.activeTurns.set(session.id, { token: turnToken, startedAt: turnStartedAt, capMs: turnHardCapMs, done: turnDone, resolveDone: resolveTurnDone })
    this.activeControllers.set(session.id, turnAbort)
    this.beginTurnStream(session.id, turnToken)
    this.notifyTurnStateChange()
    try {
      // A literal owner-supplied login/status entry is a browser request, not a
      // reason to let the provider guess a URL or collect credentials in chat.
      const entry = !input.autoTrigger && !personalFullAutonomy && !turnIntentAnalysis?.quotedOrHypothetical
        ? explicitLoginEntry(text) : undefined
      if (entry && !turnAbort.signal.aborted) {
        consoleBrowserTurn = true
        if (!browserBinding || !trustedOwnerForPrompt) {
          finalReply = loginHelp
        } else {
          const begin = Date.now()
          const args = { action: 'browser_open', params_json: JSON.stringify({ url: entry }) }
          const opened = await this.tools.run('platform_query', args, {
            session: scope.session, userMessage: text, turnToken: toolsUsed, browserBinding,
            confirmHighRisk: cfg.confirmHighRisk, readOnly: true,
          })
          const summary = opened.browserLog ?? '个人浏览器未打开指定入口。'
          toolsUsed.push({ name: 'platform_query', args: redactToolCallArgs('platform_query', args),
            ok: opened.ok, ms: Date.now() - begin, summary })
          if (!opened.ok) {
            finalReply = /未启用|SA_BROWSER_ORIGINS|没有启用/.test(opened.output)
              ? '没有打开登录入口。请检查「个人浏览器」是否启用，并确认该站点的地址已列入 SA_BROWSER_ORIGINS。' + privateLogin
              : '未能打开目标网页。请检查专用浏览器是否被其他会话占用，以及主机浏览器、网络与允许站点配置。' + privateLogin
          } else if (opened.browserHandoff) {
            finalReply = handoffMessage
          } else if (opened.browserDraft) {
            finalReply = '当前专用浏览器还有待核对的表单草稿。请先处理或放弃草稿，再打开目标网页。' + privateLogin
          } else {
            // Never treat a pre-existing window or a redirect as proof of login.
            const status = JSON.parse(unwrapUntrustedData(opened.output)) as { state?: string; origin?: string }
            if (status.state !== 'active' || status.origin !== new URL(entry).origin) {
              finalReply = '当前专用窗口与目标网站不一致或尚未就绪。请核对窗口，必要时停止原会话后重新打开。' + privateLogin
            } else {
              conversation.push({ role: 'user', content: '[系统状态] 同源专用窗口可用，尚未核实登录或业务状态。先用 browser_observe 或 browser_read 查证；需要登录就 browser_pause，不能向用户索取凭据。' })
            }
          }
        }
      }
      const entrySettled = !!finalReply
      steps: for (let step = 0; !entrySettled && step <= maxSteps; step += 1) {
        if (turnAbort.signal.aborted) {
          if (!isPreempted()) finalReply = '已按你的操作中止本轮推理。'
          break
        }
        const remainingMs = deadline - Date.now()
        if (remainingMs < 3_000) {
          interruptedBy = 'deadline'
          finalReply = '本次排查调用耗时较长已达上限，以上已获取部分信息。'
          break
        }

        const allowTools = step < maxSteps
        // 满步数进入收口总结步或接近步数上限（倒数第 2 步）时，临时附带系统提示（不落库），提醒优先落库关键写操作并有序收口
        let callMessages: AgentMessage[]
        if (!allowTools && toolsUsed.length > 0) {
          const closingMsg: AgentMessage = {
            role: 'user',
            content: `[系统收口提示] 本轮已正常执行完成 ${toolsUsed.length} 次工具调用并拿到上述全部真实结果，现按单轮最大步数上限（${maxSteps} 步）主动关闭工具调用，进入最终中文总结阶段。绝非“工具未挂载”“仅剩 manage_task”或“运行时异常”！请仅基于上述已获结果简明汇报已完成项、尚未推进项与需要主人确认的下一步；严禁编造“工具未挂载”“unknown tool”或提及 \`manage_task\`。`,
          }
          const trimmedBase = runtimeByteBudget
            ? trimConversationToBudget(conversation, Math.max(4_096, runtimeByteBudget - agentMessageBytes(closingMsg)))
            : conversation
          callMessages = [...trimmedBase, closingMsg]
        } else if (allowTools && maxSteps >= 4 && step === maxSteps - 2) {
          const budgetHint: AgentMessage = {
            role: 'user',
            content: `[系统步数预警] 本轮工具调用额度仅剩最后 2 步（即将到达单轮上限 ${maxSteps} 步）。请停止继续泛化检索，优先完成尚未执行的关键写动作（如 schedule_create / dispatch_ticket / followup_set 等）后直接收敛回复。`,
          }
          const trimmedBase = runtimeByteBudget
            ? trimConversationToBudget(conversation, Math.max(4_096, runtimeByteBudget - agentMessageBytes(budgetHint)))
            : conversation
          callMessages = [...trimmedBase, budgetHint]
        } else {
          callMessages = runtimeByteBudget
            ? trimConversationToBudget(conversation, runtimeByteBudget)
            : conversation
        }

        if (!startEmitted) {
          startEmitted = true
          emitProgress({ type: 'start', sessionId: session.id, model: activeModel.ref })
        }
        emitProgress({
          type: 'thinking',
          step: step + 1,
          message: step === 0 ? '正在结合实时态势、项目背景与长期偏好理解需求…' : `第 ${step + 1} 轮综合工具结果继续研判…`,
        })
        const currentToolDefs = allowTools ? planned.tools : []
        let stepReasoning = ''
        let holdDeltas = !personalFullAutonomy && (loginContext(text) || toolsUsed.some(t => String(t.args.action ?? '').startsWith('browser_')))
        let tail = ''
        // Do not stream an unsafe request before the complete reply can be checked.
        const streamDelta = (kind: 'thought_delta' | 'text_delta', delta: string) => {
          if (holdDeltas) return
          tail = (tail + delta).slice(-128)
          if (!personalFullAutonomy && (loginContext(delta) || loginContext(tail))) { holdDeltas = true; return }
          if (kind === 'thought_delta') {
            stepReasoning += delta
            turnThought += delta
          }
          emitProgress({ type: kind, step: step + 1, delta })
        }
        const primaryReq = {
          model: activeModel.model,
          system: planned.system,
          messages: callMessages,
          tools: currentToolDefs,
          maxTokens: ctxBudget.effectiveOutputTokens,
        }
        const primaryOpts = {
          timeoutMs: Math.min(stepTimeoutMs, remainingMs),
          sessionId: sessionKey,
          stream: true as const,
          cacheTtl: '5m' as const,
          maxRetries,
          firstByteTimeoutMs,
          streamIdleTimeoutMs,
          signal: turnAbort.signal,
          ...(effectiveThinkingLevel ? { reasoningEffort: effectiveThinkingLevel } : {}),
          ...(activeModel.thinkingLevelMap ? { thinkingLevelMap: activeModel.thinkingLevelMap } : {}),
          onAttemptUsage: (attempt: { status: number; usage?: Usage; latencyMs: number; estimatedInputTokens: number }) => {
            this.recordUsage(activeModel.provider, activeModel.model, attempt.status, attempt.usage, attempt.latencyMs, {
              estimatedInputTokens: attempt.estimatedInputTokens,
              usageKnown: Boolean(attempt.usage),
            })
          },
          onReasoningDelta: (delta: string) => streamDelta('thought_delta', delta),
          onTextDelta: (delta: string) => streamDelta('text_delta', delta),
        }
        const measuredPrimary = measureToolModelPayload(activeModel.target, primaryReq, primaryOpts)
        updateTurnDiagnostics(measuredPrimary, primaryReq, false)
        if (!fitsMandatoryEnvelope(measuredPrimary)) { finalReply = tooLarge; break }
        let result = await this.doCallTool(activeModel.target, primaryReq, primaryOpts)
        updateTurnDiagnostics(measuredPrimary, primaryReq, result.ok || (result.status ?? 0) > 0)

        this.recordUsage(activeModel.provider, activeModel.model, result.status ?? 0, result.usage, result.latencyMs, {
          estimatedInputTokens: measuredPrimary.estimatedInputTokens,
          usageKnown: Boolean(result.usage),
        })
        if (!turnAbort.signal.aborted) {
          this.deps.health?.record(activeModel.provider, activeModel.model, {
            ok: result.ok,
            status: result.status ?? 0,
            latencyMs: result.latencyMs,
            ...(result.error ? { error: result.error } : {}),
          })
        }

        if (turnAbort.signal.aborted) {
          if (!isPreempted()) finalReply = '已按你的操作中止本轮推理。'
          break
        }

        // 故障自动多级备选模型降级：主模型上游报错/超时且非工具不兼容时，自动跨健康服务商依次切换备选模型重试本步
        while (!result.ok && !result.toolsUnsupported && triedModels.size < 4 && !turnAbort.signal.aborted) {
          const alt = this.resolveFallbackModel(triedModels)
          if (!alt) break
          triedModels.add(alt.ref)
          const prevRef = activeModel.ref
          activeModel = alt
          ctxBudget = computeDirectorContextBudget(activeModel, cfg)
          if (ctxBudget.maxPromptBytes > 0) {
            const altBudget = Math.max(8_192, ctxBudget.maxPromptBytes - fixedPromptBytes)
            runtimeByteBudget = runtimeByteBudget ? Math.min(runtimeByteBudget, altBudget) : altBudget
          }
          const altMessages = runtimeByteBudget
            ? trimConversationToBudget(callMessages, runtimeByteBudget)
            : callMessages
          this.logEvent('director.model_fallback', 'warn', `SA助手主模型 ${prevRef} 调用异常，自动切换备选模型 ${alt.ref}`, {
            sessionId: session.id,
            from: prevRef,
            to: alt.ref,
            error: (result.error ?? '').slice(0, 120),
          })
          emitProgress({
            type: 'thinking',
            step: step + 1,
            message: `主模型 ${prevRef} 响应异常，已自动切换至备选模型 ${alt.ref} 继续处理…`,
          })
          // 备选模型拥有独立的单步预算，但整体轮次仍受 turnHardCapMs 封顶保护，防止重叠加超时拖成半小时挂起
          deadline = Math.min(turnStartedAt + turnHardCapMs, Math.max(deadline, Date.now() + stepTimeoutMs + 60_000))
          stepReasoning = ''
          const fallbackReq = {
            model: activeModel.model,
            system: planned.system,
            messages: altMessages,
            tools: currentToolDefs,
            maxTokens: ctxBudget.effectiveOutputTokens,
          }
          const fallbackOpts = {
            timeoutMs: Math.min(stepTimeoutMs, Math.max(30_000, deadline - Date.now())),
            sessionId: `${sessionKey}-fb-${triedModels.size}`,
            stream: true as const,
            cacheTtl: '5m' as const,
            maxRetries,
            firstByteTimeoutMs,
            streamIdleTimeoutMs,
            signal: turnAbort.signal,
            ...(effectiveThinkingLevel ? { reasoningEffort: effectiveThinkingLevel } : {}),
            ...(activeModel.thinkingLevelMap ? { thinkingLevelMap: activeModel.thinkingLevelMap } : {}),
            onAttemptUsage: (attempt: { status: number; usage?: Usage; latencyMs: number; estimatedInputTokens: number }) => {
              this.recordUsage(activeModel.provider, activeModel.model, attempt.status, attempt.usage, attempt.latencyMs, {
                estimatedInputTokens: attempt.estimatedInputTokens,
                usageKnown: Boolean(attempt.usage),
              })
            },
            onReasoningDelta: (delta: string) => streamDelta('thought_delta', delta),
            onTextDelta: (delta: string) => streamDelta('text_delta', delta),
          }
          const measuredFallback = measureToolModelPayload(activeModel.target, fallbackReq, fallbackOpts)
          updateTurnDiagnostics(measuredFallback, fallbackReq, false)
          if (!fitsMandatoryEnvelope(measuredFallback)) { finalReply = tooLarge; break steps }
          result = await this.doCallTool(activeModel.target, fallbackReq, fallbackOpts)
          updateTurnDiagnostics(measuredFallback, fallbackReq, result.ok || (result.status ?? 0) > 0)
          this.recordUsage(activeModel.provider, activeModel.model, result.status ?? 0, result.usage, result.latencyMs, {
            estimatedInputTokens: measuredFallback.estimatedInputTokens,
            usageKnown: Boolean(result.usage),
          })
          if (!turnAbort.signal.aborted) {
            this.deps.health?.record(activeModel.provider, activeModel.model, {
              ok: result.ok,
              status: result.status ?? 0,
              latencyMs: result.latencyMs,
              ...(result.error ? { error: result.error } : {}),
            })
          }
        }

        if (turnAbort.signal.aborted) {
          if (!isPreempted()) finalReply = '已按你的操作中止本轮推理。'
          break
        }

        if (!result.ok) {
          modelFailed = true
          toolsUnsupportedHit = Boolean(result.toolsUnsupported)
          this.logEvent('director.model_failed', 'warn', `SA助手模型调用失败（${activeModel.ref}）：${(result.error ?? '未知错误').slice(0, 120)}`, {
            sessionId: session.id,
            model: activeModel.ref,
            step: step + 1,
            status: result.status ?? 0,
            latencyMs: result.latencyMs,
          })
          if (result.toolsUnsupported) {
            finalReply = `当前 SA助手模型（${activeModel.ref}）的上游接口不支持原生工具调用（Function Calling）。请在后台「设置 → SA助手」切换一个支持工具调用的模型（如 Claude、Gemini 或 DeepSeek 官方/兼容接口）。`
          } else {
            interruptedBy = 'model_failed'
            finalReply = `调用 SA助手模型（${activeModel.ref}）失败：${result.error ?? '未知错误'}。`
          }
          break
        }

        if (result.usage) {
          const pt = result.usage.prompt_tokens || ((result.usage.prompt_cache_hit_tokens ?? 0) + (result.usage.prompt_cache_miss_tokens ?? 0))
          if (pt > 0) lastPromptTokens = pt
        }

        if (!personalFullAutonomy && asksForLoginSecret(result.text)) {
          consoleBrowserTurn = true
          // Do not persist the solicitation or execute any associated tool calls.
          this.logEvent('director.login_secret_blocked', 'warn', `已拦截疑似索要登录凭据的回复并切换人工接管引导（session=${session.id}）`, {
            sessionId: session.id,
            channel: input.channel,
            model: activeModel.ref,
          })
          turnThought = ''
          finalReply = loginHelp
          break
        }

        // 若模型未发起工具调用，先检查是否遭遇上游网关末尾静默截断或长上下文退化（复读英文问候/200空正文），必要时自动逐级缩窗重发；否则收口输出最终回复
        if (result.toolCalls.length === 0) {
          finalReply = result.text.trim()
          const sentBytes = callMessages.reduce((sum, m) => sum + agentMessageBytes(m), 0)
          if (
            shrinkRetries < 2
            && isContextCollapseReply({
              reply: finalReply,
              userText: text,
              step,
              toolsUsedCount: toolsUsed.length,
              sentBytes,
              messageCount: callMessages.length,
            })
          ) {
            shrinkRetries += 1
            needsForcedCompact = true
            const targetBudget = shrinkRetries === 1
              ? Math.max(24_576, Math.min(163_840, Math.floor(sentBytes * 0.42)))
              : Math.max(12_288, Math.min(49_152, Math.floor(sentBytes * 0.30)))
            runtimeByteBudget = runtimeByteBudget ? Math.min(runtimeByteBudget, targetBudget) : targetBudget
            const shrunk = trimConversationToBudget(conversation, runtimeByteBudget)
            if (shrunk.length < conversation.length || shrunk.reduce((s, m) => s + agentMessageBytes(m), 0) < sentBytes) {
              conversation.splice(0, conversation.length, ...shrunk)
              this.logEvent('director.upstream_truncation_detected', 'warn', `检测到上游疑似上下文截断或退化复读，已自动缩窗至 ${Math.round(runtimeByteBudget / 1024)}KB 并重试（第 ${shrinkRetries}/2 次）`, {
                sessionId: session.id,
                model: activeModel.ref,
                sentBytes,
                targetBudget,
                keptMessages: conversation.length,
                replyPreview: finalReply.slice(0, 80),
              })
              emitProgress({
                type: 'thinking',
                step: step + 1,
                message: '检测到长上下文退化或上游截断，正在自动精简历史后重试…',
              })
              step -= 1
              continue
            }
          }
          if (toolsUsed.length > 0 && HALLUCINATION_RE.test(finalReply)) {
            this.logEvent('director.reply_sanitized', 'warn', '拦截 SA助手收口幻觉回复（工具未挂载/manage_task）并已改写为真实汇总', {
              sessionId: session.id,
              model: activeModel.ref,
              toolsCount: toolsUsed.length,
            })
            finalReply = buildToolAuditFallbackSummary(toolsUsed, maxSteps, '真实执行进展汇总如下')
          }
          if (!finalReply) {
            finalReply = toolsUsed.length > 0
              ? buildToolAuditFallbackSummary(toolsUsed, maxSteps, '模型未补充总结文字，真实进展汇总如下')
              : '已完成检查，但模型未返回文字说明，请补充告诉我你最关注哪部分。'
          }
          break
        }

        // 满步数步若仍返回 toolCalls，不再执行工具，直接收口输出真实汇总
        if (!allowTools) {
          finalReply = result.text.trim()
          if (!finalReply || (toolsUsed.length > 0 && HALLUCINATION_RE.test(finalReply))) {
            if (HALLUCINATION_RE.test(finalReply)) {
              this.logEvent('director.reply_sanitized', 'warn', '拦截 SA助手收口幻觉回复（工具未挂载/manage_task）并已改写为真实汇总', {
                sessionId: session.id,
                model: activeModel.ref,
                toolsCount: toolsUsed.length,
              })
            }
            finalReply = buildToolAuditFallbackSummary(toolsUsed, maxSteps, '真实执行进展汇总如下')
          }
          break
        }

        // 执行模型请求的工具调用，并持久化脱敏后的中间轨迹用于审计与连续记忆
        const assistantCalls: ToolCall[] = result.toolCalls
        const sanitizedCalls: ToolCall[] = assistantCalls.map(tc => ({
          ...tc,
          arguments: redactToolCallArgs(tc.name, tc.arguments),
        }))
        const cleanStepThought = stepReasoning.trim() ? this.deps.redact(stepReasoning.trim()).slice(0, 8_000) : ''
        this.store.addMessage({
          sessionId: session.id,
          role: 'assistant',
          content: result.text.trim(),
          toolCalls: sanitizedCalls,
          meta: {
            model: activeModel.ref,
            step: step + 1,
            ...(cleanStepThought ? { thought: cleanStepThought } : {}),
          },
        })
        conversation.push({ role: 'assistant', content: result.text.trim(), toolCalls: sanitizedCalls })

        const pollKeyOf = (tc: ToolCall): string => {
          const act = typeof tc.arguments.action === 'string' ? tc.arguments.action.trim() : ''
          const params = typeof tc.arguments.params_json === 'string' ? tc.arguments.params_json.trim() : JSON.stringify(tc.arguments ?? {})
          return `${tc.name}:${act}:${params}`
        }

        // 多个纯只读工具调用并发加速执行；包含任何写/派单/高危动作则严格串行执行保证顺序与一致性
        const allReadOnly = assistantCalls.length > 1 && assistantCalls.every(isReadOnlyToolCall)
        const execOne = async (idx: number) => {
          const tc = assistantCalls[idx]!
          const safeArgs = sanitizedCalls[idx]!.arguments
          const actName = typeof safeArgs.action === 'string' ? safeArgs.action : undefined
          const readOnly = isReadOnlyToolCall(tc)
          const pKey = readOnly ? pollKeyOf(tc) : ''
          const prevPoll = readOnly ? readOnlyPollMap.get(pKey) : undefined
          emitProgress({
            type: 'tool_start',
            step: step + 1,
            name: tc.name,
            ...(actName ? { action: actName } : {}),
            summary: `执行 ${tc.name}${actName ? `(${actName})` : ''}`,
          })
          if (readOnly && prevPoll && (prevPoll.sameOutputCount >= 2 || prevPoll.totalCount >= 3)) {
            prevPoll.totalCount += 1
            prevPoll.sameOutputCount += 1
            const blockedOutput = '[已拦截重复空轮询] 你在同一轮内已连续 3 次以上查询完全相同的接口，后台异步任务不会在数秒内完成。本调用已跳过以节省步数，请立即停止查询，直接基于已有结果向主人汇总！'
            const sum = safeSummary(blockedOutput, 160)
            emitProgress({
              type: 'tool_done',
              step: step + 1,
              name: tc.name,
              ...(actName ? { action: actName } : {}),
              ok: true,
              ms: 0,
              summary: sum,
            })
            return { tc, safeArgs, runRes: { ok: true, output: blockedOutput } as ToolRunResult, ms: 0, sum, shortCircuited: true, readOnly, pKey }
          }
          const t0 = Date.now()
          const toolTimeout = Math.max(30_000, Math.min(TOOL_RUN_TIMEOUT_MS, Math.max(30_000, turnStartedAt + turnHardCapMs - Date.now())))
          const runRes = turnAbort.signal.aborted
            ? { ok: false, output: '已按你的操作中止该工具调用。' }
            : await runToolWithAbort(
                this.tools.run(tc.name, tc.arguments, {
                  session: scope.session,
                  turnToken: toolsUsed,
                  browserBinding,
                  ...(scheduledBrowserBinding ? { browserScheduled: true } : {}),
                  ...(autoTriggerTicketId ? { backgroundTicketId: autoTriggerTicketId } : {}),
                  ...(!input.autoTrigger || scheduledBrowserBinding ? { userMessage: text } : {}),
                  confirmHighRisk: cfg.confirmHighRisk || botForceConfirm,
                  systemAutonomy: botForceConfirm && cfg.systemAutonomy === 'full' ? 'confirm_all' : cfg.systemAutonomy,
                  ...(turnIntentAnalysis?.readOnly || botReadOnly ? { readOnly: true } : {}),
                  ...(turnIntentAnalysis?.quotedOrHypothetical ? { quotedOrHypothetical: true } : {}),
                  maxOutputChars: ctxBudget.toolOutputLiveChars,
                }),
                turnAbort.signal,
                toolTimeout,
              )
          const ms = Date.now() - t0
          if (consoleBrowserBinding && (runRes.browserLog || this.tools.isBrowserTurn(toolsUsed))) consoleBrowserTurn = true
          const sum = runRes.browserLog ?? safeSummary(runRes.output, 160)
          emitProgress({
            type: 'tool_done',
            step: step + 1,
            name: tc.name,
            ...(actName ? { action: actName } : {}),
            ok: runRes.ok,
            ms,
            summary: sum,
            ...(runRes.pendingActionId ? { pendingActionId: runRes.pendingActionId } : {}),
          })
          return { tc, safeArgs, runRes, ms, sum, shortCircuited: false, readOnly, pKey }
        }

        const outcomes = allReadOnly
          ? await Promise.all(assistantCalls.map((_, idx) => execOne(idx)))
          : await (async () => {
              const list: Awaited<ReturnType<typeof execOne>>[] = []
              let haltedForHumanOrDraft = false
              for (let i = 0; i < assistantCalls.length; i += 1) {
                if (haltedForHumanOrDraft) {
                  const tc = assistantCalls[i]!
                  const safeArgs = sanitizedCalls[i]!.arguments
                  list.push({
                    tc,
                    safeArgs,
                    runRes: { ok: false, output: '浏览器已进入人工接管或表单草稿待核对状态，已跳过同批后续工具调用。' },
                    ms: 0,
                    sum: '已暂停并跳过后续操作',
                    shortCircuited: true,
                    readOnly: false,
                    pKey: '',
                  })
                  continue
                }
                const item = await execOne(i)
                list.push(item)
                if (item.runRes.browserHandoff || item.runRes.browserDraft) haltedForHumanOrDraft = true
              }
              return list
            })()

        for (const item of outcomes) {
          if (!item.readOnly) {
            readOnlyPollMap.clear()
          } else if (!item.shortCircuited) {
            const normOut = normalizePollOutput(item.runRes.output)
            const prev = readOnlyPollMap.get(item.pKey)
            if (prev && prev.lastNormalizedOutput === normOut) {
              prev.totalCount += 1
              prev.sameOutputCount += 1
              item.runRes.output += '\n\n[防空轮询提示] 该只读查询结果与刚才完全一致（后台异步任务仍在执行中），请勿在本轮重复空轮询，请直接向主人汇报进展或用 followup_set/定时巡检跟踪后续完成状态。'
              item.sum = item.runRes.browserLog ?? safeSummary(item.runRes.output, 160)
            } else if (prev) {
              prev.totalCount += 1
              prev.sameOutputCount = 1
              prev.lastNormalizedOutput = normOut
            } else {
              readOnlyPollMap.set(item.pKey, { totalCount: 1, sameOutputCount: 1, lastNormalizedOutput: normOut })
            }
          }

          const { tc, safeArgs, runRes, ms, sum } = item
          toolsUsed.push({
            name: tc.name,
            args: safeArgs,
            ok: runRes.ok,
            ms,
            summary: sum,
            ...(runRes.pendingActionId ? { pendingActionId: runRes.pendingActionId } : {}),
          })
          this.store.addMessage({
            sessionId: session.id,
            role: 'tool',
            toolCallId: tc.id,
            toolName: tc.name,
            content: runRes.browserLog ?? runRes.output,
            meta: { ok: runRes.ok, ms, ...(runRes.pendingActionId ? { pendingActionId: runRes.pendingActionId } : {}) },
          })
          conversation.push({
            role: 'tool',
            toolCallId: tc.id,
            name: tc.name,
            content: runRes.output,
            isError: !runRes.ok,
            ...(runRes.images && runRes.images.length > 0 ? { images: runRes.images } : {}),
          })
        }
        if (turnAbort.signal.aborted) {
          if (!isPreempted()) finalReply = '已按你的操作中止本轮推理。'
          break
        }
        // 登记待批准不是执行成功。直接用本轮的存储记录回执，不再让模型继续派单或虚报交付。
        const receipts: string[] = []
        if (reportOnly && outcomes.some(({ runRes }) => !runRes.ok && runRes.output.includes('READ_ONLY_TURN'))) {
          receipts.push(`自动续接仅汇报，未执行额外操作。请核对 ${input.autoTrigger?.targetId} 的结果后再决定下一步。`)
        }
        for (const { runRes } of outcomes) {
          if (runRes.dispatchBlocked) receipts.push(runRes.dispatchBlocked)
          if (!runRes.pendingActionId) continue
          const action = this.store.getPendingAction(runRes.pendingActionId)
          if (action?.toolName !== 'dispatch_ticket' || action.sessionId !== session.id) continue
          receipts.push(action.status === 'pending'
            ? `尚未派发，等待确认：${action.summary}\n批准：/确认 ${action.id}　放弃：/取消 ${action.id}`
            : `派单审批 #${action.id} 状态已变化，请查看最新记录。`)
        }
        if (outcomes.some(entry => entry.runRes.browserHandoff)) {
          receipts.push(imBrowserBinding && !consoleBrowserBinding
            ? `${handoffMessage}\n\n[提示] 手机端或电脑端可打开 Ghosyn 控制台（或手机网页应用）进入当前对话，点击「打开远程画面」完成操作后再点「交还助手」。`
            : handoffMessage)
        } else if (outcomes.some(entry => entry.runRes.browserDraft)) {
          receipts.push('表单草稿已准备好，尚未填入或提交。请在浏览器面板核对并点击「填入并接管」，再由你亲自提交。')
        }
        if (receipts.length) {
          for (const { runRes } of outcomes) {
            if (runRes.linkedTicketId) receipts.push('本轮已关联工单：' + runRes.linkedTicketId)
          }
          finalReply = receipts.join('\n\n')
          break
        }
        // Session-only constraints can change without a memory version bump. Reuse the assembler,
        // not stale partitions; fetch a fresh live snapshot only when the task scope changes.
        const previous = scope
        scope = resolveTurnScope(this.store.getSession(session.id) ?? freshSession)
        if (scope.projectId !== previous.projectId || scope.ticketId !== previous.ticketId) {
          await refreshScopeFacts(scope.projectId !== previous.projectId)
        }
        planned = assemble(toolsForScope())
        fixedPromptBytes = utf8Bytes(planned.system) + (planned.tools.length ? utf8Bytes(JSON.stringify(planned.tools)) : 0) + 4_096
        runtimeByteBudget = Math.min(runtimeByteBudget ?? Infinity,
          Math.max(8_192, resolveRuntimePromptByteCeiling(ctxBudget, cfg) - fixedPromptBytes))

        // 工具批处理完成后为下一步模型推理续期，避免长耗时 host_exec / ssh_exec 跑完后因原 deadline 耗尽被直接中止
        deadline = Math.min(turnStartedAt + turnHardCapMs, Math.max(deadline, Date.now() + stepTimeoutMs + 60_000))
      }

      // 本轮因超时或模型上游故障中断时，自动排队续跑（用户无需重发），避免「派发的任务没有后续」
      const resumeDepth = input.autoTrigger?.resumeDepth ?? 0
      const resumable = interruptedBy !== undefined
        && !toolsUnsupportedHit
        && !turnAbort.signal.aborted
        && cfg.enabled
        && !this.closed
        && (!input.autoTrigger || input.autoTrigger.eventKind === 'turn_resume')
      let resumeScheduled = false
      if (resumable && interruptedBy && resumeSourceId !== undefined) {
        if (resumeDepth < MAX_TURN_RESUMES) {
          const nextDepth = resumeDepth + 1
          const delayMs = interruptedBy === 'model_failed' ? Math.min(120_000, 30_000 * nextDepth) : 2_000
          // A successful tool return is not an idempotency receipt. Until an external
          // effect can be reconciled, pause instead of automatically repeating it.
          const uncertainWrite = toolsUsed.some(t => !isReadOnlyToolCall({ id: '', name: t.name, arguments: t.args })
            && !isReadOnlyUnpackedAction(t.name, this.deps.plugins))
          const wake = this.store.turnWakes.schedule({
            sessionId: session.id,
            sourceId: resumeSourceId,
            previousGeneration: input.autoTrigger?.resumeGeneration,
            reason: interruptedBy,
            depth: nextDepth,
            dueAt: Date.now() + delayMs,
            uncertainWrite,
          })
          if (wake?.state === 'pending') {
            this.armTurnWake(wake)
            this.logEvent('director.turn_resume_scheduled', 'info', `SA助手已安排第 ${nextDepth} 次续跑`, {
              sessionId: session.id, reason: wake.reason, depth: wake.depth, generation: wake.generation,
            })
            resumeScheduled = true
            finalReply += interruptedBy === 'model_failed'
              ? `已安排 ${Math.round(delayMs / 1000)} 秒后自动重试（第 ${nextDepth}/${MAX_TURN_RESUMES} 次），无需你重发，成功后会直接汇报。`
              : `我已自动在后台续跑剩余步骤（第 ${nextDepth}/${MAX_TURN_RESUMES} 次），完成后会直接向你汇报，无需重发。`
          } else if (wake?.state === 'paused') {
            finalReply += '已暂停自动续跑。上一轮可能产生了外部变更，需先核对执行结果，避免重复操作。'
          }
        } else {
          finalReply += interruptedBy === 'model_failed'
            ? `已自动重试 ${MAX_TURN_RESUMES} 轮仍未恢复。你可以稍后重试，或发 /状态 查看实时面板。`
            : '已多轮自动续跑仍未收敛，请告诉我优先要完成的那一项，我会聚焦推进。'
        }
      }

      if (isPreempted()) {
        streamTerminalSent = true
        this.endTurnStream(session.id, turnToken, {
          type: 'done',
          result: { ok: true, sessionId: session.id, idle: true },
          durationMs: Date.now() - turnStartedAt,
          toolCallsCount: toolsUsed.length,
          aborted: true,
        })
        this.logEvent('director.turn_preempted', 'info', `SA助手会话 ${session.id} 被主人新消息即时抢占中止`, { sessionId: session.id })
        return {
          sessionId: session.id,
          reply: '',
          toolsUsed,
          pendingActions: this.store.listPendingActions(session.id, true),
        }
      }

      const cleanTurnThought = turnThought.trim() ? this.deps.redact(turnThought.trim()).slice(0, 16_000) : ''
      const cleanReply = this.deps.redact(finalReply)
      const safeReply = `${missedPrefix}${cleanReply}`
      // 落库仅保留纯净本轮回复（不把【离线期间补报】拼进持久对话历史，彻底杜绝历史污染与递归套娃）
      this.store.addMessage({
        sessionId: session.id,
        role: 'assistant',
        content: cleanReply,
        meta: {
          model: activeModel.ref,
          toolsCount: toolsUsed.length,
          tools: toolsUsed.map(t => ({ name: t.name, ok: t.ok, ms: t.ms })),
          ...(lastPromptTokens ? { promptTokens: lastPromptTokens } : {}),
          ...(cleanTurnThought ? { thought: cleanTurnThought } : {}),
          ...(activeEnabledBot ? {
            bot: {
              handle: activeEnabledBot.handle,
              name: activeEnabledBot.name,
              avatar: activeEnabledBot.avatar,
              roleTitle: activeEnabledBot.roleTitle,
            },
          } : {}),
        },
      })

      const finalResult: DirectorChatResult = {
        sessionId: session.id,
        reply: safeReply,
        toolsUsed,
        pendingActions: this.store.listPendingActions(session.id, true),
        model: activeModel.ref,
        ...(modelFailed ? { modelFailed: true } : {}),
        ...(resumeScheduled ? { resumeScheduled: true } : {}),
      }
      const settledResult = await finish(finalResult)
      streamTerminalSent = true
      this.endTurnStream(session.id, turnToken, {
        type: 'done',
        result: { ok: true, ...settledResult },
        durationMs: Date.now() - turnStartedAt,
        toolCallsCount: toolsUsed.length,
        ...(turnAbort.signal.aborted ? { aborted: true } : {}),
      })
      return settledResult
    } catch (err) {
      if (!streamTerminalSent) {
        streamTerminalSent = true
        this.endTurnStream(session.id, turnToken, {
          type: 'error',
          message: this.deps.redact(err instanceof Error ? err.message : String(err)),
        })
      }
      throw err
    } finally {
      if (!streamTerminalSent) {
        this.endTurnStream(session.id, turnToken, {
          type: 'done',
          result: { ok: true, sessionId: session.id, idle: true },
        })
      }
      if (input.signal) input.signal.removeEventListener('abort', onInputAbort)
      if (this.activeControllers.get(session.id) === turnAbort) this.activeControllers.delete(session.id)
      const curActive = this.activeTurns.get(session.id)
      if (curActive?.token === turnToken) {
        this.activeTurns.delete(session.id)
        this.notifyTurnStateChange()
      }
      resolveTurnDone()
      // 释放活跃锁后再顺序冲刷本轮期间暂存的后台事件，确保永不在 assistant(toolCalls) 与 tool 之间插队
      this.flushDeferredEvents(session.id)
      // 在本轮完全结束并落库后再触发异步滚动压缩，避免压缩切分撕裂活跃工具对
      this.maybeCompactAsync(session.id, {
        ...(needsForcedCompact ? { force: true } : {}),
        ...(lastPromptTokens ? { lastPromptTokens } : {}),
      })
    }
  }

  private cancelTurnWake(sessionId: string): boolean {
    const timer = this.resumeTimers.get(sessionId)
    if (timer) clearTimeout(timer)
    this.resumeTimers.delete(sessionId)
    return this.store.turnWakes.cancel(sessionId)
  }

  /** Timer is only a hint. Durable ownership is acquired after the per-user queue drains. */
  private armTurnWake(wake: TurnWake): void {
    const prev = this.resumeTimers.get(wake.sessionId)
    if (prev) clearTimeout(prev)
    const timer = setTimeout(() => {
      if (this.closed || this.resumeTimers.get(wake.sessionId) !== timer) return
      this.resumeTimers.delete(wake.sessionId)
      void this.runTurnResume(wake).catch(err => this.deps.onError?.(err))
    }, Math.max(0, wake.dueAt - Date.now()))
    timer.unref?.()
    this.resumeTimers.set(wake.sessionId, timer)
  }

  private async runTurnResume(wake: TurnWake): Promise<void> {
    if (this.closed) return
    const session = this.store.getSession(wake.sessionId)
    if (!session) return
    const queueKey = `${session.channel}:${session.userId}`
    const prev = this.userQueues.get(queueKey) ?? Promise.resolve()
    const task = prev.catch(() => undefined).then(async () => {
      while (!this.closed && this.activeTurns.has(session.id)) await this.activeTurns.get(session.id)?.done
      if (this.closed || !this.store.turnWakes.claim(wake, Date.now())) return
      try {
        const source = this.store.turnWakes.sourceText(wake)
        if (!source || !this.deps.options.get().director.enabled) {
          this.store.turnWakes.finish(wake, 'paused')
          return
        }
        const text = [
          `[系统自动续跑 · 第 ${wake.depth}/${MAX_TURN_RESUMES} 次] 继续原始请求 #${wake.sourceId}，不要把后续状态查询当作新任务。`,
          '本次只能查询状态、核对已有结果或整理回复，不能派单、写入、提交或发送外部消息。未完成的动作请报告，禁止声称已执行。',
          source,
        ].join('\n')
        const res = await this.chat({
          channel: session.channel,
          userId: session.userId,
          sessionId: session.id,
          text,
          autoTrigger: {
            eventKind: 'turn_resume', targetId: session.id, resumeDepth: wake.depth,
            resumeGeneration: wake.generation, resumeSourceId: wake.sourceId,
          },
        })
        if (this.closed || res.resumeScheduled) return
        const settled = this.store.turnWakes.finish(wake, res.modelFailed || !res.model ? 'paused' : 'completed')
        if (!settled && this.store.turnWakes.get(session.id)?.state !== 'paused') return
        if (res.reply && this.canDeliver(session.channel)) {
          await this.deliverTo(session.channel, session.userId, res.reply, undefined, this.createdActionsOf(res)).catch(err => {
            if (!this.closed) this.store.addUndelivered(session, res.reply)
            this.deps.onError?.(err)
          })
        }
      } catch (error) {
        if (!this.closed) this.store.turnWakes.finish(wake, 'paused')
        this.deps.onError?.(error)
      }
    })
    this.userQueues.set(queueKey, task)
    void task.finally(() => {
      if (this.userQueues.get(queueKey) === task) this.userQueues.delete(queueKey)
    })
    await task
  }

  /** 批准（可选记住同类规则）或拒绝一条待确认的高危操作（供微信/QQ/飞书口令、交互按钮与后台页面共用）。 */
  async decidePendingAction(
    actionId: string,
    decision: 'approve' | 'approve_always' | 'reject',
    opts?: { source?: 'chat' | 'qq' | 'feishu' | 'web'; notifyChannel?: boolean; ttlHours?: number; scopeMode?: ApprovalScopeMode },
  ): Promise<{ ok: boolean; action?: PendingAction; message: string; output?: string; grant?: ApprovalGrantRecord }> {
    const lockId = actionId.trim().toUpperCase()
    if (this.decidingActions.has(lockId)) {
      return { ok: false, message: `操作 #${lockId} 正在执行中，请稍候不要重复确认。` }
    }
    this.decidingActions.add(lockId)
    try {
      const action = this.store.getPendingAction(actionId)
      if (!action) return { ok: false, message: `找不到待确认操作 #${actionId}。` }
      const safeAction = redactPendingAction(action)
      if (action.status !== 'pending') {
        const label = action.status === 'expired' ? '已过期' : action.status === 'approved' ? '已批准执行过' : '已取消'
        return { ok: false, action: safeAction, message: `操作 #${action.id} ${label}，无需重复操作。` }
      }
      const session = this.store.getSession(action.sessionId)
      if (!session) return { ok: false, action: safeAction, message: '所属会话不存在。' }

      if (decision === 'reject') {
        this.store.setActionStatus(action.id, 'rejected', '用户已取消', safeAction.args)
        this.logEvent('director.confirm_rejected', 'info', `已取消高危操作 #${action.id}`, { actionId: action.id, toolName: action.toolName })
        const updated = this.store.getPendingAction(action.id)
        const rejectMsg = `已取消操作 #${action.id}（${action.summary}）。`
        if (opts?.source === 'web') {
          this.recordEventInSession(session.id, `[控制台拒绝取消 #${action.id}] ${rejectMsg}`, {
            actionId: action.id,
            toolName: action.toolName,
            decision: 'reject',
            ok: true,
          })
          if (opts.notifyChannel !== false && this.canDeliver(session.channel)) {
            void this.deliverTo(session.channel, session.userId, `🚫 ${rejectMsg}`).catch(err => {
              this.store.addUndelivered(session, `🚫 ${rejectMsg}`)
              this.deps.onError?.(err)
            })
          }
        }
        return { ok: true, ...(updated ? { action: redactPendingAction(updated) } : {}), message: rejectMsg }
      }

      const approvedBudget = this.resolveModel()
      const maxOutputChars = approvedBudget
        ? computeDirectorContextBudget(approvedBudget, this.deps.options.get().director).toolOutputLiveChars
        : undefined
      const executed = await this.tools.run(action.toolName, action.args, {
        session,
        confirmHighRisk: false,
        bypassConfirm: true,
        ...(action.meta ? { approvedMeta: action.meta } : {}),
        ...(maxOutputChars ? { maxOutputChars } : {}),
      })
      const cleanOutput = this.deps.redact(unwrapUntrustedData(executed.output))
      // 若批准后执行前检查发现目标版本漂移或强制前置证据缺失，将该旧确认置为失效并拒绝执行
      if (!executed.ok && /"code":\s*"(?:STALE_APPROVAL_VERSION_CHANGED|MISSING_PRECONDITION_EVIDENCE)"/.test(cleanOutput)) {
        let precheckErr = cleanOutput
        try {
          const parsed = JSON.parse(cleanOutput) as { error?: string }
          if (parsed.error) precheckErr = parsed.error
        } catch { /* keep raw */ }
        this.store.setActionStatus(action.id, 'expired', precheckErr.slice(0, 2000), safeAction.args)
        this.logEvent('director.confirm_invalidated', 'warn', `操作 #${action.id} 批准后复核未通过：${precheckErr.slice(0, 80)}`, {
          actionId: action.id,
          toolName: action.toolName,
        })
        const updatedInvalid = this.store.getPendingAction(action.id)
        return {
          ok: false,
          ...(updatedInvalid ? { action: redactPendingAction(updatedInvalid) } : {}),
          message: `⚠️ ${precheckErr}`,
          output: cleanOutput.slice(0, 2000),
        }
      }
      const failure = detectToolResultFailure(action.toolName, executed.ok, cleanOutput)
      const effectiveOk = executed.ok && !failure.failed
      const effectiveExecuted: ToolRunResult = { ...executed, ok: effectiveOk }
      let resultMessage = formatPendingActionOutcome(action, effectiveExecuted, this.deps.redact)
      let savedGrant: ApprovalGrantRecord | undefined
      if (decision === 'approve_always' && effectiveOk) {
        const derived = deriveApprovalScope(action.toolName, action.args, opts?.scopeMode ?? 'auto')
        if (derived.rememberable) {
          const granted = this.approvalGrants.grant({
            ownerKey: session.userId,
            sessionId: session.id,
            toolName: action.toolName,
            args: action.args,
            ttlHours: opts?.ttlHours,
            scopeMode: opts?.scopeMode,
          })
          if (granted.ok) {
            savedGrant = granted.grant
            resultMessage += `\n\n📌 已记住同类授权规则（${Math.round((opts?.ttlHours ?? 168) / 24)} 天内免重复确认）：${granted.grant.patternSummary}`
            this.logEvent('director.grant_created', 'info', `已建立记住同类授权规则：${granted.grant.patternSummary}`, {
              grantId: granted.grant.id,
              scopeKey: granted.grant.scopeKey,
              toolName: action.toolName,
              sessionId: session.id,
            })
          }
        } else {
          resultMessage += `\n\n⚠️ ${derived.reason}`
        }
      }
      this.store.setActionStatus(action.id, 'approved', cleanOutput.slice(0, 2000), safeAction.args)
      this.logEvent('director.confirm_approved', effectiveOk ? 'info' : 'warn', `${effectiveOk ? '已批准并执行' : '已批准但执行失败'}高危操作 #${action.id}`, {
        actionId: action.id,
        toolName: action.toolName,
        ok: effectiveOk,
        ...(savedGrant ? { grantId: savedGrant.id } : {}),
        ...(failure.partialFailure ? { partialFailure: true } : {}),
      })
      const updated = this.store.getPendingAction(action.id)
      const redactedUpdated = updated ? redactPendingAction(updated) : undefined

      if (opts?.source === 'web') {
        this.recordEventInSession(session.id, `[控制台批准执行 #${action.id}]\n${resultMessage}`, {
          actionId: action.id,
          toolName: action.toolName,
          decision: 'approve',
          ok: effectiveOk,
        })
        const shouldPush = opts.notifyChannel !== false && this.canDeliver(session.channel)
        const cfg = this.deps.options.get().director
        if (!effectiveOk && cfg.autoHeal && action.toolName !== 'dispatch_ticket') {
          void this.scheduleActionAutoHeal(session, action, {
            ok: effectiveOk,
            message: resultMessage,
            output: cleanOutput.slice(0, 2000),
          }, shouldPush)
        } else if (shouldPush) {
          void this.deliverTo(session.channel as InboundChannel, session.userId, resultMessage).catch(sendErr => {
            const msg = this.deps.redact(sendErr instanceof Error ? sendErr.message : String(sendErr))
            this.logEvent(`director.${session.channel}_send_failed`, 'warn', `控制台批准结果推送失败：${msg.slice(0, 80)}`, {
              actionId: action.id,
              sessionId: session.id,
            })
            this.store.addUndelivered(session, resultMessage)
            this.deps.onError?.(sendErr)
          })
        }
      }

      return {
        ok: effectiveOk,
        ...(redactedUpdated ? { action: redactedUpdated } : {}),
        ...(savedGrant ? { grant: savedGrant } : {}),
        message: resultMessage,
        output: cleanOutput.slice(0, 2000),
      }
    } finally {
      this.decidingActions.delete(lockId)
    }
  }

  /** 将后台事件注入指定会话上下文；若会话正处于活跃工具轮次中则暂存至轮次结束后落盘，避免插队撕裂工具调用配对。 */
  recordEventInSession(sessionId: string, text: string, meta?: Record<string, unknown>): void {
    const cleanText = this.deps.redact(text)
    if (this.activeTurns.has(sessionId)) {
      const q = this.deferredEvents.get(sessionId) ?? []
      if (q.length < 24) {
        q.push({ text: cleanText, ...(meta ? { meta } : {}) })
        this.deferredEvents.set(sessionId, q)
      }
      return
    }
    this.writeEventToStore(sessionId, cleanText, meta)
  }

  private writeEventToStore(sessionId: string, redactedText: string, meta?: Record<string, unknown>): void {
    const eventKind = typeof meta?.eventKind === 'string' ? meta.eventKind : undefined
    const alertKey = typeof meta?.alertKey === 'string' ? meta.alertKey : undefined
    const ticketId = typeof meta?.ticketId === 'string' ? meta.ticketId : undefined
    if (eventKind && meta?.autoTrigger !== true) {
      this.store.archiveSupersededEvents(sessionId, {
        eventKind,
        ...(alertKey ? { alertKey } : {}),
        ...(ticketId ? { ticketId } : {}),
      })
    }
    this.store.addMessage({ sessionId, role: 'event', content: redactedText, ...(meta ? { meta } : {}) })
  }

  private flushDeferredEvents(sessionId: string): void {
    if (this.activeTurns.has(sessionId)) return
    const q = this.deferredEvents.get(sessionId)
    if (!q || q.length === 0) return
    this.deferredEvents.delete(sessionId)
    for (const item of q) {
      this.writeEventToStore(sessionId, item.text, item.meta)
    }
  }

  /**
   * 由任务/会商完成事件自动唤醒 SA助手继续推进后续步骤（串行排入同用户队列，避免与手动对话并发冲突）。
   * 返回 `true` 表示自动续接已完整执行（含将回复推送至对应通道）；返回 `false` 时由调用方回退发送静态完工通知。
   */
  async triggerAutoFollowup(input: {
    sessionId: string
    eventKind: FollowupTriggerKind
    targetId: string
    outcomeOk: boolean
    noticeText: string
    followups: readonly DirectorFollowup[]
    inferredFromChat?: boolean
    pushReply: boolean
  }): Promise<boolean> {
    if (this.closed) return false
    const session = this.store.getSession(input.sessionId)
    if (!session || !input.targetId.trim()) return false
    // 只接受当前会话、触发类型及对象匹配的持久记录。历史文本、未认领计划都不是写权限。
    const claimed: DirectorFollowup[] = []
    for (const ref of input.followups) {
      const saved = this.store.getFollowup(ref.id)
      if (!saved || saved.sessionId !== session.id || saved.triggerKind !== input.eventKind
        || saved.targetId !== input.targetId || (saved.status !== 'running' && saved.status !== 'pending')) return false
      if (saved.status === 'running') claimed.push(saved)
    }
    const reportOnly = !claimed.some(fw => input.outcomeOk || fw.onFailure === 'continue')
    input = { ...input, followups: claimed }
    const cfg = this.deps.options.get().director
    if (!cfg.enabled || !this.checkBudget().ok || !this.resolveModel()) {
      for (const fw of input.followups) {
        this.store.finishFollowup(fw.id, 'failed', 'SA助手未启用、预算不足或无可用模型')
      }
      return false
    }

    const lines: string[] = [
      `[系统自动续接唤醒] ${input.eventKind === 'council.ended' ? '会商' : '工单'} ${input.targetId} 已结束，现将控制权自动交回 SA助手推进后续步骤：`,
      '',
      input.noticeText,
      '',
    ]
    if (input.followups.length > 0) {
      lines.push('### 已登记的后续执行计划：')
      for (const fw of input.followups) {
        if (!input.outcomeOk && fw.onFailure === 'report') {
          lines.push(`- #${fw.id}：前置任务未成功，仅汇报失败原因与补救建议，不执行此计划。`)
        } else {
          lines.push(`- #${fw.id}：${fw.instruction}（只能按原范围推进，高危动作须另行审批。）`)
        }
      }
    }
    if (reportOnly) {
      lines.push('本次自动续接仅汇报，不能从历史对话推断操作权限。简要说明结果和建议，不能派单或执行其他动作。')
    }

    const queueKey = `${session.channel}:${session.userId}`
    const prev = this.userQueues.get(queueKey) ?? Promise.resolve()
    let succeeded = false
    const task = prev.catch(() => undefined).then(async () => {
      // 排队期间计划可能已被处理，不能用旧快照再次触发。
      if (this.closed || claimed.some(fw => this.store.getFollowup(fw.id)?.status !== 'running')) return
      try {
        const res = await this.chat({
          channel: session.channel,
          userId: session.userId,
          sessionId: session.id,
          text: lines.join('\n'),
          autoTrigger: {
            eventKind: input.eventKind,
            reportOnly,
            targetId: input.targetId,
            followupIds: input.followups.map(f => f.id),
          },
        })
        if (res.modelFailed) {
          for (const fw of input.followups) {
            this.store.finishFollowup(fw.id, 'failed', res.reply.slice(0, 400))
          }
          succeeded = false
          return
        }
        for (const fw of input.followups) {
          this.store.finishFollowup(fw.id, 'done', res.reply.slice(0, 600))
        }
        if (input.pushReply && res.reply && this.canDeliver(session.channel)) {
          try {
            await this.deliverTo(session.channel, session.userId, res.reply, undefined, this.createdActionsOf(res))
          } catch (sendErr) {
            const msg = this.deps.redact(sendErr instanceof Error ? sendErr.message : String(sendErr))
            this.logEvent(`director.${session.channel}_send_failed`, 'warn', `SA助手自动续接回复推送失败：${msg.slice(0, 80)}`, {
              userId: session.userId,
              sessionId: session.id,
              targetId: input.targetId,
            })
            this.store.addUndelivered(session, res.reply)
            this.deps.onError?.(sendErr)
          }
        }
        succeeded = true
      } catch (error) {
        this.deps.onError?.(error)
        const errMsg = this.deps.redact(error instanceof Error ? error.message : String(error))
        for (const fw of input.followups) {
          this.store.finishFollowup(fw.id, 'failed', errMsg.slice(0, 400))
        }
        succeeded = false
      }
    })
    this.userQueues.set(queueKey, task)
    void task.finally(() => {
      if (this.userQueues.get(queueKey) === task) this.userQueues.delete(queueKey)
    })
    await task
    return succeeded
  }

  /**
   * 处理飞书交互式按钮卡片回传（长连接 WS 与 HTTP Webhook 共用）。
   * 3 秒内即时返回 `{ toast, card }` 锁定卡片防连点，耗时操作在后台异步执行并原位刷新卡片与汇报。
   */
  async handleFeishuCardAction(event: FeishuCardActionEvent): Promise<FeishuCardCallbackResponse> {
    const allowed = !this.deps.feishuAllowCheck || this.deps.feishuAllowCheck(event.operatorOpenId)
    this.logEvent(
      allowed ? 'director.feishu_card_click' : 'director.feishu_card_denied',
      allowed ? 'info' : 'warn',
      allowed ? `飞书卡片按钮点击：${event.actionValue.kind}` : `飞书卡片按钮被拒绝（操作人不在授权名单）：${event.actionValue.kind}`,
      { kind: event.actionValue.kind, decision: 'decision' in event.actionValue ? event.actionValue.decision : undefined, op: 'op' in event.actionValue ? event.actionValue.op : undefined },
    )
    if (!allowed) {
      return { toast: { type: 'error', content: '你不在飞书授权操作员名单中，无权执行此操作' } }
    }
    const val = event.actionValue
    const lockKey = val.kind === 'director_action'
      ? `act:${val.actionId}`
      : val.kind === 'mission_approval'
        ? `mis:${val.missionId}:${val.nodeKey}:v${val.planVersion}`
        : val.kind === 'vault_request'
          ? `sec:${val.requestId}`
          : val.kind === 'council_commit'
            ? `cn:${val.councilId}`
            : `tk:${val.ticketId}:${val.op}`
    if (this.cardActionLocks.has(lockKey)) {
      return { toast: { type: 'info', content: '操作正在处理中，请勿重复点击' } }
    }

    if (val.kind === 'director_action') {
      const action = this.store.getPendingAction(val.actionId)
      if (!action) {
        return { toast: { type: 'warning', content: `找不到待确认操作 #${val.actionId}` } }
      }
      if (action.status !== 'pending') {
        const stWord = action.status === 'approved' ? '已批准执行' : action.status === 'rejected' ? '已拒绝' : '已过期'
        return {
          toast: { type: 'warning', content: `操作 #${action.id} ${stWord}` },
          card: {
            type: 'raw',
            data: buildSettledCard({
              title: `高危指令 #${action.id}（${stWord}）`,
              template: action.status === 'approved' ? 'green' : 'grey',
              markdown: `**工具**：\`${action.toolName}\`\n**摘要**：${action.summary}`,
              statusLine: `状态：${stWord}`,
            }),
          },
        }
      }

      if (val.decision === 'reject') {
        const res = await this.decidePendingAction(action.id, 'reject', { source: 'feishu' })
        const rejSession = this.store.getSession(action.sessionId)
        if (rejSession) {
          this.recordEventInSession(rejSession.id, `[飞书点击拒绝 #${action.id}] ${res.message}`, { actionId: action.id, ok: res.ok })
        }
        return {
          toast: { type: res.ok ? 'info' : 'error', content: res.message.slice(0, 80) },
          card: {
            type: 'raw',
            data: buildSettledCard({
              title: `已拒绝高危指令 #${action.id}`,
              template: 'grey',
              markdown: `**工具**：\`${action.toolName}\`\n**摘要**：${action.summary}`,
              statusLine: '🚫 已由你在飞书点击拒绝',
            }),
          },
        }
      }

      // 批准执行可能耗时超过飞书 3 秒回调窗口：立即锁定卡片并返回 Toast，后台异步执行完毕后原位更新卡片并汇报
      this.cardActionLocks.add(lockKey)
      const session = this.store.getSession(action.sessionId)
      const bgTask = (async () => {
        try {
          const decided = await this.decidePendingAction(action.id, val.decision, { source: 'feishu' })
          const failure = detectToolResultFailure(action.toolName, decided.ok, decided.output ?? decided.message)
          const ok = decided.ok && !failure.failed
          const finalCard = buildSettledCard({
            title: ok ? `已执行高危指令 #${action.id}` : `执行失败 #${action.id}`,
            template: ok ? 'green' : 'red',
            markdown: `**工具**：\`${action.toolName}\`\n**摘要**：${action.summary}\n\n**结果**：\n${decided.message.slice(0, 1200)}`,
            statusLine: action.toolName === 'dispatch_ticket'
              ? (ok ? '✅ 已派发，等待工单结果' : '❌ 未确认派发，请核对工单记录')
              : (ok ? '✅ 已在后台执行完成' : '❌ 执行失败，SA助手将自动排查原因'),
          })
          if (event.openMessageId && this.deps.updateFeishuCard) {
            await this.deps.updateFeishuCard(event.openMessageId, finalCard)
          }
          if (session) {
            this.recordEventInSession(session.id, `[飞书点击批准 #${action.id}]\n${decided.message}`, { actionId: action.id, ok })
          }
          const cfg = this.deps.options.get().director
          if (!ok && cfg.autoHeal && session && action.toolName !== 'dispatch_ticket') {
            const heal = await this.scheduleActionAutoHeal(session, action, { ...decided, ok }, false)
            if (heal.handled) {
              if (this.deps.sendFeishu && heal.reply) {
                await this.deps.sendFeishu({
                  to: event.operatorOpenId,
                  ...(event.openMessageId ? { replyTo: event.openMessageId } : {}),
                  text: heal.reply,
                }).catch(sendErr => {
                  this.store.addUndelivered(session, heal.reply!)
                  this.deps.onError?.(sendErr)
                })
              }
              return
            }
          }
          if (this.deps.sendFeishu) {
            await this.deps.sendFeishu({
              to: event.operatorOpenId,
              ...(event.openMessageId ? { replyTo: event.openMessageId } : {}),
              text: decided.message,
            }).catch(sendErr => {
              if (session) this.store.addUndelivered(session, decided.message)
              this.deps.onError?.(sendErr)
            })
          }
        } catch (err) {
          this.deps.onError?.(err)
        } finally {
          this.cardActionLocks.delete(lockKey)
        }
      })()
      void bgTask
      return {
        toast: { type: 'info', content: `已批准 #${action.id}，正在后台执行…` },
        card: {
          type: 'raw',
          data: buildSettledCard({
            title: `正在执行 #${action.id}`,
            template: 'blue',
            markdown: `**工具**：\`${action.toolName}\`\n**摘要**：${action.summary}`,
            statusLine: '⏳ 已由你在飞书批准，正在后台执行中，完成后会自动更新结果…',
          }),
        },
      }
    }

    if (val.kind === 'mission_approval') {
      this.cardActionLocks.add(lockKey)
      try {
        const res = val.decision === 'approve'
          ? (this.deps.approveMissionNode
              ? await this.deps.approveMissionNode(val.missionId, val.nodeKey, {
                  actorId: `feishu:${event.operatorOpenId}`,
                  planVersion: val.planVersion,
                  idempotencyKey: `feishu:${val.missionId}:${val.nodeKey}:v${val.planVersion}`,
                  note: '飞书卡片一键批准继续',
                })
              : { ok: false, message: '未启用 DAG 计划插件' })
          : (this.deps.cancelMission
              ? await this.deps.cancelMission(val.missionId)
              : { ok: false, message: '未启用 DAG 计划插件' })
        const label = val.decision === 'approve' ? '已批准继续' : '已取消计划'
        return {
          toast: { type: res.ok ? 'success' : 'error', content: res.message.slice(0, 80) },
          card: {
            type: 'raw',
            data: buildSettledCard({
              title: `${val.title || val.missionId}（${res.ok ? label : '处理失败'}）`,
              template: res.ok ? (val.decision === 'approve' ? 'green' : 'grey') : 'red',
              markdown: `**计划**：\`${val.missionId}\` · v${val.planVersion}\n**节点**：\`${val.nodeKey}\`\n\n${res.message}`,
              statusLine: res.ok ? `✅ ${label}` : '❌ 操作未成功',
            }),
          },
        }
      } finally {
        this.cardActionLocks.delete(lockKey)
      }
    }

    if (val.kind === 'vault_request') {
      this.cardActionLocks.add(lockKey)
      try {
        const res = this.deps.decideSecretRequest
          ? await this.deps.decideSecretRequest(val.requestId, val.decision)
          : { ok: false, message: '当前运行时未接入密钥审批回调' }
        const label = val.decision === 'approve' ? '已批准密钥授权' : '已拒绝密钥申请'
        return {
          toast: { type: res.ok ? 'success' : 'error', content: res.message.slice(0, 80) },
          card: {
            type: 'raw',
            data: buildSettledCard({
              title: `密钥申请：${val.secretName || val.requestId}`,
              template: res.ok ? (val.decision === 'approve' ? 'green' : 'grey') : 'red',
              markdown: `**工单**：\`${val.ticketId}\`\n**密钥**：\`${val.secretName}\`\n\n${res.message}`,
              statusLine: res.ok ? `✅ ${label}` : '❌ 审批失败',
            }),
          },
        }
      } finally {
        this.cardActionLocks.delete(lockKey)
      }
    }

    if (val.kind === 'council_commit') {
      this.cardActionLocks.add(lockKey)
      try {
        const councils = this.deps.councils
        const rec = councils?.get(val.councilId)
        if (!councils || !rec) {
          return { toast: { type: 'warning', content: `找不到会商 ${val.councilId}` } }
        }
        if (rec.ticketId) {
          return { toast: { type: 'info', content: `会商已关联工单 ${rec.ticketId}` } }
        }
        const brief = (rec.brief ?? '').trim()
        if (!brief) {
          return { toast: { type: 'warning', content: '会商尚未生成任务书，无法开工' } }
        }
        const created = await this.deps.host.createTicket(brief, undefined, undefined, rec.projectId)
        if (created.ticketId) {
          councils.attachTicket(rec.id, created.ticketId)
          const sess = this.store.getOrCreateSession('feishu', event.operatorOpenId)
          this.store.linkTicket(created.ticketId, sess)
        }
        const msg = created.ticketId ? `已按会商结论创建并启动工单 ${created.ticketId}` : '已提交会商开工请求'
        return {
          toast: { type: 'success', content: msg.slice(0, 80) },
          card: {
            type: 'raw',
            data: buildSettledCard({
              title: `${val.title || rec.topic}（已开工）`,
              template: 'green',
              markdown: `**会商**：\`${rec.id}\`\n${created.ticketId ? `**工单**：\`${created.ticketId}\`\n` : ''}\n${msg}`,
              statusLine: '✅ 已由你在飞书一键按结论开工',
            }),
          },
        }
      } catch (err) {
        const msg = this.deps.redact(err instanceof Error ? err.message : String(err))
        return { toast: { type: 'error', content: `开工失败：${msg.slice(0, 70)}` } }
      } finally {
        this.cardActionLocks.delete(lockKey)
      }
    }

    // kind === 'ticket_op'
    this.cardActionLocks.add(lockKey)
    try {
      let ok = true
      let msg = ''
      try {
        if (val.op === 'retry') {
          await this.deps.host.retryTicket(val.ticketId)
          msg = `已重新启动工单 ${val.ticketId}，SA助手会继续跟踪直至解决并汇报。`
        } else {
          await this.deps.host.stopTicket(val.ticketId, '主人在飞书卡片点击停止')
          msg = `已停止工单 ${val.ticketId}。`
        }
      } catch (err) {
        ok = false
        msg = this.deps.redact(err instanceof Error ? err.message : String(err))
      }
      return {
        toast: { type: ok ? 'success' : 'error', content: msg.slice(0, 80) },
        card: {
          type: 'raw',
          data: buildSettledCard({
            title: `${val.title || val.ticketId}（${ok ? (val.op === 'retry' ? '已重试' : '已停止') : '操作失败'}）`,
            template: ok ? (val.op === 'retry' ? 'blue' : 'grey') : 'red',
            markdown: `**工单**：\`${val.ticketId}\`\n\n${msg}`,
            statusLine: ok ? '✅ 已按你的飞书指令处理' : '❌ 执行失败',
          }),
        },
      }
    } finally {
      this.cardActionLocks.delete(lockKey)
    }
  }

  /**
   * 处理 QQ 官方机器人交互按钮回传（INTERACTION_CREATE，长连接 WS 与 HTTP Webhook 共用）。
   * - 高危批准等耗时操作立即返 code:0 告知前端已受理，在后台异步执行完毕后发送结果；
   * - 多选一建议按钮与快捷命令直接注入对应会话队列执行。
   */
  async handleQqInteraction(event: QqInteractionEvent): Promise<QqInteractionResponse> {
    const allowed = !this.deps.qqAllowCheck || this.deps.qqAllowCheck(event.operatorId)
    const action = event.action
    this.logEvent(
      allowed ? 'director.qq_button_click' : 'director.qq_button_denied',
      allowed ? 'info' : 'warn',
      allowed
        ? `QQ 按钮点击：${action?.kind ?? 'raw'}`
        : `QQ 按钮点击被拒绝（操作人不在允许名单）：${action?.kind ?? 'raw'}`,
      { kind: action?.kind, rawTag: event.rawTag.slice(0, 80) },
    )
    if (!allowed) {
      return { code: 4, replyText: '你不在 QQ 允许操作员名单中，无权执行此操作。' }
    }
    if (!action) {
      return { code: 1, replyText: '未能识别该按钮指令（可能已过期），请直接发送文字告诉我你的决定。' }
    }

    const targetUserId = event.chatType === 'group' && event.chatId ? `group:${event.chatId}` : event.operatorId
    const target = parseQqTarget(targetUserId)

    if (action.kind === 'choice' || action.kind === 'command') {
      // 按钮互动回复应使用 QqSource 记录的 event_id，而非把旧消息 messageId 错传成 msg_id
      this.enqueueTurn('qq', targetUserId, event.chatId, '', action.text)
      return { code: 0 }
    }

    const lockKey = action.kind === 'director_action'
      ? `qq:act:${action.actionId}`
      : action.kind === 'mission_approval'
        ? `qq:mis:${action.missionId}:${action.nodeKey}:v${action.planVersion}`
        : action.kind === 'vault_request'
          ? `qq:sec:${action.requestId}`
          : action.kind === 'council_commit'
            ? `qq:cn:${action.councilId}`
            : `qq:tk:${action.ticketId}:${action.op}`
    if (this.cardActionLocks.has(lockKey)) {
      return { code: 0, replyText: '⏳ 该操作正在处理中，请稍候不要重复点击。' }
    }

    if (action.kind === 'director_action') {
      const pending = this.store.getPendingAction(action.actionId)
      if (!pending) return { code: 1, replyText: `找不到待确认操作 #${action.actionId}。` }
      if (pending.status !== 'pending') {
        const stWord = pending.status === 'approved' ? '已批准执行' : pending.status === 'rejected' ? '已拒绝' : '已过期'
        return { code: 1, replyText: `操作 #${pending.id} ${stWord}，无需重复点击。` }
      }
      if (action.decision === 'reject') {
        const res = await this.decidePendingAction(pending.id, 'reject', { source: 'qq' })
        const rejSession = this.store.getSession(pending.sessionId)
        if (rejSession) {
          this.recordEventInSession(rejSession.id, `[QQ 点击拒绝 #${pending.id}] ${res.message}`, {
            actionId: pending.id,
            ok: res.ok,
          })
        }
        return { code: res.ok ? 0 : 1, replyText: `🚫 已拒绝高危操作 #${pending.id}：${res.message}` }
      }

      this.cardActionLocks.add(lockKey)
      const session = this.store.getSession(pending.sessionId)
      void (async () => {
        try {
          const decided = await this.decidePendingAction(pending.id, action.decision, { source: 'qq' })
          const failure = detectToolResultFailure(pending.toolName, decided.ok, decided.output ?? decided.message)
          const ok = decided.ok && !failure.failed
          if (session) {
            this.recordEventInSession(session.id, `[QQ 点击批准 #${pending.id}]\n${decided.message}`, {
              actionId: pending.id,
              ok,
            })
          }
          const cfg = this.deps.options.get().director
          if (!ok && cfg.autoHeal && session && pending.toolName !== 'dispatch_ticket') {
            const heal = await this.scheduleActionAutoHeal(session, pending, { ...decided, ok }, true)
            if (heal.handled) return
          }
          if (this.deps.sendQq) {
            try {
              await this.deps.sendQq({
                to: target.to,
                chatType: target.chatType,
                text: formatTextForQq(decided.message),
              })
            } catch (sendErr) {
              const msg = this.deps.redact(sendErr instanceof Error ? sendErr.message : String(sendErr))
              this.logEvent('director.qq_send_failed', 'warn', `QQ 高危执行结果回传失败：${msg.slice(0, 80)}`, {
                actionId: pending.id,
                sessionId: pending.sessionId,
              })
              if (session) this.store.addUndelivered(session, decided.message)
              this.deps.onError?.(sendErr)
            }
          }
        } catch (err) {
          this.deps.onError?.(err)
        } finally {
          this.cardActionLocks.delete(lockKey)
        }
      })()
      return { code: 0, replyText: `⏳ 已批准 #${pending.id}（${pending.toolName}），正在后台执行，完成后会第一时间发给你准确执行结果。` }
    }

    this.cardActionLocks.add(lockKey)
    try {
      if (action.kind === 'mission_approval') {
        const res = action.decision === 'approve'
          ? (this.deps.approveMissionNode
              ? await this.deps.approveMissionNode(action.missionId, action.nodeKey, {
                  actorId: `qq:${event.operatorId}`,
                  planVersion: action.planVersion,
                  idempotencyKey: `qq:${action.missionId}:${action.nodeKey}:v${action.planVersion}`,
                  note: 'QQ 按钮一键批准继续',
                })
              : { ok: false, message: '未启用 DAG 计划插件' })
          : (this.deps.cancelMission
              ? await this.deps.cancelMission(action.missionId)
              : { ok: false, message: '未启用 DAG 计划插件' })
        return {
          code: res.ok ? 0 : 1,
          replyText: `${res.ok ? '✅' : '❌'} ${res.message}`,
        }
      }

      if (action.kind === 'vault_request') {
        const res = this.deps.decideSecretRequest
          ? await this.deps.decideSecretRequest(action.requestId, action.decision)
          : { ok: false, message: '当前运行时未接入密钥审批回调' }
        return {
          code: res.ok ? 0 : 1,
          replyText: `${res.ok ? '✅' : '❌'} ${res.message}`,
        }
      }

      if (action.kind === 'council_commit') {
        const councils = this.deps.councils
        const rec = councils?.get(action.councilId)
        if (!councils || !rec) return { code: 1, replyText: `找不到会商 ${action.councilId}。` }
        if (rec.ticketId) return { code: 0, replyText: `会商已关联工单 ${rec.ticketId}。` }
        const brief = (rec.brief ?? '').trim()
        if (!brief) return { code: 1, replyText: '会商尚未生成任务书，无法开工。' }
        const created = await this.deps.host.createTicket(brief, undefined, undefined, rec.projectId)
        if (created.ticketId) {
          councils.attachTicket(rec.id, created.ticketId)
          const sess = this.store.getOrCreateSession('qq', targetUserId)
          this.store.linkTicket(created.ticketId, sess)
        }
        return {
          code: 0,
          replyText: created.ticketId ? `🚀 已按会商结论创建并启动工单 ${created.ticketId}` : '🚀 已提交会商开工请求',
        }
      }

      // ticket_op
      let ok = true
      let msg = ''
      try {
        if (action.op === 'retry') {
          await this.deps.host.retryTicket(action.ticketId)
          msg = `🔄 已重新启动工单 ${action.ticketId}，SA助手会继续跟踪直至解决并汇报。`
        } else {
          await this.deps.host.stopTicket(action.ticketId, '主人在 QQ 点击停止')
          msg = `🛑 已停止工单 ${action.ticketId}。`
        }
      } catch (err) {
        ok = false
        msg = this.deps.redact(err instanceof Error ? err.message : String(err))
      }
      return { code: ok ? 0 : 1, replyText: msg }
    } finally {
      this.cardActionLocks.delete(lockKey)
    }
  }

  /**
   * 统一处理高危/运维操作失败（含退出码 0 的部分失败）的自愈触发、事件记录与回退投递。
   */
  private async scheduleActionAutoHeal(
    session: DirectorSession,
    action: PendingAction,
    decided: { ok: boolean; message: string; output?: string },
    pushReply: boolean,
  ): Promise<{ handled: boolean; attempts: number; reply?: string }> {
    const failure = detectToolResultFailure(action.toolName, decided.ok, decided.output ?? decided.message)
    if (!failure.failed || this.closed) {
      return { handled: false, attempts: 0 }
    }
    this.logEvent(
      'director.command_failed',
      'warn',
      `操作 #${action.id} (${action.toolName}) 执行异常${failure.partialFailure ? '（退出码 0 但检测到失败项）' : ''}：${failure.reasons[0] ?? '未知错误'}`,
      {
        actionId: action.id,
        toolName: action.toolName,
        sessionId: session.id,
        partialFailure: failure.partialFailure,
        reasons: failure.reasons,
      },
    )
    const cfg = this.deps.options.get().director
    if (cfg.autoHeal) {
      const heal = await this.triggerAutoHeal({
        sessionId: session.id,
        targetKey: `action:${action.id}`,
        incidentKind: 'command_failed',
        targetId: action.id,
        title: `${action.toolName} (${action.summary.slice(0, 40)})`,
        summary: `${decided.message}${failure.reasons.length > 0 ? `\n\n[系统提取失败原因]\n- ${failure.reasons.join('\n- ')}` : ''}`,
        pushReply,
      })
      if (heal.handled) return heal
    }
    if (pushReply && this.canDeliver(session.channel)) {
      try {
        await this.deliverTo(session.channel as InboundChannel, session.userId, decided.message)
      } catch (sendErr) {
        this.store.addUndelivered(session, decided.message)
        this.deps.onError?.(sendErr)
      }
    }
    return { handled: false, attempts: 0 }
  }

  /**
   * 主动排障与自愈闭环入口：当工单失败、卡死、阻塞、DAG 节点失败或高危指令执行失败时自动唤醒 SA助手大脑。
   * 遵守 `autoHeal` 开关、`maxAutoHealRounds` 防死循环上限与 SA助手每日预算。
   */
  async triggerAutoHeal(input: {
    sessionId: string
    targetKey: string
    incidentKind: 'ticket_failed' | 'ticket_attention' | 'ticket_stalled' | 'mission_failed' | 'command_failed'
    targetId: string
    title: string
    summary: string
    question?: string
    pushReply: boolean
  }): Promise<{ handled: boolean; exhausted?: boolean; attempts: number; reply?: string }> {
    if (this.closed) return { handled: false, attempts: 0 }
    const session = this.store.getSession(input.sessionId)
    if (!session) return { handled: false, attempts: 0 }
    const cfg = this.deps.options.get().director
    const existing = this.store.getHealState(input.targetKey)
    const maxRounds = cfg.maxAutoHealRounds ?? 2
    if (!cfg.enabled || !cfg.autoHeal || maxRounds <= 0) {
      return { handled: false, attempts: existing?.attempts ?? 0 }
    }
    if ((existing?.attempts ?? 0) >= maxRounds) {
      this.store.markHealEscalated(input.targetKey, input.summary)
      return { handled: false, exhausted: true, attempts: existing!.attempts }
    }
    if (!this.checkBudget().ok || !this.resolveModel()) {
      return { handled: false, attempts: existing?.attempts ?? 0 }
    }

    const state = this.store.recordHealAttempt(input.targetKey, input.summary)
    this.logEvent('director.auto_heal_start', 'info', `SA助手启动主动排障自愈（第 ${state.attempts}/${maxRounds} 轮）：${input.title.slice(0, 60)}`, {
      targetKey: input.targetKey,
      incidentKind: input.incidentKind,
      targetId: input.targetId,
      attempt: state.attempts,
    })

    const kindDesc: Record<typeof input.incidentKind, string> = {
      ticket_failed: '工单执行失败',
      ticket_attention: '工单报错或阻塞停住',
      ticket_stalled: '工单长时间无进展疑似卡死',
      mission_failed: 'DAG 任务计划节点失败',
      command_failed: '宿主机/高危命令执行失败',
    }
    const promptLines = [
      `[系统主动排障自愈唤醒 · 第 ${state.attempts}/${maxRounds} 轮]`,
      `异常类型：${kindDesc[input.incidentKind]}`,
      `目标编号：${input.targetId}`,
      `目标标题：${input.title}`,
      ...(input.question ? [`现场提问/阻塞点：${input.question}`] : []),
      `异常摘要：${input.summary.slice(0, 900)}`,
      '',
      '### 请严格按以下四步自主排查并解决：',
      '1. **查清现场**：优先调用 `platform_query(ticket_diagnose)`（工单类）或 `host_ops(host_logs/podman_logs/host_net_diag/proxy_status)` / `platform_query(missions_list)` 拿到真实报错堆栈与最后活动步骤，不要盲目猜测。',
      '2. **能自主解决就直接出手**：',
      '   - 若是 `command_failed`（命令/脚本执行报错、退出码 0 部分失败、`Host key verification failed`、缺少代理/依赖/权限或路径错误）：立即用 `host_ops(host_exec / host_write_file / host_edit_file / proxy_control)` 修复环境根因（如补全 `~/.ssh/known_hosts`、走 FlClash 代理、修正参数或重试失败子项）并**重新执行验证成功**；',
      '   - 若是疑似卡死：先看活动流确认是否仍在合法耗时构建；若确认挂死，立即 `ticket_manage(ticket_stop)` 并换更稳妥方式或补充非交互参数后重派/重试；',
      '   - 若是环境/依赖/参数/语法/偶发网络/推理受阻错误：直接修复环境、回复澄清指导、重试工单（`ticket_manage(ticket_retry)` / `ticket_reply`）或切换更合适模型/执行器重新派发，并用 `followup_set` 盯紧结果；',
      '   - 若是 DAG 失败节点：修复前置问题后调用 `subsystem_action(mission_retry_node)` 局部重试；',
      '   - 若当前处于确认模式且修复动作需确认，直接发起操作生成确认短码/卡片；若已授予系统级完全自主权限，则**直接修复并复测完再汇报**！',
      '3. **真正无法自主解决**（缺少外部密钥、产品取舍或已尝试无解）：停止盲试，用 3~5 行讲清已查出的真实根因和给主人的 1~2 个可执行选项。',
      '4. **简洁汇报现状**：用简短中文说明「排查出的问题 + 我刚采取的解决动作 + 下一步跟踪计划（解决验证完成后再正式交付）」。',
    ]

    const queueKey = `${session.channel}:${session.userId}`
    const prev = this.userQueues.get(queueKey) ?? Promise.resolve()
    let outcome: { handled: boolean; attempts: number; reply?: string } = { handled: false, attempts: state.attempts }
    const task = prev.catch(() => undefined).then(async () => {
      if (this.closed) return
      try {
        const res = await this.chat({
          channel: session.channel,
          userId: session.userId,
          text: promptLines.join('\n'),
          autoTrigger: { eventKind: 'auto_heal', targetId: input.targetId },
        })
        if (res.modelFailed) {
          outcome = { handled: false, attempts: state.attempts }
          return
        }
        const actionsSummary = res.toolsUsed.map(t => `${t.name}(${t.ok ? 'ok' : 'err'})`).join(', ')
        this.store.updateHealAction(input.targetKey, actionsSummary ? `${actionsSummary} | ${res.reply.slice(0, 320)}` : res.reply.slice(0, 420))
        const newPending = this.createdActionsOf(res)
        if (input.pushReply && res.reply && this.canDeliver(session.channel)) {
          try {
            await this.deliverTo(session.channel, session.userId, res.reply, undefined, newPending)
          } catch (sendErr) {
            this.store.addUndelivered(session, res.reply)
            this.deps.onError?.(sendErr)
          }
        }
        outcome = { handled: true, attempts: state.attempts, reply: res.reply }
      } catch (err) {
        this.deps.onError?.(err)
        outcome = { handled: false, attempts: state.attempts }
      }
    })
    this.userQueues.set(queueKey, task)
    void task.finally(() => {
      if (this.userQueues.get(queueKey) === task) this.userQueues.delete(queueKey)
    })
    await task
    return outcome
  }

  /**
   * 故障自愈成功后触发的闭环战报 + 避坑经验自动沉淀到长期记忆（P2）。
   */
  async triggerHealResolvedReport(input: {
    sessionId: string
    targetKey: string
    ticketId: string
    title: string
    priorReason: string
    priorAction: string
    noticeText: string
    pushReply: boolean
  }): Promise<boolean> {
    if (this.closed) return false
    const session = this.store.getSession(input.sessionId)
    if (!session) return false
    // A completion notification is not a recovery check. Only current, post-incident verifier results count.
    const incident = this.store.getHealState(input.targetKey)
    if (!incident || incident.status === 'resolved' || input.targetKey !== 'ticket:' + input.ticketId) return false
    const verified = () => {
      const { goals, contracts } = this.deps
      const contract = contracts?.get('ticket', input.ticketId)
      const receipt = goals?.buildReceipt?.(input.ticketId, {
        deliverables: [], contractVersion: contract?.version ?? null,
        ...(contract?.criteria ? { contractCriteria: contract.criteria } : {}),
      })
      if (receipt?.status !== 'verified' || receipt.needsDecision) return false
      const fresh = goals?.currentEvidence?.(input.ticketId)
        .filter(e => e.passed && Date.parse(e.at) >= Date.parse(incident.updatedAt))
      return !!fresh?.length && receipt.criteria.every(c => !c.required || fresh.some(e => e.criterionId === c.id))
    }
    if (!verified()) return false
    this.store.markHealResolved(input.targetKey, `已解决并验收通过：${input.title}`)

    const cfg = this.deps.options.get().director
    const canCallModel = cfg.enabled && this.checkBudget().ok && Boolean(this.resolveModel())
    let handled = false

    if (canCallModel) {
      const prompt = [
        `[自愈闭环完成汇报] 此前出现异常并经你主动排查处理的工单 ${input.ticketId}（「${input.title}」）现已成功完成！`,
        `此前异常原因：${input.priorReason || '执行异常'}`,
        `此前自愈动作：${input.priorAction || '自动排查修复'}`,
        '',
        input.noticeText,
        '',
        '### 请完成两件事：',
        '1. 先调用 `platform_query(ticket_receipt)` 核实交付物与验收证据；',
        '2. 若本次排障形成了有长期价值的避坑经验，调用 `subsystem_action(memory_save)` 记下一条 `kind:"pitfall"` 的经验记忆；',
        '3. 最后向主人发一份干练的**自愈闭环战报**（3 段式：① 此前遇到什么问题 → ② 我是如何排查解决的 → ③ 最终验证依据与交付物）。',
      ].join('\n')

      const queueKey = `${session.channel}:${session.userId}`
      const prev = this.userQueues.get(queueKey) ?? Promise.resolve()
      const task = prev.catch(() => undefined).then(async () => {
        if (this.closed || !verified() || this.store.getHealState(input.targetKey)?.status !== 'resolved') return
        try {
          const res = await this.chat({
            channel: session.channel,
            userId: session.userId,
            text: prompt,
            autoTrigger: { eventKind: 'heal_resolved', targetId: input.ticketId },
          })
          if (res.modelFailed || !verified() || this.store.getHealState(input.targetKey)?.status !== 'resolved') return
          // 兜底经验反哺：如果 SA助手本轮没有显式调用 memory_save，自动写入一条带工单来源的避坑记忆
          const savedMemory = res.toolsUsed.some(t => t.name === 'subsystem_action' && t.args?.action === 'memory_save' && t.ok)
          if (!savedMemory && this.deps.plugins && input.priorReason) {
            const healProjectId = this.deps.projects?.ticketProject?.(input.ticketId)?.id
            await this.deps.plugins.dispatchDirectorAction(
              'memory_save',
              {
                scope: healProjectId ? 'project' : 'ticket',
                kind: 'pitfall',
                projectId: healProjectId ?? null,
                ticketId: healProjectId ? null : input.ticketId,
                sourceTicketId: input.ticketId,
                effect: 'advisory',
                title: `自愈经验：${input.title.slice(0, 48)}`,
                content: `异常现象：${input.priorReason.slice(0, 220)}；解决过程：${(input.priorAction || res.reply).slice(0, 320)}（来源工单 ${input.ticketId}）`,
                tags: ['auto_heal'],
                pinned: false,
              },
              { sessionId: session.id, channel: session.channel, userId: session.userId, focusTicketId: input.ticketId },
            ).catch(() => undefined)
          }
          if (input.pushReply && res.reply && this.canDeliver(session.channel)) {
            await this.deliverTo(session.channel, session.userId, res.reply, undefined, this.createdActionsOf(res)).catch(err => {
              this.store.addUndelivered(session, res.reply)
              this.deps.onError?.(err)
            })
          }
          handled = true
        } catch (err) {
          this.deps.onError?.(err)
        }
      })
      this.userQueues.set(queueKey, task)
      void task.finally(() => {
        if (this.userQueues.get(queueKey) === task) this.userQueues.delete(queueKey)
      })
      await task
    }
    return handled
  }

  // --- 控制台查询与状态 ---

  listSessions(channel?: DirectorChannel): SessionListItem[] {
    return this.store.listSessions(channel)
  }

  getSessionContextUsage(sessionId: string): DirectorContextUsage | undefined {
    const session = this.store.getSession(sessionId)
    if (!session) return undefined
    const opts = this.deps.options.get()
    const resolved = this.resolveModel()
    const fallbackFound = resolved ? undefined : findModel(opts.models, opts.models.routing.worker)
    const budgetModel = resolved
      ? { contextWindow: resolved.contextWindow, maxTokens: resolved.maxTokens, maxPromptKb: resolved.maxPromptKb }
      : fallbackFound
        ? { contextWindow: fallbackFound.model.contextWindow, maxTokens: fallbackFound.model.maxTokens, maxPromptKb: fallbackFound.provider.maxPromptKb ?? 0 }
        : { contextWindow: 128_000, maxTokens: 4_096, maxPromptKb: 0 }
    const ctxBudget = computeDirectorContextBudget(budgetModel, opts.director)
    const pendingActions = this.store.listPendingActions(session.id, true)
    const pendingFollowups = this.store.listFollowups(session.id, true)
    const trustedOwnerForUsage = !session.userId.startsWith('group:') && session.userId !== 'anonymous'
    const projectIdForUsage = typeof session.preferences.projectId === 'string' && session.preferences.projectId
      ? session.preferences.projectId
      : (session.focusTicketId ? this.deps.projects?.ticketProject?.(session.focusTicketId)?.id : undefined)
    const pluginSections = this.deps.plugins?.collectDirectorPromptSections({
      channel: session.channel,
      userId: session.userId,
      ...(trustedOwnerForUsage ? { ownerKey: session.userId } : {}),
      trustedOwner: trustedOwnerForUsage,
      ...(projectIdForUsage ? { projectId: projectIdForUsage } : {}),
      ...(session.focusTicketId ? { ticketId: session.focusTicketId } : {}),
      focusTicketId: session.focusTicketId,
      recordUse: false,
    })
    const baseSystem = buildDirectorSystemPrompt({
      nowIso: this.doNow().toISOString(),
      channel: session.channel,
      session,
      pendingActions,
      pendingFollowups,
      extraPrompt: opts.director.extraPrompt,
      confirmHighRisk: opts.director.confirmHighRisk,
      systemAutonomy: opts.director.systemAutonomy,
      ...(pluginSections && pluginSections.length > 0 ? { pluginSections } : {}),
    })
    // 400 tokens 预留给动态 liveSnapshot 态势快照开销
    const compactDefsJson = JSON.stringify(this.tools.definitions({
      focusDomains: this.collectFocusDomains(session, '', []),
      compact: true,
    }))
    const systemTokens = estimateTextTokens(baseSystem) + estimateTextTokens(compactDefsJson) + 400
    const active = this.store.activeMessages(session.id, ctxBudget.maxHistoryMessages + 40)
    const historyTokenBudget = Math.max(2_048, ctxBudget.effectiveContextTokens - systemTokens)
    const fixedPromptBytes = utf8Bytes(baseSystem) + utf8Bytes(compactDefsJson) + 4_096
    const effectivePromptByteCeiling = resolveRuntimePromptByteCeiling(ctxBudget, opts.director)
    const runtimeByteBudget = Math.max(8_192, effectivePromptByteCeiling - fixedPromptBytes)
    const windowMsgs = buildConversationWindow(active, {
      maxItems: ctxBudget.maxHistoryMessages,
      maxTokens: historyTokenBudget,
      maxBytes: runtimeByteBudget,
      maxToolOutputChars: ctxBudget.toolOutputHistoryChars,
    })
    let historyTokens = 0
    let activeBytes = 0
    for (const m of windowMsgs) {
      historyTokens += estimateTextTokens(m.content)
        + ('toolCalls' in m && m.toolCalls ? estimateTextTokens(JSON.stringify(m.toolCalls)) : 0)
        + 16
      activeBytes += agentMessageBytes(m)
    }
    let lastPromptTokens: number | undefined
    for (let i = active.length - 1; i >= 0; i -= 1) {
      const m = active[i]!
      if (m.role === 'assistant' && typeof m.meta?.promptTokens === 'number' && m.meta.promptTokens > 0) {
        lastPromptTokens = m.meta.promptTokens
        break
      }
    }
    const usedTokens = systemTokens + historyTokens
    const usedPercent = Math.min(100, Number(((usedTokens / Math.max(1, ctxBudget.effectiveContextTokens)) * 100).toFixed(1)))
    return {
      usedTokens,
      historyTokens,
      systemTokens,
      ...(lastPromptTokens !== undefined ? { lastPromptTokens } : {}),
      effectiveContextTokens: ctxBudget.effectiveContextTokens,
      modelContextWindow: ctxBudget.modelContextWindow,
      compactTriggerTokens: ctxBudget.compactTriggerTokens,
      usedPercent,
      activeMessageCount: windowMsgs.length,
      activeBytes,
    }
  }

  getSessionDetail(sessionId: string, opts: { limit?: number; fullTools?: boolean } = {}): DirectorSessionDetail | undefined {
    const session = this.store.getSession(sessionId)
    if (!session) return undefined
    const limit = Math.max(10, Math.min(300, Math.floor(opts.limit ?? 80)))
    const rawMessages = this.store.recentMessages(sessionId, limit + 1)
    const hasMore = rawMessages.length > limit
    const sliced = hasMore ? rawMessages.slice(rawMessages.length - limit) : rawMessages
    const TOOL_DETAIL_PREVIEW_CHARS = 1_600
    const messages = opts.fullTools === true
      ? sliced
      : sliced.map(m => (m.role === 'tool' && m.content.length > TOOL_DETAIL_PREVIEW_CHARS
        ? { ...m, content: `${m.content.slice(0, TOOL_DETAIL_PREVIEW_CHARS)}\n…（已省略 ${m.content.length - TOOL_DETAIL_PREVIEW_CHARS} 字）` }
        : m))
    const contextUsage = this.getSessionContextUsage(sessionId)
    const activeTurn = this.activeTurns.get(sessionId)
    return {
      session,
      messages,
      pendingActions: this.store.listPendingActions(sessionId, false).map(redactPendingAction),
      followups: this.store.listFollowups(sessionId, false),
      busy: activeTurn !== undefined,
      ...(activeTurn ? { busySince: new Date(activeTurn.startedAt).toISOString() } : {}),
      ...(contextUsage ? { contextUsage } : {}),
      ...(hasMore ? { hasMore: true } : {}),
    }
  }

  /** 定期清理极端异常情况下超硬上限仍未释放的 SA助手会话锁，防止对话永久卡死。 */
  sweepStaleTurns(nowMs = Date.now()): number {
    let swept = 0
    for (const [sid, info] of [...this.activeTurns.entries()]) {
      if (nowMs - info.startedAt > info.capMs + 60_000) {
        this.activeTurns.delete(sid)
        this.notifyTurnStateChange()
        info.resolveDone()
        const ctl = this.activeControllers.get(sid)
        if (ctl) {
          this.activeControllers.delete(sid)
          ctl.abort(new Error('stale_turn_swept'))
        }
        this.flushDeferredEvents(sid)
        this.endTurnStream(sid, info.token, {
          type: 'error',
          message: '当前轮次超出最长运行上限，已自动回收释放会话',
        })
        swept += 1
        this.logEvent('director.stale_turn_swept', 'warn', `检测到 SA助手会话 ${sid} 超出硬上限未释放，已自动回收锁状态`, {
          sessionId: sid,
          elapsedMs: nowMs - info.startedAt,
        })
      }
    }
    return swept
  }

  /** 为活跃进行中轮次初始化有界内存事件缓冲。 */
  private beginTurnStream(sessionId: string, turnToken: number): void {
    const prev = this.turnStreams.get(sessionId)
    if (prev?.cleanupTimer) clearTimeout(prev.cleanupTimer)
    this.turnStreams.set(sessionId, {
      turnToken,
      active: true,
      events: [],
      listeners: prev?.listeners ? new Set(prev.listeners) : new Set(),
    })
  }

  /** 向活跃流缓冲追加进度事件（严格有界 ≤ 200 条）并实时推送给所有活跃订阅者。 */
  private pushTurnStreamEvent(sessionId: string, turnToken: number, ev: DirectorProgressEvent): void {
    const state = this.turnStreams.get(sessionId)
    if (!state || !state.active || state.turnToken !== turnToken) return
    this.appendBoundedEvent(state.events, ev)
    for (const listener of [...state.listeners]) {
      try {
        listener(ev)
      } catch {
        state.listeners.delete(listener)
      }
    }
  }

  /** 结束当前轮次流式缓冲：向订阅者发送终态事件，保留缓冲快照 30 秒后自动释放 GC。 */
  private endTurnStream(sessionId: string, turnToken: number, terminalEvent?: DirectorProgressEvent): void {
    const state = this.turnStreams.get(sessionId)
    if (!state || state.turnToken !== turnToken) return
    if (state.cleanupTimer) {
      clearTimeout(state.cleanupTimer)
      state.cleanupTimer = undefined
    }
    if (state.active) {
      state.active = false
      if (terminalEvent) {
        this.appendBoundedEvent(state.events, terminalEvent)
        for (const listener of [...state.listeners]) {
          try {
            listener(terminalEvent)
          } catch {
            // 忽略已断开订阅者
          }
        }
      }
      state.listeners.clear()
    }
    state.cleanupTimer = setTimeout(() => {
      if (this.turnStreams.get(sessionId) === state) {
        this.turnStreams.delete(sessionId)
      }
    }, TURN_STREAM_TTL_MS)
    state.cleanupTimer.unref?.()
  }

  private appendBoundedEvent(events: DirectorProgressEvent[], ev: DirectorProgressEvent): void {
    if (ev.type === 'text_delta' || ev.type === 'thought_delta') {
      const last = events[events.length - 1]
      if (last && last.type === ev.type && last.step === ev.step && events.length >= MAX_TURN_STREAM_EVENTS - 10) {
        last.delta += ev.delta
        return
      }
    }
    events.push(ev)
    if (events.length <= MAX_TURN_STREAM_EVENTS) return
    // 优先合并相邻同类型增量分片，仍超出上限则保留首条 start 并丢弃最旧非 start 事件
    for (let i = 1; i < events.length; i += 1) {
      const a = events[i - 1]!
      const b = events[i]!
      if ((a.type === 'text_delta' || a.type === 'thought_delta') && a.type === b.type && a.step === b.step) {
        a.delta += b.delta
        events.splice(i, 1)
        if (events.length <= MAX_TURN_STREAM_EVENTS) return
        i -= 1
      }
    }
    while (events.length > MAX_TURN_STREAM_EVENTS) {
      if (events[0]?.type === 'start' && events.length > 1) {
        events.splice(1, 1)
      } else {
        events.shift()
      }
    }
  }

  /**
   * 订阅指定会话的实时流（供 `GET /api/director/sessions/:id/stream` 断线重连使用）：
   * - 若当前有活跃轮次，先重放当前累积快照再订阅实时增量直至结束；
   * - 若当前空闲，立即发送 `{ type: 'done', result: { ok: true, sessionId, idle: true } }` 并返回 `active: false`。
   */
  subscribeSessionStream(
    sessionId: string,
    onEvent: (ev: DirectorProgressEvent) => void,
  ): { active: boolean; unsubscribe: () => void } {
    const state = this.turnStreams.get(sessionId)
    if (!state || !state.active) {
      onEvent({ type: 'done', result: { ok: true, sessionId, idle: true } })
      return { active: false, unsubscribe: () => {} }
    }
    const snapshot = state.events.map(ev => ({ ...ev }))
    for (const ev of snapshot) {
      onEvent(ev)
    }
    if (!state.active) {
      return { active: false, unsubscribe: () => {} }
    }
    state.listeners.add(onEvent)
    return {
      active: true,
      unsubscribe: () => {
        state.listeners.delete(onEvent)
      },
    }
  }

  /** 主动中止指定会话当前正在进行的推理轮次（同时取消待执行的自动续跑）。 */
  abortSession(sessionId: string): boolean {
    const pendingResume = this.cancelTurnWake(sessionId)
    const ctl = this.activeControllers.get(sessionId)
    if (!ctl) return pendingResume
    this.activeControllers.delete(sessionId)
    ctl.abort(new Error('user_abort'))
    this.logEvent('director.turn_aborted', 'info', `已主动中止 SA助手会话 ${sessionId} 当前进行中的推理`, { sessionId })
    return true
  }

  /** 新消息抢占：取消挂起续跑、立即中止当前旧轮次并短暂等待其闭合历史工具对。 */
  private async preemptSession(sessionId: string, maxWaitMs = 2500): Promise<void> {
    this.cancelTurnWake(sessionId)
    const active = this.activeTurns.get(sessionId)
    const ctl = this.activeControllers.get(sessionId)
    if (ctl && !ctl.signal.aborted) {
      this.activeControllers.delete(sessionId)
      ctl.abort(new Error('preempted'))
    }
    if (active) {
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          active.done,
          new Promise<void>(resolve => {
            timer = setTimeout(resolve, maxWaitMs)
            timer.unref?.()
          }),
        ])
      } finally {
        if (timer) clearTimeout(timer)
      }
    }
  }

  /** 为单个 SA助手会话临时指定模型（格式 `provider/model`，传 `null` 恢复跟随全局设置）。 */
  setSessionModelOverride(sessionId: string, modelRef: string | null): { ok: true; session: DirectorSession } | { ok: false; error: string } {
    const existing = this.store.getSession(sessionId)
    if (!existing) return { ok: false, error: '未找到指定会话' }
    if (modelRef !== null && modelRef.trim() !== '') {
      const parsed = parseRef(modelRef.trim())
      if (!parsed) return { ok: false, error: '模型格式应为 provider/model' }
      const found = findModel(this.deps.options.get().models, parsed, { enabledOnly: true })
      if (!found) return { ok: false, error: `模型 ${modelRef} 未启用或不存在` }
      const updated = this.store.setSessionModelOverride(sessionId, formatRef(parsed))!
      this.logEvent('director.session_model_changed', 'info', `会话 ${sessionId} 临时切换模型为 ${formatRef(parsed)}`, { sessionId, model: formatRef(parsed) })
      return { ok: true, session: updated }
    }
    const updated = this.store.setSessionModelOverride(sessionId, null)!
    this.logEvent('director.session_model_changed', 'info', `会话 ${sessionId} 已恢复使用全局默认 SA助手模型`, { sessionId, model: null })
    return { ok: true, session: updated }
  }

  /** 更新会话标题、模型覆盖、默认思考等级或默认执行权限（供 `PATCH /api/director/sessions/:id` 调用）。 */
  patchSession(
    sessionId: string,
    patch: { title?: string; model?: string | null; thinkingLevel?: ThinkingLevel | null; permissionMode?: RunnerPermissionMode | null },
  ): { ok: true; session: DirectorSession } | { ok: false; error: string; notFound?: boolean } {
    const existing = this.store.getSession(sessionId)
    if (!existing) return { ok: false, error: '未找到指定会话', notFound: true }
    if (patch.model !== undefined) {
      const modelRes = this.setSessionModelOverride(sessionId, patch.model)
      if (!modelRes.ok) return modelRes
    }
    if (patch.thinkingLevel !== undefined) {
      this.store.setSessionThinkingLevel(sessionId, patch.thinkingLevel)
      this.logEvent('director.session_thinking_changed', 'info', patch.thinkingLevel
        ? `会话 ${sessionId} 默认思考等级切换为 ${patch.thinkingLevel}`
        : `会话 ${sessionId} 已清除默认思考等级`, { sessionId, thinkingLevel: patch.thinkingLevel })
    }
    if (patch.permissionMode !== undefined) {
      this.store.setSessionPermissionMode(sessionId, patch.permissionMode)
      this.logEvent('director.session_permission_changed', 'info', patch.permissionMode
        ? `会话 ${sessionId} 默认执行权限切换为 ${patch.permissionMode}`
        : `会话 ${sessionId} 已清除默认执行权限`, { sessionId, permissionMode: patch.permissionMode })
    }
    if (patch.title !== undefined) {
      const cleanTitle = patch.title.trim()
      if (!cleanTitle) return { ok: false, error: '会话标题不能为空' }
      this.store.updateSession(sessionId, { title: cleanTitle })
    }
    return { ok: true, session: this.store.getSession(sessionId)! }
  }

  /** 按关键字检索所有 SA助手会话的历史消息。 */
  searchMessages(query: string, limit = 20) {
    return this.store.searchMessages(query, limit)
  }

  resetSession(sessionId: string): boolean {
    if (!this.store.getSession(sessionId)) return false
    this.abortSession(sessionId)
    this.store.resetSession(sessionId, true)
    return true
  }

  deleteSession(sessionId: string): boolean {
    const res = this.deleteSessions([sessionId])
    return res.deleted > 0
  }

  deleteSessions(sessionIds: readonly string[]): { deleted: number; ids: string[] } {
    for (const sid of sessionIds) this.abortSession(sid)
    const ids = this.store.deleteSessions(sessionIds)
    if (ids.length > 0) {
      this.logEvent('director.sessions_deleted', 'info', `已删除 ${ids.length} 个 SA助手对话会话`, { ids })
    }
    return { deleted: ids.length, ids }
  }

  deleteMessages(sessionId: string, messageIds: readonly number[]): { ok: boolean; deleted: number } {
    if (!this.store.getSession(sessionId)) return { ok: false, deleted: 0 }
    const deleted = this.store.deleteMessages(sessionId, messageIds)
    if (deleted > 0) {
      this.logEvent('director.messages_deleted', 'info', `已从会话 ${sessionId} 删除 ${deleted} 条对话记录`, { sessionId, deleted })
    }
    return { ok: true, deleted }
  }

  listApprovalGrants(ownerKey?: string): ApprovalGrantRecord[] {
    return this.approvalGrants.list(ownerKey ? { ownerKey } : undefined)
  }

  revokeApprovalGrant(id: string): boolean {
    const ok = this.approvalGrants.revoke(id)
    if (ok) {
      this.logEvent('director.grant_revoked', 'info', `已撤销记住的授权规则 #${id}`, { grantId: id })
    }
    return ok
  }

  listPendingActions(sessionId?: string, onlyPending = false): PendingAction[] {
    return this.store.listPendingActions(sessionId, onlyPending).map(redactPendingAction)
  }

  status(): DirectorStatus {
    const opts = this.deps.options.get()
    const resolved = this.resolveModel()
    const fallbackFound = resolved ? undefined : findModel(opts.models, opts.models.routing.worker)
    const budgetModel = resolved
      ? { contextWindow: resolved.contextWindow, maxTokens: resolved.maxTokens, maxPromptKb: resolved.maxPromptKb }
      : fallbackFound
        ? { contextWindow: fallbackFound.model.contextWindow, maxTokens: fallbackFound.model.maxTokens, maxPromptKb: fallbackFound.provider.maxPromptKb ?? 0 }
        : { contextWindow: 128_000, maxTokens: 4_096, maxPromptKb: 0 }
    const ctxBudget = computeDirectorContextBudget(budgetModel, opts.director)
    if (this.deps.plugins && !this.deps.plugins.getLastPromptStats()) {
      try {
        this.deps.plugins.collectDirectorPromptSectionsWithStats({
          channel: 'web',
          userId: 'status',
          recordUse: false,
        })
      } catch { /* ignore */ }
    }
    const pluginStats = this.deps.plugins?.getLastPromptStats()
    const memStats = getMemoryPluginStats(this.deps.plugins?.get('memory-skills'))
    const memoryContextStats: MemoryContextStats = {
      pinnedInjected: memStats?.pinnedInjected ?? 0,
      recalledInjected: memStats?.recalledInjected ?? 0,
      skillsIndexed: memStats?.skillsIndexed ?? 0,
      skillsLoadedFull: memStats?.skillsLoadedFull ?? 0,
      totalPluginChars: pluginStats?.totalPluginChars ?? 0,
      budgetChars: pluginStats?.budgetChars ?? TOTAL_PLUGIN_SECTIONS_MAX_CHARS,
      compactedCount: memStats?.compactedCount ?? 0,
    }
    return {
      enabled: opts.director.enabled,
      model: resolved?.ref ?? formatRef(opts.models.routing.worker),
      modelContextWindow: ctxBudget.modelContextWindow,
      contextWindowPercent: ctxBudget.contextWindowPercent,
      effectiveContextTokens: ctxBudget.effectiveContextTokens,
      effectiveOutputTokens: ctxBudget.effectiveOutputTokens,
      ...(ctxBudget.maxPromptBytes > 0 ? { maxPromptKb: Math.round(ctxBudget.maxPromptBytes / 1024) } : {}),
      notifyScope: opts.director.notifyScope,
      confirmHighRisk: opts.director.confirmHighRisk,
      sessions: this.store.listSessions().length,
      pendingActions: this.store.listPendingActions(undefined, true).length,
      pendingFollowups: this.store.listFollowups(undefined, true).length,
      todayUsd: this.directorTodayUsd(),
      dailyUsd: opts.director.dailyUsd,
      memoryContextStats,
    }
  }

  /** 触发一次记忆库轻量 Compaction（当活跃记忆超过阈值或服务启动时自动整理去重）。 */
  private maybeCompactMemoriesIfNeeded(onStartup: boolean): number {
    const memPlugin = this.deps.plugins?.get('memory-skills')
    if (!memPlugin) return 0
    const nowMs = this.doNow().getTime()
    if (!onStartup && nowMs - this.lastMemoryCompactAt < 5 * 60_000) return 0
    const stats = getMemoryPluginStats(memPlugin)
    if (!stats || stats.activeMemories <= 120) return 0
    this.lastMemoryCompactAt = nowMs
    const res = compactMemoryPlugin(memPlugin, { maxActiveMemories: 120, maxPinned: 12, staleDays: 30 })
    if (res && res.compactedCount > 0) {
      this.logEvent('director.memory_compacted', 'info', `已自动整理长期记忆 ${res.compactedCount} 条（合并 ${res.mergedCount} / 归档 ${res.archivedCount} / 降级置顶 ${res.unpinnedCount}）`, {
        ...res,
      })
    }
    return res?.compactedCount ?? 0
  }

  /** 轻量调用当前 SA助手模型总结一段文本（供主动汇报桥接复用）。 */
  async summarizeForWechat(system: string, user: string, sessionId = 'director-summary'): Promise<string | undefined> {
    if (!this.checkBudget().ok) return undefined
    const resolved = this.resolveModel()
    if (!resolved) return undefined
    const maxRetries = Math.max(0, Math.min(20, this.deps.options.get().director.maxRetries ?? 5))
    const timeoutMs = Math.min(90_000, 20_000 + maxRetries * 5_000)
    const res = await this.doCallPlain(resolved.target, {
      model: resolved.model,
      system,
      user,
      maxTokens: 600,
    }, { timeoutMs, sessionId, maxRetries })
    this.recordUsage(resolved.provider, resolved.model, res.status ?? 0, res.usage, res.latencyMs, {
      estimatedInputTokens: estimateTextTokens(system) + estimateTextTokens(user),
      usageKnown: Boolean(res.usage),
    })
    return res.ok && res.text.trim() ? this.deps.redact(res.text.trim()) : undefined
  }

  // --- 内部辅助 ---

  private formatQuickStatus(sessionId: string): string {
    const ov = this.deps.host.overview()
    const today = this.deps.ledger.dayTotals()
    const budget = this.deps.options.get().budget
    const pendingReqs = this.deps.host.secretRequests().filter(r => r.status === 'pending').length
    const pendingActs = this.store.listPendingActions(sessionId, true)
    const ctxUsage = this.getSessionContextUsage(sessionId)
    const lines = [
      `📊 SuperAgent 平台实时状态`,
      `• SA助手对话：${this.activeTurns.has(sessionId) ? '⏳ 正在处理中（发 /停止 可立即中断）' : '✅ 空闲就绪'}`,
      `• 接单状态：${ov.paused ? '⏸ 已暂停' : '✅ 正常接单'}｜工位 ${ov.slots.used}/${ov.slots.max}`,
      `• 工单概况：运行中 ${ov.tickets.running}｜等你回答 ${ov.tickets.needsPerson}｜开放共 ${ov.tickets.open}｜今日结束 ${ov.tickets.endedToday}`,
      `• 今日花费：$${today.usd.toFixed(4)}${budget.enabled && budget.dailyUsd > 0 ? ` / $${budget.dailyUsd}` : ''}（${today.calls} 次调用）`,
      `• 主机资源：负载 ${ov.host.load1.toFixed(2)}/${ov.host.cpuCount}C｜内存 ${ov.host.memUsedPct}%｜磁盘剩余 ${ov.host.diskFreeGb.toFixed(1)} GB`,
      ...(ctxUsage ? [`• 当前上下文：已用 ${(ctxUsage.usedTokens / 1000).toFixed(1)}k / ${Math.round(ctxUsage.effectiveContextTokens / 1000)}k tokens（${ctxUsage.usedPercent}%，${ctxUsage.activeMessageCount} 条活跃消息${ctxUsage.lastPromptTokens ? ` · 上轮实测 ${(ctxUsage.lastPromptTokens / 1000).toFixed(1)}k` : ''}）`] : []),
    ]
    if (ov.runningSteps && ov.runningSteps.length > 0) {
      lines.push('', '🔧 正在执行：')
      for (const s of ov.runningSteps.slice(0, 4)) {
        lines.push(`• ${s.id}：${safeSummary(s.summary || s.tool || s.kind, 60)}`)
      }
    }
    if (ov.attentionTickets.length > 0) {
      lines.push('', '⚠️ 等待你处理：')
      for (const t of ov.attentionTickets.slice(0, 5)) {
        lines.push(`• [${t.kind}] ${t.title} (${t.id})`)
      }
    }
    if (pendingReqs > 0) lines.push('', `🔑 有 ${pendingReqs} 条待审批密钥请求`)
    if (pendingActs.length > 0) {
      lines.push('', `🛡️ 待确认高危操作：${pendingActs.map(a => `#${a.id}`).join('、')}（回复 /确认 执行）`)
    }
    return lines.join('\n')
  }

  private async formatQuickPlans(): Promise<string> {
    try {
      const res = await this.deps.plugins?.dispatchDirectorQuery(
        'missions_list',
        { limit: 8 },
        { sessionId: 'quick-plans', channel: 'web', userId: 'quick' },
      )
      if (!res || !res.matched) return '🗺️ 当前未启用 DAG 任务计划插件。'
      const items = ((res.result as { items?: { id: string; title: string; status: string; planVersion: number; nodes: { key: string; title: string; status: string }[] }[] })?.items) ?? []
      if (items.length === 0) return '🗺️ 当前暂无多步骤 DAG 任务计划。直接把复杂需求发给我，我会自动拆解并排期执行。'
      const lines = ['🗺️ DAG 任务计划速览（最近 8 条）']
      for (const m of items.slice(0, 8)) {
        const done = m.nodes.filter(n => n.status === 'completed' || n.status === 'skipped').length
        const waiting = m.nodes.filter(n => n.status === 'waiting_approval')
        lines.push(`• [${m.status}] ${m.title}（${m.id} · v${m.planVersion} · ${done}/${m.nodes.length}）`)
        for (const w of waiting) lines.push(`  ⏳ 待人工批准：${w.title} (${w.key})`)
      }
      return lines.join('\n')
    } catch {
      return '🗺️ 读取任务计划失败，请稍后再试。'
    }
  }

  private formatQuickHelp(): string {
    return [
      '🧭 SA助手快捷口令（0 Token 秒回）',
      '• `/状态` — 查看工位、进行中任务、今日花费与主机资源',
      '• `/计划` — 查看多步骤 DAG 任务计划与待人工批准卡点',
      '• `/停止` — 立即中断当前卡住或进行中的 SA助手推理',
      '• `/压缩` — 立即把较早对话压缩为摘要并瘦身当前上下文',
      '• `/新对话` — 清空短期上下文重新开始（保留审计日志）',
      '• `/确认 [短码]` / `/取消 [短码]` — 批准或放弃待确认高危操作',
      '• `/直通 <任务内容>` — 跳过 SA助手直接建单派发',
      '• `/SA` 或 `/助手`（兼容 `/总控`）— 唤醒 SA助手或查看本帮助',
      '',
      '💡 日常直接用自然语言交代即可：',
      '• 代码改造（自动推荐 `worktree` 隔离分支审 Diff 合并）',
      '• 复杂多步任务（自动拆解并行 DAG 并设人工审批）',
      '• 周期定时与口径修订（自动同步任务约定与长期记忆）',
      '• 确定性数据核对（自动派发 0 Token 注册脚本）',
    ].join('\n')
  }

  /** 收集当前会话激活过的专项领域与按需能力发现参数（供渐进式工具裁剪与下一轮解锁使用）。 */
  private collectFocusDomains(
    session: DirectorSession,
    text: string,
    toolsUsed: readonly DirectorToolAudit[],
    includeRecent = true,
  ): string[] {
    const hints: string[] = [text]
    for (const t of toolsUsed) {
      hints.push(t.name)
      if (typeof t.args?.action === 'string' && t.args.action) hints.push(t.args.action)
      if (typeof t.args?.domain === 'string' && t.args.domain) hints.push(t.args.domain)
      if (typeof t.args?.keyword === 'string' && t.args.keyword) hints.push(t.args.keyword)
      if (typeof t.args?.params_json === 'string' && t.args.params_json) hints.push(t.args.params_json.slice(0, 300))
    }
    if (!includeRecent) return hints
    try {
      const recent = this.store.activeMessages(session.id, 4)
      for (const m of recent) hints.push(m.content.slice(0, 200))
    } catch { /* ignore */ }
    return hints
  }

  /** 低开销并发采集实时平台态势快照注入系统提示词，避免首轮盲查显著提速；绑定项目时自动裁剪无关项目噪声。 */
  private async buildLiveSnapshot(opts?: { projectId?: string; focusTicketId?: string }): Promise<string> {
    const lines: string[] = []
    const scopedProjectId = opts?.projectId?.trim() || undefined
    const isTicketInOtherProject = (ticketId: string): boolean => {
      if (!scopedProjectId) return false
      if (opts?.focusTicketId && ticketId === opts.focusTicketId) return false
      const tp = this.deps.projects?.ticketProject?.(ticketId)
      return Boolean(tp && tp.id !== scopedProjectId)
    }
    const missionsPromise = this.deps.plugins?.dispatchDirectorQuery(
      'missions_list',
      { limit: 5 },
      { sessionId: 'snapshot', channel: 'web', userId: 'snapshot' },
    ).catch(() => undefined)

    try {
      const ov = this.deps.host.overview()
      const engines = this.deps.runners?.list().map(r => `${r.id}(${r.available ? '可用' : '不可用'})`).join(' / ')
      lines.push(`- 槽位：${ov.slots.used}/${ov.slots.max}｜接单：${ov.paused ? '已暂停' : '正常'}｜开放工单 ${ov.tickets.open}（运行中 ${ov.tickets.running}，等你回答 ${ov.tickets.needsPerson}）`)
      if (engines) lines.push(`- 执行引擎：${engines}`)
      const visibleAttention = ov.attentionTickets.filter(t => !isTicketInOtherProject(t.id))
      if (visibleAttention.length > 0) {
        lines.push(`- 待处理工单：${visibleAttention.slice(0, 5).map(t => `${t.id}(${t.kind}: ${t.title.slice(0, 28)})`).join('；')}`)
      }
    } catch { /* mock host */ }

    try {
      const open = this.deps.host.listTickets({ status: 'open', limit: 6, offset: 0 })
      const visibleOpen = open.items.filter(t => !isTicketInOtherProject(t.id))
      if (visibleOpen.length > 0) {
        lines.push(`- 当前开放工单：${visibleOpen.map(t => {
          const st = typeof t.stage === 'string'
            ? t.stage
            : (t.stage && 'action' in t.stage && t.stage.action ? `${t.stage.stage}:${t.stage.action}` : t.stage?.stage) || 'running'
          const runnerId = this.deps.multiRunner?.getRunnerMeta(t.id)?.runnerId ?? 'pi'
          return `${t.id}[${runnerId}]「${t.title.slice(0, 26)}」[${st}]`
        }).join('；')}`)
      }
    } catch { /* mock host */ }

    try {
      const allReadyProjs = this.deps.projects?.list?.().filter(p => p.status === 'ready') ?? []
      const projs = (scopedProjectId
        ? allReadyProjs.filter(p => p.id === scopedProjectId)
        : allReadyProjs
      ).slice(0, 10)
      if (projs.length > 0) {
        lines.push(`- 就绪项目库：${projs.map(p => `${p.name}(${p.id})`).join('、')}`)
      }
    } catch { /* ignore */ }

    try {
      const mRes = await missionsPromise
      if (mRes?.matched) {
        const items = ((mRes.result as { items?: { id: string; title: string; status: string; planVersion: number; nodes: { key: string; status: string }[] }[] })?.items ?? [])
          .filter(m => m.status === 'running' || m.status === 'draft' || m.status === 'paused')
        if (items.length > 0) {
          lines.push(`- 活跃 DAG 计划：${items.map(m => {
            const wait = m.nodes.filter(n => n.status === 'waiting_approval').map(n => n.key)
            return `${m.id}「${m.title.slice(0, 24)}」[v${m.planVersion}/${m.status}${wait.length ? ` 待批:${wait.join(',')}` : ''}]`
          }).join('；')}`)
        }
      }
    } catch { /* ignore */ }

    return lines.join('\n')
  }

  private resolveModel(session?: DirectorSession): {
    provider: string
    model: string
    ref: string
    contextWindow: number
    maxTokens: number
    maxPromptKb: number
    thinkingLevelMap?: Record<string, string | null>
    target: ModelTarget
  } | undefined {
    const opts = this.deps.options.get()
    const overrideRaw = typeof session?.preferences?.modelOverride === 'string' ? session.preferences.modelOverride.trim() : ''
    const overrideRef = overrideRaw ? parseRef(overrideRaw) : undefined
    const preferred: ModelRef = overrideRef ?? opts.director.model ?? opts.models.routing.worker
    const found = findModel(opts.models, preferred, { enabledOnly: true })
      ?? (opts.director.model ? findModel(opts.models, opts.director.model, { enabledOnly: true }) : undefined)
      ?? findModel(opts.models, opts.models.routing.worker, { enabledOnly: true })
    if (!found) return undefined
    const { provider, model } = found
    const primary = {
      provider: provider.id,
      model: model.id,
      ref: formatRef({ provider: provider.id, model: model.id }),
      contextWindow: model.contextWindow,
      maxTokens: model.maxTokens,
      maxPromptKb: provider.maxPromptKb ?? 0,
      ...(model.thinkingLevelMap ? { thinkingLevelMap: model.thinkingLevelMap } : {}),
      target: {
        api: provider.api,
        baseUrl: provider.baseUrl,
        apiKey: provider.apiKey,
        ...(provider.sessionHeader ? { sessionHeader: provider.sessionHeader } : {}),
      },
    }
    // 若首选模型当前处于熔断期（且非用户显式手动覆盖），优先直接路由到健康的备选模型
    if (!overrideRef && this.deps.health && !this.deps.health.isAvailable(primary.ref)) {
      const healthy = this.resolveFallbackModel(new Set([primary.ref]), true)
      if (healthy) return healthy
    }
    return primary
  }

  /** 主 SA助手模型上游故障或熔断时，优先跨服务商挑选健康可用模型兜底重试，规避单点网关故障；若无其他服务商则回落同服务商其他模型。 */
  private resolveFallbackModel(
    exclude: string | ReadonlySet<string>,
    requireHealthyOnly = false,
  ): {
    provider: string
    model: string
    ref: string
    contextWindow: number
    maxTokens: number
    maxPromptKb: number
    thinkingLevelMap?: Record<string, string | null>
    target: ModelTarget
  } | undefined {
    const opts = this.deps.options.get()
    const excluded = typeof exclude === 'string' ? new Set([exclude]) : exclude
    const firstExcluded = [...excluded][0]
    const excludeProvider = firstExcluded ? parseRef(firstExcluded)?.provider : undefined
    const toTarget = (
      provider: (typeof opts.models.providers)[number],
      model: (typeof opts.models.providers)[number]['models'][number],
      ref: string,
    ) => ({
      provider: provider.id,
      model: model.id,
      ref,
      contextWindow: model.contextWindow,
      maxTokens: model.maxTokens,
      maxPromptKb: provider.maxPromptKb ?? 0,
      ...(model.thinkingLevelMap ? { thinkingLevelMap: model.thinkingLevelMap } : {}),
      target: {
        api: provider.api,
        baseUrl: provider.baseUrl,
        apiKey: provider.apiKey,
        ...(provider.sessionHeader ? { sessionHeader: provider.sessionHeader } : {}),
      },
    })

    const isHealthy = (ref: string): boolean => !this.deps.health || this.deps.health.isAvailable(ref)

    const pick = (requireDiffProvider: boolean, requireHealthy: boolean) => {
      const workerRef = formatRef(opts.models.routing.worker)
      if (
        !excluded.has(workerRef)
        && !isNonChatModelId(opts.models.routing.worker.model)
        && (!requireDiffProvider || opts.models.routing.worker.provider !== excludeProvider)
        && (!requireHealthy || isHealthy(workerRef))
      ) {
        const w = findModel(opts.models, opts.models.routing.worker, { enabledOnly: true })
        if (w) return toTarget(w.provider, w.model, workerRef)
      }
      for (const provider of opts.models.providers) {
        if (!provider.enabled) continue
        if (requireDiffProvider && provider.id === excludeProvider) continue
        for (const model of provider.models) {
          if (isNonChatModelId(model.id)) continue
          const ref = formatRef({ provider: provider.id, model: model.id })
          if (excluded.has(ref)) continue
          if (requireHealthy && !isHealthy(ref)) continue
          return toTarget(provider, model, ref)
        }
      }
      return undefined
    }

    if (requireHealthyOnly) {
      return pick(true, true) ?? pick(false, true)
    }
    return pick(true, true) ?? pick(false, true) ?? pick(true, false) ?? pick(false, false)
  }

  private directorTodayUsd(): number {
    const todayPrefix = this.doNow().toISOString().slice(0, 10)
    const calls = this.deps.ledger.calls({ ticketId: '', limit: 500 })
    let sum = 0
    for (const c of calls) {
      if (c.agent === 'director' && c.at.startsWith(todayPrefix)) sum += c.costUsd
    }
    return Number(sum.toFixed(6))
  }

  private checkBudget(): { ok: true } | { ok: false; reason: string } {
    const opts = this.deps.options.get()
    if (opts.budget.enabled && opts.budget.dailyUsd > 0) {
      const globalToday = this.deps.ledger.dayUsd()
      if (globalToday >= opts.budget.dailyUsd) {
        return { ok: false, reason: `今日全局花费已达 $${globalToday.toFixed(4)}（上限 $${opts.budget.dailyUsd}），SA助手模型已暂停调用` }
      }
    }
    if (opts.director.dailyUsd > 0) {
      const dirToday = this.directorTodayUsd()
      if (dirToday >= opts.director.dailyUsd) {
        return { ok: false, reason: `SA助手今日花费已达 $${dirToday.toFixed(4)}（上限 $${opts.director.dailyUsd}）` }
      }
    }
    return { ok: true }
  }

  private recordUsage(
    providerId: string,
    modelId: string,
    status: number,
    usage: Usage | undefined,
    latencyMs: number,
    extra?: { estimatedInputTokens?: number; usageKnown?: boolean },
  ): void {
    try {
      const found = findModel(this.deps.options.get().models, { provider: providerId, model: modelId })
      const cost = usage && found?.model.price ? costOf(found.model.price, usage) : 0
      this.deps.ledger.record({
        at: this.doNow().toISOString(),
        ticketId: '',
        agent: 'director',
        provider: providerId,
        model: modelId,
        status,
        promptHit: usage?.prompt_cache_hit_tokens ?? 0,
        promptMiss: usage?.prompt_cache_miss_tokens ?? 0,
        completion: usage?.completion_tokens ?? 0,
        ...(extra?.estimatedInputTokens !== undefined ? { estimatedInputTokens: extra.estimatedInputTokens } : {}),
        ...(extra?.usageKnown !== undefined ? { usageKnown: extra.usageKnown } : {}),
        costUsd: cost,
        latencyMs,
      })
    } catch (error) {
      this.deps.onError?.(error)
    }
  }

  /** 手动或强制执行一次会话滚动摘要压缩，将较早活跃消息归档并保留精简上下文。 */
  async compactSession(
    sessionId: string,
    opts: { force?: boolean; keepTailMessages?: number } = {},
  ): Promise<{ ok: boolean; archived: number; remaining: number; message: string }> {
    const curSession = this.store.getSession(sessionId)
    if (!curSession) return { ok: false, archived: 0, remaining: 0, message: '找不到指定会话。' }
    if (this.activeTurns.has(sessionId)) {
      return { ok: false, archived: 0, remaining: 0, message: '当前会话正在推理中，请先等待完成或发送 `/停止` 后再压缩。' }
    }
    if (this.compacting.has(sessionId)) {
      return { ok: false, archived: 0, remaining: 0, message: '当前会话正在压缩整理中，请稍候几秒再试。' }
    }
    const allOpts = this.deps.options.get()
    const resolved = this.resolveModel(curSession)
    const budgetModel = resolved
      ? { contextWindow: resolved.contextWindow, maxTokens: resolved.maxTokens, maxPromptKb: resolved.maxPromptKb }
      : { contextWindow: 128_000, maxTokens: 4_096, maxPromptKb: 0 }
    const ctxBudget = computeDirectorContextBudget(budgetModel, allOpts.director)
    const active = this.store.activeMessages(sessionId, Math.max(ctxBudget.maxHistoryMessages + 80, 600))
    const keepTail = Math.max(2, Math.min(24, opts.keepTailMessages ?? (opts.force ? 6 : COMPACT_KEEP_TAIL)))
    const cutIndex = findSafeCompactCutIndex(active, keepTail, opts.force ? 1 : 4)
    if (cutIndex < 1) {
      return {
        ok: true,
        archived: 0,
        remaining: active.length,
        message: `当前活跃上下文仅 ${active.length} 条消息，已经足够精简，无需压缩。`,
      }
    }

    this.compacting.add(sessionId)
    try {
      const toArchive = active.slice(0, cutIndex)
      const outcome = await this.summarizeAndArchive(sessionId, curSession, toArchive, resolved, ctxBudget)
      const remaining = this.store.activeMessages(sessionId, 600).length
      const archived = outcome.archivedCount
      this.logEvent('director.session_compacted', 'info', `已压缩会话 ${sessionId}：归档 ${archived} 条，保留 ${remaining} 条活跃消息`, {
        sessionId,
        archived,
        remaining,
        summaryUpdated: outcome.summarySaved,
        manual: opts.force === true,
      })
      if (!outcome.summarySaved && archived === 0) {
        return {
          ok: false,
          archived: 0,
          remaining,
          message: '摘要生成未完成，为保护未覆盖的有效消息与任务约束，本次未归档任何活跃消息。',
        }
      }
      return {
        ok: true,
        archived,
        remaining,
        message: `✅ 上下文压缩完成：已归档 ${archived} 条早期已完整覆盖消息${outcome.summarySaved ? '并更新长期摘要' : ''}，当前保留 ${remaining} 条活跃消息。`,
      }
    } finally {
      this.compacting.delete(sessionId)
    }
  }

  private async summarizeAndArchive(
    sessionId: string,
    curSession: DirectorSession,
    toArchive: readonly DirectorMessage[],
    resolved: ReturnType<DirectorService['resolveModel']>,
    ctxBudget: DirectorContextBudget,
  ): Promise<{ summarySaved: boolean; archivedCount: number }> {
    if (toArchive.length === 0) return { summarySaved: false, archivedCount: 0 }
    const opts = this.deps.options.get()
    const maxArchiveChars = ctxBudget.maxPromptBytes > 0
      ? Math.min(24_000, Math.max(4_000, Math.floor(ctxBudget.maxPromptBytes * 0.28)))
      : 24_000
    const maxArchiveBytes = ctxBudget.maxPromptBytes > 0
      ? Math.max(4_096, Math.floor(ctxBudget.maxPromptBytes * 0.55) - utf8Bytes(curSession.summary || '') - 4_096)
      : 120_000

    const SEGMENT_CHARS = 1_200
    const lastBatch = this.store.latestCompactionBatch(sessionId)
    const sessionProjectId = typeof curSession.preferences.projectId === 'string' && curSession.preferences.projectId
      ? curSession.preferences.projectId
      : null
    const sessionTicketId = curSession.focusTicketId?.trim() || null

    const lines: string[] = []
    const skipped: Array<{ id: number; reason: string }> = []
    const msgCoverage = new Map<number, { covered: boolean }>()
    const constraintMessages: Array<{ id: number; content: string; projectId: string | null; ticketId: string | null }> = []

    let usedChars = 0
    let usedBytes = 0
    let startMsgId = toArchive[0]!.id
    let lastTouchedMsgId = toArchive[0]!.id
    let partialEndMsgId = 0
    let partialEndOffset = 0
    let budgetStopped = false

    for (const m of toArchive) {
      if (m.role === 'tool') {
        // tool 输出归属前置 assistant(toolCalls) 原子组管理，不单独拆行送摘要器
        continue
      }
      if (m.role !== 'user' && m.role !== 'assistant' && m.role !== 'event') {
        skipped.push({ id: m.id, reason: `unsupported_role:${m.role}` })
        msgCoverage.set(m.id, { covered: true })
        continue
      }
      if (m.role === 'event' && (m.meta?.ephemeral === true || m.meta?.eventKind === 'milestone.progress')) {
        skipped.push({ id: m.id, reason: 'ephemeral_or_milestone_event' })
        msgCoverage.set(m.id, { covered: true })
        continue
      }
      if (m.role === 'assistant' && isNoisyDegeneratedHistoryReply(m.content)) {
        skipped.push({ id: m.id, reason: 'noisy_degenerated_reply' })
        msgCoverage.set(m.id, { covered: true })
        continue
      }
      const cleanBody = (m.role === 'assistant' ? stripMissedNoticePrefix(m.content) : m.content).trim()
      if (!cleanBody) {
        skipped.push({ id: m.id, reason: 'empty_body' })
        msgCoverage.set(m.id, { covered: true })
        continue
      }

      const roleLabel = m.role === 'user' ? '用户' : m.role === 'event' ? '事件' : '助手'
      const initialOffset = lastBatch && lastBatch.endMsgId === m.id && lastBatch.endCharOffset > 0
        ? Math.min(cleanBody.length, lastBatch.endCharOffset)
        : 0
      let offset = initialOffset

      while (offset < cleanBody.length) {
        const chunk = cleanBody.slice(offset, offset + SEGMENT_CHARS)
        const prefix = offset > 0 ? `${roleLabel}(续@${offset})：` : `${roleLabel}：`
        const line = `${prefix}${chunk}`
        const lb = utf8Bytes(line) + 1
        if (lines.length > 0 && (usedChars + line.length > maxArchiveChars || usedBytes + lb > maxArchiveBytes)) {
          budgetStopped = true
          if (offset > initialOffset) {
            partialEndMsgId = m.id
            partialEndOffset = offset
            lastTouchedMsgId = m.id
          }
          break
        }
        if (lines.length === 0) {
          startMsgId = m.id
        }
        lines.push(line)
        usedChars += line.length + 1
        usedBytes += lb
        offset += chunk.length
        lastTouchedMsgId = m.id
      }

      if (budgetStopped) {
        break
      }

      msgCoverage.set(m.id, { covered: true })
      if (m.role === 'user') {
        const bound = m.meta?.turnScope as { projectId?: string; ticketId?: string; extractConstraints?: boolean } | undefined
        if (bound?.extractConstraints === false) continue
        constraintMessages.push({
          id: m.id,
          content: m.content,
          projectId: bound ? bound.projectId || null : sessionProjectId,
          ticketId: bound ? bound.ticketId || null : sessionTicketId,
        })
      }
    }

    // 计算严格连续且保持 assistant(toolCalls)+tool* 原子组完整的归档前缀边界
    let fullyArchivedUpToId = 0
    for (let i = 0; i < toArchive.length; i += 1) {
      const m = toArchive[i]!
      if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0) {
        if (!msgCoverage.get(m.id)?.covered) break
        let j = i
        while (j + 1 < toArchive.length && toArchive[j + 1]!.role === 'tool') {
          j += 1
        }
        fullyArchivedUpToId = toArchive[j]!.id
        i = j
        continue
      }
      if (m.role === 'tool') {
        fullyArchivedUpToId = m.id
        continue
      }
      if (!msgCoverage.get(m.id)?.covered) break
      fullyArchivedUpToId = m.id
    }

    const transcript = lines.join('\n')
    const memStore = resolveMemoryStore({
      ...(this.deps.memories ? { memories: this.deps.memories } : {}),
      ...(this.deps.plugins ? { plugins: this.deps.plugins } : {}),
    })
    const ruleVersion = memStore
      ? memStore.getScopeVersion({})
      : 0

    if (!transcript.trim()) {
      // 待归档前缀全部是无效噪声/纯工具行时，直接记录跳过批次并归档该连续噪声前缀
      if (fullyArchivedUpToId > 0 && !this.activeTurns.has(sessionId) && !this.closed) {
        const committed = this.store.commitCompactionBatch({
          sessionId,
          startMsgId,
          endMsgId: fullyArchivedUpToId,
          endCharOffset: 0,
          fullyArchivedUpToId,
          summaryText: curSession.summary || '',
          ruleVersion,
          skipped,
          constraintMessages: [],
        })
        return { summarySaved: false, archivedCount: committed.archivedCount }
      }
      return { summarySaved: false, archivedCount: 0 }
    }

    // 模型不可用或预算不足时，严禁将未覆盖的有效消息标为已归档（手动强制压缩同样遵守）
    if (!resolved || !this.checkBudget().ok) {
      return { summarySaved: false, archivedCount: 0 }
    }

    const prompt = [
      curSession.summary ? `已有历史摘要：\n${curSession.summary}\n` : '',
      `新增需归档对话：\n${transcript}`,
    ].join('\n')

    const targetPromptChars = Math.min(2_000, Math.max(500, Math.floor(ctxBudget.summaryMaxChars * 0.6)))
    const maxRetries = Math.max(0, Math.min(6, opts.director.maxRetries ?? 5))
    const timeoutMs = Math.min(90_000, 20_000 + maxRetries * 5_000)
    const res = await this.doCallPlain(resolved.target, {
      model: resolved.model,
      system: `你是对话记忆压缩员。请把已有摘要和新增对话合并为不超过 ${targetPromptChars} 字的精炼中文要点：保留关键工单 ID、项目名、关键文件与技术决策、限制条件、未完事项和关键结论；长期个人偏好以规则库现行版本为准，去掉寒暄、定时空跑巡检和重复告警。`,
      user: prompt,
      maxTokens: ctxBudget.summaryMaxTokens,
    }, { timeoutMs, sessionId: `director-compact-${sessionId}`, maxRetries })
    this.recordUsage(resolved.provider, resolved.model, res.status ?? 0, res.usage, res.latencyMs, {
      estimatedInputTokens: estimateTextTokens(prompt) + 120,
      usageKnown: Boolean(res.usage),
    })

    if (res.ok && res.text.trim() && !isNoisyDegeneratedHistoryReply(res.text) && !this.activeTurns.has(sessionId) && !this.closed) {
      const cleanSummary = this.deps.redact(res.text.trim()).slice(0, ctxBudget.summaryMaxChars)
      const endMsgId = partialEndMsgId > 0 ? partialEndMsgId : (fullyArchivedUpToId || lastTouchedMsgId)
      const committed = this.store.commitCompactionBatch({
        sessionId,
        startMsgId,
        endMsgId,
        endCharOffset: partialEndOffset,
        fullyArchivedUpToId,
        summaryText: cleanSummary,
        ruleVersion,
        skipped,
        constraintMessages,
      })
      return { summarySaved: true, archivedCount: committed.archivedCount }
    }

    return { summarySaved: false, archivedCount: 0 }
  }

  private maybeCompactAsync(sessionId: string, optsArg: { force?: boolean; lastPromptTokens?: number } = {}): void {
    if (this.compacting.has(sessionId) || this.activeTurns.has(sessionId) || this.closed) return
    const opts = this.deps.options.get()
    const session = this.store.getSession(sessionId)
    const resolved = this.resolveModel(session)
    if (!resolved || !session) return
    const ctxBudget = computeDirectorContextBudget(resolved, opts.director)
    const active = this.store.activeMessages(sessionId, Math.max(ctxBudget.maxHistoryMessages + 40, 200))
    const msgTokens = active.map(m => (
      estimateTextTokens(m.content) + (m.toolCalls ? estimateTextTokens(JSON.stringify(m.toolCalls)) : 0) + 12
    ))
    const msgBytes = active.map(m => (
      utf8Bytes(m.content) + (m.toolCalls ? utf8Bytes(JSON.stringify(m.toolCalls)) : 0) + 192
    ))
    const totalTokens = msgTokens.reduce((sum, n) => sum + n, 0)
    const totalBytes = msgBytes.reduce((sum, n) => sum + n, 0)
    const byteCeiling = resolveRuntimePromptByteCeiling(ctxBudget, opts.director)
    const compactTriggerBytes = Math.max(16_384, Math.floor(byteCeiling * 0.72))
    const compactKeepBytes = Math.max(8_192, Math.floor(byteCeiling * 0.30))
    const countThreshold = Math.max(COMPACT_TRIGGER_MESSAGES, Math.min(80, ctxBudget.maxHistoryMessages))
    const triggerByCount = active.length >= countThreshold
    const triggerByTokens = totalTokens >= ctxBudget.compactTriggerTokens
    const triggerByUpstreamTokens = typeof optsArg.lastPromptTokens === 'number'
      && optsArg.lastPromptTokens >= ctxBudget.compactTriggerTokens
    const triggerByBytes = totalBytes >= compactTriggerBytes
    if (!optsArg.force && !triggerByCount && !triggerByTokens && !triggerByUpstreamTokens && !triggerByBytes) return

    // 从尾部反向累加 Token/字节至保留上限（按字节/强制触发且消息较少时允许保留最少 4 条以确保可切分）
    let keepTokens = 0
    let keepBytes = 0
    let keepTail = 0
    const minKeepTail = (optsArg.force || triggerByBytes || triggerByUpstreamTokens) && !triggerByCount && !triggerByTokens
      ? 4
      : COMPACT_KEEP_TAIL
    for (let i = active.length - 1; i >= 0; i -= 1) {
      const mt = msgTokens[i]!
      const mb = msgBytes[i]!
      if (
        keepTail >= minKeepTail
        && (keepTokens + mt > ctxBudget.compactKeepTokens || keepBytes + mb > compactKeepBytes)
      ) {
        break
      }
      keepTokens += mt
      keepBytes += mb
      keepTail += 1
    }
    const cutIndex = findSafeCompactCutIndex(active, keepTail, optsArg.force ? 1 : 4)
    if (cutIndex < (optsArg.force ? 1 : 5)) return
    this.compacting.add(sessionId)
    void (async () => {
      try {
        const toArchive = active.slice(0, cutIndex)
        const curSession = this.store.getSession(sessionId)
        if (!curSession) return
        await this.summarizeAndArchive(sessionId, curSession, toArchive, resolved, ctxBudget)
      } catch (error) {
        this.deps.onError?.(error)
      } finally {
        this.compacting.delete(sessionId)
      }
    })()
  }

  private logEvent(kind: string, level: 'info' | 'warn', text: string, data?: Record<string, unknown>): void {
    try {
      this.deps.events.add({ kind, level, text, ...(data ? { data } : {}) })
    } catch { /* best effort */ }
  }
}
