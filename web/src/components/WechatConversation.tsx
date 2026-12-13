import { useEffect, useRef, useState } from 'react'
import { get, post } from '../api'
import { usePoll } from '../hooks'

type WechatStatus = {
  state: 'off' | 'connecting' | 'connected' | 'ready' | 'error'
  mode: 'ilink' | 'wecom' | 'mp' | 'webhook'
  ilink?: { bound: boolean; userId?: string; pausedMinutes?: number }
}
type WechatSettings = { enabled: boolean; mode: WechatStatus['mode']; routingMode: 'direct' | 'director'; allowedUsers: string[] }
type Chat = { channel: string; id: string; userId: string; title: string; messageCount: number }
type Target = { userId: string; sessionId?: string; title: string }
type Access = { note: string; targets: Target[] }

const settingsPath = 'api/settings/wechat'
const statusPath = settingsPath + '/status'

// Never treat the bot account ID, a free-form address or a previous iLink owner as a recipient.
function access(cfg: WechatSettings, status: WechatStatus, history: Chat[]): Access {
  const none = (note: string): Access => ({ note, targets: [] })
  if (!cfg.enabled || status.state === 'off') return none('微信通道未启用。请先在设置中接入微信。')
  if (cfg.mode !== status.mode || !Array.isArray(cfg.allowedUsers)) return none('微信配置正在变更，请刷新后重试。')
  if (cfg.routingMode !== 'director') return none('微信当前为直通模式。请在微信设置中将消息处理方式改为 GY 智能体。')
  const personal = status.mode === 'ilink'
  if (personal && !status.ilink?.bound) return none('个人微信尚未连接。请先在微信设置中完成扫码。')
  if (status.state === 'error' || status.ilink?.pausedMinutes) return none('微信连接异常，请在微信设置中检查连接。')
  if (status.state !== 'connected' && status.state !== 'ready') return none('微信正在连接，请稍后刷新。')
  const owner = personal ? status.ilink?.userId?.trim() : undefined
  const allowed = (id: string) => !!id && (!cfg.allowedUsers.length || cfg.allowedUsers.includes(id))
  if (personal && (!owner || !allowed(owner))) return none('未能确认当前微信身份或访问权限，请检查微信设置。')
  const targets: Target[] = history
    .filter(s => s.channel === 'wechat' && s.id && allowed(s.userId) && (personal ? s.userId === owner : s.messageCount > 0))
    .map(s => ({ sessionId: s.id, userId: s.userId, title: s.title || '微信对话' }))
  // Only the already-bound, explicitly permitted iLink user can initialize a missing local thread.
  if (!targets.length && owner && status.state === 'connected' && cfg.allowedUsers.includes(owner)) {
    targets.push({ userId: owner, title: '已连接的个人微信' })
  }
  if (!targets.length) return none('还没有可用的微信会话。请先在已接入的微信中发起对话，再回来刷新。')
  return { note: status.state === 'connected' ? '微信已连接' : '微信通道已配置', targets }
}

export function WechatConversation({ sessions, directorEnabled, onOpen, onClose, refresh }: {
  sessions: Chat[]
  directorEnabled: boolean
  onOpen: (id: string) => void
  onClose: () => void
  refresh: () => Promise<void>
}) {
  const cfg = usePoll<WechatSettings>(settingsPath, 15000)
  const status = usePoll<WechatStatus>(statusPath, 15000)
  const [selected, setSelected] = useState('')
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState('')
  const pending = useRef<AbortController | null>(null)
  useEffect(() => () => pending.current?.abort(), [])
  const failed = Boolean(cfg.err || status.err)
  const ready = !failed && cfg.d && status.d && directorEnabled ? access(cfg.d, status.d, sessions) : null
  const choices = ready?.targets ?? []
  const target = choices.length === 1 ? choices[0] : choices.find(item => item.sessionId === selected)
  const message = !directorEnabled ? 'GY 智能体未启用，暂时无法打开微信对话。'
    : failed ? '无法读取微信状态，请检查权限或重试。' : ready?.note ?? '正在核对微信状态…'
  const reload = () => { setProblem(''); setSelected(''); void Promise.all([cfg.reload(), status.reload(), refresh()]) }

  const open = async () => {
    if (pending.current || !target) return
    const ctrl = new AbortController()
    pending.current = ctrl
    setBusy(true)
    setProblem('')
    try {
      // Recheck on click: a connection may have changed while this sheet was open.
      const [now, live] = await Promise.all([get<WechatSettings>(settingsPath, ctrl.signal), get<WechatStatus>(statusPath, ctrl.signal)])
      if (ctrl.signal.aborted) return
      if (live.mode !== status.d?.mode || !access(now, live, sessions).targets.some(t => t.userId === target.userId && t.sessionId === target.sessionId)) {
        setProblem('微信连接或权限已变更，请刷新后重新选择。')
        return
      }
      let id = target.sessionId
      if (!id) {
        const res = await post<{ ok: boolean; session: Chat }>('api/director/sessions', {
          channel: 'wechat', userId: target.userId, title: '微信对话', resetIfExists: false,
        }, { signal: ctrl.signal })
        if (!res.ok || res.session?.channel !== 'wechat' || res.session.userId !== target.userId || !res.session.id) throw new Error()
        id = res.session.id
        await refresh()
      }
      if (!ctrl.signal.aborted) onOpen(id)
    } catch {
      if (!ctrl.signal.aborted) setProblem('无法打开微信对话，请刷新后重试。')
    } finally {
      pending.current = null
      if (!ctrl.signal.aborted) setBusy(false)
    }
  }

  return <div className="dir-wechat">
    <div role="status" className="headrow">
      <b>{message}</b>
      {directorEnabled && <button type="button" className="ghost small" disabled={busy} onClick={reload}>刷新</button>}
    </div>
    {choices.length > 1 && <label className="field">
      <span>选择已有微信会话</span>
      <select value={selected} disabled={busy} onChange={e => setSelected(e.target.value)}>
        <option value="">请选择会话</option>
        {choices.map(c => <option key={c.sessionId} value={c.sessionId}>{c.title} · 尾号 {c.userId.slice(-4)}</option>)}
      </select>
    </label>}
    {choices.length > 0 && <p className="meta">
      {target?.sessionId ? '继续已有对话，保留原上下文。' : target ? '为已连接的个人微信建立本地对话。' : ''}
      打开时不会发消息，也不会更改微信绑定。
    </p>}
    {problem && <p role="alert" className="warn">{problem}</p>}
    <div className="actions dialog__actions">
      <button type="button" onClick={onClose}>取消</button>
      {choices.length > 0
        ? <button type="button" className="primary" disabled={!target || busy || !!problem} onClick={() => void open()}>{busy ? '正在打开…' : '打开微信对话'}</button>
        : (failed || ready || !directorEnabled) && <a className="primary" href={directorEnabled ? '#/settings/wechat' : '#/settings/director'} onClick={onClose}>
          {directorEnabled ? '前往微信设置' : '前往智能体设置'}
        </a>}
    </div>
  </div>
}
