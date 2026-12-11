/**
 * Ghosyn 宠物智能认知大脑引擎（Zero-Latency Ops Intelligence）：
 * 1. 多维系统健康评分与根因自愈行动推演 `evaluateSystemHealth()`（0-100 分 + S/A/B/C/D 等级 + 一键修复剧本）；
 * 2. 零 Token 本地自然语言意图解析器 `parseLocalPetIntent()`（支持导航、主题、专注、巡游、熔断重置、体检、快速派单）；
 * 3. 斜杠命令补全字典 `PET_SLASH_COMMANDS` 与零 Token 结构化实时简报 `buildDailyBriefing()`；
 * 4. 5 阶成长进化等级体系 `computePetLevel()` 与 3 种可切换人设语料引擎 `formatPersonaCopy()`；
 * 5. 安全页面划选文本上下文感知 `extractSelectionSnippet()`。
 */
import type { LiveBoardSnapshot } from '../../../../src/shared/api-types.ts'
import type {
  PetHealthReport,
  PetInsight,
  PetLocalIntent,
  PetPageContext,
  PetPersona,
  PetStatusView,
} from './types'

export interface PetSlashCommand {
  cmd: string
  label: string
  desc: string
  zeroToken?: boolean
  insert: string
  autoRun?: boolean
}

export const PET_SLASH_COMMANDS: readonly PetSlashCommand[] = [
  { cmd: '/状态', label: '平台实时状态', desc: '零 Token 查询工位、引擎与通道态势', zeroToken: true, insert: '/状态', autoRun: true },
  { cmd: '/诊断', label: '智能系统体检', desc: '零 Token 生成健康评分与一键自愈简报', zeroToken: true, insert: '/诊断', autoRun: true },
  { cmd: '/计划', label: '活跃 DAG 计划', desc: '列出当前执行中或待审批任务编排', zeroToken: true, insert: '/计划', autoRun: true },
  { cmd: '/派单', label: '原地极速派单', desc: '格式：/派单 <任务内容>，直接创建工单', zeroToken: true, insert: '/派单 ', autoRun: false },
  { cmd: '/审批', label: '打开待办审批', desc: '切至待办分区原地批复高危/密钥/DAG', zeroToken: true, insert: '/审批', autoRun: true },
  { cmd: '/工作台', label: '进入多引擎工作台', desc: '直接跳转多引擎实时执行与 Diff 面板', zeroToken: true, insert: '/工作台', autoRun: true },
  { cmd: '/专注', label: '切换专注免打扰', desc: '静默非紧急气泡并暂停自动巡游', zeroToken: true, insert: '/专注', autoRun: true },
  { cmd: '/熔断重置', label: '重置全部熔断', desc: '一键解除模型熔断冷却并恢复调用', zeroToken: true, insert: '/熔断重置', autoRun: true },
  { cmd: '/清屏', label: '清空快问记录', desc: '清除当前随身对话流缓存', zeroToken: true, insert: '/清屏', autoRun: true },
]

export const PET_PERSONA_META: Record<PetPersona, { label: string; tag: string; desc: string }> = {
  pro: { label: '专业精简', tag: '工程直给', desc: '数据先行、低打扰、直给根因与行动建议' },
  cheerful: { label: '元气伙伴', tag: '温暖陪伴', desc: '有温度的进度鼓励、里程碑庆祝与互动回应' },
  architect: { label: '首席架构师', tag: '犀利排障', desc: '紧盯瓶颈、风险边界、预算效率与稳定性' },
}

const LEVEL_STEPS: ReadonlyArray<{ level: number; minXp: number; title: string; aura: string }> = [
  { level: 1, minXp: 0, title: '见习幽灵', aura: '微光感应' },
  { level: 2, minXp: 60, title: '敏捷哨兵', aura: '脉冲巡航' },
  { level: 3, minXp: 180, title: '战术副官', aura: '双轨协同' },
  { level: 4, minXp: 420, title: '架构领航员', aura: '全域透视' },
  { level: 5, minXp: 880, title: '量子共鸣体', aura: '超频守护' },
]

export interface PetLevelInfo {
  level: number
  title: string
  aura: string
  xp: number
  nextXp: number | null
  progressPct: number
}

export function computePetLevel(xp: number): PetLevelInfo {
  const safeXp = Math.max(0, Math.floor(Number.isFinite(xp) ? xp : 0))
  let cur = LEVEL_STEPS[0]!
  let next: (typeof LEVEL_STEPS)[number] | null = null
  for (let i = 0; i < LEVEL_STEPS.length; i += 1) {
    if (safeXp >= LEVEL_STEPS[i]!.minXp) {
      cur = LEVEL_STEPS[i]!
      next = LEVEL_STEPS[i + 1] ?? null
    }
  }
  const progressPct = next
    ? Math.min(100, Math.max(0, Math.round(((safeXp - cur.minXp) / Math.max(1, next.minXp - cur.minXp)) * 100)))
    : 100
  return {
    level: cur.level,
    title: cur.title,
    aura: cur.aura,
    xp: safeXp,
    nextXp: next ? next.minXp : null,
    progressPct,
  }
}

/** 根据人设与互动类型生成带个性的反馈文案。 */
export function formatPersonaCopy(
  persona: PetPersona,
  kind: 'pet_tap' | 'idle_greet' | 'celebrate' | 'focus_on' | 'healed',
  contextText?: string,
): string {
  if (kind === 'pet_tap') {
    if (persona === 'cheerful') return '嘿嘿被摸头啦，能量满格继续守护工作台！'
    if (persona === 'architect') return '状态校准完毕，全链路延迟正常，随时听令。'
    return '收到互动信号，随身工作舱待命。'
  }
  if (kind === 'celebrate') {
    const base = contextText || '任务已完成'
    if (persona === 'cheerful') return `${base}，漂亮拿下！`
    if (persona === 'architect') return `${base}，建议抽空复核 Diff 与单测覆盖。`
    return base
  }
  if (kind === 'focus_on') {
    if (persona === 'cheerful') return '已切入静音专注模式，只在紧急时刻轻声叫你。'
    if (persona === 'architect') return '专注屏蔽已激活：阻断低优噪音，仅保留 P0 告警。'
    return '已进入专注免打扰模式（静默闲聊气泡与自动巡游）。'
  }
  if (kind === 'healed') {
    if (persona === 'cheerful') return contextText || '隐患已一键扫除，系统恢复丝滑！'
    if (persona === 'architect') return contextText || '故障节点已重置，请观察下一轮吞吐。'
    return contextText || '自愈操作已完成。'
  }
  if (persona === 'cheerful') return '工位平稳顺畅，选中任何报错点我就能秒分析~'
  if (persona === 'architect') return '系统基线健康，按 Ctrl+Shift+G 或右键可调起极速指挥环。'
  return '全站态势正常，随时待命。'
}

/**
 * 综合评估全平台运行健康度（0-100），输出优先级排序的根因洞察与一键自愈剧本。
 */
export function evaluateSystemHealth(
  board?: LiveBoardSnapshot,
  status?: PetStatusView,
): PetHealthReport {
  if (!board) {
    return {
      score: 100,
      grade: 'A',
      tone: 'ok',
      summary: '等待实时态势流接入，接入后自动启动全域智能诊断。',
      insights: [],
    }
  }

  let score = 100
  const insights: PetInsight[] = []

  // 1. 上游模型异常（最严重）
  if (board.upstream && board.upstream.ok === false) {
    score -= 30
    const errMsg = (board.upstream as { error?: string }).error || '上游默认模型连接不可用'
    insights.push({
      id: 'ins:upstream',
      severity: 'critical',
      category: 'model',
      title: '上游模型连通异常',
      detail: errMsg,
      actionLabel: '排查模型配置',
      actionKind: 'navigate',
      actionPayload: '#/settings/models',
    })
  }

  // 2. 模型熔断器开启
  const openCircuits = board.modelHealth?.openCircuits ?? []
  if (openCircuits.length > 0) {
    score -= Math.min(28, 14 * openCircuits.length)
    insights.push({
      id: 'ins:circuits',
      severity: 'critical',
      category: 'model',
      title: `${openCircuits.length} 个模型触发熔断冷却`,
      detail: `${openCircuits.map(c => c.ref).slice(0, 3).join('、')}${openCircuits[0]?.lastError ? `（${openCircuits[0]!.lastError.slice(0, 48)}）` : ''}`,
      actionLabel: '一键重置熔断',
      actionKind: 'reset_circuits',
    })
  }

  // 3. 宿主机磁盘/内存/CPU 高压
  const host = board.host
  if (host) {
    if (typeof host.diskFreeGb === 'number' && host.diskFreeGb < 5) {
      score -= 24
      insights.push({
        id: 'ins:disk',
        severity: 'critical',
        category: 'host',
        title: `磁盘空间危急（剩余 ${host.diskFreeGb.toFixed(1)} GB）`,
        detail: '建议立即前往系统备份与清理页释放旧工单工作区与缓存。',
        actionLabel: '前往清理',
        actionKind: 'navigate',
        actionPayload: '#/system',
      })
    } else if (typeof host.diskFreeGb === 'number' && host.diskFreeGb < 15) {
      score -= 8
      insights.push({
        id: 'ins:disk_warn',
        severity: 'warn',
        category: 'host',
        title: `磁盘余量偏低（${host.diskFreeGb.toFixed(1)} GB）`,
        detail: '持续运行容器或多项目快照可能触达阈值，建议定期清理。',
        actionLabel: '查看空间',
        actionKind: 'navigate',
        actionPayload: '#/system',
      })
    }
    if (host.memUsedPct >= 90) {
      score -= 16
      insights.push({
        id: 'ins:mem',
        severity: 'critical',
        category: 'host',
        title: `宿主机内存高压（${host.memUsedPct}%）`,
        detail: '高内存占用可能导致容器或执行器 OOM，建议检查在跑工位。',
        actionLabel: '查看工位',
        actionKind: 'open_tab',
        actionPayload: 'fleet',
      })
    } else if (host.memUsedPct >= 80) {
      score -= 7
      insights.push({
        id: 'ins:mem_warn',
        severity: 'warn',
        category: 'host',
        title: `内存使用率较高（${host.memUsedPct}%）`,
        detail: '建议控制同时并发的多引擎工位数量以保持流畅。',
        actionLabel: '看工位负载',
        actionKind: 'open_tab',
        actionPayload: 'fleet',
      })
    }
    if (host.cpuCount > 0 && host.load1 > host.cpuCount * 1.5) {
      score -= 8
      insights.push({
        id: 'ins:cpu',
        severity: 'warn',
        category: 'host',
        title: `CPU 负载偏高（${host.load1.toFixed(2)} / ${host.cpuCount}c）`,
        detail: '检测到高并发计算或编译任务，前端已自动启用渲染隔离保流畅。',
        actionLabel: '监控详情',
        actionKind: 'navigate',
        actionPayload: '#/system',
      })
    }
  }

  // 4. 预算水位监控
  const budgetPct = (board.usage?.budgetUsedPct ?? 0) * 100
  if (board.usage?.budgetEnabled && budgetPct >= 100) {
    score -= 20
    insights.push({
      id: 'ins:budget_100',
      severity: 'critical',
      category: 'budget',
      title: '今日预算已触顶（100%）',
      detail: `已花费 $${(board.usage.todayUsd ?? 0).toFixed(2)}，后续新模型调用将被拦截。`,
      actionLabel: '调整预算',
      actionKind: 'navigate',
      actionPayload: '#/settings/budget',
    })
  } else if (board.usage?.budgetEnabled && budgetPct >= 80) {
    score -= 9
    insights.push({
      id: 'ins:budget_80',
      severity: 'warn',
      category: 'budget',
      title: `今日预算已用 ${Math.round(budgetPct)}%`,
      detail: '建议优先使用零 Token 指令或切换轻量模型完成常规巡检。',
      actionLabel: '查看花费',
      actionKind: 'navigate',
      actionPayload: '#/usage',
    })
  }

  // 5. 待人工审批与阻塞工单积压
  const approvalsCount = status?.approvalsCount ?? (board.approvals?.total ?? 0)
  const needsCount = board.tickets?.needsPerson ?? 0
  const totalNeeds = approvalsCount + needsCount
  if (totalNeeds > 0) {
    score -= Math.min(18, 5 + totalNeeds * 3)
    insights.push({
      id: 'ins:approvals',
      severity: 'warn',
      category: 'approval',
      title: `有 ${totalNeeds} 项决策等待拍板`,
      detail: '无需离开当前页，在随身舱「待办」Tab 即可一键审批、授密钥或回复阻塞工单。',
      actionLabel: '原地处理',
      actionKind: 'open_tab',
      actionPayload: 'approvals',
    })
  }

  // 6. 近期失败工单
  const failedTickets = (board.ended ?? []).filter(t => t.outcome === 'failed')
  if (failedTickets.length > 0) {
    score -= Math.min(14, failedTickets.length * 6)
    const latest = failedTickets[0]!
    insights.push({
      id: `ins:fail:${latest.id}`,
      severity: 'warn',
      category: 'ticket',
      title: `近期有 ${failedTickets.length} 条工单执行失败`,
      detail: `最近失败：「${latest.title.slice(0, 28)}」，可一键重跑或让 SA 助手分析报错根因。`,
      actionLabel: 'SA 诊断失败',
      actionKind: 'ask_copilot',
      actionPayload: `请帮我排查失败工单 ${latest.id}（${latest.title}）的失败根因，并给出最小修复建议。`,
    })
  }

  // 7. 定时巡检报错
  const schedErrs = board.schedules?.recentErrors ?? []
  if (schedErrs.length > 0) {
    score -= Math.min(10, schedErrs.length * 5)
    const sc = schedErrs[0]!
    insights.push({
      id: `ins:sched:${sc.id}`,
      severity: 'warn',
      category: 'schedule',
      title: `定时巡检「${sc.name}」上次异常`,
      detail: sc.lastSummary || '检测到巡检运行报错，可立即重跑验证恢复情况。',
      actionLabel: '立即重跑',
      actionKind: 'rerun_schedule',
      actionPayload: sc.id,
    })
  }

  // 8. IM 通道断线
  const chanErrs = board.channels?.errors ?? []
  if (chanErrs.length > 0) {
    score -= Math.min(10, chanErrs.length * 5)
    const ch = chanErrs[0]!
    insights.push({
      id: `ins:chan:${ch.channel}`,
      severity: 'warn',
      category: 'channel',
      title: `通道 ${ch.channel} 连接异常`,
      detail: ch.message || '消息通道断开，可能遗漏飞书/QQ 指令。',
      actionLabel: ch.canReconnect ? '一键重连' : '检查连接',
      actionKind: ch.canReconnect && (ch.channel === 'feishu' || ch.channel === 'qq') ? 'reconnect_channel' : 'navigate',
      actionPayload: ch.canReconnect && (ch.channel === 'feishu' || ch.channel === 'qq') ? ch.channel : '#/connections',
    })
  }

  // 9. 调度暂停提示
  if (board.paused) {
    score -= 12
    insights.push({
      id: 'ins:paused',
      severity: 'info',
      category: 'ops',
      title: '全局任务调度当前处于暂停态',
      detail: '新派发工单会保持排队状态，需要自动执行时可一键恢复。',
      actionLabel: '恢复调度',
      actionKind: 'resume_pause',
    })
  }

  score = Math.max(5, Math.min(100, Math.round(score)))
  const grade: PetHealthReport['grade'] = score >= 95 ? 'S' : score >= 85 ? 'A' : score >= 70 ? 'B' : score >= 50 ? 'C' : 'D'
  const tone: PetHealthReport['tone'] = score >= 85 ? 'ok' : score >= 65 ? 'warn' : 'bad'

  if (insights.length === 0) {
    const used = board.slots?.used ?? 0
    const max = board.slots?.max ?? 3
    insights.push({
      id: 'ins:tip_healthy',
      severity: 'tip',
      category: 'ops',
      title: used > 0 ? `全系统高速运转中（${used}/${max} 工位）` : '平台运行丝滑健康（无告警积压）',
      detail: '小技巧：在页面划选任意报错日志即可浮现「问 Ghosyn」快捷条，或右键宠物呼出极速指挥环。',
      actionLabel: '快问 SA',
      actionKind: 'open_tab',
      actionPayload: 'copilot',
    })
  }

  const summary = tone === 'ok'
    ? `系统健康 ${score} 分（${grade} 级），核心引擎与通道运行平稳。`
    : tone === 'warn'
      ? `系统健康 ${score} 分（${grade} 级），发现 ${insights.filter(i => i.severity !== 'tip').length} 项建议处置项。`
      : `系统健康 ${score} 分（${grade} 级），存在高优异常需要立即介入。`

  return { score, grade, tone, summary, insights }
}

/**
 * 本地零 Token 意图解析器：在请求大模型之前秒级识别高频控制、导航、主题与极速派单指令。
 */
export function parseLocalPetIntent(raw: string): PetLocalIntent | null {
  const text = raw.trim()
  if (!text) return null
  const low = text.toLowerCase()

  // 1. 精确斜杠快捷命令
  if (low === '/诊断' || low === '/体检' || low === '/health' || low === '/brief') {
    return { kind: 'briefing', label: '生成实时零 Token 诊断简报' }
  }
  if (low === '/清屏' || low === '/clear') {
    return { kind: 'clear_chat', label: '清空随身对话记录' }
  }
  if (low === '/审批' || low === '/待办' || low === '/approvals') {
    return { kind: 'open_tab', tab: 'approvals', label: '切换到待办与审批' }
  }
  if (low === '/工位' || low === '/fleet') {
    return { kind: 'open_tab', tab: 'fleet', label: '切换到活跃工位监控' }
  }
  if (low === '/脉搏' || low === '/pulse') {
    return { kind: 'open_tab', tab: 'pulse', label: '切换到系统脉搏' }
  }
  if (low === '/洞察' || low === '/insights') {
    return { kind: 'open_tab', tab: 'insights', label: '切换到智能洞察大脑' }
  }
  if (low === '/工作台' || low === '/workbench') {
    return { kind: 'navigate', href: '#/workbench', label: '进入多引擎工作台' }
  }
  if (low === '/专注' || low === '/focus') {
    return { kind: 'pet_mode', mode: 'focus', label: '进入专注免打扰模式' }
  }
  if (low === '/熔断重置' || low === '/reset-circuits') {
    return { kind: 'reset_circuits', label: '重置全部模型熔断器' }
  }

  // 2. 极速原地派单：`/派单 <任务>` 或 `新建任务：<内容>`
  const dispatchMatch = /^(?:\/派单|\/dispatch|新建任务[:：]|派发任务[:：]|派单[:：])\s*(.+)$/i.exec(text)
  if (dispatchMatch && dispatchMatch[1]!.trim()) {
    return { kind: 'quick_dispatch', prompt: dispatchMatch[1]!.trim(), label: '极速创建工作台工单' }
  }

  // 3. 仅在短句（<= 20 字）下识别本地操控自然语言，避免误拦正常复杂对话提问
  if (text.length > 22) return null

  if (/^(切换?|换到?|开启?)(暗夜|曜石|纯黑|obsidian)/.test(low)) {
    return { kind: 'theme', mode: 'obsidian', label: '切换至暗夜曜石主题' }
  }
  if (/^(切换?|换到?|开启?)(亮色|浅色|白天|晴空|light)/.test(low)) {
    return { kind: 'theme', mode: 'light', label: '切换至晴空工程主题' }
  }
  if (/^(切换?|换到?|开启?)(钛灰|深灰|默认主题|carbon)/.test(low)) {
    return { kind: 'theme', mode: 'carbon', label: '切换至钛灰工作站主题' }
  }
  if (/^(开启?|进入)专注/.test(low) || low === '免打扰') {
    return { kind: 'pet_mode', mode: 'focus', label: '开启专注免打扰模式' }
  }
  if (/^(退出|关闭)专注/.test(low) || /^(开启?|恢复)巡游/.test(low)) {
    return { kind: 'pet_mode', mode: 'smart_roam', label: '恢复智能巡游模式' }
  }
  if (/^(停止|暂停|关闭)巡游/.test(low) || low === '停靠静驻') {
    return { kind: 'pet_mode', mode: 'docked', label: '切换为停靠静驻模式' }
  }
  if (/^(静音|关闭?声音|关闭?提示音)/.test(low)) {
    return { kind: 'toggle_sound', enabled: false, label: '关闭宠物提示音' }
  }
  if (/^(开启?声音|开启?提示音)/.test(low)) {
    return { kind: 'toggle_sound', enabled: true, label: '开启宠物提示音' }
  }
  if (/^(重置熔断|解除熔断|恢复模型熔断)/.test(low)) {
    return { kind: 'reset_circuits', label: '一键重置全部模型熔断' }
  }
  if (/^(系统体检|健康检查|帮我体检|诊断一下)/.test(low)) {
    return { kind: 'briefing', label: '生成实时系统健康体检' }
  }
  if (/^(新开对话|新建对话|开新聊天)/.test(low)) {
    return { kind: 'new_chat', label: '新开 SA 助手对话' }
  }
  if (/^(命令面板|全局搜索|打开搜索)/.test(low)) {
    return { kind: 'open_cmd', label: '打开全局命令面板' }
  }

  // 短句页面直达
  const navRules: Array<[RegExp, string, string]> = [
    [/^(去|打开|进入)(多引擎)?工作台$/, '#/workbench', '多引擎工作台'],
    [/^(去|打开|进入)(全部)?(任务|工单)(列表)?$/, '#/tickets', '全部任务'],
    [/^(去|打开|进入)(dag|任务)?计划$/, '#/missions', 'DAG 任务计划'],
    [/^(去|打开|进入)项目(库)?$/, '#/projects', '项目库'],
    [/^(去|打开|进入)(定时|巡检)(任务)?$/, '#/schedules', '定时与巡检'],
    [/^(去|打开|进入)(能力|插件)(中心)?$/, '#/hub', '能力与插件'],
    [/^(去|打开|进入)(长期)?记忆(进化)?$/, '#/memory', '记忆与进化'],
    [/^(去|打开|进入)(调试)?终端$/, '#/terminal', '受控调试终端'],
    [/^(去|打开|进入)密钥(库)?$/, '#/secrets', '密钥库'],
    [/^(去|打开|进入)(系统)?设置$/, '#/settings', '系统设置'],
    [/^(去|打开|进入)(系统|主机)监控$/, '#/system', '系统与备份'],
    [/^(去|打开|进入)事件(流|日志)$/, '#/events', '事件流'],
    [/^(去|打开|进入)花费(统计)?$/, '#/usage', '花费统计'],
  ]
  for (const [re, href, label] of navRules) {
    if (re.test(low)) return { kind: 'navigate', href, label: `前往${label}` }
  }

  return null
}

/** 零 Token 生成结构化实时平台诊断简报（毫秒响应，不消耗 API 费用）。 */
export function buildDailyBriefing(
  board: LiveBoardSnapshot | undefined,
  health: PetHealthReport,
  pageCtx: PetPageContext,
): string {
  if (!board) return '当前尚未接入实时看板数据，请稍候片刻重试。'
  const used = board.slots?.used ?? 0
  const max = board.slots?.max ?? 3
  const running = board.tickets?.running ?? 0
  const ended = board.tickets?.endedToday ?? 0
  const usd = (board.usage?.todayUsd ?? 0).toFixed(2)
  const budgetNote = board.usage?.budgetEnabled && board.usage?.dailyBudgetUsd
    ? ` / $${board.usage.dailyBudgetUsd.toFixed(2)} (${Math.round((board.usage.budgetUsedPct ?? 0) * 100)}%)`
    : ''
  const hostNote = board.host
    ? `CPU ${board.host.load1.toFixed(2)}/${board.host.cpuCount}c · 内存 ${board.host.memUsedPct}% · 磁盘余 ${board.host.diskFreeGb.toFixed(1)} GB`
    : '宿主机指标未上报'
  const topRisks = health.insights.filter(i => i.severity !== 'tip').slice(0, 3)
  const riskLines = topRisks.length > 0
    ? topRisks.map((r, i) => `${i + 1}. **${r.title}** — ${r.detail}`).join('\n')
    : '当前未检测到阻断性故障或待办积压，运行状态极佳。'

  return [
    `### Ghosyn 零 Token 实时体检报告`,
    `- **健康评分**：\`${health.score} / 100\`（${health.grade} 级） · 当前页面：${pageCtx.pageLabel}`,
    `- **工位态势**：占用 \`${used}/${max}\` · 运行中 \`${running}\` · 今日完结 \`${ended}\` 单`,
    `- **宿主机与费用**：${hostNote} · 今日费用 \`$${usd}${budgetNote}\``,
    '',
    `**重点洞察与建议**`,
    riskLines,
  ].join('\n')
}

/** 安全提取用户当前在页面划选的文本片段（过滤输入控件及过短/过长噪音）。 */
export function extractSelectionSnippet(): string {
  if (typeof window === 'undefined' || typeof window.getSelection !== 'function') return ''
  try {
    const active = document.activeElement
    if (active && (active.tagName === 'INPUT' && (active as HTMLInputElement).type === 'password')) {
      return ''
    }
    const sel = window.getSelection()
    if (!sel || sel.isCollapsed) return ''
    const raw = sel.toString().replace(/\s+/g, ' ').trim()
    if (raw.length < 4) return ''
    return raw.length > 1400 ? `${raw.slice(0, 1400)}…` : raw
  } catch {
    return ''
  }
}
