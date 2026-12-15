import { createHash } from 'node:crypto'
import type { IncomingMessage } from 'node:http'

function isLanHttpHost(hostname: string): boolean {
  const clean = hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (!clean) return false
  if (clean === 'localhost' || clean === '127.0.0.1' || clean === '::1') return true
  if (clean.endsWith('.local') || clean.endsWith('.lan') || !clean.includes('.')) return true
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(clean)
  if (!m) return false
  const [a, b] = [Number(m[1]), Number(m[2])]
  return a === 10 || a === 127 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 100 && b >= 64 && b <= 127)
}

export function sameConsole(origin: string | undefined, host: string | undefined) {
  if (!origin || !host) return false
  try {
    const url = new URL(origin)
    const trustLan = process.env.SA_BROWSER_TRUST_LAN_HTTP === '1'
    const trustHttpConsole = process.env.SA_BROWSER_TRUST_HTTP_CONSOLE === '1'
    return url.origin === origin && url.host === host.toLowerCase()
      && (url.protocol === 'https:'
        || (url.protocol === 'http:' && (trustHttpConsole || ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || (trustLan && isLanHttpHost(url.hostname)))))
  } catch { return false }
}

// Only call after the admin API has authenticated the request. Never derive trust
// from a channel name in JSON. The digest is ephemeral and not returned to a client.
export function consoleBinding(req: IncomingMessage): string | undefined {
  if (process.env.SA_DEV_AUTO_AUTH === '1' && !process.env.SA_ADMIN_PASSWORD) return
  const h = req.headers
  if (h.authorization || (h['sec-fetch-site'] && h['sec-fetch-site'] !== 'same-origin')) return
  if (req.method === 'POST' && (h['x-sa-request'] !== '1' || !sameConsole(h.origin, h.host))) return
  if (h.origin && !sameConsole(h.origin, h.host)) return
  const values = (h.cookie ?? '').split(';').map(v => v.trim()).filter(v => v.startsWith('sa_session='))
  if (values.length !== 1) return
  const cookie = values[0]!.slice('sa_session='.length)
  if (!/^[a-zA-Z0-9_-]{43}$/.test(cookie)) return
  return createHash('sha256').update(cookie).digest('hex')
}

export const SCHEDULED_BROWSER_PREFIX = 'schedule:'

/** 生成后台定时巡检专用的受控浏览器会话绑定标识（仅由调度运行时签发，外部 HTTP 无法伪造）。 */
export function scheduledBrowserBinding(scheduleId: string): string {
  const clean = scheduleId.trim()
  if (!/^[a-zA-Z0-9_-]{1,80}$/.test(clean)) {
    throw new Error('定时浏览器巡检任务 ID 不合法')
  }
  return `${SCHEDULED_BROWSER_PREFIX}${clean}`
}

export function isScheduledBrowserBinding(binding?: string): boolean {
  return typeof binding === 'string' && /^schedule:[a-zA-Z0-9_-]{1,80}$/.test(binding)
}

/** 校验是否为受控授权的定时浏览器巡检会话。 */
export function scheduledBrowserSession(owner: { channel: string; userId: string }, binding?: string): boolean {
  return Boolean(
    binding
    && isScheduledBrowserBinding(binding)
    && owner.channel === 'web'
    && owner.userId === binding,
  )
}

export function privateBrowserSession(owner: { channel: string; userId: string }, wechatUser?: () => string | undefined): boolean {
  if (!owner.userId || /^(?:anonymous$|group:|room:|schedule:|bot-relay:|telegram:|slack:|whatsapp:|mission-orchestrator$|@all$)|@chatroom$/i.test(owner.userId)) return false
  if (owner.channel === 'web' || owner.channel === 'qq' || owner.channel === 'feishu') return true
  if (owner.channel === 'wechat') {
    const bound = wechatUser?.()
    return bound === undefined || owner.userId === bound
  }
  return false
}

