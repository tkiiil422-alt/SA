/**
 * Ghosyn 随身智能运维伴侣（Ambient Ops Copilot — 零重渲染硬件加速旗舰版）：
 * - 消费 `useLive()` 实时态势，结合智能大脑引擎输出 6 主态 + 细分工具子态 + 0-100 系统健康评估与一键自愈剧本；
 * - 巡游、滑行避让、拖拽与 120Hz 鼠标眼动追踪全部走 GPU 合成层直接 DOM/CSS 变量驱动，彻底消除逐帧 React 重渲染；
 * - 零开销覆盖层感知（事件驱动 + 顶层节点监听），根治流式输出期间全树 MutationObserver 掉帧；
 * - 右键 / 长按唤出 6 格快捷指挥环；单击展开 5-Tab 随身工作舱；双击或 Ctrl/Cmd+Shift+G 直达「问 GY」；支持拖入文本与划词喂食；
 * - 层级严格设为 z-index: 60，低于所有抽屉/遮罩，保持既有导出与本地存储契约 100% 向后兼容。
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useLive } from '../useLive'
import { playGentleChime } from '../sound'
import { hasOpenSheet, toast } from '../ui'
import { markOverlayNavigationPending, pushOverlayBackState } from '../platform'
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
  PET_PERSONA_META,
  PET_SLASH_COMMANDS,
  buildDailyBriefing,
  computePetLevel,
  evaluateSystemHealth,
  extractSelectionSnippet,
  formatPersonaCopy,
  parseLocalPetIntent,
} from './pet/intelligence'
import {
  PET_BRAIN_STORAGE_KEY,
  PET_STORAGE_KEY,
  readPersistedPetState,
  readPetBrainProfile,
  recordPetBrainEvent,
  recordPetRouteVisit,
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
  PetBrainProfile,
  PetBubbleItem,
  PetDeckTab,
  PetHealthReport,
  PetInsight,
  PetLocalIntent,
  PetMode,
  PetPageContext,
  PetPerchSide,
  PetPersona,
  PetStatusView,
  RoamProfile,
} from './pet/types'

export {
  PET_BRAIN_STORAGE_KEY,
  PET_DRAG_THRESHOLD_PX,
  PET_PERCH_SNAP_PX,
  PET_PERSONA_META,
  PET_SLASH_COMMANDS,
  PET_STORAGE_KEY,
  buildDailyBriefing,
  chooseDefaultDeckTab,
  clampPetPosition,
  collectNoGoRects,
  computePetLevel,
  computePopoverLayout,
  createBoardDiffMemory,
  derivePetAction,
  derivePetStatus,
  detectMagneticPerch,
  diffBoardEvents,
  evaluateSystemHealth,
  extractSelectionSnippet,
  findEscapePosition,
  findNavGuideTarget,
  formatPersonaCopy,
  getDefaultPetPosition,
  getPetDimension,
  getRoamProfile,
  overlapAreaWithNoGo,
  parseLocalPetIntent,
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
  PetBrainProfile,
  PetBubbleItem,
  PetDeckTab,
  PetHealthReport,
  PetInsight,
  PetLocalIntent,
  PetMode,
  PetPageContext,
  PetPerchSide,
  PetPersona,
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
    persona: 'pro',
    deckExpanded: false,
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
  if (action === 'celebrate') return '任务完成啦'
  if (action === 'happy') return '换个位置继续值守~'
  switch (status.state) {
    case 'paused':
      return '调度暂停，打个盹 Zzz'
    case 'alert':
      return '发现系统告警，点我排查！'
    case 'needs_person':
      return status.badge ? `有 ${status.badge} 项待办等你拍板~` : '等你决策或确认哟~'
    case 'multi_running':
      return `${status.badge || '多'} 路引擎并行冲刺中`
    case 'running':
      if (status.substate === 'director_thinking') return 'GY 智能体正在后台深度思考…'
      if (status.activeTool) return `执行 ${status.activeTool} 中…`
      if (status.engines[0]) return `${status.engines[0]} 专注工作中…`
      return '正在处理工作台任务…'
    case 'idle':
    default: {
      const pool = ['巡逻中，工位平稳~', '随时待命，右键可呼出指挥环', '四处逛逛，状态正常']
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
      '.sheet, .sheet-backdrop, .cmdk-overlay, .sdrawer-mask, .app-shell.is-kb-open, [role="dialog"][aria-modal="true"]:not(.ghosyn-deck)',
    ),
  )
}

const BUBBLE_COOLDOWN_MS = 5 * 60 * 1000
const BUBBLE_WINDOW_MS = 60 * 1000
const BUBBLE_MAX_PER_MIN = 2

export const GhosynPet = memo(function GhosynPet({
  kbOpen = false,
  modalOpen = false,
  routeKey,
  hash,
  isTicketDetail,
  disabledPlugins,
  onOpenCommandPalette,
  onNewChat,
  onSelectTheme,
}: GhosynPetProps) {
  const { board, live, err } = useLive()
  const status = useMemo(() => derivePetStatus(board), [board])
  const health = useMemo(() => evaluateSystemHealth(board, status), [board, status])
  const pageCtx = useMemo(
    () => resolvePageContext({
      ...(hash !== undefined ? { hash } : {}),
      ...(routeKey !== undefined ? { routeKey } : {}),
      ...(isTicketDetail !== undefined ? { isTicketDetail } : {}),
    }),
    [hash, routeKey, isTicketDetail],
  )

  const [petState, setPetState] = useState<GhosynPetPersistedState>(() => loadPetState())
  const [brain, setBrain] = useState<PetBrainProfile>(() => readPetBrainProfile())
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
  const [radialOpen, setRadialOpen] = useState(false)
  const [activeTab, setActiveTab] = useState<PetDeckTab>('copilot')
  const [dragging, setDragging] = useState(false)
  const [dragFeedOver, setDragFeedOver] = useState(false)
  const [overlayBlocked, setOverlayBlocked] = useState(() => hasBlockingOverlay())
  const [seedPrompt, setSeedPrompt] = useState<{ id: number; text: string; autoSend?: boolean } | null>(null)
  const [isMobileViewport, setIsMobileViewport] = useState(() => (typeof window !== 'undefined' ? window.innerWidth < 960 : false))
  const [sheetDetent, setSheetDetent] = useState<'half' | 'full'>('half')

  const mode: PetMode = petState.mode ?? (petState.roaming === false ? 'docked' : 'smart_roam')
  const roaming = mode === 'smart_roam' && petState.roaming !== false
  const bubblesEnabled = petState.bubblesEnabled !== false
  const soundEnabled = Boolean(petState.soundEnabled)
  const copilotMode = petState.copilotMode === 'standalone' ? 'standalone' : 'resume_main'
  const persona: PetPersona = petState.persona ?? 'pro'
  const deckExpanded = Boolean(petState.deckExpanded)
  const levelInfo = useMemo(() => computePetLevel(brain.xp), [brain.xp])
  const urgentState = status.state === 'needs_person' || status.state === 'alert'
  const effectivePerch: PetPerchSide = (
    petState.perched
    && petState.perched !== 'none'
    && !urgentState
    && !popOpen
    && !radialOpen
    && !hovering
    && !dragging
  )
    ? petState.perched
    : 'none'

  const rootRef = useRef<HTMLDivElement>(null)
  const petStateRef = useRef(petState)
  petStateRef.current = petState
  const livePosRef = useRef(livePos)
  const statusRef = useRef(status)
  statusRef.current = status
  const boardRef = useRef(board)
  boardRef.current = board
  const personaRef = useRef(persona)
  personaRef.current = persona

  const idleHintRef = useRef(0)
  const seedSeqRef = useRef(0)
  const diffMemRef = useRef<BoardDiffMemory>(createBoardDiffMemory())
  const cooldownRef = useRef<Map<string, number>>(new Map())
  const windowHitsRef = useRef<number[]>([])
  const bubbleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const celebrateTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const happyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const longPressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const glideRafRef = useRef<number | null>(null)
  const lastClickAtRef = useRef(0)

  const dragRef = useRef<{
    active: boolean
    moved: boolean
    longPressed: boolean
    startClientX: number
    startClientY: number
    startX: number
    startY: number
  } | null>(null)

  /** 硬件合成层直接同步宠物位置，彻底绕过每帧 React 协调。 */
  const applyPosToDom = useCallback((pos: { x: number; y: number }, commitState = false) => {
    livePosRef.current = pos
    if (rootRef.current) {
      rootRef.current.style.transform = `translate3d(${pos.x}px, ${pos.y}px, 0)`
    }
    if (commitState) {
      setLivePos(pos)
    }
  }, [])

  // 记录用户常访路由以支持智能习惯学习
  useEffect(() => {
    if (routeKey) recordPetRouteVisit(routeKey)
  }, [routeKey])

  // 订阅成长档案更新
  useEffect(() => {
    const onBrain = (ev: Event) => {
      const next = (ev as CustomEvent<PetBrainProfile>).detail
      if (next) setBrain(next)
      else setBrain(readPetBrainProfile())
    }
    window.addEventListener('ghosyn-pet-brain-updated', onBrain)
    return () => window.removeEventListener('ghosyn-pet-brain-updated', onBrain)
  }, [])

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

  const triggerHappy = useCallback((withBubble = false, customText?: string) => {
    setHappyPulse(true)
    if (withBubble) showSimpleBubble(customText || '换个位置继续值守~', 2200, true)
    if (happyTimerRef.current) clearTimeout(happyTimerRef.current)
    happyTimerRef.current = setTimeout(() => {
      setHappyPulse(false)
      happyTimerRef.current = null
    }, 1250)
  }, [showSimpleBubble])

  /** 平滑单段滑行到指定坐标（GPU 合成层直接更新，仅结束时提交 React 坐标）。 */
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
      applyPosToDom(target, true)
      return
    }

    setIsMoving(true)
    const durationMs = Math.max(260, Math.min(1200, Math.round((dist / speedPxPerSec) * 1000)))
    const startTime = typeof performance !== 'undefined' ? performance.now() : Date.now()
    const { width, height } = getViewportSize()

    const step = (now: number) => {
      const t = Math.min(1, Math.max(0, now - startTime) / durationMs)
      const eased = 1 - Math.pow(1 - t, 3)
      const next = clampPetPosition(
        start.x + dx * eased,
        start.y + dy * eased,
        width,
        height,
        petStateRef.current.collapsed,
      )
      if (t < 1) {
        applyPosToDom(next, false)
        glideRafRef.current = requestAnimationFrame(step)
      } else {
        glideRafRef.current = null
        applyPosToDom(next, true)
        setIsMoving(false)
      }
    }
    glideRafRef.current = requestAnimationFrame(step)
  }, [applyPosToDom])

  // 卸载清理所有定时器与 RAF
  useEffect(() => () => {
    if (bubbleTimerRef.current) clearTimeout(bubbleTimerRef.current)
    if (celebrateTimerRef.current) clearTimeout(celebrateTimerRef.current)
    if (happyTimerRef.current) clearTimeout(happyTimerRef.current)
    if (longPressTimerRef.current) clearTimeout(longPressTimerRef.current)
    if (glideRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(glideRafRef.current)
    }
  }, [])

  // 跨标签页偏好同步（专注免打扰 / 巡游 / 气泡 / 声音 / 会话轨道 / 人设）
  useEffect(() => subscribeCrossTabPetState(synced => {
    setPetState(prev => ({
      ...prev,
      mode: synced.mode,
      roaming: synced.roaming,
      bubblesEnabled: synced.bubblesEnabled,
      soundEnabled: synced.soundEnabled,
      copilotMode: synced.copilotMode,
      persona: synced.persona,
      deckExpanded: synced.deckExpanded,
    }))
  }), [])

  // 零开销监听全局模态框/Sheet 遮罩（事件驱动 + body 直接子节点监听，彻底移除全树 subtree 观察！）
  useEffect(() => {
    if (typeof document === 'undefined') return
    const check = () => setOverlayBlocked(hasBlockingOverlay())
    check()
    window.addEventListener('ghosyn-overlay-change', check)
    const observer = new MutationObserver(check)
    observer.observe(document.body, { childList: true })
    return () => {
      window.removeEventListener('ghosyn-overlay-change', check)
      observer.disconnect()
    }
  }, [])

  const isHidden = Boolean(kbOpen || modalOpen || overlayBlocked)

  useEffect(() => {
    if (typeof window === 'undefined') return
    const onResize = () => setIsMobileViewport(window.innerWidth < 960)
    window.addEventListener('resize', onResize, { passive: true })
    return () => window.removeEventListener('resize', onResize)
  }, [])

  // 移动端 3 档 Bottom Sheet：联动主视口景深退景 + Android 物理返回键关闭
  useEffect(() => {
    if (typeof window === 'undefined') return
    const active = popOpen && !isHidden && isMobileViewport
    window.dispatchEvent(new CustomEvent('ghosyn-pet-sheet-change', {
      detail: { open: active, detent: sheetDetent },
    }))
    if (!active) return
    return () => {
      window.dispatchEvent(new CustomEvent('ghosyn-pet-sheet-change', {
        detail: { open: false, detent: sheetDetent },
      }))
    }
  }, [popOpen, isHidden, isMobileViewport, sheetDetent])

  useEffect(() => {
    if (typeof window === 'undefined') return
    const active = popOpen && !isHidden && isMobileViewport
    if (!active) return
    return pushOverlayBackState('pet-deck-sheet', () => setPopOpen(false))
  }, [popOpen, isHidden, isMobileViewport])

  useEffect(() => {
    if (isHidden) {
      setPopOpen(false)
      setRadialOpen(false)
      clearBubble()
    }
  }, [isHidden, clearBubble])

  // 统一打开随身工作舱（可指定目标 Tab，否则按紧急程度智能选择）
  const openDeck = useCallback((preferredTab?: PetDeckTab) => {
    setRadialOpen(false)
    const cur = petStateRef.current
    if (cur.collapsed) {
      const { width, height } = getViewportSize()
      const nextPos = cur.docked
        ? getDefaultPetPosition(width, height, false)
        : clampPetPosition(livePosRef.current.x, livePosRef.current.y, width, height, false)
      const next: GhosynPetPersistedState = { ...cur, x: nextPos.x, y: nextPos.y, collapsed: false, perched: 'none' }
      applyPosToDom(nextPos, true)
      setPetState(next)
      savePetState(next)
    } else {
      setLivePos(livePosRef.current)
    }
    setActiveTab(preferredTab ?? chooseDefaultDeckTab(boardRef.current, statusRef.current))
    setPopOpen(true)
    clearBubble()
  }, [applyPosToDom, clearBubble])

  const askCopilotWithPrompt = useCallback((text: string, autoSend = false) => {
    const clean = text.trim()
    if (!clean) {
      openDeck('copilot')
      return
    }
    setSeedPrompt({ id: ++seedSeqRef.current, text: clean, autoSend })
    openDeck('copilot')
  }, [openDeck])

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
      toast(formatPersonaCopy(personaRef.current, 'focus_on'))
    } else if (nextMode === 'docked') {
      showSimpleBubble('已切换为停靠静驻', 2000, true)
    } else {
      showSimpleBubble('智能巡游已开启~', 2000, true)
    }
  }, [clearBubble, showSimpleBubble])

  const changePersona = useCallback((nextPersona: PetPersona) => {
    const next: GhosynPetPersistedState = { ...petStateRef.current, persona: nextPersona }
    setPetState(next)
    savePetState(next)
    toast(`已切换伴侣人设：${PET_PERSONA_META[nextPersona].label}`)
  }, [])

  const toggleDeckExpanded = useCallback(() => {
    const cur = petStateRef.current
    const next: GhosynPetPersistedState = { ...cur, deckExpanded: !cur.deckExpanded }
    setPetState(next)
    savePetState(next)
  }, [])

  const patHead = useCallback(() => {
    setRadialOpen(false)
    recordPetBrainEvent('pet', '摸摸头互动，默契度提升', 8)
    triggerHappy(true, formatPersonaCopy(personaRef.current, 'pet_tap'))
  }, [triggerHappy])

  // 全局快捷键 Ctrl/Cmd+Shift+G 与 CommandPalette/划词工具条自定义事件监听
  useEffect(() => {
    if (typeof window === 'undefined') return
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'g') {
        if (isEditableElement(document.activeElement)) return
        if (isHidden) return
        e.preventDefault()
        setRadialOpen(false)
        setPopOpen(prev => {
          if (prev && activeTab === 'copilot') return false
          const cur = petStateRef.current
          if (cur.collapsed) {
            const { width, height } = getViewportSize()
            const nextPos = cur.docked
              ? getDefaultPetPosition(width, height, false)
              : clampPetPosition(livePosRef.current.x, livePosRef.current.y, width, height, false)
            const next: GhosynPetPersistedState = { ...cur, x: nextPos.x, y: nextPos.y, collapsed: false, perched: 'none' }
            applyPosToDom(nextPos, true)
            setPetState(next)
            savePetState(next)
          } else {
            setLivePos(livePosRef.current)
          }
          setActiveTab('copilot')
          return true
        })
        clearBubble()
      }
    }
    const onOpenEvent = (ev: Event) => {
      const detail = (ev as CustomEvent<{ tab?: PetDeckTab; prompt?: string; autoSend?: boolean }>).detail
      if (detail?.prompt) {
        askCopilotWithPrompt(detail.prompt, Boolean(detail.autoSend))
      } else {
        openDeck(detail?.tab)
      }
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
  }, [isHidden, activeTab, applyPosToDom, clearBubble, openDeck, askCopilotWithPrompt, changeMode])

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
        text: formatPersonaCopy(personaRef.current, 'celebrate', diff.celebrateText || '任务完成啦'),
        tone: 'success' as const,
        durationMs: 3800,
      }
      if (petStateRef.current.mode !== 'focus' && petStateRef.current.bubblesEnabled !== false) {
        showBubbleItem(celBubble, true)
      }
    } else if (diff.bubbles.length > 0 && !popOpen && !radialOpen && !petStateRef.current.collapsed && !dragging && !isHidden) {
      showBubbleItem(diff.bubbles[0]!)
    } else if (prevState !== status.state && !popOpen && !radialOpen && !petStateRef.current.collapsed && !dragging && !isHidden) {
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
      && !radialOpen
      && !dragging
      && !isHidden
      && !petStateRef.current.collapsed
    ) {
      const { width, height } = getViewportSize()
      const guide = findNavGuideTarget(diff.guideHref, width, height, petStateRef.current.collapsed)
      if (guide) glideTo(guide, 220)
    }
  }, [board, status, pageCtx, popOpen, radialOpen, dragging, isHidden, roaming, showBubbleItem, glideTo])

  // 聚焦页面输入框时自动避让：如果宠物正好挡在输入框上，立刻优雅滑开
  useEffect(() => {
    if (typeof document === 'undefined' || isHidden || popOpen || radialOpen || dragging) return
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
  }, [isHidden, popOpen, radialOpen, dragging, glideTo])

  // 120Hz 零 React 重渲染硬件合成眼动追踪（直接写入 CSS 变量 `--pet-gx / --pet-gy`）
  useEffect(() => {
    const el = rootRef.current
    if (typeof window === 'undefined' || !el || isHidden || petState.collapsed || dragging || prefersReducedMotion()) {
      el?.style.setProperty('--pet-gx', '0px')
      el?.style.setProperty('--pet-gy', '0px')
      return
    }
    let rafId: number | null = null
    let nextX = 0
    let nextY = 0
    const flush = () => {
      rafId = null
      const node = rootRef.current
      if (!node) return
      node.style.setProperty('--pet-gx', `${nextX}px`)
      node.style.setProperty('--pet-gy', `${nextY}px`)
    }
    const onMove = (ev: PointerEvent) => {
      if (ev.pointerType !== 'mouse') return
      const size = getPetDimension(petStateRef.current.collapsed)
      const cx = livePosRef.current.x + size / 2
      const cy = livePosRef.current.y + size / 2
      const dx = ev.clientX - cx
      const dy = ev.clientY - cy
      const dist = Math.hypot(dx, dy) || 1
      const strength = Math.min(1, dist / 260)
      nextX = Number(((dx / dist) * 1.65 * strength).toFixed(2))
      nextY = Number(((dy / dist) * 1.2 * strength).toFixed(2))
      if (rafId === null && typeof requestAnimationFrame === 'function') {
        rafId = requestAnimationFrame(flush)
      }
    }
    window.addEventListener('pointermove', onMove, { passive: true })
    return () => {
      window.removeEventListener('pointermove', onMove)
      if (rafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId)
      }
    }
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

  // 智能自主巡游引擎（零 React 重渲染硬件合成 RAF 边缘走廊巡逻 + DOM 禁入区躲避）
  useEffect(() => {
    const profile = getRoamProfile(status.state)
    const shouldRoam = roaming
      && profile.canRoam
      && effectivePerch === 'none'
      && !dragging
      && !popOpen
      && !radialOpen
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
          const next = clampPetPosition(
            start.x + dx * eased,
            start.y + dy * eased + hopOffset,
            width,
            height,
            petStateRef.current.collapsed,
          )
          // 仅操作合成层 transform，绝不逐帧触发 React 全树协调
          applyPosToDom(next, false)

          if (t < 1 && typeof requestAnimationFrame === 'function') {
            rafId = requestAnimationFrame(step)
          } else {
            rafId = null
            applyPosToDom(next, true)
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
          applyPosToDom(target, true)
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
  }, [roaming, effectivePerch, status, dragging, popOpen, radialOpen, hovering, isHidden, petState.collapsed, showBubbleItem, applyPosToDom])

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
        applyPosToDom(clampedLive, true)
        if (nextPos.x === prev.x && nextPos.y === prev.y) return prev
        const next = { ...prev, x: nextPos.x, y: nextPos.y }
        savePetState(next)
        return next
      })
    }
    window.addEventListener('resize', onResize, { passive: true })
    return () => window.removeEventListener('resize', onResize)
  }, [applyPosToDom])

  // 点击外部或按 Esc 收起随身工作舱与快捷指挥环
  useEffect(() => {
    if (!popOpen && !radialOpen) return
    const onDocPointerDown = (e: Event) => {
      const target = e.target as Node | null
      if (rootRef.current && target && !rootRef.current.contains(target)) {
        setPopOpen(false)
        setRadialOpen(false)
      }
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !hasOpenSheet()) {
        setPopOpen(false)
        setRadialOpen(false)
      }
    }
    window.addEventListener('pointerdown', onDocPointerDown)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('pointerdown', onDocPointerDown)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [popOpen, radialOpen])

  const onOrbPointerDown = useCallback((e: React.PointerEvent<HTMLButtonElement>) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return
    try { e.currentTarget.setPointerCapture?.(e.pointerId) } catch { /* ignore */ }

    const cur = livePosRef.current
    dragRef.current = {
      active: true,
      moved: false,
      longPressed: false,
      startClientX: e.clientX ?? 0,
      startClientY: e.clientY ?? 0,
      startX: cur.x,
      startY: cur.y,
    }

    // 移动端或桌面端长按 420ms 唤出快捷指挥环（移动超过阈值自动取消）
    if (longPressTimerRef.current) clearTimeout(longPressTimerRef.current)
    longPressTimerRef.current = setTimeout(() => {
      const drag = dragRef.current
      if (drag?.active && !drag.moved) {
        drag.longPressed = true
        setPopOpen(false)
        clearBubble()
        setLivePos(livePosRef.current)
        setRadialOpen(true)
      }
    }, 420)

    const { width: vwNow, height: vhNow } = getViewportSize()

    const onPointerMove = (ev: PointerEvent) => {
      const drag = dragRef.current
      if (!drag?.active) return
      const dx = (ev.clientX ?? 0) - drag.startClientX
      const dy = (ev.clientY ?? 0) - drag.startClientY
      if (!drag.moved && Math.hypot(dx, dy) >= PET_DRAG_THRESHOLD_PX) {
        drag.moved = true
        if (longPressTimerRef.current) {
          clearTimeout(longPressTimerRef.current)
          longPressTimerRef.current = null
        }
        setDragging(true)
        setPopOpen(false)
        setRadialOpen(false)
        clearBubble()
      }
      if (drag.moved) {
        if (Math.abs(dx) >= 4) setFacing(dx < 0 ? 'left' : 'right')
        const clamped = clampPetPosition(
          drag.startX + dx,
          drag.startY + dy,
          vwNow,
          vhNow,
          petStateRef.current.collapsed,
        )
        // 拖拽过程中直驱 GPU 合成层，零 React 协调延迟
        applyPosToDom(clamped, false)
      }
    }

    const finishPointer = (ev: PointerEvent) => {
      if (longPressTimerRef.current) {
        clearTimeout(longPressTimerRef.current)
        longPressTimerRef.current = null
      }
      window.removeEventListener('pointermove', onPointerMove)
      window.removeEventListener('pointerup', finishPointer)
      window.removeEventListener('pointercancel', finishPointer)
      const drag = dragRef.current
      dragRef.current = null
      setDragging(false)
      if (!drag?.active) return
      if (drag.longPressed) return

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
        applyPosToDom(clamped, true)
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

        setRadialOpen(false)
        if (petStateRef.current.collapsed) {
          openDeck()
        } else {
          setLivePos(livePosRef.current)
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
  }, [applyPosToDom, clearBubble, openDeck, triggerHappy])

  const onOrbContextMenu = useCallback((e: React.MouseEvent<HTMLButtonElement>) => {
    e.preventDefault()
    if (isHidden) return
    setPopOpen(false)
    clearBubble()
    setLivePos(livePosRef.current)
    setRadialOpen(prev => !prev)
  }, [clearBubble, isHidden])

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

  // 支持将页面选中的报错或代码直接拖到宠物身上喂食给「问 GY」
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
    applyPosToDom(def, true)
    setPetState(next)
    savePetState(next)
    setPopOpen(false)
    setRadialOpen(false)
  }, [applyPosToDom])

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
    applyPosToDom(nextPos, true)
    setPetState(next)
    savePetState(next)
    if (nextCollapsed) {
      setPopOpen(false)
      setRadialOpen(false)
      clearBubble()
    }
  }, [applyPosToDom, clearBubble])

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

  const setSoundEnabledTo = useCallback((nextSound: boolean) => {
    const cur = petStateRef.current
    const next: GhosynPetPersistedState = { ...cur, soundEnabled: nextSound }
    setPetState(next)
    savePetState(next)
    if (nextSound) playGentleChime('attention', `test:${Date.now()}`)
    toast(nextSound ? '已开启宠物关键节点轻柔提示音' : '已关闭宠物提示音')
  }, [])

  const toggleSound = useCallback(() => {
    setSoundEnabledTo(!petStateRef.current.soundEnabled)
  }, [setSoundEnabledTo])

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
      markOverlayNavigationPending()
      window.location.hash = item.targetHref
    }
  }, [clearBubble, openDeck])

  const curPos = livePosRef.current
  const { width: vw, height: vh } = getViewportSize()
  const popoverLayout = computePopoverLayout(curPos.x, curPos.y, vw, vh, petState.collapsed)
  const radialLeft = Math.round(
    Math.min(Math.max(curPos.x + getPetDimension(petState.collapsed) / 2 - 112, 12), Math.max(12, vw - 224 - 12)) - curPos.x,
  )
  const bubbleAlign = curPos.x < 140 ? 'is-left' : curPos.x > vw - 190 ? 'is-right' : 'is-center'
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
      data-health-grade={health.grade}
      data-pet-level={String(levelInfo.level)}
      aria-hidden={isHidden || undefined}
      style={{ transform: `translate3d(${curPos.x}px, ${curPos.y}px, 0)` }}
      onMouseEnter={() => setHovering(true)}
      onMouseLeave={() => setHovering(false)}
    >
      {bubble && !popOpen && !radialOpen && !petState.collapsed && !dragging && !isHidden && (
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
        title={`${status.label}（健康 ${health.score} 分 · Lv.${levelInfo.level}）· 单击工作舱 · 双击或 Ctrl+Shift+G 快问 GY · 右键快捷指挥环 · 拖入文字直接喂食`}
        onPointerDown={onOrbPointerDown}
        onContextMenu={onOrbContextMenu}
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
          level={levelInfo.level}
        />
        {status.badge && (
          <span className={`ghosyn-pet__badge is-${status.state}`} aria-hidden="true">
            {status.badge}
          </span>
        )}
      </button>

      {/* 右键 / 长按 6 格快捷指挥环 */}
      {radialOpen && !popOpen && !isHidden && (
        <div
          className={`ghosyn-radial ${popoverLayout.vertClass}`}
          style={{ left: `${radialLeft}px` }}
          role="menu"
          aria-label="Ghosyn 快捷指挥环"
          onPointerDown={e => e.stopPropagation()}
        >
          <div className="ghosyn-radial__head">
            <b>Ghosyn 指挥环</b>
            <span className="mono">Lv.{levelInfo.level} · {health.score}分</span>
          </div>
          <div className="ghosyn-radial__grid">
            <button
              type="button"
              role="menuitem"
              className="ghosyn-radial__item is-primary"
              onClick={() => {
                const sel = extractSelectionSnippet()
                if (sel) askCopilotWithPrompt(`请分析我刚选中的内容：\n${sel}`, false)
                else openDeck('copilot')
              }}
            >
              <b>快问 GY</b>
              <small>Ctrl+Shift+G</small>
            </button>
            <button
              type="button"
              role="menuitem"
              className="ghosyn-radial__item"
              onClick={() => openDeck('approvals')}
            >
              <b>原地审批</b>
              <small>{status.approvalsCount + status.needsPersonCount} 项待拍板</small>
            </button>
            <button
              type="button"
              role="menuitem"
              className="ghosyn-radial__item"
              onClick={() => openDeck('fleet')}
            >
              <b>工位 / 派单</b>
              <small>极速发单与改向</small>
            </button>
            <button
              type="button"
              role="menuitem"
              className="ghosyn-radial__item"
              onClick={() => openDeck('insights')}
            >
              <b>智能体检</b>
              <small>{health.grade} 级 · 一键自愈</small>
            </button>
            <button
              type="button"
              role="menuitem"
              className="ghosyn-radial__item"
              onClick={() => {
                setRadialOpen(false)
                changeMode(mode === 'focus' ? 'smart_roam' : 'focus')
              }}
            >
              <b>{mode === 'focus' ? '退出专注' : '专注免打扰'}</b>
              <small>一键屏蔽噪音</small>
            </button>
            <button
              type="button"
              role="menuitem"
              className="ghosyn-radial__item"
              onClick={patHead}
            >
              <b>摸摸头</b>
              <small>亲密互动 +XP</small>
            </button>
          </div>
        </div>
      )}

      {popOpen && !isHidden && (
        <PetDeck
          board={board}
          status={status}
          health={health}
          brain={brain}
          persona={persona}
          deckExpanded={deckExpanded}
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
          onAskCopilot={askCopilotWithPrompt}
          onChangeCopilotMode={changeCopilotMode}
          onChangeMode={changeMode}
          onChangePersona={changePersona}
          onToggleDeckExpanded={toggleDeckExpanded}
          onToggleRoaming={toggleRoaming}
          onToggleBubbles={toggleBubbles}
          onToggleSound={toggleSound}
          onToggleSoundTo={setSoundEnabledTo}
          onSelectTheme={onSelectTheme}
          onDockDefault={dockToDefault}
          onCollapse={toggleCollapse}
          onOpenCommandPalette={onOpenCommandPalette}
          onNewChat={onNewChat}
          isMobileSheet={isMobileViewport}
          sheetDetent={sheetDetent}
          onChangeSheetDetent={setSheetDetent}
          onClose={() => setPopOpen(false)}
        />
      )}
    </div>
  )
})
