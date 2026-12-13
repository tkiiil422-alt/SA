/**
 * Runtime options for the admin console.
 *
 * Options live in a single JSON file (normally `state/options.json`) with three sections: `executor`, `models`
 * (AI providers, their models, and routing) and `budget`. Reads merge a partial file over the defaults section by
 * section, except `models`, which the file replaces wholesale. Writes replace one section and land atomically.
 * Provider API keys are stored in the file (the console writes them) but never appear in any public view, change
 * report, or error.
 */
import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { z } from 'zod'
import { defaultCouncilRoles } from '../council/roles.ts'
import { defaultCollabRoles } from '../executor/collab.ts'
import type { SyncToolId } from '../shared/api-types.ts'

export const PriceSchema = z.object({
  input: z.number().min(0),
  cacheRead: z.number().min(0),
  output: z.number().min(0),
}).strict()

export const ModelSchema = z.object({
  id: z.string().trim().min(1).max(120),
  label: z.string().max(60).default(''),
  description: z.string().max(300).default(''),
  reasoning: z.boolean().default(false),
  vision: z.boolean().default(false),
  contextWindow: z.number().int().min(1000).max(10_000_000).default(1_000_000),
  maxTokens: z.number().int().min(256).max(1_000_000).default(131_072),
  autoPick: z.boolean().default(true),
  price: PriceSchema,
  thinkingLevelMap: z.record(z.string(), z.string().nullable()).optional(),
}).strict()

export const ProviderSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/, '服务商 id 只能是小写字母、数字和连字符，且不超过 32 位'),
  name: z.string().trim().min(1).max(60),
  api: z.enum(['openai-completions', 'anthropic-messages', 'openai-responses']),
  baseUrl: z.string().url().refine(u => /^https?:\/\//.test(u), '必须是 http(s) 地址'),
  apiKey: z.string().default(''),
  sessionHeader: z.string().regex(/^[A-Za-z0-9-]*$/),
  /** Optional upstream gateway prompt byte ceiling in KiB (1 KiB = 1024 bytes; 0 or omitted = unlimited). */
  maxPromptKb: z.number().int('必须是整数').min(0, '不能小于 0').max(102_400, '最多 102400 KB').optional(),
  enabled: z.boolean(),
  models: z.array(ModelSchema).min(1).max(50),
}).strict().superRefine((provider, ctx) => {
  const ids = new Set<string>()
  provider.models.forEach((model, index) => {
    if (ids.has(model.id)) ctx.addIssue({ code: 'custom', path: ['models', index, 'id'], message: '模型 id 重复' })
    ids.add(model.id)
  })
})

const RefSchema = z.object({
  provider: z.string().min(1),
  model: z.string().min(1),
}).strict()

const AssessorSchema = z.object({
  enabled: z.boolean(),
  provider: z.string().min(1),
  model: z.string().min(1),
  timeoutSec: z.number().int().min(5).max(120),
}).strict()

export const ModelsSchema = z.object({
  providers: z.array(ProviderSchema).min(1).max(20),
  routing: z.object({
    worker: RefSchema,
    assessor: AssessorSchema,
    autoSelect: z.boolean(),
  }).strict(),
}).strict().superRefine((models, ctx) => {
  const ids = new Set<string>()
  models.providers.forEach((provider, index) => {
    if (ids.has(provider.id)) ctx.addIssue({ code: 'custom', path: ['providers', index, 'id'], message: '服务商 id 重复' })
    ids.add(provider.id)
  })

  const { worker, assessor } = models.routing
  const workerProvider = models.providers.find(p => p.id === worker.provider)
  if (!workerProvider || !workerProvider.models.some(m => m.id === worker.model)) {
    ctx.addIssue({ code: 'custom', path: ['routing', 'worker'], message: '默认执行模型不存在，请从已配置的模型中选择' })
  } else if (!workerProvider.enabled) {
    ctx.addIssue({ code: 'custom', path: ['routing', 'worker'], message: '默认执行模型所在的服务商未启用' })
  }

  const assessorProvider = models.providers.find(p => p.id === assessor.provider)
  if (!assessorProvider || !assessorProvider.models.some(m => m.id === assessor.model)) {
    ctx.addIssue({ code: 'custom', path: ['routing', 'assessor'], message: '分析模型不存在，请从已配置的模型中选择' })
  } else if (assessor.enabled && !assessorProvider.enabled) {
    ctx.addIssue({ code: 'custom', path: ['routing', 'assessor'], message: '开启任务分析时，分析模型所在的服务商必须已启用' })
  }
})

/** Feishu (Lark) message source. The three secrets are write-only: public views report only whether they are set. */
export const FeishuSchema = z.object({
  enabled: z.boolean(),
  /** How Feishu delivers events: an HTTP callback to us, or the official SDK's long connection. */
  mode: z.enum(['webhook', 'ws']).default('webhook'),
  appId: z.string().trim().max(200),
  appSecret: z.string().max(500),
  verificationToken: z.string().max(500),
  encryptKey: z.string().max(500),
  apiBase: z.string().url().refine(u => /^https?:\/\//.test(u), '必须是 http(s) 地址'),
  groupMode: z.enum(['mention', 'all']),
  /** 私聊消息处理方式：`director` 交给 SA助手对话；`direct` 走原有直接建单链路。群聊始终走原链路。 */
  routingMode: z.enum(['director', 'direct']).default('direct'),
}).strict()

/** QQ 官方开放平台机器人（q.qq.com API v2）：支持 WebSocket 长连接与 Webhook 回调、可点击交互按钮与自动排版降级。 */
export const QqSchema = z.object({
  enabled: z.boolean().default(false),
  mode: z.enum(['ws', 'webhook']).default('ws'),
  appId: z.string().trim().max(100).default(''),
  appSecret: z.string().max(500).default(''),
  sandbox: z.boolean().default(false),
  apiBase: z.string().url('必须是有效的 http(s) 地址').refine(u => /^https?:\/\//.test(u), '必须是 http(s) 地址').default('https://api.sgroup.qq.com'),
  groupMode: z.enum(['mention', 'all']).default('mention'),
  allowedUsers: z.array(z.string().trim().min(1).max(200)).max(100, '最多 100 个允许的用户').default([]),
  routingMode: z.enum(['director', 'direct']).default('director'),
  interactiveButtons: z.boolean().default(true),
  markdownTemplateId: z.string().trim().max(120).default(''),
  keyboardTemplateId: z.string().trim().max(120).default(''),
}).strict()

/** GitHub: a fine-grained PAT lives in the vault; these options only name the API and the repositories it may touch. */
export const GithubRepoSchema = z.string().trim()
  .regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, '仓库格式应为 owner/repo')
export const GithubSchema = z.object({
  enabled: z.boolean(),
  repos: z.array(GithubRepoSchema).max(50, '最多 50 个仓库'),
  defaultBase: z.string().trim().min(1, '默认分支不能为空').max(200),
  apiBase: z.string().url().refine(u => /^https?:\/\//.test(u), '必须是 http(s) 地址'),
}).strict().superRefine((github, ctx) => {
  const seen = new Set<string>()
  github.repos.forEach((repo, index) => {
    const key = repo.toLowerCase()
    if (seen.has(key)) ctx.addIssue({ code: 'custom', path: ['repos', index], message: '仓库重复' })
    seen.add(key)
  })
})

/** Email over IMAP/SMTP (Gmail, QQ, 163, Outlook, corporate or custom). The password lives in the vault. */
export const EMAIL_PRESETS = {
  gmail: { label: 'Gmail', imapHost: 'imap.gmail.com', imapPort: 993, imapSecure: true, smtpHost: 'smtp.gmail.com', smtpPort: 465, smtpSecure: true },
  qq: { label: 'QQ 邮箱', imapHost: 'imap.qq.com', imapPort: 993, imapSecure: true, smtpHost: 'smtp.qq.com', smtpPort: 465, smtpSecure: true },
  '163': { label: '网易 163 邮箱', imapHost: 'imap.163.com', imapPort: 993, imapSecure: true, smtpHost: 'smtp.163.com', smtpPort: 465, smtpSecure: true },
  outlook: { label: 'Outlook / Office 365', imapHost: 'outlook.office365.com', imapPort: 993, imapSecure: true, smtpHost: 'smtp.office365.com', smtpPort: 587, smtpSecure: false },
  exmail: { label: '腾讯企业邮', imapHost: 'imap.exmail.qq.com', imapPort: 993, imapSecure: true, smtpHost: 'smtp.exmail.qq.com', smtpPort: 465, smtpSecure: true },
  alimail: { label: '阿里企业邮', imapHost: 'imap.qiye.aliyun.com', imapPort: 993, imapSecure: true, smtpHost: 'smtp.qiye.aliyun.com', smtpPort: 465, smtpSecure: true },
  custom: { label: '自定义 IMAP / SMTP', imapHost: '', imapPort: 993, imapSecure: true, smtpHost: '', smtpPort: 465, smtpSecure: true },
} as const
export type EmailPreset = keyof typeof EMAIL_PRESETS
const EmailAddressSchema = z.string().trim().max(320)
  .refine(value => value === '' || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value), '必须是有效的邮箱地址')
const HostSchema = z.string().trim().max(253)
  .refine(value => value === '' || /^[A-Za-z0-9.-]+$/.test(value), '主机地址只能包含字母、数字、点和连字符')
export const EmailSchema = z.object({
  enabled: z.boolean(),
  preset: z.enum(['gmail', 'qq', '163', 'outlook', 'exmail', 'alimail', 'custom']).default('gmail'),
  address: EmailAddressSchema,
  displayName: z.string().trim().max(100),
  imapHost: HostSchema.default(''),
  imapPort: z.number().int().min(1).max(65535).default(993),
  imapSecure: z.boolean().default(true),
  smtpHost: HostSchema.default(''),
  smtpPort: z.number().int().min(1).max(65535).default(465),
  smtpSecure: z.boolean().default(true),
  folder: z.string().trim().min(1).max(120).default('INBOX'),
  /** Optional subject keyword/prefix filter (case-insensitive); empty accepts all mail from allowedSenders. */
  subjectPrefix: z.string().trim().max(80).default(''),
  /** Whether ignored/non-matching unread mail is marked as \Seen. False by default to protect personal inboxes. */
  markIgnoredSeen: z.boolean().default(false),
  allowedSenders: z.array(z.string().trim().min(1).max(320)).max(100, '最多 100 个允许的发件人'),
  pollSeconds: z.number().int().min(15).max(3600),
  maxAttachmentMb: z.number().int().min(1).max(25),
}).strict().superRefine((email, ctx) => {
  if (email.enabled && email.address === '') {
    ctx.addIssue({ code: 'custom', path: ['address'], message: '开启邮箱前需要填写邮箱地址' })
  }
  if (email.enabled && email.preset === 'custom') {
    if (email.imapHost === '') ctx.addIssue({ code: 'custom', path: ['imapHost'], message: '自定义邮箱需要填写 IMAP 服务器地址' })
    if (email.smtpHost === '') ctx.addIssue({ code: 'custom', path: ['smtpHost'], message: '自定义邮箱需要填写 SMTP 服务器地址' })
  }
})

/** WeChat integration: WeCom app (works natively inside personal WeChat), Official Account, or Webhook/Bridge. */
const OptionalHttpUrlSchema = z.string().trim().max(500).refine(value => {
  if (value === '') return true
  try {
    const u = new URL(value)
    return u.protocol === 'http:' || u.protocol === 'https:'
  } catch {
    return false
  }
}, '必须是有效的 http(s) 地址')
export const WechatSchema = z.object({
  enabled: z.boolean(),
  mode: z.enum(['ilink', 'wecom', 'mp', 'webhook']).default('ilink'),
  /** WeCom Corp ID (企业微信 corpid). */
  corpId: z.string().trim().max(200).default(''),
  /** WeCom Agent ID (自建应用 AgentId). */
  agentId: z.string().trim().max(64).default(''),
  /** Write-only WeCom app secret. */
  corpSecret: z.string().max(500).default(''),
  /** Official Account AppID (公众号). */
  appId: z.string().trim().max(200).default(''),
  /** Write-only Official Account AppSecret. */
  appSecret: z.string().max(500).default(''),
  /** Write-only callback verification token (for /wechat/events). */
  callbackToken: z.string().max(500).default(''),
  /** Write-only 43-char EncodingAESKey for encrypted callback messages. */
  encodingAesKey: z.string().max(500).default(''),
  /** Write-only outbound webhook URL (WeCom bot, ServerChan, PushPlus, or custom bridge). */
  webhookUrl: z.string().max(500).default(''),
  /** Optional custom bridge endpoint for personal WeChat relay (e.g. Wechaty/GeWeChat bridge). */
  bridgeUrl: OptionalHttpUrlSchema.default(''),
  /** Write-only bearer token for the custom bridge. */
  bridgeToken: z.string().max(500).default(''),
  /** Optional HTTPS relay base URL for personal WeChat iLink mode (forwards `/ilink/bot/` via fixed-IP server). */
  ilinkRelayUrl: OptionalHttpUrlSchema.default(''),
  /** Write-only header token (`X-Ilink-Relay-Token`) for the personal WeChat iLink relay. */
  ilinkRelayToken: z.string().max(500).default(''),
  /** API base URL (default WeCom or MP official endpoint). */
  apiBase: OptionalHttpUrlSchema.default('https://qyapi.weixin.qq.com'),
  /** Allowed WeChat / WeCom user IDs (OpenID / UserID) permitted to issue commands. */
  allowedUsers: z.array(z.string().trim().min(1).max(200)).max(100, '最多 100 个允许的用户').default([]),
  /** Automatically push important ticket & pentest notifications to WeChat. */
  notifyOnComplete: z.boolean().default(true),
  /** Inbound WeChat routing: `director` (platform AI assistant) or `direct` (legacy direct ticket intake). */
  routingMode: z.enum(['director', 'direct']).default('director'),
}).strict()

/** Public base address for preview links: empty, or an http(s) URL without a trailing slash. */
const PublicBaseSchema = z.string().trim().max(500).refine(value => {
  if (value === '') return true
  if (value.endsWith('/')) return false
  try {
    const url = new URL(value)
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.search === '' && url.hash === ''
  } catch {
    return false
  }
}, '必须是不带结尾斜杠的 http(s) 地址')

/** Host ports handed to ticket containers for web previews. */
export const PreviewSchema = z.object({
  enabled: z.boolean(),
  portStart: z.number().int().min(1024).max(65535),
  portEnd: z.number().int().min(1024).max(65535),
  perTicket: z.number().int().min(1).max(10),
  publicBase: PublicBaseSchema,
}).strict().superRefine((preview, ctx) => {
  if (preview.portEnd < preview.portStart) {
    ctx.addIssue({ code: 'custom', path: ['portEnd'], message: '结束端口不能小于起始端口' })
  }
})

/** Limits of the project library. The upload is checked at `POST /api/uploads`; extraction reads them when it starts. */
export const ProjectsSchema = z.object({
  maxUploadMb: z.number().int().min(1).max(65536),
  maxExtractMb: z.number().int().min(1).max(1_048_576),
  maxFiles: z.number().int().min(1).max(5_000_000),
}).strict()

/** One council seat. `model` overrides the moderator's model for that seat only. */
export const CouncilRoleSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/, '角色 id 只能是小写字母、数字和连字符，且不超过 32 位'),
  name: z.string().trim().min(1, '角色名称不能为空').max(60, '角色名称不能超过 60 个字'),
  persona: z.string().trim().min(1, '人设不能为空').max(2000, '人设不能超过 2000 字'),
  enabled: z.boolean(),
  model: RefSchema.optional(),
}).strict()

/** Multi-role council: the seats, how many rounds, and the moderator (null means `routing.worker`). */
export const CouncilSchema = z.object({
  enabled: z.boolean(),
  defaultOn: z.boolean(),
  rounds: z.number().int('必须是整数').min(1, '轮数不能小于 1').max(3, '轮数不能大于 3'),
  maxCharsPerTurn: z.number().int('必须是整数').min(100, '每条发言不能少于 100 字').max(2000, '每条发言不能超过 2000 字'),
  moderator: RefSchema.nullable(),
  roles: z.array(CouncilRoleSchema).min(1, '至少需要一个会商角色').max(20, '最多 20 个角色'),
}).strict().superRefine((council, ctx) => {
  const ids = new Set<string>()
  council.roles.forEach((role, index) => {
    if (ids.has(role.id)) ctx.addIssue({ code: 'custom', path: ['roles', index, 'id'], message: '角色 id 重复' })
    ids.add(role.id)
  })
  if (!council.roles.some(role => role.enabled)) {
    ctx.addIssue({ code: 'custom', path: ['roles'], message: '至少要启用一个角色' })
  }
})

/** One sub-agent role the ticket's main worker can call through Pi's `subagent` tool (see `src/executor/collab.ts`). */
export const CollabRoleSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/, '角色 id 只能是小写字母、数字和连字符，且不超过 32 位'),
  name: z.string().trim().min(1, '角色名称不能为空').max(30, '角色名称不能超过 30 个字'),
  description: z.string().trim().min(1, '要写一句说明，主 AI 靠它决定叫谁').max(400, '说明不能超过 400 字'),
  access: z.enum(['ask', 'read', 'shell', 'write']),
  enabled: z.boolean(),
  model: RefSchema.nullable(),
  prompt: z.string().trim().max(2000, '提示词不能超过 2000 字'),
}).strict()

/** Multi-model collaboration inside a ticket. Role models are checked by the settings route, not here, so disabling a
 * provider elsewhere never fails validation; a role whose model is unusable runs on the ticket's model. */
export const CollabSchema = z.object({
  enabled: z.boolean(),
  maxConcurrent: z.number().int('必须是整数').min(1, '至少 1 个').max(4, '最多 4 个'),
  maxCalls: z.number().int('必须是整数').min(0, '不能小于 0（0 表示不限）').max(200, '最多 200 次'),
  roles: z.array(CollabRoleSchema).max(12, '最多 12 个角色'),
}).strict().superRefine((collab, ctx) => {
  const ids = new Set<string>()
  collab.roles.forEach((role, index) => {
    if (ids.has(role.id)) ctx.addIssue({ code: 'custom', path: ['roles', index, 'id'], message: '角色 id 重复' })
    ids.add(role.id)
  })
})

/** Defaults for ticket goals (see `src/goal/service.ts`); a goal given without limits takes these. */
export const GoalSchema = z.object({
  maxRounds: z.number().int('必须是整数').min(1, '至少 1 轮').max(200, '最多 200 轮'),
  maxUsd: z.number().min(0.01, '至少 $0.01').max(100, '最多 $100'),
  maxHours: z.number().min(0.1, '至少 0.1 小时').max(72, '最多 72 小时'),
  commandTimeoutSec: z.number().int('必须是整数').min(10, '至少 10 秒').max(14_400, '最多 14400 秒（4 小时）'),
  judge: RefSchema.nullable(),
}).strict()

/** Web tools for workers (see `src/web/search.ts` and `deploy/pi-ext/web.ts`). */
export const WebSchema = z.object({
  enabled: z.boolean(),
  backends: z.array(z.enum(['exa', 'claude', 'gemini'])).max(3, '最多 3 个后端').refine(list => new Set(list).size === list.length, '后端重复'),
  exaKey: z.string().max(200, 'key 过长').default(''),
  claudeModel: RefSchema.nullable(),
  geminiModel: RefSchema.nullable().default(null),
  maxSearches: z.number().int('必须是整数').min(1, '至少 1 次').max(500, '最多 500 次'),
  maxFetches: z.number().int('必须是整数').min(1, '至少 1 次').max(1000, '最多 1000 次'),
}).strict()

/** SSH connections for workers (see `src/ssh/connections.ts`); private keys live in the vault, never here. */
export const SshConnectionSchema = z.object({
  name: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/, '名字只能用小写字母、数字和横线，以字母开头，最长 32 位'),
  host: z.string().trim().min(1, '请填写地址').max(253, '地址过长').regex(/^[A-Za-z0-9.-]{1,253}$|^\[?[0-9a-fA-F:]{2,39}\]?$/, '地址不合法'),
  port: z.number().int('必须是整数').min(1, '端口至少 1').max(65535, '端口最大 65535'),
  user: z.string().regex(/^[A-Za-z_][A-Za-z0-9_.-]{0,31}$/, '用户名不合法'),
  knownHosts: z.string().max(20_000, '主机指纹过长'),
}).strict()
export const SshSchema = z.object({
  /** True: every ticket gets every connection. False: only tickets granted the connection's key secret. */
  allTickets: z.boolean(),
  connections: z.array(SshConnectionSchema).max(20, '最多 20 个连接'),
}).strict().superRefine((ssh, ctx) => {
  const seen = new Set<string>()
  ssh.connections.forEach((c, i) => {
    if (seen.has(c.name)) ctx.addIssue({ code: 'custom', path: ['connections', i, 'name'], message: '名字重复' })
    seen.add(c.name)
  })
})

/** Platform-wide AI Director assistant (conversational control plane over WeChat & console). */
export const DirectorSchema = z.object({
  enabled: z.boolean().default(true),
  /** Dedicated model for the Director; null falls back to `models.routing.worker`. */
  model: RefSchema.nullable().default(null),
  /** Proactive push scope for WeChat: `all` tickets, `wechat_only`, or `off`. */
  notifyScope: z.enum(['all', 'wechat_only', 'off']).default('all'),
  /** Use the Director model to summarize complex completion/blocked reports before pushing. */
  summarizeReports: z.boolean().default(true),
  /** Require explicit user confirmation for high-risk tools (delete, secret grant, global switches). */
  confirmHighRisk: z.boolean().default(true),
  /** 系统级自主权限模式：confirm_all 全部高危需确认；confirm_destructive 仅破坏性动作需确认；full 系统级全能力直接自主执行。 */
  systemAutonomy: z.enum(['confirm_all', 'confirm_destructive', 'full']).default('confirm_all'),
  /** Coalesce burst WeChat messages from the same user within this window (ms). */
  debounceMs: z.number().int('必须是整数').min(0, '不能小于 0').max(10_000, '最多 10000 毫秒').default(1500),
  /** Max tool-calling rounds per user turn. */
  maxToolSteps: z.number().int('必须是整数').min(1, '至少 1 步').max(50, '最多 50 步').default(8),
  /** Max automatic retries on transient model/network failures (0 = disable retry). */
  maxRetries: z.number().int('必须是整数').min(0, '不能小于 0').max(20, '最多 20 次').default(5),
  /** Max single-step model request timeout in seconds (30..3600, default 1800 = 30 min). */
  stepTimeoutSec: z.number().int('必须是整数').min(30, '最少 30 秒').max(3600, '最多 3600 秒').default(1800),
  /** Max seconds to wait for streaming response headers before treating upstream as hung (0 disables, 0..3600, default 1500 = 25 min). */
  firstByteTimeoutSec: z.number().int('必须是整数').min(0, '不能小于 0').max(3600, '最多 3600 秒').default(1500),
  /** Percentage (10..95) of the active model's contextWindow allocated to Director (default 80 = 20% headroom below model limit). */
  contextWindowPercent: z.number().int('必须是整数').min(10, '至少 10%').max(95, '最多 95%').default(80),
  /** Optional hard cap on Director context tokens (0 = auto-align to contextWindowPercent of model contextWindow). */
  maxContextTokens: z.number().int('必须是整数').min(0, '不能小于 0').max(10_000_000, '最多 1000 万').default(0),
  /** Optional hard cap on Director max output tokens per step (0 = auto-align to contextWindowPercent of model maxTokens). */
  maxOutputTokens: z.number().int('必须是整数').min(0, '不能小于 0').max(1_000_000, '最多 100 万').default(0),
  /** Daily budget cap dedicated to Director calls (USD); 0 means only the global budget applies. */
  dailyUsd: z.number().min(0, '不能小于 0').max(1000, '最多 $1000').default(5),
  /** Optional operator guidance appended to the Director's system prompt. */
  extraPrompt: z.string().max(2000, '补充提示词不能超过 2000 字').default(''),
  /** Automatically wake Director to diagnose and heal failed/stalled tickets, missions, and commands. */
  autoHeal: z.boolean().default(true),
  /** Max autonomous self-heal attempts per ticket/incident to prevent infinite loops. */
  maxAutoHealRounds: z.number().int('必须是整数').min(0, '不能小于 0').max(5, '最多 5 轮').default(2),
  /** Minutes of inactivity before Watchdog treats a running ticket as potentially stalled (0 disables). */
  stallMinutes: z.number().int('必须是整数').min(0, '不能小于 0（0 表示关闭）').max(720, '最多 720 分钟').default(8),
  /** Proactive milestone update interval for long-running tasks (minutes; 0 disables). */
  milestoneMinutes: z.number().int('必须是整数').min(0, '不能小于 0').max(120, '最多 120 分钟').default(5),
  /** Send interactive Feishu button cards for high-risk confirmations, DAG approvals, vault requests, and escalations. */
  feishuInteractiveCards: z.boolean().default(true),
  /** 默认优先打开的 SA助手会话 ID（null 表示按自动策略优先打开最近网页/飞书会话）。 */
  defaultSessionId: z.string().trim().max(200).nullable().default(null),
}).strict()

/** Outbound proxy (e.g. host FlClash / Mihomo mixed-port & controller). Controller secret never leaves in public views. */
export const ProxySchema = z.object({
  enabled: z.boolean().default(false),
  url: z.string().trim().max(500).refine(value => {
    if (value === '') return true
    try {
      const u = new URL(value)
      return u.protocol === 'http:' || u.protocol === 'https:'
    } catch {
      return false
    }
  }, '必须是有效的 http(s) 代理地址').default('http://127.0.0.1:7890'),
  controllerUrl: z.string().trim().max(500).refine(value => {
    if (value === '') return true
    try {
      const u = new URL(value)
      return u.protocol === 'http:' || u.protocol === 'https:'
    } catch {
      return false
    }
  }, '必须是有效的 http(s) 控制器地址').default('http://127.0.0.1:9090'),
  controllerSecret: z.string().max(500).default(''),
  noProxy: z.string().trim().max(2000).default('127.0.0.1,localhost,::1,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,.local'),
  applyToGithub: z.boolean().default(true),
  applyToHostExec: z.boolean().default(true),
  applyToContainers: z.boolean().default(true),
  applyToWebSearch: z.boolean().default(true),
}).strict()

/** 跨工具同步目标标识校验 Schema（兼容 `pi-cli` 别名并统一归一化为 `pi`）。 */
export const SyncToolIdSchema = z.enum(['pi', 'pi-cli', 'claude-code', 'codex', 'opencode', 'agy'])
  .transform((val): SyncToolId => (val === 'pi-cli' ? 'pi' : val))

const SyncToolListSchema = z.array(SyncToolIdSchema).max(10).default([])
  .transform((list): SyncToolId[] => [...new Set(list)])

export const ExternalMcpServerSchema = z.object({
  id: z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/, 'MCP 服务编号仅支持字母、数字、下划线和连字符'),
  name: z.string().trim().min(1, '请填写 MCP 服务名称').max(80),
  transport: z.enum(['http', 'sse', 'stdio']).default('http'),
  url: z.string().trim().max(500).default(''),
  command: z.string().trim().max(300).default(''),
  args: z.array(z.string().max(400)).max(40).default([]),
  env: z.record(z.string().min(1).max(120), z.string().max(2000)).default({}),
  headers: z.record(z.string().min(1).max(120), z.string().max(2000)).default({}),
  enabled: z.boolean().default(true),
  exposeToDirector: z.boolean().default(true),
  exposeToWorkers: z.boolean().default(false),
  tools: SyncToolListSchema,
  timeoutMs: z.number().int().min(2_000).max(120_000).default(20_000),
}).strict()

export const McpSchema = z.object({
  enabled: z.boolean().default(false),
  servers: z.array(ExternalMcpServerSchema).max(40).default([]),
}).strict()

export const InboundWebhookRuleSchema = z.object({
  id: z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/, '规则编号仅支持字母、数字、下划线和连字符'),
  name: z.string().trim().min(1, '请填写规则名称').max(80),
  enabled: z.boolean().default(true),
  kind: z.enum(['github', 'alert', 'generic']).default('generic'),
  secret: z.string().max(500).default(''),
  action: z.enum(['ticket', 'director', 'review_issue', 'review_pr']).default('director'),
  projectId: z.string().trim().max(64).default(''),
  repoFilter: z.string().trim().max(200).default(''),
  triggerKeyword: z.string().trim().max(80).default('@superagent'),
  promptPrefix: z.string().max(1000).default(''),
}).strict().superRefine((rule, ctx) => {
  if (rule.action !== 'review_issue' && rule.action !== 'review_pr') return
  if (rule.kind !== 'github') ctx.addIssue({ code: 'custom', path: ['kind'], message: '仅 GitHub 支持只收件规则。' })
  if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/.test(rule.repoFilter)) {
    ctx.addIssue({ code: 'custom', path: ['repoFilter'], message: '请指定完整的 owner/repo，不支持通配符。' })
  }
  if (rule.secret.trim().length < 16) ctx.addIssue({ code: 'custom', path: ['secret'], message: '只收件规则需要至少 16 字符的 GitHub 签名密钥。' })
})

export const OutboundWebhookTargetSchema = z.object({
  id: z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/, '目标编号仅支持字母、数字、下划线和连字符'),
  name: z.string().trim().min(1, '请填写目标名称').max(80),
  enabled: z.boolean().default(true),
  url: z.string().trim().max(500).refine(v => {
    if (!v) return true
    try { const u = new URL(v); return u.protocol === 'http:' || u.protocol === 'https:' } catch { return false }
  }, '必须是有效的 http(s) 地址').default(''),
  format: z.enum(['generic', 'dingtalk', 'wecom', 'feishu', 'slack']).default('generic'),
  secret: z.string().max(500).default(''),
  events: z.array(z.string().trim().min(1).max(80)).max(30).default(['ticket.ended', 'ticket.needs_person', 'director.confirm_requested']),
}).strict()

export const WebhooksSchema = z.object({
  inbound: z.array(InboundWebhookRuleSchema).max(40).default([]),
  outbound: z.array(OutboundWebhookTargetSchema).max(40).default([]),
}).strict().superRefine(({ inbound }, ctx) => {
  inbound.forEach((rule, i) => {
    if ((rule.action === 'review_issue' || rule.action === 'review_pr') && inbound.some((r, j) => j !== i && r.id === rule.id)) {
      ctx.addIssue({ code: 'custom', path: ['inbound', i, 'id'], message: '只收件规则编号不能与其他入站规则重复。' })
    }
  })
})

export const OptionsSchema = z.object({
  executor: z.object({
    maxWorkers: z.number().int().min(1).max(8),
    cpus: z.string().regex(/^\d+(\.\d+)?$/),
    memory: z.string().regex(/^\d+[mMgG]$/),
    image: z.string().trim().min(1).max(200),
    /** 单回合总时长超时上限（秒）：0 表示不限总时长（适配几十至上百分钟长任务，最大 86400 秒）。 */
    runnerTimeoutSec: z.number().int('必须是整数').min(0, '不能小于 0').max(86_400, '最多 86400 秒（24 小时）').default(0),
    /** 执行器静默看门狗时长（分钟）：仅在连续无任何输出/事件时触发，有输出自动续期；0 表示关闭，默认 120 分钟。 */
    idleTimeoutMin: z.number().int('必须是整数').min(0, '不能小于 0').max(1_440, '最多 1440 分钟（24 小时）').default(120),
    /** 全部 AI 工具默认执行权限档位（最高 `bypassPermissions` 完全执行所有权限）。 */
    defaultPermissionMode: z.enum(['plan', 'manual', 'acceptEdits', 'auto', 'bypassPermissions', 'dontAsk']).default('acceptEdits'),
  }).strict(),
  models: ModelsSchema,
  budget: z.object({
    enabled: z.boolean(),
    perTicketUsd: z.number().min(0).max(1000),
    perMissionUsd: z.number().min(0).max(100000).default(20),
    dailyUsd: z.number().min(0).max(100000),
    softWarnRatio: z.number().min(0.5).max(0.99).default(0.8),
  }).strict(),
  feishu: FeishuSchema,
  qq: QqSchema.default({
    enabled: false,
    mode: 'ws',
    appId: '',
    appSecret: '',
    sandbox: false,
    apiBase: 'https://api.sgroup.qq.com',
    groupMode: 'mention',
    allowedUsers: [],
    routingMode: 'director',
    interactiveButtons: true,
    markdownTemplateId: '',
    keyboardTemplateId: '',
  }),
  preview: PreviewSchema,
  projects: ProjectsSchema,
  github: GithubSchema,
  email: EmailSchema,
  wechat: WechatSchema,
  council: CouncilSchema,
  collab: CollabSchema,
  goal: GoalSchema,
  web: WebSchema,
  ssh: SshSchema,
  director: DirectorSchema,
  proxy: ProxySchema.default({
    enabled: false,
    url: 'http://127.0.0.1:7890',
    controllerUrl: 'http://127.0.0.1:9090',
    controllerSecret: '',
    noProxy: '127.0.0.1,localhost,::1,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,.local',
    applyToGithub: true,
    applyToHostExec: true,
    applyToContainers: true,
    applyToWebSearch: true,
  }),
  mcp: McpSchema.default({
    enabled: false,
    servers: [],
  }),
  webhooks: WebhooksSchema.default({
    inbound: [],
    outbound: [],
  }),
}).strict().superRefine((options, ctx) => {
  // Model references are validated against the models section, which a per-section parse cannot see. A seat may reuse
  // the moderator's model, so only explicit `model` overrides and the moderator itself are checked when the feature is enabled.
  const check = (ref: { provider: string; model: string }, path: (string | number)[], label: string): void => {
    const provider = options.models.providers.find(item => item.id === ref.provider)
    if (provider === undefined || !provider.models.some(item => item.id === ref.model)) {
      ctx.addIssue({ code: 'custom', path, message: `${label}模型不存在，请从已配置的模型中选择` })
    } else if (!provider.enabled) {
      ctx.addIssue({ code: 'custom', path, message: `${label}模型所在的服务商未启用` })
    }
  }
  if (options.council.enabled) {
    if (options.council.moderator !== null) check(options.council.moderator, ['council', 'moderator'], '主持人使用的')
    options.council.roles.forEach((role, index) => {
      if (role.model !== undefined) check(role.model, ['council', 'roles', index, 'model'], `角色「${role.name}」使用的`)
    })
  }
  if (options.director.enabled && options.director.model !== null) {
    check(options.director.model, ['director', 'model'], 'SA助手使用的')
  }
})

export type Price = z.infer<typeof PriceSchema>
export type Model = z.infer<typeof ModelSchema>
export type Provider = z.infer<typeof ProviderSchema>
export type ModelsOptions = z.infer<typeof ModelsSchema>
export type Options = z.infer<typeof OptionsSchema>
export type OptionsSection = keyof Options
export type ModelRef = { provider: string; model: string }

export type PublicProvider = Omit<Provider, 'apiKey'> & { apiKeySet: boolean; apiKeyTail: string }
export type FeishuOptions = z.infer<typeof FeishuSchema>
export type QqOptions = z.infer<typeof QqSchema>
export type PublicQq = Omit<QqOptions, 'appSecret'> & { appSecretSet: boolean }
export type PreviewOptions = z.infer<typeof PreviewSchema>
export type GithubOptions = z.infer<typeof GithubSchema>
export type EmailOptions = z.infer<typeof EmailSchema>
export type WechatOptions = z.infer<typeof WechatSchema>
export type PublicWechat = Omit<WechatOptions, 'corpSecret' | 'appSecret' | 'callbackToken' | 'encodingAesKey' | 'webhookUrl' | 'bridgeToken' | 'ilinkRelayToken'> & {
  corpSecretSet: boolean
  appSecretSet: boolean
  callbackTokenSet: boolean
  encodingAesKeySet: boolean
  webhookUrlSet: boolean
  bridgeTokenSet: boolean
  ilinkRelayTokenSet: boolean
}
export type ProjectsOptions = z.infer<typeof ProjectsSchema>
export type CouncilOptions = z.infer<typeof CouncilSchema>
export type CouncilRoleOptions = z.infer<typeof CouncilRoleSchema>
export type CollabOptions = z.infer<typeof CollabSchema>
export type GoalOptions = z.infer<typeof GoalSchema>
export type WebOptions = z.infer<typeof WebSchema>
export type DirectorOptions = z.infer<typeof DirectorSchema>
export type ProxyOptions = z.infer<typeof ProxySchema>
export type PublicProxy = Omit<ProxyOptions, 'controllerSecret'> & { controllerSecretSet: boolean }
export type ExternalMcpServer = Omit<z.infer<typeof ExternalMcpServerSchema>, 'tools'> & { tools?: SyncToolId[] }
export type McpOptions = z.infer<typeof McpSchema>
export type PublicExternalMcpServer = Omit<ExternalMcpServer, 'headers' | 'env'> & {
  headerKeys: string[]
  envKeys: string[]
}
export type PublicMcp = {
  enabled: boolean
  servers: PublicExternalMcpServer[]
}
export type InboundWebhookRule = z.infer<typeof InboundWebhookRuleSchema>
export type OutboundWebhookTarget = z.infer<typeof OutboundWebhookTargetSchema>
export type WebhooksOptions = z.infer<typeof WebhooksSchema>
export type PublicInboundWebhookRule = Omit<InboundWebhookRule, 'secret'> & { secretSet: boolean }
export type PublicOutboundWebhookTarget = Omit<OutboundWebhookTarget, 'secret'> & { secretSet: boolean }
export type PublicWebhooks = {
  inbound: PublicInboundWebhookRule[]
  outbound: PublicOutboundWebhookTarget[]
}
export type PublicWeb = Omit<WebOptions, 'exaKey'> & { exaKeySet: boolean }
export type PublicFeishu = Omit<FeishuOptions, 'appSecret' | 'verificationToken' | 'encryptKey'> & {
  appSecretSet: boolean
  verificationTokenSet: boolean
  encryptKeySet: boolean
}

/** External view of the options: API keys and Feishu/WeChat secrets are never returned. */
export interface PublicOptions {
  executor: Options['executor']
  models: { providers: PublicProvider[]; routing: ModelsOptions['routing'] }
  budget: Options['budget']
  feishu: PublicFeishu
  qq: PublicQq
  preview: Options['preview']
  projects: Options['projects']
  github: Options['github']
  email: Options['email']
  wechat: PublicWechat
  council: Options['council']
  collab: Options['collab']
  goal: Options['goal']
  web: PublicWeb
  ssh: Options['ssh']
  director: Options['director']
  proxy: PublicProxy
  mcp: PublicMcp
  webhooks: PublicWebhooks
}

function publicFeishu({ appSecret, verificationToken, encryptKey, ...rest }: FeishuOptions): PublicFeishu {
  return {
    ...rest,
    appSecretSet: appSecret.length > 0,
    verificationTokenSet: verificationToken.length > 0,
    encryptKeySet: encryptKey.length > 0,
  }
}

function publicQq({ appSecret, ...rest }: QqOptions): PublicQq {
  return {
    ...rest,
    appSecretSet: appSecret.length > 0,
  }
}

function publicProxy({ controllerSecret, ...rest }: ProxyOptions): PublicProxy {
  return {
    ...rest,
    controllerSecretSet: controllerSecret.length > 0,
  }
}

function publicMcp(mcp: McpOptions): PublicMcp {
  return {
    enabled: mcp.enabled,
    servers: mcp.servers.map(({ headers, env, ...rest }) => ({
      ...clone(rest),
      headerKeys: Object.keys(headers),
      envKeys: Object.keys(env),
    })),
  }
}

function publicWebhooks(webhooks: WebhooksOptions): PublicWebhooks {
  return {
    inbound: webhooks.inbound.map(({ secret, ...rest }) => ({
      ...clone(rest),
      secretSet: secret.length > 0,
    })),
    outbound: webhooks.outbound.map(({ secret, ...rest }) => ({
      ...clone(rest),
      secretSet: secret.length > 0,
    })),
  }
}

function publicWechat({ corpSecret, appSecret, callbackToken, encodingAesKey, webhookUrl, bridgeToken, ilinkRelayToken, ...rest }: WechatOptions): PublicWechat {
  return {
    ...rest,
    corpSecretSet: corpSecret.length > 0,
    appSecretSet: appSecret.length > 0,
    callbackTokenSet: callbackToken.length > 0,
    encodingAesKeySet: encodingAesKey.length > 0,
    webhookUrlSet: webhookUrl.length > 0,
    bridgeTokenSet: bridgeToken.length > 0,
    ilinkRelayTokenSet: ilinkRelayToken.length > 0,
  }
}

export interface OptionsIssue {
  path: string
  message: string
}

/** Raised when an options update fails validation. Carries field paths and human-readable (Chinese) messages. */
export class OptionsError extends Error {
  readonly issues: OptionsIssue[]

  constructor(issues: OptionsIssue[]) {
    super(issues.length > 0 ? issues.map(issue => `${issue.path || '(root)'}: ${issue.message}`).join('; ') : '选项校验失败')
    this.name = 'OptionsError'
    this.issues = issues
  }
}

type Listener = (section: OptionsSection, next: Options, changed: string[]) => void

const SECTIONS: OptionsSection[] = ['executor', 'models', 'budget', 'feishu', 'qq', 'preview', 'projects', 'github', 'email', 'wechat', 'council', 'collab', 'goal', 'web', 'ssh', 'director', 'proxy', 'mcp', 'webhooks']

/** 已下线并移除的旧版顶层配置键：启动加载历史 options.json 时平滑忽略，防止生产升级后因 strict 校验拒启。 */
const RETIRED_SECTIONS = new Set(['novel'])

function clone<T>(value: T): T {
  return structuredClone(value)
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isEnoent(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as NodeJS.ErrnoException).code === 'ENOENT'
}

function describeExpected(expected: string): string {
  switch (expected) {
    case 'int': return '整数'
    case 'number': return '数字'
    case 'string': return '字符串'
    case 'boolean': return '布尔值'
    case 'object': return '对象'
    case 'array': return '数组'
    default: return expected
  }
}

/** Translate a zod issue into a Chinese message. Custom messages (already Chinese) are kept as-is. */
function chineseMessage(issue: z.ZodIssue): string {
  switch (issue.code) {
    case 'invalid_type':
      return issue.input === undefined ? '缺少必填字段' : `类型不正确：期望${describeExpected(issue.expected)}`
    case 'too_small':
      if (issue.origin === 'string') return issue.inclusive === false ? `长度必须大于 ${issue.minimum}` : `长度不能小于 ${issue.minimum}`
      if (issue.origin === 'array') return `至少需要 ${issue.minimum} 项`
      return issue.inclusive === false ? `必须大于 ${issue.minimum}` : `不能小于 ${issue.minimum}`
    case 'too_big':
      if (issue.origin === 'string') return issue.inclusive === false ? `长度必须小于 ${issue.maximum}` : `长度不能超过 ${issue.maximum}`
      if (issue.origin === 'array') return `最多允许 ${issue.maximum} 项`
      return issue.inclusive === false ? `必须小于 ${issue.maximum}` : `不能超过 ${issue.maximum}`
    case 'invalid_format':
      return issue.format === 'url' ? '必须是有效的地址' : '格式不正确'
    case 'unrecognized_keys':
      return `不支持的字段：${issue.keys.join('、')}`
    case 'custom':
      return issue.message
    case 'invalid_union':
      return '取值不符合任何允许的形式'
    case 'invalid_value':
      return '取值无效'
    case 'not_multiple_of':
      return `必须是 ${String(issue.divisor)} 的倍数`
    default:
      return '格式不正确'
  }
}

/** Convert a zod error into the issue list held by `OptionsError`. */
function toIssues(error: z.ZodError): OptionsIssue[] {
  return error.issues.map(issue => ({
    path: issue.path.map(String).join('.'),
    message: chineseMessage(issue),
  }))
}

/** Merge a partial file value over the defaults, section by section. The `models` section is replaced, never merged. */
function mergeDefaults(defaults: Options, fileValue: unknown): unknown {
  if (!isPlainObject(fileValue)) return fileValue
  const merged: Record<string, unknown> = {}
  for (const section of SECTIONS) {
    const base = defaults[section] as unknown
    const override = fileValue[section]
    if (section === 'models') {
      merged.models = override === undefined ? base : override
    } else if (isPlainObject(base) && isPlainObject(override)) {
      merged[section] = { ...base, ...override }
    } else {
      merged[section] = override === undefined ? base : override
    }
  }
  // Preserve unknown top-level keys (excluding retired sections) so the strict schema still catches typos.
  for (const key of Object.keys(fileValue)) {
    if (RETIRED_SECTIONS.has(key)) continue
    if (!(key in merged)) merged[key] = fileValue[key]
  }
  return merged
}

const DEEPSEEK_FLASH_IDS = new Set(['deepseek-v4.1-flash', 'deepseek-flash'])

/** Model entry for a legacy or default model id. Known DeepSeek Flash ids get their documented metadata. */
function modelFromId(id: string): Record<string, unknown> {
  if (DEEPSEEK_FLASH_IDS.has(id)) {
    return {
      id,
      reasoning: true,
      vision: true,
      contextWindow: 1_000_000,
      maxTokens: 384_000,
      price: { input: 0.3, cacheRead: 0.006, output: 1.2 },
      thinkingLevelMap: { minimal: null, low: 'low', medium: null, high: 'high', xhigh: null, max: 'max' },
    }
  }
  return { id, price: { input: 0, cacheRead: 0, output: 0 } }
}

/** Convert an old `upstream` section (plus the rest of the file) into the `models` layout. */
function migrateLegacy(file: Record<string, unknown>, defaults: Options): Record<string, unknown> {
  const legacy: Record<string, unknown> = isPlainObject(file.upstream) ? file.upstream : {}
  const fallback = defaults.models.providers[0]
  const model = typeof legacy.model === 'string' ? legacy.model : defaults.models.routing.worker.model
  const rest: Record<string, unknown> = { ...file }
  delete rest.upstream
  return {
    ...rest,
    models: {
      providers: [{
        id: 'default',
        name: '默认服务',
        api: 'openai-completions',
        baseUrl: legacy.baseUrl ?? fallback?.baseUrl,
        apiKey: legacy.apiKey ?? fallback?.apiKey ?? '',
        sessionHeader: legacy.sessionHeader ?? fallback?.sessionHeader ?? '',
        enabled: true,
        models: [modelFromId(model)],
      }],
      routing: {
        worker: { provider: 'default', model },
        assessor: { enabled: false, provider: 'default', model, timeoutSec: 30 },
        autoSelect: false,
      },
    },
  }
}

/** Recursively collect dotted paths whose values differ. */
function difference(a: unknown, b: unknown, prefix: string, out: string[]): void {
  if (isPlainObject(a) && isPlainObject(b)) {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)])
    for (const key of keys) {
      difference(a[key], b[key], prefix ? `${prefix}.${key}` : key, out)
    }
    return
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) {
      out.push(prefix)
      return
    }
    a.forEach((item, index) => difference(item, b[index], `${prefix}.${index}`, out))
    return
  }
  if (a !== b) out.push(prefix)
}

/** Write text to `file` through a sibling temporary file, then rename it into place. */
function writeAtomic(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  try {
    writeFileSync(tmp, text, { mode: 0o600 })
    renameSync(tmp, file)
  } catch (error) {
    try {
      unlinkSync(tmp)
    } catch {
      // The temporary file may not exist; the original error is the one worth reporting.
    }
    throw error
  }
}

/** In-memory options with validation, atomic persistence, and change notification. */
export class OptionsStore {
  private readonly file: string
  private readonly listeners = new Set<Listener>()
  private current: Options

  constructor(file: string, defaults: Options) {
    this.file = file
    const base = OptionsSchema.parse(defaults)
    this.current = clone(base)

    let text: string
    try {
      text = readFileSync(file, 'utf8')
    } catch (error) {
      if (isEnoent(error)) return
      throw new Error(`无法读取配置文件 ${file}: ${error instanceof Error ? error.message : String(error)}`)
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      throw new Error(`无法解析配置文件 ${file}: ${error instanceof Error ? error.message : String(error)}`)
    }

    const legacy = isPlainObject(parsed) && 'upstream' in parsed && !('models' in parsed)
    const source: unknown = isPlainObject(parsed) && legacy ? migrateLegacy(parsed, base) : parsed
    const result = OptionsSchema.safeParse(mergeDefaults(base, source))
    if (!result.success) {
      throw new Error(`配置文件 ${file} 内容无效: ${toIssues(result.error).map(issue => `${issue.path || '(root)'}: ${issue.message}`).join('; ')}`)
    }
    this.current = result.data
    if (legacy) writeAtomic(file, `${JSON.stringify(result.data, null, 2)}\n`)
  }

  get(): Options {
    return clone(this.current)
  }

  getPublic(): PublicOptions {
    const { executor, models, budget, feishu, qq, preview, projects, github, email, wechat, council, collab, goal, web, ssh, director, proxy, mcp, webhooks } = this.current
    const { exaKey, ...webRest } = web
    return {
      feishu: publicFeishu(feishu),
      qq: publicQq(qq),
      executor: { ...executor },
      models: {
        providers: models.providers.map(({ apiKey, ...rest }) => ({
          ...clone(rest),
          apiKeySet: apiKey.length > 0,
          apiKeyTail: apiKey.length > 8 ? apiKey.slice(-4) : '',
        })),
        routing: clone(models.routing),
      },
      budget: { ...budget },
      preview: { ...preview },
      projects: { ...projects },
      github: clone(github),
      email: clone(email),
      wechat: publicWechat(wechat),
      council: clone(council),
      collab: clone(collab),
      goal: clone(goal),
      web: { ...clone(webRest), exaKeySet: exaKey.length > 0 },
      ssh: clone(ssh),
      director: clone(director),
      proxy: publicProxy(proxy),
      mcp: publicMcp(mcp),
      webhooks: publicWebhooks(webhooks),
    }
  }

  /** Replace one whole section, validate, persist atomically, and notify listeners when something changed. */
  update<S extends OptionsSection>(section: S, value: unknown): { changed: string[] } {
    const before = this.current
    const candidate = { ...before, [section]: value } as unknown
    const result = OptionsSchema.safeParse(candidate)
    if (!result.success) throw new OptionsError(toIssues(result.error))

    const next = result.data
    const changed: string[] = []
    difference(before, next, '', changed)
    if (changed.length === 0) return { changed }

    this.current = next
    writeAtomic(this.file, `${JSON.stringify(next, null, 2)}\n`)
    for (const listener of [...this.listeners]) {
      try {
        listener(section, this.get(), [...changed])
      } catch {
        // A misbehaving listener must not break persistence or the other listeners.
      }
    }
    return { changed }
  }

  /**
   * Replace the whole models section. A provider whose apiKey is undefined or '' keeps the key of the previous
   * provider with the same id; a new id starts with ''.
   */
  updateModels(value: unknown): { changed: string[] } {
    if (!isPlainObject(value) || !Array.isArray(value.providers)) return this.update('models', value)
    const incoming: unknown[] = value.providers
    const providers = incoming.map(item => {
      if (!isPlainObject(item) || (item.apiKey !== undefined && item.apiKey !== '')) return item
      const prior = this.current.models.providers.find(p => p.id === item.id)
      return { ...item, apiKey: prior?.apiKey ?? '' }
    })
    return this.update('models', { ...value, providers })
  }

  /**
   * Replace the whole feishu section. A secret that is undefined or '' keeps its previous value (write-only fields).
   * Enabling the source requires the app credentials and the verification token.
   */
  updateFeishu(value: unknown): { changed: string[] } {
    const input: Record<string, unknown> = isPlainObject(value) ? value : {}
    const prior = this.current.feishu
    const keep = (field: 'appSecret' | 'verificationToken' | 'encryptKey'): unknown => {
      const incoming = input[field]
      return incoming === undefined || incoming === '' ? prior[field] : incoming
    }
    const next: Record<string, unknown> = {
      ...input,
      // An omitted transport keeps the stored one, so an older console never flips a long connection back to webhook.
      mode: input.mode === undefined ? prior.mode : input.mode,
      appSecret: keep('appSecret'),
      verificationToken: keep('verificationToken'),
      encryptKey: keep('encryptKey'),
    }
    if (next.enabled === true) {
      const needToken = next.mode !== 'ws'
      if (!next.appSecret || !next.appId || (needToken && !next.verificationToken)) {
        throw new OptionsError([{
          path: 'feishu',
          message: needToken
            ? '开启飞书前需要填写 App ID、App Secret 和 Verification Token'
            : '开启飞书长连接前需要填写 App ID 和 App Secret',
        }])
      }
    }
    return this.update('feishu', next)
  }

  /**
   * Replace the whole wechat section. Write-only secrets keep their stored values when omitted or empty.
   */
  updateWechat(value: unknown): { changed: string[] } {
    const input: Record<string, unknown> = isPlainObject(value) ? { ...value } : {}
    const prior = this.current.wechat
    const keep = (field: 'corpSecret' | 'appSecret' | 'callbackToken' | 'encodingAesKey' | 'webhookUrl' | 'bridgeToken' | 'ilinkRelayToken'): unknown => {
      const incoming = input[field]
      return incoming === undefined || incoming === '' ? prior[field] : incoming
    }
    const next: Record<string, unknown> = {
      ...prior,
      ...input,
      corpSecret: keep('corpSecret'),
      appSecret: keep('appSecret'),
      callbackToken: keep('callbackToken'),
      encodingAesKey: keep('encodingAesKey'),
      webhookUrl: keep('webhookUrl'),
      bridgeToken: keep('bridgeToken'),
      ilinkRelayToken: keep('ilinkRelayToken'),
    }
    for (const flag of ['corpSecretSet', 'appSecretSet', 'callbackTokenSet', 'encodingAesKeySet', 'webhookUrlSet', 'bridgeTokenSet', 'ilinkRelayTokenSet']) {
      delete next[flag]
    }
    if (Array.isArray(next.allowedUsers)) {
      next.allowedUsers = next.allowedUsers
        .filter((u): u is string => typeof u === 'string')
        .map(u => u.trim())
        .filter(u => u !== '')
    }
    if (next.enabled === true) {
      if (next.mode === 'wecom' && (!next.corpId || !next.agentId || !next.corpSecret)) {
        throw new OptionsError([{ path: 'wechat', message: '开启企业微信模式需要填写 Corp ID、Agent ID 和应用 Secret' }])
      }
      if (next.mode === 'mp' && (!next.appId || !next.appSecret)) {
        throw new OptionsError([{ path: 'wechat', message: '开启公众号模式需要填写 AppID 和 AppSecret' }])
      }
      if (next.mode === 'webhook' && !next.webhookUrl && !next.bridgeUrl) {
        throw new OptionsError([{ path: 'wechat', message: '开启 Webhook / 桥接模式需要填写推送 Webhook 地址或双向桥接地址' }])
      }
    }
    return this.update('wechat', next)
  }

  /** Replace the whole qq section. An empty/omitted appSecret keeps the stored value. */
  updateQq(value: unknown): { changed: string[] } {
    const input: Record<string, unknown> = isPlainObject(value) ? { ...value } : {}
    const prior = this.current.qq
    const incomingSecret = input.appSecret
    const next: Record<string, unknown> = {
      ...prior,
      ...input,
      appSecret: incomingSecret === undefined || incomingSecret === '' ? prior.appSecret : incomingSecret,
    }
    delete next.appSecretSet
    if (Array.isArray(next.allowedUsers)) {
      next.allowedUsers = next.allowedUsers
        .filter((u): u is string => typeof u === 'string')
        .map(u => u.trim())
        .filter(u => u !== '')
    }
    if (next.enabled === true && (!next.appId || !next.appSecret)) {
      throw new OptionsError([{ path: 'qq', message: '开启 QQ 机器人前需要填写 AppID 和 AppSecret' }])
    }
    return this.update('qq', next)
  }

  /**
   * Replace the whole email section. The vault password is written by the caller, never here; `password` in the body is
   * dropped so a form echo cannot land it in options.json. Sender addresses are stored lower-cased for stable matching.
   */
  updateEmail(value: unknown): { changed: string[] } {
    const input: Record<string, unknown> = isPlainObject(value) ? { ...this.current.email, ...value } : {}
    delete input.password
    delete input.passwordSet
    if (Array.isArray(input.allowedSenders)) {
      input.allowedSenders = input.allowedSenders
        .filter((sender): sender is string => typeof sender === 'string')
        .map(sender => sender.trim().toLowerCase())
        .filter(sender => sender !== '')
    }
    return this.update('email', input)
  }

  /** Replace the whole proxy section. Empty/omitted `controllerSecret` keeps the stored secret. */
  updateProxy(value: unknown): { changed: string[] } {
    const input: Record<string, unknown> = isPlainObject(value) ? { ...value } : {}
    const prior = this.current.proxy
    const incomingSecret = input.controllerSecret
    const next: Record<string, unknown> = {
      ...prior,
      ...input,
      controllerSecret: incomingSecret === undefined || incomingSecret === '' ? prior.controllerSecret : incomingSecret,
    }
    delete next.controllerSecretSet
    return this.update('proxy', next)
  }

  /** Replace the whole external MCP section. Write-only `headers`/`env` values keep stored values when omitted or empty. */
  updateMcp(value: unknown): { changed: string[] } {
    const input: Record<string, unknown> = isPlainObject(value) ? { ...value } : {}
    const priorById = new Map(this.current.mcp.servers.map(s => [s.id, s]))
    const rawServers = Array.isArray(input.servers) ? input.servers : this.current.mcp.servers
    const mergeRecord = (incoming: unknown, existing: Record<string, string> | undefined): Record<string, string> => {
      if (incoming === undefined) return existing ? { ...existing } : {}
      if (!isPlainObject(incoming)) return {}
      const out: Record<string, string> = {}
      for (const [k, v] of Object.entries(incoming)) {
        const key = k.trim()
        if (!key) continue
        const val = typeof v === 'string' ? v : ''
        if (val === '' && existing && existing[key] !== undefined) {
          out[key] = existing[key]
        } else if (val !== '') {
          out[key] = val
        }
      }
      return out
    }
    const servers = rawServers.map(item => {
      if (!isPlainObject(item)) return item
      const copy: Record<string, unknown> = { ...item }
      const prior = typeof copy.id === 'string' ? priorById.get(copy.id) : undefined
      copy.headers = mergeRecord(copy.headers, prior?.headers)
      copy.env = mergeRecord(copy.env, prior?.env)
      if (copy.tools === undefined && prior?.tools !== undefined) {
        copy.tools = [...prior.tools]
      }
      delete copy.headerKeys
      delete copy.envKeys
      return copy
    })
    return this.update('mcp', {
      enabled: input.enabled === undefined ? this.current.mcp.enabled : input.enabled,
      servers,
    })
  }

  /** Replace the whole webhooks section. Empty/omitted `secret` keeps the stored secret per rule/target id. */
  updateWebhooks(value: unknown): { changed: string[] } {
    const input: Record<string, unknown> = isPlainObject(value) ? { ...value } : {}
    const priorIn = new Map(this.current.webhooks.inbound.map(r => [r.id, r]))
    const priorOut = new Map(this.current.webhooks.outbound.map(t => [t.id, t]))
    const inbound = (Array.isArray(input.inbound) ? input.inbound : this.current.webhooks.inbound).map(item => {
      if (!isPlainObject(item)) return item
      const copy: Record<string, unknown> = { ...item }
      const prior = typeof copy.id === 'string' ? priorIn.get(copy.id) : undefined
      if (copy.secret === undefined || copy.secret === '') copy.secret = prior?.secret ?? ''
      delete copy.secretSet
      return copy
    })
    const outbound = (Array.isArray(input.outbound) ? input.outbound : this.current.webhooks.outbound).map(item => {
      if (!isPlainObject(item)) return item
      const copy: Record<string, unknown> = { ...item }
      const prior = typeof copy.id === 'string' ? priorOut.get(copy.id) : undefined
      if (copy.secret === undefined || copy.secret === '') copy.secret = prior?.secret ?? ''
      delete copy.secretSet
      return copy
    })
    return this.update('webhooks', { inbound, outbound })
  }

  /** Register a change listener. Returns a function that removes it. */
  onChange(listener: Listener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
}

/** Parse "provider/model". Split at the first '/', so model ids may themselves contain '/'. */
export function parseRef(text: string): ModelRef | undefined {
  const index = text.indexOf('/')
  if (index < 0) return undefined
  const provider = text.slice(0, index)
  const model = text.slice(index + 1)
  if (provider.length === 0 || model.length === 0) return undefined
  return { provider, model }
}

export function formatRef(ref: ModelRef): string {
  return `${ref.provider}/${ref.model}`
}

/** Look up a provider and model by reference. `enabledOnly` also requires the provider to be enabled. */
export function findModel(
  models: Options['models'],
  ref: ModelRef,
  opts: { enabledOnly?: boolean } = {},
): { provider: Provider; model: Model } | undefined {
  const provider = models.providers.find(p => p.id === ref.provider)
  if (!provider) return undefined
  if (opts.enabledOnly && !provider.enabled) return undefined
  const model = provider.models.find(m => m.id === ref.model)
  return model ? { provider, model } : undefined
}

/** Options for a fresh installation, seeded from the environment where available. */
export function defaultOptions(env: NodeJS.ProcessEnv): Options {
  return OptionsSchema.parse({
    executor: {
      maxWorkers: 2,
      cpus: '2',
      memory: '6g',
      image: 'localhost/superagent-pi:1.5.0',
      runnerTimeoutSec: 0,
      idleTimeoutMin: 120,
      defaultPermissionMode: 'acceptEdits',
    },
    models: {
      providers: [{
        id: 'default',
        name: '默认服务',
        api: 'openai-completions',
        baseUrl: env.SA_DEEPSEEK_UPSTREAM ?? 'https://api.deepseek.com',
        apiKey: env.DEEPSEEK_API_KEY ?? '',
        sessionHeader: env.SA_UPSTREAM_SESSION_HEADER ?? '',
        enabled: true,
        models: [modelFromId('deepseek-v4.1-flash')],
      }],
      routing: {
        worker: { provider: 'default', model: 'deepseek-v4.1-flash' },
        assessor: { enabled: false, provider: 'default', model: 'deepseek-v4.1-flash', timeoutSec: 30 },
        autoSelect: false,
      },
    },
    budget: {
      enabled: true,
      perTicketUsd: 0.5,
      perMissionUsd: 20,
      dailyUsd: 5,
      softWarnRatio: 0.8,
    },
    feishu: {
      enabled: false,
      mode: 'webhook',
      appId: '',
      appSecret: '',
      verificationToken: '',
      encryptKey: '',
      apiBase: 'https://open.feishu.cn',
      groupMode: 'mention',
      routingMode: 'direct',
    },
    qq: {
      enabled: false,
      mode: 'ws',
      appId: '',
      appSecret: '',
      sandbox: false,
      apiBase: 'https://api.sgroup.qq.com',
      groupMode: 'mention',
      allowedUsers: [],
      routingMode: 'director',
      interactiveButtons: true,
      markdownTemplateId: '',
      keyboardTemplateId: '',
    },
    preview: {
      enabled: true,
      portStart: 19000,
      portEnd: 19199,
      perTicket: 2,
      publicBase: '',
    },
    projects: {
      maxUploadMb: 4096,
      maxExtractMb: 12288,
      maxFiles: 300_000,
    },
    github: {
      enabled: false,
      repos: [],
      defaultBase: 'main',
      apiBase: 'https://api.github.com',
    },
    email: {
      enabled: false,
      preset: 'gmail',
      address: '',
      displayName: '',
      imapHost: '',
      imapPort: 993,
      imapSecure: true,
      smtpHost: '',
      smtpPort: 465,
      smtpSecure: true,
      folder: 'INBOX',
      subjectPrefix: '',
      markIgnoredSeen: false,
      allowedSenders: [],
      pollSeconds: 60,
      maxAttachmentMb: 20,
    },
    wechat: {
      enabled: false,
      mode: 'ilink',
      corpId: '',
      agentId: '',
      corpSecret: '',
      appId: '',
      appSecret: '',
      callbackToken: '',
      encodingAesKey: '',
      webhookUrl: '',
      bridgeUrl: '',
      bridgeToken: '',
      ilinkRelayUrl: '',
      ilinkRelayToken: '',
      apiBase: 'https://qyapi.weixin.qq.com',
      allowedUsers: [],
      notifyOnComplete: true,
      routingMode: 'director',
    },
    council: {
      enabled: true,
      defaultOn: false,
      rounds: 2,
      maxCharsPerTurn: 600,
      moderator: null,
      roles: defaultCouncilRoles(),
    },
    collab: {
      enabled: true,
      maxConcurrent: 2,
      maxCalls: 0,
      roles: defaultCollabRoles(),
    },
    goal: {
      maxRounds: 8,
      maxUsd: 3,
      maxHours: 6,
      commandTimeoutSec: 600,
      judge: null,
    },
    web: {
      enabled: true,
      backends: ['exa', 'gemini', 'claude'],
      exaKey: '',
      claudeModel: null,
      geminiModel: null,
      maxSearches: 40,
      maxFetches: 100,
    },
    ssh: {
      allTickets: true,
      connections: [],
    },
    director: {
      enabled: true,
      model: null,
      notifyScope: 'all',
      summarizeReports: true,
      confirmHighRisk: true,
      systemAutonomy: 'confirm_all',
      debounceMs: 1500,
      maxToolSteps: 8,
      maxRetries: 5,
      stepTimeoutSec: 1800,
      firstByteTimeoutSec: 1500,
      contextWindowPercent: 80,
      maxContextTokens: 0,
      maxOutputTokens: 0,
      dailyUsd: 5,
      extraPrompt: '',
      autoHeal: true,
      maxAutoHealRounds: 2,
      stallMinutes: 8,
      milestoneMinutes: 5,
      feishuInteractiveCards: true,
      defaultSessionId: null,
    },
    proxy: {
      enabled: false,
      url: env.HTTPS_PROXY ?? env.HTTP_PROXY ?? 'http://127.0.0.1:7890',
      controllerUrl: 'http://127.0.0.1:9090',
      controllerSecret: '',
      noProxy: env.NO_PROXY ?? '127.0.0.1,localhost,::1,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,.local',
      applyToGithub: true,
      applyToHostExec: true,
      applyToContainers: true,
      applyToWebSearch: true,
    },
    mcp: {
      enabled: false,
      servers: [],
    },
    webhooks: {
      inbound: [],
      outbound: [],
    },
  })
}
