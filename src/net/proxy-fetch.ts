/**
 * 零依赖 HTTP/HTTPS 代理传输与 FlClash/Mihomo 控制面诊断客户端。
 *
 * - 支持按 `noProxy`（localhost、域名后缀、IPv4 CIDR）自动分流直连或经 HTTP CONNECT 代理隧道转发；
 * - 统一生成 `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` / `NO_PROXY` 环境变量；
 * - 探测并调控宿主机 FlClash / Mihomo 控制器（`/version`、`/configs`、`/proxies`），严格不泄露任何订阅或凭据。
 */
import { Agent as HttpAgent, request as httpRequest, type IncomingMessage } from 'node:http'
import { isIPv4 } from 'node:net'
import { connect as tlsConnect } from 'node:tls'

export interface ProxySettings {
  enabled: boolean
  url: string
  controllerUrl: string
  controllerSecret: string
  noProxy: string
  applyToGithub: boolean
  applyToHostExec: boolean
  applyToContainers: boolean
  applyToWebSearch: boolean
}

export const DEFAULT_PROXY_SETTINGS: ProxySettings = {
  enabled: false,
  url: 'http://127.0.0.1:7890',
  controllerUrl: 'http://127.0.0.1:9090',
  controllerSecret: '',
  noProxy: '127.0.0.1,localhost,::1,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,.local',
  applyToGithub: true,
  applyToHostExec: true,
  applyToContainers: true,
  applyToWebSearch: true,
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304])

function ipv4ToInt(ip: string): number | undefined {
  if (!isIPv4(ip)) return undefined
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return undefined
  return (((parts[0]! << 24) | (parts[1]! << 16) | (parts[2]! << 8) | parts[3]!) >>> 0)
}

function matchCidr(ip: string, cidr: string): boolean {
  const slash = cidr.indexOf('/')
  if (slash <= 0) return false
  const netIp = cidr.slice(0, slash).trim()
  const prefix = Number(cidr.slice(slash + 1).trim())
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) return false
  const ipInt = ipv4ToInt(ip)
  const netInt = ipv4ToInt(netIp)
  if (ipInt === undefined || netInt === undefined) return false
  if (prefix === 0) return true
  const mask = (~((1 << (32 - prefix)) - 1)) >>> 0
  return (ipInt & mask) === (netInt & mask)
}

function stripBrackets(host: string): string {
  const h = host.trim().toLowerCase()
  return h.startsWith('[') && h.endsWith(']') ? h.slice(1, -1) : h
}

/** 判断目标主机名是否命中 `noProxy` 白名单（支持通配、域名后缀、localhost 与 IPv4 CIDR）。 */
export function shouldBypassProxy(hostname: string, noProxy = ''): boolean {
  const host = stripBrackets(hostname)
  if (!host) return false
  if (host === 'localhost' || host === '::1' || host === '127.0.0.1') return true
  if (isIPv4(host) && host.startsWith('127.')) return true

  for (const rawRule of noProxy.split(',')) {
    const rule = rawRule.trim().toLowerCase()
    if (!rule) continue
    if (rule === '*') return true
    if (rule.includes('/')) {
      if (isIPv4(host) && matchCidr(host, rule)) return true
      continue
    }
    const cleanRule = stripBrackets(rule.replace(/:\d+$/, ''))
    if (!cleanRule) continue
    if (cleanRule.startsWith('*.')) {
      const suffix = cleanRule.slice(1) // ".example.com"
      if (host === cleanRule.slice(2) || host.endsWith(suffix)) return true
      continue
    }
    if (cleanRule.startsWith('.')) {
      const bare = cleanRule.slice(1)
      if (host === bare || host.endsWith(cleanRule)) return true
      continue
    }
    if (host === cleanRule || host.endsWith(`.${cleanRule}`)) return true
  }
  return false
}

/** 生成标准代理环境变量映射（大小写全套，供 git、curl、node、bash 等子进程使用）。 */
export function buildProxyEnv(proxy?: Pick<ProxySettings, 'enabled' | 'url' | 'noProxy'>): Record<string, string> {
  if (!proxy?.enabled) return {}
  const url = proxy.url.trim()
  if (!url) return {}
  const noProxy = proxy.noProxy.trim() || DEFAULT_PROXY_SETTINGS.noProxy
  return {
    HTTP_PROXY: url,
    HTTPS_PROXY: url,
    ALL_PROXY: url,
    http_proxy: url,
    https_proxy: url,
    all_proxy: url,
    NO_PROXY: noProxy,
    no_proxy: noProxy,
  }
}

/** 当代理指向本机回环地址时解析其端口号，供 Podman `pasta -T` 精确只转发数据面端口。 */
export function parseLocalProxyPort(proxyUrl: string): number | undefined {
  try {
    const u = new URL(proxyUrl.trim())
    const host = stripBrackets(u.hostname)
    if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') return undefined
    const port = u.port ? Number(u.port) : (u.protocol === 'https:' ? 443 : 80)
    if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined
    return port
  } catch {
    return undefined
  }
}

export function scrubProxyUrl(text: string, proxyUrl?: string): string {
  if (!proxyUrl) return text
  try {
    const u = new URL(proxyUrl)
    if (!u.username && !u.password) return text
    const masked = `${u.protocol}//***@${u.host}${u.pathname}`
    return text.split(proxyUrl).join(masked).split(`${u.username}:${u.password}`).join('***')
  } catch {
    return text
  }
}

/** 提取异常的完整错误描述（兼容 `AggregateError` 空 `message` 场景），并对代理凭据脱敏。 */
export function formatProxyError(err: unknown, proxyUrl?: string): string {
  if (!(err instanceof Error)) return scrubProxyUrl(String(err), proxyUrl)
  const parts: string[] = []
  if (err.message.trim()) parts.push(err.message.trim())
  const anyErr = err as Error & { code?: unknown; errors?: unknown[] }
  if (Array.isArray(anyErr.errors) && anyErr.errors.length > 0) {
    const sub = anyErr.errors
      .map(item => (item instanceof Error ? (item.message.trim() || String((item as { code?: unknown }).code ?? item.name)) : String(item)))
      .filter(Boolean)
    if (sub.length > 0) parts.push(sub.slice(0, 3).join('; '))
  }
  if (parts.length === 0) {
    if (typeof anyErr.code === 'string' && anyErr.code) parts.push(anyErr.code)
    else if (err.name) parts.push(err.name)
  }
  return scrubProxyUrl(parts.join(' | ') || '代理请求失败', proxyUrl)
}

function makeAbortError(reason: unknown): Error {
  if (reason instanceof Error) return reason
  return Object.assign(new Error(typeof reason === 'string' && reason ? reason : 'The operation was aborted'), { name: 'AbortError' })
}

function collectHeaders(initHeaders?: RequestInit['headers'], extra?: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {}
  if (initHeaders) {
    new Headers(initHeaders).forEach((v, k) => {
      out[k.toLowerCase()] = v
    })
  }
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      out[k.toLowerCase()] = v
    }
  }
  return out
}

function bodyToBuffer(body: RequestInit['body'] | undefined): Buffer | undefined {
  if (body == null) return undefined
  if (typeof body === 'string') return Buffer.from(body, 'utf8')
  if (body instanceof Uint8Array) return Buffer.from(body)
  if (body instanceof ArrayBuffer) return Buffer.from(body)
  if (body instanceof URLSearchParams) return Buffer.from(body.toString(), 'utf8')
  return Buffer.from(String(body), 'utf8')
}

function toResponse(res: IncomingMessage, body: Buffer): Response {
  const status = res.statusCode ?? 502
  const headers = new Headers()
  for (const [k, v] of Object.entries(res.headers)) {
    if (typeof v === 'string') headers.append(k, v)
    else if (Array.isArray(v)) {
      for (const item of v) headers.append(k, item)
    }
  }
  const init: ResponseInit = { status, ...(res.statusMessage ? { statusText: res.statusMessage } : {}), headers }
  return NULL_BODY_STATUSES.has(status) ? new Response(null, init) : new Response(new Uint8Array(body), init)
}

function singleProxyRequest(
  target: URL,
  proxy: URL,
  method: string,
  headers: Record<string, string>,
  body: Buffer | undefined,
  signal: AbortSignal | undefined,
): Promise<Response> {
  if (signal?.aborted) return Promise.reject(makeAbortError(signal.reason))

  const proxyHost = stripBrackets(proxy.hostname)
  const proxyPort = proxy.port ? Number(proxy.port) : (proxy.protocol === 'https:' ? 443 : 80)
  const proxyAuth = (proxy.username || proxy.password)
    ? `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString('base64')}`
    : undefined

  const reqHeaders: Record<string, string> = {
    ...headers,
    host: target.host,
    'user-agent': headers['user-agent'] ?? 'superagent/0.1',
    // 禁用自动压缩传输，确保代理与直连响应字节与解码一致
    'accept-encoding': headers['accept-encoding'] ?? 'identity',
    connection: 'close',
  }
  if (body && !('content-length' in reqHeaders)) {
    reqHeaders['content-length'] = String(body.byteLength)
  }

  // HTTP 目标经正向代理发送绝对 URI；HTTPS 目标通过 CONNECT 建立隧道后再走 TLS
  if (target.protocol === 'http:') {
    if (proxyAuth) reqHeaders['proxy-authorization'] = proxyAuth
    return new Promise<Response>((resolve, reject) => {
      let settled = false
      const done = (fn: () => void): void => {
        if (!settled) {
          settled = true
          signal?.removeEventListener('abort', onAbort)
          fn()
        }
      }
      const req = httpRequest({
        hostname: proxyHost,
        port: proxyPort,
        method,
        path: target.toString(),
        headers: reqHeaders,
        agent: false,
      }, res => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('error', err => done(() => reject(err)))
        res.on('end', () => done(() => resolve(toResponse(res, Buffer.concat(chunks)))))
      })
      const onAbort = (): void => {
        const err = makeAbortError(signal?.reason)
        req.destroy(err)
        done(() => reject(err))
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      req.on('error', err => done(() => reject(err)))
      if (body && method !== 'GET' && method !== 'HEAD') req.write(body)
      req.end()
    })
  }

  if (target.protocol !== 'https:') {
    return Promise.reject(new Error(`不支持的协议：${target.protocol}`))
  }

  const targetHost = stripBrackets(target.hostname)
  const targetPort = target.port ? Number(target.port) : 443
  const authority = `${targetHost}:${targetPort}`

  return new Promise<Response>((resolve, reject) => {
    let settled = false
    let upstreamReq: ReturnType<typeof httpRequest> | undefined
    let tlsSocket: ReturnType<typeof tlsConnect> | undefined
    let tunnelAgent: HttpAgent | undefined
    const connectReq = httpRequest({
      hostname: proxyHost,
      port: proxyPort,
      method: 'CONNECT',
      path: authority,
      headers: {
        host: authority,
        ...(proxyAuth ? { 'proxy-authorization': proxyAuth } : {}),
      },
      agent: false,
    })

    const destroyTunnel = (): void => {
      try { tunnelAgent?.destroy() } catch { /* ignore */ }
      try { tlsSocket?.destroy() } catch { /* ignore */ }
    }
    const cleanupAndReject = (err: unknown): void => {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', onAbort)
      destroyTunnel()
      reject(err instanceof Error ? err : new Error(String(err)))
    }
    const onAbort = (): void => {
      const err = makeAbortError(signal?.reason)
      connectReq.destroy(err)
      upstreamReq?.destroy(err)
      cleanupAndReject(err)
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    connectReq.on('error', cleanupAndReject)
    connectReq.on('connect', (connectRes, socket, head) => {
      if (signal?.aborted) {
        socket.destroy()
        cleanupAndReject(makeAbortError(signal.reason))
        return
      }
      if (connectRes.statusCode !== 200) {
        socket.destroy()
        cleanupAndReject(new Error(`代理 CONNECT 隧道建立失败（HTTP ${connectRes.statusCode ?? 0}）`))
        return
      }
      if (head.length > 0) socket.unshift(head)

      tlsSocket = tlsConnect({
        socket,
        servername: targetHost,
        ALPNProtocols: ['http/1.1'],
      })
      tlsSocket.once('error', cleanupAndReject)

      const establishedTls = tlsSocket
      class TunnelAgent extends HttpAgent {
        override createConnection(): typeof establishedTls {
          return establishedTls
        }
      }
      tunnelAgent = new TunnelAgent({ keepAlive: false, maxSockets: 1 })

      // 必须使用 httpRequest 配合自定义 Agent 返回已建立好的 tlsSocket，避免 httpsRequest + agent:false 绕过隧道直连
      upstreamReq = httpRequest({
        hostname: targetHost,
        port: targetPort,
        method,
        path: `${target.pathname}${target.search}`,
        headers: reqHeaders,
        agent: tunnelAgent,
      }, res => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('error', cleanupAndReject)
        res.on('end', () => {
          if (settled) return
          settled = true
          signal?.removeEventListener('abort', onAbort)
          destroyTunnel()
          resolve(toResponse(res, Buffer.concat(chunks)))
        })
      })
      upstreamReq.on('error', cleanupAndReject)
      if (body && method !== 'GET' && method !== 'HEAD') upstreamReq.write(body)
      upstreamReq.end()
    })
    connectReq.end()
  })
}

/**
 * 创建支持动态代理配置与 `noProxy` 分流的 `fetch` 函数。
 * 未开启代理、配置为空或命中 `noProxy` 时，透明退回 `baseFetch`。
 */
export function createProxyFetch(
  getProxy: () => Pick<ProxySettings, 'enabled' | 'url' | 'noProxy'> | undefined,
  baseFetch: typeof fetch = globalThis.fetch,
): typeof fetch {
  return async (input, init) => {
    const cfg = getProxy()
    const proxyRaw = cfg?.enabled ? cfg.url.trim() : ''
    if (!proxyRaw) return baseFetch(input, init)

    const urlStr = typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.toString()
        : input.url
    let currentUrl = new URL(urlStr)
    if (shouldBypassProxy(currentUrl.hostname, cfg?.noProxy ?? DEFAULT_PROXY_SETTINGS.noProxy)) {
      return baseFetch(input, init)
    }

    let proxyUrl: URL
    try {
      proxyUrl = new URL(proxyRaw)
    } catch {
      throw new Error(`代理地址格式无效：${proxyRaw}`)
    }
    if (proxyUrl.protocol !== 'http:') {
      throw new Error(`暂只支持 http:// 代理地址（例如 http://127.0.0.1:7890），当前为：${proxyUrl.protocol}`)
    }

    let method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
    const headers = collectHeaders(input instanceof Request ? input.headers : undefined, init?.headers as Record<string, string> | undefined)
    let body = bodyToBuffer(init?.body)
    const signal = init?.signal ?? undefined

    for (let hop = 0; hop <= 5; hop += 1) {
      let response: Response | undefined
      const maxAttempts = (method === 'GET' || method === 'HEAD') ? 2 : 1
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        try {
          response = await singleProxyRequest(currentUrl, proxyUrl, method, headers, body, signal)
          break
        } catch (err) {
          const formatted = formatProxyError(err, proxyRaw)
          const transient = /ECONNRESET|EPIPE|before secure TLS connection|socket hang up/i.test(formatted)
          if (attempt < maxAttempts && transient && !signal?.aborted) {
            await new Promise(r => setTimeout(r, 150))
            continue
          }
          throw new Error(formatted)
        }
      }
      if (!response) throw new Error('代理请求未返回响应')
      if (!REDIRECT_STATUSES.has(response.status) || init?.redirect === 'manual') {
        return response
      }
      const location = response.headers.get('location')
      if (!location || hop === 5) return response
      const nextUrl = new URL(location, currentUrl)
      if (nextUrl.origin !== currentUrl.origin) {
        delete headers.authorization
      }
      if (response.status === 303 || ((response.status === 301 || response.status === 302) && method !== 'GET' && method !== 'HEAD')) {
        method = 'GET'
        body = undefined
        delete headers['content-length']
        delete headers['content-type']
      }
      currentUrl = nextUrl
      if (shouldBypassProxy(currentUrl.hostname, cfg?.noProxy ?? DEFAULT_PROXY_SETTINGS.noProxy)) {
        return baseFetch(currentUrl, { method, headers, ...(body ? { body: new Uint8Array(body) } : {}), ...(signal ? { signal } : {}) })
      }
    }
    throw new Error('代理重定向次数过多')
  }
}

export interface ProxyGroupSummary {
  name: string
  type: string
  now?: string
  count: number
  all?: string[]
}

export interface ProxyProbeResult {
  ok: boolean
  message: string
  details: {
    enabled: boolean
    url: string
    controllerUrl: string
    controllerReachable: boolean
    version?: string
    mode?: string
    mixedPort?: number
    groups?: ProxyGroupSummary[]
    connectivity?: Array<{ name: string; ok: boolean; status?: number; latencyMs: number; error?: string }>
  }
}

function controllerHeaders(proxy: ProxySettings): Record<string, string> {
  return {
    accept: 'application/json',
    ...(proxy.controllerSecret.trim() ? { authorization: `Bearer ${proxy.controllerSecret.trim()}` } : {}),
  }
}

/** 探测 FlClash / Mihomo 控制器与代理真实外网连通性。 */
export async function probeMihomoProxy(
  proxy: ProxySettings,
  opts: { timeoutMs?: number; fetch?: typeof fetch } = {},
): Promise<ProxyProbeResult> {
  const timeoutMs = opts.timeoutMs ?? 6_000
  const directFetch = opts.fetch ?? globalThis.fetch
  const controllerBase = proxy.controllerUrl.trim().replace(/\/+$/, '')

  let controllerReachable = false
  let version: string | undefined
  let mode: string | undefined
  let mixedPort: number | undefined
  let groups: ProxyGroupSummary[] | undefined

  if (controllerBase) {
    const hdrs = controllerHeaders(proxy)
    try {
      const [vRes, cRes, pRes] = await Promise.all([
        directFetch(`${controllerBase}/version`, { headers: hdrs, signal: AbortSignal.timeout(3_500) }).catch(() => undefined),
        directFetch(`${controllerBase}/configs`, { headers: hdrs, signal: AbortSignal.timeout(3_500) }).catch(() => undefined),
        directFetch(`${controllerBase}/proxies`, { headers: hdrs, signal: AbortSignal.timeout(3_500) }).catch(() => undefined),
      ])
      if (vRes?.ok) {
        controllerReachable = true
        const vj = await vRes.json().catch(() => undefined) as { version?: string } | undefined
        if (vj?.version) version = String(vj.version)
      }
      if (cRes?.ok) {
        controllerReachable = true
        const cj = await cRes.json().catch(() => undefined) as { mode?: string; 'mixed-port'?: number; port?: number } | undefined
        if (cj?.mode) mode = String(cj.mode)
        if (typeof cj?.['mixed-port'] === 'number') mixedPort = cj['mixed-port']
        else if (typeof cj?.port === 'number') mixedPort = cj.port
      }
      if (pRes?.ok) {
        const pj = await pRes.json().catch(() => undefined) as { proxies?: Record<string, { type?: string; now?: string; all?: string[] }> } | undefined
        if (pj?.proxies && typeof pj.proxies === 'object') {
          groups = Object.entries(pj.proxies)
            .filter(([, v]) => v?.type === 'Selector' || v?.type === 'URLTest' || v?.type === 'Fallback')
            .map(([name, v]) => ({
              name,
              type: String(v.type),
              ...(v.now ? { now: String(v.now) } : {}),
              count: Array.isArray(v.all) ? v.all.length : 0,
              ...(Array.isArray(v.all) ? { all: v.all.slice(0, 30) } : {}),
            }))
        }
      }
    } catch { /* controller unreachable handled cleanly */ }
  }

  const proxyFetch = opts.fetch ?? createProxyFetch(() => ({ enabled: true, url: proxy.url, noProxy: proxy.noProxy }))
  const targets = [
    { name: 'Google (204)', url: 'https://www.gstatic.com/generate_204' },
    { name: 'GitHub', url: 'https://github.com/robots.txt' },
  ]
  const connectivity = await Promise.all(targets.map(async t => {
    const started = Date.now()
    try {
      const r = await proxyFetch(t.url, { signal: AbortSignal.timeout(timeoutMs) })
      const ok = r.status >= 200 && r.status < 400
      return { name: t.name, ok, status: r.status, latencyMs: Date.now() - started }
    } catch (err) {
      return {
        name: t.name,
        ok: false,
        latencyMs: Date.now() - started,
        error: formatProxyError(err, proxy.url),
      }
    }
  }))

  const anyConnOk = connectivity.some(c => c.ok)
  const summaryParts = connectivity.map(c => c.ok ? `${c.name} HTTP ${c.status} (${c.latencyMs}ms)` : `${c.name} 失败(${c.error ?? `HTTP ${c.status}`})`)
  const msgPrefix = anyConnOk
    ? `代理连接正常${version ? `（Mihomo ${version}${mode ? ` / ${mode}` : ''}）` : ''}`
    : `代理连接异常（请确认宿主机 FlClash / mihomo 已启动并监听 ${proxy.url}）`
  return {
    ok: anyConnOk,
    message: `${msgPrefix}：${summaryParts.join('；')}`,
    details: {
      enabled: proxy.enabled,
      url: proxy.url,
      controllerUrl: proxy.controllerUrl,
      controllerReachable,
      ...(version ? { version } : {}),
      ...(mode ? { mode } : {}),
      ...(mixedPort !== undefined ? { mixedPort } : {}),
      ...(groups ? { groups } : {}),
      connectivity,
    },
  }
}

/** 通过 Mihomo/FlClash REST 控制接口调整运行模式、切换节点或测速。 */
export async function controlMihomoProxy(
  proxy: ProxySettings,
  input: { op: 'set_mode' | 'select_node' | 'test_delay'; mode?: string; group?: string; node?: string; url?: string },
  directFetch: typeof fetch = globalThis.fetch,
): Promise<{ ok: boolean; message: string; data?: unknown }> {
  const base = proxy.controllerUrl.trim().replace(/\/+$/, '')
  if (!base) return { ok: false, message: '未配置 FlClash / Mihomo 控制器地址（controllerUrl）' }
  const headers = { 'content-type': 'application/json', ...controllerHeaders(proxy) }

  if (input.op === 'set_mode') {
    const mode = (input.mode ?? '').trim().toLowerCase()
    if (!['rule', 'global', 'direct'].includes(mode)) {
      return { ok: false, message: 'mode 仅支持 rule / global / direct' }
    }
    const r = await directFetch(`${base}/configs`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ mode }),
      signal: AbortSignal.timeout(5_000),
    })
    if (!r.ok) return { ok: false, message: `切换代理模式失败（HTTP ${r.status}）：${await r.text().catch(() => '')}` }
    return { ok: true, message: `已将代理模式切换为 ${mode}` }
  }

  if (input.op === 'select_node') {
    const group = (input.group ?? '').trim()
    const node = (input.node ?? '').trim()
    if (!group || !node) return { ok: false, message: '切换节点需要同时提供策略组名 group 和节点名 node' }
    const r = await directFetch(`${base}/proxies/${encodeURIComponent(group)}`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ name: node }),
      signal: AbortSignal.timeout(5_000),
    })
    if (!r.ok) return { ok: false, message: `切换策略组「${group}」节点失败（HTTP ${r.status}）：${await r.text().catch(() => '')}` }
    return { ok: true, message: `已将策略组「${group}」切换为「${node}」` }
  }

  // test_delay
  const node = (input.node ?? input.group ?? '').trim()
  if (!node) return { ok: false, message: '测速需要提供节点或策略组名称 node' }
  const testUrl = encodeURIComponent(input.url?.trim() || 'https://www.gstatic.com/generate_204')
  const r = await directFetch(`${base}/proxies/${encodeURIComponent(node)}/delay?timeout=5000&url=${testUrl}`, {
    headers: controllerHeaders(proxy),
    signal: AbortSignal.timeout(8_000),
  })
  const data = await r.json().catch(() => undefined) as { delay?: number; message?: string } | undefined
  if (!r.ok) return { ok: false, message: `节点「${node}」测速失败：${data?.message || `HTTP ${r.status}`}` }
  return { ok: true, message: `节点「${node}」延迟 ${data?.delay ?? '-'} ms`, data }
}
