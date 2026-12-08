/**
 * SA助手（Director）暴露给 LLM 的 6 个高内聚路由工具 Schema 定义。
 *
 * 支持通过 `PluginRegistry` 动态扩展 `platform_query` / `subsystem_action` / `high_risk_action`
 * 的枚举清单，让新插件无需改写核心 Schema 即可被 Director 发现与调用。
 */
import type { ToolDefinition } from './llm.ts'
import type { PluginRegistry } from '../plugins/registry.ts'

const BASE_QUERY_ACTIONS = [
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
  'mcp_list_tools',
] as const

const BASE_SUBSYSTEM_ACTIONS = [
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
  'system_backup',
] as const

const BASE_HIGH_RISK_ACTIONS = [
  'secret_request_decide', 'secret_manage', 'ticket_secrets_set',
  'ticket_delete', 'tickets_batch_delete', 'cleanup_workspaces', 'cleanup_orphans',
  'platform_set_paused', 'budget_update', 'settings_update', 'ssh_manage', 'wechat_qr_logout',
  'ai_tool_install', 'pi_apply', 'pi_remove', 'devenv_apply', 'devenv_remove',
  'project_delete', 'project_restore', 'project_snapshot_delete',
  'security_delete_engagement',
] as const

function unique(base: readonly string[], extra: readonly string[]): string[] {
  const seen = new Set<string>(base)
  for (const item of extra) seen.add(item)
  return [...seen]
}

export interface BuildDirectorToolOptions {
  userMessage?: string
  focusDomains?: readonly string[]
  compact?: boolean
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

  const domainText = `${opts?.userMessage ?? ''} ${(opts?.focusDomains ?? []).join(' ')}`
  const showSecurity = !opts?.compact || /(?:pentest|defense|security|漏洞|渗透|扫描|红队|防御|加固|owasp|appsec)/i.test(domainText)
  const allowAction = (name: string): boolean => {
    if (!showSecurity && /^(?:pentest_|security_)/.test(name)) return false
    return true
  }

  return [
    {
      name: 'platform_query',
      description: '只读查询整个 SuperAgent 控制台与已加载插件的任意数据（总览/多引擎舰队与推荐模型 runner_models/宿主机安全目录浏览 host_dirs/系统/插件/孤儿目录/多AI工具与Pi版本/开发环境/工单与交付物/费用/日志/决策/项目源码与快照Diff/记忆与技能/定时调度/全部系统设置/模型与通道连通性测试/密钥元数据/SSH/联网搜索）。',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: unique(BASE_QUERY_ACTIONS, extraQueries).filter(allowAction),
            description: '要执行的查询动作名',
          },
          params_json: {
            type: 'string',
            description: '参数 JSON 对象字符串（无参数时传 "{}"），例如 {"status":"open","limit":20} 或 {"section":"director"}',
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
            enum: unique(BASE_SUBSYSTEM_ACTIONS, extraActions).filter(allowAction),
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
            enum: [
              'host_inspect', 'host_logs', 'host_files', 'host_read_file', 'host_processes',
              'service_status', 'service_list', 'host_net_diag', 'host_http_probe',
              'podman_ps', 'podman_images', 'podman_logs', 'proxy_status',
              'host_exec', 'host_write_file', 'host_edit_file', 'host_kill_process',
              'service_control', 'podman_action', 'proxy_control', 'ssh_exec',
            ],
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
            enum: unique(BASE_HIGH_RISK_ACTIONS, extraHighRisk).filter(allowAction),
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

export const DIRECTOR_TOOL_DEFINITIONS: readonly ToolDefinition[] = buildDirectorToolDefinitions()
