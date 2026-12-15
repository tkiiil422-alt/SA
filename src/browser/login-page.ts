import type { CDPSession, Page, Route } from 'playwright-core'
import type { LoginPair } from './login-store.ts'

// Stable nodes in an isolated world. Never read, serialize, log or return the contents of a login field.
const snapshot = String.raw`(() => {
  const original = location.href
  function find() {
    if (window.top !== window || location.href !== original || location.protocol !== 'https:' ||
      document.querySelector('iframe,frame,object,embed')) return null
    const visible = e => {
      if (!e.getClientRects().length || e.closest('[hidden],[inert],[aria-hidden=true]')) return false
      for (let p = e; p; p = p.parentElement) {
        const css = getComputedStyle(p)
        if (css.display === 'none' || css.visibility !== 'visible' || css.opacity === '0') return false
      }
      return true
    }
    const inputs = [...document.querySelectorAll('input')].filter(visible)
    if (inputs.some(e => /(?:one-time|otp|captcha|totp|passcode|new-password|verification|cc-|cvc|cvv|card|payment|credit|pin\b|验证码|支付|银行卡)/i
      .test([e.autocomplete,e.id,e.name,e.placeholder].join(' ')))) return null
    const passwords = inputs.filter(e => e.type === 'password')
    const logins = inputs.filter(e => ['email','text','tel'].includes(e.type))
    if (passwords.length !== 1 || logins.length !== 1) return null
    const user = logins[0], pass = passwords[0]
    if (user.disabled || user.readOnly || pass.disabled || pass.readOnly || user.form !== pass.form) return null
    const form = pass.form
    if (!form) return {user, pass, target: null}
    const dest = new URL(form.getAttribute('action') || original, document.baseURI)
    if (dest.origin !== location.origin || dest.username || dest.password || dest.hash ||
      /(?:register|signup|reset|forgot|recovery|checkout|payment|purchase|change.password)/i.test(dest.pathname)) return null
    const buttons = [...form.elements].filter(e => ['submit','image'].includes(e.type))
    const button = buttons[0]
    const explicit = buttons.length === 1 && button.type === 'submit' && !button.disabled && visible(button) &&
      !button.matches('[formaction],[formmethod],[formtarget],[formenctype],[formnovalidate]') &&
      /^(?:登录|登\s*录|登入|登陸|登錄|log[ -]?in|sign[ -]?in)$/i.test((button.tagName === 'BUTTON' ? button.innerText : button.getAttribute('value') || '').trim())
    const loginEndpoint = /\/(?:log-?in|sign-?in|sessions?)(?:\.(?:php|html?))?\/?$/i.test(dest.pathname) ||
      (dest.search === '?p=login' && /\/(?:client|index|login)\.php$/i.test(dest.pathname))
    const valid = explicit && loginEndpoint && !/%|delete|remove|purchase|confirm|transfer|checkout|logout|reset/i.test(dest.pathname) &&
      form.getAttribute('method')?.toLowerCase() === 'post' &&
      (!dest.search || dest.search === '?p=login') &&
      !form.hasAttribute('onsubmit') && !form.hasAttribute('novalidate') &&
      (!form.getAttribute('target') || form.getAttribute('target') === '_self') &&
      (!form.getAttribute('enctype') || form.getAttribute('enctype') === 'application/x-www-form-urlencoded') &&
      !document.querySelector('base[target]') && form.contains(user) && form.contains(pass) &&
      /^[a-z][a-z0-9_.-]{0,63}$/i.test(user.name) && /^[a-z][a-z0-9_.-]{0,63}$/i.test(pass.name) && user.name !== pass.name &&
      [...form.elements].every(e => e === user || e === pass || e === button ||
        (e.type === 'hidden' && /^(?:_?csrf(?:[_-]?token)?|authenticity_token|_token|nonce|__RequestVerificationToken)$/i.test(e.name) &&
          e.name !== user.name && e.name !== pass.name && form.contains(e)))
    return { user, pass, form, button, target: valid ? dest.href : null }
  }
  const initial = find()
  return {
    describe() {
      const next = find()
      if ((!initial && !!next) || (initial && (!next || ['user','pass','form','button','target'].some(k => initial[k] !== next[k])))) throw new Error()
      return { canSave: !!next, target: next?.target || null, origin: location.origin }
    },
    submit(user, pass) {
      if (!initial || !this.describe().target) return false
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set
      if ((initial.user.maxLength >= 0 && user.length > initial.user.maxLength) ||
          (initial.pass.maxLength >= 0 && pass.length > initial.pass.maxLength)) return false
      try {
        set.call(initial.user, user)
        set.call(initial.pass, pass)
        if (!initial.user.validity.valid || !initial.pass.validity.valid || !this.describe().target) return false
        HTMLFormElement.prototype.submit.call(initial.form)
        return true
      } finally {
        set.call(initial.user, '')
        set.call(initial.pass, '')
      }
    }
  }
})()`

type Description = { origin: string; canSave: boolean; target: string | null }
export class LoginPage {
  private constructor(private page: Page, private cdp: CDPSession, private id: string) {}

  static async inspect(page: Page, live: () => boolean) {
    const cdp = await page.context().newCDPSession(page)
    try {
      const { frameTree } = await cdp.send('Page.getFrameTree')
      const { executionContextId } = await cdp.send('Page.createIsolatedWorld', {
        frameId: frameTree.frame.id, worldName: 'ghosyn-private-login',
      })
      const value = await cdp.send('Runtime.evaluate', { contextId: executionContextId, expression: snapshot })
      if (value.exceptionDetails || !value.result.objectId || !live()) throw new Error()
      return new LoginPage(page, cdp, value.result.objectId)
    } catch { await cdp.detach().catch(() => {}); throw new Error() }
  }

  async describe(origin: string) {
    const reply = await this.cdp.send('Runtime.callFunctionOn', {
      objectId: this.id, functionDeclaration: 'function(){return this.describe()}', returnByValue: true,
    })
    const d = reply.result.value as Description | undefined
    if (reply.exceptionDetails || !d || d.origin !== origin ||
      (d.target && new URL(d.target).origin !== origin)) throw new Error()
    return d
  }

  async submit(pair: LoginPair, origin: string, url: string, live: () => boolean, guard: () => void) {
    const page = this.page, cdp = this.cdp
    if (!live() || (await this.describe(origin)).target !== url || !live()) throw new Error()
    guard()
    // Chromium, not a second HTTP client, sends the one native form POST through the site's
    // existing relay. Gate redirects at the response stage, before Chromium can replay a body.
    let sent = false
    let blocked = false
    const end = Promise.withResolvers<boolean>()
    const filter = async (route: Route) => {
      const req = route.request()
      if (!sent && live() && req.isNavigationRequest() && req.frame() === page.mainFrame()
        && req.method() === 'POST' && req.url() === url && !req.redirectedFrom()
        && req.headers()['content-type']?.split(';')[0] === 'application/x-www-form-urlencoded') {
        sent = true
        await route.continue().catch(() => end.resolve(false))
      } else await route.abort('blockedbyclient').catch(() => {})
    }
    const stop = () => end.resolve(false)
    const arrived = () => end.resolve(sent && !blocked && new URL(page.url()).origin === origin)
    const timeout = setTimeout(stop, 12_000)
    page.once('close', stop)
    page.once('domcontentloaded', arrived)
    try {
      await page.route('**/*', filter)
      cdp.on('Fetch.requestPaused', evt => {
        const code = evt.responseStatusCode
        const locations = evt.responseHeaders?.filter(h => h.name.toLowerCase() === 'location') ?? []
        let safe = sent && !!code && code >= 200 && code < 300
        if (code && [301,302,303].includes(code) && locations.length === 1) {
          try {
            const next = new URL(locations[0]!.value, evt.request.url)
            safe = next.origin === origin && !next.username && !next.password
          } catch { safe = false }
        }
        const requestId = evt.requestId
        if (!safe) {
          blocked = true
          void cdp.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }).finally(stop).catch(stop)
        } else void cdp.send('Fetch.continueRequest', { requestId }).catch(stop)
      })
      await cdp.send('Fetch.enable', { patterns: [{ resourceType: 'Document', requestStage: 'Response' }] })
      if (!live()) throw new Error()
      const invoked = await cdp.send('Runtime.callFunctionOn', {
        objectId: this.id, functionDeclaration: 'function(u,p){return this.submit(u,p)}',
        arguments: [{ value: pair.username }, { value: pair.password }], returnByValue: true,
      })
      if (invoked.exceptionDetails || invoked.result.value !== true || !await end.promise) throw new Error()
    } catch {
      // Do not release the response guard with an unresolved POST in flight.
      if (sent) await page.context().close().catch(() => {})
      throw new Error()
    } finally {
      clearTimeout(timeout)
      page.off('close', stop)
      page.off('domcontentloaded', arrived)
      await page.unroute('**/*', filter).catch(() => {})
      await cdp.send('Fetch.disable').catch(() => {})
    }
  }

  close() { void this.cdp.detach().catch(() => {}) }
}
