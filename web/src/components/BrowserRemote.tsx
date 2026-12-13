import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { getApiBaseUrl, getAuthToken } from '../platform'
import './BrowserRemote.css'

type Props = { sessionId: string; runId: string; disabled: boolean; onViewing: (open: boolean) => void }
type Action = 'start' | 'end' | 'frame' | 'tap' | 'scroll' | 'type' | 'key'
type Frame = { frameId: string; width: number; height: number; origin: string; canType: boolean; url: string }
type Client = {
  token?: string; current?: string; image?: string; flight?: AbortController
  timer?: ReturnType<typeof setTimeout>; expires?: ReturnType<typeof setTimeout>
}

function secure() {
  return !getApiBaseUrl() && !getAuthToken() && (location.protocol === 'https:' ||
    (location.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname)))
}

// No stream URL, credentials, frame data or text in chat, local storage or query strings.
async function remote(body: object, signal?: AbortSignal, keepalive = false) {
  if (!secure()) throw new Error()
  const r = await fetch('api/browser/remote', {
    method: 'POST', mode: 'same-origin', credentials: 'same-origin', redirect: 'error', cache: 'no-store',
    headers: { 'content-type': 'application/json', 'x-sa-request': '1' },
    signal, keepalive, body: JSON.stringify(body),
  })
  if (r.status === 401) window.dispatchEvent(new Event('sa-401'))
  if (!r.ok) throw new Error()
  return r.json()
}

export function BrowserRemote({ sessionId, runId, disabled, onViewing }: Props) {
  const client = useRef<Client>()
  const dialog = useRef<HTMLDialogElement>(null)
  const field = useRef<HTMLInputElement>(null)
  const pressed = useRef<string>()
  const [show, setShow] = useState(false)
  const [zoom, setZoom] = useState(false)
  const [frame, setFrame] = useState<Frame>()
  const [loaded, setLoaded] = useState('')
  const [busy, setBusy] = useState(false)
  const [warning, setWarning] = useState('')
  const [notice, setNotice] = useState('')

  const close = useCallback((reason = '') => {
    const c = client.current
    if (!c) return
    client.current = undefined
    clearTimeout(c.timer)
    clearTimeout(c.expires)
    c.flight?.abort()
    if (field.current) field.current.value = ''
    if (c.image) URL.revokeObjectURL(c.image)
    if (c.token) void remote({ sessionId, runId, token: c.token, action: 'end' }, undefined, true).catch(() => {})
    dialog.current?.close?.()
    setFrame(undefined)
    setLoaded('')
    setShow(false)
    setBusy(false)
    setZoom(false)
    setWarning(reason)
    setNotice('')
    onViewing(false)
  }, [sessionId, runId, onViewing])

  useEffect(() => {
    const stop = () => close()
    const hide = () => { if (document.hidden) stop() }
    document.addEventListener('visibilitychange', hide)
    window.addEventListener('sa-401', stop)
    window.addEventListener('pagehide', stop)
    return () => {
      document.removeEventListener('visibilitychange', hide)
      window.removeEventListener('sa-401', stop)
      window.removeEventListener('pagehide', stop)
      stop()
    }
  }, [close])
  useEffect(() => {
    if (!show || !dialog.current) return
    if (dialog.current.showModal) dialog.current.showModal()
    else dialog.current.setAttribute('open', '')
  }, [show])

  const send = async (c: Client, action: Action, args: object = {}) => {
    if (client.current !== c || document.hidden) return
    if (c.flight) {
      if (action !== 'frame') setNotice('正在刷新，刚才的操作未发送。')
      return
    }
    const input = action !== 'frame' && action !== 'start'
    clearTimeout(c.timer)
    if (input) { setBusy(true); setNotice('') }
    const ctrl = new AbortController()
    c.flight = ctrl
    const timeout = setTimeout(() => ctrl.abort(), 9500)
    try {
      const data = await remote({ sessionId, runId, action, token: c.token, ...(input ? { frameId: c.current } : {}), ...args }, ctrl.signal)
      if (client.current !== c) return
      if (ctrl.signal.aborted) throw new Error()
      if (action === 'start') c.token = data.token
      if (!c.token || !data.frameId || !data.image || typeof data.image !== 'string' || data.image.length > 2_700_000 ||
        !Number.isInteger(data.width) || !Number.isInteger(data.height) || data.width < 1 || data.height < 1 ||
        data.width * data.height > 10_000_000 || new URL(data.origin).protocol !== 'https:') throw new Error()
      const image = URL.createObjectURL(new Blob([Uint8Array.from(atob(data.image), ch => ch.charCodeAt(0))], { type: 'image/jpeg' }))
      if (c.image) URL.revokeObjectURL(c.image)
      c.image = image
      c.current = data.frameId
      if (data.changed && field.current?.value) {
        field.current.value = ''
        setNotice('网页或输入焦点已变化，待填内容已清空。')
      }
      if (data.stale) setNotice('画面已变化，本次操作没有执行。请核对后重试。')
      setFrame({ frameId: data.frameId, width: data.width, height: data.height,
        origin: new URL(data.origin).host, canType: data.canType === true, url: image })
      c.timer = setTimeout(() => void send(c, 'frame'), 1900)
    } catch {
      if (client.current === c) close(input
        ? '操作结果未知。请重新查看页面，避免重复提交。'
        : '连接已中断或过期。请核对浏览器状态后重新打开。')
    } finally {
      clearTimeout(timeout)
      if (client.current === c) { c.flight = undefined; setBusy(false) }
    }
  }
  const start = () => {
    if (client.current || disabled || document.hidden) return
    if (!secure()) { setWarning('请通过 HTTPS 登录控制台，或在主机使用 localhost。'); return }
    const c: Client = {}
    client.current = c
    c.expires = setTimeout(() => close('本次遥控已满 5 分钟。如需继续，请重新打开。'), 300000)
    setWarning('')
    onViewing(true)
    setShow(true)
    void send(c, 'start')
  }
  const ready = !!frame && loaded === frame.frameId && !busy
  const act = (action: Action, args: object) => {
    const c = client.current
    if (!c || !ready || c.current !== frame?.frameId || c.flight) {
      setNotice('正在刷新，刚才的操作未发送。')
      return
    }
    if (field.current) field.current.value = ''
    void send(c, action, args)
  }

  return <>
    <button type="button" className="ghost small" onClick={start} disabled={disabled || show}>打开远程画面</button>
    {warning && <p role="alert">{warning}</p>}
    {show && createPortal(<dialog ref={dialog} className="br-remote" aria-label="人工操作网页"
      onCancel={e => { e.preventDefault(); close() }} onKeyDown={e => e.stopPropagation()}>
      <div className="br-remote__inner">
        <header><b>{frame?.origin || '正在连接专用浏览器…'}</b>
          <button type="button" className="ghost small" onClick={() => setZoom(v => !v)}>{zoom ? '适应屏幕' : '放大'}</button>
          <button type="button" className="primary small" onClick={() => close()}>结束遥控</button>
        </header>
        <div className="br-remote__screen">
          {frame && <img alt="当前网页画面，点按可操作" draggable={false} src={frame.url}
            style={{ width: zoom ? frame.width + 'px' : '100%' }}
            onLoad={() => setLoaded(frame.frameId)}
            onError={() => close('画面加载失败，请重新打开。')}
            onPointerDown={() => { pressed.current = frame.frameId }}
            onClick={e => {
              if (pressed.current && pressed.current !== frame.frameId) {
                pressed.current = undefined
                setNotice('画面已刷新，未发送点按。')
                return
              }
              pressed.current = undefined
              const rect = e.currentTarget.getBoundingClientRect()
              if (!rect.width || !rect.height) return
              const x = Math.floor((e.clientX - rect.left) * frame.width / rect.width)
              const y = Math.floor((e.clientY - rect.top) * frame.height / rect.height)
              if (x >= 0 && y >= 0 && x < frame.width && y < frame.height) act('tap', { x, y })
            }} />}
        </div>
        {frame && <div className="br-remote__tools">
          <button type="button" className="ghost small" disabled={!ready} onClick={() => act('scroll', { deltaY: -350 })}>向上滚</button>
          <button type="button" className="ghost small" disabled={!ready} onClick={() => act('scroll', { deltaY: 350 })}>向下滚</button>
          {frame.canType && <button type="button" className="ghost small" disabled={!ready} onClick={() => act('key', { key: 'Backspace' })}>退格</button>}
          {frame.canType && <div className="br-remote__input">
            <input ref={field} type="password" maxLength={256} aria-label="网页输入内容" placeholder="只填入当前网页，不发送到聊天"
              autoComplete="off" autoCapitalize="none" spellCheck={false} />
            <button type="button" className="primary small" disabled={!ready} onClick={() => {
              const text = field.current?.value
              if (text) act('type', { text })
            }}>填入网页</button>
          </div>}
        </div>}
        <p role="status">{notice || '点按网页即可操作。系统弹窗需在主机上处理。结束遥控不会自动交还助手。'}</p>
      </div>
    </dialog>, document.body)}
  </>
}
