/**
 * Ghosyn 悬浮宠物空间运动、DOM 禁入区避让、侧栏导引寻路与磁吸贴边引擎。
 * 严格保持 `getPetDimension` / `getDefaultPetPosition` / `clampPetPosition` / `computePopoverLayout` / `getRoamProfile` / `pickNextWanderTarget` 兼容契约。
 */
import type { GhosynPetState, PetPerchSide, RoamProfile } from './types'

export const PET_DRAG_THRESHOLD_PX = 5
export const PET_PERCH_SNAP_PX = 16

export interface RectBox {
  left: number
  top: number
  right: number
  bottom: number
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
  const padX = 10
  const minY = isMobile ? 56 : 12
  const bottomReserve = isMobile ? 74 : 12
  const maxX = Math.max(padX, viewportWidth - size - padX)
  const maxY = Math.max(minY, viewportHeight - size - bottomReserve)
  const safeX = Number.isFinite(x) ? x : maxX
  const safeY = Number.isFinite(y) ? y : maxY
  return {
    x: Math.round(Math.min(Math.max(safeX, padX), maxX)),
    y: Math.round(Math.min(Math.max(safeY, minY), maxY)),
  }
}

/** 按当前任务调度状态返回自主巡游参数（速度、停留时长与步长范围）。 */
export function getRoamProfile(state: GhosynPetState): RoamProfile {
  switch (state) {
    case 'paused':
      return { canRoam: false, speedPxPerSec: 0, minDwellMs: 8000, maxDwellMs: 12000, stepRangePx: [0, 0] }
    case 'multi_running':
      return { canRoam: true, speedPxPerSec: 122, minDwellMs: 900, maxDwellMs: 1900, stepRangePx: [140, 320] }
    case 'running':
      return { canRoam: true, speedPxPerSec: 90, minDwellMs: 1300, maxDwellMs: 2500, stepRangePx: [110, 260] }
    case 'needs_person':
      return { canRoam: true, speedPxPerSec: 72, minDwellMs: 2200, maxDwellMs: 3600, stepRangePx: [64, 150] }
    case 'alert':
      return { canRoam: true, speedPxPerSec: 96, minDwellMs: 1100, maxDwellMs: 2100, stepRangePx: [70, 170] }
    case 'idle':
    default:
      return { canRoam: true, speedPxPerSec: 46, minDwellMs: 3600, maxDwellMs: 6800, stepRangePx: [80, 200] }
  }
}

/** 收集页面中应避让的 DOM 禁入区（当前聚焦输入框、输入舱、代码编辑器及显式 `[data-pet-avoid]` 容器）。 */
export function collectNoGoRects(): RectBox[] {
  if (typeof document === 'undefined') return []
  const boxes: RectBox[] = []
  const padRect = (r: DOMRect, pad: number) => {
    if (r.width <= 0 || r.height <= 0) return
    boxes.push({ left: r.left - pad, top: r.top - pad, right: r.right + pad, bottom: r.bottom + pad })
  }

  // 1. 当前聚焦的输入控件（给予更宽 48px 安全边距，确保绝不挡打字与发送按钮）
  const active = document.activeElement as HTMLElement | null
  if (active && (active.tagName === 'TEXTAREA' || active.tagName === 'INPUT' || active.isContentEditable)) {
    padRect(active.getBoundingClientRect(), 48)
  }

  // 2. 平台核心输入舱与显式避让容器
  const selectors = '.dir-box, .wb-composebox, .dir-composer-wrap, [data-pet-avoid]'
  try {
    document.querySelectorAll<HTMLElement>(selectors).forEach(el => {
      padRect(el.getBoundingClientRect(), 18)
    })
  } catch { /* ignore */ }
  return boxes
}

/** 判断矩形（宠物）与任一禁入区是否重叠，返回重叠面积（0 表示完全安全）。 */
export function overlapAreaWithNoGo(x: number, y: number, size: number, noGoRects: readonly RectBox[]): number {
  let area = 0
  const r = x + size
  const b = y + size
  for (const box of noGoRects) {
    const ox = Math.max(0, Math.min(r, box.right) - Math.max(x, box.left))
    const oy = Math.max(0, Math.min(b, box.bottom) - Math.max(y, box.top))
    area += ox * oy
  }
  return area
}

/** 若宠物正处在某个禁入区内，计算最近的边缘安全滑让坐标。 */
export function findEscapePosition(
  x: number,
  y: number,
  viewportWidth: number,
  viewportHeight: number,
  collapsed: boolean,
  noGoRects: readonly RectBox[],
): { x: number; y: number } | null {
  const size = getPetDimension(collapsed)
  if (overlapAreaWithNoGo(x, y, size, noGoRects) === 0) return null
  const candidates = [
    clampPetPosition(viewportWidth - size - 20, Math.min(y, Math.max(64, viewportHeight * 0.25)), viewportWidth, viewportHeight, collapsed),
    clampPetPosition(viewportWidth - size - 20, 64, viewportWidth, viewportHeight, collapsed),
    clampPetPosition(20, 64, viewportWidth, viewportHeight, collapsed),
    clampPetPosition(viewportWidth - size - 20, Math.max(64, y - 160), viewportWidth, viewportHeight, collapsed),
    clampPetPosition(20, Math.max(64, y - 160), viewportWidth, viewportHeight, collapsed),
    getDefaultPetPosition(viewportWidth, viewportHeight, collapsed),
  ]
  let best = candidates[0]!
  let bestOverlap = Number.POSITIVE_INFINITY
  for (const c of candidates) {
    const ov = overlapAreaWithNoGo(c.x, c.y, size, noGoRects)
    if (ov < bestOverlap) {
      bestOverlap = ov
      best = c
      if (ov === 0) break
    }
  }
  return best
}

/** 查找桌面侧栏或移动端底部导航对应链接的安全导引落点（用于待审批/待办意图寻路）。 */
export function findNavGuideTarget(
  href: string,
  viewportWidth: number,
  viewportHeight: number,
  collapsed: boolean,
): { x: number; y: number } | null {
  if (typeof document === 'undefined' || !href) return null
  const size = getPetDimension(collapsed)
  const isMobile = viewportWidth < 960
  try {
    const sel = isMobile
      ? `a.mtabbar__item[href="${href}"], a.aside__item[href="${href}"]`
      : `a.aside__item[href="${href}"]`
    const el = document.querySelector<HTMLElement>(sel)
    if (!el) return null
    const rect = el.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return null
    if (isMobile) {
      return clampPetPosition(rect.left + rect.width / 2 - size / 2, rect.top - size - 14, viewportWidth, viewportHeight, collapsed)
    }
    return clampPetPosition(rect.right + 14, rect.top + rect.height / 2 - size / 2, viewportWidth, viewportHeight, collapsed)
  } catch {
    return null
  }
}

/** 判断拖拽松手后是否应触发左右磁吸半隐栖息。 */
export function detectMagneticPerch(x: number, viewportWidth: number, collapsed: boolean): PetPerchSide {
  const size = getPetDimension(collapsed)
  if (x <= PET_PERCH_SNAP_PX) return 'left'
  if (x >= viewportWidth - size - PET_PERCH_SNAP_PX) return 'right'
  return 'none'
}

/**
 * 为自主巡游挑选下一个目标坐标：
 * - 优先沿边缘安全走廊（底部安全带 / 右侧走廊 / 左侧走廊）游走，避免挡住正文中央区域
 * - 自动对 DOM 禁入区（聚焦输入框 / 输入舱）做碰撞打分，挑出完全不遮挡的最佳目标点
 * - 保证返回值始终通过 clampPetPosition 钳制在当前视口安全区内
 */
export function pickNextWanderTarget(
  currentX: number,
  currentY: number,
  viewportWidth: number,
  viewportHeight: number,
  state: GhosynPetState,
  collapsed = false,
  rand: () => number = Math.random,
  noGoRects: readonly RectBox[] = [],
): { x: number; y: number } {
  const size = getPetDimension(collapsed)
  const profile = getRoamProfile(state)
  const isMobile = viewportWidth < 960
  const padX = isMobile ? 10 : 12
  const minY = isMobile ? 56 : 12
  const bottomReserve = isMobile ? 74 : 12
  const maxX = Math.max(padX, viewportWidth - size - padX)
  const maxY = Math.max(minY, viewportHeight - size - bottomReserve)

  if (!profile.canRoam || (maxX <= padX && maxY <= minY)) {
    return clampPetPosition(currentX, currentY, viewportWidth, viewportHeight, collapsed)
  }

  const [minStep, maxStep] = profile.stepRangePx
  const mobileScale = isMobile ? 0.65 : 1
  const loStep = Math.max(24, minStep * mobileScale)
  const hiStep = Math.max(loStep + 20, maxStep * mobileScale)
  const corridorInsetX = isMobile ? 28 : Math.min(180, viewportWidth * 0.16)
  const corridorInsetY = isMobile ? 72 : Math.min(160, viewportHeight * 0.22)

  let bestTarget = clampPetPosition(currentX, currentY, viewportWidth, viewportHeight, collapsed)
  let bestScore = -Number.POSITIVE_INFINITY

  for (let i = 0; i < 10; i += 1) {
    let rawX: number
    let rawY: number
    const zoneRoll = rand()
    if (isMobile) {
      rawX = padX + rand() * (maxX - padX)
      rawY = zoneRoll < 0.72
        ? Math.max(minY, maxY - rand() * Math.min(110, maxY - minY))
        : minY + rand() * (maxY - minY)
    } else if (state === 'alert' || state === 'needs_person') {
      const angle = rand() * Math.PI * 2
      const dist = loStep + rand() * (hiStep - loStep)
      rawX = currentX + Math.cos(angle) * dist
      rawY = currentY + Math.sin(angle) * dist
    } else if (zoneRoll < 0.45) {
      rawX = Math.max(padX, maxX - rand() * corridorInsetX)
      rawY = minY + rand() * (maxY - minY)
    } else if (zoneRoll < 0.85) {
      rawX = padX + rand() * (maxX - padX)
      rawY = Math.max(minY, maxY - rand() * corridorInsetY)
    } else {
      rawX = padX + rand() * Math.min(corridorInsetX, maxX - padX)
      rawY = minY + rand() * (maxY - minY)
    }

    const cand = clampPetPosition(rawX, rawY, viewportWidth, viewportHeight, collapsed)
    const dist = Math.hypot(cand.x - currentX, cand.y - currentY)
    const overlap = overlapAreaWithNoGo(cand.x, cand.y, size, noGoRects)
    const distOk = dist >= loStep * 0.6 && dist <= hiStep * 1.45 ? 100 : Math.min(dist, hiStep) * 0.3
    // 严重惩罚与禁入区重叠的点，同时偏好移动距离适中的点
    const score = distOk - overlap * 20
    if (score > bestScore) {
      bestScore = score
      bestTarget = cand
    }
    if (overlap === 0 && dist >= loStep * 0.65 && dist <= hiStep * 1.35) {
      return cand
    }
  }

  if (Math.hypot(bestTarget.x - currentX, bestTarget.y - currentY) < 20) {
    const dirX = currentX > (padX + maxX) / 2 ? -1 : 1
    const dirY = currentY > (minY + maxY) / 2 ? -1 : 1
    return clampPetPosition(currentX + dirX * loStep, currentY + dirY * (loStep * 0.5), viewportWidth, viewportHeight, collapsed)
  }
  return bestTarget
}

/**
 * 计算展开随身工作舱相对宠物容器的水平偏移、宽度与垂直弹出方向，
 * 保证无论桌面端还是 375px 小屏手机端，工作舱左右边缘严格钳制在 `[margin, viewportWidth - margin]` 内。
 */
export function computePopoverLayout(
  petX: number,
  petY: number,
  viewportWidth: number,
  viewportHeight: number,
  collapsed = false,
): { width: number; leftOffset: number; popBelow: boolean; vertClass: 'is-top' | 'is-bottom'; maxHeight: number } {
  const size = getPetDimension(collapsed)
  const margin = 12
  const maxWidth = viewportWidth < 768 ? 332 : 340
  const width = Math.max(220, Math.min(maxWidth, viewportWidth - margin * 2))
  const petCenterX = petX + size / 2
  const idealLeft = petCenterX > viewportWidth * 0.55
    ? petX + size - width
    : petCenterX < viewportWidth * 0.45
      ? petX
      : petCenterX - width / 2
  const clampedLeft = Math.min(Math.max(idealLeft, margin), Math.max(margin, viewportWidth - width - margin))
  const popBelow = petY < Math.min(340, viewportHeight * 0.48)
  const availH = popBelow
    ? viewportHeight - (petY + size + 16) - (viewportWidth < 960 ? 68 : 16)
    : petY - (viewportWidth < 960 ? 58 : 16) - 16
  const maxHeight = Math.max(240, Math.min(viewportWidth < 768 ? 420 : 500, availH))
  return {
    width: Math.round(width),
    leftOffset: Math.round(clampedLeft - petX),
    popBelow,
    vertClass: popBelow ? 'is-bottom' : 'is-top',
    maxHeight: Math.round(maxHeight),
  }
}
