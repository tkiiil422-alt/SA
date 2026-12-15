/**
 * SA助手（Director）暴露给 LLM 的 6 个高内聚路由工具 Schema 定义与按需裁剪器（方案 V2 第 2.4 节、阶段 D）。
 *
 * 支持通过 `PluginRegistry` 动态扩展 `platform_query` / `subsystem_action` / `high_risk_action`
 * 的枚举清单；在 `compact: true` 模式下按任务意图与已激活领域裁剪工具分组与子动作枚举，
 * 并保留 `platform_query(action="discover_capabilities")` 让模型按需解锁首轮未展开的能力。
 */
import type { ToolDefinition } from './llm.ts'
import type { PluginRegistry } from '../plugins/registry.ts'
import type { DirectorTurnIntentKind } from '../plugins/types.ts'
import { analyzeUserIntent } from './intent-learner.ts'
import { asksForIssueSummary, explicitIssueDescription } from './system-issue-intent.ts'
import { capabilityDomain, offlineOnly, selectReadCapabilities, sourcePreference, type CapabilityAvailability } from './capability-selection.ts'

export const BASE_QUERY_ACTIONS = [
  'discover_capabilities',
  'platform_overview', 'system_status', 'orphans_list', 'plugins_list',
  'workbench_fleet', 'runner_models', 'host_dirs',
  'ai_tools_status', 'pi_status', 'devenv_status',
  'tickets_list', 'ticket_detail', 'ticket_receipt', 'ticket_diagnose', 'ticket_activity', 'ticket_session_history', 'task_route', 'ticket_files', 'ticket_read_file',
  'usage_summary', 'usage_calls', 'events_list', 'decisions_list',
  'projects_list', 'project_detail', 'project_files', 'project_read_file', 'project_snapshots', 'project_snapshot_diff',
  'councils_list', 'council_detail',
  'pentest_list', 'pentest_detail', 'security_task_status',
  'models_list', 'model_test', 'model_discover', 'channel_test', 'wechat_qr_status', 'secrets_overview', 'ssh_list', 'policy_get', 'settings_get',
  'followups_list',
  'web_search',
  'mcp_list_tools', 'system_issues_list',
] as const

export const BASE_SUBSYSTEM_ACTIONS = [
  'ai_tools_check', 'pi_build', 'devenv_build', 'devenv_repack',
  'workbench_compare', 'workbench_steer', 'workbench_handoff',
  'project_github_sync',
  'mcp_call_tool',
  'council_start', 'council_cancel', 'council_commit',
  'pentest_scan', 'pentest_launch_playbook',
  'security_create_engagement', 'security_update_engagement', 'security_start_task', 'security_task_cancel',
  'security_add_finding', 'security_update_finding', 'security_send_report',
  'followup_set', 'followup_cancel',
  'channel_reconnect', 'wechat_qr_start', 'wechat_qr_verify', 'email_send', 'wechat_send',
  'system_backup', 'system_issue_report',
] as const

export const BASE_HIGH_RISK_ACTIONS = [
  'secret_request_decide', 'secret_manage', 'ticket_secrets_set',
  'ticket_delete', 'tickets_batch_delete', 'cleanup_workspaces', 'cleanup_orphans',
  'platform_set_paused', 'budget_update', 'settings_update', 'ssh_manage', 'wechat_qr_logout',
  'ai_tool_install', 'pi_apply', 'pi_remove', 'devenv_apply', 'devenv_remove',
  'project_delete', 'project_restore', 'project_snapshot_delete',
  'security_delete_engagement',
] as const

export const BASE_HOST_OPS_ACTIONS = [
  'host_inspect', 'host_logs', 'host_files', 'host_read_file', 'host_processes',
  'service_status', 'service_list', 'host_net_diag', 'host_http_probe',
  'podman_ps', 'podman_images', 'podman_logs', 'proxy_status',
  'host_exec', 'host_write_file', 'host_edit_file', 'host_kill_process',
  'service_control', 'podman_action', 'proxy_control', 'ssh_exec',
] as const

const COMPACT_CORE_QUERIES = new Set<string>([
  'discover_capabilities',
  'platform_overview', 'system_status',
  'workbench_fleet', 'runner_models',
  'tickets_list', 'ticket_detail', 'ticket_receipt', 'ticket_diagnose', 'ticket_activity', 'task_route', 'ticket_files', 'ticket_read_file',
  'usage_summary', 'usage_calls', 'events_list', 'decisions_list',
  'projects_list', 'project_detail', 'project_files', 'project_read_file', 'project_snapshots', 'project_snapshot_diff',
  'models_list', 'followups_list',
  'memory_search', 'memory_list', 'skills_list', 'skill_get',
])

const PURE_TEXT_REWRITE_RE = /^(?:请|帮我|麻烦)?(?:把(?:下面|以下|这)?(?:段|句|篇)?(?:话|文字|文案|内容)?|将(?:下面|以下|这)?(?:段|句|篇)?(?:话|文字|文案|内容)?).{0,16}(?:润色|改写|翻译|缩写|扩写|修饰|纠错|译成|翻成)/i

const BROWSER_QUERY_ACTIONS = new Set([
  'browser_open', 'browser_observe', 'browser_read', 'browser_follow',
  'browser_click', 'browser_hover', 'browser_drag', 'browser_upload',
  'browser_type', 'browser_press', 'browser_select',
  'browser_scroll', 'browser_wait', 'browser_navigate', 'browser_tabs',
  'browser_profiles_list', 'browser_recordings_list', 'browser_replay_recording',
  'browser_extension_tabs', 'browser_extension_command',
  'browser_pause', 'browser_draft',
])

function unique(base: readonly string[], extra: readonly string[]): string[] {
  const seen = new Set<string>(base)
  for (const item of extra) seen.add(item)
  return [...seen]
}

export interface BuildDirectorToolOptions {
  userMessage?: string
  focusDomains?: readonly string[]
  compact?: boolean
  readOnly?: boolean
  intentKind?: DirectorTurnIntentKind
  availability?: CapabilityAvailability
  /** 当前会话是否具备已认证的个人浏览器调用资格（已登录网页控制台或已绑定的自用 IM 私聊）。 */
  browserEligible?: boolean
  /** 当前会话的个人浏览器是否正处于开启状态（active / human / starting）。 */
  browserActive?: boolean
  /** 仅用于排序，不将用户目录、任务 ID 写入模型工具定义。 */
  projectId?: string
  ticketId?: string
}

export function buildDirectorToolDefinitions(
  plugins?: PluginRegistry,
  opts?: BuildDirectorToolOptions,
): readonly ToolDefinition[] {
  const extraQueries: string[] = []
  const extraActions: string[] = []
  const extraHighRisk: string[] = []

  if (plugins) {
    for (const desc of plugins.list()) {
      if (!desc.enabled) continue
      const plugin = plugins.get(desc.id)
      if (!plugin) continue
      extraQueries.push(...Object.keys(plugin.directorQueries ?? {}))
      extraActions.push(...Object.keys(plugin.directorActions ?? {}))
      extraHighRisk.push(...Object.keys(plugin.directorHighRiskActions ?? {}))
    }
  }

  const userMsg = (opts?.userMessage ?? '').trim()
  const domainText = `${userMsg} ${(opts?.focusDomains ?? []).join(' ')}`

  // 非 compact 模式完整返回全部 6 个工具定义（供能力发现、文档与全量兼容单测使用）
  if (!opts?.compact) {
    return [
      {
        name: 'platform_query',
        description: '只读查询整个 SuperAgent 控制台与已加载插件的任意数据（总览/多引擎舰队与推荐模型 runner_models/宿主机安全目录浏览 host_dirs/系统/插件/孤儿目录/多AI工具与Pi版本/开发环境/工单与交付物/费用/日志/决策/项目源码与快照Diff/记忆与技能/定时调度/全部系统设置/模型与通道连通性测试/密钥元数据/SSH/联网搜索/按需能力发现 discover_capabilities）。',
        parameters: {
          type: 'object',
          properties: {
            action: {
              type: 'string',
              enum: unique(BASE_QUERY_ACTIONS, extraQueries),
              description: '要执行的查询动作名',
            },
            params_json: {
              type: 'string',
              description: '参数 JSON 对象字符串（无参数时传 "{}"），例如 {"status":"open","limit":20} 或 {"domain":"host_ops","keyword":"podman"}',
            },
          },
          required: ['action', 'params_json'],
        },
      },
      {
        name: 'dispatch_ticket',
        description: '派发一条新任务工单到本机执行引擎。请把与用户沟通明确的背景、需求与验收标准写入 prompt；可绑定项目库 projectId（推荐同一 Git 仓库并发改造用 projectMode="worktree"；direct 直接修改项目库原件；copy 独立副本）、选择本机执行器 runnerId（默认 pi；确定性数据核对/清单优先用 0 Token script + scriptId + scriptParams_json）、指定模型、开启/关闭多模型协作、或附带结构化验收目标 goal_json。若承诺任务完成后自动执行下一步（如部署、验收、发下个工单等），务必填写 onComplete 登记自动续接触发器！携带 secrets 时自动触发二次确认。',
        parameters: {
          type: 'object',
          properties: {
            prompt: { type: 'string', description: '整理后的清晰任务说明书与验收要求' },
            projectId: { type: 'string', description: '可选：项目库 ID（先经 projects_list 或实时态势快照确认存在且就绪；与 customDir 互斥）' },
            projectMode: { type: 'string', enum: ['copy', 'direct', 'worktree'], description: '可选：copy（默认）副本模式；worktree 推荐用于同一 Git 仓库并发开发（秒级隔离分支，改完可审 Diff 并一键合并）；direct 直接改项目原件（同一项目同时只能有一个 direct 任务）' },
            customDir: { type: 'string', description: '可选：宿主机自定义项目工作目录绝对路径（与 projectId 互斥；系统会按安全白名单/黑名单校验并防止软链接逃逸）' },
            runnerId: { type: 'string', enum: ['pi', 'claude-code', 'codex', 'opencode', 'agy', 'script'], description: '可选：执行引擎（默认 pi；复杂架构与多文件改造可用 claude-code / agy；快速定点修复/单测/审查可用 codex；多模型开源代理用 opencode；零 Token 确定性核对用 script）' },
            scriptId: { type: 'string', description: '可选：当 runnerId="script" 时必填的已登记脚本 ID（如 sales-report-check、workspace-manifest）' },
            scriptParams_json: { type: 'string', description: '可选：当 runnerId="script" 时的结构化参数 JSON 对象字符串' },
            model: { type: 'string', description: '可选：指定执行模型 ref（Pi 需为已启用 provider/model，外部 CLI 可传原生模型标识如 sonnet/opus/gpt-5.4/gemini-2.5-pro）' },
            thinkingLevel: { type: 'string', enum: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'], description: '可选：思考深度等级（按执行引擎与模型自动映射或降级）' },
            permissionMode: { type: 'string', enum: ['plan', 'manual', 'acceptEdits', 'auto', 'bypassPermissions', 'dontAsk'], description: '可选：AI 工具执行权限档位（plan 仅规划只读 / manual 谨慎受限 / acceptEdits 自动编辑 / auto 智能全自动 / bypassPermissions 完全执行所有权限·跳过审批与沙箱·最高权限 / dontAsk 非交互免确认）' },
            collab: { type: 'boolean', description: '可选：是否开启工单内多模型协作，默认 true' },
            secrets: { type: 'array', items: { type: 'string' }, description: '可选：需授予该工单的已有密钥名称（触发二次确认）' },
            goal_json: { type: 'string', description: '可选：目标验收 JSON 字符串，格式 {"description":"...","criteria":["..."],"commands":["..."],"requireEvidence":true,"maxRounds":8,"maxUsd":3}' },
            onComplete: { type: 'string', description: '可选：该工单完成后自动唤醒 SA助手执行的下一步动作说明（如“核验测试通过后执行主机部署并重启服务”）。填写后系统会在工单结束时自动唤醒你执行，无需主人再发指令！' },
            onFailure: { type: 'string', enum: ['report', 'continue'], description: '可选：配合 onComplete 使用，report（默认）表示若工单失败仅分析汇报；continue 表示无论成败都按 onComplete 继续处理' },
            fromTicketId: { type: 'string', description: '可选：承接某张旧工单——新工单会分叉继承它最新的 Pi 会话历史（之前的调研、决策与结论都记得），但使用全新工作区。仅当旧工单工作区已清理/已合并归档，或想在独立新分支上延伸时使用；旧工单工作区还在时优先用 ticket_manage(ticket_reply) 原地续做。' },
          },
          required: ['prompt'],
        },
      },
      {
        name: 'ticket_manage',
        description: '管理与跟进已有工单：回复人工决策、追加备注、重试、停止、设置或取消验收目标。**主人对之前的任务提出新要求/追加需求时，优先用 ticket_reply 在原工单上续做**——已完成、已停止、失败的工单都能被重新打开，Pi 会续接原会话记忆与原工作区，无需重建新工单（params_json 还可带 goal 新验收标准、onComplete/onFailure 登记完成后自动续接）。',
        parameters: {
          type: 'object',
          properties: {
            action: {
              type: 'string',
              enum: ['ticket_reply', 'ticket_note', 'ticket_retry', 'ticket_stop', 'ticket_goal_set', 'ticket_goal_cancel'],
              description: '工单管理动作',
            },
            ticketId: { type: 'string', description: '目标工单 ID' },
            params_json: {
              type: 'string',
              description: '附加参数 JSON 字符串（无参数传 "{}"）：reply 传 {"text":"...","model":"?","thinkingLevel":"off|minimal|low|medium|high|xhigh|max","permissionMode":"plan|manual|acceptEdits|auto|bypassPermissions|dontAsk","goal":{"description":"...","criteria":[],"commands":[]},"onComplete":"?","onFailure":"report|continue"}（原工单续做时 goal/onComplete 可选）；note 传 {"text":"..."}；stop 传 {"reason":"..."}；goal_set 传 {"description":"...","criteria":[],"commands":[]}',
            },
          },
          required: ['action', 'ticketId', 'params_json'],
        },
      },
      {
        name: 'subsystem_action',
        description: '调用控制台各子系统与扩展插件的常规执行动作：多引擎工作台对比/改向/热交接（均支持 thinkingLevel 与 permissionMode，workbench_compare 额外支持 customDir）、AI 工具版本检测（含 AGY）、构建 Pi 版本镜像、构建或极速复用开发环境镜像、会商发起/取消/提交开票、防御与渗透工作台、记忆与技能沉淀、定时任务与主动巡检管理、通道重连、发邮件或微信通知、立即备份平台状态。',
        parameters: {
          type: 'object',
          properties: {
            action: {
              type: 'string',
              enum: unique(BASE_SUBSYSTEM_ACTIONS, extraActions),
              description: '子系统动作名',
            },
            params_json: {
              type: 'string',
              description: '参数 JSON 对象字符串（无参数传 "{}"）',
            },
          },
          required: ['action', 'params_json'],
        },
      },
      {
        name: 'host_ops',
        description: '宿主机、容器、网络代理与远程 SSH 系统级全能运维。只读巡检/诊断动作（host_inspect/host_logs/host_files/host_read_file/host_processes/service_list/service_status/host_net_diag/host_http_probe/podman_ps/podman_images/podman_logs/proxy_status）始终直接执行；变更/执行动作（host_exec 执行宿主机命令/host_write_file/host_edit_file/host_kill_process/service_control/podman_action/proxy_control/ssh_exec）根据当前系统自主权限策略直接执行或触发确认。',
        parameters: {
          type: 'object',
          properties: {
            action: {
              type: 'string',
              enum: [...BASE_HOST_OPS_ACTIONS],
              description: '主机系统级运维动作名',
            },
            params_json: {
              type: 'string',
              description: '参数 JSON 对象字符串（无参数传 "{}"），例如 {"command":"df -h","timeoutSec":60} 或 {"path":"~/note.txt","content":"..."} 或 {"url":"http://127.0.0.1:8787/api/health"}',
            },
          },
          required: ['action', 'params_json'],
        },
      },
      {
        name: 'high_risk_action',
        description: '控制台管理、配置热更新与高权限维护操作：审批密钥申请、增改删密钥、修改工单密钥授权、删除/批量删除工单、清理旧工作区或孤儿目录、全局暂停/恢复接单、修改全局预算、修改任意控制台设置分区（settings_update，含 proxy 代理设置）、管理 SSH 连接（ssh_manage）、安装或升级 AI 工具 CLI、切换或删除 Pi/开发镜像、删除/回滚/删快照项目、删除安全/防御项目及插件高危操作。根据当前自主权限设置自动直行或触发确认。',
        parameters: {
          type: 'object',
          properties: {
            action: {
              type: 'string',
              enum: unique(BASE_HIGH_RISK_ACTIONS, extraHighRisk),
              description: '高危操作名',
            },
            params_json: {
              type: 'string',
              description: '参数 JSON 对象字符串',
            },
          },
          required: ['action', 'params_json'],
        },
      },
    ]
  }

  // ==================== compact 模式：按任务意图与领域渐进式裁剪 ====================
  const analyzed = userMsg ? analyzeUserIntent(userMsg) : undefined
  const effectiveIntent = opts.intentKind ?? analyzed?.intentKind
  const effectiveReadOnly = opts.readOnly ?? analyzed?.readOnly ?? false
  const taskType = analyzed?.taskType ?? null

  if (effectiveIntent === 'greeting') {
    return []
  }

  const recordIssue = !effectiveReadOnly && !analyzed?.quotedOrHypothetical && !!explicitIssueDescription(userMsg)
  const listIssues = !analyzed?.quotedOrHypothetical && asksForIssueSummary(userMsg)
  // 只带本次所需的一个动作。不得将“总结问题”误解释为保存聊天或直接修复。
  if (recordIssue || listIssues) {
    return [{
      name: recordIssue ? 'subsystem_action' : 'platform_query',
      description: recordIssue
        ? '仅登记当前用户原句中的单条系统问题。参数传 "{}"，不转述，不附日志，不执行修复。'
        : '查看本机系统问题，按问题种数、出现次数、最近时间和解决状态总结。可传 resolved / limit / offset。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: [recordIssue ? 'system_issue_report' : 'system_issues_list'] },
          params_json: { type: 'string', description: 'JSON 对象字符串；无参传 "{}"' },
        },
        required: ['action', 'params_json'],
      },
    }]
  }

  const domain = capabilityDomain(userMsg)
  const isPureTextRewrite = !opts?.browserActive && Boolean(userMsg) && (
    /^(?:请|帮我|麻烦|请帮我)?\s*(?:润色|改写|翻译|转述|纠错|扩写|缩写)(?:这|以下|下面|[:：])/i.test(userMsg)
    || (PURE_TEXT_REWRITE_RE.test(userMsg) && !/(?:工单|项目库|平台|周报|本周总结)/.test(userMsg))
    || (
      effectiveIntent === 'writing'
      && taskType !== 'weekly_report'
      && !domain
      && !/(?:工单|项目|发版|上线|部署|周报|本周总结|日报|月报|状态|花费|预算|日志|快照|记忆|技能|巡检)/.test(userMsg)
    )
  )
  if (isPureTextRewrite) {
    return []
  }

  const showAll = /(?:discover_all|all_tools)/i.test(domainText)
  const showSecurity = showAll || /(?:pentest|defense|security|漏洞|渗透|扫描|红队|防御|加固|owasp|appsec|策略|规则|代位|sentinel|白名单)/i.test(domainText)
  const showCouncil = showAll || /(?:council|会商|圆桌|多方评审)/i.test(domainText)
  const showEnv = showAll || /(?:ai_tool|pi_status|pi_build|pi_apply|devenv|orphan|host_dirs|开发环境|镜像|孤儿|版本检测|安装cli)/i.test(domainText)
  const showChannelSettings = showAll || /(?:channel|wechat|feishu|qq|email|ssh|secret|policy|settings|model_test|model_discover|telegram|slack|whatsapp|微信|飞书|邮件|邮箱|通道|扫码|密钥|设置|预算|模型测试|模型探测)/i.test(domainText)
  const offline = offlineOnly(userMsg)
  const availability = opts.availability
  const showWebMcp = !offline && (showAll || /(?:web_search|mcp|联网|搜索网页|外网|外部工具)/i.test(domainText))
  const source = sourcePreference(userMsg, availability?.servers ?? [])
  const activeDomain = domain ?? (opts.focusDomains?.includes('discover_capabilities') ? capabilityDomain(domainText) : undefined)
  const selection = activeDomain && availability ? selectReadCapabilities({
    domain: activeDomain, text: userMsg, available: availability, pluginQueries: extraQueries, serverId: source,
    projectId: opts.projectId, ticketId: opts.ticketId,
  }) : undefined
  const queryHint = selection?.clarification
    ? '先按需求查询 discover_capabilities，区分候选来源后再继续。'
    : selection?.recommended
      ? '建议先查 ' + selection.recommended + '；缺少来源或参数时用 discover_capabilities 查候选。'
      : selection?.hint
  const showScheduleMission = showAll || !userMsg || /(?:schedule|mission|dag|定时|巡检|每天|每周|计划|排期|拆解|routine|晨报|复盘)/i.test(domainText)
  const showHostOps = showAll || /(?:host_ops|host_inspect|host_logs|host_files|host_read_file|host_exec|host_processes|host_net_diag|host_http_probe|podman|docker|systemd|service_status|service_control|service_list|proxy_status|proxy_control|ssh_exec|宿主机|服务器|容器|服务状态|重启服务|端口|进程|磁盘|内存|代理节点|系统日志|journalctl)/i.test(domainText)
  const showHighRisk = showAll || /(?:high_risk|secret_request|secret_manage|ticket_secrets|ticket_delete|tickets_batch_delete|cleanup_workspaces|cleanup_orphans|platform_set_paused|budget_update|settings_update|ssh_manage|wechat_qr_logout|ai_tool_install|pi_apply|pi_remove|devenv_apply|devenv_remove|project_delete|project_restore|project_snapshot_delete|security_delete_engagement|desktop_action|computer\s*use|桌面|gui|点击屏幕|键鼠|密钥|清理工作区|清理孤儿|暂停接单|恢复接单|改预算|修改预算|修改设置|更新设置|删工单|批量删除|删除项目|回滚项目|退出微信)/i.test(domainText)

  const allowCompactQuery = (name: string): boolean => {
    if (availability?.projects === false && ['project_files', 'project_read_file'].includes(name)) return false
    if (availability?.ticketFiles === false && ['ticket_files', 'ticket_read_file'].includes(name)) return false
    if (BROWSER_QUERY_ACTIONS.has(name)) {
      if (offline || source) return false
      if (opts?.browserActive || opts?.browserEligible) return true
      return showAll || /浏览器|网页|网站|网址|页面|表单|https?:\/\/|打开|访问|查看|登录|搜索|点击|截图|翻页|下一页|接管|交还|验证后继续|标签页|共享标签|扩展|chrome|^继续[。！! ]*$/i.test(userMsg)
    }
    if (COMPACT_CORE_QUERIES.has(name)) return true
    if (/^(?:pentest_|security_)/.test(name)) return showSecurity
    if (/^council/.test(name)) return showCouncil
    if (['ai_tools_status', 'pi_status', 'devenv_status', 'orphans_list', 'plugins_list', 'host_dirs'].includes(name)) return showEnv
    if (['model_test', 'model_discover', 'channel_test', 'wechat_qr_status', 'secrets_overview', 'ssh_list', 'policy_get', 'settings_get'].includes(name)) return showChannelSettings
    if (name === 'web_search') return !source && !offline && availability?.web !== false
      && (showWebMcp || activeDomain === 'research' || Boolean(opts?.browserEligible || opts?.browserActive)) && selection?.recommended !== 'mcp_list_tools'
    if (name === 'mcp_list_tools') return !offline && (!availability || availability.servers.length > 0)
      && (showWebMcp || selection?.recommended === name || Boolean(selection?.serverIds?.length))
    if (name === 'ticket_session_history') return showWebMcp
    if (/^(?:schedule|mission)/i.test(name)) return showScheduleMission
    // 其它已启用插件注入的只读查询默认保留
    return !BASE_QUERY_ACTIONS.includes(name as (typeof BASE_QUERY_ACTIONS)[number])
  }

  const allowCompactSubsystem = (name: string): boolean => {
    if (/^(?:pentest_|security_)/.test(name)) return showSecurity
    if (/^council_/.test(name)) return showCouncil
    if (['ai_tools_check', 'pi_build', 'devenv_build', 'devenv_repack'].includes(name)) return showEnv
    if (['channel_reconnect', 'wechat_qr_start', 'wechat_qr_verify', 'email_send', 'wechat_send', 'system_backup'].includes(name)) {
      return showChannelSettings || /备份|backup/i.test(domainText)
    }
    if (name === 'system_issue_report') return false
    if (name === 'mcp_call_tool') return showWebMcp && (!availability || availability.servers.length > 0)
    return true
  }

  const allowCompactHighRisk = (name: string): boolean => {
    if (/^(?:pentest_|security_)/.test(name)) return showSecurity
    return true
  }

  const compactPlatformQuery: ToolDefinition = {
    name: 'platform_query',
    description: (queryHint ?? '只读查询平台、工单、项目、费用、日志、记忆与技能。') + '用 discover_capabilities 查所需能力（{"keyword":"任务目标","domain":"可选"}）。发现不等于授权。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: unique(BASE_QUERY_ACTIONS, extraQueries).filter(allowCompactQuery),
          description: '查询动作名',
        },
        params_json: {
          type: 'string',
          description: 'JSON 对象字符串（无参传 "{}"）',
        },
      },
      required: ['action', 'params_json'],
    },
  }

  const isWeeklyReportTurn = taskType === 'weekly_report'
    || /(?:写|生成|整理|汇总|出).{0,8}(?:周报|本周总结|日报|月报)/.test(userMsg)
    || /(?:照老规矩|按规矩).{0,6}(?:写|出)?(?:周报|本周总结)/.test(userMsg)

  const hasExplicitMutatingCue = isWeeklyReportTurn
    ? /(?:派单|派发|建单|新建工单|创建工单|续做|重试|停止|取消|删除|清理|发邮件|发微信|重连|备份|定时|会商|扫描|渗透|dispatch|excel|xlsx|csv|pdf|ppt|图表|看板|交付物|artifact)/i.test(userMsg)
    : /(?:派单|派发|建单|重构|修复|开发|实现|改代码|写代码|跑测试|单测|脚本|对比|续做|重试|停止|取消|设置|修改|更新|创建|新建|删除|清理|同步|发邮件|发微信|重连|备份|记住|保存|忘掉|撤销|定时|巡检|会商|扫描|渗透|上线|发版|部署|发布|codex|claude|opencode|agy|worktree|dispatch|workbench|excel|xlsx|csv|pdf|ppt|图表|看板|画图|生图|沙箱|python|会议纪要|转写|朗读|语音|接力|连接器|telegram|slack|whatsapp|@)/i.test(userMsg)

  const onlyReadQueryGroup = Boolean(userMsg)
    && !showAll
    && (effectiveReadOnly || isWeeklyReportTurn)
    && !hasExplicitMutatingCue
    && !showHostOps
    && !showHighRisk
    && !showSecurity

  // 研究与资料查询不因「对比」「最新」等描述额外放开派单或写操作。
  const plainLookup = domain && !showAll && !showHostOps && !showHighRisk && !showSecurity
    && !/(?:派单|派发|执行|开发|编写|修复|重构|改代码|修改|保存|写入|新建|删除|发送|发邮件|同步|定时|交接|部署|发布|运行|调用|定期|每[天周月])/i.test(userMsg)
  if (onlyReadQueryGroup || plainLookup) {
    return [compactPlatformQuery]
  }

  const out: ToolDefinition[] = [compactPlatformQuery]

  const needDispatch = showAll
    || !userMsg
    || /(?:派单|派发|建单|工单|任务|重构|修复|开发|实现|代码|接口|测试|单测|审查|脚本|核对|清单|上线|发版|部署|发布|分叉|新分支|codex|claude|pi|opencode|agy|worktree|script|dispatch)/i.test(domainText)

  if (needDispatch) {
    out.push({
      name: 'dispatch_ticket',
      description: '派发新任务工单到执行引擎（续做已有工单优先用 ticket_manage）。支持绑定 projectId（并发推荐 projectMode="worktree"）或 customDir、选择 runnerId（0 Token 核对用 script+scriptId）、设置 goal_json 与完成后自动唤醒 onComplete。',
      parameters: {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: '任务说明与验收标准' },
          projectId: { type: 'string', description: '项目库 ID（与 customDir 互斥）' },
          projectMode: { type: 'string', enum: ['copy', 'direct', 'worktree'], description: '副本/直接改原件/worktree 隔离分支' },
          customDir: { type: 'string', description: '宿主机自定义工作目录绝对路径' },
          runnerId: { type: 'string', enum: ['pi', 'claude-code', 'codex', 'opencode', 'agy', 'script'], description: '执行引擎（默认 pi）' },
          scriptId: { type: 'string', description: 'runnerId="script" 时的脚本 ID' },
          scriptParams_json: { type: 'string', description: '脚本参数 JSON 字符串' },
          model: { type: 'string', description: '指定执行模型 ref' },
          thinkingLevel: { type: 'string', enum: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'], description: '思考深度' },
          permissionMode: { type: 'string', enum: ['plan', 'manual', 'acceptEdits', 'auto', 'bypassPermissions', 'dontAsk'], description: '执行权限档位' },
          collab: { type: 'boolean', description: '工单内多模型协作' },
          secrets: { type: 'array', items: { type: 'string' }, description: '授权密钥名列表（需确认）' },
          goal_json: { type: 'string', description: '验收目标 JSON 字符串' },
          onComplete: { type: 'string', description: '工单结束后自动唤醒执行的下一步说明' },
          onFailure: { type: 'string', enum: ['report', 'continue'], description: '失败后仅汇报或继续' },
          fromTicketId: { type: 'string', description: '分叉继承旧工单会话记忆' },
        },
        required: ['prompt'],
      },
    })
  }

  out.push({
    name: 'ticket_manage',
    description: '跟进或管理已有工单：优先用 ticket_reply 在原工单续做或回复决策，支持备注、重试、停止与设置验收目标。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['ticket_reply', 'ticket_note', 'ticket_retry', 'ticket_stop', 'ticket_goal_set', 'ticket_goal_cancel'],
          description: '工单管理动作',
        },
        ticketId: { type: 'string', description: '目标工单 ID' },
        params_json: { type: 'string', description: '附加参数 JSON 字符串（reply 传 {"text":"..."}）' },
      },
      required: ['action', 'ticketId', 'params_json'],
    },
  })

  out.push({
    name: 'subsystem_action',
    description: '执行子系统与插件动作：多引擎对比/改向/热交接、项目同步、记忆与技能管理、定时与跟进提醒、会商、安全扫描、通道通知与备份。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: unique(BASE_SUBSYSTEM_ACTIONS, extraActions).filter(allowCompactSubsystem),
          description: '子系统动作名',
        },
        params_json: {
          type: 'string',
          description: '参数 JSON 对象字符串（无参传 "{}"）',
        },
      },
      required: ['action', 'params_json'],
    },
  })

  if (showHostOps) {
    out.push({
      name: 'host_ops',
      description: '宿主机、容器、服务、网络代理与 SSH 诊断运维（只读巡检直接执行，变更命令按权限策略执行或确认）。',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: [...BASE_HOST_OPS_ACTIONS],
            description: '宿主机运维动作名',
          },
          params_json: {
            type: 'string',
            description: '参数 JSON 对象字符串（无参传 "{}"）',
          },
        },
        required: ['action', 'params_json'],
      },
    })
  }

  if (showHighRisk || showSecurity) {
    out.push({
      name: 'high_risk_action',
      description: '控制台高权限维护与配置变更（密钥、删单、清理、暂停接单、预算、设置分区更新、SSH 管理、工具安装、项目删除/回滚）。',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: unique(BASE_HIGH_RISK_ACTIONS, extraHighRisk).filter(allowCompactHighRisk),
            description: '高危操作名',
          },
          params_json: {
            type: 'string',
            description: '参数 JSON 对象字符串',
          },
        },
        required: ['action', 'params_json'],
      },
    })
  }

  return out
}

export const DIRECTOR_TOOL_DEFINITIONS: readonly ToolDefinition[] = buildDirectorToolDefinitions()
