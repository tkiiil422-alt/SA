/**
 * Ghosyn 页面自主巡游动态状态小宠物（GhosynPet）：
 * - 直接消费 useLive() 全局实时态势，映射 6 种工作台调度/运行态
 * - 支持页面内自主平滑巡游移动（按任务状态自动调节巡游速度、步长、停顿与路线，智能沿边缘走廊巡逻避免挡住正文）
 * - 根据任务状态、移动方向、眨眼、完成庆祝与交互触发丰富表情、肢体动作（挥手/奔跑/专注/打盹/惊慌/欢呼）与轻量状态气泡
 * - 支持桌面鼠标与移动端触控自由拖拽（5px 阈值区分点击与拖拽），悬停/弹窗展开/折叠/暂停/弱动效时自动暂停巡游
 * - 拖拽与窗口缩放自动边界钳制，持久化坐标、巡游开关及折叠态至 localStorage('ghosyn.pet.state.v1')
 * - 层级严格低于弹窗遮罩（z-index: 60），在软键盘弹起或弹窗打开时自动隐藏让位
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useLive } from '../useLive'
import { hasOpenSheet } from '../ui'
import type { LiveBoardSnapshot } from '../../../src/shared/api-types.ts'

export const PET_STORAGE_KEY = 'ghosyn.pet.state.v1'
export const PET_DRAG_THRESHOLD_PX = 5

export type GhosynPetState =
  | 'paused'
  | 'alert'
  | 'needs_person'
  | 'multi_running'
  | 'running'
  | 'idle'

export type GhosynPetAction =
  | 'idle'
  | 'curious'
  | 'walk'
  | 'work'
  | 'dash'
  | 'wave'
  | 'panic'
  | 'sleep'
  | 'celebrate'
  | 'happy'

export type GhosynPetFacing = 'left' | 'right'

export interface GhosynPetPersistedState {
  x: number
  y: number
  docked: boolean
  collapsed: boolean
  roaming?: boolean
}

export interface PetStatusView {
  state: GhosynPetState
  label: string
  summary: string
  badge?: string
  engines: string[]
  primaryHref: string
  primaryLabel: string
  activeTool?: string
}

export interface RoamProfile {
  canRoam: boolean
  speedPxPerSec: number
  minDwellMs: number
  maxDwellMs: number
  stepRangePx: [number, number]
}

export interface GhosynPetProps {
  kbOpen?: boolean
  modalOpen?: boolean
  routeKey?: string
}

function getViewportSize(): { width: number; height: number } {
  if (typeof window === 'undefined') return { width: 1280, height: 800 }
  return {
    width: Math.max(240, window.innerWidth || 1280),
    height: Math.max(240, window.innerHeight || 800),
  }
}

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches
  } catch {
    return false
  }
}

/** 计算当前小宠物元素宽高（展开 58px / 折叠 44px）。 */
export function getPetDimension(collapsed: boolean): number {
  return collapsed ? 44 : 58
}

/** 根据视口尺寸计算默认安全停靠角（避开边缘与移动端底部导航栏）。 */
export function getDefaultPetPosition(
  viewportWidth: number,
  viewportHeight: number,
  collapsed = false,
): { x: number; y: number } {
  const size = getPetDimension(collapsed)
  const isMobile = viewportWidth < 960
  const rightMargin = isMobile ? 14 : 22
  const bottomReserve = isMobile ? 78 : 22
  return clampPetPosition(
    viewportWidth - size - rightMargin,
    viewportHeight - size - bottomReserve,
    viewportWidth,
    viewportHeight,
    collapsed,
  )
}

/** 将坐标钳制在视口安全区域内，避免越界或遮挡顶栏/移动端底部 TabBar。 */
export function clampPetPosition(
  x: number,
  y: number,
  viewportWidth: number,
  viewportHeight: number,
  collapsed = false,
): { x: number; y: number } {
  const size = getPetDimension(collapsed)
  const isMobile = viewportWidth < 960
  const minX = 10
  const maxX = Math.max(minX, viewportWidth - size - 10)
  const minY = isMobile ? 56 : 12
  const bottomReserve = isMobile ? 74 : 12
  const maxY = Math.max(minY, viewportHeight - size - bottomReserve)
  const safeX = Number.isFinite(x) ? x : maxX
  const safeY = Number.isFinite(y) ? y : maxY
  return {
    x: Math.round(Math.min(maxX, Math.max(minX, safeX))),
    y: Math.round(Math.min(maxY, Math.max(minY, safeY))),
  }
}

/** 计算浮卡相对于小宠物左边缘的水平偏移与安全宽度，保证在任意视口尺寸与拖拽坐标下均不越界。 */
export function computePopoverLayout(
  x: number,
  y: number,
  viewportWidth: number,
  viewportHeight: number,
  collapsed = false,
): { leftOffset: number; width: number; vertClass: 'is-top' | 'is-bottom' } {
  const safeVw = Math.max(220, viewportWidth)
  const popWidth = Math.min(276, safeVw - 24)
  const petSize = getPetDimension(collapsed)
  const preferRightAlign = x + petSize / 2 > safeVw / 2
  const idealViewportLeft = preferRightAlign ? x + petSize - popWidth : x
  const minViewportLeft = 12
  const maxViewportLeft = Math.max(minViewportLeft, safeVw - 12 - popWidth)
  const clampedViewportLeft = Math.round(
    Math.min(maxViewportLeft, Math.max(minViewportLeft, idealViewportLeft)),
  )
  const vertClass = y + petSize / 2 > viewportHeight / 2 ? 'is-top' : 'is-bottom'
  return {
    leftOffset: clampedViewportLeft - x,
    width: popWidth,
    vertClass,
  }
}

/** 根据不同运行态返回对应的巡游速度、停顿时长与步长配置。 */
export function getRoamProfile(state: GhosynPetState): RoamProfile {
  switch (state) {
    case 'paused':
      return { canRoam: false, speedPxPerSec: 0, minDwellMs: 5000, maxDwellMs: 8000, stepRangePx: [0, 0] }
    case 'alert':
      return { canRoam: true, speedPxPerSec: 112, minDwellMs: 850, maxDwellMs: 1650, stepRangePx: [48, 150] }
    case 'needs_person':
      return { canRoam: true, speedPxPerSec: 82, minDwellMs: 1600, maxDwellMs: 2800, stepRangePx: [64, 190] }
    case 'multi_running':
      return { canRoam: true, speedPxPerSec: 148, minDwellMs: 700, maxDwellMs: 1450, stepRangePx: [150, 440] }
    case 'running':
      return { canRoam: true, speedPxPerSec: 94, minDwellMs: 1400, maxDwellMs: 2600, stepRangePx: [110, 350] }
    case 'idle':
    default:
      return { canRoam: true, speedPxPerSec: 54, minDwellMs: 2600, maxDwellMs: 5200, stepRangePx: [88, 280] }
  }
}

/**
 * 为小宠物挑选下一个自主巡游目标点：
 * - 70% 沿页面四周安全走廊巡逻（底部轨道/左右边缘/顶部安全带），活泼且不挡阅读区正文
 * - 30% 在视口安全区域内自由斜向滑行漫游
 * - 待人工处理时倾向停留在视觉易察觉的右下/底部安全带，告警时在当前位置附近左右快速踱步
 */
export function pickNextWanderTarget(
  curX: number,
  curY: number,
  viewportWidth: number,
  viewportHeight: number,
  state: GhosynPetState,
  collapsed = false,
  rand: () => number = Math.random,
): { x: number; y: number } {
  const size = getPetDimension(collapsed)
  const isMobile = viewportWidth < 960
  const minX = 10
  const maxX = Math.max(minX, viewportWidth - size - 10)
  const minY = isMobile ? 56 : 12
  const maxY = Math.max(minY, viewportHeight - size - (isMobile ? 74 : 12))
  const spanX = Math.max(1, maxX - minX)
  const spanY = Math.max(1, maxY - minY)
  const profile = getRoamProfile(state)
  const [minStep, maxStep] = profile.stepRangePx

  // 告警态：在当前附近左右焦急小步踱步
  if (state === 'alert') {
    const goLeft = curX > minX + spanX * 0.5 ? rand() < 0.72 : rand() < 0.28
    const stepX = (minStep + rand() * (maxStep - minStep)) * (goLeft ? -1 : 1)
    const jitterY = (rand() - 0.5) * 44
    return clampPetPosition(curX + stepX, curY + jitterY, viewportWidth, viewportHeight, collapsed)
  }

  // 待人工态：优先在视口下半区中右位置轻快跳动引流注意
  if (state === 'needs_person') {
    const tx = minX + spanX * (0.42 + rand() * 0.54)
    const ty = minY + spanY * (0.64 + rand() * 0.34)
    const dist = Math.hypot(tx - curX, ty - curY)
    if (dist < 42) {
      const nudgeX = curX > minX + spanX * 0.7 ? -85 : 85
      return clampPetPosition(curX + nudgeX, ty, viewportWidth, viewportHeight, collapsed)
    }
    return clampPetPosition(tx, ty, viewportWidth, viewportHeight, collapsed)
  }

  for (let attempt = 0; attempt < 6; attempt += 1) {
    let rawX: number
    let rawY: number
    const r = rand()
    if (r < 0.42) {
      // 底部水平安全走廊漫步（像桌宠在屏幕底部走来走去）
      rawX = minX + rand() * spanX
      rawY = maxY - rand() * Math.min(48, spanY * 0.14)
    } else if (r < 0.62) {
      // 右侧边垂直走廊滑行
      rawX = maxX - rand() * Math.min(42, spanX * 0.12)
      rawY = minY + rand() * spanY
    } else if (r < 0.76) {
      // 左侧边或顶部安全带巡检
      if (rand() < 0.55) {
        rawX = minX + rand() * Math.min(42, spanX * 0.12)
        rawY = minY + rand() * spanY
      } else {
        rawX = minX + rand() * spanX
        rawY = minY + rand() * Math.min(48, spanY * 0.16)
      }
    } else {
      // 页面内自由斜向滑行
      rawX = minX + (0.08 + rand() * 0.84) * spanX
      rawY = minY + (0.12 + rand() * 0.78) * spanY
    }

    // 步长拉回合理范围，避免一次跨屏过远或原地微颤
    const dx = rawX - curX
    const dy = rawY - curY
    const dist = Math.hypot(dx, dy)
    if (dist < Math.min(minStep, Math.max(36, spanX * 0.25)) && attempt < 5) {
      continue
    }
    if (dist > maxStep && dist > 1) {
      const scale = (minStep + rand() * (maxStep - minStep)) / dist
      rawX = curX + dx * scale
      rawY = curY + dy * scale
    }
    return clampPetPosition(rawX, rawY, viewportWidth, viewportHeight, collapsed)
  }

  // 保底：向视口另一侧移动一段安全距离
  const fallbackX = curX > minX + spanX / 2 ? curX - Math.min(180, spanX * 0.4) : curX + Math.min(180, spanX * 0.4)
  return clampPetPosition(fallbackX, curY, viewportWidth, viewportHeight, collapsed)
}

/** 结合运行态、是否正在巡游、庆祝/开心瞬态与空闲微情绪，推导小宠物当前肢体动作与表情模式。 */
export function derivePetAction(opts: {
  state: GhosynPetState
  moving: boolean
  celebrating: boolean
  happyPulse: boolean
  idleMood: 'calm' | 'curious' | 'yawn'
}): GhosynPetAction {
  if (opts.celebrating) return 'celebrate'
  if (opts.happyPulse) return 'happy'
  if (opts.state === 'paused') return 'sleep'
  if (opts.state === 'alert') return 'panic'
  if (opts.state === 'needs_person') return 'wave'
  if (opts.state === 'multi_running') return 'dash'
  if (opts.state === 'running') return opts.moving ? 'walk' : 'work'
  if (opts.moving) return 'walk'
  return opts.idleMood === 'curious' ? 'curious' : 'idle'
}

/** 为状态切换、任务完成或巡游停驻生成简短可爱的微气泡文案。 */
export function buildPetBubbleText(
  status: PetStatusView,
  action: GhosynPetAction,
  idleHintIndex = 0,
): string {
  if (action === 'celebrate') return '任务完成啦 ✨'
  if (action === 'happy') return '换个位置继续值守~'
  switch (status.state) {
    case 'paused':
      return '调度暂停，打个盹 Zzz'
    case 'alert':
      return '发现系统告警，快看看！'
    case 'needs_person':
      return status.badge ? `有 ${status.badge} 项待办等你确认~` : '等你决策或确认哟~'
    case 'multi_running':
      return `${status.badge || '多'} 路引擎并行冲刺中 ⚡`
    case 'running':
      if (status.activeTool) return `执行 ${status.activeTool} 中…`
      if (status.engines[0]) return `${status.engines[0]} 专注工作中…`
      return '正在处理工作台任务…'
    case 'idle':
    default: {
      const pool = ['巡逻中，工位平稳~', '随时待命，叫我就好', '四处逛逛，状态正常']
      return pool[Math.abs(idleHintIndex) % pool.length]!
    }
  }
}

/** 从 localStorage 读取小宠物持久化状态。 */
export function loadPetState(): GhosynPetPersistedState {
  const { width, height } = getViewportSize()
  const fallbackPos = getDefaultPetPosition(width, height, false)
  const fallback: GhosynPetPersistedState = {
    x: fallbackPos.x,
    y: fallbackPos.y,
    docked: true,
    collapsed: false,
    roaming: true,
  }
  try {
    const raw = localStorage.getItem(PET_STORAGE_KEY)
    if (!raw) return fallback
    const parsed = JSON.parse(raw) as Partial<GhosynPetPersistedState> | null
    if (!parsed || typeof parsed !== 'object') return fallback
    const collapsed = Boolean(parsed.collapsed)
    const roaming = parsed.roaming !== false
    const docked = parsed.docked !== false && typeof parsed.x !== 'number'
    if (parsed.docked === true) {
      const def = getDefaultPetPosition(width, height, collapsed)
      return { x: def.x, y: def.y, docked: true, collapsed, roaming }
    }
    const clamped = clampPetPosition(
      typeof parsed.x === 'number' ? parsed.x : fallbackPos.x,
      typeof parsed.y === 'number' ? parsed.y : fallbackPos.y,
      width,
      height,
      collapsed,
    )
    return { x: clamped.x, y: clamped.y, docked, collapsed, roaming }
  } catch {
    return fallback
  }
}

/** 持久化小宠物坐标、停靠、巡游及折叠偏好。 */
export function savePetState(state: GhosynPetPersistedState): void {
  try {
    localStorage.setItem(PET_STORAGE_KEY, JSON.stringify(state))
  } catch {
    /* 忽略隐私模式或配额异常 */
  }
}

/** 从实时看板快照提取正在运行的引擎标签列表（去重）。 */
function extractActiveEngines(board?: LiveBoardSnapshot): string[] {
  if (!board) return []
  const engines: string[] = []
  const pushEngine = (raw?: unknown) => {
    if (typeof raw !== 'string') return
    const val = raw.trim()
    if (val && !engines.includes(val)) engines.push(val)
  }
  for (const step of board.runningSteps ?? []) {
    pushEngine(step.runnerId)
  }
  for (const tk of board.open ?? []) {
    const st = String(tk.status || '').toLowerCase()
    if (st === 'running' || st === 'active' || !st) {
      pushEngine(tk.runnerId ?? tk.runner)
    }
  }
  return engines.slice(0, 4)
}

/** 将 LiveBoardSnapshot 映射为小宠物的 6 种运行状态视图。 */
export function derivePetStatus(board?: LiveBoardSnapshot): PetStatusView {
  if (!board) {
    return {
      state: 'idle',
      label: '空闲待命',
      summary: '正在同步工作台实时运行态势…',
      engines: [],
      primaryHref: '#/workbench',
      primaryLabel: '打开工作台',
    }
  }

  const upstream = board.upstream as { ok?: boolean; error?: string; model?: string; provider?: string } | undefined
  const upstreamError = typeof upstream?.error === 'string' && upstream.error.trim().length > 0
    ? upstream.error.trim()
    : upstream?.ok === false
      ? '上游模型通道异常'
      : ''
  const alerts = board.alerts ?? []
  const needsPerson = board.tickets?.needsPerson ?? 0
  const runningTickets = board.tickets?.running ?? 0
  const runningSteps = board.runningSteps ?? []
  const engines = extractActiveEngines(board)

  // 1. 全局调度已暂停
  if (board.paused === true) {
    return {
      state: 'paused',
      label: '调度已暂停',
      summary: '系统当前处于暂停状态，新任务暂不会自动派发。',
      engines,
      primaryHref: '#/system',
      primaryLabel: '系统状态',
    }
  }

  // 2. 系统告警或上游异常
  if (alerts.length > 0 || upstreamError) {
    const firstAlert = alerts[0]?.text || upstreamError || '检测到系统异常告警'
    return {
      state: 'alert',
      label: '系统告警',
      summary: firstAlert,
      badge: alerts.length > 1 ? String(alerts.length) : '!',
      engines,
      primaryHref: alerts[0]?.link || '#/events',
      primaryLabel: '排查告警',
    }
  }

  // 3. 待人工干预
  if (needsPerson > 0) {
    return {
      state: 'needs_person',
      label: `待人工处理 (${needsPerson})`,
      summary: `当前有 ${needsPerson} 条工单等待你的决策、审批或回复。`,
      badge: needsPerson > 9 ? '9+' : String(needsPerson),
      engines,
      primaryHref: '#/tickets',
      primaryLabel: '处理待办',
    }
  }

  // 4. 多引擎/多任务并行中
  if (runningTickets >= 2 || (engines.length >= 2 && runningSteps.length >= 2)) {
    const slotsCount = Math.max(runningTickets, board.slots?.used ?? 0)
    const engText = engines.length > 0 ? ` · ${engines.join(' + ')}` : ''
    return {
      state: 'multi_running',
      label: `多任务并行中 (${slotsCount})`,
      summary: `${slotsCount} 个工位协同运行中${engText}`,
      badge: String(slotsCount),
      engines,
      primaryHref: '#/workbench',
      primaryLabel: '查看工作台',
    }
  }

  // 5. 单任务运行中
  if (runningTickets === 1 || runningSteps.length > 0) {
    const step = runningSteps[0]
    const parts = [
      step?.runnerId || engines[0],
      step?.model,
      step?.tool ? `工具: ${step.tool}` : undefined,
      step?.summary,
    ].filter((x): x is string => Boolean(x && String(x).trim()))
    return {
      state: 'running',
      label: '任务执行中',
      summary: parts.length > 0 ? parts.join(' · ') : '正在工作台执行任务步骤…',
      badge: '1',
      engines,
      primaryHref: '#/workbench',
      primaryLabel: '实时工作台',
      ...(step?.tool ? { activeTool: String(step.tool) } : {}),
    }
  }

  // 6. 空闲待命
  const used = board.slots?.used ?? 0
  const max = board.slots?.max ?? 0
  const endedToday = board.tickets?.endedToday ?? 0
  return {
    state: 'idle',
    label: '空闲待命',
    summary: max > 0 ? `工位 ${used}/${max} 空闲 · 今日已完成 ${endedToday} 项任务` : '工作台运行平稳，随时待命响应。',
    engines: [],
    primaryHref: '#/director',
    primaryLabel: '前往SA助手',
  }
}

/** 检测当前页面是否存在遮罩层/模态框/软键盘展开，需要小宠物让位隐藏。 */
function hasBlockingOverlay(): boolean {
  if (typeof document === 'undefined') return false
  if (hasOpenSheet()) return true
  return Boolean(
    document.querySelector(
      '.sheet, .sheet-backdrop, .cmdk-overlay, .sdrawer-mask, .app-shell.is-kb-open, [role="dialog"][aria-modal="true"]',
    ),
  )
}

interface PetCharacterSvgProps {
  state: GhosynPetState
  action: GhosynPetAction
  facing: GhosynPetFacing
  blinking: boolean
  yawn: boolean
  moving: boolean
}

/** 渲染具备丰富表情、手部动作、视线方向与特效粒子的小宠物矢量形象。 */
function PetCharacterSvg({ state, action, facing, blinking, yawn, moving }: PetCharacterSvgProps) {
  const gazeX = action === 'curious'
    ? (facing === 'left' ? -1.8 : 1.8)
    : moving
      ? (facing === 'left' ? -1.5 : 1.5)
      : 0
  const accentStroke = state === 'alert'
    ? 'var(--bad)'
    : state === 'needs_person'
      ? 'var(--need)'
      : state === 'running' || state === 'multi_running'
        ? 'var(--run)'
        : 'var(--accent)'
  const coreFill = action === 'celebrate' || action === 'happy'
    ? 'var(--run)'
    : state === 'alert'
      ? 'var(--bad)'
      : state === 'needs_person'
        ? 'var(--need)'
        : state === 'paused'
          ? 'var(--mute)'
          : state === 'multi_running'
            ? 'var(--accent-hi)'
            : 'var(--accent)'

  const showBlush = action === 'celebrate' || action === 'happy' || action === 'sleep' || action === 'wave'

  return (
    <svg className="ghosyn-pet__svg" viewBox="0 0 54 54" aria-hidden="true" focusable="false">
      {/* 动态底部地面阴影 */}
      <ellipse className="ghosyn-pet__shadow" cx="27" cy="48.5" rx="11.5" ry="2.6" fill="currentColor" opacity="0.2" />

      {/* 多引擎并行双环绕能量轨道 */}
      {(state === 'multi_running' || action === 'dash') && (
        <g fill="none">
          <ellipse
            className="ghosyn-pet__orbit"
            cx="27"
            cy="26"
            rx="22"
            ry="9.5"
            stroke="var(--accent)"
            strokeWidth="1.4"
            strokeDasharray="4 4"
            opacity="0.82"
          />
          <ellipse
            className="ghosyn-pet__orbit--alt"
            cx="27"
            cy="26"
            rx="9.5"
            ry="22"
            stroke="var(--run)"
            strokeWidth="1.3"
            strokeDasharray="3 5"
            opacity="0.72"
          />
        </g>
      )}

      {/* 冲刺速度线（移动且处于多任务/执行中时在反方向拖出） */}
      {moving && (state === 'multi_running' || state === 'running') && (
        <g
          className="ghosyn-pet__trail"
          stroke={state === 'multi_running' ? 'var(--accent-hi)' : 'var(--run)'}
          strokeWidth="1.6"
          strokeLinecap="round"
          opacity="0.72"
        >
          {facing === 'right' ? (
            <>
              <path d="M5 21h5.5" />
              <path d="M3 27h7" />
              <path d="M6 33h4.5" />
            </>
          ) : (
            <>
              <path d="M43.5 21H49" />
              <path d="M44 27h7" />
              <path d="M43.5 33H48" />
            </>
          )}
        </g>
      )}

      {/* 欢呼星光粒子 */}
      {(action === 'celebrate' || action === 'happy') && (
        <g className="ghosyn-pet__sparkles" fill="var(--run)">
          <path d="M9 11l1.2 2.6L13 14.8l-2.8 1.2L9 18.6l-1.2-2.6L5 14.8l2.8-1.2z" />
          <path d="M45 9l1 2.2 2.2 1-2.2 1-1 2.2-1-2.2-2.2-1 2.2-1z" fill="var(--accent-hi)" />
          <circle cx="44" cy="23" r="1.5" fill="var(--need)" />
        </g>
      )}

      {/* 主体角色容器（支持动作倾斜/缩放/微跳） */}
      <g className="ghosyn-pet__body">
        {/* 顶部协同天线与信号波纹 */}
        <path d="M27 8.5v5.5" stroke={accentStroke} strokeWidth="1.9" strokeLinecap="round" />
        <circle className="ghosyn-pet__antenna-dot" cx="27" cy="7.5" r="2.5" fill={accentStroke} />
        {(action === 'work' || action === 'dash' || action === 'panic') && (
          <circle
            className="ghosyn-pet__signal"
            cx="27"
            cy="7.5"
            r="4.5"
            fill="none"
            stroke={accentStroke}
            strokeWidth="1.2"
          />
        )}

        {/* 左手 */}
        <g className="ghosyn-pet__hand ghosyn-pet__hand--l">
          {action === 'celebrate' ? (
            <path d="M14.5 25.5q-4.5-4.5-3.2-8.2" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" fill="none" />
          ) : action === 'sleep' ? (
            <ellipse cx="16.5" cy="30.5" rx="2.3" ry="1.8" fill="currentColor" opacity="0.55" />
          ) : (
            <ellipse cx="12.2" cy="28.5" rx="2.6" ry="2.1" fill="currentColor" opacity="0.72" />
          )}
        </g>

        {/* 右手（待人工确认时高举招手） */}
        <g className="ghosyn-pet__hand ghosyn-pet__hand--r">
          {action === 'wave' || action === 'celebrate' ? (
            <path
              d="M39.5 25.5q4.8-4.8 3.6-8.8"
              stroke={action === 'wave' ? 'var(--need)' : 'currentColor'}
              strokeWidth="2.4"
              strokeLinecap="round"
              fill="none"
            />
          ) : action === 'sleep' ? (
            <ellipse cx="37.5" cy="30.5" rx="2.3" ry="1.8" fill="currentColor" opacity="0.55" />
          ) : (
            <ellipse cx="41.8" cy="28.5" rx="2.6" ry="2.1" fill="currentColor" opacity="0.72" />
          )}
        </g>

        {/* 幽灵主体轮廓 */}
        <path
          d="M15.5 25a11.5 11.5 0 0 1 23 0v12.2c0 1.3-1.4 2.05-2.5 1.32l-2.7-1.9a1.9 1.9 0 0 0-2.2 0l-2.2 1.58a1.9 1.9 0 0 1-2.2 0l-2.2-1.58a1.9 1.9 0 0 0-2.2 0l-2.7 1.9c-1.1.73-2.5-.02-2.5-1.32z"
          fill="currentColor"
          fillOpacity="0.14"
          stroke="currentColor"
          strokeWidth="2.1"
          strokeLinejoin="round"
        />

        {/* 胸口能量核心 */}
        <circle className="ghosyn-pet__core" cx="27" cy="31.5" r="2.35" fill={coreFill} />

        {/* 粉红腮红 */}
        {showBlush && (
          <g fill="#f472b6" opacity="0.45">
            <ellipse cx="19" cy="26.3" rx="2.1" ry="1.2" />
            <ellipse cx="35" cy="26.3" rx="2.1" ry="1.2" />
          </g>
        )}

        {/* 表情五官（严格随 action / state / blinking / facing 变化） */}
        {action === 'sleep' ? (
          <g stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" fill="none">
            <path d="M20 23.2q2.2 2 4.4 0" />
            <path d="M29.6 23.2q2.2 2 4.4 0" />
            <circle cx="27" cy="27" r="1.1" fill="currentColor" opacity="0.45" stroke="none" />
            <text className="ghosyn-pet__zzz" x="38" y="15.5" fontSize="8.5" fontWeight="700" fill="var(--mute)" stroke="none">z</text>
            <text className="ghosyn-pet__zzz ghosyn-pet__zzz--2" x="43" y="10.5" fontSize="6.5" fontWeight="700" fill="var(--mute)" stroke="none">Z</text>
          </g>
        ) : action === 'panic' ? (
          <g>
            <g stroke="var(--bad)" strokeWidth="2" strokeLinecap="round" fill="none">
              <path d="M20.2 21l3.2 2.2-3.2 2.2" />
              <path d="M33.8 21l-3.2 2.2 3.2 2.2" />
              <path d="M23.5 27.6q1.7-1.4 3.5 0t3.5 0" strokeWidth="1.6" />
            </g>
            {/* 额头冷汗滴 */}
            <path
              className="ghosyn-pet__sweat"
              d="M36.5 16.2c0 0 2 2.6 2 4a2 2 0 1 1-4 0c0-1.4 2-4 2-4z"
              fill="#38bdf8"
            />
          </g>
        ) : action === 'celebrate' || action === 'happy' ? (
          <g stroke="var(--run)" strokeWidth="2.1" strokeLinecap="round" fill="none">
            <path d="M20 23.6q2.2-2.6 4.4 0" />
            <path d="M29.6 23.6q2.2-2.6 4.4 0" />
            <path d="M23.5 26.4q3.5 3.1 7 0" stroke="currentColor" strokeWidth="1.8" />
          </g>
        ) : action === 'dash' ? (
          <g transform={`translate(${gazeX}, 0)`}>
            {/* 星星眼（多引擎超频并行） */}
            <path d="M22.2 20.4l.8 1.9 1.9.8-1.9.8-.8 1.9-.8-1.9-1.9-.8 1.9-.8z" fill="var(--run)" />
            <path d="M31.8 20.4l.8 1.9 1.9.8-1.9.8-.8 1.9-.8-1.9-1.9-.8 1.9-.8z" fill="var(--accent-hi)" />
            <path d="M24 26.6q3 2.6 6 0" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" fill="none" />
          </g>
        ) : action === 'wave' ? (
          <g>
            <g transform={`translate(${gazeX * 0.6}, 0)`}>
              <circle cx="22.2" cy="23" r="2.35" fill="var(--need)" />
              <circle cx="31.8" cy="23" r="2.35" fill="var(--need)" />
              <circle cx="23" cy="22.1" r="0.75" fill="#fff" />
              <circle cx="32.6" cy="22.1" r="0.75" fill="#fff" />
            </g>
            <path d="M24.2 27q2.8 1.4 5.6 0" stroke="var(--need)" strokeWidth="1.75" strokeLinecap="round" fill="none" />
            <text className="ghosyn-pet__qmark" x="39" y="13.5" fontSize="9" fontWeight="800" fill="var(--need)">?</text>
          </g>
        ) : action === 'work' ? (
          <g transform={`translate(${gazeX}, 0)`}>
            {/* 专注微弯眉 + 亮眼 */}
            <path d="M19.8 19.6l4.4 1" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" opacity="0.7" />
            <path d="M34.2 19.6l-4.4 1" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" opacity="0.7" />
            {blinking ? (
              <g stroke="var(--run)" strokeWidth="1.8" strokeLinecap="round">
                <path d="M20.2 23.2h4" />
                <path d="M29.8 23.2h4" />
              </g>
            ) : (
              <>
                <circle cx="22.2" cy="23.2" r="2.2" fill="var(--run)" />
                <circle cx="31.8" cy="23.2" r="2.2" fill="var(--run)" />
                <circle cx="22.9" cy="22.4" r="0.7" fill="#fff" />
                <circle cx="32.5" cy="22.4" r="0.7" fill="#fff" />
              </>
            )}
            <path d="M25 27.1h4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" opacity="0.8" />
          </g>
        ) : (
          <g transform={`translate(${gazeX}, 0)`}>
            {blinking ? (
              <g stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" fill="none">
                <path d="M20.2 23.2h4" />
                <path d="M29.8 23.2h4" />
              </g>
            ) : (
              <>
                <circle
                  cx="22.2"
                  cy="23"
                  r="2.25"
                  fill={state === 'running' ? 'var(--run)' : 'var(--accent-hi)'}
                />
                <circle
                  cx="31.8"
                  cy="23"
                  r="2.25"
                  fill={state === 'running' ? 'var(--run)' : 'var(--accent-hi)'}
                />
                <circle cx="22.9" cy="22.2" r="0.72" fill="#fff" />
                <circle cx="32.5" cy="22.2" r="0.72" fill="#fff" />
              </>
            )}
            {yawn ? (
              <ellipse cx="27" cy="27.2" rx="1.7" ry="2.1" fill="currentColor" opacity="0.65" />
            ) : (
              <path
                d="M24.4 26.8q2.6 1.8 5.2 0"
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinecap="round"
                fill="none"
                opacity="0.78"
              />
            )}
          </g>
        )}
      </g>
    </svg>
  )
}

export function GhosynPet({ kbOpen = false, modalOpen = false }: GhosynPetProps) {
  const { board, live, err } = useLive()
  const status = useMemo(() => derivePetStatus(board), [board])

  const [petState, setPetState] = useState<GhosynPetPersistedState>(() => loadPetState())
  const [livePos, setLivePos] = useState<{ x: number; y: number }>(() => ({ x: petState.x, y: petState.y }))
  const [facing, setFacing] = useState<GhosynPetFacing>('left')
  const [isMoving, setIsMoving] = useState(false)
  const [hovering, setHovering] = useState(false)
  const [blinking, setBlinking] = useState(false)
  const [idleMood, setIdleMood] = useState<'calm' | 'curious' | 'yawn'>('calm')
  const [celebrating, setCelebrating] = useState(false)
  const [happyPulse, setHappyPulse] = useState(false)
  const [bubbleText, setBubbleText] = useState('')
  const [popOpen, setPopOpen] = useState(false)
  const [dragging, setDragging] = useState(false)
  const [overlayBlocked, setOverlayBlocked] = useState(() => hasBlockingOverlay())

  const roaming = petState.roaming !== false

  const rootRef = useRef<HTMLDivElement>(null)
  const petStateRef = useRef(petState)
  petStateRef.current = petState
  const livePosRef = useRef(livePos)
  livePosRef.current = livePos
  const idleHintRef = useRef(0)
  const prevBoardRef = useRef<{ state: GhosynPetState; endedToday: number; initialized: boolean }>({
    state: status.state,
    endedToday: board?.tickets?.endedToday ?? 0,
    initialized: false,
  })
  const bubbleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const celebrateTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const happyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const dragRef = useRef<{
    active: boolean
    moved: boolean
    startClientX: number
    startClientY: number
    startX: number
    startY: number
  } | null>(null)

  const showBubble = useCallback((text: string, durationMs = 3400) => {
    if (!text) return
    setBubbleText(text)
    if (bubbleTimerRef.current) clearTimeout(bubbleTimerRef.current)
    bubbleTimerRef.current = setTimeout(() => {
      setBubbleText('')
      bubbleTimerRef.current = null
    }, durationMs)
  }, [])

  const triggerHappy = useCallback((withBubble = false) => {
    setHappyPulse(true)
    if (withBubble) showBubble('换个位置继续值守~', 2200)
    if (happyTimerRef.current) clearTimeout(happyTimerRef.current)
    happyTimerRef.current = setTimeout(() => {
      setHappyPulse(false)
      happyTimerRef.current = null
    }, 1250)
  }, [showBubble])

  // 卸载清理瞬态定时器
  useEffect(() => () => {
    if (bubbleTimerRef.current) clearTimeout(bubbleTimerRef.current)
    if (celebrateTimerRef.current) clearTimeout(celebrateTimerRef.current)
    if (happyTimerRef.current) clearTimeout(happyTimerRef.current)
  }, [])

  // 监听全局 DOM 模态框/Sheet/软键盘遮罩，及时让位隐藏
  useEffect(() => {
    if (typeof document === 'undefined') return
    const check = () => setOverlayBlocked(hasBlockingOverlay())
    check()
    const observer = new MutationObserver(check)
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class', 'aria-modal'],
    })
    return () => observer.disconnect()
  }, [])

  const isHidden = Boolean(kbOpen || modalOpen || overlayBlocked)

  useEffect(() => {
    if (isHidden) {
      setPopOpen(false)
      setBubbleText('')
    }
  }, [isHidden])

  // 检测任务完成（endedToday 增加或运行态顺利切回空闲）及关键状态切换，触发欢呼与状态微气泡
  useEffect(() => {
    const endedToday = board?.tickets?.endedToday ?? 0
    const prev = prevBoardRef.current
    if (!prev.initialized) {
      prevBoardRef.current = { state: status.state, endedToday, initialized: true }
      return
    }
    const justCompleted = endedToday > prev.endedToday
      || ((prev.state === 'running' || prev.state === 'multi_running') && status.state === 'idle')
    if (justCompleted) {
      setCelebrating(true)
      showBubble('任务完成啦 ✨', 3800)
      if (celebrateTimerRef.current) clearTimeout(celebrateTimerRef.current)
      celebrateTimerRef.current = setTimeout(() => {
        setCelebrating(false)
        celebrateTimerRef.current = null
      }, 3800)
    } else if (prev.state !== status.state) {
      const nextAct = derivePetAction({
        state: status.state,
        moving: false,
        celebrating: false,
        happyPulse: false,
        idleMood: 'calm',
      })
      showBubble(buildPetBubbleText(status, nextAct, idleHintRef.current++), 3400)
    }
    prevBoardRef.current = { state: status.state, endedToday, initialized: true }
  }, [board?.tickets?.endedToday, status, showBubble])

  // 自然眨眼微动效（清醒且可见时周期眨眼）
  useEffect(() => {
    if (isHidden || petState.collapsed || status.state === 'paused' || status.state === 'alert' || prefersReducedMotion()) {
      setBlinking(false)
      return
    }
    let blinkTimer: ReturnType<typeof setTimeout> | null = null
    let reopenTimer: ReturnType<typeof setTimeout> | null = null
    let cancelled = false
    const schedule = () => {
      const delay = 3200 + Math.round(Math.random() * 2400)
      blinkTimer = setTimeout(() => {
        if (cancelled) return
        setBlinking(true)
        reopenTimer = setTimeout(() => {
          if (cancelled) return
          setBlinking(false)
          schedule()
        }, 150)
      }, delay)
    }
    schedule()
    return () => {
      cancelled = true
      if (blinkTimer) clearTimeout(blinkTimer)
      if (reopenTimer) clearTimeout(reopenTimer)
    }
  }, [isHidden, petState.collapsed, status.state])

  // 自主巡游引擎（平滑 RAF 移动 + 状态自适应速度/停顿 + 悬停/弹窗/拖拽自动暂停）
  useEffect(() => {
    const profile = getRoamProfile(status.state)
    const shouldRoam = roaming
      && profile.canRoam
      && !dragging
      && !popOpen
      && !hovering
      && !isHidden
      && !petState.collapsed
      && !prefersReducedMotion()

    if (!shouldRoam) {
      setIsMoving(false)
      return
    }

    let cancelled = false
    let dwellTimer: ReturnType<typeof setTimeout> | null = null
    let rafId: number | null = null

    const clearTimers = () => {
      if (dwellTimer !== null) {
        clearTimeout(dwellTimer)
        dwellTimer = null
      }
      if (rafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId)
        rafId = null
      }
    }

    const scheduleNextHop = (initial = false) => {
      if (cancelled) return
      if (typeof document !== 'undefined' && document.hidden) {
        dwellTimer = setTimeout(() => scheduleNextHop(false), 1800)
        return
      }
      const dwellMs = initial
        ? Math.min(profile.minDwellMs, 1800)
        : Math.round(profile.minDwellMs + Math.random() * (profile.maxDwellMs - profile.minDwellMs))

      dwellTimer = setTimeout(() => {
        if (cancelled) return
        if (typeof document !== 'undefined' && document.hidden) {
          scheduleNextHop(false)
          return
        }
        const { width, height } = getViewportSize()
        const start = clampPetPosition(
          livePosRef.current.x,
          livePosRef.current.y,
          width,
          height,
          petStateRef.current.collapsed,
        )
        const target = pickNextWanderTarget(
          start.x,
          start.y,
          width,
          height,
          status.state,
          petStateRef.current.collapsed,
        )
        const dx = target.x - start.x
        const dy = target.y - start.y
        const dist = Math.hypot(dx, dy)
        if (dist < 4) {
          scheduleNextHop(false)
          return
        }

        if (Math.abs(dx) >= 3) {
          setFacing(dx < 0 ? 'left' : 'right')
        }
        setIdleMood('calm')
        setIsMoving(true)

        const durationMs = Math.max(650, Math.min(4200, Math.round((dist / Math.max(20, profile.speedPxPerSec)) * 1000)))
        const arcLift = Math.min(18, Math.max(4, dist * 0.06))
        const startTime = typeof performance !== 'undefined' ? performance.now() : Date.now()

        const step = (now: number) => {
          if (cancelled) return
          const elapsed = Math.max(0, now - startTime)
          const t = Math.min(1, elapsed / durationMs)
          // 三次缓入缓出 + 轻微飞行弧度
          const eased = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2
          const hopOffset = -Math.sin(t * Math.PI) * arcLift
          const curSize = getViewportSize()
          const next = clampPetPosition(
            start.x + dx * eased,
            start.y + dy * eased + hopOffset,
            curSize.width,
            curSize.height,
            petStateRef.current.collapsed,
          )
          livePosRef.current = next
          setLivePos(next)

          if (t < 1 && typeof requestAnimationFrame === 'function') {
            rafId = requestAnimationFrame(step)
          } else {
            rafId = null
            setIsMoving(false)
            // 到达后在空闲态随机做一点可爱表情变化（好奇张望 / 打哈欠 / 偶尔冒一句轻量气泡）
            if (status.state === 'idle') {
              const moodRoll = Math.random()
              setIdleMood(moodRoll < 0.42 ? 'curious' : moodRoll < 0.62 ? 'yawn' : 'calm')
              if (moodRoll > 0.84) {
                showBubble(buildPetBubbleText(status, 'idle', idleHintRef.current++), 2600)
              }
            } else if (status.state === 'needs_person' || status.state === 'alert') {
              if (Math.random() < 0.45) {
                const act = derivePetAction({
                  state: status.state,
                  moving: false,
                  celebrating: false,
                  happyPulse: false,
                  idleMood: 'calm',
                })
                showBubble(buildPetBubbleText(status, act, idleHintRef.current++), 2800)
              }
            }
            scheduleNextHop(false)
          }
        }

        if (typeof requestAnimationFrame === 'function') {
          rafId = requestAnimationFrame(step)
        } else {
          livePosRef.current = target
          setLivePos(target)
          setIsMoving(false)
          scheduleNextHop(false)
        }
      }, dwellMs)
    }

    scheduleNextHop(true)
    return () => {
      cancelled = true
      clearTimers()
      setIsMoving(false)
    }
  }, [roaming, status, dragging, popOpen, hovering, isHidden, petState.collapsed, showBubble])

  // 视口尺寸变化时自动重钳制坐标或重算默认停靠角
  useEffect(() => {
    if (typeof window === 'undefined') return
    const onResize = () => {
      const { width, height } = getViewportSize()
      setPetState(prev => {
        const nextPos = prev.docked
          ? getDefaultPetPosition(width, height, prev.collapsed)
          : clampPetPosition(prev.x, prev.y, width, height, prev.collapsed)
        const clampedLive = prev.docked && prev.roaming === false
          ? nextPos
          : clampPetPosition(livePosRef.current.x, livePosRef.current.y, width, height, prev.collapsed)
        livePosRef.current = clampedLive
        setLivePos(clampedLive)
        if (nextPos.x === prev.x && nextPos.y === prev.y) return prev
        const next = { ...prev, x: nextPos.x, y: nextPos.y }
        savePetState(next)
        return next
      })
    }
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  // 点击浮卡外部或按下 Esc 时收起浮卡
  useEffect(() => {
    if (!popOpen) return
    const onDocPointerDown = (e: Event) => {
      const target = e.target as Node | null
      if (rootRef.current && target && !rootRef.current.contains(target)) {
        setPopOpen(false)
      }
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !hasOpenSheet()) {
        setPopOpen(false)
      }
    }
    window.addEventListener('pointerdown', onDocPointerDown)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('pointerdown', onDocPointerDown)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [popOpen])

  const onOrbPointerDown = useCallback((e: React.PointerEvent<HTMLButtonElement>) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return
    try { e.currentTarget.setPointerCapture?.(e.pointerId) } catch { /* 忽略不支持 capture 的环境 */ }

    const cur = livePosRef.current
    dragRef.current = {
      active: true,
      moved: false,
      startClientX: e.clientX ?? 0,
      startClientY: e.clientY ?? 0,
      startX: cur.x,
      startY: cur.y,
    }

    const onPointerMove = (ev: PointerEvent) => {
      const drag = dragRef.current
      if (!drag?.active) return
      const dx = (ev.clientX ?? 0) - drag.startClientX
      const dy = (ev.clientY ?? 0) - drag.startClientY
      if (!drag.moved && Math.hypot(dx, dy) >= PET_DRAG_THRESHOLD_PX) {
        drag.moved = true
        setDragging(true)
        setPopOpen(false)
        setBubbleText('')
      }
      if (drag.moved) {
        if (Math.abs(dx) >= 4) setFacing(dx < 0 ? 'left' : 'right')
        const { width, height } = getViewportSize()
        const clamped = clampPetPosition(
          drag.startX + dx,
          drag.startY + dy,
          width,
          height,
          petStateRef.current.collapsed,
        )
        livePosRef.current = clamped
        setLivePos(clamped)
        setPetState(prev => ({ ...prev, x: clamped.x, y: clamped.y, docked: false }))
      }
    }

    const finishPointer = (ev: PointerEvent) => {
      window.removeEventListener('pointermove', onPointerMove)
      window.removeEventListener('pointerup', finishPointer)
      window.removeEventListener('pointercancel', finishPointer)
      const drag = dragRef.current
      dragRef.current = null
      setDragging(false)
      if (!drag?.active) return

      if (drag.moved) {
        const dx = (ev.clientX ?? drag.startClientX) - drag.startClientX
        const dy = (ev.clientY ?? drag.startClientY) - drag.startClientY
        const { width, height } = getViewportSize()
        const clamped = clampPetPosition(
          drag.startX + dx,
          drag.startY + dy,
          width,
          height,
          petStateRef.current.collapsed,
        )
        const next: GhosynPetPersistedState = {
          ...petStateRef.current,
          x: clamped.x,
          y: clamped.y,
          docked: false,
        }
        livePosRef.current = clamped
        setLivePos(clamped)
        setPetState(next)
        savePetState(next)
        triggerHappy(true)
      } else {
        // 移动小于 5px 视为点击交互
        if (petStateRef.current.collapsed) {
          const { width, height } = getViewportSize()
          const nextPos = petStateRef.current.docked
            ? getDefaultPetPosition(width, height, false)
            : clampPetPosition(livePosRef.current.x, livePosRef.current.y, width, height, false)
          const next: GhosynPetPersistedState = {
            ...petStateRef.current,
            x: nextPos.x,
            y: nextPos.y,
            collapsed: false,
          }
          livePosRef.current = nextPos
          setLivePos(nextPos)
          setPetState(next)
          savePetState(next)
          setPopOpen(true)
        } else {
          setPopOpen(v => !v)
        }
        triggerHappy(false)
      }
    }

    window.addEventListener('pointermove', onPointerMove)
    window.addEventListener('pointerup', finishPointer)
    window.addEventListener('pointercancel', finishPointer)
  }, [triggerHappy])

  const onOrbKeyDown = useCallback((e: React.KeyboardEvent<HTMLButtonElement>) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      if (petStateRef.current.collapsed) {
        const { width, height } = getViewportSize()
        const nextPos = petStateRef.current.docked
          ? getDefaultPetPosition(width, height, false)
          : clampPetPosition(livePosRef.current.x, livePosRef.current.y, width, height, false)
        const next: GhosynPetPersistedState = {
          ...petStateRef.current,
          x: nextPos.x,
          y: nextPos.y,
          collapsed: false,
        }
        livePosRef.current = nextPos
        setLivePos(nextPos)
        setPetState(next)
        savePetState(next)
        setPopOpen(true)
      } else {
        setPopOpen(v => !v)
      }
    }
  }, [])

  const dockToDefault = useCallback(() => {
    const { width, height } = getViewportSize()
    const def = getDefaultPetPosition(width, height, false)
    const next: GhosynPetPersistedState = {
      ...petStateRef.current,
      x: def.x,
      y: def.y,
      docked: true,
      collapsed: false,
    }
    livePosRef.current = def
    setLivePos(def)
    setPetState(next)
    savePetState(next)
    setPopOpen(false)
  }, [])

  const toggleCollapse = useCallback(() => {
    const cur = petStateRef.current
    const nextCollapsed = !cur.collapsed
    const { width, height } = getViewportSize()
    const nextPos = cur.docked
      ? getDefaultPetPosition(width, height, nextCollapsed)
      : clampPetPosition(livePosRef.current.x, livePosRef.current.y, width, height, nextCollapsed)
    const next: GhosynPetPersistedState = {
      ...cur,
      x: nextPos.x,
      y: nextPos.y,
      docked: cur.docked,
      collapsed: nextCollapsed,
    }
    livePosRef.current = nextPos
    setLivePos(nextPos)
    setPetState(next)
    savePetState(next)
    if (nextCollapsed) {
      setPopOpen(false)
      setBubbleText('')
    }
  }, [])

  const toggleRoaming = useCallback(() => {
    const cur = petStateRef.current
    const nextRoaming = cur.roaming === false
    const next: GhosynPetPersistedState = {
      ...cur,
      x: livePosRef.current.x,
      y: livePosRef.current.y,
      roaming: nextRoaming,
    }
    setPetState(next)
    savePetState(next)
    showBubble(nextRoaming ? '自由巡游已开启~' : '已原地停驻守候', 2200)
  }, [showBubble])

  const { width: vw, height: vh } = getViewportSize()
  const popoverLayout = computePopoverLayout(livePos.x, livePos.y, vw, vh, petState.collapsed)
  const bubbleAlign = livePos.x < 120 ? 'is-left' : livePos.x > vw - 170 ? 'is-right' : 'is-center'
  const liveLabel = live ? '实时' : board ? '轮询' : err ? '离线' : '连接中'
  const action = derivePetAction({
    state: status.state,
    moving: isMoving,
    celebrating,
    happyPulse,
    idleMood,
  })

  const rootClasses = [
    'ghosyn-pet',
    dragging ? 'is-dragging' : '',
    isMoving ? 'is-moving' : '',
    petState.collapsed ? 'is-collapsed' : '',
    isHidden ? 'is-hidden' : '',
  ].filter(Boolean).join(' ')

  return (
    <div
      ref={rootRef}
      className={rootClasses}
      data-testid="ghosyn-pet"
      data-pet-state={status.state}
      data-pet-action={action}
      data-pet-facing={facing}
      data-roaming={roaming ? 'true' : 'false'}
      data-moving={isMoving ? 'true' : 'false'}
      data-collapsed={petState.collapsed ? 'true' : 'false'}
      data-docked={petState.docked ? 'true' : 'false'}
      data-hidden={isHidden ? 'true' : 'false'}
      aria-hidden={isHidden || undefined}
      style={{ transform: `translate3d(${livePos.x}px, ${livePos.y}px, 0)` }}
      onMouseEnter={() => setHovering(true)}
      onMouseLeave={() => setHovering(false)}
    >
      {bubbleText && !popOpen && !petState.collapsed && !dragging && !isHidden && (
        <div className={`ghosyn-pet__bubble ${bubbleAlign}`} role="status" aria-live="polite">
          {bubbleText}
        </div>
      )}

      <button
        type="button"
        className="ghosyn-pet__orb"
        aria-label={petState.collapsed ? `展开 Ghosyn 状态助手（${status.label}）` : `Ghosyn 状态助手：${status.label}`}
        aria-expanded={popOpen}
        title={`${status.label} · ${roaming ? '自由巡游中，' : ''}点击查看详情或拖动`}
        onPointerDown={onOrbPointerDown}
        onKeyDown={onOrbKeyDown}
      >
        <PetCharacterSvg
          state={status.state}
          action={action}
          facing={facing}
          blinking={blinking}
          yawn={action === 'idle' && idleMood === 'yawn'}
          moving={isMoving}
        />
        {status.badge && (
          <span className={`ghosyn-pet__badge is-${status.state}`} aria-hidden="true">
            {status.badge}
          </span>
        )}
      </button>

      {popOpen && !isHidden && (
        <section
          className={`ghosyn-pet__popover ${popoverLayout.vertClass}`}
          style={{ width: `${popoverLayout.width}px`, left: `${popoverLayout.leftOffset}px` }}
          role="region"
          aria-label="Ghosyn 实时运行状态"
        >
          <div className="ghosyn-pet__pophead">
            <span className="ghosyn-pet__statechip">
              <i className={`ghosyn-pet__dot is-${status.state}`} aria-hidden="true" />
              <span>{status.label}</span>
            </span>
            <span className="ghosyn-pet__live">{liveLabel}</span>
          </div>

          <p className="ghosyn-pet__summary">{status.summary}</p>

          {status.engines.length > 0 && (
            <div className="ghosyn-pet__engines" aria-label="活跃执行引擎">
              {status.engines.map(eng => (
                <span key={eng} className="ghosyn-pet__eng">{eng}</span>
              ))}
            </div>
          )}

          <div className="ghosyn-pet__links">
            {status.state === 'needs_person' && (
              <a className="ghosyn-pet__link is-primary" href="#/tickets" onClick={() => setPopOpen(false)}>
                待处理工单
              </a>
            )}
            <a
              className={status.state !== 'needs_person' ? 'ghosyn-pet__link is-primary' : 'ghosyn-pet__link'}
              href="#/workbench"
              onClick={() => setPopOpen(false)}
            >
              工作台
            </a>
            <a className="ghosyn-pet__link" href="#/missions" onClick={() => setPopOpen(false)}>
              DAG 计划
            </a>
            <a className="ghosyn-pet__link" href="#/director" onClick={() => setPopOpen(false)}>
              SA助手
            </a>
          </div>

          <div className="ghosyn-pet__controls">
            <button type="button" className="ghosyn-pet__ctrlbtn" onClick={toggleRoaming}>
              {roaming ? '停止巡游' : '开启巡游'}
            </button>
            <button type="button" className="ghosyn-pet__ctrlbtn" onClick={dockToDefault}>
              停靠默认角
            </button>
            <button type="button" className="ghosyn-pet__ctrlbtn" onClick={toggleCollapse}>
              最小化收起
            </button>
          </div>
        </section>
      )}
    </div>
  )
}
