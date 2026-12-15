import { createHash, randomUUID } from 'node:crypto'
import type { Page } from 'playwright-core'
import { z } from 'zod'
import { listBrowserTabs } from './dom.ts'
import { isSiteAllowed } from './network.ts'
import { buildSemanticProbeScript, type SemanticTarget } from './recorder.ts'

export type RecordedRemoteEvent =
  | { kind: 'click'; target: SemanticTarget; sensitive?: boolean }
  | { kind: 'type'; text: string; sensitive?: boolean }
  | { kind: 'press'; key: string }
  | { kind: 'scroll'; deltaY: number }
  | { kind: 'navigate'; command: 'back' | 'forward' | 'reload' | 'goto'; url?: string }
  | { kind: 'switch_tab'; tabIndex: number }

const ALLOWED_KEYS = [
  'Backspace', 'Enter', 'Tab', 'Escape',
  'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
  'Delete', 'Home', 'End', 'PageUp', 'PageDown', 'Space',
] as const

const session = z.object({ sessionId: z.string().min(1).max(200), runId: z.string().uuid() }).strict()
const lease = session.extend({ token: z.string().uuid() })
const frame = lease.extend({ frameId: z.string().uuid() })
const schema = z.discriminatedUnion('action', [
  session.extend({ action: z.literal('start') }),
  lease.extend({ action: z.literal('frame') }),
  lease.extend({ action: z.literal('end') }),
  frame.extend({ action: z.literal('tap'), x: z.number().int().nonnegative(), y: z.number().int().nonnegative() }),
  frame.extend({ action: z.literal('scroll'), deltaY: z.number().int().min(-800).max(800) }),
  frame.extend({ action: z.literal('type'), text: z.string().min(1).max(256).regex(/^[^\x00-\x1f\x7f]+$/) }),
  frame.extend({ action: z.literal('key'), key: z.enum(ALLOWED_KEYS) }),
  frame.extend({ action: z.literal('navigate'), command: z.enum(['back', 'forward', 'reload', 'goto']), url: z.string().max(1024).optional() }),
  frame.extend({ action: z.literal('switch_tab'), index: z.number().int().min(0).max(32) }),
])
export type RemoteInput = z.infer<typeof schema>

type Lease = {
  sessionId: string; runId: string; binding: string; page: Page; token: string
  expires: number; idle: number; frameId?: string; digest?: string; pixelDigest?: string; captured?: number
}
type Metrics = { width: number; height: number; canType: boolean; sensitiveFocus?: boolean; x: number; y: number; documentId: number; focus: string }

// No caller scripts, text extraction, file chooser, clipboard or system keys.
// The digest includes geometry and focus identity, never the input's value.
const viewport = `(() => {
  let el = document.activeElement
  for (let depth = 0; el && depth < 6; depth++) {
    if (el.shadowRoot && el.shadowRoot.activeElement) { el = el.shadowRoot.activeElement; continue }
    if (el.tagName === 'IFRAME') {
      let inner = null
      try { inner = el.contentDocument && el.contentDocument.activeElement } catch { inner = null }
      if (inner) { el = inner; continue }
    }
    break
  }
  const role = el && typeof el.getAttribute === 'function' ? el.getAttribute('role') : ''
  const canType = !!el && !el.disabled && !el.readOnly && (
    (el.tagName === 'INPUT' && ['text','password','email','number','search','url','tel','date','datetime-local'].includes(el.type))
    || el.tagName === 'TEXTAREA'
    || el.isContentEditable
    || role === 'textbox' || role === 'combobox' || role === 'searchbox')
  const sensitiveFocus = !!el && (
    (el.tagName === 'INPUT' && el.type === 'password')
    || /one-time-code|cc-|password|username/i.test(typeof el.getAttribute === 'function' ? (el.getAttribute('autocomplete') || '') : '')
    || /pass|pwd|secret|token|otp|captcha|cvv|card|密码|验证码/i.test((el.name || '') + ' ' + (el.id || '') + ' ' + (typeof el.getAttribute === 'function' ? (el.getAttribute('aria-label') || '') : ''))
  )
  let rect = canType ? el.getBoundingClientRect() : null
  if (rect && el.ownerDocument !== document && el.ownerDocument && el.ownerDocument.defaultView && el.ownerDocument.defaultView.frameElement) {
    const frameRect = el.ownerDocument.defaultView.frameElement.getBoundingClientRect()
    rect = { x: rect.x + frameRect.left, y: rect.y + frameRect.top, left: rect.left + frameRect.left, top: rect.top + frameRect.top, right: rect.right + frameRect.left, bottom: rect.bottom + frameRect.top, width: rect.width, height: rect.height }
  }
  const win = (el && el.ownerDocument && el.ownerDocument.defaultView) || window
  return { width: innerWidth, height: innerHeight, x: scrollX, y: scrollY, documentId: performance.timeOrigin,
    canType: !!rect && rect.width > 0 && rect.height > 0 && rect.top < innerHeight && rect.bottom > 0
      && rect.left < innerWidth && rect.right > 0 && win.getComputedStyle(el).visibility === 'visible',
    sensitiveFocus,
    focus: rect ? [el.tagName, el.type || role || 'editable', rect.x, rect.y, rect.width, rect.height].join(':') : '' }
})()`

function denied(): never { throw new Error('远程操作未确认。请检查当前窗口，切勿重复提交。') }

/** One authenticated human, one frame, one input. No frame or keystroke is persisted. */
export class HumanView {
  #idleMs: number
  #allowHttp: boolean
  #allowedSites?: Set<string>

  constructor(opts?: { idleMs?: number; allowHttp?: boolean; allowedSites?: Set<string> }) {
    this.#idleMs = Math.max(5_000, opts?.idleMs ?? 20_000)
    this.#allowHttp = opts?.allowHttp === true
    this.#allowedSites = opts?.allowedSites
  }
  private lease?: Lease
  private timer?: NodeJS.Timeout
  private working = false
  get busy() { return this.working }
  get active() {
    return !!this.lease && Date.now() < this.lease.idle && Date.now() < this.lease.expires
  }
  reset() {
    clearTimeout(this.timer)
    this.lease = undefined
  }
  private touch(l: Lease) {
    clearTimeout(this.timer)
    l.idle = Math.min(l.expires, Date.now() + this.#idleMs)
    this.timer = setTimeout(() => { if (this.lease === l) this.reset() }, Math.max(0, l.idle - Date.now()))
    this.timer.unref()
  }

  async execute(
    raw: unknown,
    page: Page,
    isStillHuman: () => boolean,
    binding: string,
    opts?: {
      switchTab?: (index: number) => Promise<Page | undefined>
      getPage?: () => Page | undefined
      onRecordedAction?: (event: RecordedRemoteEvent) => void
    },
  ) {
    const parsed = schema.safeParse(raw)
    if (!parsed.success || !binding || this.working || !isStillHuman() || page.isClosed()) return denied()
    const input = parsed.data
    if (input.action === 'start') {
      this.reset()
      const now = Date.now()
      this.lease = { sessionId: input.sessionId, runId: input.runId, binding, page, token: randomUUID(),
        expires: now + 5 * 60_000, idle: now + this.#idleMs }
      this.touch(this.lease)
    }
    const l = this.lease
    if (l && l.page !== page) {
      const sameContext = typeof (page as { context?: unknown }).context === 'function'
        && typeof (l.page as { context?: unknown }).context === 'function'
        && page.context() === l.page.context()
      if (sameContext && !page.isClosed()) {
        l.page = page
      }
    }
    if (!l || !this.active || l.page !== page || l.sessionId !== input.sessionId || l.runId !== input.runId
      || l.binding !== binding || (input.action !== 'start' && l.token !== input.token)) return denied()
    if (input.action === 'end') {
      this.reset()
      return { ended: true as const }
    }
    const guard = () => {
      if (this.lease !== l || !this.active || l.page.isClosed() || !isStillHuman()) denied()
    }
    const captureOnce = async () => {
      guard()
      const targetPage = l.page
      const url = targetPage.url()
      const parsedUrl = new URL(url)
      const origin = parsedUrl.origin
      if (!origin.startsWith('https://') && !(this.#allowHttp && origin.startsWith('http://'))) return denied()
      const meta = await targetPage.evaluate<Metrics>(viewport)
      if (!meta || !Number.isInteger(meta.width) || !Number.isInteger(meta.height) ||
        meta.width < 1 || meta.height < 1 || meta.width * meta.height > 10_000_000) return denied()
      guard()
      const bytes = await targetPage.screenshot({ type: 'jpeg', quality: 67, scale: 'css', caret: 'hide', timeout: 8000 })
      guard()
      if (bytes.byteLength > 2_000_000) return denied()
      const currentUrl = targetPage.url()
      const currentParsed = new URL(currentUrl)
      const digest = createHash('sha256').update(currentUrl).update(JSON.stringify(meta)).digest('hex')
      const pixelDigest = createHash('sha256').update(digest).update(bytes).digest('hex')
      const title = typeof targetPage.title === 'function' ? await targetPage.title().catch(() => '') : ''
      const tabs = typeof targetPage.context === 'function' ? await listBrowserTabs(targetPage) : []
      return {
        meta,
        origin: currentParsed.origin,
        pathname: currentParsed.pathname || '/',
        title: title.slice(0, 80),
        tabs,
        digest,
        pixelDigest,
        bytes,
      }
    }

    // After mouse.wheel or a navigation the viewport can still be changing.
    // Re-sample pixels at most once. Never replay an input.
    const capture = async () => {
      try { return await captureOnce() } catch {
        guard()
        return captureOnce()
      }
    }
    this.working = true
    try {
      let stale = false
      let snapshot = await capture()
      if (input.action !== 'start' && input.action !== 'frame') {
        const { width, height, canType } = snapshot.meta
        stale = input.frameId !== l.frameId || snapshot.digest !== l.digest ||
          !l.captured || Date.now() - l.captured > 15_000
        l.frameId = undefined
        if (!stale) {
          guard()
          const targetPage = l.page
          if (input.action === 'tap') {
            if (input.x >= width || input.y >= height) return denied()
            let probed: (SemanticTarget & { sensitive?: boolean }) | null = null
            if (opts?.onRecordedAction && typeof targetPage.evaluate === 'function') {
              try {
                probed = await targetPage.evaluate<(SemanticTarget & { sensitive?: boolean }) | null>(buildSemanticProbeScript(input.x, input.y))
              } catch { probed = null }
            }
            await targetPage.mouse.click(input.x, input.y)
            if (opts?.onRecordedAction) {
              const { sensitive, ...rest } = probed ?? {}
              opts.onRecordedAction({
                kind: 'click',
                target: { ...rest, x: input.x, y: input.y },
                ...(sensitive ? { sensitive: true } : {}),
              })
            }
            if (opts?.getPage) {
              await new Promise(resolve => setTimeout(resolve, 120))
              const latest = opts.getPage()
              if (latest && latest !== targetPage && !latest.isClosed()) {
                const sameCtx = typeof latest.context === 'function' && typeof targetPage.context === 'function'
                  && latest.context() === targetPage.context()
                if (sameCtx) {
                  for (let i = 0; i < 15 && !latest.isClosed() && latest.url() === 'about:blank'; i += 1) {
                    await new Promise(resolve => setTimeout(resolve, 100))
                  }
                  const nextUrl = !latest.isClosed() ? latest.url() : 'about:blank'
                  if (nextUrl.startsWith('https://') || (this.#allowHttp && nextUrl.startsWith('http://'))) {
                    l.page = latest
                  }
                }
              }
            }
          } else if (input.action === 'scroll') {
            await targetPage.mouse.wheel(0, input.deltaY)
            opts?.onRecordedAction?.({ kind: 'scroll', deltaY: input.deltaY })
            await new Promise(resolve => setTimeout(resolve, 80))
          } else if (input.action === 'type') {
            if (!canType) return denied()
            await targetPage.keyboard.insertText(input.text)
            opts?.onRecordedAction?.({ kind: 'type', text: input.text, ...(snapshot.meta.sensitiveFocus ? { sensitive: true } : {}) })
          } else if (input.action === 'key') {
            if (input.key === 'Backspace' && !canType) return denied()
            await targetPage.keyboard.press(input.key)
            opts?.onRecordedAction?.({ kind: 'press', key: input.key })
          } else if (input.action === 'navigate') {
            if (input.command === 'back') await targetPage.goBack({ timeout: 10_000 }).catch(() => {})
            else if (input.command === 'forward') await targetPage.goForward({ timeout: 10_000 }).catch(() => {})
            else if (input.command === 'reload') await targetPage.reload({ timeout: 12_000 }).catch(() => {})
            else if (input.command === 'goto' && input.url) {
              const nextUrl = new URL(input.url)
              const protoOk = nextUrl.protocol === 'https:' || (this.#allowHttp && nextUrl.protocol === 'http:')
              const allowed = protoOk && (!this.#allowedSites || isSiteAllowed(nextUrl.origin, this.#allowedSites))
              if (!allowed) return denied()
              await targetPage.goto(nextUrl.toString(), { waitUntil: 'domcontentloaded', timeout: 15_000 })
            }
            opts?.onRecordedAction?.({ kind: 'navigate', command: input.command, ...(input.url ? { url: input.url } : {}) })
          } else if (input.action === 'switch_tab' && opts?.switchTab) {
            const switched = await opts.switchTab(input.index)
            if (switched && !switched.isClosed()) {
              l.page = switched
              opts?.onRecordedAction?.({ kind: 'switch_tab', tabIndex: input.index })
            }
          }
          guard()
          snapshot = await capture()
        }
      }
      guard()
      const changed = l.pixelDigest !== snapshot.pixelDigest
      const focusChanged = l.digest !== snapshot.digest
      l.frameId = randomUUID()
      l.digest = snapshot.digest
      l.pixelDigest = snapshot.pixelDigest
      l.captured = Date.now()
      this.touch(l)
      const { width, height, canType } = snapshot.meta
      return { ...(input.action === 'start' ? { token: l.token } : {}),
        frameId: l.frameId, origin: snapshot.origin, pathname: snapshot.pathname,
        ...(snapshot.title ? { title: snapshot.title } : {}),
        ...(snapshot.tabs.length > 0 ? { tabs: snapshot.tabs } : {}),
        width, height, canType,
        stale, changed, focusChanged, image: snapshot.bytes.toString('base64') }
    } catch (err) {
      if (!process.env.VITEST) {
        console.warn('superagentd: [browser-remote]', input.action, err instanceof Error ? err.name : 'error')
      }
      if (this.lease === l) this.reset()
      return denied()
    } finally {
      this.working = false
    }
  }
}
