/**
 * Ghosyn 悬浮宠物态势感知引擎：
 * 1. 修复旧状态机 3 处缺陷（auth.generated 误锁死告警、ticket.blocked 误进 alert、失败/停止工单误庆祝）；
 * 2. 融合全平台扩展态势（GY 智能体后台思考、多类待审批聚合、DAG、定时巡检、模型熔断、宿主机健康、通道异常）；
 * 3. 本地零 Token 差分事件引擎 `diffBoardEvents()`，将关键变化转化为带冷却去重的可点击行动气泡；
 * 4. 页面路由上下文解析器 `resolvePageContext()`，自动提取当前聚焦工单与动态快捷提问。
 */
import type { LiveBoardSnapshot } from '../../../../src/shared/api-types.ts'
import { classifyTool, engineMeta, normalizeEngineId, type ToolCategory } from '../../engine-meta'
import type {
  BoardDiffResult,
  GhosynPetAction,
  GhosynPetState,
  GhosynPetSubstate,
  PetBubbleItem,
  PetDeckTab,
  PetPageContext,
  PetStatusView,
} from './types'

const NON_BLOCKING_WARN_CODES = new Set(['auth.generated', 'policy.paused'])
const NEEDS_PERSON_ALERT_CODES = new Set(['ticket.blocked', 'ticket.failed', 'ticket.delivery'])

function toolCatToSubstate(cat?: ToolCategory): GhosynPetSubstate {
  switch (cat) {
    case 'term': return 'tool_term'
    case 'edit':
    case 'diff': return 'tool_edit'
    case 'read': return 'tool_read'
    case 'search': return 'tool_search'
    case 'web': return 'tool_web'
    case 'agent': return 'tool_agent'
    default: return 'none'
  }
}

/** 根据 LiveBoardSnapshot 推导宠物状态、细分语义子态、徽标与活跃引擎列表。 */
export function derivePetStatus(board?: LiveBoardSnapshot): PetStatusView {
  if (!board) {
    return {
      state: 'idle',
      substate: 'none',
      label: '待命中',
      summary: '等待实时调度数据接入…',
      engines: [],
      engineIds: [],
      primaryHref: '#/director',
      primaryLabel: 'GY 智能体',
      approvalsCount: 0,
      needsPersonCount: 0,
      directorBusyCount: 0,
      openCircuitsCount: 0,
    }
  }

  const runningSteps = board.runningSteps ?? []
  const openTickets = board.open ?? []
  const alerts = board.alerts ?? []
  const runningTickets = board.tickets?.running ?? 0
  const needsPersonTickets = board.tickets?.needsPerson ?? 0
  const directorBusyCount = board.director?.busyCount ?? 0
  const approvals = board.approvals
  const approvalsTotal = approvals?.total ?? (
    (approvals?.directorActions?.length ?? 0)
    + (approvals?.missionNodes?.length ?? 0)
    + (approvals?.secretRequests?.length ?? 0)
    + (approvals?.evolutionItems?.length ?? 0)
  )
  const openCircuits = board.modelHealth?.openCircuits ?? []
  const diskFreeGb = board.host?.diskFreeGb
  const memUsedPct = board.host?.memUsedPct ?? 0
  const budgetUsedPct = board.usage?.budgetUsedPct ?? 0

  // 提取活跃引擎列表（保留原始 runnerId 供 UI 胶囊与兼容测试匹配，同时保留规范 engineIds 供轨道品牌色着色）
  const engineIdSet = new Set<string>()
  const engineLabels: string[] = []
  const pushEngine = (raw?: string) => {
    const clean = (raw || '').trim()
    if (!clean) return
    if (!engineLabels.includes(clean)) engineLabels.push(clean)
    const norm = normalizeEngineId(clean)
    if (norm) engineIdSet.add(norm)
  }

  for (const s of runningSteps) {
    const raw = (s as { runnerId?: string; engine?: string }).runnerId || (s as { engine?: string }).engine
    if (raw) pushEngine(raw)
  }
  if (engineLabels.length === 0) {
    for (const t of openTickets) {
      if (!t.needsPerson) {
        const st = String(t.status || '').toLowerCase()
        if (st === 'open' || st === 'running' || st === 'active' || !st) {
          const raw = (t as { runnerId?: string; runner?: string }).runnerId || (t as { runner?: string }).runner
          if (raw) pushEngine(raw)
        }
      }
    }
  }
  const engineIds = [...engineIdSet]

  const firstStep = runningSteps[0]
  const activeTool = firstStep?.tool
  const activeToolInfo = activeTool ? classifyTool(activeTool) : undefined
  const upstreamError = board.upstream && board.upstream.ok === false
    ? ((board.upstream as { error?: string }).error || '上游模型连接异常')
    : ''

  // 1. 调度已暂停（最高优先级）
  if (board.paused) {
    return {
      state: 'paused',
      substate: 'none',
      label: '调度已暂停',
      summary: '全局接单已暂停，不会拉起新工位；可随时在随身舱恢复。',
      engines: engineLabels,
      engineIds,
      primaryHref: '#/system',
      primaryLabel: '系统状态',
      approvalsCount: approvalsTotal,
      needsPersonCount: needsPersonTickets,
      directorBusyCount,
      openCircuitsCount: openCircuits.length,
    }
  }

  // 2. 系统硬告警（仅 error 级别告警、上游故障、模型熔断或磁盘 < 5GB，不再被 auth.generated/ticket.blocked 误锁死）
  const hardAlerts = alerts.filter(a => {
    if (a.code && NON_BLOCKING_WARN_CODES.has(a.code)) return false
    if (a.code && NEEDS_PERSON_ALERT_CODES.has(a.code)) return false
    if (a.level === 'error') return true
    if (a.code === 'host.disk' && typeof diskFreeGb === 'number' && diskFreeGb < 5) return true
    return false
  })
  const diskCritical = typeof diskFreeGb === 'number' && diskFreeGb > 0 && diskFreeGb < 5
  if (hardAlerts.length > 0 || upstreamError || openCircuits.length > 0 || diskCritical) {
    const firstAlert = hardAlerts[0]?.text
      || upstreamError
      || (openCircuits.length > 0 ? `模型 ${openCircuits[0]!.ref} 已触发熔断冷却` : '')
      || (diskCritical ? `宿主机磁盘仅剩 ${diskFreeGb!.toFixed(1)} GB` : '检测到系统异常告警')
    const alertCount = hardAlerts.length + (upstreamError && hardAlerts.length === 0 ? 1 : 0) + openCircuits.length + (diskCritical && hardAlerts.length === 0 ? 1 : 0)
    const substate: GhosynPetSubstate = openCircuits.length > 0
      ? 'circuit_open'
      : diskCritical
        ? 'host_hot'
        : hardAlerts.some(a => a.code === 'budget.blocked')
          ? 'budget_warn'
          : 'none'
    return {
      state: 'alert',
      substate,
      label: '系统告警',
      summary: firstAlert,
      badge: alertCount > 1 ? String(Math.min(99, alertCount)) : '!',
      engines: engineLabels,
      engineIds,
      primaryHref: hardAlerts[0]?.link || (openCircuits.length > 0 ? '#/settings/models' : '#/events'),
      primaryLabel: '排查告警',
      approvalsCount: approvalsTotal,
      needsPersonCount: needsPersonTickets,
      directorBusyCount,
      openCircuitsCount: openCircuits.length,
    }
  }

  // 3. 待人工干预 / 待审批拍板（聚合阻塞工单、SA 高危确认、DAG 闸门、密钥申请、自进化审定与失败/阻塞工单告警）
  const ticketWarnAlerts = alerts.filter(a => a.code && NEEDS_PERSON_ALERT_CODES.has(a.code))
  const totalNeeds = Math.max(needsPersonTickets, ticketWarnAlerts.length) + approvalsTotal
  if (totalNeeds > 0) {
    let substate: GhosynPetSubstate = 'none'
    let summary = `当前有 ${totalNeeds} 项任务/审批等待你的决策或回复。`
    let primaryHref = '#/tickets'
    if ((approvals?.secretRequests?.length ?? 0) > 0) {
      substate = 'approval_secret'
      summary = `AI 正在申请密钥「${approvals!.secretRequests[0]!.name}」，等待你授权。`
      primaryHref = '#/secrets'
    } else if ((approvals?.directorActions?.length ?? 0) > 0) {
      substate = 'approval_high_risk'
      summary = `GY 智能体有高危操作待确认：${approvals!.directorActions[0]!.summary.slice(0, 60)}`
      primaryHref = '#/director'
    } else if ((approvals?.missionNodes?.length ?? 0) > 0) {
      substate = 'approval_mission'
      summary = `DAG 计划「${approvals!.missionNodes[0]!.missionTitle}」节点待你放行。`
      primaryHref = '#/missions'
    } else if ((approvals?.evolutionItems?.length ?? 0) > 0) {
      substate = 'approval_evolution'
      summary = `有新的自进化项「${approvals!.evolutionItems![0]!.title}」待审定。`
      primaryHref = '#/hub'
    } else if (needsPersonTickets > 0) {
      summary = `当前有 ${needsPersonTickets} 条工单等待你的决策、审批或回复。`
      primaryHref = '#/tickets'
    } else if (ticketWarnAlerts[0]) {
      summary = ticketWarnAlerts[0].text
      primaryHref = ticketWarnAlerts[0].link || '#/tickets'
    }
    return {
      state: 'needs_person',
      substate,
      label: `待人工处理 (${totalNeeds})`,
      summary,
      badge: totalNeeds > 9 ? '9+' : String(totalNeeds),
      engines: engineLabels,
      engineIds,
      primaryHref,
      primaryLabel: '立即处理',
      approvalsCount: approvalsTotal,
      needsPersonCount: needsPersonTickets,
      directorBusyCount,
      openCircuitsCount: 0,
    }
  }

  // 4. 多引擎 / 多任务并行中
  const activeMissionRunning = board.missions?.running ?? 0
  if (runningTickets >= 2 || (engineLabels.length >= 2 && runningSteps.length >= 2) || (runningTickets >= 1 && activeMissionRunning >= 2)) {
    const slotsCount = Math.max(runningTickets, board.slots?.used ?? 0)
    const engText = engineLabels.length > 0 ? ` · ${engineLabels.join(' + ')}` : ''
    return {
      state: 'multi_running',
      substate: toolCatToSubstate(activeToolInfo?.cat),
      label: `多任务并行中 (${slotsCount})`,
      summary: `${slotsCount} 个工位协同运行中${engText}`,
      badge: String(slotsCount),
      engines: engineLabels,
      engineIds,
      primaryHref: '#/workbench',
      primaryLabel: '查看工作台',
      ...(activeTool ? { activeTool } : {}),
      ...(activeToolInfo ? { activeToolCat: activeToolInfo.cat } : {}),
      approvalsCount: 0,
      needsPersonCount: 0,
      directorBusyCount,
      openCircuitsCount: 0,
    }
  }

  // 5. 单任务运行中 或 GY 智能体正在后台深度思考
  if (runningTickets === 1 || runningSteps.length > 0 || directorBusyCount > 0) {
    const directorOnly = runningTickets === 0 && runningSteps.length === 0 && directorBusyCount > 0
    const stepSummary = firstStep?.summary
      ? `${firstStep.tool ? `[${classifyTool(firstStep.tool).label}] ` : ''}${firstStep.summary}`
      : directorOnly
        ? `GY 智能体正在后台思考：${board.director?.busySessions?.[0]?.title || '处理对话中'}`
        : '工位执行中，随时可打开随身舱实时改向'
    const engText = engineLabels.length > 0 ? ` · ${engineLabels[0]}` : ''
    return {
      state: 'running',
      substate: directorOnly ? 'director_thinking' : toolCatToSubstate(activeToolInfo?.cat),
      label: directorOnly ? 'GY 智能体思考中' : `任务执行中${engText}`,
      summary: stepSummary.slice(0, 96),
      badge: String(Math.max(1, runningTickets || runningSteps.length || directorBusyCount)),
      engines: engineLabels,
      engineIds,
      primaryHref: directorOnly ? '#/director' : '#/workbench',
      primaryLabel: directorOnly ? '观看思考' : '进入工作台',
      ...(activeTool ? { activeTool } : {}),
      ...(activeToolInfo ? { activeToolCat: activeToolInfo.cat } : {}),
      approvalsCount: 0,
      needsPersonCount: 0,
      directorBusyCount,
      openCircuitsCount: 0,
    }
  }

  // 6. 待命空闲（兼顾主机高压 / 预算警告微子态）
  const endedToday = board.tickets?.endedToday ?? 0
  const maxSlots = board.slots?.max ?? 0
  const idleSubstate: GhosynPetSubstate = memUsedPct >= 88
    ? 'host_hot'
    : budgetUsedPct >= 0.8
      ? 'budget_warn'
      : 'none'
  return {
    state: 'idle',
    substate: idleSubstate,
    label: '空闲待命',
    summary: `工位 ${board.slots?.used ?? 0}/${maxSlots || 3} 空闲 · 今日已结束 ${endedToday} 单`,
    engines: engineLabels,
    engineIds,
    primaryHref: '#/director',
    primaryLabel: '吩咐 GY 智能体',
    approvalsCount: 0,
    needsPersonCount: 0,
    directorBusyCount: 0,
    openCircuitsCount: 0,
  }
}

/** 综合调度态、移动态、庆祝/开心脉冲与空闲情绪推导当前姿态动作（保持与旧测试 100% 兼容）。 */
export function derivePetAction(params: {
  state: GhosynPetState
  moving: boolean
  celebrating: boolean
  happyPulse: boolean
  idleMood: 'calm' | 'curious' | 'sleepy' | 'yawn'
}): GhosynPetAction {
  const { state, moving, celebrating, happyPulse, idleMood } = params
  if (celebrating) return 'celebrate'
  if (happyPulse) return 'happy'
  if (state === 'paused') return 'sleep'
  if (state === 'alert') return 'panic'
  if (state === 'needs_person') return 'wave'
  if (state === 'multi_running') return moving ? 'dash' : 'work'
  if (state === 'running') return moving ? 'walk' : 'work'
  if (moving) return 'walk'
  if (idleMood === 'sleepy') return 'sleep'
  if (idleMood === 'curious') return 'curious'
  return 'idle'
}

/** 为随身工作舱挑选打开时的默认最紧急 Tab。 */
export function chooseDefaultDeckTab(board?: LiveBoardSnapshot, status?: PetStatusView): PetDeckTab {
  if (!board) return 'copilot'
  const st = status ?? derivePetStatus(board)
  if (st.state === 'needs_person' || st.approvalsCount > 0 || st.needsPersonCount > 0) return 'approvals'
  if (st.state === 'alert' || st.state === 'paused' || st.openCircuitsCount > 0) return 'pulse'
  if (st.state === 'running' || st.state === 'multi_running' || st.directorBusyCount > 0 || (board.missions?.running ?? 0) > 0) {
    return 'fleet'
  }
  return 'copilot'
}

/** 解析当前页面路由与聚焦工单 ID，生成页面上下文胶囊与动态快捷提问。 */
export function resolvePageContext(params: {
  hash?: string
  routeKey?: string
  isTicketDetail?: boolean
}): PetPageContext {
  const rawHash = (params.hash || (typeof window !== 'undefined' ? window.location.hash : '') || '#/director').trim()
  const cleanHash = rawHash.startsWith('#') ? rawHash : `#/${rawHash.replace(/^\/+/, '')}`
  const routeKey = (params.routeKey || cleanHash.replace(/^#\/?/, '').split('/')[0] || 'director').trim()

  let focusedTicketId: string | undefined
  const wbMatch = /^#\/workbench\/([^/?#]+)/.exec(cleanHash)
  const tkMatch = /^#\/tickets\/([^/?#]+)/.exec(cleanHash)
  const rawId = wbMatch?.[1] || tkMatch?.[1]
  if (rawId) {
    try { focusedTicketId = decodeURIComponent(rawId) } catch { focusedTicketId = rawId }
  }

  const ROUTE_LABELS: Record<string, string> = {
    director: 'GY 智能体主舞台',
    workbench: focusedTicketId ? `多引擎工作台 (#${focusedTicketId.slice(-6)})` : '多引擎工作台',
    tickets: focusedTicketId ? `工单详情 (#${focusedTicketId.slice(-6)})` : '任务列表',
    missions: 'DAG 任务计划',
    schedules: '主动定时与巡检',
    projects: '项目库',
    hub: '能力中心与进化',
    memory: '长期记忆与技能',
    events: '事件审计日志',
    system: '系统与主机监控',
    secrets: '密钥库',
    settings: '平台设置',
    pentest: '安全测试工作台',
  }
  const pageLabel = params.isTicketDetail && focusedTicketId
    ? `工单详情 (#${focusedTicketId.slice(-6)})`
    : (ROUTE_LABELS[routeKey] || '控制台')

  const quickPrompts: PetPageContext['quickPrompts'] = focusedTicketId
    ? [
        { label: '总结进展', prompt: `请结合工单 ${focusedTicketId} 的最新执行步骤，给我 3 句以内进展总结与下一步建议。` },
        { label: '查报错/风险', prompt: `请诊断工单 ${focusedTicketId} 当前是否存在报错、阻塞或 Diff 风险。` },
        { label: '平台状态', prompt: '/状态', zeroToken: true },
      ]
    : routeKey === 'events' || routeKey === 'system'
      ? [
          { label: '诊断最近报错', prompt: '请排查最近的系统事件与主机指标，指出最需要处理的异常。' },
          { label: '平台状态', prompt: '/状态', zeroToken: true },
          { label: '查活跃计划', prompt: '/计划', zeroToken: true },
        ]
      : routeKey === 'missions'
        ? [
            { label: '查看计划进度', prompt: '/计划', zeroToken: true },
            { label: '梳理阻塞节点', prompt: '请帮我核查当前所有 DAG 任务计划，列出待审批或失败节点及建议处理方案。' },
            { label: '平台状态', prompt: '/状态', zeroToken: true },
          ]
        : routeKey === 'schedules'
          ? [
              { label: '排查失败巡检', prompt: '请检查目前处于错误状态的定时巡检任务，分析失败原因。' },
              { label: '新增巡检', prompt: '请帮我设计一条新的定时巡检任务（先列出方案让我确认）。' },
              { label: '平台状态', prompt: '/状态', zeroToken: true },
            ]
          : [
              { label: '平台状态', prompt: '/状态', zeroToken: true },
              { label: '查看计划', prompt: '/计划', zeroToken: true },
              { label: '今日复盘', prompt: '请用 5 句话汇总今日已完成任务、当前在跑工位和待我拍板事项。' },
            ]

  return {
    hash: cleanHash,
    routeKey,
    pageLabel,
    ...(focusedTicketId ? { focusedTicketId } : {}),
    isDirectorPage: !params.isTicketDetail && routeKey === 'director',
    isWorkbenchPage: !params.isTicketDetail && routeKey === 'workbench',
    quickPrompts,
  }
}

export interface BoardDiffMemory {
  initialized: boolean
  state: GhosynPetState
  endedToday: number
  endedIds: Set<string>
  approvalKeys: Set<string>
  circuitRefs: Set<string>
  directorBusyIds: Set<string>
  scheduleErrorIds: Set<string>
  budgetThreshold: 0 | 80 | 100
  diskLowNotified: boolean
}

export function createBoardDiffMemory(board?: LiveBoardSnapshot, status?: PetStatusView): BoardDiffMemory {
  const endedIds = new Set((board?.ended ?? []).map(t => t.id))
  const approvalKeys = collectApprovalKeys(board)
  const circuitRefs = new Set((board?.modelHealth?.openCircuits ?? []).map(c => c.ref))
  const directorBusyIds = new Set((board?.director?.busySessions ?? []).map(s => s.sessionId))
  const scheduleErrorIds = new Set((board?.schedules?.recentErrors ?? []).map(s => s.id))
  const pct = (board?.usage?.budgetUsedPct ?? 0) * 100
  const budgetThreshold: 0 | 80 | 100 = pct >= 100 ? 100 : pct >= 80 ? 80 : 0
  const diskLowNotified = typeof board?.host?.diskFreeGb === 'number' && board.host.diskFreeGb < 5
  return {
    initialized: Boolean(board),
    state: status?.state ?? 'idle',
    endedToday: board?.tickets?.endedToday ?? 0,
    endedIds,
    approvalKeys,
    circuitRefs,
    directorBusyIds,
    scheduleErrorIds,
    budgetThreshold,
    diskLowNotified,
  }
}

function collectApprovalKeys(board?: LiveBoardSnapshot): Set<string> {
  const keys = new Set<string>()
  for (const a of board?.approvals?.directorActions ?? []) keys.add(`act:${a.id}`)
  for (const n of board?.approvals?.missionNodes ?? []) keys.add(`ms:${n.missionId}:${n.nodeKey}:v${n.planVersion}`)
  for (const r of board?.approvals?.secretRequests ?? []) keys.add(`sec:${r.id}`)
  for (const e of board?.approvals?.evolutionItems ?? []) keys.add(`evo:${e.kind}:${e.id}:${e.version ?? 0}`)
  return keys
}

let bubbleSeq = 0
const nextBubbleId = () => `pb_${++bubbleSeq}`

/**
 * 零 Token 差分事件引擎：对比前后两帧 LiveBoardSnapshot，识别高价值变化并生成可点击行动气泡与引导锚点。
 */
export function diffBoardEvents(
  prev: BoardDiffMemory,
  board: LiveBoardSnapshot,
  status: PetStatusView,
  pageCtx: PetPageContext,
): { next: BoardDiffMemory; diff: BoardDiffResult } {
  const next = createBoardDiffMemory(board, status)
  const empty: BoardDiffResult = { celebrate: false, bubbles: [] }
  if (!prev.initialized) {
    return { next, diff: empty }
  }

  const bubbles: PetBubbleItem[] = []
  let celebrate = false
  let celebrateText: string | undefined
  let chimeKind: BoardDiffResult['chimeKind']
  let chimeKey: string | undefined
  let guideHref: string | undefined

  // 1. 检测工单结束：严格区分成功终态 vs 失败/人工停止（修复旧版失败也误庆祝的 Bug）
  const newEnded = (board.ended ?? []).filter(t => !prev.endedIds.has(t.id))
  if (newEnded.length > 0) {
    const succeeded = newEnded.find(t => !t.outcome || t.outcome === 'completed' || t.outcome === 'merged')
    const failed = newEnded.find(t => t.outcome === 'failed' || t.outcome === 'dropped')
    if (succeeded) {
      celebrate = true
      celebrateText = `「${succeeded.title.slice(0, 18)}」已完成 ✨`
      chimeKind = 'success'
      chimeKey = `done:${succeeded.id}`
      bubbles.push({
        id: nextBubbleId(),
        eventKey: `ticket:done:${succeeded.id}`,
        text: celebrateText,
        tone: 'success',
        interactive: true,
        actionLabel: '看结果',
        targetHref: `#/workbench/${encodeURIComponent(succeeded.id)}`,
        durationMs: 5200,
      })
    } else if (failed) {
      chimeKind = 'alert'
      chimeKey = `fail:${failed.id}`
      guideHref = '#/tickets'
      bubbles.push({
        id: nextBubbleId(),
        eventKey: `ticket:fail:${failed.id}`,
        text: `「${failed.title.slice(0, 18)}」执行失败，点此排查或重试`,
        tone: 'error',
        interactive: true,
        actionLabel: '去处理',
        targetTab: 'approvals',
        durationMs: 6500,
      })
    }
  } else {
    // 兼容无 ended 详情列表的轻量快照（如单测）：仅当未新进 alert/needs_person 时按成功完成处理
    const endedIncreased = (board.tickets?.endedToday ?? 0) > prev.endedToday
    const finishedRunning = (prev.state === 'running' || prev.state === 'multi_running') && status.state === 'idle'
    if ((endedIncreased || finishedRunning) && status.state !== 'alert' && status.state !== 'needs_person') {
      celebrate = true
      celebrateText = '任务完成啦 ✨'
      chimeKind = 'success'
      chimeKey = `done:count:${board.tickets?.endedToday ?? 0}`
    }
  }

  // 2. 新增待人工审批（SA 高危 / DAG 放行 / 密钥 / 自进化）
  for (const key of next.approvalKeys) {
    if (prev.approvalKeys.has(key)) continue
    chimeKind = chimeKind ?? 'attention'
    chimeKey = chimeKey ?? `approval:${key}`
    if (key.startsWith('act:')) {
      const a = board.approvals?.directorActions.find(x => `act:${x.id}` === key)
      guideHref = '#/director'
      if (!pageCtx.isDirectorPage) {
        bubbles.push({
          id: nextBubbleId(),
          eventKey: key,
          text: `高危操作待确认：${(a?.summary || '请拍板').slice(0, 26)}`,
          tone: 'warn',
          interactive: true,
          actionLabel: '原地审批',
          targetTab: 'approvals',
          durationMs: 7000,
        })
      }
    } else if (key.startsWith('ms:')) {
      const n = board.approvals?.missionNodes.find(x => `ms:${x.missionId}:${x.nodeKey}:v${x.planVersion}` === key)
      guideHref = '#/missions'
      bubbles.push({
        id: nextBubbleId(),
        eventKey: key,
        text: `DAG 节点待放行：${(n?.nodeTitle || '点击审批').slice(0, 24)}`,
        tone: 'warn',
        interactive: true,
        actionLabel: '去放行',
        targetTab: 'approvals',
        durationMs: 7000,
      })
    } else if (key.startsWith('sec:')) {
      const r = board.approvals?.secretRequests.find(x => `sec:${x.id}` === key)
      guideHref = '#/secrets'
      bubbles.push({
        id: nextBubbleId(),
        eventKey: key,
        text: `AI 申请密钥「${r?.name || ''}」`,
        tone: 'warn',
        interactive: true,
        actionLabel: '授权',
        targetTab: 'approvals',
        durationMs: 7000,
      })
    } else if (key.startsWith('evo:')) {
      guideHref = '#/hub'
      bubbles.push({
        id: nextBubbleId(),
        eventKey: key,
        text: '有新的技能/插件进化提案待审定',
        tone: 'info',
        interactive: true,
        actionLabel: '去审定',
        targetTab: 'approvals',
        durationMs: 6500,
      })
    }
    break // 单帧最多推 1 条审批气泡防刷屏
  }

  // 3. GY 智能体后台长思考刚完成（且当前不在主舞台）
  for (const prevSid of prev.directorBusyIds) {
    if (!next.directorBusyIds.has(prevSid) && !pageCtx.isDirectorPage) {
      bubbles.push({
        id: nextBubbleId(),
        eventKey: `dir:done:${prevSid}`,
        text: 'GY 智能体后台思考已完成',
        tone: 'success',
        interactive: true,
        actionLabel: '看回复',
        targetTab: 'copilot',
        durationMs: 5200,
      })
      break
    }
  }

  // 4. 新模型熔断
  for (const ref of next.circuitRefs) {
    if (!prev.circuitRefs.has(ref)) {
      chimeKind = chimeKind ?? 'alert'
      chimeKey = chimeKey ?? `circuit:${ref}`
      bubbles.push({
        id: nextBubbleId(),
        eventKey: `circuit:${ref}`,
        text: `模型 ${ref} 已熔断，可一键重置`,
        tone: 'error',
        interactive: true,
        actionLabel: '看脉搏',
        targetTab: 'pulse',
        durationMs: 6500,
      })
      break
    }
  }

  // 5. 预算跨线（80% / 100%）与磁盘危急（< 5GB）
  if (next.budgetThreshold > prev.budgetThreshold) {
    bubbles.push({
      id: nextBubbleId(),
      eventKey: `budget:${next.budgetThreshold}`,
      text: next.budgetThreshold === 100 ? '今日预算已达上限，新调用将被拦截' : '今日费用已超预算 80%',
      tone: next.budgetThreshold === 100 ? 'error' : 'warn',
      interactive: true,
      actionLabel: '看预算',
      targetTab: 'pulse',
      durationMs: 6000,
    })
  }
  if (next.diskLowNotified && !prev.diskLowNotified) {
    bubbles.push({
      id: nextBubbleId(),
      eventKey: 'host:disk_low',
      text: `宿主机磁盘仅剩 ${(board.host?.diskFreeGb ?? 0).toFixed(1)} GB`,
      tone: 'error',
      interactive: true,
      actionLabel: '去排查',
      targetTab: 'pulse',
      durationMs: 6500,
    })
  }

  // 6. 定时巡检新出错
  for (const sid of next.scheduleErrorIds) {
    if (!prev.scheduleErrorIds.has(sid)) {
      const sc = board.schedules?.recentErrors.find(s => s.id === sid)
      bubbles.push({
        id: nextBubbleId(),
        eventKey: `sched:err:${sid}`,
        text: `定时任务「${(sc?.name || sid).slice(0, 18)}」执行失败`,
        tone: 'warn',
        interactive: true,
        actionLabel: '重跑',
        targetTab: 'pulse',
        durationMs: 6000,
      })
      break
    }
  }

  return {
    next,
    diff: {
      celebrate,
      ...(celebrateText ? { celebrateText } : {}),
      ...(chimeKind ? { chimeKind } : {}),
      ...(chimeKey ? { chimeKey } : {}),
      bubbles,
      ...(guideHref ? { guideHref } : {}),
    },
  }
}
