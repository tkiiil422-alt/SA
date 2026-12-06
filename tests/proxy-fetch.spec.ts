import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import {
  buildProxyEnv,
  createProxyFetch,
  DEFAULT_PROXY_SETTINGS,
  formatProxyError,
  parseLocalProxyPort,
  probeMihomoProxy,
  scrubProxyUrl,
  shouldBypassProxy,
} from '../src/net/proxy-fetch.ts'

const servers: Server[] = []

afterEach(async () => {
  for (const s of servers.splice(0)) {
    await new Promise<void>(resolve => s.close(() => resolve()))
  }
})

describe('proxy-fetch & FlClash/Mihomo helper', () => {
  it('matches noProxy rules accurately (localhost, CIDR, suffixes)', () => {
    const noProxy = '127.0.0.1,localhost,::1,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,.local,internal.corp'
    expect(shouldBypassProxy('127.0.0.1', noProxy)).toBe(true)
    expect(shouldBypassProxy('127.0.1.1', noProxy)).toBe(true)
    expect(shouldBypassProxy('localhost', noProxy)).toBe(true)
    expect(shouldBypassProxy('::1', noProxy)).toBe(true)
    expect(shouldBypassProxy('192.168.31.66', noProxy)).toBe(true)
    expect(shouldBypassProxy('10.2.3.4', noProxy)).toBe(true)
    expect(shouldBypassProxy('172.20.1.5', noProxy)).toBe(true)
    expect(shouldBypassProxy('172.32.0.1', noProxy)).toBe(false)
    expect(shouldBypassProxy('nas.local', noProxy)).toBe(true)
    expect(shouldBypassProxy('api.internal.corp', noProxy)).toBe(true)
    expect(shouldBypassProxy('api.github.com', noProxy)).toBe(false)
    expect(shouldBypassProxy('www.google.com', noProxy)).toBe(false)
  })

  it('builds proxy environment maps and parses local ports safely', () => {
    expect(buildProxyEnv({ enabled: false, url: 'http://127.0.0.1:7890', noProxy: '' })).toEqual({})
    expect(buildProxyEnv({ enabled: true, url: 'http://127.0.0.1:7890', noProxy: 'localhost' })).toEqual({
      HTTP_PROXY: 'http://127.0.0.1:7890',
      HTTPS_PROXY: 'http://127.0.0.1:7890',
      ALL_PROXY: 'http://127.0.0.1:7890',
      http_proxy: 'http://127.0.0.1:7890',
      https_proxy: 'http://127.0.0.1:7890',
      all_proxy: 'http://127.0.0.1:7890',
      NO_PROXY: 'localhost',
      no_proxy: 'localhost',
    })
    expect(parseLocalProxyPort('http://127.0.0.1:7890')).toBe(7890)
    expect(parseLocalProxyPort('http://localhost:8888')).toBe(8888)
    expect(parseLocalProxyPort('http://192.168.31.66:7890')).toBeUndefined()
    expect(scrubProxyUrl('failed via http://user:secretpw@127.0.0.1:7890', 'http://user:secretpw@127.0.0.1:7890')).not.toContain('secretpw')
  })

  it('routes non-bypassed HTTP requests through proxy and bypasses noProxy targets', async () => {
    let seenProxyUrl = ''
    let seenProxyAuth = ''
    const proxyServer = createServer((req, res) => {
      seenProxyUrl = req.url ?? ''
      seenProxyAuth = String(req.headers['proxy-authorization'] ?? '')
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ proxied: true, target: req.url }))
    })
    servers.push(proxyServer)
    await new Promise<void>(resolve => proxyServer.listen(0, '127.0.0.1', resolve))
    const proxyPort = (proxyServer.address() as AddressInfo).port

    let directHit = false
    const directServer = createServer((_req, res) => {
      directHit = true
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ direct: true }))
    })
    servers.push(directServer)
    await new Promise<void>(resolve => directServer.listen(0, '127.0.0.1', resolve))
    const directPort = (directServer.address() as AddressInfo).port

    const proxyFetch = createProxyFetch(() => ({
      enabled: true,
      url: `http://alice:pass123@127.0.0.1:${proxyPort}`,
      noProxy: '127.0.0.1,localhost',
    }))

    // 目标域名 http://example.invalid 不在 noProxy，必须走代理
    const proxiedRes = await proxyFetch('http://example.invalid/ping')
    expect(proxiedRes.status).toBe(200)
    expect(await proxiedRes.json()).toEqual({ proxied: true, target: 'http://example.invalid/ping' })
    expect(seenProxyUrl).toBe('http://example.invalid/ping')
    expect(seenProxyAuth).toBe(`Basic ${Buffer.from('alice:pass123').toString('base64')}`)

    // 127.0.0.1 命中 noProxy，必须直连
    const directRes = await proxyFetch(`http://127.0.0.1:${directPort}/local`)
    expect(directRes.status).toBe(200)
    expect(await directRes.json()).toEqual({ direct: true })
    expect(directHit).toBe(true)
  })

  it('probes Mihomo controller summary without exposing sensitive fields', async () => {
    const controller = createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      if (req.url === '/version') {
        res.end(JSON.stringify({ version: 'v1.19.34' }))
        return
      }
      if (req.url === '/configs') {
        res.end(JSON.stringify({ mode: 'rule', 'mixed-port': 7890 }))
        return
      }
      if (req.url === '/proxies') {
        res.end(JSON.stringify({
          proxies: {
            Proxy: { type: 'Selector', now: 'JP-01', all: ['JP-01', 'SG-02'] },
            DirectNode: { type: 'Direct', now: '' },
          },
        }))
        return
      }
      res.end('{}')
    })
    servers.push(controller)
    await new Promise<void>(resolve => controller.listen(0, '127.0.0.1', resolve))
    const ctrlPort = (controller.address() as AddressInfo).port

    const fakeFetch: typeof fetch = async input => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.startsWith(`http://127.0.0.1:${ctrlPort}`)) return globalThis.fetch(input)
      return new Response('', { status: url.includes('204') ? 204 : 200 })
    }

    const res = await probeMihomoProxy({
      ...DEFAULT_PROXY_SETTINGS,
      enabled: true,
      controllerUrl: `http://127.0.0.1:${ctrlPort}`,
    }, { fetch: fakeFetch })

    expect(res.ok).toBe(true)
    expect(res.details.controllerReachable).toBe(true)
    expect(res.details.version).toBe('v1.19.34')
    expect(res.details.mode).toBe('rule')
    expect(res.details.groups).toEqual([{ name: 'Proxy', type: 'Selector', now: 'JP-01', count: 2, all: ['JP-01', 'SG-02'] }])
  })

  it('sends HTTP CONNECT for https:// requests, sets default User-Agent, and extracts AggregateError details', async () => {
    let connectAuthority = ''
    let seenUserAgent = ''
    const httpProxy = createServer((req, res) => {
      seenUserAgent = String(req.headers['user-agent'] ?? '')
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, ua: seenUserAgent }))
    })
    httpProxy.on('connect', (req, clientSocket) => {
      connectAuthority = req.url ?? ''
      // 模拟被拒绝隧道以确认 https:// 走的是代理 CONNECT 而非直连目标
      clientSocket.write('HTTP/1.1 503 Tunnel Test\r\n\r\n')
      clientSocket.destroy()
    })
    servers.push(httpProxy)
    await new Promise<void>(resolve => httpProxy.listen(0, '127.0.0.1', resolve))
    const proxyPort = (httpProxy.address() as AddressInfo).port

    const proxyFetch = createProxyFetch(() => ({
      enabled: true,
      url: `http://127.0.0.1:${proxyPort}`,
      noProxy: '127.0.0.1,localhost',
    }))

    const plainRes = await proxyFetch('http://example.invalid/ua')
    expect(plainRes.status).toBe(200)
    expect(seenUserAgent).toBe('superagent/0.1')

    await expect(proxyFetch('https://example.invalid/ping')).rejects.toThrow(/503/)
    expect(connectAuthority).toBe('example.invalid:443')

    const agg = new AggregateError([new Error('connect ETIMEDOUT 1.2.3.4:443'), new Error('connect ENETUNREACH ::1:443')], '')
    const msg = formatProxyError(agg, 'http://u:secret@127.0.0.1:7890')
    expect(msg).toContain('ETIMEDOUT')
    expect(msg).toContain('ENETUNREACH')
  })
})
