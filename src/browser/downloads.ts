import { randomUUID } from 'node:crypto'
import type { CDPSession, Page } from 'playwright-core'
import { z } from 'zod'
import type { PluginRouteContext } from '../plugins/types.ts'
import type { PersonalBrowser } from './session.ts'
import { ConversationFiles, maxFile, validName } from './conversation-files.ts'
import { isSiteAllowed, siteURL } from './network.ts'

type Link = { href: string; label: string; download?: boolean }
type Candidate = {
  runId: string; source: string; target: string; name: string; origin: string; expires: number
  authorization?: { sessionId: string; current: () => boolean }
}
const unsafe = /(?:logout|sign[-_]?out|delete|unsubscribe|purchase|checkout|approve|confirm|submit|revoke|activate|pay(?:ment)?|transfer|reset|token|password|secret|oauth|remove|destroy|取消订阅|提交|退出|删除|确认|支付)/i

export function isDownloadLink(link: Link): boolean {
  if (link.download) return true
  try {
    return /\.(?:pdf|jpe?g|png|gif|webp|txt|json|csv|docx?|xlsx?|pptx?|zip|7z|gz|tar|rar|dmg|exe|msi|bat|cmd|ps1|sh|js|svg|apk)$/i
      .test(decodeURIComponent(new URL(link.href).pathname))
  } catch { return true }
}

// Run a fixed function in an isolated Chromium world. Do not use a Node HTTP client,
// export cookies, invoke page-provided JS, navigate, or let a redirect escape the origin.
// The executable expression is constant: all page-related values are protocol arguments.
const readStream = String.raw`async function (source, target, limit) {
  if (location.href !== source || new URL(target).origin !== location.origin) return null
  const visible = Array.from(document.links).slice(0, 200).some(a => {
    if (a.href !== target || !a.innerText?.trim() || !a.getClientRects().length ||
      a.closest('form,[contenteditable],[hidden],[aria-hidden=true]')) return false
    for (let node = a; node; node = node.parentElement) {
      const style = getComputedStyle(node)
      if (style.visibility !== 'visible' || style.opacity === '0' || style.display === 'none') return false
    }
    return true
  })
  if (!visible) return null
  const controller = new AbortController()
  globalThis.cancelFile = () => controller.abort()
  const timer = setTimeout(globalThis.cancelFile, 12000)
  try {
    const response = await fetch(target, {
      method: 'GET', mode: 'same-origin', redirect: 'error', credentials: 'same-origin',
      referrerPolicy: 'no-referrer', cache: 'no-store', signal: controller.signal,
    })
    if (response.status !== 200 || response.redirected || response.url !== target || !response.body) return null
    const declared = Number(response.headers.get('content-length'))
    if (declared > limit) return null
    const mime = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase()
    if (!['image/jpeg','image/png','application/pdf','application/json','text/json',
      'text/csv','text/plain','application/octet-stream'].includes(mime)) return null
    const stream = response.body.getReader()
    let count = 0, binary = ''
    while (true) {
      const {done, value} = await stream.read()
      if (done) break
      count += value.byteLength
      if (count > limit || location.href !== source) return null
      for (let i = 0; i < value.length; i += 8192) binary += String.fromCharCode(...value.subarray(i, i + 8192))
    }
    if (!count || (declared > 0 && !response.headers.has('content-encoding') && declared !== count)) return null
    return { mime, body: btoa(binary) }
  } finally {
    clearTimeout(timer)
    controller.abort()
    delete globalThis.cancelFile
  }
}`

export class BrowserDownloads {
  readonly files: ConversationFiles
  private refs = new Map<string, Candidate>()
  private pending?: { runId: string; ref: string; controller: AbortController }

  constructor(stateDir: string) { this.files = new ConversationFiles(stateDir) }

  invalidate(runId: string) {
    for (const [ref, item] of this.refs) if (item.runId === runId) this.refs.delete(ref)
    if (this.pending?.runId === runId) this.pending.controller.abort()
  }
  clear(runId: string) { this.invalidate(runId) }
  close() {
    this.pending?.controller.abort()
    this.refs.clear()
    this.files.close()
  }

  index(runId: string, source: URL, links: Link[], sites: Set<string>) {
    this.invalidate(runId)
    if (!siteURL(source.href, sites)) return []
    const seen = new Set<string>()
    for (const link of links.slice(0, 24)) {
      const target = siteURL(link.href, sites, true)
      if (!target || target.search || target.hash || target.origin !== source.origin || seen.has(target.href) || !link.label.trim()) continue
      let path: string
      try { path = decodeURIComponent(target.pathname) } catch { continue }
      const name = path.split('/').pop()!
      if (!validName(name) || unsafe.test(path + ' ' + link.label) || /[%\\?#;\u0000-\u001f]/.test(path)
        || /%(?:2f|5c)/i.test(target.pathname)) continue
      seen.add(target.href)
      this.refs.set(randomUUID(), { runId, source: source.href, target: target.href, name, origin: target.origin, expires: Date.now() + 120_000 })
    }
    return this.choices(runId)
  }

  choices(runId: string) {
    return Array.from(this.refs, ([ref, item]) => ({ ref, item }))
      .filter(({ item }) => item.runId === runId && item.expires > Date.now())
      .map(({ ref, item }) => ({ ref, name: item.name, origin: item.origin }))
  }

  authorize(sessionId: string, runId: string, ref: string, current: () => boolean) {
    const item = this.refs.get(ref)
    if (!item || item.runId !== runId || item.expires <= Date.now() || item.authorization || !current()) throw new Error()
    item.authorization = { sessionId, current }
  }

  cancel(runId: string, ref: string) {
    if (this.pending?.runId === runId && this.pending.ref === ref) this.pending.controller.abort()
    if (this.refs.get(ref)?.runId === runId) this.refs.delete(ref)
  }

  async capture(sessionId: string, runId: string, page: Page, ref: string, sites: Set<string>, live: () => boolean) {
    const item = this.refs.get(ref)
    if (!item || item.runId !== runId || item.expires <= Date.now() || this.pending || !live()
      || item.authorization?.sessionId !== sessionId || !item.authorization.current()
      || item.source !== page.url() || siteURL(item.target, sites, true)?.origin !== item.origin) throw new Error()
    this.refs.delete(ref)
    const controller = new AbortController()
    this.pending = { runId, ref, controller }
    const check = () => {
      if (!live() || !item.authorization?.current() || controller.signal.aborted
        || page.url() !== item.source || !isSiteAllowed(item.origin, sites)) throw new Error()
    }
    let channel: CDPSession | undefined
    let world: number | undefined
    const timer = setTimeout(() => controller.abort(), 15_000)
    const abort = () => {
      if (channel && world !== undefined) void channel.send('Runtime.evaluate', {
        contextId: world, expression: 'globalThis.cancelFile?.()',
      }).catch(() => {})
    }
    controller.signal.addEventListener('abort', abort, { once: true })
    try {
      channel = await page.context().newCDPSession(page)
      const { frameTree } = await channel.send('Page.getFrameTree')
      const frame = await channel.send('Page.createIsolatedWorld', {
        frameId: frameTree.frame.id, worldName: 'ghosyn-bounded-download',
      })
      world = frame.executionContextId
      check()
      const result = await channel.send('Runtime.callFunctionOn', {
        functionDeclaration: readStream, executionContextId: world,
        arguments: [{ value: item.source }, { value: item.target }, { value: maxFile }],
        awaitPromise: true, returnByValue: true,
      })
      check()
      const data = result.result.value as { mime?: unknown; body?: unknown } | undefined
      if (result.exceptionDetails || !data || typeof data.mime !== 'string' || typeof data.body !== 'string'
        || data.body.length > 4 * Math.ceil(maxFile / 3)) throw new Error()
      return this.files.add(sessionId, item.name, item.origin, data.mime, Buffer.from(data.body, 'base64'))
    } finally {
      clearTimeout(timer)
      controller.signal.removeEventListener('abort', abort)
      this.pending = undefined
      await channel?.detach().catch(() => {})
    }
  }
}

const command = z.object({
  sessionId: z.string().min(1).max(200), runId: z.string().uuid(),
  action: z.enum(['scan', 'save', 'cancel']), ref: z.string().uuid().optional(),
}).strict()

/** Console cookie and CSRF are verified by the admin API before dispatch to this plugin. */
export async function handleBrowserFile(
  ctx: PluginRouteContext, browser: PersonalBrowser, ensureSession: (id: string) => string,
  sameConsole: (origin: string | undefined, host: string | undefined) => boolean,
): Promise<boolean> {
  const json = (status: number, body: unknown) => ctx.sendJson(ctx.res, status, body, { 'cache-control': 'no-store' })
  try {
    const h = ctx.req.headers
    if (h.authorization || !/(?:^|;\s*)sa_session=[^;]+/.test(h.cookie ?? '')
      || (h['sec-fetch-site'] && h['sec-fetch-site'] !== 'same-origin')
      || (ctx.method === 'POST' && (h['x-sa-request'] !== '1' || !sameConsole(h.origin, h.host)))) {
      json(403, { error: 'browser_file_forbidden' })
      return true
    }
    const cache = browser.downloads
    if (ctx.method === 'GET') {
      const id = ensureSession(ctx.url.searchParams.get('sessionId') ?? '')
      const status = browser.status(id)
      if (status.state === 'disabled') throw new Error()
      const file = ctx.url.searchParams.get('id')
      if (file !== null) {
        const result = z.string().uuid().safeParse(file).success && cache.files.read(id, file)
        if (!result) { json(404, { error: 'not_found' }); return true }
        ctx.res.writeHead(200, {
          'content-type': 'application/octet-stream', 'content-length': result.body.byteLength,
          'content-disposition': 'attachment; filename="file.' + result.name.split('.').pop() + '"; filename*=UTF-8\'\'' + encodeURIComponent(result.name),
          'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff',
          'cross-origin-resource-policy': 'same-origin', 'content-security-policy': "default-src 'none'; sandbox",
        })
        ctx.res.end(result.body)
      } else {
        const runId = ctx.url.searchParams.get('runId')
        const choices = runId && status.state === 'active' && status.runId === runId ? cache.choices(runId) : []
        json(200, { items: cache.files.list(id), choices })
      }
    } else if (ctx.method === 'POST') {
      const input = command.parse(await ctx.parseJsonBody(ctx.req))
      const id = ensureSession(input.sessionId)
      const state = browser.status(id)
      if (state.state !== 'active' || state.runId !== input.runId) throw new Error()
      if (input.action === 'cancel') {
        if (!input.ref) throw new Error()
        cache.cancel(input.runId, input.ref)
        json(200, { ok: true })
      } else {
        const ref = input.action === 'save' ? input.ref : undefined
        if (input.action === 'save' && !ref) throw new Error()
        const current = () => {
          const active = browser.status(ensureSession(id))
          return !ctx.res.destroyed && active.state === 'active' && active.runId === input.runId
        }
        const cancel = () => { if (ref) cache.cancel(input.runId, ref) }
        if (ref) {
          cache.authorize(id, input.runId, ref, current)
          ctx.res.once('close', cancel)
        }
        try {
          const response = await browser.inspect(id, undefined, ref)
          if (!current() || !(ref ? 'file' in response : 'downloads' in response)) throw new Error()
          json(200, { items: cache.files.list(id), choices: cache.choices(input.runId) })
        } finally {
          ctx.res.off('close', cancel)
          cancel()
        }
      }
    } else json(405, { error: 'method_not_allowed' })
  } catch {
    if (!ctx.res.destroyed) json(409, { error: 'browser_file_unavailable' })
  }
  return true
}
