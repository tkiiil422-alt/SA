import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type RFB from '@novnc/novnc'
import { post } from '../api'
import { getApiBaseUrl, getAuthToken } from '../platform'
import type { RecordedStepView } from './BrowserTeachDrawer'
import './BrowserRemote.css'

type Props = {
  sessionId: string
  runId: string
  disabled: boolean
  onViewing: (open: boolean) => void
  vncEnabled?: boolean
  remoteEnabled?: boolean
  onRecordingFinished?: (steps: RecordedStepView[], startUrl?: string) => void
}
type Action = 'start' | 'end' | 'frame' | 'tap' | 'scroll' | 'type' | 'key' | 'navigate' | 'switch_tab'
type VncKey = 'Enter' | 'Backspace' | 'Escape' | 'Tab' | 'ArrowUp' | 'ArrowDown' | 'PageUp' | 'PageDown'
type MobilePanel = 'none' | 'input' | 'url' | 'keys' | 'tabs'
type MobileViewMode = 'fit' | 'pan' | 'tap-zoom'
type TapRipple = { id: number; x: number; y: number }
type TabView = { index: number; title: string; origin: string; active: boolean }
type PageMeta = { origin: string; pathname?: string; title?: string; tabs?: TabView[] }
type Frame = PageMeta & {
  frameId: string; width: number; height: number
  canType: boolean; url: string
}
type Client = {
  mode?: 'vnc' | 'http'
  token?: string; current?: string; image?: string; flight?: AbortController
  timer?: ReturnType<typeof setTimeout>; expires?: ReturnType<typeof setTimeout>
}

const MOBILE_VIEW_LABEL: Record<MobileViewMode, string> = {
  fit: '适应',
  pan: '拖屏',
  'tap-zoom': '放大点按',
}

function secure() {
  return !getApiBaseUrl() && !getAuthToken() && (location.protocol === 'https:' || location.protocol === 'http:')
}

function useMediaFlag(query: string): boolean {
  const read = () => {
    try {
      return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
        ? window.matchMedia(query).matches
        : false
    } catch {
      return false
    }
  }
  const [matched, setMatched] = useState(read)
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const mq = window.matchMedia(query)
    setMatched(mq.matches)
    const onChange = (e: MediaQueryListEvent) => setMatched(e.matches)
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', onChange)
      return () => mq.removeEventListener('change', onChange)
    }
    mq.addListener(onChange)
    return () => mq.removeListener(onChange)
  }, [query])
  return matched
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  const tag = target.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable
}

function normalizeOriginHost(rawOrigin?: string): string {
  if (!rawOrigin) return ''
  try {
    const u = new URL(rawOrigin)
    return u.host || rawOrigin
  } catch {
    return rawOrigin
  }
}

function buildVncWsUrl(wsPath: string): string {
  const rel = wsPath.replace(/^\/+/, '')
  const url = new URL(rel, window.location.href)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  return url.toString()
}

function normalizeUserUrl(raw: string): string | undefined {
  let candidate = raw.trim()
  if (!candidate) return undefined
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(candidate)) {
    candidate = `https://${candidate}`
  }
  try {
    const parsed = new URL(candidate)
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.toString()
    }
  } catch { /* ignore */ }
  return undefined
}

class RemoteError extends Error {
  safeMessage?: string
  constructor(safeMessage?: string) {
    super(safeMessage ?? '')
    this.safeMessage = safeMessage
  }
}

// No stream URL, credentials, frame data or text in chat, local storage or query strings.
async function postBrowserJson<T = any>(endpoint: 'api/browser/remote' | 'api/browser/vnc', body: object, signal?: AbortSignal, keepalive = false): Promise<T> {
  if (!secure()) throw new RemoteError('当前控制台环境不支持远程画面操作。')
  const r = await fetch(endpoint, {
    method: 'POST', mode: 'same-origin', credentials: 'same-origin', redirect: 'error', cache: 'no-store',
    headers: { 'content-type': 'application/json', 'x-sa-request': '1' },
    signal, keepalive, body: JSON.stringify(body),
  })
  if (r.status === 401) window.dispatchEvent(new Event('sa-401'))
  if (!r.ok) {
    let safeMessage: string | undefined
    try {
      const err = await r.json() as { message?: unknown }
      if (typeof err?.message === 'string' && /[\u4e00-\u9fa5]/.test(err.message) && err.message.length <= 120) {
        safeMessage = err.message
      }
    } catch { /* ignore */ }
    throw new RemoteError(safeMessage)
  }
  return r.json()
}

const remote = (body: object, signal?: AbortSignal, keepalive = false) => postBrowserJson('api/browser/remote', body, signal, keepalive)
const vncApi = <T = any>(body: object, signal?: AbortSignal) => postBrowserJson<T>('api/browser/vnc', body, signal, false)

function applyRfbViewport(
  rfb: RFB | null,
  isMobile: boolean,
  isCoarse: boolean,
  desktopZoom: boolean,
  mobileView: MobileViewMode,
) {
  if (!rfb) return
  rfb.showDotCursor = isCoarse || isMobile
  if (isMobile) {
    rfb.scaleViewport = mobileView === 'fit'
    rfb.clipViewport = mobileView !== 'fit'
    rfb.dragViewport = mobileView === 'pan'
  } else {
    rfb.scaleViewport = !desktopZoom
    rfb.clipViewport = false
    rfb.dragViewport = false
  }
}

export function BrowserRemote({ sessionId, runId, disabled, onViewing, vncEnabled = false, remoteEnabled = true, onRecordingFinished }: Props) {
  const isMobileLayout = useMediaFlag('(max-width: 720px)')
  const isCoarsePointer = useMediaFlag('(pointer: coarse)')

  const client = useRef<Client>()
  const dialog = useRef<HTMLDialogElement>(null)
  const vncWrapRef = useRef<HTMLDivElement>(null)
  const stageRef = useRef<HTMLDivElement>(null)
  const rfbRef = useRef<RFB | null>(null)
  const rfbAliveRef = useRef(false)
  const field = useRef<HTMLInputElement>(null)
  const navField = useRef<HTMLInputElement>(null)
  const pressed = useRef<string>()
  const typingFocus = useRef(false)
  const pasteSeqRef = useRef(0)
  const pendingPasteRef = useRef<{ token: number; handled: boolean; ts: number }>({ token: 0, handled: true, ts: 0 })
  const pasteTimerRef = useRef<number | null>(null)
  const lastRemoteClipRef = useRef('')
  const rippleIdRef = useRef(0)
  const rippleTimersRef = useRef<number[]>([])

  const [show, setShow] = useState(false)
  const [mode, setMode] = useState<'idle' | 'vnc' | 'http'>('idle')
  const [vncFallback, setVncFallback] = useState(false)
  const [vncBooting, setVncBooting] = useState(false)
  const [vncConnected, setVncConnected] = useState(false)
  const [vncDisconnected, setVncDisconnected] = useState(false)
  const [vncRetryTick, setVncRetryTick] = useState(0)
  const [vncMeta, setVncMeta] = useState<PageMeta>()
  const [vncCmdBusy, setVncCmdBusy] = useState(false)

  const [zoom, setZoom] = useState(false)
  const [mobileView, setMobileView] = useState<MobileViewMode>('fit')
  const [mobilePanel, setMobilePanel] = useState<MobilePanel>('none')
  const [ripples, setRipples] = useState<TapRipple[]>([])
  const [showText, setShowText] = useState(false)
  const [frame, setFrame] = useState<Frame>()
  const [loaded, setLoaded] = useState('')
  const [busy, setBusy] = useState(false)
  const [warning, setWarning] = useState('')
  const [notice, setNotice] = useState('')
  const [recording, setRecording] = useState(false)
  const [recordBusy, setRecordBusy] = useState(false)
  const [recordedCount, setRecordedCount] = useState(0)

  const toggleTeachRecording = useCallback(async () => {
    if (recordBusy) return
    setRecordBusy(true)
    try {
      if (!recording) {
        await post('api/browser/record', { sessionId, action: 'start' })
        setRecording(true)
        setRecordedCount(0)
        setNotice('示教录制已开启：你接下来的点击与输入将自动脱敏记录，结束后可一键生成技能。')
      } else {
        const res = await post<{ steps?: RecordedStepView[]; startUrl?: string }>('api/browser/record', { sessionId, action: 'stop' })
        setRecording(false)
        const steps = Array.isArray(res?.steps) ? res.steps : []
        setRecordedCount(steps.length)
        setNotice(`示教录制已停止，共捕获 ${steps.length} 个语义步骤。`)
        if (onRecordingFinished) {
          onRecordingFinished(steps, res?.startUrl)
        }
      }
    } catch {
      setNotice('示教录制状态切换失败，请确认浏览器仍处于接管状态。')
    } finally {
      setRecordBusy(false)
    }
  }, [recordBusy, recording, sessionId, onRecordingFinished])

  const disconnectRfb = useCallback(() => {
    const cur = rfbRef.current
    const alive = rfbAliveRef.current
    rfbRef.current = null
    rfbAliveRef.current = false
    if (cur && alive) {
      try { cur.disconnect() } catch { /* ignore */ }
    }
    if (stageRef.current) stageRef.current.innerHTML = ''
  }, [])

  const close = useCallback((reason = '') => {
    const c = client.current
    if (!c) return
    client.current = undefined
    typingFocus.current = false
    if (pasteTimerRef.current) {
      window.clearTimeout(pasteTimerRef.current)
      pasteTimerRef.current = null
    }
    for (const tid of rippleTimersRef.current) window.clearTimeout(tid)
    rippleTimersRef.current = []
    clearTimeout(c.timer)
    clearTimeout(c.expires)
    c.flight?.abort()
    disconnectRfb()
    if (field.current) field.current.value = ''
    if (navField.current) navField.current.value = ''
    if (c.image) URL.revokeObjectURL(c.image)
    if (c.token) void remote({ sessionId, runId, token: c.token, action: 'end' }, undefined, true).catch(() => {})
    dialog.current?.style.removeProperty('--br-vv-h')
    dialog.current?.close?.()
    setFrame(undefined)
    setVncMeta(undefined)
    setLoaded('')
    setShow(false)
    setMode('idle')
    setVncFallback(false)
    setVncBooting(false)
    setVncConnected(false)
    setVncDisconnected(false)
    setVncCmdBusy(false)
    setBusy(false)
    setZoom(false)
    setMobileView('fit')
    setMobilePanel('none')
    setRipples([])
    setShowText(false)
    setWarning(reason)
    setNotice('')
    onViewing(false)
  }, [sessionId, runId, onViewing, disconnectRfb])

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
    if (dialog.current.showModal) {
      if (!dialog.current.open) dialog.current.showModal()
    } else {
      dialog.current.setAttribute('open', '')
    }
  }, [show])

  // 跟踪手机端 visualViewport 高度，避免软键盘弹出时挤压或遮挡顶栏/抽屉
  useEffect(() => {
    if (!show || !isMobileLayout) return
    const dlg = dialog.current
    const vv = typeof window !== 'undefined' ? window.visualViewport : null
    if (!dlg || !vv) return
    const syncVvHeight = () => {
      if (vv.height > 120) {
        dlg.style.setProperty('--br-vv-h', `${Math.round(vv.height)}px`)
      }
    }
    syncVvHeight()
    vv.addEventListener('resize', syncVvHeight)
    vv.addEventListener('scroll', syncVvHeight)
    return () => {
      vv.removeEventListener('resize', syncVvHeight)
      vv.removeEventListener('scroll', syncVvHeight)
      dlg.style.removeProperty('--br-vv-h')
    }
  }, [show, isMobileLayout])

  // 打开输入/网址抽屉时自动聚焦输入框，方便手机端立刻弹出输入法
  useEffect(() => {
    if (!show || !isMobileLayout) return
    if (mobilePanel === 'input') {
      const t = window.setTimeout(() => field.current?.focus(), 30)
      return () => window.clearTimeout(t)
    }
    if (mobilePanel === 'url') {
      const t = window.setTimeout(() => navField.current?.focus(), 30)
      return () => window.clearTimeout(t)
    }
  }, [show, isMobileLayout, mobilePanel])

  // 缩放/拖屏/光标模式动态同步到已连接的 RFB 实例
  useEffect(() => {
    applyRfbViewport(rfbRef.current, isMobileLayout, isCoarsePointer, zoom, mobileView)
  }, [isMobileLayout, isCoarsePointer, zoom, mobileView])

  const scheduleRefresh = (c: Client, delay = 2500) => {
    clearTimeout(c.timer)
    c.timer = setTimeout(() => {
      if (client.current !== c || c.mode !== 'http' || document.hidden) return
      if (typingFocus.current) {
        scheduleRefresh(c, 1000)
        return
      }
      void send(c, 'frame')
    }, delay)
  }

  const send = async (c: Client, action: Action, args: object = {}) => {
    if (client.current !== c || c.mode !== 'http' || document.hidden) return
    if (c.flight) {
      if (action !== 'frame') setNotice('正在刷新，刚才的操作未发送。')
      return
    }
    const input = action !== 'frame' && action !== 'start'
    clearTimeout(c.timer)
    if (input) { setBusy(true); setNotice('') }
    const ctrl = new AbortController()
    c.flight = ctrl
    const timeout = setTimeout(() => ctrl.abort(), 15_000)
    try {
      const data = await remote({ sessionId, runId, action, token: c.token, ...(input ? { frameId: c.current } : {}), ...args }, ctrl.signal)
      if (client.current !== c || c.mode !== 'http') return
      if (ctrl.signal.aborted) throw new Error()
      if (action === 'start') c.token = data.token
      if (!c.token || !data.frameId || !data.image || typeof data.image !== 'string' || data.image.length > 2_700_000 ||
        !Number.isInteger(data.width) || !Number.isInteger(data.height) || data.width < 1 || data.height < 1 ||
        data.width * data.height > 10_000_000 || !['https:', 'http:'].includes(new URL(data.origin).protocol)) throw new Error()
      const reuseSameFrame = action === 'frame' && data.changed === false && !!c.image
      const image = reuseSameFrame
        ? c.image!
        : URL.createObjectURL(new Blob([Uint8Array.from(atob(data.image), ch => ch.charCodeAt(0))], { type: 'image/jpeg' }))
      if (!reuseSameFrame) {
        if (c.image) URL.revokeObjectURL(c.image)
        c.image = image
      }
      c.current = data.frameId
      if (reuseSameFrame) setLoaded(data.frameId)
      if (input) {
        clearTimeout(c.expires)
        c.expires = setTimeout(() => close('本次遥控已空闲满 5 分钟。如需继续，请重新打开。'), 300000)
      }
      if ((data.focusChanged === true || data.canType === false) && field.current?.value) {
        field.current.value = ''
        setNotice('网页或输入焦点已变化，待填内容已清空。')
      }
      if (data.stale) setNotice('画面已变化，本次操作没有执行。请核对后重试。')
      setFrame({
        frameId: data.frameId,
        width: data.width,
        height: data.height,
        origin: new URL(data.origin).host,
        ...(typeof data.pathname === 'string' ? { pathname: data.pathname } : {}),
        ...(typeof data.title === 'string' ? { title: data.title } : {}),
        canType: data.canType === true,
        url: image,
        ...(Array.isArray(data.tabs) ? { tabs: data.tabs } : {}),
      })
      scheduleRefresh(c, 2500)
    } catch (err) {
      if (client.current === c && c.mode === 'http') {
        if (input) {
          close('操作结果未知。请重新查看页面，避免重复提交。')
        } else {
          const msg = err instanceof RemoteError && err.safeMessage
            ? err.safeMessage
            : '连接已中断或过期。请核对浏览器状态后重新打开。'
          close(msg)
        }
      }
    } finally {
      clearTimeout(timeout)
      if (client.current === c) { c.flight = undefined; setBusy(false) }
    }
  }

  const switchToHttpFallback = useCallback((reasonNotice: string) => {
    const c = client.current
    if (!c) return
    disconnectRfb()
    c.flight?.abort()
    c.flight = undefined
    c.mode = 'http'
    setVncBooting(false)
    setVncConnected(false)
    setVncDisconnected(false)
    setVncFallback(true)
    setMobilePanel('none')
    setMobileView(v => (v === 'pan' ? 'fit' : v))
    setMode('http')
    setNotice(reasonNotice)
    void send(c, 'start')
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [disconnectRfb])

  // VNC 实时长连接生命周期管理（失败或断连前自动无感切换 HTTP 兼容模式）
  useEffect(() => {
    if (!show || mode !== 'vnc') return
    const c = client.current
    const stageEl = stageRef.current
    if (!c || !stageEl) return

    let alive = true
    let hadConnected = false
    const ctrl = new AbortController()
    c.flight = ctrl
    setVncBooting(true)
    setVncConnected(false)
    setVncDisconnected(false)

    const handleFailureBeforeConnect = (err?: unknown) => {
      if (!alive || client.current !== c || c.mode !== 'vnc') return
      if (!hadConnected && remoteEnabled !== false) {
        switchToHttpFallback('实时通道暂不可用，已自动切换兼容模式。')
        return
      }
      const msg = err instanceof RemoteError && err.safeMessage
        ? err.safeMessage
        : '实时浏览器连接失败，请确认状态后重试。'
      close(msg)
    }

    void (async () => {
      try {
        const [ticketRes, novncMod] = await Promise.all([
          vncApi<{ ok?: boolean; wsPath?: string; origin?: string; pathname?: string; title?: string; tabs?: TabView[] }>(
            { sessionId, runId, action: 'ticket' },
            ctrl.signal,
          ),
          import('@novnc/novnc'),
        ])
        if (!alive || client.current !== c || c.mode !== 'vnc') return
        if (!ticketRes?.wsPath || typeof ticketRes.wsPath !== 'string') {
          throw new Error('missing wsPath')
        }
        setVncMeta({
          origin: normalizeOriginHost(ticketRes.origin),
          ...(typeof ticketRes.pathname === 'string' ? { pathname: ticketRes.pathname } : {}),
          ...(typeof ticketRes.title === 'string' ? { title: ticketRes.title } : {}),
          ...(Array.isArray(ticketRes.tabs) ? { tabs: ticketRes.tabs } : {}),
        })

        const RFBCtor = novncMod.default
        stageEl.innerHTML = ''
        const wsUrl = buildVncWsUrl(ticketRes.wsPath)
        const rfb = new RFBCtor(stageEl, wsUrl, { wsProtocols: ['binary'] })
        rfb.resizeSession = false
        rfb.focusOnClick = true
        rfb.background = '#100d0c'
        rfb.qualityLevel = isMobileLayout ? 5 : 6
        rfb.compressionLevel = isMobileLayout ? 3 : 2
        applyRfbViewport(rfb, isMobileLayout, isCoarsePointer, zoom, mobileView)

        rfb.addEventListener('connect', () => {
          if (!alive || client.current !== c || c.mode !== 'vnc') return
          hadConnected = true
          setVncBooting(false)
          setVncConnected(true)
          setVncDisconnected(false)
          setNotice('')
          try { rfb.focus() } catch { /* ignore */ }
        })

        rfb.addEventListener('disconnect', (ev: Event) => {
          if (rfbRef.current === rfb) {
            rfbRef.current = null
            rfbAliveRef.current = false
          }
          if (!alive || client.current !== c || c.mode !== 'vnc') return
          const detail = (ev as CustomEvent<{ clean?: boolean }>).detail
          if (!hadConnected) {
            handleFailureBeforeConnect()
            return
          }
          setVncConnected(false)
          setVncBooting(false)
          if (!detail?.clean) {
            setVncDisconnected(true)
            setNotice('实时画面连接已断开，可点击「重连」或「兼容模式」。')
          }
        })

        rfb.addEventListener('securityfailure', () => {
          if (!alive || client.current !== c || c.mode !== 'vnc') return
          if (!hadConnected) {
            handleFailureBeforeConnect()
            return
          }
          setVncConnected(false)
          setVncBooting(false)
          setVncDisconnected(true)
          setNotice('实时画面安全校验中断，请点击「重连」。')
        })

        rfb.addEventListener('clipboard', (ev: Event) => {
          if (!alive) return
          const text = String((ev as CustomEvent<{ text?: string }>).detail?.text || '').trim()
          if (!text || text === lastRemoteClipRef.current) return
          lastRemoteClipRef.current = text
          if (navigator.clipboard?.writeText) {
            navigator.clipboard.writeText(text).then(
              () => setNotice('已将网页内复制的文本同步到本机剪贴板。'),
              () => setNotice('已捕获网页内复制的文本（请授予剪贴板权限以自动写入）。'),
            )
          }
        })

        rfbRef.current = rfb
        rfbAliveRef.current = true
      } catch (err) {
        handleFailureBeforeConnect(err)
      } finally {
        if (client.current === c) c.flight = undefined
      }
    })()

    return () => {
      alive = false
      ctrl.abort()
      disconnectRfb()
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [show, mode, vncRetryTick, sessionId, runId, remoteEnabled])

  // VNC 轻量标签页/标题同步（仅读取元数据，不截屏）
  useEffect(() => {
    if (!show || mode !== 'vnc' || !vncConnected) return
    let alive = true
    const poll = () => {
      if (!alive || document.hidden || typingFocus.current) return
      void vncApi<{ origin?: string; pathname?: string; title?: string; tabs?: TabView[] }>({
        sessionId, runId, action: 'state',
      }).then(res => {
        if (!alive || !res) return
        setVncMeta({
          origin: normalizeOriginHost(res.origin),
          ...(typeof res.pathname === 'string' ? { pathname: res.pathname } : {}),
          ...(typeof res.title === 'string' ? { title: res.title } : {}),
          ...(Array.isArray(res.tabs) ? { tabs: res.tabs } : {}),
        })
      }).catch(() => { /* 状态轻同步忽略瞬时错误 */ })
    }
    const timer = window.setInterval(poll, 3000)
    return () => {
      alive = false
      window.clearInterval(timer)
    }
  }, [show, mode, vncConnected, sessionId, runId])

  const sendVncAction = useCallback(async (payload: object, noticeOk?: string): Promise<boolean> => {
    const c = client.current
    if (!c || c.mode !== 'vnc' || vncCmdBusy) return false
    setVncCmdBusy(true)
    try {
      const res = await vncApi<{ origin?: string; pathname?: string; title?: string; tabs?: TabView[] }>({
        sessionId, runId, ...payload,
      })
      if (client.current !== c || c.mode !== 'vnc') return false
      setVncMeta({
        origin: normalizeOriginHost(res.origin),
        ...(typeof res.pathname === 'string' ? { pathname: res.pathname } : {}),
        ...(typeof res.title === 'string' ? { title: res.title } : {}),
        ...(Array.isArray(res.tabs) ? { tabs: res.tabs } : {}),
      })
      if (noticeOk) setNotice(noticeOk)
      try { rfbRef.current?.focus() } catch { /* ignore */ }
      return true
    } catch (err) {
      const msg = err instanceof RemoteError && err.safeMessage
        ? err.safeMessage
        : '操作未完成，请核对当前页面状态。'
      setNotice(msg)
      return false
    } finally {
      setVncCmdBusy(false)
    }
  }, [sessionId, runId, vncCmdBusy])

  // 捕获画布上的 Ctrl+V / ⌘V：直接把本机剪贴板与中文文本注入远端浏览器光标处
  useEffect(() => {
    if (!show || mode !== 'vnc' || !vncConnected) return
    const hostEl = stageRef.current
    if (!hostEl) return

    const pasteViaBridge = async (text: string) => {
      if (!text) return
      if (text.length > 2048) {
        setNotice('单次粘贴最多支持 2048 个字符。')
        return
      }
      await sendVncAction({ action: 'type', text }, '已粘贴到当前网页光标处。')
    }

    const fallbackClipboardRead = async () => {
      if (!navigator.clipboard?.readText) {
        setNotice('请使用输入框粘贴并点击「填入网页」。')
        return
      }
      try {
        const clipText = await navigator.clipboard.readText()
        if (clipText) await pasteViaBridge(clipText)
      } catch {
        setNotice('浏览器未授予剪贴板读取权限，请使用输入框粘贴填入。')
      }
    }

    const onStageKeyDownCapture = (e: KeyboardEvent) => {
      const isPaste = (e.ctrlKey || e.metaKey) && !e.altKey && (e.key.toLowerCase() === 'v' || e.code === 'KeyV')
      if (!isPaste) return
      e.stopPropagation()
      if (e.repeat) {
        e.preventDefault()
        return
      }
      try {
        if (e.ctrlKey) {
          rfbRef.current?.sendKey(0xffe3, 'ControlLeft', false)
          rfbRef.current?.sendKey(0xffe4, 'ControlRight', false)
        }
      } catch { /* ignore */ }
      const token = ++pasteSeqRef.current
      pendingPasteRef.current = { token, handled: false, ts: Date.now() }
      if (pasteTimerRef.current) window.clearTimeout(pasteTimerRef.current)
      pasteTimerRef.current = window.setTimeout(() => {
        pasteTimerRef.current = null
        if (pendingPasteRef.current.token !== token || pendingPasteRef.current.handled) return
        pendingPasteRef.current.handled = true
        void fallbackClipboardRead()
      }, 90)
    }

    const onDocumentPaste = (e: ClipboardEvent) => {
      if (isEditableElement(e.target) || isEditableElement(document.activeElement)) return
      const inStage = Boolean(document.activeElement && hostEl.contains(document.activeElement))
      const armed = !pendingPasteRef.current.handled && Date.now() - pendingPasteRef.current.ts < 500
      if (!inStage && !armed) return
      const text = e.clipboardData?.getData('text/plain') || e.clipboardData?.getData('text') || ''
      e.preventDefault()
      pendingPasteRef.current.handled = true
      if (pasteTimerRef.current) {
        window.clearTimeout(pasteTimerRef.current)
        pasteTimerRef.current = null
      }
      if (text) void pasteViaBridge(text)
    }

    hostEl.addEventListener('keydown', onStageKeyDownCapture, true)
    document.addEventListener('paste', onDocumentPaste, true)
    return () => {
      hostEl.removeEventListener('keydown', onStageKeyDownCapture, true)
      document.removeEventListener('paste', onDocumentPaste, true)
    }
  }, [show, mode, vncConnected, sendVncAction])

  const start = () => {
    if (client.current || disabled || document.hidden) return
    if (!secure()) { setWarning('请在当前同源控制台网页打开远程画面。'); return }
    const nextMode: 'vnc' | 'http' = vncEnabled && !vncFallback ? 'vnc' : 'http'
    const c: Client = { mode: nextMode }
    client.current = c
    c.expires = setTimeout(() => close('本次遥控已满 5 分钟。如需继续，请重新打开。'), 300000)
    setWarning('')
    setNotice('')
    setMobilePanel('none')
    setMobileView('fit')
    onViewing(true)
    setMode(nextMode)
    setShow(true)
    if (nextMode === 'http') {
      void send(c, 'start')
    }
  }

  const isVncMode = mode === 'vnc'
  const ready = isVncMode ? vncConnected && !vncCmdBusy : !!frame && loaded === frame.frameId && !busy
  const activeMeta: PageMeta | undefined = isVncMode ? vncMeta : frame
  const headerText = activeMeta?.title
    ? `${activeMeta.title} · ${activeMeta.origin || ''}`
    : (activeMeta?.origin || (isVncMode ? '正在建立实时桌面连接…' : '正在连接专用浏览器…'))
  const mobileTitle = activeMeta?.title || activeMeta?.origin || (isVncMode ? '实时浏览器' : '远程网页')
  const tabCount = activeMeta?.tabs?.length ?? 0

  const act = (action: Action, args: object) => {
    const c = client.current
    if (!c || c.mode !== 'http' || !ready || c.current !== frame?.frameId || c.flight) {
      setNotice('正在刷新，刚才的操作未发送。')
      return
    }
    if (field.current) field.current.value = ''
    void send(c, action, args)
  }

  const handleNavigateCommand = (command: 'back' | 'forward' | 'reload' | 'goto', url?: string) => {
    if (isVncMode) {
      void sendVncAction({ action: 'navigate', command, ...(url ? { url } : {}) })
      return
    }
    act('navigate', { command, ...(url ? { url } : {}) })
  }

  const handleScrollCommand = (deltaY: number) => {
    if (isVncMode) {
      void sendVncAction({ action: 'scroll', deltaY })
      return
    }
    act('scroll', { deltaY })
  }

  const handleKeyCommand = (key: VncKey) => {
    if (isVncMode) {
      void sendVncAction({ action: 'key', key })
      return
    }
    act('key', { key })
  }

  const handleTypeSubmit = (): boolean => {
    const text = field.current?.value
    if (!text) return false
    if (isVncMode) {
      field.current!.value = ''
      typingFocus.current = false
      void sendVncAction({ action: 'type', text })
      return true
    }
    typingFocus.current = false
    act('type', { text })
    return true
  }

  const handleClipboardPasteButton = async () => {
    if (!navigator.clipboard?.readText) {
      setNotice('当前浏览器不支持自动读取剪贴板，请长按输入框手动粘贴。')
      return
    }
    try {
      const clipText = await navigator.clipboard.readText()
      if (!clipText) {
        setNotice('当前剪贴板为空。')
        return
      }
      if (isVncMode) {
        if (clipText.length > 2048) {
          setNotice('单次粘贴最多支持 2048 个字符。')
          return
        }
        const ok = await sendVncAction({ action: 'type', text: clipText }, '已从剪贴板粘贴填入网页。')
        if (ok && isMobileLayout) setMobilePanel('none')
      } else {
        const truncated = clipText.slice(0, 256)
        act('type', { text: truncated })
        if (isMobileLayout) setMobilePanel('none')
      }
    } catch {
      setNotice('未授予剪贴板读取权限，请在输入框内长按粘贴后点「填入网页」。')
    }
  }

  const handleUrlSubmit = (e: { preventDefault: () => void }): boolean => {
    e.preventDefault()
    const validHref = normalizeUserUrl(navField.current?.value ?? '')
    if (!validHref) {
      setNotice('请输入有效的 http:// 或 https:// 网址。')
      return false
    }
    typingFocus.current = false
    if (navField.current) navField.current.value = ''
    handleNavigateCommand('goto', validHref)
    return true
  }

  const toggleMobilePanel = (panel: Exclude<MobilePanel, 'none'>) => {
    typingFocus.current = false
    setMobilePanel(cur => (cur === panel ? 'none' : panel))
  }

  const cycleMobileViewMode = () => {
    if (isVncMode) {
      setMobileView(cur => (cur === 'fit' ? 'pan' : cur === 'pan' ? 'tap-zoom' : 'fit'))
      return
    }
    setZoom(v => !v)
  }

  const triggerTouchRipple = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType !== 'touch') return
    if (isMobileLayout && mobileView === 'pan') return
    const rect = e.currentTarget.getBoundingClientRect()
    if (!rect.width || !rect.height) return
    const id = ++rippleIdRef.current
    const x = Math.round(e.clientX - rect.left)
    const y = Math.round(e.clientY - rect.top)
    setRipples(prev => [...prev.slice(-3), { id, x, y }])
    const tid = window.setTimeout(() => {
      setRipples(prev => prev.filter(r => r.id !== id))
      rippleTimersRef.current = rippleTimersRef.current.filter(t => t !== tid)
    }, 380)
    rippleTimersRef.current.push(tid)
  }

  const renderHttpScreen = () => (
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
  )

  const renderVncScreen = () => (
    <div ref={vncWrapRef} className="br-remote__vnc-wrap" onPointerDown={triggerTouchRipple}>
      <div ref={stageRef} className="br-remote__vnc-stage" tabIndex={0} />
      {ripples.map(r => (
        <span key={r.id} className="br-remote__ripple" style={{ left: r.x + 'px', top: r.y + 'px' }} aria-hidden="true" />
      ))}
      {vncBooting && <div className="br-remote__overlay">正在启动实时浏览器画面…</div>}
      {!vncBooting && vncDisconnected && (
        <div className="br-remote__overlay br-remote__overlay--actions">
          <span>实时画面连接已断开</span>
          <div className="br-remote__overlay-btns">
            <button type="button" className="primary small" onClick={() => setVncRetryTick(n => n + 1)}>重新连接</button>
            {remoteEnabled !== false && (
              <button type="button" className="ghost small" onClick={() => switchToHttpFallback('已切换至兼容模式。')}>
                切换兼容模式
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  )

  const renderTabChips = () => activeMeta?.tabs?.map(t => (
    <div key={t.index} className="br-remote__tabchip">
      <button
        type="button"
        role="tab"
        aria-selected={t.active}
        className={t.active ? 'primary small' : 'ghost small'}
        disabled={isVncMode ? !vncConnected || vncCmdBusy || t.active : !ready || t.active}
        onClick={() => {
          if (isVncMode) void sendVncAction({ action: 'switch_tab', index: t.index })
          else act('switch_tab', { index: t.index })
          if (isMobileLayout) setMobilePanel('none')
        }}
      >
        {t.title || t.origin || `标签 ${t.index + 1}`}
      </button>
      {isVncMode && activeMeta.tabs!.length > 1 && (
        <button
          type="button"
          className="ghost small br-remote__tabclose"
          aria-label={`关闭标签 ${t.title || t.origin || t.index + 1}`}
          disabled={!vncConnected || vncCmdBusy}
          onClick={() => void sendVncAction({ action: 'close_tab', index: t.index })}
        >
          ×
        </button>
      )}
    </div>
  ))

  const dialogClass = [
    'br-remote',
    isVncMode ? 'br-remote--vnc' : '',
    isMobileLayout ? 'br-remote--mobile' : '',
  ].filter(Boolean).join(' ')

  return <>
    <button type="button" className="ghost small br-remote__trigger" onClick={start} disabled={disabled || show}>打开远程画面</button>
    {warning && <p role="alert">{warning}</p>}
    {show && createPortal(<dialog ref={dialog} className={dialogClass} data-mobile={isMobileLayout ? '1' : undefined}
      aria-label="人工操作网页"
      onCancel={e => { e.preventDefault(); close() }} onKeyDown={e => e.stopPropagation()}>
      <div className="br-remote__inner">
        {isMobileLayout ? (
          <>
            <header className="br-remote__mhead">
              {isVncMode ? (
                <span
                  className={vncConnected ? 'br-remote__dot is-ok' : vncDisconnected ? 'br-remote__dot is-bad' : 'br-remote__dot is-wait'}
                  aria-label={vncConnected ? '实时直连' : vncDisconnected ? '连接中断' : '连接中'}
                  title={vncConnected ? '实时直连' : vncDisconnected ? '连接中断' : '连接中…'}
                />
              ) : (
                <span className={ready ? 'br-remote__dot is-ok' : 'br-remote__dot is-wait'} aria-label="兼容模式" title="兼容模式" />
              )}
              <b title={headerText}>{mobileTitle}</b>
              <button type="button" className="ghost small" aria-label="后退"
                disabled={isVncMode ? !vncConnected || vncCmdBusy : !ready}
                onClick={() => handleNavigateCommand('back')}>后退</button>
              <button type="button" className="ghost small" aria-label="刷新"
                disabled={isVncMode ? !vncConnected || vncCmdBusy : !ready}
                onClick={() => handleNavigateCommand('reload')}>刷新</button>
              <button type="button" className={recording ? 'danger small' : 'ghost small'} disabled={recordBusy}
                onClick={() => void toggleTeachRecording()}>
                {recording ? `⏹ 停止示教` : '🔴 示教录制'}
              </button>
              <button type="button" className="primary small" onClick={() => close()}>结束遥控</button>
            </header>

            <div className="br-remote__mstage">
              {isVncMode ? renderVncScreen() : renderHttpScreen()}
              {notice && (
                <div className="br-remote__toast" role="status" onClick={() => setNotice('')}>
                  <span>{notice}</span>
                  <button type="button" className="ghost small br-remote__toast-close" aria-label="关闭提示">×</button>
                </div>
              )}
            </div>

            {mobilePanel !== 'none' && (
              <div className="br-remote__drawer" role="region" aria-label="快捷操作面板">
                {mobilePanel === 'input' && (
                  <form className="br-remote__drawer-stack" noValidate onSubmit={e => {
                    e.preventDefault()
                    if (isVncMode ? vncConnected && !vncCmdBusy : ready) {
                      if (handleTypeSubmit()) setMobilePanel('none')
                    }
                  }}>
                    <div className="br-remote__input">
                      <input ref={field} type={showText ? 'text' : 'password'} maxLength={isVncMode ? 2048 : 256}
                        aria-label="网页输入内容"
                        placeholder={isVncMode ? '输入中文/密码/验证码后点填入' : '只填入当前网页，不发送到聊天'}
                        autoComplete="off" autoCapitalize="none" spellCheck={false}
                        onFocus={() => { typingFocus.current = true }}
                        onBlur={() => {
                          typingFocus.current = false
                          const c = client.current
                          if (c && c.mode === 'http' && !c.flight) scheduleRefresh(c, 500)
                        }}
                        onKeyDown={e => {
                          if (e.key === 'Enter') {
                            e.preventDefault()
                            if (e.nativeEvent.isComposing || e.keyCode === 229) return
                            if (isVncMode ? vncConnected && !vncCmdBusy : ready) {
                              if (handleTypeSubmit()) setMobilePanel('none')
                            }
                          }
                        }} />
                    </div>
                    <div className="br-remote__drawer-actions">
                      <button type="button" className="ghost small" onClick={() => setShowText(v => !v)}>
                        {showText ? '隐藏' : '显示'}
                      </button>
                      <button type="button" className="ghost small"
                        disabled={isVncMode ? !vncConnected || vncCmdBusy : !ready}
                        onClick={() => void handleClipboardPasteButton()}>一键粘贴</button>
                      <button type="submit" className="primary small"
                        disabled={isVncMode ? !vncConnected || vncCmdBusy : !ready}>填入网页</button>
                      <button type="button" className="ghost small" onClick={() => setMobilePanel('none')}>收起</button>
                    </div>
                  </form>
                )}

                {mobilePanel === 'url' && (
                  <form className="br-remote__drawer-stack" noValidate onSubmit={e => { if (handleUrlSubmit(e)) setMobilePanel('none') }}>
                    <div className="br-remote__input">
                      <input ref={navField} type="url" inputMode="url" enterKeyHint="go" maxLength={1024}
                        aria-label="跳转网页地址" placeholder="输入网址（如 baidu.com 或 https://…）"
                        autoComplete="off" autoCapitalize="none" spellCheck={false}
                        onFocus={() => { typingFocus.current = true }}
                        onBlur={() => {
                          typingFocus.current = false
                          const c = client.current
                          if (c && c.mode === 'http' && !c.flight) scheduleRefresh(c, 500)
                        }} />
                    </div>
                    <div className="br-remote__drawer-actions">
                      <button type="button" className="ghost small"
                        disabled={isVncMode ? !vncConnected || vncCmdBusy : !ready}
                        onClick={() => handleNavigateCommand('forward')}>前进</button>
                      <button type="submit" className="primary small"
                        disabled={isVncMode ? !vncConnected || vncCmdBusy : !ready}>前往</button>
                      <button type="button" className="ghost small" onClick={() => setMobilePanel('none')}>收起</button>
                    </div>
                  </form>
                )}

                {mobilePanel === 'keys' && (
                  <div className="br-remote__drawer-stack">
                    <div className="br-remote__keygrid">
                      <button type="button" className="ghost small" disabled={!ready} onClick={() => handleScrollCommand(-350)}>向上滚</button>
                      <button type="button" className="ghost small" disabled={!ready} onClick={() => handleScrollCommand(350)}>向下滚</button>
                      <button type="button" className="ghost small" disabled={!ready} onClick={() => handleScrollCommand(-700)}>翻上页</button>
                      <button type="button" className="ghost small" disabled={!ready} onClick={() => handleScrollCommand(700)}>翻下页</button>
                      <button type="button" className="ghost small" disabled={!ready} onClick={() => handleKeyCommand('Enter')}>回车</button>
                      <button type="button" className="ghost small" disabled={!ready} onClick={() => handleKeyCommand('Backspace')}>退格</button>
                      <button type="button" className="ghost small" disabled={!ready} onClick={() => handleKeyCommand('Escape')}>Esc</button>
                      <button type="button" className="ghost small" disabled={!ready} onClick={() => handleKeyCommand('Tab')}>Tab</button>
                    </div>
                    <div className="br-remote__drawer-actions">
                      {isVncMode && (
                        <button type="button" className="ghost small" onClick={() => { setMobilePanel('none'); setVncRetryTick(n => n + 1) }}>
                          重连
                        </button>
                      )}
                      {isVncMode && remoteEnabled !== false && (
                        <button type="button" className="ghost small" onClick={() => switchToHttpFallback('已切换至兼容模式。')}>
                          兼容模式
                        </button>
                      )}
                      <button type="button" className="ghost small" onClick={() => setMobilePanel('none')}>收起</button>
                    </div>
                  </div>
                )}

                {mobilePanel === 'tabs' && (
                  <div className="br-remote__drawer-stack">
                    <div className="br-remote__tabs br-remote__tabs--drawer" role="tablist" aria-label="标签页">
                      {tabCount > 0 ? renderTabChips() : <span className="br-remote__tab-empty">当前仅有一个标签页</span>}
                    </div>
                    <div className="br-remote__drawer-actions">
                      <button type="button" className="ghost small" onClick={() => setMobilePanel('none')}>收起</button>
                    </div>
                  </div>
                )}
              </div>
            )}

            <nav className="br-remote__dock" aria-label="手机遥控快捷工具栏">
              <button type="button" className={mobilePanel === 'input' ? 'primary small' : 'ghost small'}
                aria-pressed={mobilePanel === 'input'}
                disabled={!isVncMode && frame !== undefined && !frame.canType}
                onClick={() => toggleMobilePanel('input')}>输入</button>
              <button type="button" className={mobilePanel === 'url' ? 'primary small' : 'ghost small'}
                aria-pressed={mobilePanel === 'url'}
                onClick={() => toggleMobilePanel('url')}>网址</button>
              <button type="button" className={mobilePanel === 'keys' ? 'primary small' : 'ghost small'}
                aria-pressed={mobilePanel === 'keys'}
                onClick={() => toggleMobilePanel('keys')}>按键</button>
              <button type="button" className={mobileView !== 'fit' || zoom ? 'primary small' : 'ghost small'}
                aria-label={`切换画面模式，当前：${isVncMode ? MOBILE_VIEW_LABEL[mobileView] : (zoom ? '放大' : '适应')}`}
                onClick={cycleMobileViewMode}>
                {isVncMode ? MOBILE_VIEW_LABEL[mobileView] : (zoom ? '适应' : '放大')}
              </button>
              {tabCount > 1 && (
                <button type="button" className={mobilePanel === 'tabs' ? 'primary small' : 'ghost small'}
                  aria-pressed={mobilePanel === 'tabs'}
                  onClick={() => toggleMobilePanel('tabs')}>标签({tabCount})</button>
              )}
            </nav>
          </>
        ) : (
          <>
            <header>
              <b title={headerText}>
                {headerText}
                {activeMeta?.pathname && activeMeta.pathname !== '/' ? activeMeta.pathname : ''}
              </b>
              {isVncMode && (
                <span className={vncConnected ? 'br-remote__pill is-ok' : vncDisconnected ? 'br-remote__pill is-bad' : 'br-remote__pill'}>
                  {vncConnected ? '实时直连' : vncDisconnected ? '连接中断' : '连接中…'}
                </span>
              )}
              <button type="button" className="ghost small" disabled={isVncMode ? !vncConnected || vncCmdBusy : !ready}
                onClick={() => handleNavigateCommand('back')}>后退</button>
              <button type="button" className="ghost small" disabled={isVncMode ? !vncConnected || vncCmdBusy : !ready}
                onClick={() => handleNavigateCommand('reload')}>刷新</button>
              <button type="button" className="ghost small" onClick={() => setZoom(v => !v)}>
                {zoom ? '适应屏幕' : isVncMode ? '原尺寸' : '放大'}
              </button>
              {isVncMode && vncDisconnected && (
                <button type="button" className="ghost small" onClick={() => setVncRetryTick(n => n + 1)}>重新连接</button>
              )}
              {isVncMode && remoteEnabled !== false && (
                <button type="button" className="ghost small" onClick={() => switchToHttpFallback('已切换至兼容模式。')}>
                  兼容模式
                </button>
              )}
              <button type="button" className={recording ? 'danger small' : 'ghost small'} disabled={recordBusy}
                onClick={() => void toggleTeachRecording()}>
                {recording ? `⏹ 停止录制${recordedCount > 0 ? ` (${recordedCount})` : ''}` : '🔴 示教录制'}
              </button>
              <button type="button" className="primary small" onClick={() => close()}>结束遥控</button>
            </header>

            {tabCount > 1 && (
              <div className="br-remote__tabs" role="tablist" aria-label="标签页">
                {renderTabChips()}
              </div>
            )}

            {isVncMode ? renderVncScreen() : renderHttpScreen()}

            {(isVncMode || frame) && (
              <div className="br-remote__tools">
                {!isVncMode && frame && <>
                  <button type="button" className="ghost small" disabled={!ready} onClick={() => act('scroll', { deltaY: -350 })}>向上滚</button>
                  <button type="button" className="ghost small" disabled={!ready} onClick={() => act('scroll', { deltaY: 350 })}>向下滚</button>
                  <button type="button" className="ghost small" disabled={!ready} onClick={() => act('key', { key: 'Enter' })}>回车</button>
                  <button type="button" className="ghost small" disabled={!ready} onClick={() => act('key', { key: 'Escape' })}>Esc</button>
                  {frame.canType && <button type="button" className="ghost small" disabled={!ready} onClick={() => act('key', { key: 'Backspace' })}>退格</button>}
                </>}
                <form className="br-remote__input" noValidate onSubmit={e => { void handleUrlSubmit(e) }}>
                  <input ref={navField} type="text" maxLength={1024} aria-label="跳转网页地址" placeholder="输入网址（如 baidu.com 或 https://…）"
                    autoComplete="off" autoCapitalize="none" spellCheck={false}
                    onFocus={() => { typingFocus.current = true }}
                    onBlur={() => {
                      typingFocus.current = false
                      const c = client.current
                      if (c && c.mode === 'http' && !c.flight) scheduleRefresh(c, 500)
                    }} />
                  <button type="submit" className="ghost small" disabled={isVncMode ? !vncConnected || vncCmdBusy : !ready}>前往</button>
                </form>
                {(isVncMode || frame?.canType) && <div className="br-remote__input">
                  <input ref={field} type={showText ? 'text' : 'password'} maxLength={isVncMode ? 2048 : 256} aria-label="网页输入内容"
                    placeholder={isVncMode ? '中文/密码可直接在此输入或粘贴，回车填入网页' : '只填入当前网页，不发送到聊天'}
                    autoComplete="off" autoCapitalize="none" spellCheck={false}
                    onFocus={() => { typingFocus.current = true }}
                    onBlur={() => {
                      typingFocus.current = false
                      const c = client.current
                      if (c && c.mode === 'http' && !c.flight) scheduleRefresh(c, 500)
                    }}
                    onKeyDown={e => {
                      if (e.key === 'Enter') {
                        e.preventDefault()
                        if (e.nativeEvent.isComposing || e.keyCode === 229) return
                        if (isVncMode ? vncConnected && !vncCmdBusy : ready) {
                          handleTypeSubmit()
                        }
                      }
                    }} />
                  <button type="button" className="ghost small" onClick={() => setShowText(v => !v)}>
                    {showText ? '隐藏' : '显示'}
                  </button>
                  <button type="button" className="primary small" disabled={isVncMode ? !vncConnected || vncCmdBusy : !ready}
                    onClick={() => { handleTypeSubmit() }}>填入网页</button>
                </div>}
              </div>
            )}
            <p role="status">
              {notice || (isVncMode
                ? '支持直接移动鼠标、滚轮、拖拽及键盘打字，Ctrl+V / ⌘V 或下方输入框可直填中文；结束遥控不会自动交还助手。'
                : '点按网页即可操作。系统弹窗需在主机上处理。结束遥控不会自动交还助手。')}
            </p>
          </>
        )}
      </div>
    </dialog>, document.body)}
  </>
}
