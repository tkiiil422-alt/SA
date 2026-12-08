/**
 * 本地受控 TLS MITM 代理与私有根 CA 生成器（`LocalProviderProxy`）。
 *
 * 架构与安全设计：
 * - 零外部 `openssl` 二进制依赖，纯 `node:crypto` + ASN.1 DER 生成 ECDSA P-256 私有根 CA 与按域名动态签发的叶子证书；
 * - 根 CA 仅落盘于 `<stateDir>/proxy-ca/`，私钥文件权限严格设为 `0o600`；
 * - 代理仅监听 `127.0.0.1`，绝不暴露至公网网卡；
 * - 仅拦截策略名单内的官方 API 域名（如 `api.anthropic.com`、`api.openai.com`、`generativelanguage.googleapis.com`），
 *   非拦截域名走透明 TCP 隧道直连（或复用宿主机 `options.proxy` 上游代理链）；
 * - 拦截请求后按工具绑定的服务商校验协议兼容性、执行 `modelOverride` 模型名映射、替换真实认证头并流式转发至三方上游
 *   （当配置了宿主机 `options.proxy` 时自动串联上游 HTTP CONNECT 代理链）。
 */
import { createHash, createSign, generateKeyPairSync, randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import {
  Agent as HttpAgent,
  createServer as createHttpServer,
  request as httpRequest,
  type ClientRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server as HttpServer,
  type ServerResponse,
} from 'node:http'
import { request as httpsRequest } from 'node:https'
import { connect as netConnect, isIP, type Socket } from 'node:net'
import { join } from 'node:path'
import { connect as tlsConnect, createSecureContext, TLSSocket, type SecureContext } from 'node:tls'
import type { Provider } from '../admin/options.ts'
import { shouldBypassProxy, type ProxySettings } from '../net/proxy-fetch.ts'
import type { SyncToolId } from '../shared/api-types.ts'
import { isProviderApiCompatibleWithTool, normalizeSyncToolId } from './sync-service.ts'

export const DEFAULT_INTERCEPT_DOMAINS: readonly string[] = [
  'api.anthropic.com',
  'api.openai.com',
  'generativelanguage.googleapis.com',
] as const

export const DOMAIN_DEFAULT_TOOL: Record<string, SyncToolId> = {
  'api.anthropic.com': 'claude-code',
  'api.openai.com': 'codex',
  'generativelanguage.googleapis.com': 'agy',
}

/* ==================== 纯 Node.js ASN.1 DER & X.509 v3 证书生成 ==================== */

function encodeDerLength(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len])
  const bytes: number[] = []
  let tmp = len
  while (tmp > 0) {
    bytes.unshift(tmp & 0xff)
    tmp >>= 8
  }
  return Buffer.from([0x80 | bytes.length, ...bytes])
}

function derTag(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), encodeDerLength(content.length), content])
}

function derSeq(...items: Buffer[]): Buffer {
  return derTag(0x30, Buffer.concat(items))
}

function derSet(...items: Buffer[]): Buffer {
  return derTag(0x31, Buffer.concat(items))
}

function derInt(bufOrNum: Buffer | number): Buffer {
  let buf = typeof bufOrNum === 'number'
    ? Buffer.from(bufOrNum === 0 ? [0] : (() => {
        const out: number[] = []
        let v = bufOrNum
        while (v > 0) { out.unshift(v & 0xff); v >>= 8 }
        return out
      })())
    : Buffer.from(bufOrNum)
  // 去除多余前导 0，若最高位为 1 则补 0x00 保证正整数编码
  while (buf.length > 1 && buf[0] === 0 && (buf[1]! & 0x80) === 0) {
    buf = buf.subarray(1)
  }
  if (buf.length === 0 || (buf[0]! & 0x80) !== 0) {
    buf = Buffer.concat([Buffer.from([0]), buf])
  }
  return derTag(0x02, buf)
}

function derBitString(buf: Buffer, unusedBits = 0): Buffer {
  return derTag(0x03, Buffer.concat([Buffer.from([unusedBits]), buf]))
}

function derOctetString(buf: Buffer): Buffer {
  return derTag(0x04, buf)
}

function derOid(oid: string): Buffer {
  const parts = oid.split('.').map(Number)
  const out: number[] = [parts[0]! * 40 + parts[1]!]
  for (let i = 2; i < parts.length; i += 1) {
    let val = parts[i]!
    if (val === 0) {
      out.push(0)
      continue
    }
    const enc: number[] = []
    while (val > 0) {
      enc.unshift(val & 0x7f)
      val >>>= 7
    }
    for (let j = 0; j < enc.length - 1; j += 1) {
      enc[j]! |= 0x80
    }
    out.push(...enc)
  }
  return derTag(0x06, Buffer.from(out))
}

function derUtcTime(date: Date): Buffer {
  const pad = (n: number): string => String(n).padStart(2, '0')
  const yy = pad(date.getUTCFullYear() % 100)
  const mm = pad(date.getUTCMonth() + 1)
  const dd = pad(date.getUTCDate())
  const hh = pad(date.getUTCHours())
  const mi = pad(date.getUTCMinutes())
  const ss = pad(date.getUTCSeconds())
  return derTag(0x17, Buffer.from(`${yy}${mm}${dd}${hh}${mi}${ss}Z`, 'ascii'))
}

function derUtf8(text: string): Buffer {
  return derTag(0x0c, Buffer.from(text, 'utf8'))
}

function derBool(val: boolean): Buffer {
  return derTag(0x01, Buffer.from([val ? 0xff : 0x00]))
}

function derExplicit(tagNum: number, inner: Buffer): Buffer {
  return derTag(0xa0 | tagNum, inner)
}

function derToPem(label: string, der: Buffer): string {
  const b64 = der.toString('base64')
  const lines: string[] = []
  for (let i = 0; i < b64.length; i += 64) {
    lines.push(b64.slice(i, i + 64))
  }
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`
}

function buildName(cn: string, org = 'Ghosyn Local Proxy'): Buffer {
  return derSeq(
    derSet(derSeq(derOid('2.5.4.10'), derUtf8(org))),
    derSet(derSeq(derOid('2.5.4.3'), derUtf8(cn))),
  )
}

function buildExtension(oid: string, critical: boolean, valueDer: Buffer): Buffer {
  return critical
    ? derSeq(derOid(oid), derBool(true), derOctetString(valueDer))
    : derSeq(derOid(oid), derOctetString(valueDer))
}

function ipv4ToBytes(ip: string): Buffer {
  return Buffer.from(ip.split('.').map(Number))
}

function signX509Tbs(tbsDer: Buffer, issuerKeyPem: string): Buffer {
  const signer = createSign('SHA256')
  signer.update(tbsDer)
  signer.end()
  const sig = signer.sign(issuerKeyPem)
  // ecdsa-with-SHA256 OID: 1.2.840.10045.4.3.2
  const sigAlg = derSeq(derOid('1.2.840.10045.4.3.2'))
  return derSeq(tbsDer, sigAlg, derBitString(sig, 0))
}

function spkiSubjectKeyId(spkiDer: Buffer): Buffer {
  return createHash('sha1').update(spkiDer).digest()
}

export interface CaBundle {
  certPem: string
  keyPem: string
  certPath: string
  keyPath: string
}

function generateCaCertificate(): { certPem: string; keyPem: string } {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' }) as Buffer

  const now = new Date()
  const notBefore = new Date(now.getTime() - 60_000)
  const notAfter = new Date(now.getTime() + 10 * 365 * 86_400_000)
  const serial = randomBytes(16)
  serial[0] = serial[0]! & 0x7f
  if (serial[0] === 0) serial[0] = 1

  const name = buildName('Ghosyn Local Root CA')
  const sigAlg = derSeq(derOid('1.2.840.10045.4.3.2'))
  const ski = spkiSubjectKeyId(spkiDer)

  const extensions = derSeq(
    // basicConstraints: CA=TRUE
    buildExtension('2.5.29.19', true, derSeq(derBool(true))),
    // keyUsage: digitalSignature(0) + keyCertSign(5) + cRLSign(6) -> bitmask 0x86 (unused=1)
    buildExtension('2.5.29.15', true, derBitString(Buffer.from([0x86]), 1)),
    // subjectKeyIdentifier
    buildExtension('2.5.29.14', false, derOctetString(ski)),
  )

  const tbs = derSeq(
    derExplicit(0, derInt(2)), // v3
    derInt(serial),
    sigAlg,
    name,
    derSeq(derUtcTime(notBefore), derUtcTime(notAfter)),
    name,
    spkiDer,
    derExplicit(3, extensions),
  )

  const certDer = signX509Tbs(tbs, keyPem)
  return { certPem: derToPem('CERTIFICATE', certDer), keyPem }
}

function generateLeafCertificate(hostname: string, caCertPem: string, caKeyPem: string): { certPem: string; keyPem: string } {
  void caCertPem
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' }) as Buffer

  const now = new Date()
  const notBefore = new Date(now.getTime() - 60_000)
  const notAfter = new Date(now.getTime() + 365 * 86_400_000)
  const serial = randomBytes(16)
  serial[0] = serial[0]! & 0x7f
  if (serial[0] === 0) serial[0] = 2

  const issuer = buildName('Ghosyn Local Root CA')
  const subject = buildName(hostname)
  const sigAlg = derSeq(derOid('1.2.840.10045.4.3.2'))

  const sanEntries: Buffer[] = []
  if (isIP(hostname) === 4) {
    sanEntries.push(derTag(0x87, ipv4ToBytes(hostname)))
  } else {
    sanEntries.push(derTag(0x82, Buffer.from(hostname, 'ascii')))
  }

  const extensions = derSeq(
    // basicConstraints: CA=FALSE
    buildExtension('2.5.29.19', true, derSeq()),
    // keyUsage: digitalSignature(0) + keyEncipherment(2) -> 0xA0 (unused=5)
    buildExtension('2.5.29.15', true, derBitString(Buffer.from([0xa0]), 5)),
    // extKeyUsage: id-kp-serverAuth (1.3.6.1.5.5.7.3.1)
    buildExtension('2.5.29.37', false, derSeq(derOid('1.3.6.1.5.5.7.3.1'))),
    // subjectAltName
    buildExtension('2.5.29.17', false, derSeq(...sanEntries)),
  )

  const tbs = derSeq(
    derExplicit(0, derInt(2)),
    derInt(serial),
    sigAlg,
    issuer,
    derSeq(derUtcTime(notBefore), derUtcTime(notAfter)),
    subject,
    spkiDer,
    derExplicit(3, extensions),
  )

  const certDer = signX509Tbs(tbs, caKeyPem)
  return { certPem: derToPem('CERTIFICATE', certDer), keyPem }
}

function writeSecretFileAtomic(filePath: string, content: string): void {
  const dir = join(filePath, '..')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const tmp = `${filePath}.${process.pid}.${randomBytes(5).toString('hex')}.tmp`
  try {
    writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 })
    renameSync(tmp, filePath)
    try { chmodSync(filePath, 0o600) } catch { /* Windows 下忽略 chmod */ }
  } catch (err) {
    try { unlinkSync(tmp) } catch { /* ignore */ }
    throw err
  }
}

/** 确保 `<stateDir>/proxy-ca/` 下存在本地私有根 CA，返回路径与 PEM 内容。 */
export function ensureLocalProxyCa(stateDir: string): CaBundle {
  const caDir = join(stateDir, 'proxy-ca')
  const certPath = join(caDir, 'ca.crt')
  const keyPath = join(caDir, 'ca.key')
  if (existsSync(certPath) && existsSync(keyPath)) {
    try {
      const certPem = readFileSync(certPath, 'utf8')
      const keyPem = readFileSync(keyPath, 'utf8')
      if (certPem.includes('BEGIN CERTIFICATE') && keyPem.includes('BEGIN PRIVATE KEY')) {
        return { certPem, keyPem, certPath, keyPath }
      }
    } catch { /* 重新生成 */ }
  }
  mkdirSync(caDir, { recursive: true, mode: 0o700 })
  const generated = generateCaCertificate()
  writeSecretFileAtomic(certPath, generated.certPem)
  writeSecretFileAtomic(keyPath, generated.keyPem)
  return { certPem: generated.certPem, keyPem: generated.keyPem, certPath, keyPath }
}

/* ==================== 本地受控 TLS MITM 代理 ==================== */

export interface ProxyRouteTarget {
  toolId: SyncToolId
  provider: Provider
  defaultModel?: string
  modelOverride?: Record<string, string>
  sessionId?: string
}

export interface InterceptEvent {
  at: string
  host: string
  method: string
  path: string
  toolId: SyncToolId
  providerId: string
  originalModel?: string
  mappedModel?: string
  upstreamUrl: string
  viaUpstreamProxy: boolean
  status: number
}

export interface LocalProviderProxyOptions {
  stateDir: string
  /** 需要拦截的官方 API 域名列表（默认包含 Anthropic / OpenAI / Gemini 官方域名）。 */
  interceptDomains?: readonly string[]
  /** 按目标域名或代理凭据解析转发目标服务商及模型映射。 */
  resolveTarget: (ctx: {
    host: string
    path: string
    toolHint?: SyncToolId
    headers: IncomingHttpHeaders
  }) => ProxyRouteTarget | undefined
  /** 可选读取宿主机出站代理（`options.proxy`），当启用时复用上游代理链。 */
  getUpstreamProxy?: () => Pick<ProxySettings, 'enabled' | 'url' | 'noProxy'> | undefined
  /** 可选测试钩子：自定义 TLS 隧道连接（默认直连或走上游代理）。 */
  onIntercepted?: (event: InterceptEvent) => void
  onError?: (err: unknown) => void
  /** 建立直连或上游隧道连接超时（毫秒，默认 15000）。 */
  connectTimeoutMs?: number
  /** 上游转发单次请求超时（毫秒，默认 120000）。 */
  requestTimeoutMs?: number
}

const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade', 'host',
])

const CREDENTIAL_HEADERS = new Set([
  'authorization',
  'x-api-key',
  'x-goog-api-key',
])

function parseProxyAuthToolHint(proxyAuthHeader: string | undefined): SyncToolId | undefined {
  if (!proxyAuthHeader) return undefined
  const m = /^\s*Basic\s+([A-Za-z0-9+/=]+)\s*$/i.exec(proxyAuthHeader)
  if (!m?.[1]) return undefined
  try {
    const decoded = Buffer.from(m[1], 'base64').toString('utf8')
    const user = decoded.split(':')[0] ?? ''
    return normalizeSyncToolId(user)
  } catch {
    return undefined
  }
}

function buildUpstreamUrl(baseUrl: string, requestPath: string): URL {
  const base = new URL(baseUrl)
  const incoming = new URL(requestPath || '/', 'http://proxy.invalid')
  const prefix = base.pathname.replace(/\/+$/, '')
  let suffix = incoming.pathname.startsWith('/') ? incoming.pathname : `/${incoming.pathname}`
  if (/\/v1$/i.test(prefix) && /^\/v1(?:\/|$)/i.test(suffix)) {
    suffix = suffix.slice('/v1'.length) || '/'
  }
  base.pathname = `${prefix}${suffix}`
  const merged = new URLSearchParams()
  const incomingNames = new Set([...incoming.searchParams.keys()])
  for (const [k, v] of base.searchParams) if (!incomingNames.has(k)) merged.append(k, v)
  for (const [k, v] of incoming.searchParams) merged.append(k, v)
  base.search = merged.toString()
  return base
}

function readStreamBody(req: IncomingMessage, maxBytes = 16 * 1024 * 1024): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    req.on('data', (c: Buffer) => {
      total += c.length
      if (total > maxBytes) {
        reject(new Error('请求体超过本地代理上限'))
        req.destroy()
        return
      }
      chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

function sendProxyJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent || res.destroyed) return
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(payload)),
  })
  res.end(payload)
}

function checkRequestPathProtocolCompatibility(
  pathWithQuery: string,
  api: Provider['api'],
): string | undefined {
  let pathname: string
  try {
    pathname = new URL(pathWithQuery || '/', 'http://proxy.invalid').pathname.toLowerCase()
  } catch {
    return undefined
  }
  if (/^\/(?:v1\/)?messages(?:\/|$)/.test(pathname) || /^\/(?:v1\/)?complete(?:\/|$)/.test(pathname)) {
    if (api !== 'anthropic-messages') {
      return `请求路径 ${pathname} 为 Anthropic Messages 协议，与目标服务商协议（${api}）不匹配`
    }
  } else if (/^\/(?:v1\/)?responses(?:\/|$)/.test(pathname)) {
    if (api !== 'openai-responses') {
      return `请求路径 ${pathname} 为 OpenAI Responses 协议，与目标服务商协议（${api}）不匹配`
    }
  } else if (/^\/(?:v1\/)?chat\/completions(?:\/|$)/.test(pathname)) {
    if (api !== 'openai-completions') {
      return `请求路径 ${pathname} 为 OpenAI Chat Completions 协议，与目标服务商协议（${api}）不匹配`
    }
  }
  return undefined
}

function connectViaUpstreamProxy(
  upstreamProxyUrl: string,
  targetHost: string,
  targetPort: number,
  connectTimeoutMs = 15_000,
): Promise<Socket> {
  const proxy = new URL(upstreamProxyUrl)
  const proxyHost = proxy.hostname.replace(/^\[|\]$/g, '')
  const proxyPort = proxy.port ? Number(proxy.port) : (proxy.protocol === 'https:' ? 443 : 80)
  const auth = (proxy.username || proxy.password)
    ? `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString('base64')}`
    : undefined
  const authority = `${targetHost}:${targetPort}`

  return new Promise((resolve, reject) => {
    let settled = false
    const req = httpRequest({
      hostname: proxyHost,
      port: proxyPort,
      method: 'CONNECT',
      path: authority,
      headers: {
        host: authority,
        ...(auth ? { 'proxy-authorization': auth } : {}),
      },
      agent: false,
    })
    req.setTimeout(connectTimeoutMs, () => {
      if (settled) return
      settled = true
      req.destroy(new Error(`上游代理 CONNECT 超时（${connectTimeoutMs}ms）`))
    })
    req.once('error', err => {
      if (settled) return
      settled = true
      reject(err)
    })
    req.once('connect', (res, socket, head) => {
      if (settled) {
        socket.destroy()
        return
      }
      settled = true
      req.setTimeout(0)
      if (res.statusCode !== 200) {
        socket.destroy()
        reject(new Error(`上游代理 CONNECT 隧道失败（HTTP ${res.statusCode ?? 0}）`))
        return
      }
      if (head.length > 0) socket.unshift(head)
      resolve(socket)
    })
    req.end()
  })
}

/**
 * 本地受控 TLS MITM 代理服务器。
 * 仅监听 `127.0.0.1`，用于将策略名单内官方 API 域名请求透明拦截、校验协议、映射模型并转发至三方服务商。
 */
export class LocalProviderProxy {
  private readonly ca: CaBundle
  private readonly interceptSet: Set<string>
  private readonly leafContexts = new Map<string, SecureContext>()
  private readonly outerServer: HttpServer
  private readonly innerMitmServer: HttpServer
  private readonly socketToolHints = new WeakMap<Socket, SyncToolId>()
  private readonly socketHosts = new WeakMap<Socket, string>()
  private readonly activeSockets = new Set<Socket | TLSSocket>()
  private readonly activeUpstreamReqs = new Set<ClientRequest>()
  private readonly connectTimeoutMs: number
  private readonly requestTimeoutMs: number
  private boundPort = 0

  constructor(private readonly opts: LocalProviderProxyOptions) {
    this.ca = ensureLocalProxyCa(opts.stateDir)
    this.connectTimeoutMs = opts.connectTimeoutMs ?? 15_000
    this.requestTimeoutMs = opts.requestTimeoutMs ?? 120_000
    const domains = opts.interceptDomains ?? DEFAULT_INTERCEPT_DOMAINS
    this.interceptSet = new Set(domains.map(d => d.trim().toLowerCase()).filter(Boolean))

    this.innerMitmServer = createHttpServer((req, res) => {
      void this.handleInterceptedRequest(req, res)
    })
    this.innerMitmServer.on('error', err => this.opts.onError?.(err))

    this.outerServer = createHttpServer((req, res) => {
      void this.handlePlainHttpProxy(req, res)
    })
    this.outerServer.on('connect', (req, clientSocket, head) => {
      void this.handleConnect(req, clientSocket as Socket, head)
    })
    this.outerServer.on('error', err => this.opts.onError?.(err))
  }

  private trackSocket<T extends Socket | TLSSocket>(sock: T): T {
    this.activeSockets.add(sock)
    sock.once('close', () => {
      this.activeSockets.delete(sock)
    })
    return sock
  }

  private trackUpstreamReq(req: ClientRequest): ClientRequest {
    this.activeUpstreamReqs.add(req)
    req.once('close', () => {
      this.activeUpstreamReqs.delete(req)
    })
    return req
  }

  get caCertPath(): string {
    return this.ca.certPath
  }

  get caCertPem(): string {
    return this.ca.certPem
  }

  get port(): number {
    return this.boundPort
  }

  get proxyUrl(): string {
    if (!this.boundPort) throw new Error('LocalProviderProxy 尚未启动监听')
    return `http://127.0.0.1:${this.boundPort}`
  }

  /** 生成供子进程消费的代理与局部 CA 信任环境变量。 */
  buildChildEnv(toolId?: SyncToolId): Record<string, string> {
    const authPart = toolId ? `${encodeURIComponent(toolId)}:ghosyn@` : ''
    const url = `http://${authPart}127.0.0.1:${this.boundPort}`
    return {
      HTTP_PROXY: url,
      HTTPS_PROXY: url,
      http_proxy: url,
      https_proxy: url,
      NO_PROXY: '127.0.0.1,localhost,::1',
      no_proxy: '127.0.0.1,localhost,::1',
      NODE_EXTRA_CA_CERTS: this.ca.certPath,
      SSL_CERT_FILE: this.ca.certPath,
      REQUESTS_CA_BUNDLE: this.ca.certPath,
      CURL_CA_BUNDLE: this.ca.certPath,
    }
  }

  async listen(port = 0): Promise<{ port: number; proxyUrl: string; caCertPath: string }> {
    if (this.boundPort > 0) {
      return { port: this.boundPort, proxyUrl: this.proxyUrl, caCertPath: this.ca.certPath }
    }
    await new Promise<void>((resolve, reject) => {
      this.outerServer.once('error', reject)
      this.outerServer.listen(port, '127.0.0.1', () => {
        this.outerServer.off('error', reject)
        const addr = this.outerServer.address()
        if (!addr || typeof addr === 'string') {
          reject(new Error('无法获取 LocalProviderProxy 监听端口'))
          return
        }
        this.boundPort = addr.port
        resolve()
      })
    })
    return { port: this.boundPort, proxyUrl: this.proxyUrl, caCertPath: this.ca.certPath }
  }

  async close(): Promise<void> {
    this.boundPort = 0
    for (const req of [...this.activeUpstreamReqs]) {
      try { req.destroy() } catch { /* ignore */ }
    }
    this.activeUpstreamReqs.clear()
    for (const sock of [...this.activeSockets]) {
      try { sock.destroy() } catch { /* ignore */ }
    }
    this.activeSockets.clear()
    this.innerMitmServer.closeAllConnections?.()
    this.outerServer.closeAllConnections?.()
    await Promise.all([
      new Promise<void>(resolve => {
        if (!this.outerServer.listening) {
          resolve()
          return
        }
        this.outerServer.close(() => resolve())
        this.outerServer.closeAllConnections?.()
      }),
      new Promise<void>(resolve => {
        if (!this.innerMitmServer.listening) {
          resolve()
          return
        }
        this.innerMitmServer.close(() => resolve())
        this.innerMitmServer.closeAllConnections?.()
      }),
    ])
  }

  private getSecureContext(hostname: string): SecureContext {
    const host = hostname.toLowerCase()
    const cached = this.leafContexts.get(host)
    if (cached) return cached
    const leaf = generateLeafCertificate(host, this.ca.certPem, this.ca.keyPem)
    const ctx = createSecureContext({
      key: leaf.keyPem,
      cert: `${leaf.certPem}${this.ca.certPem}`,
    })
    this.leafContexts.set(host, ctx)
    return ctx
  }

  private isInterceptDomain(hostname: string): boolean {
    return this.interceptSet.has(hostname.trim().toLowerCase())
  }

  private async handleConnect(req: IncomingMessage, clientSocket: Socket, head: Buffer): Promise<void> {
    this.trackSocket(clientSocket)
    const rawAuthority = req.url ?? ''
    const lastColon = rawAuthority.lastIndexOf(':')
    const host = (lastColon > 0 ? rawAuthority.slice(0, lastColon) : rawAuthority).replace(/^\[|\]$/g, '').trim()
    const port = lastColon > 0 ? Number(rawAuthority.slice(lastColon + 1)) || 443 : 443
    if (!host) {
      clientSocket.end('HTTP/1.1 400 Bad Request\r\n\r\n')
      return
    }

    if (!this.isInterceptDomain(host)) {
      // 非拦截域名：绝不解密/不截断，透明隧道直连或复用上游 options.proxy
      try {
        const upProxy = this.opts.getUpstreamProxy?.()
        const useUpstream = Boolean(
          upProxy?.enabled && upProxy.url.trim() && !shouldBypassProxy(host, upProxy.noProxy ?? ''),
        )
        const upstreamSocket = useUpstream
          ? await connectViaUpstreamProxy(upProxy!.url.trim(), host, port, this.connectTimeoutMs)
          : await new Promise<Socket>((resolve, reject) => {
              let settled = false
              const s = netConnect(port, host, () => {
                if (settled) return
                settled = true
                s.setTimeout(0)
                resolve(s)
              })
              s.setTimeout(this.connectTimeoutMs, () => {
                if (settled) return
                settled = true
                s.destroy(new Error(`直连 ${host}:${port} 超时`))
              })
              s.once('error', err => {
                if (settled) return
                settled = true
                reject(err)
              })
            })
        this.trackSocket(upstreamSocket)
        if (clientSocket.destroyed) {
          upstreamSocket.destroy()
          return
        }
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        if (head.length > 0) upstreamSocket.write(head)
        clientSocket.pipe(upstreamSocket)
        upstreamSocket.pipe(clientSocket)
        const teardown = (): void => {
          if (!upstreamSocket.destroyed) upstreamSocket.destroy()
          if (!clientSocket.destroyed) clientSocket.destroy()
        }
        clientSocket.once('error', teardown)
        upstreamSocket.once('error', teardown)
        clientSocket.once('close', teardown)
        upstreamSocket.once('close', teardown)
      } catch {
        if (!clientSocket.destroyed) clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n')
      }
      return
    }

    // 拦截目标域名：先写回 200 并把连发的加密 TLS ClientHello 退回原始 clientSocket，再包裹 TLSSocket
    const toolHint = parseProxyAuthToolHint(
      typeof req.headers['proxy-authorization'] === 'string' ? req.headers['proxy-authorization'] : undefined,
    )
    clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    try {
      if (head.length > 0) {
        clientSocket.unshift(head)
      }
      const secureContext = this.getSecureContext(host)
      const tlsSocket = this.trackSocket(new TLSSocket(clientSocket, {
        isServer: true,
        secureContext,
      }))
      if (toolHint) this.socketToolHints.set(tlsSocket, toolHint)
      this.socketHosts.set(tlsSocket, host)
      tlsSocket.on('error', err => {
        // 客户端未信任 CA 或发起 Cert Pinning 中断握手时静默清理
        this.opts.onError?.(err)
      })
      clientSocket.once('close', () => {
        if (!tlsSocket.destroyed) tlsSocket.destroy()
      })
      this.innerMitmServer.emit('connection', tlsSocket)
    } catch (err) {
      this.opts.onError?.(err)
      clientSocket.destroy()
    }
  }

  private async handlePlainHttpProxy(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let targetUrl: URL
    try {
      targetUrl = new URL(req.url ?? '')
    } catch {
      sendProxyJson(res, 400, { error: 'invalid_proxy_url', message: '无效的代理请求地址' })
      return
    }
    const host = targetUrl.hostname.toLowerCase()
    if (this.isInterceptDomain(host)) {
      await this.forwardToProvider(req, res, host, `${targetUrl.pathname}${targetUrl.search}`)
      return
    }
    // 非拦截明文 HTTP 请求透明直连或走上游代理
    const body = await readStreamBody(req).catch(() => undefined)
    if (body === undefined) {
      sendProxyJson(res, 413, { error: 'body_too_large', message: '请求体过大' })
      return
    }
    const upProxy = this.opts.getUpstreamProxy?.()
    const useUp = Boolean(upProxy?.enabled && upProxy.url.trim() && !shouldBypassProxy(host, upProxy.noProxy ?? ''))
    const proxyUrl = useUp ? new URL(upProxy!.url.trim()) : undefined
    const upReq = this.trackUpstreamReq(httpRequest({
      hostname: proxyUrl ? proxyUrl.hostname : host,
      port: proxyUrl ? (Number(proxyUrl.port) || 80) : (Number(targetUrl.port) || 80),
      method: req.method ?? 'GET',
      path: proxyUrl ? targetUrl.toString() : `${targetUrl.pathname}${targetUrl.search}`,
      headers: { ...req.headers, host: targetUrl.host },
    }, upRes => {
      res.writeHead(upRes.statusCode ?? 502, upRes.headers)
      upRes.pipe(res)
      const abortRes = (): void => {
        if (!res.destroyed) res.destroy()
      }
      upRes.on('error', abortRes)
      upRes.on('aborted', abortRes)
      upRes.on('close', () => {
        if (!upRes.complete) abortRes()
      })
    }))
    upReq.setTimeout(this.requestTimeoutMs, () => {
      upReq.destroy(new Error(`直连请求超时（${this.requestTimeoutMs}ms）`))
    })
    res.on('close', () => {
      if (!upReq.destroyed) upReq.destroy()
    })
    upReq.on('error', err => {
      if (res.headersSent) {
        if (!res.destroyed) res.destroy()
      } else {
        sendProxyJson(res, 502, { error: 'upstream_error', message: err.message })
      }
    })
    if (body.length > 0 && req.method !== 'GET' && req.method !== 'HEAD') upReq.write(body)
    upReq.end()
  }

  private async handleInterceptedRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const rawHost = this.socketHosts.get(req.socket)
      ?? (typeof req.headers.host === 'string' ? req.headers.host.split(':')[0] : '')
      ?? ''
    const host = rawHost.trim().toLowerCase()
    const toolHint = this.socketToolHints.get(req.socket)
    await this.forwardToProvider(req, res, host, req.url ?? '/', toolHint)
  }

  private async forwardToProvider(
    req: IncomingMessage,
    res: ServerResponse,
    host: string,
    pathWithQuery: string,
    toolHint?: SyncToolId,
  ): Promise<void> {
    const resolved = this.opts.resolveTarget({
      host,
      path: pathWithQuery,
      ...(toolHint ? { toolHint } : {}),
      headers: req.headers,
    })
    if (!resolved) {
      sendProxyJson(res, 502, {
        error: 'provider_not_bound',
        message: `未找到域名 ${host} 对应的三方服务商绑定配置`,
      })
      return
    }
    const { toolId, provider, defaultModel, modelOverride, sessionId } = resolved
    if (!isProviderApiCompatibleWithTool(toolId, provider.api)) {
      sendProxyJson(res, 400, {
        error: 'protocol_incompatible',
        message: `工具 ${toolId} 不兼容服务商「${provider.name}」协议（${provider.api}）`,
      })
      return
    }
    const pathCompatErr = checkRequestPathProtocolCompatibility(pathWithQuery, provider.api)
    if (pathCompatErr) {
      sendProxyJson(res, 400, {
        error: 'protocol_incompatible',
        message: pathCompatErr,
      })
      return
    }

    let body: Buffer
    try {
      body = await readStreamBody(req)
    } catch (err) {
      sendProxyJson(res, 413, { error: 'body_too_large', message: err instanceof Error ? err.message : String(err) })
      return
    }

    let originalModel: string | undefined
    let mappedModel: string | undefined
    if (body.length > 0 && (req.headers['content-type'] ?? '').toLowerCase().includes('json')) {
      try {
        const json = JSON.parse(body.toString('utf8')) as Record<string, unknown>
        if (json && typeof json === 'object' && typeof json.model === 'string') {
          originalModel = json.model
          const override = modelOverride?.[json.model] ?? modelOverride?.['*']
          if (override && override.trim()) {
            mappedModel = override.trim()
          } else if (defaultModel && !provider.models.some(m => m.id === json.model)) {
            mappedModel = defaultModel
          } else {
            mappedModel = json.model
          }
          if (mappedModel !== json.model) {
            json.model = mappedModel
            body = Buffer.from(JSON.stringify(json), 'utf8')
          }
        }
      } catch {
        // 非 JSON 请求体保持原样透传
      }
    }

    let upstreamUrl: URL
    try {
      upstreamUrl = buildUpstreamUrl(provider.baseUrl, pathWithQuery)
    } catch {
      sendProxyJson(res, 502, { error: 'invalid_provider_url', message: `服务商地址无效：${provider.baseUrl}` })
      return
    }

    const fwdHeaders: Record<string, string | string[]> = {}
    for (const [k, v] of Object.entries(req.headers)) {
      const lower = k.toLowerCase()
      if (v === undefined || HOP_BY_HOP.has(lower) || CREDENTIAL_HEADERS.has(lower)) continue
      fwdHeaders[lower] = v
    }
    fwdHeaders.host = upstreamUrl.host
    if (provider.api === 'anthropic-messages') {
      fwdHeaders['x-api-key'] = provider.apiKey
    } else {
      fwdHeaders.authorization = `Bearer ${provider.apiKey}`
    }
    if (provider.sessionHeader && sessionId) {
      fwdHeaders[provider.sessionHeader.toLowerCase()] = sessionId
    }
    if (body.length > 0) {
      fwdHeaders['content-length'] = String(body.byteLength)
    } else {
      delete fwdHeaders['content-length']
    }

    const upProxy = this.opts.getUpstreamProxy?.()
    const viaUpstreamProxy = Boolean(
      upProxy?.enabled
      && upProxy.url.trim()
      && !shouldBypassProxy(upstreamUrl.hostname, upProxy.noProxy ?? ''),
    )

    let tunnelSocket: Socket | TLSSocket | undefined
    let tunnelAgent: HttpAgent | undefined
    let clientClosed = false
    const cleanupTunnel = (): void => {
      try { tunnelAgent?.destroy() } catch { /* ignore */ }
      try { tunnelSocket?.destroy() } catch { /* ignore */ }
    }
    const failOrDestroyDownstream = (errCode: string, errMessage: string): void => {
      cleanupTunnel()
      if (res.headersSent) {
        if (!res.destroyed) res.destroy()
      } else {
        sendProxyJson(res, 502, { error: errCode, message: errMessage })
      }
    }
    const attachUpstreamLifecycle = (upReq: ClientRequest, errCode: string): void => {
      this.trackUpstreamReq(upReq)
      upReq.setTimeout(this.requestTimeoutMs, () => {
        upReq.destroy(new Error(`上游转发超时（${this.requestTimeoutMs}ms）`))
      })
      res.on('close', () => {
        clientClosed = true
        cleanupTunnel()
        if (!upReq.destroyed) upReq.destroy()
      })
      upReq.on('error', err => {
        failOrDestroyDownstream(errCode, err.message)
      })
    }
    const pipeUpstreamResponse = (upRes: IncomingMessage, isViaProxy: boolean): void => {
      if (clientClosed || res.destroyed) {
        upRes.destroy()
        cleanupTunnel()
        return
      }
      const status = upRes.statusCode ?? 502
      this.opts.onIntercepted?.({
        at: new Date().toISOString(),
        host,
        method: req.method ?? 'POST',
        path: pathWithQuery,
        toolId,
        providerId: provider.id,
        ...(originalModel ? { originalModel } : {}),
        ...(mappedModel ? { mappedModel } : {}),
        upstreamUrl: upstreamUrl.toString(),
        viaUpstreamProxy: isViaProxy,
        status,
      })
      res.writeHead(status, upRes.headers)
      upRes.pipe(res)
      const onStreamFail = (): void => {
        cleanupTunnel()
        if (!res.destroyed) res.destroy()
      }
      upRes.on('error', onStreamFail)
      upRes.on('aborted', onStreamFail)
      upRes.on('close', () => {
        if (!upRes.complete) onStreamFail()
      })
      upRes.on('end', cleanupTunnel)
    }

    try {
      const upHost = upstreamUrl.hostname.replace(/^\[|\]$/g, '')
      const upPort = upstreamUrl.port ? Number(upstreamUrl.port) : (upstreamUrl.protocol === 'https:' ? 443 : 80)

      if (viaUpstreamProxy) {
        if (upstreamUrl.protocol === 'https:') {
          const rawSock = await connectViaUpstreamProxy(upProxy!.url.trim(), upHost, upPort, this.connectTimeoutMs)
          this.trackSocket(rawSock)
          const tlsSock = await new Promise<TLSSocket>((resolve, reject) => {
            let settled = false
            const ts = tlsConnect({
              socket: rawSock,
              servername: upHost,
              ALPNProtocols: ['http/1.1'],
            })
            this.trackSocket(ts)
            ts.once('secureConnect', () => {
              if (settled) return
              settled = true
              resolve(ts)
            })
            ts.once('error', err => {
              if (settled) return
              settled = true
              reject(err)
            })
          })
          tunnelSocket = tlsSock
          class ProxyTunnelAgent extends HttpAgent {
            override createConnection(): TLSSocket {
              return tlsSock
            }
          }
          tunnelAgent = new ProxyTunnelAgent({ keepAlive: false, maxSockets: 1 })
        } else {
          // 明文 HTTP 经上游正向代理发送绝对 URI
          const proxyUrl = new URL(upProxy!.url.trim())
          const pAuth = (proxyUrl.username || proxyUrl.password)
            ? `Basic ${Buffer.from(`${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`).toString('base64')}`
            : undefined
          if (pAuth) fwdHeaders['proxy-authorization'] = pAuth
          const upReq = httpRequest({
            hostname: proxyUrl.hostname.replace(/^\[|\]$/g, ''),
            port: proxyUrl.port ? Number(proxyUrl.port) : 80,
            method: req.method ?? 'POST',
            path: upstreamUrl.toString(),
            headers: fwdHeaders,
            agent: false,
          }, upRes => pipeUpstreamResponse(upRes, true))
          attachUpstreamLifecycle(upReq, 'upstream_proxy_failed')
          if (body.length > 0 && req.method !== 'GET' && req.method !== 'HEAD') upReq.write(body)
          upReq.end()
          return
        }
      }

      const doReq = (upstreamUrl.protocol === 'https:' && !viaUpstreamProxy) ? httpsRequest : httpRequest
      const upReq = doReq({
        hostname: upHost,
        port: upPort,
        method: req.method ?? 'POST',
        path: `${upstreamUrl.pathname}${upstreamUrl.search}`,
        headers: fwdHeaders,
        agent: tunnelAgent ?? false,
      }, upRes => pipeUpstreamResponse(upRes, viaUpstreamProxy))
      attachUpstreamLifecycle(upReq, 'upstream_failed')
      if (body.length > 0 && req.method !== 'GET' && req.method !== 'HEAD') {
        upReq.write(body)
      }
      upReq.end()
    } catch (err) {
      failOrDestroyDownstream(
        'proxy_forward_failed',
        err instanceof Error ? err.message : String(err),
      )
    }
  }
}
