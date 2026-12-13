import { createHash, randomUUID } from 'node:crypto'
import type { Page } from 'playwright-core'
import { z } from 'zod'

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
  frame.extend({ action: z.literal('key'), key: z.literal('Backspace') }),
])
export type RemoteInput = z.infer<typeof schema>

type Lease = {
  sessionId: string; runId: string; binding: string; page: Page; token: string
  expires: number; idle: number; frameId?: string; digest?: string; captured?: number
}
type Metrics = { width: number; height: number; canType: boolean; x: number; y: number; documentId: number; focus: string }

// No caller scripts, text extraction, file chooser, clipboard or system keys.
// The digest includes geometry and focus identity, never the input's value.
const viewport = `(() => {
  const el = document.activeElement
  const canType = !!el && !el.disabled && !el.readOnly && (
    (el.tagName === 'INPUT' && ['text','password','email','number','search','url','tel'].includes(el.type))
    || el.tagName === 'TEXTAREA')
  const rect = canType ? el.getBoundingClientRect() : null
  return { width: innerWidth, height: innerHeight, x: scrollX, y: scrollY, documentId: performance.timeOrigin,
    canType: !!rect && rect.width > 0 && rect.height > 0 && rect.top < innerHeight && rect.bottom > 0
      && rect.left < innerWidth && rect.right > 0 && getComputedStyle(el).visibility === 'visible',
    focus: rect ? [el.tagName, el.type, rect.x, rect.y, rect.width, rect.height].join(':') : '' }
})()`

function denied(): never { throw new Error('远程操作未确认。请检查当前窗口，切勿重复提交。') }

/** One authenticated human, one frame, one input. No frame or keystroke is persisted. */
export class HumanView {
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
    l.idle = Math.min(l.expires, Date.now() + 20_000)
    this.timer = setTimeout(() => { if (this.lease === l) this.reset() }, Math.max(0, l.idle - Date.now()))
    this.timer.unref()
  }

  async execute(raw: unknown, page: Page, isStillHuman: () => boolean, binding: string) {
    const parsed = schema.safeParse(raw)
    if (!parsed.success || !binding || this.working || !isStillHuman() || page.isClosed()) return denied()
    const input = parsed.data
    if (input.action === 'start') {
      this.reset()
      const now = Date.now()
      this.lease = { sessionId: input.sessionId, runId: input.runId, binding, page, token: randomUUID(),
        expires: now + 5 * 60_000, idle: now + 20_000 }
      this.touch(this.lease)
    }
    const l = this.lease
    if (!l || !this.active || l.page !== page || l.sessionId !== input.sessionId || l.runId !== input.runId
      || l.binding !== binding || (input.action !== 'start' && l.token !== input.token)) return denied()
    if (input.action === 'end') {
      this.reset()
      return { ended: true as const }
    }
    const guard = () => {
      if (this.lease !== l || !this.active || page.isClosed() || !isStillHuman()) denied()
    }
    const captureOnce = async () => {
      guard()
      const url = page.url()
      const origin = new URL(url).origin
      if (!origin.startsWith('https://')) return denied()
      const meta = await page.evaluate<Metrics>(viewport)
      if (!meta || !Number.isInteger(meta.width) || !Number.isInteger(meta.height) ||
        meta.width < 1 || meta.height < 1 || meta.width * meta.height > 10_000_000) return denied()
      guard()
      const bytes = await page.screenshot({ type: 'jpeg', quality: 67, scale: 'css', caret: 'hide', timeout: 3500 })
      guard()
      if (bytes.byteLength > 2_000_000 || page.url() !== url) return denied()
      const after = await page.evaluate<Metrics>(viewport)
      guard()
      if (page.url() !== url || JSON.stringify(meta) !== JSON.stringify(after)) return denied()
      const digest = createHash('sha256').update(url).update(JSON.stringify(meta)).update(bytes).digest('hex')
      return { meta, origin, digest, bytes }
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
          !l.captured || Date.now() - l.captured > 12_000
        l.frameId = undefined
        if (!stale) {
          guard()
          if (input.action === 'tap') {
            if (input.x >= width || input.y >= height) return denied()
            await page.mouse.click(input.x, input.y)
          } else if (input.action === 'scroll') {
            await page.mouse.wheel(0, input.deltaY)
          } else {
            if (!canType) return denied()
            if (input.action === 'type') await page.keyboard.insertText(input.text)
            else await page.keyboard.press('Backspace')
          }
          guard()
          snapshot = await capture()
        }
      }
      guard()
      const changed = l.digest !== snapshot.digest
      l.frameId = randomUUID()
      l.digest = snapshot.digest
      l.captured = Date.now()
      this.touch(l)
      const { width, height, canType } = snapshot.meta
      return { ...(input.action === 'start' ? { token: l.token } : {}),
        frameId: l.frameId, origin: snapshot.origin, width, height, canType,
        stale, changed, image: snapshot.bytes.toString('base64') }
    } catch {
      if (this.lease === l) this.reset()
      return denied()
    } finally {
      this.working = false
    }
  }
}
