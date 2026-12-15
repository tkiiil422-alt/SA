import { randomUUID } from 'node:crypto'
import type { Page } from 'playwright-core'
import { z } from 'zod'
import { parseJsonBody } from '../admin/http.ts'
import type { PluginRouteContext } from '../plugins/types.ts'
import { consoleBinding } from './console.ts'
import { LoginPage } from './login-page.ts'
import { LoginStore, loginPair } from './login-store.ts'
import type { PersonalBrowser } from './session.ts'

const request = z.object({ sessionId: z.string().min(1).max(200), runId: z.string().uuid() })
const confirm = request.extend({ token: z.string().uuid() })
const command = z.discriminatedUnion('action', [
  request.extend({ action: z.literal('status') }).strict(),
  confirm.extend({ action: z.enum(['forget', 'login']) }).strict(),
  confirm.extend({ action: z.enum(['save', 'save_login']), ...loginPair.shape }).strict(),
])
type Input = z.infer<typeof command>
type Permit = {
  token: string; sessionId: string; runId: string; binding: string; origin: string
  version: string; target: string | null; canSave: boolean; expires: number; form: LoginPage; live: () => boolean
}

/** Private UI-only capability. No generic Vault, model tool, event, export or reveal method. */
export class BrowserLogins {
  readonly #store: LoginStore
  #permit?: Permit
  #expiry?: NodeJS.Timeout

  constructor(stateDir: string) { this.#store = new LoginStore(stateDir) }

  #release() {
    clearTimeout(this.#expiry)
    this.#permit?.form.close()
    this.#permit = undefined
  }

  close() { this.#release(); this.#store.close() }

  async execute(input: Input, page: Page, origin: string, binding: string, live: () => boolean,
    guard: () => void, connected: () => boolean) {
    const { sessionId, runId } = input
    if (!live() || !connected() || page.isClosed()) throw new Error()
    const offer = async () => {
      this.#release()
      const form = await LoginPage.inspect(page, live)
      try {
        const { canSave, target } = await form.describe(origin)
        const version = this.#store.version(origin)
        if (!live() || !connected()) throw new Error()
        const token = randomUUID()
        this.#permit = { token, sessionId, runId, binding, origin, version, target, canSave, form, live, expires: Date.now() + 120000 }
        this.#expiry = setTimeout(() => this.#release(), 120000)
        this.#expiry.unref()
        return { token, origin, saved: !!version, canSave, canSubmit: !!target }
      } catch { form.close(); throw new Error() }
    }
    if (input.action === 'status') return offer()

    const p = this.#permit
    if (!p || p.token !== input.token || p.binding !== binding || p.runId !== runId
      || p.sessionId !== sessionId || origin !== p.origin) throw new Error()
    this.#permit = undefined // consume before any asynchronous operation, including retries and duplicates
    clearTimeout(this.#expiry)
    try {
      const active = () => live() && p.live() && connected() && Date.now() < p.expires
      if (!active()) throw new Error()
      const view = await p.form.describe(origin)
      if (!active() || view.target !== p.target || view.canSave !== p.canSave) throw new Error()
      if (input.action === 'forget') {
        this.#store.forget(origin, p.version)
        return await offer()
      }
      const submit = input.action === 'login' || input.action === 'save_login'
      if (!view.canSave || (submit && !view.target)) throw new Error()
      if ('username' in input) {
        this.#store.save(origin, { username: input.username, password: input.password }, p.version)
        if (!submit) return await offer()
      }
      if (!view.target || !active()) throw new Error()
      const target = view.target
      const expected = input.action === 'login' ? p.version : this.#store.version(origin)
      await this.#store.submit(origin, expected, pair => p.form.submit(pair, origin, target, active, guard))
      // A submission is not proof of login. Never reuse this nonce or auto-return to the assistant.
      return { origin, token: randomUUID(), saved: true, canSave: false, canSubmit: false, submitted: true, human: true }
    } finally { p.form.close() }
  }
}

export async function handleBrowserLogin(
  ctx: PluginRouteContext, browser: PersonalBrowser, logins: BrowserLogins, ensureSession: (id: string) => string,
  sameConsole: (origin: string | undefined, host: string | undefined) => boolean,
): Promise<boolean> {
  const send = (status: number, body: unknown) => ctx.sendJson(ctx.res, status, body, { 'cache-control': 'private, no-store' })
  const h = ctx.req.headers
  if (ctx.method !== 'POST') { send(405, { error: 'method_not_allowed' }); return true }
  const binding = consoleBinding(ctx.req)
  if (!binding || !sameConsole(h.origin, h.host) || ctx.url.search ||
    h['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
    send(403, { error: 'browser_login_forbidden' })
    return true
  }
  try {
    const input = command.parse(await parseJsonBody(ctx.req, 8192))
    const id = ensureSession(input.sessionId)
    const connected = () => !ctx.res.destroyed && ensureSession(id) === id
    const answer = await browser.withLogin(id, input.runId, (page, origin, live, guard) =>
      logins.execute(input, page, origin, binding, live, guard, connected))
    if (connected()) send(200, answer)
  } catch {
    // Never echo validation failures, content, URLs, provider replies or browser errors.
    if (!ctx.res.destroyed) send(409, { error: 'browser_login_unconfirmed' })
  }
  return true
}
