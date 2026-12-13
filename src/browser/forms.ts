import { randomUUID } from 'node:crypto'
import type { JSHandle, Page } from 'playwright-core'
import { z } from 'zod'
import { bounded, protectedScreen } from './profile.ts'

// Fixed browser code. Bind the preview to the original document, form, controls and
// structure, not selectors from the model. Do not return current values or HTML.
const inventory = String.raw`(() => {
  const page = location.href
  const form = document.forms[0]
  if (!form || document.forms.length !== 1 || ${protectedScreen}) return null
  const validLabel = /^(?:标题|主题|主题名称|内容|正文|留言|留言内容|意见|反馈|反馈内容|摘要|备注|详情|描述|说明|问题描述|工单标题|工单描述|需求描述|title|subject|message|comments?|notes?|description|summary|feedback|details?|body|topic|content)$/i
  const validName = /^(?:title|subject|message|comments?|notes?|description|summary|feedback|details?|body|topic|content|remarks?)$/i
  const original = form.outerHTML
  const nodes = Array.from(form.elements)
  const visible = e => e.getClientRects().length && getComputedStyle(e).visibility === 'visible' && getComputedStyle(e).opacity !== '0' && !e.closest('[hidden],[inert],[aria-hidden=true]')
  const collect = () => {
    if (location.href !== page || document.forms.length !== 1 || document.forms[0] !== form ||
        !form.isConnected || !visible(form) || form.method !== 'post' || (form.target && form.target !== '_self') ||
        form.outerHTML !== original || original.length > 24000 || !nodes.length || nodes.length > 7 ||
        form.elements.length !== nodes.length || nodes.some((node,i) => form.elements[i] !== node) ||
        document.querySelector('iframe,[contenteditable],input[type=password],[autocomplete^=cc-],[autocomplete=one-time-code]') ||
        /(?:登录|注册|支付|付款|下单|转账|交易|签约|授权|银行卡|密码|验证码|身份|checkout|billing|login|passcode|password|credit card|payment|purchase|captcha|one.time code)/i.test(document.body.innerText)) return null
    const dest = new URL(form.action)
    if (dest.origin !== location.origin || dest.username || dest.password || dest.search || dest.hash ||
        !/^\/[a-z0-9_/-]{0,128}$/i.test(dest.pathname) ||
        /login|sign|pass|verify|account|secret|reset|security|bank|trade|credential|payment|order|pay|card|auth|token|approve|delete|checkout|transfer/i.test(dest.pathname)) return null
    const fields = []
    for (const e of nodes) {
      if (!form.contains(e) || e.hasAttribute('formaction') || e.hasAttribute('formtarget') || !visible(e) || e.matches(':disabled')) return null
      if (e instanceof HTMLButtonElement && e.type === 'submit') continue
      if (!(e instanceof HTMLTextAreaElement || (e instanceof HTMLInputElement && e.type === 'text')) ||
          !validName.test(e.name) || e.readOnly || e.value !== '' || e.hasAttribute('list') ||
          (e.autocomplete && e.autocomplete !== 'off') || e.labels?.length !== 1 || !visible(e.labels[0])) return null
      const label = e.labels[0].textContent.trim().replace(/[：:* ]+$/, '')
      if (!validLabel.test(label) || fields.some(f => f.label === label || f.name === e.name)) return null
      fields.push({ label, name: e.name, max: e.maxLength < 0 ? 500 : Math.min(500,e.maxLength), node: e })
    }
    if (!fields.length || fields.length > 6) return null
    return { path: dest.pathname, fields }
  }
  const selected = collect()
  if (!selected) return null
  const view = { path: selected.path, fields: selected.fields.map(({label,max}) => ({label,max})) }
  return { view, check(values) {
    const now = collect()
    if (!now || ${protectedScreen} || now.path !== selected.path || now.fields.length !== selected.fields.length ||
      now.fields.some((f,i) => f.node !== selected.fields[i].node || f.label !== selected.fields[i].label || f.max !== selected.fields[i].max)) return false
    if (!values) return true
    if (values.length !== now.fields.length || values.some((s,i) => typeof s !== 'string' || !s || s.length > now.fields[i].max)) return false
    // No focus, clicks, keyboard events or synthetic submit. Ordinary native text fields only.
    now.fields.forEach(({node}, i) => {
      const proto = node instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
      Object.getOwnPropertyDescriptor(proto,'value').set.call(node, values[i])
    })
    return now.fields.every(({node},i) => node.value === values[i])
  } }
})()`

const unsafe = /[<>\x00-\x1f\x7f\u200b-\u200f\u202a-\u202e\u2066-\u2069]|(?:\d[ -]?){5,}|[A-Za-z0-9_-]{25,}|@|https?:|javascript:|bearer|api[_-]?key|secret|password|token|cookie|验证码|密码|密钥|银行卡|身份证|助记词|短信码|支付|付款|交易|转账|签约/i
export const draftInput = z.object({ values: z.array(z.object({
  ref: z.string().uuid(), text: z.string().trim().min(1).max(500).refine(s => !unsafe.test(s)),
}).strict()).min(1).max(6) }).strict()
type Entry = { label: string; max: number; ref: string }
type View = { path: string; fields: Omit<Entry, 'ref'>[] }
type Snapshot = { view: View; check: (values?: string[]) => boolean }
type Pending = { id: string; fields: { label: string; text: string }[]; expires: number }

export class BrowserForms {
  private state?: { handle: JSHandle<Snapshot | null>; url: string; fields: Entry[]; path: string; pending?: Pending }
  get ready() {
    if (this.state?.pending && this.state.pending.expires <= Date.now()) this.clear()
    return !!this.state?.pending
  }

  clear() {
    const old = this.state
    this.state = undefined
    if (old) void old.handle.dispose().catch(() => {})
  }

  async inspect(page: Page, live: () => boolean) {
    this.clear()
    const url = page.url()
    const handle = await bounded(page.evaluateHandle<Snapshot | null>(inventory))
    try {
      const view = await bounded(handle.evaluate(s => s?.view))
      if (!view || !live() || page.url() !== url) return []
      const fields = view.fields.map(f => ({ ...f, ref: randomUUID() }))
      this.state = { handle, url, fields, path: view.path }
      return fields
    } finally { if (this.state?.handle !== handle) void handle.dispose().catch(() => {}) }
  }

  async stage(page: Page, input: unknown, live: () => boolean, redact: (s: string) => string) {
    const { values } = draftInput.parse(input)
    const s = this.state
    if (!s || s.pending || s.url !== page.url() || s.fields.length !== values.length) throw new Error()
    const fields = s.fields.map(({ label, max, ref }) => {
      const text = values.find(v => v.ref === ref)?.text
      if (!text || text.length > max || redact(text) !== text) throw new Error()
      return { label, text }
    })
    if (!await bounded(s.handle.evaluate(x => !!x?.check())) || !live() || s !== this.state || s.url !== page.url()) throw new Error()
    s.pending = { id: randomUUID(), fields, expires: Date.now() + 120_000 }
  }

  async preview(page: Page, live: () => boolean) {
    const s = this.state
    const pending = s?.pending
    if (!s || !pending || s.url !== page.url() || pending.expires <= Date.now() ||
      !await bounded(s.handle.evaluate(x => !!x?.check())) || !live() || s !== this.state || s.url !== page.url()) throw new Error()
    return { draftId: pending.id, origin: new URL(s.url).origin, path: s.path, fields: pending.fields, expires: pending.expires }
  }

  async apply(page: Page, id: string, live: () => boolean) {
    const s = this.state
    const pending = s?.pending
    if (!s || !pending || pending.id !== id || s.url !== page.url() || !live() || pending.expires <= Date.now()) throw new Error()
    // Consume before mutating. The caller hands control over even if the browser response is lost.
    delete s.pending
    return await bounded(s.handle.evaluate((x, values) => !!x?.check(values), pending.fields.map(f => f.text)))
  }
}

