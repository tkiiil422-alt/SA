import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react'
import './workbench-layout.css'

export type InspectorPanel = 'terminal' | 'diff' | 'files' | 'preview'
type Dock = 'right' | 'left' | 'top' | 'bottom'
type FleetSide = 'left' | 'right'
type FocusView = 'all' | 'chat' | 'inspector'
type Size = { width: number; height: number }
export type WorkbenchLayoutPrefs = { dock: Dock; fleetSide: FleetSide; fleet: number; panels: Record<InspectorPanel, Size> }

const KEY = 'ghosyn:workbench:layout:v1'
const SAVED_KEY = 'ghosyn:workbench:saved-layout:v1'
const names: InspectorPanel[] = ['terminal', 'diff', 'files', 'preview']
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(value, Math.max(min, max)))
const finite = (value: unknown, fallback: number) => typeof value === 'number' && Number.isFinite(value) ? value : fallback
export const DEFAULT_LAYOUT: WorkbenchLayoutPrefs = {
  dock: 'right',
  fleetSide: 'left',
  fleet: 265,
  panels: { terminal: { width: 360, height: 240 }, diff: { width: 395, height: 260 }, files: { width: 370, height: 260 }, preview: { width: 430, height: 320 } },
}

export function parseWorkbenchLayout(value: string | null): WorkbenchLayoutPrefs {
  try {
    if (!value) return DEFAULT_LAYOUT
    const obj = JSON.parse(value) as Partial<WorkbenchLayoutPrefs> | null
    if (!obj || typeof obj !== 'object') return DEFAULT_LAYOUT
    const panels = { ...DEFAULT_LAYOUT.panels }
    for (const tab of names) {
      const val = obj.panels?.[tab]
      const fallback = DEFAULT_LAYOUT.panels[tab]
      panels[tab] = {
        width: clamp(finite(val?.width, fallback.width), 230, 1400),
        height: clamp(finite(val?.height, fallback.height), 135, 940),
      }
    }
    return { dock: obj.dock === 'left' || obj.dock === 'bottom' || obj.dock === 'top' ? obj.dock : 'right', fleetSide: obj.fleetSide === 'right' ? 'right' : 'left', fleet: clamp(finite(obj.fleet, 265), 174, 540), panels }
  } catch { return DEFAULT_LAYOUT }
}

export function fitWorkbenchLayout(prefs: WorkbenchLayoutPrefs, width: number, height: number, inspector: boolean, tab: InspectorPanel) {
  const beside = inspector && (prefs.dock === 'right' || prefs.dock === 'left')
  const rest = beside ? 270 + 230 + 20 : 280 + 10
  const maxFleet = Math.min(540, Math.max(174, width - rest))
  const fleet = clamp(prefs.fleet, 174, maxFleet)
  const maxWidth = Math.max(230, width - fleet - 270 - 20)
  const maxHeight = Math.max(135, height - 310 - 10)
  const panelWidth = clamp(prefs.panels[tab].width, 230, maxWidth)
  const panelHeight = clamp(prefs.panels[tab].height, 135, maxHeight)
  return { fleet, maxFleet, panelWidth, maxWidth, panelHeight, maxHeight }
}

function ResizeHandle({
  axis, label, value, min, max, direction, onResize, onDone, onDrag, onReset,
}: {
  axis: 'x' | 'y'; label: string; value: number; min: number; max: number; direction: 1 | -1
  onResize: (size: number) => void; onDone: () => void; onDrag: (active: boolean) => void; onReset: () => void
}) {
  const start = useRef<{ coordinate: number; size: number; pointer: number; moved: boolean } | null>(null)
  const coordinate = (e: PointerEvent) => axis === 'x' ? e.clientX : e.clientY
  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || !e.isPrimary) return
    start.current = { coordinate: coordinate(e), size: value, pointer: e.pointerId, moved: false }
    e.currentTarget.focus({ preventScroll: true })
    e.currentTarget.setPointerCapture(e.pointerId)
    onDrag(true)
  }
  const onPointerMove = (e: PointerEvent) => {
    const origin = start.current
    if (!origin || e.pointerId !== origin.pointer) return
    const delta = (coordinate(e) - origin.coordinate) * direction
    if (delta !== 0) origin.moved = true
    if (origin.moved) onResize(clamp(Math.round(origin.size + delta), min, max))
  }
  const stop = (e: PointerEvent) => {
    const origin = start.current
    if (!origin || e.pointerId !== origin.pointer) return
    start.current = null
    onDrag(false)
    if (origin.moved) onDone()
  }
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape' && start.current) {
      const origin = start.current
      start.current = null
      e.preventDefault()
      onResize(origin.size)
      onDrag(false)
      if (e.currentTarget.hasPointerCapture(origin.pointer)) e.currentTarget.releasePointerCapture(origin.pointer)
      return
    }
    const negative = axis === 'x' ? 'ArrowLeft' : 'ArrowUp'
    const positive = axis === 'x' ? 'ArrowRight' : 'ArrowDown'
    const step = e.shiftKey ? 40 : 16
    const next = e.key === 'Home' ? min : e.key === 'End' ? max
      : e.key === negative ? value - step * direction : e.key === positive ? value + step * direction : null
    if (next === null) return
    e.preventDefault()
    onResize(clamp(next, min, max))
    onDone()
  }
  return <div
    className={`wb-resize wb-resize--${axis}`}
    tabIndex={0}
    role="separator"
    aria-label={label}
    aria-orientation={axis === 'x' ? 'vertical' : 'horizontal'}
    aria-valuemin={min}
    aria-valuemax={max}
    aria-valuenow={value}
    aria-valuetext={`${value} 像素`}
    title={`${label}：拖动或用方向键调整，双击复位`}
    onPointerDown={onPointerDown}
    onPointerMove={onPointerMove}
    onPointerUp={stop}
    onPointerCancel={stop}
    onLostPointerCapture={stop}
    onKeyDown={onKeyDown}
    onDoubleClick={onReset}
  />
}

export function WorkbenchLayout({ fleet, stream, inspector, tab, showChatRevision = 0 }: {
  fleet: ReactNode; stream: ReactNode; inspector: ReactNode; tab: InspectorPanel; showChatRevision?: number
}) {
  const [prefs, setPrefs] = useState(() => {
    try { return parseWorkbenchLayout(localStorage.getItem(KEY)) } catch { return DEFAULT_LAYOUT }
  })
  const latest = useRef(prefs)
  const grid = useRef<HTMLDivElement>(null)
  const [bounds, setBounds] = useState({ width: 1180, height: 660 })
  const [dragging, setDragging] = useState(false)
  const [focus, setFocus] = useState<FocusView>('all')
  const [savedLayout, setSavedLayout] = useState<WorkbenchLayoutPrefs | null>(() => {
    try {
      const stored = localStorage.getItem(SAVED_KEY)
      return stored ? parseWorkbenchLayout(stored) : null
    } catch { return null }
  })
  const [layoutNotice, setLayoutNotice] = useState('')
  const focusSelector = useRef<HTMLSelectElement>(null)
  const lastChatRevision = useRef(showChatRevision)
  useEffect(() => {
    if (lastChatRevision.current === showChatRevision) return
    lastChatRevision.current = showChatRevision
    setFocus(current => current === 'inspector' ? 'all' : current)
  }, [showChatRevision])
  const update = (next: WorkbenchLayoutPrefs) => { latest.current = next; setPrefs(next) }
  const save = () => {
    try { localStorage.setItem(KEY, JSON.stringify(latest.current)) } catch { /* Storage may be disabled. */ }
  }
  useEffect(() => {
    const el = grid.current
    if (!el) return
    const read = () => {
      const { clientWidth: width, clientHeight: height } = el
      if (width > 0 && height > 0) setBounds(prev => prev.width === width && prev.height === height ? prev : { width, height })
    }
    read()
    if (typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(read)
      observer.observe(el)
      return () => observer.disconnect()
    }
    window.addEventListener('resize', read)
    return () => window.removeEventListener('resize', read)
  }, [])
  const show = Boolean(inspector)
  const view = !show && focus === 'inspector' ? 'all' : focus
  useEffect(() => {
    if (!show && focus === 'inspector') {
      setFocus('all')
      focusSelector.current?.focus()
    }
  }, [show, focus])
  const fit = fitWorkbenchLayout(prefs, bounds.width, bounds.height, show, tab)
  const changePanel = (axis: keyof Size, size: number) => {
    const prev = latest.current
    update({ ...prev, panels: { ...prev.panels, [tab]: { ...prev.panels[tab], [axis]: size } } })
  }
  const axis = prefs.dock === 'bottom' || prefs.dock === 'top' ? 'y' : 'x'
  const vars = { '--wb-fleet-width': `${fit.fleet}px`, '--wb-inspector-width': `${fit.panelWidth}px`, '--wb-inspector-height': `${fit.panelHeight}px` } as CSSProperties

  return (
    <div className="wb-desktop-layout" onKeyDown={e => {
      if (e.key === 'Escape' && view !== 'all' && !e.defaultPrevented && !e.nativeEvent.isComposing) {
        // On Escape the first priority is the local control (menus, editors, IME).
        const target = e.target as HTMLElement
        if (target.closest('input, textarea, [contenteditable], [role="dialog"], [role="menu"]')) return
        e.preventDefault()
        setFocus('all')
        focusSelector.current?.focus()
      }
    }}>
      <div className="wb-layout-toolbar">
        <label className="wb-layout-toolbar__label">
          <span>工作台布局</span>
          <select value={prefs.dock} onChange={e => { update({ ...latest.current, dock: e.target.value as Dock }); save() }}>
            <option value="right">检查器在右侧</option>
            <option value="left">检查器在左侧</option>
            <option value="top">检查器在顶部</option>
            <option value="bottom">检查器在底部</option>
          </select>
        </label>
        <select aria-label="会话列表位置" title="会话列表位置" value={prefs.fleetSide} onChange={e => { update({ ...latest.current, fleetSide: e.target.value as FleetSide }); save() }}>
          <option value="left">会话在左侧</option>
          <option value="right">会话在右侧</option>
        </select>
        <select ref={focusSelector} aria-label="显示面板" title="临时切换显示内容，不覆盖分栏布局"
          value={view} onChange={e => setFocus(e.target.value as FocusView)}>
          <option value="all">全部面板</option>
          <option value="chat">专注对话</option>
          {show && <option value="inspector">专注检查器</option>}
        </select>
        <details className="wb-layout-actions">
          <summary className="wb-layout-reset">布局管理</summary>
          <div className="wb-layout-menu">
            <button type="button" className="wb-layout-reset" onClick={e => {
              setSavedLayout(latest.current)
              try {
                localStorage.setItem(SAVED_KEY, JSON.stringify(latest.current))
                setLayoutNotice('已保存为常用布局。')
              } catch { setLayoutNotice('常用布局仅在当前页面可用。') }
              e.currentTarget.closest('details')?.removeAttribute('open')
              focusSelector.current?.focus()
            }}>保存为常用布局</button>
            <button type="button" className="wb-layout-reset" disabled={!savedLayout} onClick={e => {
              if (!savedLayout) return
              update(savedLayout); save(); setFocus('all')
              setLayoutNotice('已恢复常用布局。')
              e.currentTarget.closest('details')?.removeAttribute('open')
              focusSelector.current?.focus()
            }}>恢复常用布局</button>
            <button type="button" className="wb-layout-reset" onClick={e => {
              update(DEFAULT_LAYOUT); save(); setFocus('all')
              setLayoutNotice('已恢复默认布局。')
              e.currentTarget.closest('details')?.removeAttribute('open')
              focusSelector.current?.focus()
            }}>恢复默认</button>
          </div>
        </details>
        <span className="wb-layout-status" role="status">{layoutNotice}</span>
      </div>
      <div ref={grid} className={`wb-grid wb-custom-grid${show ? ' has-inspector' : ''}`} data-dock={prefs.dock} data-fleet-side={prefs.fleetSide} data-focus-view={view} data-resizing={dragging || undefined} style={vars}>
        <div hidden={view !== 'all'} className="wb-layout-cell wb-layout-fleet">{fleet}</div>
        <div hidden={view === 'inspector'} className="wb-layout-cell wb-layout-stream">{stream}</div>
        <div hidden={view !== 'all'} className="wb-layout-fleet-handle">
          <ResizeHandle axis="x" label="调整会话列表宽度" value={fit.fleet} min={174} max={fit.maxFleet}
            direction={prefs.fleetSide === 'left' ? 1 : -1} onResize={fleetSize => update({ ...latest.current, fleet: fleetSize })} onDone={save} onDrag={setDragging}
            onReset={() => { update({ ...latest.current, fleet: DEFAULT_LAYOUT.fleet }); save() }} />
        </div>
        {show && <>
          <div hidden={view === 'chat'} className="wb-layout-cell wb-layout-inspector">{inspector}</div>
          <div hidden={view !== 'all'} className="wb-layout-inspector-handle">
            <ResizeHandle axis={axis} label={axis === 'x' ? '调整检查器宽度' : '调整检查器高度'}
              value={axis === 'x' ? fit.panelWidth : fit.panelHeight}
              min={axis === 'x' ? 230 : 135} max={axis === 'x' ? fit.maxWidth : fit.maxHeight}
              direction={prefs.dock === 'left' || prefs.dock === 'top' ? 1 : -1} onResize={size => changePanel(axis === 'x' ? 'width' : 'height', size)}
              onDone={save} onDrag={setDragging}
              onReset={() => { const key = axis === 'x' ? 'width' : 'height'; changePanel(key, DEFAULT_LAYOUT.panels[tab][key]); save() }} />
          </div>
        </>}
      </div>
    </div>
  )
}
