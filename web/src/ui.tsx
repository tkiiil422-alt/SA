import { Component, Fragment, memo, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'

/** 共享 UI 基础原语：通知吐司、无障碍确认/输入弹窗、动作防抖、Sheet 抽屉、安全 Markdown、主题与响应式钩子。 */
let pushToast: (text: string, bad?: boolean) => void = () => {}
export const toast = (text: string, bad = false) => pushToast(text, bad)

export function ToastHost() {
  const [t, setT] = useState<{ text: string; bad: boolean; n: number } | null>(null)
  useEffect(() => { pushToast = (text, bad = false) => setT({ text, bad, n: Date.now() }) }, [])
  useEffect(() => { if (!t) return; const x = setTimeout(() => setT(null), 2800); return () => clearTimeout(x) }, [t])
  return t ? <p className={t.bad ? 'toast bad' : 'toast'} role="status">{t.text}</p> : null
}

/** 统一应用内确认与输入弹窗，彻底替代在手机 WebView/微信内置浏览器易失效的原生 confirm/prompt。 */
type DialogRequest =
  | { kind: 'confirm'; title: string; message: string; danger?: boolean; okLabel?: string; resolve: (v: boolean) => void }
  | { kind: 'prompt'; title: string; message: string; placeholder?: string; defaultValue?: string; okLabel?: string; resolve: (v: string | null) => void }

let pushDialog: (req: DialogRequest) => void = req => {
  if (req.kind === 'confirm') req.resolve(typeof window.confirm === 'function' ? window.confirm(req.message) : true)
  else req.resolve(typeof window.prompt === 'function' ? window.prompt(req.message, req.defaultValue ?? '') : null)
}

export function confirmAction(message: string, opts: { title?: string; danger?: boolean; okLabel?: string } = {}): Promise<boolean> {
  return new Promise(resolve => pushDialog({
    kind: 'confirm',
    title: opts.title ?? '确认操作',
    message,
    danger: opts.danger,
    okLabel: opts.okLabel ?? '确认',
    resolve,
  }))
}

export function promptAction(message: string, opts: { title?: string; placeholder?: string; defaultValue?: string; okLabel?: string } = {}): Promise<string | null> {
  return new Promise(resolve => pushDialog({
    kind: 'prompt',
    title: opts.title ?? '输入内容',
    message,
    placeholder: opts.placeholder,
    defaultValue: opts.defaultValue ?? '',
    okLabel: opts.okLabel ?? '确定',
    resolve,
  }))
}

export function DialogHost() {
  const [queue, setQueue] = useState<DialogRequest[]>([])
  const [val, setVal] = useState('')
  const req = queue[0] ?? null

  useEffect(() => {
    pushDialog = next => {
      setQueue(prev => [...prev, next])
    }
  }, [])

  useEffect(() => {
    if (req?.kind === 'prompt') setVal(req.defaultValue ?? '')
    else setVal('')
  }, [req])

  if (!req) return null
  const close = () => {
    const cur = req
    setQueue(prev => prev.slice(1))
    if (cur.kind === 'confirm') cur.resolve(false)
    else cur.resolve(null)
  }
  const accept = () => {
    const cur = req
    setQueue(prev => prev.slice(1))
    if (cur.kind === 'confirm') cur.resolve(true)
    else cur.resolve(val)
  }
  return (
    <Sheet title={req.title} onClose={close}>
      <p className="dialog__msg">{req.message}</p>
      {req.kind === 'prompt' && (
        <input
          className="search"
          value={val}
          placeholder={req.placeholder || ''}
          autoFocus
          onChange={e => setVal(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter') accept() }}
        />
      )}
      <div className="actions dialog__actions">
        <button type="button" onClick={close}>取消</button>
        <button type="button" className={req.kind === 'confirm' && req.danger ? 'primary danger-bg' : 'primary'} onClick={accept}>
          {req.okLabel || '确定'}
        </button>
      </div>
    </Sheet>
  )
}

/** 通用数据加载与错误状态占位组件。 */
export function Loading({ d, err }: { d: unknown; err: string }) {
  if (err && !d) return <p className="warn">读取失败：{err}</p>
  if (!d) return <p className="meta">加载中…</p>
  return null
}

/** React 渲染异常兜底边界，确保异常链接或资源更新时控制台永不白屏。 */
export class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null }
  static getDerivedStateFromError(error: Error) { return { error } }
  render() {
    if (!this.state.error) return this.props.children
    const msg = this.state.error.message || '渲染异常'
    const isChunkErr = /ChunkLoadError|Failed to fetch dynamically imported module|Importing a module script failed|Loading chunk/i.test(msg)
    return (
      <main className="errpage">
        <div className="card">
          <h1>{isChunkErr ? '控制台版本已更新' : '页面渲染遇到异常'}</h1>
          <p className="meta">{isChunkErr ? '后台刚刚发布了新版本，请点击刷新加载最新资源。' : msg}</p>
          <div className="actions" style={{ marginTop: 14 }}>
            <button type="button" className={isChunkErr ? 'primary' : undefined} onClick={() => location.reload()}>刷新页面</button>
            <button type="button" className={isChunkErr ? undefined : 'primary'} onClick={() => { this.setState({ error: null }); location.hash = '#/director' }}>回到首页</button>
          </div>
        </div>
      </main>
    )
  }
}

/** 串行执行异步操作并自动通过 Toast 汇报成功/失败结果。 */
export function useAction() {
  const [busy, setBusy] = useState(false)
  const run = async (fn: () => Promise<unknown>, ok?: string, after?: () => void): Promise<boolean> => {
    if (busy) return false
    setBusy(true)
    try { await fn(); if (ok) toast(ok); after?.(); return true } catch (e: any) { toast('失败：' + (e?.message || e), true); return false } finally { setBusy(false) }
  }
  return { busy, run }
}

/** 维护全局弹窗栈，确保多层弹窗叠加时按 Esc 只关闭最顶层弹窗，并通过事件零开销同步悬浮宠物让位。 */
const sheetStack: symbol[] = []
export function hasOpenSheet(): boolean {
  return sheetStack.length > 0
}
function emitOverlayChange(): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('ghosyn-overlay-change', { detail: { open: sheetStack.length > 0 } }))
  }
}

/** 应用级弹窗/移动端底部抽屉（支持顶层 ESC、遮罩点击关闭与安全区适配）。 */
export function Sheet({ title, onClose, wide = false, children }: { title: string; onClose: () => void; wide?: boolean; children: ReactNode }) {
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  useEffect(() => {
    const token = Symbol('sheet')
    sheetStack.push(token)
    emitOverlayChange()
    const f = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && sheetStack[sheetStack.length - 1] === token) {
        e.stopPropagation()
        onCloseRef.current()
      }
    }
    addEventListener('keydown', f)
    return () => {
      removeEventListener('keydown', f)
      const idx = sheetStack.lastIndexOf(token)
      if (idx >= 0) sheetStack.splice(idx, 1)
      emitOverlayChange()
    }
  }, [])
  return (
    <div className="sheet" onClick={e => { if (e.target === e.currentTarget) onClose() }}>
      <div className={wide ? 'sheet__body is-wide' : 'sheet__body'} role="dialog" aria-modal="true" aria-label={title}>
        <span className="sheet__grab" aria-hidden="true" />
        <div className="sheet__head">
          <b>{title}</b>
          <button type="button" className="ghost small sheet__close" onClick={onClose} aria-label="关闭">✕</button>
        </div>
        <div className="sheet__content">{children}</div>
      </div>
    </div>
  )
}

export function Skeleton({ rows = 3 }: { rows?: number }) {
  return (
    <div className="skel" aria-hidden="true">
      {Array.from({ length: rows }, (_, i) => <span key={i} className="skel__line" />)}
    </div>
  )
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="empty">{children}</p>
}

export function Tabs({ value, onChange, items }: { value: string; onChange: (v: string) => void; items: [string, string][] }) {
  return (
    <div className="seg" role="tablist">
      {items.map(([k, n]) => (
        <button key={k} type="button" role="tab" aria-pressed={value === k} aria-selected={value === k} onClick={() => onChange(k)}>
          {n}
        </button>
      ))}
    </div>
  )
}

export const bytes = (n?: number) => typeof n !== 'number'
  ? ''
  : n < 1024 ? `${n} B`
    : n < 1048576 ? `${(n / 1024).toFixed(1)} KB`
      : n < 1073741824 ? `${(n / 1048576).toFixed(1)} MB`
        : `${(n / 1073741824).toFixed(2)} GB`

export function safeDecode(s: string): string {
  try { return decodeURIComponent(s) } catch { return s }
}

/** 兼容 HTTPS 与局域网 HTTP 环境的文本复制工具。 */
export function copyText(text: string, okMsg = '已复制'): void {
  const onOk = () => toast(okMsg)
  const onFail = () => toast('复制失败', true)
  if (navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(text).then(onOk, () => {
      if (fallbackExecCopy(text)) onOk()
      else onFail()
    })
    return
  }
  if (fallbackExecCopy(text)) onOk()
  else onFail()
}

function fallbackExecCopy(text: string): boolean {
  try {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.setAttribute('readonly', '')
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    ta.style.pointerEvents = 'none'
    document.body.appendChild(ta)
    ta.select()
    const ok = document.execCommand('copy')
    document.body.removeChild(ta)
    return ok
  } catch {
    return false
  }
}

/**
 * CSP 安全的内联 SVG 二维码渲染器：
 * 将 `data:image/svg+xml;base64,...` 解码为纯 React `<svg>` 元素，避免 `default-src 'self'` 拦截。
 */
export function QrSvg({ dataUrl, size = 220, alt = '扫码二维码' }: { dataUrl?: string; size?: number; alt?: string }) {
  if (!dataUrl) return null
  const prefix = 'data:image/svg+xml;base64,'
  if (!dataUrl.startsWith(prefix)) return null
  let xml = ''
  try {
    xml = atob(dataUrl.slice(prefix.length).trim())
  } catch {
    return null
  }
  const vb = /viewBox="0 0 (\d+) (\d+)"/.exec(xml)
  const pathMatch = /<path d="([MLHVZmlhvz0-9.,\s-]+)"/.exec(xml)
  if (!vb || !pathMatch) return null
  const w = Number(vb[1])
  const h = Number(vb[2])
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return null
  return (
    <svg
      role="img"
      aria-label={alt}
      width={size}
      height={size}
      viewBox={`0 0 ${w} ${h}`}
      shapeRendering="crispEdges"
      className="qr-svg"
    >
      <rect width={w} height={h} fill="#ffffff" />
      <path d={pathMatch[1]} fill="#000000" />
    </svg>
  )
}

/** 响应式媒体查询钩子，窗口缩放与平板横竖屏切换时实时更新。 */
export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => typeof window.matchMedia === 'function' ? window.matchMedia(query).matches : false)
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return
    const mq = window.matchMedia(query)
    const onChange = () => setMatches(mq.matches)
    onChange()
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', onChange)
      return () => mq.removeEventListener('change', onChange)
    }
    mq.addListener?.(onChange)
    return () => mq.removeListener?.(onChange)
  }, [query])
  return matches
}

/** 监听移动端输入法弹起状态（focusin + visualViewport 联动），打字时自动收起底部导航栏，收起键盘后即时恢复。 */
export function useMobileKeyboardOpen(isMobile: boolean): boolean {
  const [open, setOpen] = useState(false)
  useEffect(() => {
    if (!isMobile || typeof window === 'undefined') { setOpen(false); return }
    let baseHeight = window.visualViewport?.height || window.innerHeight
    let sawShrink = false
    const isTextInput = (el: EventTarget | null): boolean => {
      if (!(el instanceof HTMLElement)) return false
      if (el.tagName === 'TEXTAREA') return true
      if (el.tagName === 'INPUT') {
        const type = (el as HTMLInputElement).type
        return !['checkbox', 'radio', 'button', 'submit', 'file', 'range', 'color'].includes(type)
      }
      return el.isContentEditable
    }
    const onFocusIn = (e: FocusEvent) => {
      if (isTextInput(e.target)) {
        sawShrink = false
        setOpen(true)
      }
    }
    const onFocusOut = () => {
      window.setTimeout(() => {
        if (!isTextInput(document.activeElement)) {
          sawShrink = false
          setOpen(false)
        }
      }, 120)
    }
    const vv = window.visualViewport
    const onViewportResize = () => {
      if (!vv) return
      if (vv.height > baseHeight) baseHeight = vv.height
      const delta = baseHeight - vv.height
      if (delta > 120) {
        sawShrink = true
        setOpen(true)
      } else if (sawShrink && delta < 60) {
        // 用户通过系统返回键/收起键关闭软键盘但输入框仍保焦时，立即恢复底部导航栏
        sawShrink = false
        setOpen(false)
      }
    }
    document.addEventListener('focusin', onFocusIn)
    document.addEventListener('focusout', onFocusOut)
    vv?.addEventListener('resize', onViewportResize)
    return () => {
      document.removeEventListener('focusin', onFocusIn)
      document.removeEventListener('focusout', onFocusOut)
      vv?.removeEventListener('resize', onViewportResize)
    }
  }, [isMobile])
  return open
}

export type ThemeMode = 'light' | 'carbon' | 'obsidian'
const THEME_KEY = 'sa-theme-v2'
export const THEME_OPTIONS: { id: ThemeMode; label: string; desc: string; swatch: string; color: string; dark: boolean }[] = [
  { id: 'carbon', label: '钛灰工作站', desc: '精密深灰 · 默认', swatch: '#1C2028', color: '#111317', dark: true },
  { id: 'obsidian', label: '暗夜曜石', desc: '深邃高对比 OLED', swatch: '#0D0F13', color: '#08090C', dark: true },
  { id: 'light', label: '晴空工程', desc: '通透明亮工程白', swatch: '#FFFFFF', color: '#ECEEF2', dark: false },
]
const THEME_META: Record<ThemeMode, (typeof THEME_OPTIONS)[number]> = {
  carbon: THEME_OPTIONS[0]!,
  obsidian: THEME_OPTIONS[1]!,
  light: THEME_OPTIONS[2]!,
}
const THEME_ORDER: ThemeMode[] = ['carbon', 'obsidian', 'light']

export function useTheme(): { mode: ThemeMode; dark: boolean; label: string; setMode: (m: ThemeMode) => void; cycle: () => void } {
  const [mode, setMode] = useState<ThemeMode>(() => {
    try {
      const saved = localStorage.getItem(THEME_KEY)
      return saved === 'light' || saved === 'carbon' || saved === 'obsidian' ? saved : 'carbon'
    } catch { return 'carbon' }
  })
  const meta = THEME_META[mode]
  useEffect(() => {
    document.documentElement.setAttribute('data-theme', mode)
    const themeColor = document.querySelector('meta[name="theme-color"]')
    if (themeColor) themeColor.setAttribute('content', meta.color)
    try { localStorage.setItem(THEME_KEY, mode) } catch { /* ignore */ }
  }, [mode, meta.color])
  const cycle = () => setMode(prev => THEME_ORDER[(THEME_ORDER.indexOf(prev) + 1) % THEME_ORDER.length]!)
  return { mode, dark: meta.dark, label: meta.label, setMode, cycle }
}

/** 零外部依赖、无 dangerouslySetInnerHTML 的安全 Markdown 渲染器。 */
function renderInline(line: string): ReactNode[] {
  const out: ReactNode[] = []
  const re = /(`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\(https?:\/\/[^)]+\))/g
  let last = 0
  let m: RegExpExecArray | null
  let key = 0
  while ((m = re.exec(line)) !== null) {
    if (m.index > last) out.push(line.slice(last, m.index))
    const token = m[0]!
    if (token.startsWith('`')) out.push(<code key={key++}>{token.slice(1, -1)}</code>)
    else if (token.startsWith('**')) out.push(<strong key={key++}>{token.slice(2, -2)}</strong>)
    else {
      const link = /^\[([^\]]+)\]\((https?:\/\/[^)]+)\)$/.exec(token)
      if (link) out.push(<a key={key++} href={link[2]} target="_blank" rel="noopener noreferrer">{link[1]}</a>)
      else out.push(token)
    }
    last = m.index + token.length
  }
  if (last < line.length) out.push(line.slice(last))
  return out
}

export const Markdown = memo(function Markdown({ text }: { text: string }) {
  const nodes = useMemo(() => {
    const lines = String(text || '').replace(/\r\n/g, '\n').split('\n')
    const out: ReactNode[] = []
    let i = 0
    let k = 0
    while (i < lines.length) {
      const line = lines[i]!
      if (line.trimStart().startsWith('```')) {
        const lang = line.trim().slice(3).trim()
        const buf: string[] = []
        i += 1
        while (i < lines.length && !lines[i]!.trimStart().startsWith('```')) { buf.push(lines[i]!); i += 1 }
        i += 1
        const code = buf.join('\n')
        out.push(
          <div className="md__code" key={k++}>
            <div className="md__codebar">
              <span>{lang || 'code'}</span>
              <button type="button" className="ghost small" onClick={() => navigator.clipboard?.writeText(code).then(() => toast('已复制代码'), () => toast('复制失败', true))}>复制</button>
            </div>
            <pre>{code}</pre>
          </div>,
        )
        continue
      }
      if (!line.trim()) { i += 1; continue }
      const heading = /^(#{1,4})\s+(.+)$/.exec(line)
      if (heading) {
        const lv = heading[1]!.length
        const content = renderInline(heading[2]!)
        out.push(lv === 1 ? <h2 key={k++}>{content}</h2> : lv === 2 ? <h3 key={k++}>{content}</h3> : <h4 key={k++}>{content}</h4>)
        i += 1
        continue
      }
      if (line.trimStart().startsWith('>')) {
        const q: string[] = []
        while (i < lines.length && lines[i]!.trimStart().startsWith('>')) {
          q.push(lines[i]!.replace(/^\s*>\s?/, ''))
          i += 1
        }
        out.push(<blockquote key={k++}>{q.map((l, idx) => <Fragment key={idx}>{idx > 0 && <br />}{renderInline(l)}</Fragment>)}</blockquote>)
        continue
      }
      if (/^\s*[-*]\s+/.test(line)) {
        const items: string[] = []
        while (i < lines.length && /^\s*[-*]\s+/.test(lines[i]!)) { items.push(lines[i]!.replace(/^\s*[-*]\s+/, '')); i += 1 }
        out.push(<ul key={k++}>{items.map((it, idx) => <li key={idx}>{renderInline(it)}</li>)}</ul>)
        continue
      }
      if (/^\s*\d+\.\s+/.test(line)) {
        const items: string[] = []
        while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i]!)) { items.push(lines[i]!.replace(/^\s*\d+\.\s+/, '')); i += 1 }
        out.push(<ol key={k++}>{items.map((it, idx) => <li key={idx}>{renderInline(it)}</li>)}</ol>)
        continue
      }
      if (line.includes('|') && i + 1 < lines.length && /^\s*\|?[\s:-]+\|/.test(lines[i + 1]!)) {
        const splitRow = (r: string) => r.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim())
        const head = splitRow(line)
        i += 2
        const body: string[][] = []
        while (i < lines.length && lines[i]!.includes('|') && lines[i]!.trim() !== '') { body.push(splitRow(lines[i]!)); i += 1 }
        out.push(
          <div className="md__tblwrap" key={k++}>
            <table>
              <thead><tr>{head.map((c, idx) => <th key={idx}>{renderInline(c)}</th>)}</tr></thead>
              <tbody>{body.map((row, ri) => <tr key={ri}>{row.map((c, ci) => <td key={ci}>{renderInline(c)}</td>)}</tr>)}</tbody>
            </table>
          </div>,
        )
        continue
      }
      const para: string[] = [line]
      i += 1
      while (i < lines.length && lines[i]!.trim() !== '' && !/^(#{1,4}\s|```|\s*[-*]\s|\s*\d+\.\s|\s*>)/.test(lines[i]!)) {
        para.push(lines[i]!)
        i += 1
      }
      out.push(<p key={k++}>{para.map((l, idx) => <Fragment key={idx}>{idx > 0 && <br />}{renderInline(l)}</Fragment>)}</p>)
    }
    return out
  }, [text])
  return <div className="md">{nodes}</div>
})
