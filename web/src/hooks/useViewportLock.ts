/**
 * 统一的移动端软键盘与视口锁定 Hook（单一真相源）。
 * 收口原先分散在 main.tsx / ui.tsx / director.tsx 中的 visualViewport 监听逻辑。
 */
import { useEffect, useState } from 'react'

function isEditableElement(el: EventTarget | null): boolean {
  if (!(el instanceof HTMLElement)) return false
  if (el.tagName === 'TEXTAREA') return true
  if (el.tagName === 'INPUT') {
    const type = (el as HTMLInputElement).type
    return !['checkbox', 'radio', 'button', 'submit', 'file', 'range', 'color'].includes(type)
  }
  return el.isContentEditable
}

export function useViewportLock(enabled: boolean): boolean {
  const [keyboardOpen, setKeyboardOpen] = useState(false)

  useEffect(() => {
    if (!enabled || typeof window === 'undefined') {
      setKeyboardOpen(false)
      return
    }
    let baseHeight = window.visualViewport?.height || window.innerHeight
    let sawShrink = false

    const syncFromDomAttr = (): boolean => {
      const attr = document.documentElement.getAttribute('data-vv-kb')
      if (attr === '1') {
        setKeyboardOpen(true)
        return true
      }
      return false
    }

    const onFocusIn = (e: FocusEvent) => {
      if (isEditableElement(e.target)) {
        sawShrink = false
        setKeyboardOpen(true)
      }
    }

    const onFocusOut = () => {
      window.setTimeout(() => {
        if (!isEditableElement(document.activeElement)) {
          sawShrink = false
          setKeyboardOpen(false)
        }
      }, 120)
    }

    const vv = window.visualViewport
    const onViewportResize = () => {
      if (!vv) return
      if (vv.height > baseHeight) baseHeight = vv.height
      const delta = baseHeight - vv.height
      if (delta > 80) {
        sawShrink = true
        setKeyboardOpen(true)
      } else if (sawShrink && delta < 50) {
        sawShrink = false
        setKeyboardOpen(false)
      }
    }

    syncFromDomAttr()
    document.addEventListener('focusin', onFocusIn)
    document.addEventListener('focusout', onFocusOut)
    vv?.addEventListener('resize', onViewportResize)
    return () => {
      document.removeEventListener('focusin', onFocusIn)
      document.removeEventListener('focusout', onFocusOut)
      vv?.removeEventListener('resize', onViewportResize)
    }
  }, [enabled])

  return keyboardOpen
}
