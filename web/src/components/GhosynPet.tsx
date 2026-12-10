/**
 * Ghosyn 随身智能运维伴侣（Ambient Ops Copilot）主入口：
 * - 消费 `useLive()` 实时态势，通过模块化状态引擎推导 6 主态 + 细分工具/审批/熔断子态
 * - 零 Token 差分事件引擎驱动主动可点击气泡、跨标签页防重响提示音与侧栏目标引路
 * - DOM 禁入区避让（聚焦输入框自动滑让）+ 边缘走廊自主巡游 + 磁吸贴边停栖 + 60ms 节流眼神追踪
 * - 单击展开三段式 4-Tab 随身工作舱（按紧急度自动选 Tab），双击或 Ctrl/Cmd+Shift+G 直达「问 SA」，支持拖入选中文字喂食
 * - 层级严格设为 z-index: 60，低于所有抽屉/遮罩，并保持既有导出与本地存储契约 100% 向后兼容
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useLive } from '../useLive'
import { playGentleChime } from '../sound'
import { hasOpenSheet, toast } from '../ui'
import {
  PET_DRAG_THRESHOLD_PX,
  PET_PERCH_SNAP_PX,
  clampPetPosition,
  collectNoGoRects,
  computePopoverLayout,
  detectMagneticPerch,
  findEscapePosition,
  findNavGuideTarget,
  getDefaultPetPosition,
  getPetDimension,
  getRoamProfile,
  overlapAreaWithNoGo,
  pickNextWanderTarget,
  type RectBox,
} from './pet/locomotion'
import {
  chooseDefaultDeckTab,
  createBoardDiffMemory,
  derivePetAction,
  derivePetStatus,
  diffBoardEvents,
  resolvePageContext,
  type BoardDiffMemory,
} from './pet/state-engine'
import {
  PET_STORAGE_KEY,
  readPersistedPetState,
  subscribeCrossTabPetState,
  writePersistedPetState,
} from './pet/storage'
import { PetCharacterSvg } from './pet/PetCharacterSvg'
import { PetBubble } from './pet/PetBubble'
import { PetDeck } from './pet/PetDeck'
import type {
  GhosynPetAction,
  GhosynPetFacing,
  GhosynPetPersistedState,
  GhosynPetProps,
  GhosynPetState,
  GhosynPetSubstate,
  PetBubbleItem,
  PetDeckTab,
  PetMode,
  PetPageContext,
  PetPerchSide,
  PetStatusView,
  RoamProfile,
} from './pet/types'

export {
  PET_DRAG_THRESHOLD_PX,
  PET_PERCH_SNAP_PX,
  PET_STORAGE_KEY,
  chooseDefaultDeckTab,
  clampPetPosition,
  collectNoGoRects,
  computePopoverLayout,
  createBoardDiffMemory,
  derivePetAction,
  derivePetStatus,
  detectMagneticPerch,
  diffBoardEvents,
  findEscapePosition,
  findNavGuideTarget,
  getDefaultPetPosition,
  getPetDimension,
  getRoamProfile,
  overlapAreaWithNoGo,
  pickNextWanderTarget,
  resolvePageContext,
}

export type {
  BoardDiffMemory,
  GhosynPetAction,
  GhosynPetFacing,
  GhosynPetPersistedState,
  GhosynPetProps,
  GhosynPetState,
  GhosynPetSubstate,
  PetBubbleItem,
  PetDeckTab,
  PetMode,
  PetPageContext,
  PetPerchSide,
  PetStatusView,
  RectBox,
  RoamProfile,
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

function isEditableElement(el: Element | null): boolean {
  if (!el) return false
  const tag = el.tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
  return (el as HTMLElement).isContentEditable === true
}

/** 兼容旧版导出：加载并钳制小宠物本地持久化状态。 */
export function loadPetState(): GhosynPetPersistedState {
  const { width, height } = getViewportSize()
  const fallbackPos = getDefaultPetPosition(width, height, false)
  const fallback: GhosynPetPersistedState = {
    version: 2,
    x: fallbackPos.x,
    y: fallbackPos.y,
    docked: true,
    collapsed: false,
    roaming: true,
    perched: 'none',
    mode: 'smart_roam',
    bubblesEnabled: true,
    soundEnabled: false,
    copilotMode: 'resume_main',
  }
  const saved = readPersistedPetState()
  if (!saved) return fallback
  if (saved.docked) {
    const def = getDefaultPetPosition(width, height, saved.collapsed)
    return { ...saved, x: def.x, y: def.y, perched: 'none' }
  }
  const clamped = clampPetPosition(saved.x, saved.y, width, height, saved.collapsed)
  return { ...saved, x: clamped.x, y: clamped.y }
}

/** 兼容旧版导出：保存宠物持久化状态。 */
export function savePetState(state: GhosynPetPersistedState): void {
  writePersistedPetState(state)
}

/** 兼容旧版导出：生成状态简短氛围气泡文案。 */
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
      return '发现系统告警，点我排查！'
    case 'needs_person':
      return status.badge ? `有 ${status.badge} 项待办等你拍板~` : '等你决策或确认哟~'
    case 'multi_running':
      return `${status.badge || '多'} 路引擎并行冲刺中 ⚡`
    case 'running':
      if (status.substate === 'director_thinking') return 'SA 助手正在后台深度思考…'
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

const BUBBLE_COOLDOWN_MS = 5 * 60 * 1000
const BUBBLE_WINDOW_MS = 60 * 1000
const BUBBLE_MAX_PER_MIN = 2

export function GhosynPet({
  kbOpen = false,
  modalOpen = false,
  routeKey,
  hash,
  isTicketDetail,
  disabledPlugins,
  onOpenCommandPalette,
}: GhosynPetProps) {
  const { board, live, err } = useLive()
  const status = useMemo(() => derivePetStatus(board), [board])
  const pageCtx = useMemo(
    () => resolvePageContext({
      ...(hash !== undefined ? { hash } : {}),
      ...(routeKey !== undefined ? { routeKey } : {}),
      ...(isTicketDetail !== undefined ? { isTicketDetail } : {}),
    }),
    [hash, routeKey, isTicketDetail],
  )

  const [petState, setPetState] = useState<GhosynPetPersistedState>(() => loadPetState())
  const [livePos, setLivePos] = useState<{ x: number; y: number }>(() => ({ x: petState.x, y: petState.y }))
  const [facing, setFacing] = useState<GhosynPetFacing>('left')
  const [isMoving, setIsMoving] = useState(false)
  const [hovering, setHovering] = useState(false)
  const [blinking, setBlinking] = useState(false)
  const [idleMood, setIdleMood] = useState<'calm' | 'curious' | 'sleepy'>('calm')
  const [celebrating, setCelebrating] = useState(false)
  const [happyPulse, setHappyPulse] = useState(false)
  const [bubble, setBubble] = useState<PetBubbleItem | null>(null)
  const [popOpen, setPopOpen] = useState(false)
  const [activeTab, setActiveTab] = useState<PetDeckTab>('copilot')
  const [dragging, setDragging] = useState(false)
  const [dragFeedOver, setDragFeedOver] = useState(false)
  const [overlayBlocked, setOverlayBlocked] = useState(() => hasBlockingOverlay())
  const [gaze, setGaze] = useState<{ x: number; y: number }>({ x: 0, y: 0 })
  const [seedPrompt, setSeedPrompt] = useState<{ id: number; text: string } | null>(null)

  const mode: PetMode = petState.mode ?? (petState.roaming === false ? 'docked' : 'smart_roam')
  const roaming = mode === 'smart_roam' && petState.roaming !== false
  const bubblesEnabled = petState.bubblesEnabled !== false
  const soundEnabled = Boolean(petState.soundEnabled)
  const copilotMode = petState.copilotMode === 'standalone' ? 'standalone' : 'resume_main'
  const urgentState = status.state === 'needs_person' || status.state === 'alert'
  const effectivePerch: PetPerchSide = (petState.perched && petState.perched !== 'none' && !urgentState && !popOpen && !hovering && !dragging)
    ? petState.perched
    : 'none'

  const rootRef = useRef<HTMLDivElement>(null)
  const petStateRef = useRef(petState)
  petStateRef.current = petState
  const livePosRef = useRef(livePos)
  livePosRef.current = livePos
  const statusRef = useRef(status)
  statusRef.current = status
  const boardRef = useRef(board)
  boardRef.current = board

  const idleHintRef = useRef(0)
  const seedSeqRef = useRef(0)
  const diffMemRef = useRef<BoardDiffMemory>(createBoardDiffMemory())
  const cooldownRef = useRef<Map<string, number>>(new Map())
  const windowHitsRef = useRef<number[]>([])
  const bubbleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const celebrateTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const happyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const glideRafRef = useRef<number | null>(null)
  const lastClickAtRef = useRef(0)

  const dragRef = useRef<{
    active: boolean
    moved: boolean
    startClientX: number
    startClientY: number
    startX: number
    startY: number
  } | null>(null)

  const clearBubble = useCallback(() => {
    setBubble(null)
    if (bubbleTimerRef.current) {
      clearTimeout(bubbleTimerRef.current)
      bubbleTimerRef.current = null
    }
  }, [])

  const showBubbleItem = useCallback((item: PetBubbleItem, bypassThrottle = false) => {
    const cur = petStateRef.current
    if (cur.mode === 'focus' && !bypassThrottle) return
    if (cur.bubblesEnabled === false && !bypassThrottle) return

    const now = Date.now()
    if (!bypassThrottle && item.eventKey) {
      const last = cooldownRef.current.get(item.eventKey)
      if (last !== undefined && now - last < BUBBLE_COOLDOWN_MS) return
      const urgent = item.tone === 'warn' || item.tone === 'error'
      windowHitsRef.current = windowHitsRef.current.filter(ts => now - ts < BUBBLE_WINDOW_MS)
      if (!urgent && windowHitsRef.current.length >= BUBBLE_MAX_PER_MIN) return
      cooldownRef.current.set(item.eventKey, now)
      windowHitsRef.current.push(now)
    }

    setBubble(item)
    if (bubbleTimerRef.current) clearTimeout(bubbleTimerRef.current)
    bubbleTimerRef.current = setTimeout(() => {
      setBubble(null)
      bubbleTimerRef.current = null
    }, item.durationMs || 3600)
  }, [])

  const showSimpleBubble = useCallback((text: string, durationMs = 3000, bypassThrottle = true) => {
    if (!text) return
    showBubbleItem({
      id: `sb_${Date.now()}`,
      eventKey: '',
      text,
      tone: 'info',
      durationMs,
    }, bypassThrottle)
  }, [showBubbleItem])

  const triggerHappy = useCallback((withBubble = false) => {
    setHappyPulse(true)
    if (withBubble) showSimpleBubble('换个位置继续值守~', 2200, true)
    if (happyTimerRef.current) clearTimeout(happyTimerRef.current)
    happyTimerRef.current = setTimeout(() => {
      setHappyPulse(false)
      happyTimerRef.current = null
    }, 1250)
  }, [showSimpleBubble])

  /** 平滑单段滑行到指定坐标（用于输入框避让与侧栏导引寻路）。 */
  const glideTo = useCallback((target: { x: number; y: number }, speedPxPerSec = 260) => {
    if (glideRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(glideRafRef.current)
      glideRafRef.current = null
    }
    const start = { ...livePosRef.current }
    const dx = target.x - start.x
    const dy = target.y - start.y
    const dist = Math.hypot(dx, dy)
    if (dist < 4) return
    if (Math.abs(dx) >= 3) setFacing(dx < 0 ? 'left' : 'right')

    if (prefersReducedMotion() || typeof requestAnimationFrame !== 'function') {
      livePosRef.current = target
      setLivePos(target)
      return
    }

    setIsMoving(true)
    const durationMs = Math.max(260, Math.min(1200, Math.round((dist / speedPxPerSec) * 1000)))
    const startTime = typeof performance !== 'undefined' ? performance.now() : Date.now()

    const step = (now: number) => {
      const t = Math.min(1, Math.max(0, now - startTime) / durationMs)
      const eased = 1 - Math.pow(1 - t, 3)
      const { width, height } = getViewportSize()
      const next = clampPetPosition(
        start.x + dx * eased,
        start.y + dy * eased,
        width,
        height,
        petStateRef.current.collapsed,
      )
      livePosRef.current = next
      setLivePos(next)
      if (t < 1) {
        glideRafRef.current = requestAnimationFrame(step)
      } else {
        glideRafRef.current = null
        setIsMoving(false)
      }
    }
    glideRafRef.current = requestAnimationFrame(step)
  }, [])

  // 卸载清理所有定时器与 RAF
  useEffect(() => () => {
    if (bubbleTimerRef.current) clearTimeout(bubbleTimerRef.current)
    if (celebrateTimerRef.current) clearTimeout(celebrateTimerRef.current)
    if (happyTimerRef.current) clearTimeout(happyTimerRef.current)
    if (glideRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(glideRafRef.current)
    }
  }, [])

  // 跨标签页偏好同步（专注免打扰 / 巡游 / 气泡 / 声音 / 会话轨道）
  useEffect(() => subscribeCrossTabPetState(synced => {
    setPetState(prev => ({
      ...prev,
      mode: synced.mode,
      roaming: synced.roaming,
      bubblesEnabled: synced.bubblesEnabled,
      soundEnabled: synced.soundEnabled,
      copilotMode: synced.copilotMode,
    }))
  }), [])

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
      clearBubble()
    }
  }, [isHidden, clearBubble])

  // 统一打开随身工作舱（可指定目标 Tab，否则按紧急程度智能选择）
  const openDeck = useCallback((preferredTab?: PetDeckTab) => {
    const cur = petStateRef.current
    if (cur.collapsed) {
      const { width, height } = getViewportSize()
      const nextPos = cur.docked
        ? getDefaultPetPosition(width, height, false)
        : clampPetPosition(livePosRef.current.x, livePosRef.current.y, width, height, false)
      const next: GhosynPetPersistedState = { ...cur, x: nextPos.x, y: nextPos.y, collapsed: false, perched: 'none' }
      livePosRef.current = nextPos
      setLivePos(nextPos)
      setPetState(next)
      savePetState(next)
    }
    setActiveTab(preferredTab ?? chooseDefaultDeckTab(boardRef.current, statusRef.current))
    setPopOpen(true)
    clearBubble()
  }, [clearBubble])

  const changeMode = useCallback((nextMode: PetMode) => {
    const cur = petStateRef.current
    const next: GhosynPetPersistedState = {
      ...cur,
      x: livePosRef.current.x,
      y: livePosRef.current.y,
      mode: nextMode,
      roaming: nextMode === 'smart_roam',
    }
    setPetState(next)
    savePetState(next)
    if (nextMode === 'focus') {
      clearBubble()
      toast('Ghosyn 已进入专注免打扰模式（静默气泡与巡游）')
    } else if (nextMode === 'docked') {
      showSimpleBubble('已切换为停靠静驻', 2000, true)
    } else {
      showSimpleBubble('智能巡游已开启~', 2000, true)
    }
  }, [clearBubble, showSimpleBubble])

  // 全局快捷键 Ctrl/Cmd+Shift+G 与 CommandPalette 自定义事件监听
  useEffect(() => {
    if (typeof window === 'undefined') return
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'g') {
        if (isEditableElement(document.activeElement)) return
        if (isHidden) return
        e.preventDefault()
        setPopOpen(prev => {
          if (prev && activeTab === 'copilot') return false
          const cur = petStateRef.current
          if (cur.collapsed) {
            const { width, height } = getViewportSize()
            const nextPos = cur.docked
              ? getDefaultPetPosition(width, height, false)
              : clampPetPosition(livePosRef.current.x, livePosRef.current.y, width, height, false)
            const next: GhosynPetPersistedState = { ...cur, x: nextPos.x, y: nextPos.y, collapsed: false, perched: 'none' }
            livePosRef.current = nextPos
            setLivePos(nextPos)
            setPetState(next)
            savePetState(next)
          }
          setActiveTab('copilot')
          return true
        })
        clearBubble()
      }
    }
    const onOpenEvent = (ev: Event) => {
      const detail = (ev as CustomEvent<{ tab?: PetDeckTab }>).detail
      openDeck(detail?.tab)
    }
    const onToggleFocusEvent = () => {
      const curMode = petStateRef.current.mode ?? 'smart_roam'
      changeMode(curMode === 'focus' ? 'smart_roam' : 'focus')
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('ghosyn-pet-open', onOpenEvent)
    window.addEventListener('ghosyn-pet-toggle-focus', onToggleFocusEvent)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('ghosyn-pet-open', onOpenEvent)
      window.removeEventListener('ghosyn-pet-toggle-focus', onToggleFocusEvent)
    }
  }, [isHidden, activeTab, clearBubble, openDeck, changeMode])

  // 零 Token 差分事件引擎：捕捉任务完成/失败、新增审批、SA 完成、模型熔断、预算/磁盘预警
  useEffect(() => {
    if (!board) return
    const prevState = diffMemRef.current.state
    const wasInit = diffMemRef.current.initialized
    const { next, diff } = diffBoardEvents(diffMemRef.current, board, status, pageCtx)
    diffMemRef.current = next
    if (!wasInit) return

    if (diff.celebrate) {
      setCelebrating(true)
      if (celebrateTimerRef.current) clearTimeout(celebrateTimerRef.current)
      celebrateTimerRef.current = setTimeout(() => {
        setCelebrating(false)
        celebrateTimerRef.current = null
      }, 3800)

      const celBubble = diff.bubbles[0] ?? {
        id: `cel_${Date.now()}`,
        eventKey: '',
        text: diff.celebrateText || '任务完成啦 ✨',
        tone: 'success' as const,
        durationMs: 3800,
      }
      if (petStateRef.current.mode !== 'focus' && petStateRef.current.bubblesEnabled !== false) {
        showBubbleItem(celBubble, true)
      }
    } else if (diff.bubbles.length > 0 && !popOpen && !petStateRef.current.collapsed && !dragging && !isHidden) {
      showBubbleItem(diff.bubbles[0]!)
    } else if (prevState !== status.state && !popOpen && !petStateRef.current.collapsed && !dragging && !isHidden) {
      const nextAct = derivePetAction({
        state: status.state,
        moving: false,
        celebrating: false,
        happyPulse: false,
        idleMood: 'calm',
      })
      showBubbleItem({
        id: `st_${Date.now()}`,
        eventKey: `state:${status.state}`,
        text: buildPetBubbleText(status, nextAct, idleHintRef.current++),
        tone: status.state === 'alert' ? 'error' : status.state === 'needs_person' ? 'warn' : 'info',
        durationMs: 3400,
      })
    }

    if (diff.chimeKind && petStateRef.current.soundEnabled && petStateRef.current.mode !== 'focus') {
      playGentleChime(diff.chimeKind, diff.chimeKey)
    }

    // 目标导向导航引路：出现新待审批或失败告警且处于智能巡游时，主动滑向对应侧栏入口附近
    if (
      diff.guideHref
      && roaming
      && !popOpen
      && !dragging
      && !isHidden
      && !petStateRef.current.collapsed
    ) {
      const { width, height } = getViewportSize()
      const guide = findNavGuideTarget(diff.guideHref, width, height, petStateRef.current.collapsed)
      if (guide) glideTo(guide, 220)
    }
  }, [board, status, pageCtx, popOpen, dragging, isHidden, roaming, showBubbleItem, glideTo])

  // 聚焦页面输入框时自动避让：如果宠物正好挡在输入框上，立刻优雅滑开
  useEffect(() => {
    if (typeof document === 'undefined' || isHidden || popOpen || dragging) return
    const onFocusIn = (e: FocusEvent) => {
      const target = e.target as HTMLElement | null
      if (!target || (rootRef.current && rootRef.current.contains(target))) return
      if (!isEditableElement(target)) return
      const noGo = collectNoGoRects()
      const { width, height } = getViewportSize()
      const escape = findEscapePosition(
        livePosRef.current.x,
        livePosRef.current.y,
        width,
        height,
        petStateRef.current.collapsed,
        noGo,
      )
      if (escape) glideTo(escape, 340)
    }
    document.addEventListener('focusin', onFocusIn)
    return () => document.removeEventListener('focusin', onFocusIn)
  }, [isHidden, popOpen, dragging, glideTo])

  // 60ms 节流鼠标眼神追踪（仅桌面可见且未休眠时启用）
  useEffect(() => {
    if (typeof window === 'undefined' || isHidden || petState.collapsed || dragging || prefersReducedMotion()) {
      setGaze({ x: 0, y: 0 })
      return
    }
    let lastTs = 0
    const onMove = (ev: PointerEvent) => {
      if (ev.pointerType !== 'mouse') return
      const now = typeof performance !== 'undefined' ? performance.now() : Date.now()
      if (now - lastTs < 60) return
      lastTs = now
      const size = getPetDimension(petStateRef.current.collapsed)
      const cx = livePosRef.current.x + size / 2
      const cy = livePosRef.current.y + size / 2
      const dx = ev.clientX - cx
      const dy = ev.clientY - cy
      const dist = Math.hypot(dx, dy) || 1
      const strength = Math.min(1, dist / 260)
      setGaze({
        x: Number(((dx / dist) * 1.6 * strength).toFixed(2)),
        y: Number(((dy / dist) * 1.15 * strength).toFixed(2)),
      })
    }
    window.addEventListener('pointermove', onMove, { passive: true })
    return () => window.removeEventListener('pointermove', onMove)
  }, [isHidden, petState.collapsed, dragging])

  // 自然眨眼微动效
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

  // 智能自主巡游引擎（平滑 RAF 边缘走廊巡逻 + DOM 禁入区躲避）
  useEffect(() => {
    const profile = getRoamProfile(status.state)
    const shouldRoam = roaming
      && profile.canRoam
      && effectivePerch === 'none'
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
      if (dwellTimer !== null) { clearTimeout(dwellTimer); dwellTimer = null }
      if (rafId !== null && typeof cancelAnimationFrame === 'function') { cancelAnimationFrame(rafId); rafId = null }
    }

    const scheduleNextHop = (initial = false) => {
      if (cancelled) return
      if (typeof document !== 'undefined' && document.hidden) {
        dwellTimer = setTimeout(() => scheduleNextHop(false), 1800)
        return
      }
      const dwellMs = initial
        ? Math.min(profile.minDwellMs, 1500)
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
        const noGo = collectNoGoRects()
        const target = pickNextWanderTarget(
          start.x,
          start.y,
          width,
          height,
          status.state,
          petStateRef.current.collapsed,
          Math.random,
          noGo,
        )
        const dx = target.x - start.x
        const dy = target.y - start.y
        const dist = Math.hypot(dx, dy)
        if (dist < 4) {
          scheduleNextHop(false)
          return
        }

        if (Math.abs(dx) >= 3) setFacing(dx < 0 ? 'left' : 'right')
        setIdleMood('calm')
        setIsMoving(true)

        const durationMs = Math.max(650, Math.min(4200, Math.round((dist / Math.max(20, profile.speedPxPerSec)) * 1000)))
        const arcLift = Math.min(18, Math.max(4, dist * 0.06))
        const startTime = typeof performance !== 'undefined' ? performance.now() : Date.now()

        const step = (now: number) => {
          if (cancelled) return
          const elapsed = Math.max(0, now - startTime)
          const t = Math.min(1, elapsed / durationMs)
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
            if (status.state === 'idle') {
              const moodRoll = Math.random()
              setIdleMood(moodRoll < 0.4 ? 'curious' : moodRoll < 0.56 ? 'sleepy' : 'calm')
              if (moodRoll > 0.86) {
                showBubbleItem({
                  id: `idle_${Date.now()}`,
                  eventKey: `idle:${idleHintRef.current % 3}`,
                  text: buildPetBubbleText(status, 'idle', idleHintRef.current++),
                  tone: 'info',
                  durationMs: 2600,
                })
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
  }, [roaming, effectivePerch, status, dragging, popOpen, hovering, isHidden, petState.collapsed, showBubbleItem])

  // 视口尺寸变化时自动重钳制坐标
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

  // 点击浮卡外部或按 Esc 收起随身工作舱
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
    try { e.currentTarget.setPointerCapture?.(e.pointerId) } catch { /* ignore */ }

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
        clearBubble()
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
        setPetState(prev => ({ ...prev, x: clamped.x, y: clamped.y, docked: false, perched: 'none' }))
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
        const perched = detectMagneticPerch(clamped.x, width, petStateRef.current.collapsed)
        const next: GhosynPetPersistedState = {
          ...petStateRef.current,
          x: clamped.x,
          y: clamped.y,
          docked: false,
          perched,
        }
        livePosRef.current = clamped
        setLivePos(clamped)
        setPetState(next)
        savePetState(next)
        triggerHappy(perched === 'none')
      } else {
        const now = Date.now()
        const isDouble = now - lastClickAtRef.current < 320
        lastClickAtRef.current = now

        if (isDouble) {
          openDeck('copilot')
          triggerHappy(false)
          return
        }

        if (petStateRef.current.collapsed) {
          openDeck()
        } else {
          setPopOpen(prev => {
            if (!prev) {
              setActiveTab(chooseDefaultDeckTab(boardRef.current, statusRef.current))
              clearBubble()
              return true
            }
            return false
          })
        }
        triggerHappy(false)
      }
    }

    window.addEventListener('pointermove', onPointerMove)
    window.addEventListener('pointerup', finishPointer)
    window.addEventListener('pointercancel', finishPointer)
  }, [clearBubble, openDeck, triggerHappy])

  const onOrbKeyDown = useCallback((e: React.KeyboardEvent<HTMLButtonElement>) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      if (petStateRef.current.collapsed || !popOpen) {
        openDeck()
      } else {
        setPopOpen(false)
      }
    }
  }, [openDeck, popOpen])

  // 支持将页面选中的报错或代码直接拖到宠物身上喂食给「问 SA」
  const onOrbDragOver = useCallback((e: React.DragEvent<HTMLButtonElement>) => {
    if (e.dataTransfer?.types && Array.from(e.dataTransfer.types).includes('text/plain')) {
      e.preventDefault()
      e.dataTransfer.dropEffect = 'copy'
      setDragFeedOver(true)
    }
  }, [])

  const onOrbDragLeave = useCallback(() => setDragFeedOver(false), [])

  const onOrbDrop = useCallback((e: React.DragEvent<HTMLButtonElement>) => {
    e.preventDefault()
    setDragFeedOver(false)
    const dropped = e.dataTransfer?.getData('text/plain')?.trim() || ''
    if (!dropped) return
    const snippet = dropped.length > 1600 ? `${dropped.slice(0, 1600)}…` : dropped
    setSeedPrompt({ id: ++seedSeqRef.current, text: `请帮我分析这段内容：\n${snippet}` })
    openDeck('copilot')
    triggerHappy(false)
  }, [openDeck, triggerHappy])

  const dockToDefault = useCallback(() => {
    const { width, height } = getViewportSize()
    const def = getDefaultPetPosition(width, height, false)
    const next: GhosynPetPersistedState = {
      ...petStateRef.current,
      x: def.x,
      y: def.y,
      docked: true,
      collapsed: false,
      perched: 'none',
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
      perched: nextCollapsed ? 'none' : cur.perched,
    }
    livePosRef.current = nextPos
    setLivePos(nextPos)
    setPetState(next)
    savePetState(next)
    if (nextCollapsed) {
      setPopOpen(false)
      clearBubble()
    }
  }, [clearBubble])

  const toggleRoaming = useCallback(() => {
    const cur = petStateRef.current
    const nextRoaming = !(cur.roaming !== false && (cur.mode ?? 'smart_roam') === 'smart_roam')
    const nextMode: PetMode = nextRoaming ? 'smart_roam' : (cur.mode === 'focus' ? 'focus' : 'docked')
    const next: GhosynPetPersistedState = {
      ...cur,
      x: livePosRef.current.x,
      y: livePosRef.current.y,
      roaming: nextRoaming,
      mode: nextMode,
      perched: nextRoaming ? 'none' : cur.perched,
    }
    setPetState(next)
    savePetState(next)
    showSimpleBubble(nextRoaming ? '自由巡游已开启~' : '已原地停驻守候', 2200, true)
  }, [showSimpleBubble])

  const toggleBubbles = useCallback(() => {
    const cur = petStateRef.current
    const nextEnabled = cur.bubblesEnabled === false
    const next: GhosynPetPersistedState = { ...cur, bubblesEnabled: nextEnabled }
    setPetState(next)
    savePetState(next)
    if (!nextEnabled) clearBubble()
    toast(nextEnabled ? '已开启宠物主动气泡提示' : '已关闭宠物主动气泡提示')
  }, [clearBubble])

  const toggleSound = useCallback(() => {
    const cur = petStateRef.current
    const nextSound = !cur.soundEnabled
    const next: GhosynPetPersistedState = { ...cur, soundEnabled: nextSound }
    setPetState(next)
    savePetState(next)
    if (nextSound) playGentleChime('attention', `test:${Date.now()}`)
    toast(nextSound ? '已开启宠物关键节点轻柔提示音' : '已关闭宠物提示音')
  }, [])

  const changeCopilotMode = useCallback((nextCopilotMode: 'resume_main' | 'standalone') => {
    const next: GhosynPetPersistedState = { ...petStateRef.current, copilotMode: nextCopilotMode }
    setPetState(next)
    savePetState(next)
  }, [])

  const handleBubbleAction = useCallback((item: PetBubbleItem) => {
    clearBubble()
    if (item.targetTab) {
      openDeck(item.targetTab)
    } else if (item.targetHref) {
      window.location.hash = item.targetHref
    }
  }, [clearBubble, openDeck])

  const { width: vw, height: vh } = getViewportSize()
  const popoverLayout = computePopoverLayout(livePos.x, livePos.y, vw, vh, petState.collapsed)
  const bubbleAlign = livePos.x < 140 ? 'is-left' : livePos.x > vw - 190 ? 'is-right' : 'is-center'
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
    dragFeedOver ? 'is-drop-feed' : '',
  ].filter(Boolean).join(' ')

  return (
    <div
      ref={rootRef}
      className={rootClasses}
      data-testid="ghosyn-pet"
      data-pet-state={status.state}
      data-pet-substate={status.substate}
      data-pet-action={action}
      data-pet-facing={facing}
      data-facing={facing}
      data-roaming={roaming ? 'true' : 'false'}
      data-moving={isMoving ? 'true' : 'false'}
      data-collapsed={petState.collapsed ? 'true' : 'false'}
      data-docked={petState.docked ? 'true' : 'false'}
      data-hidden={isHidden ? 'true' : 'false'}
      data-perched={effectivePerch}
      data-mode={mode}
      aria-hidden={isHidden || undefined}
      style={{ transform: `translate3d(${livePos.x}px, ${livePos.y}px, 0)` }}
      onMouseEnter={() => setHovering(true)}
      onMouseLeave={() => setHovering(false)}
    >
      {bubble && !popOpen && !petState.collapsed && !dragging && !isHidden && (
        <div className={`ghosyn-pet__bubble-wrap ${bubbleAlign}`}>
          <PetBubble
            bubble={bubble}
            onAction={handleBubbleAction}
            onDismiss={clearBubble}
          />
        </div>
      )}

      <button
        type="button"
        className="ghosyn-pet__orb"
        aria-label={petState.collapsed ? `展开 Ghosyn 随身工作舱（${status.label}）` : `Ghosyn 随身工作舱：${status.label}`}
        aria-expanded={popOpen}
        title={`${status.label} · 单击打开工作舱 · 双击或 Ctrl+Shift+G 快问 SA · 拖入文字可直接喂食`}
        onPointerDown={onOrbPointerDown}
        onKeyDown={onOrbKeyDown}
        onDragOver={onOrbDragOver}
        onDragLeave={onOrbDragLeave}
        onDrop={onOrbDrop}
      >
        <PetCharacterSvg
          state={status.state}
          substate={status.substate}
          action={action}
          engineIds={status.engineIds}
          blinking={blinking}
          collapsed={petState.collapsed}
          gazeX={gaze.x}
          gazeY={gaze.y}
        />
        {status.badge && (
          <span className={`ghosyn-pet__badge is-${status.state}`} aria-hidden="true">
            {status.badge}
          </span>
        )}
      </button>

      {popOpen && !isHidden && (
        <PetDeck
          board={board}
          status={status}
          liveLabel={liveLabel}
          activeTab={activeTab}
          onSelectTab={setActiveTab}
          layout={popoverLayout}
          pageCtx={pageCtx}
          disabledPlugins={disabledPlugins}
          roaming={roaming}
          mode={mode}
          bubblesEnabled={bubblesEnabled}
          soundEnabled={soundEnabled}
          copilotMode={copilotMode}
          seedPrompt={seedPrompt}
          onConsumeSeed={() => setSeedPrompt(null)}
          onChangeCopilotMode={changeCopilotMode}
          onChangeMode={changeMode}
          onToggleRoaming={toggleRoaming}
          onToggleBubbles={toggleBubbles}
          onToggleSound={toggleSound}
          onDockDefault={dockToDefault}
          onCollapse={toggleCollapse}
          onOpenCommandPalette={onOpenCommandPalette}
          onClose={() => setPopOpen(false)}
        />
      )}
    </div>
  )
}
