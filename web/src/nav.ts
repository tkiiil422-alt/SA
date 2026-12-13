/**
 * 商业级统一应用导航注册表（单一真相源）。
 *
 * 桌面侧边栏、移动端底部导航栏、子域上下文切换条、全部功能抽屉与 ⌘K 全局命令面板
 * 全部由本文件统一派生，彻底消除多处手写菜单不同步、入口重复与图标缺失问题。
 */

export type NavDomainId = 'core' | 'tasks' | 'capabilities' | 'infra' | 'security'

export interface NavItem {
  key: string
  label: string
  shortLabel: string
  desc: string
  icon: string
  group: '核心工作区' | '任务与编排' | '能力与记忆' | '基础设施与运维' | '安全工作台'
  domain: NavDomainId
  keywords: string
  /** 子页主标题（用于路由保护/空态等与导航短标题有差异的场景，缺省回退 label） */
  pageHeading?: string
  /** 若受插件开关控制，关联插件 ID */
  pluginGuard?: string
}

export const NAV_ITEMS: readonly NavItem[] = [
  // 核心工作区
  {
    key: 'director',
    label: 'GY 智能体',
    shortLabel: 'GY 智能体',
    desc: 'GY 智能体主对话、微信/QQ/飞书/网页智能体对话渠道与实时执行态势',
    icon: 'director',
    group: '核心工作区',
    domain: 'core',
    keywords: 'director ai assistant gy sa 智能体 总控 助手 飞书 微信 qq 网页 对话渠道 指挥',
  },
  {
    key: 'workbench',
    label: '多引擎工作台',
    shortLabel: '工作台',
    desc: 'Claude Code / Codex / Pi / Script 实时流、终端、Diff 与预览',
    icon: 'workbench',
    group: '核心工作区',
    domain: 'core',
    keywords: 'workbench orca claude codex pi live stream 实时 监控 工作台 对比 直播',
  },
  {
    key: 'hub',
    label: '能力中心',
    shortLabel: '能力',
    desc: '智能体对话渠道（微信/QQ/飞书/网页）、Skill 技能、MCP 能力与记忆自动化',
    icon: 'hub',
    group: '能力与记忆',
    domain: 'capabilities',
    keywords: 'hub channel skill mcp plugin preset 能力中心 对话渠道 微信 qq 飞书 技能 插件 预设 引擎',
  },

  // 任务与编排
  {
    key: 'tickets',
    label: '全部任务',
    shortLabel: '任务',
    desc: '筛选、搜索、审批与批量管理所有 AI 执行工单',
    icon: 'tickets',
    group: '任务与编排',
    domain: 'tasks',
    keywords: 'tickets list 工单 任务 审批',
  },
  {
    key: 'missions',
    label: 'DAG 任务计划',
    shortLabel: 'DAG 计划',
    desc: '多步骤可视化依赖图编排、审批闸门与断点续跑',
    icon: 'missions',
    group: '任务与编排',
    domain: 'tasks',
    keywords: 'missions dag workflow graph plan 计划 编排 审批 流程图',
    pluginGuard: 'missions',
  },
  {
    key: 'projects',
    label: '项目库',
    shortLabel: '项目',
    desc: '上传源码压缩包、GitHub 同步、Worktree 隔离与快照回滚',
    icon: 'projects',
    group: '任务与编排',
    domain: 'tasks',
    keywords: 'projects repo github 代码 项目 快照',
  },
  {
    key: 'schedules',
    label: '定时与巡检',
    shortLabel: '定时巡检',
    desc: 'Cron 定时派单、GY 智能体主动巡检与零 Token HTTP 监控',
    icon: 'schedules',
    group: '任务与编排',
    domain: 'tasks',
    keywords: 'schedule cron watch 定时 巡检 监控 调度',
    pluginGuard: 'scheduler',
  },
  {
    key: 'councils',
    label: '多角色会商',
    shortLabel: '会商',
    desc: '多角色 AI 协作讨论并输出可执行任务书',
    icon: 'councils',
    group: '任务与编排',
    domain: 'tasks',
    keywords: 'councils 讨论 会商 智囊',
  },
  {
    key: 'today',
    label: '今日概览',
    shortLabel: '今日',
    desc: '今日工位负载、待拍板事项、预算水位与交付摘要',
    icon: 'today',
    group: '任务与编排',
    domain: 'tasks',
    keywords: 'today home overview 首页 今日 总览',
  },
  {
    key: 'new',
    label: '直接派任务',
    shortLabel: '派任务',
    desc: '选择模型、执行引擎、项目与目标条件快速创建工单',
    icon: 'new',
    group: '任务与编排',
    domain: 'tasks',
    keywords: 'new task ask 新建 派单 发任务',
  },

  // 能力与记忆
  {
    key: 'memory',
    label: '记忆与进化',
    shortLabel: '记忆进化',
    desc: '主人意图画像、三层长期记忆、技能 SOP 与自进化评测',
    icon: 'memory',
    group: '能力与记忆',
    domain: 'capabilities',
    keywords: 'memory skill sop evolution 记忆 技能 复盘 进化 评测',
    pluginGuard: 'memory-skills',
  },
  {
    key: 'usage',
    label: '花费统计',
    shortLabel: '花费',
    desc: '今日 / 7 天 / 30 天模型成本归因、缓存命中与 CSV 导出',
    icon: 'usage',
    group: '能力与记忆',
    domain: 'capabilities',
    keywords: 'usage cost csv export 花费 账单 统计 导出',
  },

  // 基础设施与运维
  {
    key: 'devenv',
    label: '共享开发环境',
    shortLabel: '共享环境',
    desc: '跨工单共享缓存、容器开发底座镜像与宿主机工具链',
    icon: 'devenv',
    group: '基础设施与运维',
    domain: 'infra',
    keywords: 'devenv cache docker podman 环境 缓存 开发 镜像',
  },
  {
    key: 'terminal',
    label: '受控调试终端',
    shortLabel: '终端',
    desc: '在线诊断宿主机或 Podman 容器，输出自动脱敏审计',
    icon: 'terminal',
    group: '基础设施与运维',
    domain: 'infra',
    keywords: 'terminal shell exec console podman 终端 命令行 调试',
  },
  {
    key: 'remote',
    label: '远程执行节点',
    shortLabel: '远程节点',
    desc: '多机分布式 Worker 注册、租约领取与作业队列管理',
    icon: 'remote',
    group: '基础设施与运维',
    domain: 'infra',
    keywords: 'remote nodes worker cluster 远程 节点 集群 分布式',
    pluginGuard: 'remote-nodes',
  },
  {
    key: 'connections',
    label: '连接中心',
    shortLabel: '连接中心',
    desc: '微信、飞书、QQ、邮箱、GitHub、网页预览与 SSH 集中联通测试',
    icon: 'connections',
    group: '基础设施与运维',
    domain: 'infra',
    keywords: 'connections wechat email feishu qq ssh github 微信 邮箱 飞书 连接',
  },
  {
    key: 'secrets',
    label: '密钥库',
    shortLabel: '密钥库',
    desc: '加密凭据托管、按工单授权与 AI 申请审批',
    icon: 'secrets',
    group: '基础设施与运维',
    domain: 'infra',
    keywords: 'secrets vault 密钥 凭据',
  },
  {
    key: 'tools',
    label: 'AI 工具版本',
    shortLabel: '工具版本',
    pageHeading: 'AI 工具版本管理',
    desc: '统一管理 Claude Code、Codex、AGY、Pi（宿主机与容器镜像）与 OpenCode 的检测、安装、参数兼容与升级',
    icon: 'tools',
    group: '基础设施与运维',
    domain: 'infra',
    keywords: 'tools cli version pi claude codex opencode agy antigravity upgrade 工具 版本 升级 镜像',
  },
  {
    key: 'system',
    label: '系统与备份',
    shortLabel: '系统备份',
    desc: '运行脉搏、接单开关、工作区清理、备份下载与一键恢复',
    icon: 'system',
    group: '基础设施与运维',
    domain: 'infra',
    keywords: 'system backup restore cleanup 系统 备份 恢复 清理',
  },
  {
    key: 'events',
    label: '事件流',
    shortLabel: '事件流',
    desc: '系统问题总结、运行日志与关键操作审计追踪',
    icon: 'events',
    group: '基础设施与运维',
    domain: 'infra',
    keywords: 'events audit log issues 事件 审计 系统问题总结 反馈 故障',
  },
  {
    key: 'decisions',
    label: '判断记录',
    shortLabel: '判断记录',
    desc: '自动受理策略、授权等级与忽略原因追踪',
    icon: 'decisions',
    group: '基础设施与运维',
    domain: 'infra',
    keywords: 'decisions policy 判断 受理',
  },
  {
    key: 'settings',
    label: '系统设置',
    shortLabel: '设置',
    desc: 'GY 智能体、模型健康、外部 MCP、Webhook、对话渠道、预算与 API Key',
    icon: 'settings',
    group: '基础设施与运维',
    domain: 'infra',
    keywords: 'settings config mcp webhook api key 设置 配置 模型',
  },

  // 安全工作台
  {
    key: 'defense',
    label: '防御工作台',
    shortLabel: '防御加固',
    desc: '应用安全代码审查、配置基线核查与最小侵入加固',
    icon: 'defense',
    group: '安全工作台',
    domain: 'security',
    keywords: 'defense hardening appsec code review security 防御 加固 安全',
    pluginGuard: 'pentest',
  },
  {
    key: 'pentest',
    label: '渗透工作台',
    shortLabel: '渗透测试',
    desc: '授权内部红队测试、源码快扫、OWASP 剧本与漏洞闭环',
    icon: 'pentest',
    group: '安全工作台',
    domain: 'security',
    keywords: 'pentest redteam security 漏洞 渗透 红队 扫描',
    pluginGuard: 'pentest',
  },
]

/** 常用子设置直达入口（供 ⌘K 命令面板精准跳转）。 */
export const EXTRA_CMD_SHORTCUTS: readonly { label: string; hint: string; href: string; keywords: string }[] = [
  { label: '能力中心 · 智能体对话渠道', hint: '统一管理微信 / QQ / 飞书 / 网页对话渠道状态', href: '#/hub?tab=channels', keywords: 'channel wechat qq feishu web 对话渠道 微信 飞书 网页' },
  { label: '能力中心 · Skill 技能', hint: '管理内置与自定义 Skill 技能与热开关', href: '#/hub?tab=skills', keywords: 'skill sop 技能 能力中心' },
  { label: '能力中心 · MCP 能力', hint: '探测与开关 HTTP / SSE / stdio 外部 MCP 服务', href: '#/hub?tab=mcp', keywords: 'mcp tools server stdio http sse 外部工具' },
  { label: '设置 · 模型与熔断健康', hint: '服务商、默认模型、可用率与熔断重置', href: '#/settings/models', keywords: 'models provider health circuit 模型 健康 熔断' },
  { label: '设置 · GY 智能体策略', hint: 'GY 智能体模型、失败重试、主动汇报与高危确认', href: '#/settings/director', keywords: 'director settings retry gy sa 智能体 总控 设置 重试' },
  { label: '设置 · 外部 MCP 工具', hint: '配置 HTTP / SSE / stdio 外部 MCP 服务', href: '#/settings/mcp', keywords: 'mcp tools server stdio http sse 外部工具' },
  { label: '设置 · Webhook 联动', hint: 'GitHub/监控告警入站触发与多平台出站推送', href: '#/settings/webhooks', keywords: 'webhook github alert dingtalk slack feishu 推送 告警' },
  { label: '设置 · 账号口令与 API Key', hint: '修改登录口令与创建分权作用域 API Key', href: '#/settings/account', keywords: 'api key token password scope auth 密钥 令牌 密码 口令' },
  { label: '设置 · 费用预算上限', hint: '单工单与每日美元预算拦截配置', href: '#/settings/budget', keywords: 'budget cost limit 费用 预算 上限' },
]

/** 桌面左侧边栏常驻分组（单一真相源，消除 AppShell 重复硬编码）。 */
export const SIDEBAR_SECTIONS: readonly { title: string; keys: readonly string[] }[] = [
  { title: '工作区', keys: ['director', 'workbench', 'hub'] },
  { title: '任务与编排', keys: ['tickets', 'missions', 'projects', 'schedules'] },
  { title: '平台与运维', keys: ['memory', 'devenv', 'terminal', 'settings'] },
]

export const SIDEBAR_PRIMARY_KEYS: ReadonlySet<string> = new Set(SIDEBAR_SECTIONS.flatMap(sec => sec.keys))

export const NAV_GROUPS_ORDER: readonly NavItem['group'][] = [
  '核心工作区',
  '任务与编排',
  '能力与记忆',
  '基础设施与运维',
  '安全工作台',
]

export const DOMAIN_META: Record<NavDomainId, { label: string; keys: string[] }> = {
  core: { label: '工作台', keys: ['director', 'workbench'] },
  tasks: { label: '任务与编排', keys: ['tickets', 'today', 'missions', 'projects', 'schedules', 'councils', 'new'] },
  capabilities: { label: '能力与进化', keys: ['hub', 'memory', 'usage'] },
  infra: { label: '运维与设置', keys: ['devenv', 'tools', 'remote', 'terminal', 'connections', 'secrets', 'system', 'events', 'decisions', 'settings'] },
  security: { label: '安全工作台', keys: ['defense', 'pentest'] },
}

export const NAV_BY_KEY: Record<string, NavItem> = Object.fromEntries(NAV_ITEMS.map(item => [item.key, item]))

export function isNavVisible(item: NavItem, disabledPlugins: ReadonlySet<string>): boolean {
  return !item.pluginGuard || !disabledPlugins.has(item.pluginGuard)
}

export function getPageLabel(key: string, isTicketDetail: boolean): string {
  if (isTicketDetail) return '任务详情'
  if (key === 'more') return '全部功能'
  return NAV_BY_KEY[key]?.label ?? 'GY 智能体'
}

export function getNavPageHeading(item: NavItem): string {
  return item.pageHeading ?? item.label
}

export function getDomainTabs(key: string, isTicketDetail: boolean, disabledPlugins: ReadonlySet<string>): NavItem[] {
  const domainId: NavDomainId | undefined = isTicketDetail ? 'tasks' : NAV_BY_KEY[key]?.domain
  if (!domainId || domainId === 'core') return []
  return DOMAIN_META[domainId].keys
    .map(k => NAV_BY_KEY[k])
    .filter((item): item is NavItem => Boolean(item) && isNavVisible(item, disabledPlugins))
}
