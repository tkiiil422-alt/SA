import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Icon } from '../icons'
import { getApiBaseUrl, getAuthToken } from '../platform'
import './BrowserLoginVault.css'

type Props = { sessionId: string; runId: string; host?: string; suspended?: boolean; onOpen: (value: boolean) => void }
type Status = { origin: string; saved: boolean; canSave: boolean; canSubmit: boolean }
type Command = 'save' | 'save_login' | 'login' | 'forget'

// In-memory suppression only. A remount, a poll or returning from remote view
// must not bring back a prompt that the owner already dismissed.
const prompted = new Set<string>()
function markPrompted(runId: string) {
  prompted.add(runId)
  if (prompted.size > 100) prompted.delete(prompted.values().next().value!)
}

function secure() {
  return window.top === window.self && !getApiBaseUrl() && !getAuthToken() && (location.protocol === 'https:' ||
    (location.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname)))
}

// Keep credentials out of the chat API, URL, redirects, storage and error messages.
async function request(body: object, signal: AbortSignal) {
  if (!secure() || document.hidden) throw new Error()
  const r = await fetch('api/browser/login', {
    method: 'POST', mode: 'same-origin', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
    headers: { 'content-type': 'application/json', 'x-sa-request': '1' },
    body: JSON.stringify(body), signal,
  })
  if (r.status === 401) window.dispatchEvent(new Event('sa-401'))
  if (!r.ok || signal.aborted) throw new Error()
  const result = await r.json()
  const site = new URL(result.origin)
  if (site.protocol !== 'https:' || site.port || site.origin !== result.origin || typeof result.saved !== 'boolean' ||
    typeof result.canSave !== 'boolean' || typeof result.canSubmit !== 'boolean' ||
    typeof result.token !== 'string' || !result.token || signal.aborted) throw new Error()
  return result
}

const masked = { type: 'password', autoComplete: 'off', autoCapitalize: 'none', spellCheck: false,
  autoCorrect: 'off', 'data-lpignore': 'true', 'data-1p-ignore': 'true' }

// This is NOT the console sign-in. Never relay the browser's own saved
// Ghosyn credentials to the target site when autofill is detectable.
function autofilled(field: HTMLInputElement | null) {
  return !!field && typeof CSS !== 'undefined' && [':autofill', ':-webkit-autofill'].some(selector =>
    CSS.supports?.('selector(' + selector + ')') && field.matches(selector))
}

export function BrowserLoginVault({ sessionId, runId, host, suspended, onOpen }: Props) {
  const dialog = useRef<HTMLDialogElement>(null)
  const account = useRef<HTMLInputElement>(null)
  const secret = useRef<HTMLInputElement>(null)
  const token = useRef('')
  const flight = useRef<AbortController>()
  const [site, setSite] = useState<Status>()
  const [step, setStep] = useState<'saved' | 'edit' | 'forget'>('edit')
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [problem, setProblem] = useState('')
  const title = useId()

  const wipe = () => {
    if (account.current) account.current.value = ''
    if (secret.current) secret.current.value = ''
  }
  const close = useCallback(() => {
    wipe()
    flight.current?.abort()
    flight.current = undefined
    token.current = ''
    dialog.current?.close?.()
    onOpen(false)
    setSite(undefined)
    setBusy(false)
    setProblem('')
    setNotice('')
  }, [onOpen])

  const check = useCallback(async (automatic: boolean) => {
    if (flight.current || token.current || document.hidden || (automatic && prompted.has(runId))) return
    if (!secure()) {
      if (!automatic) setProblem('请在已登录的 HTTPS 网页控制台或主机 localhost 操作。')
      return
    }
    const ctrl = new AbortController()
    flight.current = ctrl
    if (!automatic) { markPrompted(runId); setBusy(true); setProblem(''); setNotice('') }
    const timer = setTimeout(() => ctrl.abort(), 9000)
    try {
      const result = await request({ action: 'status', sessionId, runId }, ctrl.signal)
      if (flight.current !== ctrl || document.hidden || (automatic && !result.canSave)) return
      if (!host || result.origin !== 'https://' + host) throw new Error()
      markPrompted(runId)
      const { origin, saved, canSave, canSubmit } = result
      token.current = result.token
      setStep(saved ? 'saved' : 'edit')
      setSite({ origin, saved, canSave, canSubmit })
      onOpen(true)
    } catch {
      if (flight.current === ctrl && !automatic) setProblem('无法核对登录页，请结束遥控，确认当前站点后重新打开。')
    } finally {
      clearTimeout(timer)
      if (flight.current === ctrl) { flight.current = undefined; setBusy(false) }
    }
  }, [sessionId, runId, host, onOpen])

  useLayoutEffect(() => {
    const leave = () => {
      const writing = !!dialog.current && !!flight.current
      close()
      if (writing) setProblem('页面已切到后台，操作结果未确认。请先核对，不要重复提交。')
    }
    const hide = () => { if (document.hidden) leave() }
    window.addEventListener('pagehide', leave)
    window.addEventListener('sa-401', close)
    document.addEventListener('visibilitychange', hide)
    return () => {
      window.removeEventListener('pagehide', leave)
      window.removeEventListener('sa-401', close)
      document.removeEventListener('visibilitychange', hide)
      close()
    }
  }, [sessionId, runId, close])
  useEffect(() => {
    if (!host || suspended || prompted.has(runId)) return
    // Some login forms mount after DOMContentLoaded. Only probe once automatically to avoid lock races with remote view.
    const timer = setTimeout(() => void check(true), 350)
    return () => clearTimeout(timer)
  }, [host, suspended, check, runId])
  useLayoutEffect(() => {
    if (!site || !dialog.current) return
    if (dialog.current.showModal) dialog.current.showModal()
    else dialog.current.setAttribute('open', '')
    dialog.current.querySelector('h2')?.focus()
    const timer = setTimeout(() => {
      if (!flight.current) { close(); setProblem('登录确认已过期，请重新打开保险箱。') }
    }, 120000)
    return () => clearTimeout(timer)
  }, [site, close])

  const decide = async (action: Command) => {
    if (flight.current || !site || !token.current) return
    const submit = action === 'login' || action === 'save_login'
    const save = action === 'save' || action === 'save_login'
    if ((submit && !site.canSubmit) || (save && !site.canSave) || (!save && !site.saved)) return
    const args = { action, sessionId, runId, token: token.current }
    let body: object = args
    if (save) {
      if (autofilled(account.current) || autofilled(secret.current)) {
        wipe()
        setProblem('为防止误用控制台密码，已清除浏览器自动填入的内容。请核对站点后手动输入。')
        return
      }
      const username = account.current?.value.trim() ?? ''
      const password = secret.current?.value ?? ''
      wipe()
      const card = (s: string) => /^\d{13,19}$/.test(s.replace(/[\s-]/g, ''))
      if (!username || !password.trim() || username.length > 254 || password.length > 512 ||
        /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(username + password) || /^\d{3,8}$/.test(password.replace(/[\s-]/g, '')) ||
        card(username) || card(password)) {
        setProblem('请重新填写账号和密码。不要输入验证码、PIN 或支付信息。')
        return
      }
      body = { ...args, username, password }
    }
    token.current = ''
    const ctrl = new AbortController()
    flight.current = ctrl
    setBusy(true)
    setProblem('')
    const timer = setTimeout(() => ctrl.abort(), 30000)
    try {
      const result = await request(body, ctrl.signal)
      if (flight.current !== ctrl) return
      if (result.origin !== site.origin || result.saved !== (action !== 'forget') ||
        (submit && (result.submitted !== true || result.human !== true))) throw new Error()
      close()
      setNotice(submit ? '已尝试提交。请核对网页上的登录结果，需要验证时请亲自完成。不要重复提交。'
        : save ? '已保存登录凭据，未提交。' : '已忘记此站点的登录凭据。')
    } catch {
      if (flight.current !== ctrl) return
      close()
      setProblem('操作结果未确认。请先核对当前网页和保险箱，再决定是否重试，不要重复提交。')
    } finally { clearTimeout(timer) }
  }

  return <>
    <button type="button" className="ghost small" disabled={busy || !!site} onClick={() => void check(false)}>登录保险箱</button>
    {!site && notice && <p role="status">{notice}</p>}
    {!site && problem && <p role="alert">{problem}</p>}
    {site && createPortal(<dialog ref={dialog} className="br-login" aria-labelledby={title} aria-busy={busy}
      onCancel={e => { e.preventDefault(); if (!busy) close() }} onKeyDown={e => e.stopPropagation()}
      onPaste={e => e.stopPropagation()} onCopy={e => e.preventDefault()} onCut={e => e.preventDefault()}>
      <h2 id={title} tabIndex={-1}><Icon name="secrets" size={21} />网站登录</h2>
      <b className="br-login__site" dir="ltr">{site.origin}</b>
      {step === 'forget' ? <p>确定忘记此站点的登录凭据？这不会清除专用浏览器的登录状态。</p>
        : step === 'saved' ? <p>本机保险箱已有一组凭据。账号和密码不会回显。</p>
        : site.canSave ? <>
          <p>{site.saved ? '保存会替换此站点原有的凭据。' : '核对上方站点后再输入。'}凭据保存在 Ghosyn 主机，不发到对话或微信。</p>
          <label>登录账号<input {...masked} ref={account} maxLength={254} disabled={busy} /></label>
          <label>登录密码<input {...masked} ref={secret} maxLength={512} disabled={busy} /></label>
          <p>不要填写验证码或支付信息。</p>
        </> : <p>没有可用的普通登录表单。请在专用浏览器中操作。</p>}
      {step !== 'forget' && site.canSave && <p>{site.canSubmit
        ? '点登录将向该站点提交一次。后续验证由你完成。' : '暂不支持提交此表单，请在网页中手动登录。'}</p>}
      {problem && <p role="alert">{problem}</p>}
      <footer>
        <button type="button" className="ghost small" disabled={busy} onClick={close}>取消</button>
        {step === 'forget'
          ? <button type="button" className="ghost small danger" disabled={busy} onClick={() => void decide('forget')}>确认忘记</button>
          : step === 'saved' ? <>
            <button type="button" className="ghost small danger" disabled={busy} onClick={() => setStep('forget')}>忘记凭据</button>
            {site.canSave && <button type="button" className="ghost small" disabled={busy} onClick={() => setStep('edit')}>更换账号</button>}
            {site.canSave && site.canSubmit && <button type="button" className="primary small" disabled={busy}
              onClick={() => void decide('login')}>使用已保存凭据登录</button>}
          </> : site.canSave && <>
            <button type="button" className={site.canSubmit ? 'ghost small' : 'primary small'} disabled={busy}
              onClick={() => void decide('save')}>只保存</button>
            {site.canSubmit && <button type="button" className="primary small" disabled={busy}
              onClick={() => void decide('save_login')}>保存并登录</button>}
          </>}
      </footer>
      {busy && <p role="status">正在处理，请不要重复操作…</p>}
    </dialog>, document.body)}
  </>
}
