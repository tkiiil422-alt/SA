/**
 * 统一的移动端软键盘与视口锁定模块（单一真相源）：
 * - 收口原先分散在 main.tsx / ui.tsx / director.tsx 中的 visualViewport 与软键盘监听逻辑；
 * - 同步 `--app-vh` 与 `--app-vtop` 到 `visualViewport`，防止 iOS Safari 软键盘顶飞顶栏或推偏整页；
 * - 拦截移动端双指捏合缩放手势（`gesture*` / 多指 `touchmove`），放行单指滚动；
 * - 通过订阅集合与 `sa-viewport-sync` 事件向全局组件广播键盘开合态，零重复 DOM/VisualViewport 监听。
 */
import { useEffect, useState } from 'react'

const kbSubscribers = new Set<(open: boolean) => void>()
let currentKbOpen = false
let activeCleanup: (() => void) | null = null

export function isEditableElement(el: EventTarget | null): el is HTMLElement {
  if (!(el instanceof HTMLElement)) return false
  if (el.tagName === 'TEXTAREA') return true
  if (el.tagName === 'INPUT') {
    const type = (el as HTMLInputElement).type
    return !['checkbox', 'radio', 'button', 'submit', 'file', 'range', 'color'].includes(type)
  }
  return el.isContentEditable
}

function publishKeyboardState(next: boolean): void {
  if (currentKbOpen !== next) {
    currentKbOpen = next
    for (const fn of kbSubscribers) fn(next)
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('sa-viewport-sync', { detail: { keyboardOpen: currentKbOpen } }))
  }
}

export function installMobileViewportLock(): () => void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return () => {}
  if (activeCleanup) {
    activeCleanup()
    activeCleanup = null
  }

  const root = document.documentElement
  const isMobileWidth = () => window.innerWidth <= 959
  const isStandaloneApp = () => {
    try {
      const navStandalone = Boolean((window.navigator as { standalone?: boolean } | undefined)?.standalone)
      const mediaStandalone = typeof window.matchMedia === 'function' && window.matchMedia('(display-mode: standalone)').matches
      return navStandalone || mediaStandalone
    } catch {
      return false
    }
  }
  let lastVh = ''
  let lastVtop = ''
  let lastVvKb = false
  let lastStandalone = false
  let lastWidth = window.innerWidth
  let maxLayoutHeight = Math.max(window.innerHeight || 0, window.visualViewport?.height || 0)
  let focusTimers: number[] = []
  let focusedEditable = isMobileWidth() && isEditableElement(document.activeElement)
  let dismissedWhileFocused = false

  const keepFocusedInputVisible = () => {
    if (!isMobileWidth()) return
    const active = document.activeElement
    if (!isEditableElement(active)) return
    const composer = active.closest('.dir-dock, .wb-dock, .sheet__body, .ghosyn-deck__body') as HTMLElement | null
    const target = composer ?? active
    try {
      target.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    } catch { /* ignore */ }
    // 工作台由自身的 ResizeObserver 根据跟随状态处理，不能在阅读历史时强制吸底。
    const feed = document.querySelector('.dir-feed') as HTMLElement | null
    if (feed && feed.scrollHeight - feed.scrollTop - feed.clientHeight < 260) {
      feed.scrollTop = feed.scrollHeight
    }
  }

  const syncViewport = () => {
    const vv = window.visualViewport
    const mobile = isMobileWidth()
    const standalone = isStandaloneApp()
    if (standalone !== lastStandalone) {
      lastStandalone = standalone
      if (standalone) root.setAttribute('data-standalone', '1')
      else root.removeAttribute('data-standalone')
    }
    if (Math.abs(window.innerWidth - lastWidth) > 40) {
      lastWidth = window.innerWidth
      maxLayoutHeight = Math.max(window.innerHeight || 0, vv?.height || 0)
    } else {
      const curMax = Math.max(window.innerHeight || 0, vv?.height || 0)
      if (curMax > maxLayoutHeight) maxLayoutHeight = curMax
    }

    const vvHeight = Math.round(vv?.height || 0)
    const activeInput = isEditableElement(document.activeElement)
    if (!activeInput) {
      focusedEditable = false
      dismissedWhileFocused = false
    }

    const delta = vvHeight > 0 ? maxLayoutHeight - vvHeight : 0
    const shrunk = vvHeight > 0 && delta > 80
    if (lastVvKb && !shrunk && delta < 50 && focusedEditable) {
      // 用户通过系统收起键/返回键关闭软键盘但输入框仍保焦时，立即恢复底部导航栏
      dismissedWhileFocused = true
    } else if (shrunk) {
      dismissedWhileFocused = false
    }

    const vvKbOpen = mobile && (shrunk || (activeInput && !dismissedWhileFocused && vvHeight > 0 && vvHeight < maxLayoutHeight))
    const becameOpen = vvKbOpen && !lastVvKb
    if (vvKbOpen !== lastVvKb) {
      lastVvKb = vvKbOpen
      if (vvKbOpen) root.setAttribute('data-vv-kb', '1')
      else root.removeAttribute('data-vv-kb')
    }

    if (vvKbOpen) {
      const nextVh = `${vvHeight}px`
      if (nextVh !== lastVh) {
        lastVh = nextVh
        root.style.setProperty('--app-vh', nextVh)
      }
      const nextVtop = `${Math.max(0, Math.round(vv?.offsetTop || 0))}px`
      if (nextVtop !== lastVtop) {
        lastVtop = nextVtop
        root.style.setProperty('--app-vtop', nextVtop)
      }
      if (becameOpen || activeInput) {
        window.requestAnimationFrame?.(keepFocusedInputVisible)
      }
    } else {
      if (lastVh !== '') {
        lastVh = ''
        root.style.removeProperty('--app-vh')
      }
      if (lastVtop !== '0px') {
        lastVtop = '0px'
        root.style.setProperty('--app-vtop', '0px')
      }
    }

    if (mobile && (window.scrollX !== 0 || window.scrollY !== 0)) {
      window.scrollTo(0, 0)
    }

    const effectiveKbOpen = mobile && (vvKbOpen || (focusedEditable && !dismissedWhileFocused))
    publishKeyboardState(effectiveKbOpen)
  }

  const clearFocusTimers = () => {
    for (const id of focusTimers) window.clearTimeout(id)
    focusTimers = []
  }

  const onFocusIn = (e: FocusEvent) => {
    if (!isMobileWidth() || !isEditableElement(e.target)) return
    focusedEditable = true
    dismissedWhileFocused = false
    publishKeyboardState(true)
    clearFocusTimers()
    for (const delay of [60, 180, 340]) {
      focusTimers.push(window.setTimeout(() => {
        syncViewport()
        keepFocusedInputVisible()
      }, delay))
    }
  }

  const onFocusOut = () => {
    if (!isMobileWidth()) return
    clearFocusTimers()
    focusTimers.push(window.setTimeout(() => {
      if (!isEditableElement(document.activeElement)) {
        focusedEditable = false
        dismissedWhileFocused = false
      }
      syncViewport()
    }, 120))
    focusTimers.push(window.setTimeout(syncViewport, 320))
  }

  const onOrientation = () => {
    maxLayoutHeight = 0
    window.setTimeout(syncViewport, 80)
  }

  const blockGesture = (e: Event) => {
    if (isMobileWidth()) e.preventDefault()
  }

  const blockPinchTouchMove = (e: TouchEvent) => {
    if (isMobileWidth() && e.touches.length > 1) {
      e.preventDefault()
    }
  }

  syncViewport()
  window.addEventListener('resize', syncViewport, { passive: true })
  window.addEventListener('orientationchange', onOrientation, { passive: true })
  const vv = window.visualViewport
  vv?.addEventListener('resize', syncViewport, { passive: true })
  vv?.addEventListener('scroll', syncViewport, { passive: true })
  document.addEventListener('focusin', onFocusIn)
  document.addEventListener('focusout', onFocusOut)
  document.addEventListener('gesturestart', blockGesture, { passive: false })
  document.addEventListener('gesturechange', blockGesture, { passive: false })
  document.addEventListener('gestureend', blockGesture, { passive: false })
  document.addEventListener('touchmove', blockPinchTouchMove, { passive: false })

  const cleanup = () => {
    clearFocusTimers()
    window.removeEventListener('resize', syncViewport)
    window.removeEventListener('orientationchange', onOrientation)
    vv?.removeEventListener('resize', syncViewport)
    vv?.removeEventListener('scroll', syncViewport)
    document.removeEventListener('focusin', onFocusIn)
    document.removeEventListener('focusout', onFocusOut)
    document.removeEventListener('gesturestart', blockGesture)
    document.removeEventListener('gesturechange', blockGesture)
    document.removeEventListener('gestureend', blockGesture)
    document.removeEventListener('touchmove', blockPinchTouchMove)
    root.removeAttribute('data-standalone')
    if (activeCleanup === cleanup) activeCleanup = null
  }

  activeCleanup = cleanup
  return cleanup
}

export function useViewportLock(enabled: boolean): boolean {
  const [keyboardOpen, setKeyboardOpen] = useState<boolean>(() => {
    if (!enabled || typeof document === 'undefined') return false
    return currentKbOpen || document.documentElement.getAttribute('data-vv-kb') === '1'
  })

  useEffect(() => {
    if (!enabled || typeof window === 'undefined') {
      setKeyboardOpen(false)
      return
    }
    if (!activeCleanup) {
      installMobileViewportLock()
    }
    setKeyboardOpen(currentKbOpen || document.documentElement.getAttribute('data-vv-kb') === '1')
    const listener = (open: boolean) => setKeyboardOpen(open)
    kbSubscribers.add(listener)
    return () => {
      kbSubscribers.delete(listener)
    }
  }, [enabled])

  return enabled ? keyboardOpen : false
}
