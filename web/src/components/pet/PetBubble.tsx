/**
 * Ghosyn 悬浮宠物气泡组件：
 * - 普通氛围/庆祝气泡：保持 `pointer-events: none`，绝不阻挡点击页面；
 * - 行动建议气泡（`interactive: true`）：允许点击直达随身工作舱对应 Tab 或目标页面，并提供轻量关闭叉号。
 */
import type { PetBubbleItem } from './types'

export function PetBubble({
  bubble,
  onAction,
  onDismiss,
}: {
  bubble: PetBubbleItem | null
  onAction?: (bubble: PetBubbleItem) => void
  onDismiss?: () => void
}) {
  if (!bubble) return null

  if (!bubble.interactive) {
    return (
      <div className="ghosyn-pet__bubble" data-tone={bubble.tone} role="status" aria-live="polite">
        {bubble.text}
      </div>
    )
  }

  return (
    <div
      className="ghosyn-pet__bubble is-interactive"
      data-tone={bubble.tone}
      role="status"
      aria-live="polite"
      onPointerDown={e => e.stopPropagation()}
    >
      <span className="ghosyn-pet__bubble-text">{bubble.text}</span>
      {bubble.actionLabel && (
        <button
          type="button"
          className="ghosyn-pet__bubble-act"
          onClick={() => onAction?.(bubble)}
        >
          {bubble.actionLabel}
        </button>
      )}
      <button
        type="button"
        className="ghosyn-pet__bubble-x"
        aria-label="关闭提示"
        onClick={() => onDismiss?.()}
      >
        ×
      </button>
    </div>
  )
}
