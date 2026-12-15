import { lookup } from 'node:dns/promises'
import { createServer, request as httpRequest } from 'node:http'
import { BlockList, connect, isIP, type Socket } from 'node:net'
import type { Duplex } from 'node:stream'

/** 独立通配符：放行全部合法公网 HTTPS 域名（仍严格禁止 IP 字面量与内网/保留段）。 */
export const ANY_PUBLIC_HTTPS = '*'
/** 配合 `SA_BROWSER_ALLOW_HTTP=1` 使用的内部标记：额外放行全部合法公网 HTTP 域名。 */
export const ANY_PUBLIC_HTTP = 'http:*'

// Fail closed. Direct IP literals, single-label intranet names and private/reserved IPv4
// ranges are never allowed. Direct mode resolves at request time and dials the validated IP.
const excluded = new BlockList()
for (const cidr of [
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16',
  '172.16.0.0/12', '192.0.0.0/24', '192.0.2.0/24', '192.88.99.0/24', '192.168.0.0/16',
  '198.18.0.0/15', '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/4', '240.0.0.0/4',
  '168.63.129.16/32',
]) {
  const [address, prefix] = cidr.split('/')
  excluded.addSubnet(address!, Number(prefix))
}

export function publicIPv4(address: string): boolean {
  return isIP(address) === 4 && !excluded.check(address)
}

/** 校验是否为合法的公网多级域名（排除 IP、单标签内网主机及 .local/.lan 等保留后缀）。 */
export function validPublicHostname(hostname: string): boolean {
  const host = hostname.toLowerCase()
  return !isIP(host)
    && /^(?:[a-z0-9][a-z0-9-]{0,62}\.)+[a-z][a-z0-9-]{1,62}$/.test(host)
    && !/\.(?:local|localhost|internal|lan|home|arpa|onion)$/.test(host)
}

function validOrigin(u: URL, allowHttp = false): boolean {
  const protocolOk = u.protocol === 'https:' || (allowHttp && u.protocol === 'http:')
  return protocolOk && !u.username && !u.password && !u.port && validPublicHostname(u.hostname)
}

/**
 * 解析允许的站点配置。
 * - 支持逗号分隔的显式站点列表（如 `https://a.com,https://b.com`）；
 * - 支持单独的 `*` 表示放行全部公网域名（不可与显式域名混写，防止误配）；
 * - `allowHttp: true` 时允许公网 `http://`（在 `*` 模式下同时放入 `ANY_PUBLIC_HTTP`）。
 */
export function allowedSites(value: string, options?: { allowHttp?: boolean }): Set<string> {
  const allowHttp = options?.allowHttp === true
  const trimmed = value.trim()
  if (!trimmed) return new Set()
  if (trimmed === ANY_PUBLIC_HTTPS) {
    return allowHttp ? new Set([ANY_PUBLIC_HTTPS, ANY_PUBLIC_HTTP]) : new Set([ANY_PUBLIC_HTTPS])
  }
  const sites = new Set<string>()
  for (const part of trimmed.split(',')) {
    try {
      const origin = new URL(part.trim())
      if (!validOrigin(origin, allowHttp) || origin.href !== origin.origin + '/') return new Set()
      sites.add(origin.origin)
    } catch { return new Set() }
  }
  return sites
}

/** 判断某个 `origin`（如 `https://example.com` 或 `http://example.com`）是否被站点集合放行。 */
export function isSiteAllowed(origin: string, allowed: Set<string>): boolean {
  if (!allowed.size) return false
  if (allowed.has(origin)) return true
  if (origin.startsWith('https://') && allowed.has(ANY_PUBLIC_HTTPS)) return true
  if (origin.startsWith('http://') && allowed.has(ANY_PUBLIC_HTTP)) return true
  return false
}

/** 判断子站点集合（如表单允许列表）是否为父站点集合的子集（兼容 `*` 通配符）。 */
export function isSiteSubset(subset: Set<string>, parent: Set<string>): boolean {
  if (!subset.size) return true
  for (const entry of subset) {
    if (entry === ANY_PUBLIC_HTTPS) {
      if (!parent.has(ANY_PUBLIC_HTTPS)) return false
      continue
    }
    if (entry === ANY_PUBLIC_HTTP) {
      if (!parent.has(ANY_PUBLIC_HTTP)) return false
      continue
    }
    if (!isSiteAllowed(entry, parent)) return false
  }
  return true
}

/** 判断站点集合是否允许公网 HTTP（含 `http:*` 或显式 `http://` 源）。 */
export function allowsHttpSites(allowed: Set<string>): boolean {
  if (allowed.has(ANY_PUBLIC_HTTP)) return true
  for (const s of allowed) {
    if (s.startsWith('http://')) return true
  }
  return false
}

export function siteURL(value: string, allowed: Set<string>, plain = false): URL | undefined {
  if (value.length > 4096 || /[\s\\]/.test(value)) return
  // Literal login-page selector only. Do not decode, strip, forward other parameters
  // or accept fragments, signed URLs, OTP links, redirects, or repeated selectors.
  const queryAt = value.search(/[?#]/)
  if (plain && queryAt !== -1 && value.slice(queryAt) !== '?p=login') return
  try {
    const url = new URL(value)
    const allowHttp = allowsHttpSites(allowed)
    return validOrigin(url, allowHttp) && isSiteAllowed(url.origin, allowed) ? url : undefined
  } catch { return }
}

/** 解析并校验可选的上游 HTTP 代理（如本机 `http://127.0.0.1:7890`）。 */
export function parseUpstreamProxy(raw?: string): { host: string; port: number; authHeader?: string } | undefined {
  const trimmed = raw?.trim()
  if (!trimmed || /^(?:off|none|direct|false|0)$/i.test(trimmed)) return undefined
  try {
    const u = new URL(trimmed)
    if (u.protocol !== 'http:') return undefined
    const port = u.port ? Number(u.port) : 80
    if (!Number.isInteger(port) || port < 1 || port > 65535 || !u.hostname) return undefined
    const authHeader = u.username || u.password
      ? `Basic ${Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`).toString('base64')}`
      : undefined
    return { host: u.hostname, port, ...(authHeader ? { authHeader } : {}) }
  } catch { return undefined }
}

/** 通过上游 HTTP 代理建立到 `target:443` 的 CONNECT 隧道（用于主机 mihomo 等代理环境）。 */
function dialViaUpstreamProxy(
  proxy: { host: string; port: number; authHeader?: string },
  target: string,
  client: Duplex,
  initial: Buffer,
  isClosed: () => boolean,
  remember: (s: Socket) => void,
) {
  const upstream = connect(proxy.port, proxy.host)
  remember(upstream)
  client.once('close', () => upstream.destroy())
  upstream.once('close', () => client.destroy())

  let settled = false
  let head = Buffer.alloc(0)

  const onData = (chunk: Buffer) => {
    if (settled) return
    head = Buffer.concat([head, chunk])
    if (head.length > 16_384) { upstream.destroy(); client.destroy(); return }
    const sep = head.indexOf('\r\n\r\n')
    if (sep === -1) return
    settled = true
    upstream.off('data', onData)
    const statusLine = head.subarray(0, head.indexOf('\r\n')).toString('latin1')
    if (!/^HTTP\/1\.[01]\s+200\b/i.test(statusLine) || isClosed() || client.destroyed) {
      upstream.destroy()
      client.destroy()
      return
    }
    const rest = head.subarray(sep + 4)
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    if (rest.length) client.write(rest)
    if (initial.length) upstream.write(initial)
    client.pipe(upstream).pipe(client)
  }

  upstream.on('data', onData)
  upstream.once('connect', () => {
    if (isClosed() || client.destroyed) return upstream.destroy()
    const lines = [
      `CONNECT ${target}:443 HTTP/1.1`,
      `Host: ${target}:443`,
      ...(proxy.authHeader ? [`Proxy-Authorization: ${proxy.authHeader}`] : []),
      'Proxy-Connection: keep-alive',
      '',
      '',
    ]
    upstream.write(lines.join('\r\n'))
  })
}

// A loopback-only proxy relay, not a CDP port. Never decrypts TLS, follows redirects,
// logs headers or forwards intranet/IP targets. Supports optional upstream HTTP proxy
// (e.g. local mihomo 127.0.0.1:7890) and public HTTP when explicitly enabled.
export async function openRelay(allowed: Set<string> | (() => Set<string>), options?: { upstreamProxy?: string }) {
  const upstream = parseUpstreamProxy(options?.upstreamProxy)
  const currentSites = () => (typeof allowed === 'function' ? allowed() : allowed)
  const sockets = new Set<Socket>()
  let closed = false
  const remember = (s: Socket) => {
    sockets.add(s)
    s.on('close', () => sockets.delete(s))
    s.on('error', () => s.destroy())
    s.setTimeout(45_000, () => s.destroy())
  }
  const server = createServer((req, res) => {
    // 仅当显式启用公网 HTTP 且目标为合法公网 HTTP 源时才转发明文 HTTP 请求
    const activeSites = currentSites()
    if (!allowsHttpSites(activeSites) || !req.url) {
      res.writeHead(403).end()
      return
    }
    let parsed: URL
    try { parsed = new URL(req.url) } catch { res.writeHead(403).end(); return }
    if (parsed.protocol !== 'http:' || !validOrigin(parsed, true) || !isSiteAllowed(parsed.origin, activeSites)) {
      res.writeHead(403).end()
      return
    }
    const headers: Record<string, string | string[] | undefined> = { ...req.headers }
    delete headers['proxy-connection']
    delete headers['proxy-authorization']

    const forwardTo = (host: string, port: number, path: string, extraHeaders?: Record<string, string>) => {
      if (closed || res.destroyed) return
      const proxyReq = httpRequest({
        host,
        port,
        method: req.method,
        path,
        headers: { ...headers, host: parsed.host, ...extraHeaders },
        timeout: 45_000,
      }, proxyRes => {
        if (closed || res.destroyed) { proxyRes.destroy(); return }
        res.writeHead(proxyRes.statusCode ?? 502, proxyRes.headers)
        proxyRes.pipe(res)
      })
      proxyReq.on('error', () => {
        if (!res.headersSent) res.writeHead(502).end()
        else res.destroy()
      })
      proxyReq.on('timeout', () => { proxyReq.destroy() })
      req.pipe(proxyReq)
    }

    if (upstream) {
      forwardTo(
        upstream.host,
        upstream.port,
        parsed.href,
        upstream.authHeader ? { 'proxy-authorization': upstream.authHeader } : undefined,
      )
      return
    }

    void lookup(parsed.hostname, { family: 4, all: true }).then(records => {
      if (closed || res.destroyed || !records.length || !records.every(r => publicIPv4(r.address))) {
        if (!res.headersSent) res.writeHead(403).end()
        return
      }
      forwardTo(records[0]!.address, 80, `${parsed.pathname}${parsed.search}`)
    }).catch(() => {
      if (!res.headersSent) res.writeHead(502).end()
    })
  })
  server.on('connection', remember)
  server.on('connect', async (req, client, initial) => {
    const target = /^([a-z0-9.-]+):443$/i.exec(req.url ?? '')?.[1]?.toLowerCase()
    if (!target || !validPublicHostname(target) || !isSiteAllowed('https://' + target, currentSites())) return client.destroy()
    if (upstream) {
      dialViaUpstreamProxy(upstream, target, client, initial, () => closed, remember)
      return
    }
    try {
      const records = await lookup(target, { family: 4, all: true })
      if (closed || client.destroyed || !records.length || !records.every(r => publicIPv4(r.address))) return client.destroy()
      const remote = connect(443, records[0]!.address)
      remember(remote)
      client.once('close', () => remote.destroy())
      remote.once('close', () => client.destroy())
      remote.once('connect', () => {
        if (closed || client.destroyed) return remote.destroy()
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        if (initial.length) remote.write(initial)
        client.pipe(remote).pipe(client)
      })
    } catch { client.destroy() }
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address()
  if (!address || typeof address === 'string') { server.close(); throw new Error('浏览器网络未就绪') }
  return {
    server: 'http://127.0.0.1:' + address.port,
    close() {
      if (closed) return
      closed = true
      server.close()
      for (const s of sockets) s.destroy()
    },
  }
}
