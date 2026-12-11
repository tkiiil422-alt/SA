/**
 * 全局划词浮动快捷工具条（SelectionQuickBar）：
 * - 在任意只读正文、日志、Diff、事件流中划选文字（6~1500 字），轻量浮现「问 Ghosyn」「极速派单」「复制」；
 * - 自动忽略输入框、弹窗内文本与宠物自身，绝不干扰正常编辑与复制；
 * - 滚动或点击空白处瞬间消失。
 */
import { useEffect, useState } from 'react'
import { post } from '../api'
import { copyText, hasOpenSheet, toast } from '../ui'

interface SelBarState {
  text: string
  x: number
  y: number
}

function isEditableOrIgnored(node: Node | null): boolean {
  const el = node instanceof Element ? node : node?.parentElement
  if (!el) return true
  if (el.closest('input, textarea, select, [contenteditable="true"], .ghosyn-pet, .ghosyn-selbar, .sheet, .sdrawer')) {
    return true
  }
  return false
}

export function SelectionQuickBar({ disabled = false }: { disabled?: boolean }) {
  const [bar, setBar] = useState<SelBarState | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (disabled || typeof window === 'undefined' || typeof document === 'undefined') {
      setBar(null)
      return
    }
    let timer: ReturnType<typeof setTimeout> | null = null

    const hide = () => {
      if (timer) { clearTimeout(timer); timer = null }
      setBar(null)
    }

    const inspectSelection = () => {
      if (hasOpenSheet()) { setBar(null); return }
      const sel = window.getSelection?.()
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
        setBar(null)
        return
      }
      if (isEditableOrIgnored(sel.anchorNode) || isEditableOrIgnored(sel.focusNode)) {
        setBar(null)
        return
      }
      const text = sel.toString().replace(/\s+/g, ' ').trim()
      if (text.length < 6 || text.length > 1500) {
        setBar(null)
        return
      }
      try {
        const range = sel.getRangeAt(0)
        const rect = range.getBoundingClientRect()
        if (rect.width <= 0 && rect.height <= 0) {
          setBar(null)
          return
        }
        const vw = window.innerWidth || 1280
        const x = Math.min(Math.max(rect.left + rect.width / 2, 118), Math.max(118, vw - 118))
        const preferTop = rect.top > 56
        const y = preferTop ? rect.top - 42 : Math.min((window.innerHeight || 800) - 52, rect.bottom + 10)
        setBar({ text, x: Math.round(x), y: Math.round(y) })
      } catch {
        setBar(null)
      }
    }

    const onMouseUp = () => {
      if (timer) clearTimeout(timer)
      timer = setTimeout(inspectSelection, 35)
    }
    const onPointerDown = (e: Event) => {
      const target = e.target as Element | null
      if (target?.closest?.('.ghosyn-selbar')) return
      hide()
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') hide()
    }

    document.addEventListener('mouseup', onMouseUp, { passive: true })
    document.addEventListener('pointerdown', onPointerDown, { passive: true })
    window.addEventListener('scroll', hide, { passive: true, capture: true })
    window.addEventListener('keydown', onKeyDown)
    return () => {
      if (timer) clearTimeout(timer)
      document.removeEventListener('mouseup', onMouseUp)
      document.removeEventListener('pointerdown', onPointerDown)
      window.removeEventListener('scroll', hide, true)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [disabled])

  if (!bar) return null

  const askGhosyn = () => {
    const snippet = bar.text
    setBar(null)
    window.getSelection?.()?.removeAllRanges?.()
    window.dispatchEvent(new CustomEvent('ghosyn-pet-open', {
      detail: {
        tab: 'copilot',
        prompt: `请分析这段内容并给出处理建议：\n${snippet}`,
        autoSend: false,
      },
    }))
  }

  const dispatchSelection = async () => {
    if (busy) return
    const snippet = bar.text
    setBusy(true)
    try {
      const res = await post<{ ticket?: { id?: string }; id?: string }>('api/tickets', {
        title: `排查：${snippet.slice(0, 34)}`,
        prompt: `请分析并处理以下选中内容：\n\n${snippet}`,
      })
      const tid = res?.ticket?.id || res?.id
      toast('已根据选中内容创建工作台工单')
      setBar(null)
      window.getSelection?.()?.removeAllRanges?.()
      if (tid) window.location.hash = `#/workbench/${encodeURIComponent(tid)}`
    } catch (e: unknown) {
      toast(`派单失败：${e instanceof Error ? e.message : String(e)}`, true)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div
      className="ghosyn-selbar"
      role="toolbar"
      aria-label="划词快捷操作"
      style={{ left: `${bar.x}px`, top: `${bar.y}px` }}
      onPointerDown={e => e.stopPropagation()}
    >
      <button type="button" className="ghosyn-selbar__btn is-primary" onClick={askGhosyn}>
        问 Ghosyn
      </button>
      <button
        type="button"
        className="ghosyn-selbar__btn"
        disabled={busy}
        onClick={() => void dispatchSelection()}
      >
        {busy ? '派发中…' : '极速派单'}
      </button>
      <button
        type="button"
        className="ghosyn-selbar__btn"
        onClick={() => {
          copyText(bar.text, '已复制选中文本')
          setBar(null)
        }}
      >
        复制
      </button>
    </div>
  )
}
