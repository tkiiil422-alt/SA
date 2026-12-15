import { useCallback, useEffect, useRef, useState } from 'react'
import { get, HttpError, post } from '../api'
import { Icon } from '../icons'
import { getApiBaseUrl, getAuthToken } from '../platform'
import { BrowserRemote } from './BrowserRemote'
import { BrowserLoginVault } from './BrowserLoginVault'
import { BrowserFormPanel } from './BrowserFormPanel'
import { BrowserDownloads } from './BrowserDownloads'
import { BrowserTeachDrawer, type RecordedStepView } from './BrowserTeachDrawer'
import './BrowserHandoff.css'

type Status = 'disabled' | 'idle' | 'starting' | 'active' | 'human' | 'busy' | 'closed'
type Snapshot = {
  state: Status; origin?: string; runId?: string; reason?: 'verification' | 'manual'
  draftReady?: boolean; headless?: boolean; remoteEnabled?: boolean; vncEnabled?: boolean; allowHttp?: boolean
}
type Control = 'open' | 'takeover' | 'resume' | 'stop'
const labels = {
  disabled: '', idle: '专用浏览器', starting: '浏览器启动中', active: '助手可操作',
  human: '由你操作', busy: '浏览器正由其他会话使用', closed: '浏览器已关闭',
}

function siteName(raw?: string) {
  try {
    const url = new URL(raw ?? '')
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.host : ''
  } catch { return '' }
}

// Mount with key={sessionId}: no form contents, previous run id, or delayed reply crosses chats.
export function BrowserHandoff({ sessionId, running, lastMessage }: {
  sessionId: string; running: boolean; lastMessage: number
}) {
  const [view, setView] = useState<Snapshot>()
  const [pending, setPending] = useState<Control>()
  const [viewing, setViewing] = useState(false)
  const [vaultOpen, setVaultOpen] = useState(false)
  const [profileId, setProfileId] = useState('default')
  const [teachOpen, setTeachOpen] = useState(false)
  const [teachTab, setTeachTab] = useState<'profiles' | 'recordings'>('recordings')
  const [draftRecording, setDraftRecording] = useState<{ steps: RecordedStepView[]; startUrl?: string } | null>(null)
  const [problem, setProblem] = useState('')
  const [entered, setEntered] = useState(false)
  const [address, setAddress] = useState('')
  const [invalid, setInvalid] = useState(false)
  const [returned, setReturned] = useState<{ runId?: string; state: Status }>()
  const req = useRef<{ controller: AbortController; action?: Control }>()
  const disabled = useRef(false)
  const reads = useRef(0)

  const request = useCallback(async (action?: Control, params?: { runId?: string; url?: string; force?: boolean }) => {
    // Commands may supersede a status fetch, but not another command.
    if (req.current?.action || disabled.current) return
    req.current?.controller.abort()
    if (getAuthToken() || getApiBaseUrl()) {
      disabled.current = true
      setView({ state: 'disabled' })
      return
    }
    const controller = new AbortController()
    req.current = { controller, action }
    const { signal } = controller
    if (action) {
      setReturned(undefined)
      setPending(action)
      setProblem('')
      reads.current = 0
    }
    try {
      const profileExtra = action === 'open' && profileId && profileId !== 'default' ? { profileId } : {}
      const result = action
        ? await post<Snapshot>('api/browser/control', { sessionId, action, ...profileExtra, ...params }, { signal, timeoutMs: 45000 })
        : await get<Snapshot>('api/browser/session?sessionId=' + encodeURIComponent(sessionId) + (profileId && profileId !== 'default' ? '&profileId=' + encodeURIComponent(profileId) : ''), { signal, timeoutMs: 9000 })
      if (signal.aborted) return
      if (!result || typeof result.state !== 'string' || !Object.prototype.hasOwnProperty.call(labels, result.state)
        || (['human', 'active'].includes(result.state) && (typeof result.runId !== 'string' || !result.runId))) throw new Error()
      disabled.current = result.state === 'disabled'
      if (action === 'resume') setReturned({ runId: result.runId, state: result.state })
      setView({ state: result.state, origin: siteName(result.origin), runId: result.runId, reason: result.reason,
        draftReady: result.draftReady === true, headless: result.headless === true, remoteEnabled: result.remoteEnabled === true,
        vncEnabled: result.vncEnabled === true, allowHttp: result.allowHttp === true })
      setProblem('')
      if (!['idle', 'closed'].includes(result.state)) {
        setEntered(false)
        setAddress('')
        setInvalid(false)
      }
    } catch (error) {
      if (signal.aborted) return
      // Do not echo URLs, page text or raw server errors into the chat.
      if (!action && error instanceof HttpError && [403, 404].includes(error.status)) {
        disabled.current = true
        setView({ state: 'disabled' })
        return
      }
      const status = error instanceof HttpError ? error.status : 0
      setProblem(!action ? '无法确认浏览器状态。'
        : status === 403 || status === 400 ? '操作未获许可，请检查站点和会话权限。'
        : status === 409 ? '浏览器状态已变化，请刷新后再操作。'
        : '未确认操作结果，请先刷新状态，避免重复操作。')
    } finally {
      if (req.current?.controller === controller) {
        req.current = undefined
        if (action) setPending(undefined)
      }
    }
  }, [sessionId, profileId])

  useEffect(() => () => { req.current?.controller.abort(); req.current = undefined }, [])
  useEffect(() => {
    setReturned(undefined)
    const refresh = () => {
      if (!document.hidden) { reads.current = 0; void request() }
    }
    refresh()
    document.addEventListener('visibilitychange', refresh)
    return () => document.removeEventListener('visibilitychange', refresh)
  }, [request, lastMessage, running])

  useEffect(() => {
    if (!view || pending || problem || view.state === 'disabled' || document.hidden) return
    const idle = view.state === 'idle' || view.state === 'closed'
    if (idle && !running) return
    const timer = setTimeout(() => {
      if (document.hidden || req.current) return
      if (++reads.current > 330) { setProblem('已暂停自动刷新，请重新确认浏览器状态。'); return }
      void request()
    }, view.state === 'human' || view.state === 'busy' ? 8000 : 3000)
    return () => clearTimeout(timer)
  }, [view, pending, problem, request, running])

  if ((!view && !problem) || view?.state === 'disabled') return null
  if (problem) return <div className="dir-browser" role="alert">
    <span>{problem}</span>
    <button type="button" className="ghost small" onClick={() => { reads.current = 0; void request() }}>刷新浏览器状态</button>
  </div>
  if (!view) return null
  const { runId, state } = view
  const idle = state === 'idle' || state === 'closed'
  const human = state === 'human'
  const justReturned = returned?.runId === runId && returned?.state === state
  const open = () => {
    try {
      const raw = address.trim()
      const url = new URL(raw)
      const queryAt = raw.search(/[?#]/)
      const protocolOk = url.protocol === 'https:' || (view.allowHttp === true && url.protocol === 'http:')
      if (!protocolOk || url.username || url.password || /[\s\\]/.test(raw)
        || (queryAt !== -1 && raw.slice(queryAt) !== '?p=login')) throw new Error()
      void request('open', { url: url.origin + url.pathname + url.search })
    } catch { setInvalid(true) }
  }
  return <section className="dir-browser" data-state={state} aria-label="浏览器控制" aria-busy={!!pending}>
    <div className="dir-browser__lead" role="status">
      <Icon name="director" size={16} />
      <b>{human && view.reason === 'verification' ? '需要你验证' : labels[state]}</b>
      {view.origin && !idle && state !== 'busy' && <span>{view.origin}</span>}
    </div>
    {idle && !entered && <button type="button" className="ghost small" onClick={() => setEntered(true)}>打开网站</button>}
    <button
      type="button"
      className="ghost small"
      disabled={!!pending}
      onClick={() => { setTeachTab(profileId !== 'default' ? 'profiles' : 'recordings'); setTeachOpen(true) }}
    >
      {profileId !== 'default' ? `档案:${profileId} / 示教` : '多档案 / 示教'}
    </button>
    {idle && entered && <form onSubmit={e => { e.preventDefault(); open() }} noValidate>
      <input type="url" aria-label="网站地址" inputMode="url" placeholder={view.allowHttp ? 'https:// 或 http://…' : 'https://…'} autoComplete="off" spellCheck={false}
        aria-invalid={invalid} disabled={!!pending} value={address}
        onChange={e => { setAddress(e.target.value); setInvalid(false) }} />
      <button className="primary small" disabled={!address.trim() || !!pending}>{pending ? '打开中…' : '打开'}</button>
      <button type="button" className="ghost small" disabled={!!pending}
        onClick={() => { setAddress(''); setInvalid(false); setEntered(false) }}>取消</button>
      {invalid && <p role="alert">请输入允许的 {view.allowHttp ? 'HTTP/HTTPS' : 'HTTPS'} 网址，不含账号或片段。参数仅支持 ?p=login。</p>}
    </form>}
    {state === 'active' && view.draftReady && runId &&
      <BrowserFormPanel sessionId={sessionId} runId={runId} refresh={() => void request()} />}
    {human && runId && view.origin && !pending && !viewing && <BrowserLoginVault key={'vault:' + runId + ':' + view.origin}
      sessionId={sessionId} runId={runId} host={view.origin} suspended={viewing} onOpen={setVaultOpen} />}
    {human && (view.remoteEnabled || view.vncEnabled) && runId && <BrowserRemote key={runId} sessionId={sessionId} runId={runId}
      vncEnabled={view.vncEnabled === true} remoteEnabled={view.remoteEnabled === true}
      disabled={!!pending || vaultOpen} onViewing={setViewing}
      onRecordingFinished={(steps, startUrl) => {
        setDraftRecording({ steps, startUrl })
        setTeachTab('recordings')
        setTeachOpen(true)
      }} />}
    {(state === 'active' || human) && <button type="button" className="primary small" disabled={!!pending || viewing || vaultOpen}
      onClick={() => void request(human ? 'resume' : 'takeover', human ? { runId } : { runId, force: true })}>
      {pending === 'resume' ? '交还中…' : pending === 'takeover' ? '接管中…' : human ? '交还助手' : '我来接管'}
    </button>}
    {(state === 'active' || human || state === 'starting') && runId &&
      <button type="button" className="ghost small danger" disabled={!!pending}
        onClick={() => void request('stop', { runId })}>停止浏览器</button>}
    <BrowserDownloads sessionId={sessionId} runId={state === 'active' ? runId : undefined} />
    {human && <p role="status">{justReturned && '页面仍需验证。'}
      {view.headless || view.vncEnabled ? '请在网页中接管，点「打开远程画面」完成' : view.remoteEnabled ? '可打开远程画面，或在运行 Ghosyn 的电脑上完成' : '到运行 Ghosyn 的电脑，在专用窗口完成'}
      {view.reason === 'verification' ? '验证' : '操作'}。接管时助手不读页面。点「交还助手」后，再告诉助手继续。</p>}
    {state === 'active' && justReturned && <p role="status">已交还。请在对话里告诉助手继续。</p>}
    {teachOpen && (
      <BrowserTeachDrawer
        sessionId={sessionId}
        selectedProfileId={profileId}
        onSelectProfile={next => { setProfileId(next); reads.current = 0 }}
        initialSteps={draftRecording?.steps}
        initialStartUrl={draftRecording?.startUrl}
        initialTab={teachTab}
        onClose={() => { setTeachOpen(false); setDraftRecording(null) }}
      />
    )}
  </section>
}
