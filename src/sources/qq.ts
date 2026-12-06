/**
 * QQ 官方开放平台机器人（q.qq.com API v2）渠道：
 * - 零新增依赖：原生 `fetch` 换取 `access_token`、`node:crypto` Ed25519 验签与地址校验（`op=13`）、原生 `WebSocket` 长连接
 * - 同时支持 WebSocket 长连接与 HTTP Webhook（`POST /qq/events`）双接入方式
 * - 支持主动 / 被动消息发送（自动维护 5 分钟内最新被动 `msg_id` 与递增 `msg_seq`）
 * - 支持发送 QQ 原生 Keyboard 可点击按钮 / Markdown；若网关返回未开通高阶权限错误（如 304057 / 50040 / not allowed），自动降级重发 QQ 优化排版纯文本，绝不丢消息
 * - 凭据安全：所有状态与错误文本均严格脱敏，绝不泄露 `appSecret` 或 `access_token`
 */
import { createPrivateKey, createPublicKey, sign as edSign, verify as edVerify } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  decodeQqAction,
  formatTextForQq,
  splitForQq,
  type QqInteractionAction,
  type QqKeyboard,
  type QqMarkdown,
} from './qq-cards.ts'

export const QQ_SOURCE = 'qq'
const DEFAULT_TOKEN_URL = 'https://bots.qq.com/app/getAppAccessToken'
const DEFAULT_PROD_API = 'https://api.sgroup.qq.com'
const DEFAULT_SANDBOX_API = 'https://sandbox.api.sgroup.qq.com'
const MAX_BODY_BYTES = 1024 * 1024
const PASSIVE_MSG_TTL_MS = 4 * 60_000 + 30_000
const RICH_FALLBACK_COOLDOWN_MS = 10 * 60_000

/** PKCS#8 Ed25519 私钥 DER 前缀（16 字节 + 32 字节 seed = 48 字节）。 */
const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex')

export interface QqConfig {
  enabled: boolean
  mode: 'ws' | 'webhook'
  appId: string
  appSecret: string
  sandbox: boolean
  apiBase: string
  groupMode: 'mention' | 'all'
  allowedUsers: string[]
  routingMode: 'director' | 'direct'
  interactiveButtons: boolean
  markdownTemplateId: string
  keyboardTemplateId: string
}

export interface QqStatus {
  state: 'off' | 'connecting' | 'connected' | 'error'
  mode: 'ws' | 'webhook'
  since?: string
  lastEventAt?: string
  lastError?: string
  received: number
  sent: number
  richDisabled?: boolean
}

export interface QqEvent {
  kind: 'qq.ws' | 'qq.webhook' | 'qq.send' | 'qq.fallback'
  level: 'info' | 'warn'
  text: string
  data?: Record<string, unknown>
}

export interface QqInboundMessage {
  chatType: 'c2c' | 'group'
  from: string
  chatId: string
  messageId: string
  text: string
  at: string
}

export interface QqInteractionEvent {
  interactionId: string
  operatorId: string
  chatId: string
  chatType: 'c2c' | 'group'
  messageId?: string
  rawTag: string
  action?: QqInteractionAction
}

export interface QqInteractionResponse {
  code?: 0 | 1 | 2 | 3 | 4
  replyText?: string
  keyboard?: QqKeyboard
  markdown?: QqMarkdown
}

export interface QqWsLike {
  readyState: number
  send(data: string): void
  close(code?: number, reason?: string): void
  addEventListener(type: string, listener: (ev: any) => void): void
}

export interface QqSourceOptions {
  config: () => QqConfig
  onMessage: (msg: QqInboundMessage) => void
  onInteraction?: (event: QqInteractionEvent) => Promise<QqInteractionResponse | void>
  onEvent?: (event: QqEvent) => void
  onError?: (error: Error) => void
  fetch?: typeof fetch
  tokenUrl?: string
  wsFactory?: (url: string) => QqWsLike
}

function scrub(text: string, cfg: QqConfig, accessToken?: string): string {
  let out = text
  for (const s of [cfg.appSecret, accessToken ?? '']) {
    if (s) out = out.split(s).join('***')
  }
  return out
}

function resolveApiBase(cfg: QqConfig): string {
  if (cfg.sandbox) return DEFAULT_SANDBOX_API
  return (cfg.apiBase || DEFAULT_PROD_API).replace(/\/+$/, '')
}

/** 按 QQ 开放平台规范，用 `appSecret` 重复填充 32 字节种子推导 Ed25519 公私钥对。 */
export function deriveQqEd25519Keys(appSecret: string) {
  let seed = Buffer.from(appSecret, 'utf8')
  if (seed.length === 0) throw new Error('AppSecret 不能为空')
  while (seed.length < 32) {
    seed = Buffer.concat([seed, seed])
  }
  const seed32 = seed.subarray(0, 32)
  const privateKey = createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, seed32]),
    format: 'der',
    type: 'pkcs8',
  })
  const publicKey = createPublicKey(privateKey)
  return { privateKey, publicKey }
}

/** 响应 QQ Webhook 回调地址配置验证（`op = 13`）。 */
export function signQqValidation(appSecret: string, eventTs: string, plainToken: string): {
  plain_token: string
  signature: string
} {
  const { privateKey } = deriveQqEd25519Keys(appSecret)
  const sig = edSign(null, Buffer.from(`${eventTs}${plainToken}`, 'utf8'), privateKey)
  return {
    plain_token: plainToken,
    signature: sig.toString('hex'),
  }
}

/** 校验 QQ Webhook 请求头 `X-Signature-Ed25519` 与 `X-Signature-Timestamp`。 */
export function verifyQqWebhookSignature(
  appSecret: string,
  timestamp: string,
  rawBody: string,
  signatureHex: string,
): boolean {
  if (!appSecret || !timestamp || !signatureHex) return false
  let sigBuf: Buffer
  try {
    sigBuf = Buffer.from(signatureHex.trim(), 'hex')
    if (sigBuf.length !== 64) return false
    const { publicKey } = deriveQqEd25519Keys(appSecret)
    return edVerify(null, Buffer.from(`${timestamp}${rawBody}`, 'utf8'), publicKey, sigBuf)
  } catch {
    return false
  }
}

function readRawBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let bytes = 0
    let done = false
    req.on('data', (chunk: Buffer) => {
      if (done) return
      bytes += chunk.length
      if (bytes > MAX_BODY_BYTES) {
        done = true
        req.destroy()
        reject(new Error('QQ 回调请求体过大'))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (done) return
      done = true
      resolve(Buffer.concat(chunks).toString('utf8'))
    })
    req.on('error', err => {
      if (done) return
      done = true
      reject(err)
    })
  })
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(text, 'utf8')),
    'cache-control': 'no-store',
  })
  res.end(text)
}

function looksLikeRichPermissionDenied(status: number, bodyText: string): boolean {
  if (status >= 500) return false
  if (looksLikeMsgSeqDuplicate(status, bodyText) || looksLikePassiveRefInvalid(status, bodyText)) return false
  return /304057|11292|50040|not allowed|no permission|无权限|未开通|权限不足|无权使用/i.test(bodyText)
}

function looksLikeMsgSeqDuplicate(status: number, bodyText: string): boolean {
  if (status < 400 || status >= 500) return false
  return /40054005|msgseq|msg_seq|消息被去重|duplicate/i.test(bodyText)
}

function looksLikePassiveRefInvalid(status: number, bodyText: string): boolean {
  if (status < 400 || status >= 500) return false
  return /304023|304045|304046|304050|(?:msg_id|event_id).{0,24}(?:expired|invalid|timeout|not found|limit)|被动消息.{0,16}(?:过期|上限|超限|次数)|reach.{0,12}limit|exceed.{0,12}limit/i.test(bodyText)
}

function looksLikeRichPayloadError(status: number, bodyText: string): boolean {
  if (status < 400 || status >= 500) return false
  if (looksLikeMsgSeqDuplicate(status, bodyText) || looksLikePassiveRefInvalid(status, bodyText)) return false
  return /markdown|keyboard|template|param|invalid|length|content|format|url|link|domain|不支持|参数|过长|不合法/i.test(bodyText)
}

function formatAttachmentsSummary(raw: unknown): string {
  if (!Array.isArray(raw) || raw.length === 0) return ''
  const parts: string[] = []
  for (const item of raw.slice(0, 5)) {
    if (!item || typeof item !== 'object') continue
    const obj = item as Record<string, unknown>
    const filename = typeof obj.filename === 'string' ? obj.filename.trim() : ''
    const contentType = typeof obj.content_type === 'string' ? obj.content_type.trim() : ''
    const size = typeof obj.size === 'number' && Number.isFinite(obj.size) ? obj.size : 0
    const sizeText = size > 0
      ? (size >= 1024 * 1024 ? `${(size / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(size / 1024))} KB`)
      : ''
    const meta = [contentType, sizeText].filter(Boolean).join('，')
    parts.push(`${filename || '未命名附件'}${meta ? `（${meta}）` : ''}`)
  }
  if (parts.length === 0) return ''
  return `[收到 QQ 附件：${parts.join('、')}；当前通道暂无法直接下载二进制附件正文，如需处理请粘贴文本或提供宿主机路径]`
}

function sanitizeQqMarkdownContent(raw: string, maxLen = 1800, neutralizeUrls = false): string {
  let out = raw
    .replace(/<([^>\n]{1,40})>/g, '‹$1›')
    .replace(/[<>]/g, '')
  if (neutralizeUrls) {
    out = out.replace(/https?:\/\//gi, m => m.replace('://', '∶//'))
  }
  return out.trim().slice(0, maxLen)
}

export class QqSource {
  private readonly doFetch: typeof fetch
  private readonly tokenUrl: string
  private tokenCache?: { value: string; expiresAtMs: number; key: string }
  private passiveReplyMap = new Map<string, { kind: 'msg_id' | 'event_id'; id: string; expiresAt: number }>()
  private passiveSeqMap = new Map<string, { seq: number; expiresAt: number }>()
  private ws?: QqWsLike
  private heartbeatTimer?: ReturnType<typeof setInterval>
  private heartbeatAcked = true
  private reconnectTimer?: ReturnType<typeof setTimeout>
  private generation = 0
  private lastSeq: number | null = null
  private sessionId = ''
  private reconnectAttempt = 0
  private wsUrlCache?: { url: string; fetchedAtMs: number; key: string }
  private connectedAtMs = 0
  private rapidDisconnectCount = 0
  private lastResumedEventLogMs = 0
  private rateLimitedUntilMs = 0
  private richDisabledUntilMs = 0
  private receivedCount = 0
  private sentCount = 0
  private statusState: QqStatus = { state: 'off', mode: 'ws', received: 0, sent: 0 }

  constructor(private readonly deps: QqSourceOptions) {
    this.doFetch = deps.fetch ?? fetch
    this.tokenUrl = deps.tokenUrl ?? DEFAULT_TOKEN_URL
  }

  status(): QqStatus {
    const cfg = this.deps.config()
    return {
      ...this.statusState,
      mode: cfg.mode,
      received: this.receivedCount,
      sent: this.sentCount,
      ...(Date.now() < this.richDisabledUntilMs ? { richDisabled: true } : {}),
    }
  }

  async start(): Promise<void> {
    const cfg = this.deps.config()
    if (!cfg.enabled) {
      this.stop()
      return
    }
    if (cfg.mode === 'webhook') {
      this.closeSocketOnly()
      this.statusState = {
        state: cfg.appId && cfg.appSecret ? 'connected' : 'error',
        mode: 'webhook',
        since: new Date().toISOString(),
        ...(cfg.appId && cfg.appSecret ? {} : { lastError: '缺少 AppID 或 AppSecret' }),
        ...(this.statusState.lastEventAt ? { lastEventAt: this.statusState.lastEventAt } : {}),
        received: this.receivedCount,
        sent: this.sentCount,
      }
      return
    }
    if (!cfg.appId || !cfg.appSecret) {
      this.statusState = {
        state: 'error',
        mode: 'ws',
        since: new Date().toISOString(),
        lastError: '缺少 QQ 机器人 AppID 或 AppSecret',
        received: this.receivedCount,
        sent: this.sentCount,
      }
      return
    }
    if (this.ws) return
    await this.connectWs(false)
  }

  stop(): void {
    this.generation += 1
    this.closeSocketOnly()
    this.statusState = {
      state: 'off',
      mode: this.deps.config().mode,
      ...(this.statusState.lastEventAt ? { lastEventAt: this.statusState.lastEventAt } : {}),
      ...(this.statusState.lastError ? { lastError: this.statusState.lastError } : {}),
      received: this.receivedCount,
      sent: this.sentCount,
    }
  }

  async restart(): Promise<void> {
    this.tokenCache = undefined
    this.richDisabledUntilMs = 0
    this.sessionId = ''
    this.lastSeq = null
    this.reconnectAttempt = 0
    this.stop()
    await this.start()
  }

  private closeSocketOnly(): void {
    if (this.heartbeatTimer) { clearInterval(this.heartbeatTimer); this.heartbeatTimer = undefined }
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = undefined }
    const sock = this.ws
    this.ws = undefined
    if (sock) {
      try { sock.close(1000, 'shutdown') } catch { /* ignore */ }
    }
  }

  private emit(event: QqEvent): void {
    try { this.deps.onEvent?.(event) } catch { /* ignore */ }
  }

  /** 获取并缓存 QQ 开放平台 Access Token。 */
  async getAccessToken(forceRefresh = false): Promise<string> {
    const cfg = this.deps.config()
    if (!cfg.appId || !cfg.appSecret) throw new Error('尚未配置 QQ 机器人 AppID 或 AppSecret')
    const cacheKey = `${cfg.appId}:${cfg.appSecret}`
    const now = Date.now()
    if (!forceRefresh && this.tokenCache && this.tokenCache.key === cacheKey && this.tokenCache.expiresAtMs > now + 60_000) {
      return this.tokenCache.value
    }
    const res = await this.doFetch(this.tokenUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ appId: cfg.appId, clientSecret: cfg.appSecret }),
    })
    const raw = await res.text()
    let parsed: { access_token?: unknown; expires_in?: unknown; message?: unknown } = {}
    try { parsed = JSON.parse(raw) as typeof parsed } catch { /* ignore */ }
    if (!res.ok || typeof parsed.access_token !== 'string' || !parsed.access_token) {
      throw new Error(`获取 QQ AccessToken 失败（HTTP ${res.status}）：${scrub(raw.slice(0, 200), cfg)}`)
    }
    const expiresSec = typeof parsed.expires_in === 'number' ? parsed.expires_in : Number(parsed.expires_in) || 7200
    this.tokenCache = {
      value: parsed.access_token,
      expiresAtMs: now + Math.max(120, expiresSec) * 1000,
      key: cacheKey,
    }
    return parsed.access_token
  }

  /** 连通性测试：校验凭据换取 Token 并尝试拉取网关地址（不打印密钥）。 */
  async test(): Promise<{ ok: boolean; message: string }> {
    const cfg = this.deps.config()
    if (!cfg.appId || !cfg.appSecret) return { ok: false, message: '请先填写 QQ 机器人 AppID 与 AppSecret。' }
    let token = ''
    try {
      token = await this.getAccessToken(true)
      const gwUrl = await this.fetchGatewayUrl(token, cfg)
      return {
        ok: true,
        message: `QQ 机器人鉴权通过（${cfg.sandbox ? '沙箱环境' : '正式环境'} · 网关可达 ${new URL(gwUrl).host}）。`,
      }
    } catch (err) {
      return { ok: false, message: scrub(err instanceof Error ? err.message : String(err), cfg, token) }
    }
  }

  private async fetchGatewayUrl(token: string, cfg: QqConfig, forceRefresh = false): Promise<string> {
    const key = `${resolveApiBase(cfg)}|${cfg.appId}`
    const now = Date.now()
    if (!forceRefresh && this.wsUrlCache && this.wsUrlCache.key === key && now - this.wsUrlCache.fetchedAtMs < 30 * 60_000) {
      return this.wsUrlCache.url
    }
    if (now < this.rateLimitedUntilMs) {
      throw new Error(`QQ 网关拉取处于频率限制冷却期，将在 ${Math.ceil((this.rateLimitedUntilMs - now) / 1000)}s 后重试`)
    }
    const res = await this.doFetch(`${resolveApiBase(cfg)}/gateway`, {
      method: 'GET',
      headers: { authorization: `QQBot ${token}` },
    })
    const raw = await res.text()
    let json: { url?: unknown } = {}
    try { json = JSON.parse(raw) as typeof json } catch { /* ignore */ }
    if (!res.ok || typeof json.url !== 'string' || !json.url) {
      const rateLimited = res.status === 429 || /100017|频率限制|rate.?limit/i.test(raw)
      if (rateLimited) {
        this.wsUrlCache = undefined
        const cooldownMs = Math.min(300_000, 60_000 * Math.pow(2, Math.min(3, this.reconnectAttempt)))
        this.rateLimitedUntilMs = Math.max(this.rateLimitedUntilMs, Date.now() + cooldownMs)
      }
      throw new Error(`获取 QQ WebSocket 网关地址失败（HTTP ${res.status}）：${scrub(raw.slice(0, 200), cfg, token)}`)
    }
    this.wsUrlCache = { url: json.url, fetchedAtMs: Date.now(), key }
    return json.url
  }

  private async connectWs(resume: boolean): Promise<void> {
    const gen = this.generation
    const cfg = this.deps.config()
    this.statusState = {
      ...this.statusState,
      state: 'connecting',
      mode: 'ws',
      since: new Date().toISOString(),
    }
    let token = ''
    try {
      token = await this.getAccessToken(false)
      // 复用缓存的网关地址，仅在连续重连多次且不在限流冷却期时才强制刷新 /gateway
      const forceFreshGateway = this.reconnectAttempt >= 3 && Date.now() >= this.rateLimitedUntilMs
      const wsUrl = await this.fetchGatewayUrl(token, cfg, forceFreshGateway)
      if (gen !== this.generation) return
      const WsCtor = globalThis.WebSocket
      if (!this.deps.wsFactory && typeof WsCtor !== 'function') {
        throw new Error('当前 Node 运行时缺少 WebSocket 支持')
      }
      const sock = this.deps.wsFactory ? this.deps.wsFactory(wsUrl) : new WsCtor!(wsUrl) as unknown as QqWsLike
      this.ws = sock

      sock.addEventListener('message', (ev: { data: unknown }) => {
        if (gen !== this.generation) return
        void this.onWsMessage(sock, String(ev?.data ?? ''), token, resume, gen)
      })
      sock.addEventListener('error', (ev: { message?: unknown }) => {
        if (gen !== this.generation) return
        const msg = scrub(String(ev?.message ?? 'WebSocket 连接异常'), cfg, token)
        this.statusState = { ...this.statusState, state: 'error', lastError: msg }
        this.emit({ kind: 'qq.ws', level: 'warn', text: `QQ 长连接错误：${msg}` })
      })
      sock.addEventListener('close', () => {
        if (gen !== this.generation) return
        this.ws = undefined
        if (this.heartbeatTimer) { clearInterval(this.heartbeatTimer); this.heartbeatTimer = undefined }
        const livedMs = this.connectedAtMs > 0 ? Date.now() - this.connectedAtMs : 0
        this.connectedAtMs = 0
        if (livedMs >= 30_000) {
          // 仅在长连接稳定存活至少 30 秒后才清零重连退避计数
          this.reconnectAttempt = 0
          this.rapidDisconnectCount = 0
        } else {
          this.rapidDisconnectCount += 1
          if (this.rapidDisconnectCount >= 3) {
            // 连续闪断时放弃旧 sessionId，改走 op=2 全新 Identify，避免死循环重放失效会话
            this.sessionId = ''
            this.lastSeq = null
            this.rapidDisconnectCount = 0
          }
        }
        if (!this.deps.config().enabled || this.deps.config().mode !== 'ws') return
        this.scheduleReconnect(gen)
      })
    } catch (err) {
      if (gen !== this.generation) return
      const msg = scrub(err instanceof Error ? err.message : String(err), cfg, token)
      this.statusState = { ...this.statusState, state: 'error', since: new Date().toISOString(), lastError: msg }
      this.emit({ kind: 'qq.ws', level: 'warn', text: `QQ 长连接启动失败：${msg}` })
      this.deps.onError?.(err instanceof Error ? err : new Error(msg))
      this.scheduleReconnect(gen)
    }
  }

  private scheduleReconnect(gen: number, minDelayMs = 0): void {
    if (this.reconnectTimer || gen !== this.generation) return
    const attempt = ++this.reconnectAttempt
    const backoffMs = Math.min(120_000, 3_000 * Math.pow(2, Math.min(5, Math.max(0, attempt - 1))))
    const cooldownMs = Math.max(0, this.rateLimitedUntilMs - Date.now())
    const delayMs = Math.max(backoffMs, minDelayMs, cooldownMs)
    this.statusState = { ...this.statusState, state: 'connecting', since: new Date().toISOString() }
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined
      if (gen !== this.generation) return
      void this.connectWs(Boolean(this.sessionId && this.lastSeq !== null))
    }, delayMs)
    this.reconnectTimer.unref?.()
  }

  private async onWsMessage(sock: QqWsLike, rawText: string, token: string, wantResume: boolean, gen: number): Promise<void> {
    let pkt: { op?: number; id?: string; s?: number; t?: string; d?: any }
    try {
      pkt = JSON.parse(rawText) as typeof pkt
    } catch { return }

    if (typeof pkt.s === 'number') this.lastSeq = pkt.s

    if (pkt.op === 11) {
      // Heartbeat ACK：确认当前长连接存活，避免假在线
      this.heartbeatAcked = true
      return
    }

    if (pkt.op === 10) {
      const interval = Math.max(5_000, Number(pkt.d?.heartbeat_interval ?? 41_250))
      if (this.heartbeatTimer) clearInterval(this.heartbeatTimer)
      this.heartbeatAcked = true
      this.heartbeatTimer = setInterval(() => {
        if (gen !== this.generation || sock.readyState !== 1) return
        if (!this.heartbeatAcked) {
          this.emit({ kind: 'qq.ws', level: 'warn', text: 'QQ 长连接心跳超时未收到 ACK，主动断开并重连' })
          this.closeSocketOnly()
          this.scheduleReconnect(gen, 1_000)
          return
        }
        this.heartbeatAcked = false
        try { sock.send(JSON.stringify({ op: 1, d: this.lastSeq })) } catch { /* ignore */ }
      }, interval)
      this.heartbeatTimer.unref?.()

      if (wantResume && this.sessionId && this.lastSeq !== null) {
        sock.send(JSON.stringify({
          op: 6,
          d: { token: `QQBot ${token}`, session_id: this.sessionId, seq: this.lastSeq },
        }))
      } else {
        // 1<<25 (GROUP_AND_C2C_EVENT) | 1<<26 (INTERACTION)
        const intents = (1 << 25) | (1 << 26)
        sock.send(JSON.stringify({
          op: 2,
          d: { token: `QQBot ${token}`, intents, shard: [0, 1] },
        }))
      }
      return
    }

    if (pkt.op === 7) {
      // 网关要求重连 Resume，经过退避队列重连以防闪断死循环
      this.closeSocketOnly()
      this.scheduleReconnect(gen, 2_000)
      return
    }

    if (pkt.op === 9) {
      // Invalid session -> 清理会话重鉴权
      this.sessionId = ''
      this.lastSeq = null
      this.closeSocketOnly()
      this.scheduleReconnect(gen)
      return
    }

    if (pkt.op === 0 && pkt.t) {
      await this.dispatchGatewayEvent(pkt.t, pkt.d, typeof pkt.id === 'string' ? pkt.id : undefined)
    }
  }

  /** 处理 HTTP Webhook 回调请求（`POST /qq/events`）。 */
  async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if ((req.method ?? 'GET').toUpperCase() !== 'POST') {
      sendJson(res, 405, { error: 'method_not_allowed' })
      return
    }
    const cfg = this.deps.config()
    let rawBody = ''
    try {
      rawBody = await readRawBody(req)
    } catch (err) {
      sendJson(res, 413, { error: 'payload_too_large', message: err instanceof Error ? err.message : 'too large' })
      return
    }
    let pkt: { op?: number; id?: string; t?: string; d?: any }
    try {
      pkt = JSON.parse(rawBody) as typeof pkt
    } catch {
      sendJson(res, 400, { error: 'invalid_json' })
      return
    }

    if (pkt.op === 13) {
      const plainToken = typeof pkt.d?.plain_token === 'string' ? pkt.d.plain_token : ''
      const eventTs = typeof pkt.d?.event_ts === 'string' ? pkt.d.event_ts : String(pkt.d?.event_ts ?? '')
      if (!plainToken || !eventTs || !cfg.appSecret) {
        sendJson(res, 400, { error: 'invalid_validation_payload' })
        return
      }
      sendJson(res, 200, signQqValidation(cfg.appSecret, eventTs, plainToken))
      this.emit({ kind: 'qq.webhook', level: 'info', text: 'QQ Webhook 回调地址校验通过' })
      return
    }

    const sigHex = typeof req.headers['x-signature-ed25519'] === 'string' ? req.headers['x-signature-ed25519'] : ''
    const ts = typeof req.headers['x-signature-timestamp'] === 'string' ? req.headers['x-signature-timestamp'] : ''
    if (!verifyQqWebhookSignature(cfg.appSecret, ts, rawBody, sigHex)) {
      this.emit({ kind: 'qq.webhook', level: 'warn', text: '拦截伪造/验签失败的 QQ Webhook 请求' })
      sendJson(res, 401, { error: 'invalid_signature' })
      return
    }

    // 先快速回包确认，避免触发 QQ 重推
    sendJson(res, 200, { op: 12 })
    if (pkt.op === 0 && pkt.t) {
      this.statusState = {
        ...this.statusState,
        state: 'connected',
        mode: 'webhook',
        lastEventAt: new Date().toISOString(),
      }
      await this.dispatchGatewayEvent(pkt.t, pkt.d, typeof pkt.id === 'string' ? pkt.id : undefined)
    }
  }

  private async dispatchGatewayEvent(eventType: string, d: any, gatewayEventId?: string): Promise<void> {
    const nowIso = new Date().toISOString()
    this.statusState = { ...this.statusState, lastEventAt: nowIso }

    if (eventType === 'READY' || eventType === 'RESUMED') {
      if (typeof d?.session_id === 'string' && d.session_id) this.sessionId = d.session_id
      this.connectedAtMs = Date.now()
      this.statusState = {
        ...this.statusState,
        state: 'connected',
        mode: 'ws',
        since: nowIso,
        lastError: undefined,
      }
      if (eventType === 'READY') {
        this.emit({ kind: 'qq.ws', level: 'info', text: 'QQ 长连接已就绪' })
      } else {
        const nowMs = Date.now()
        if (nowMs - this.lastResumedEventLogMs >= 5 * 60_000) {
          this.lastResumedEventLogMs = nowMs
          this.emit({ kind: 'qq.ws', level: 'info', text: 'QQ 长连接已恢复' })
        }
      }
      return
    }

    const cfg = this.deps.config()
    if (!cfg.enabled) return

    if (eventType === 'C2C_MESSAGE_CREATE') {
      const from = String(d?.author?.user_openid || d?.author?.id || '').trim()
      const msgId = String(d?.id || '').trim()
      const rawText = String(d?.content || '').trim()
      const attachNote = formatAttachmentsSummary(d?.attachments)
      const text = [rawText, attachNote].filter(Boolean).join('\n')
      if (!from || !text) return
      if (!this.isSenderAllowed(cfg, from)) return
      if (msgId) this.rememberPassiveRef(`c2c:${from}`, 'msg_id', msgId)
      this.receivedCount += 1
      this.deps.onMessage({
        chatType: 'c2c',
        from,
        chatId: from,
        messageId: msgId || `qq_${Date.now()}`,
        text,
        at: String(d?.timestamp || nowIso),
      })
      return
    }

    if (eventType === 'GROUP_AT_MESSAGE_CREATE') {
      const from = String(d?.author?.member_openid || d?.author?.id || '').trim()
      const groupId = String(d?.group_openid || '').trim()
      const msgId = String(d?.id || '').trim()
      const rawText = String(d?.content || '').replace(/<@![^>]+>\s*/g, '').trim()
      const attachNote = formatAttachmentsSummary(d?.attachments)
      const text = [rawText, attachNote].filter(Boolean).join('\n')
      if (!from || !groupId || !text) return
      if (!this.isSenderAllowed(cfg, from)) return
      if (msgId) this.rememberPassiveRef(`group:${groupId}`, 'msg_id', msgId)
      this.receivedCount += 1
      this.deps.onMessage({
        chatType: 'group',
        from,
        chatId: groupId,
        messageId: msgId || `qqg_${Date.now()}`,
        text,
        at: String(d?.timestamp || nowIso),
      })
      return
    }

    if (eventType === 'INTERACTION_CREATE') {
      const interactionId = String(d?.id || '').trim()
      // QQ 开放平台规范：chat_type=1 为群聊，chat_type=2 为 QQ 单聊（C2C）
      const chatType: 'c2c' | 'group' = d?.group_openid || d?.chat_type === 1 ? 'group' : 'c2c'
      const operatorId = String(d?.group_member_openid || d?.user_openid || d?.data?.resolved?.user_id || d?.user?.id || '').trim()
      const chatId = chatType === 'group'
        ? String(d?.group_openid || '').trim()
        : String(d?.user_openid || operatorId).trim()
      const rawTag = String(d?.data?.tag || d?.data?.resolved?.button_data || d?.data?.button_data || '').trim()
      const messageId = typeof d?.data?.message_id === 'string' ? d.data.message_id : undefined
      if (!interactionId || !operatorId || !chatId) return
      if (!this.isSenderAllowed(cfg, operatorId)) {
        await this.ackInteraction(interactionId, 4).catch(() => undefined)
        return
      }
      const passiveEventId = String(d?.event_id || gatewayEventId || interactionId).trim()
      if (passiveEventId) this.rememberPassiveRef(`${chatType}:${chatId}`, 'event_id', passiveEventId)
      this.receivedCount += 1
      const action = decodeQqAction(rawTag)
      // QQ 要求 3 秒内必须回包 PUT /interactions/{id}：先快速调用业务回调，若未主动指定 code 则自动补回 code:0
      let acked = false
      const ackOnce = async (code: 0 | 1 | 2 | 3 | 4 = 0) => {
        if (acked) return
        acked = true
        await this.ackInteraction(interactionId, code).catch(() => undefined)
      }
      const timeoutGuard = setTimeout(() => { void ackOnce(0) }, 1800)
      timeoutGuard.unref?.()
      try {
        const resp = await this.deps.onInteraction?.({
          interactionId,
          operatorId,
          chatId,
          chatType,
          ...(messageId ? { messageId } : {}),
          rawTag,
          ...(action ? { action } : {}),
        })
        clearTimeout(timeoutGuard)
        await ackOnce(resp?.code ?? 0)
        if (resp?.replyText) {
          await this.send({
            chatType,
            to: chatId,
            text: resp.replyText,
            ...(resp.keyboard ? { keyboard: resp.keyboard } : {}),
            ...(resp.markdown ? { markdown: resp.markdown } : {}),
          }).catch(() => undefined)
        }
      } catch (err) {
        clearTimeout(timeoutGuard)
        await ackOnce(1)
        this.deps.onError?.(err instanceof Error ? err : new Error(String(err)))
      }
    }
  }

  private isSenderAllowed(cfg: QqConfig, openId: string): boolean {
    if (cfg.allowedUsers.length === 0) return true
    return cfg.allowedUsers.some(u => u.trim() === openId)
  }

  private rememberPassiveRef(targetKey: string, kind: 'msg_id' | 'event_id', id: string): void {
    const now = Date.now()
    const expiresAt = now + PASSIVE_MSG_TTL_MS
    this.passiveReplyMap.set(targetKey, { kind, id, expiresAt })
    const seqKey = `${targetKey}|${kind}|${id}`
    const existingSeq = this.passiveSeqMap.get(seqKey)
    this.passiveSeqMap.set(seqKey, {
      seq: existingSeq && existingSeq.expiresAt > now ? existingSeq.seq : 0,
      expiresAt,
    })
    if (this.passiveReplyMap.size > 200) {
      for (const [k, v] of this.passiveReplyMap) {
        if (v.expiresAt <= now) this.passiveReplyMap.delete(k)
      }
    }
    if (this.passiveSeqMap.size > 400) {
      for (const [k, v] of this.passiveSeqMap) {
        if (v.expiresAt <= now) this.passiveSeqMap.delete(k)
      }
    }
  }

  private nextPassiveRef(
    targetKey: string,
    explicitReplyTo?: string,
  ): { kind: 'msg_id' | 'event_id'; id: string; seq: number } | undefined {
    const now = Date.now()
    const latest = this.passiveReplyMap.get(targetKey)
    const latestValid = latest && latest.expiresAt > now ? latest : undefined

    let chosen: { kind: 'msg_id' | 'event_id'; id: string; expiresAt: number } | undefined
    if (explicitReplyTo) {
      const seqKey = `${targetKey}|msg_id|${explicitReplyTo}`
      const tracked = this.passiveSeqMap.get(seqKey)
      if (tracked && tracked.expiresAt > now) {
        chosen = { kind: 'msg_id', id: explicitReplyTo, expiresAt: tracked.expiresAt }
      } else if (!tracked && !latestValid) {
        const expiresAt = now + PASSIVE_MSG_TTL_MS
        chosen = { kind: 'msg_id', id: explicitReplyTo, expiresAt }
        this.passiveReplyMap.set(targetKey, chosen)
        this.passiveSeqMap.set(seqKey, { seq: 0, expiresAt })
      } else if (latestValid) {
        chosen = latestValid
      }
    } else if (latestValid) {
      chosen = latestValid
    }

    if (!chosen) return undefined
    const seqKey = `${targetKey}|${chosen.kind}|${chosen.id}`
    const prev = this.passiveSeqMap.get(seqKey)
    const seq = (prev && prev.expiresAt > now ? prev.seq : 0) + 1
    this.passiveSeqMap.set(seqKey, { seq, expiresAt: chosen.expiresAt })
    return { kind: chosen.kind, id: chosen.id, seq }
  }

  private bumpPassiveSeq(targetKey: string, kind: 'msg_id' | 'event_id', id: string, currentSeq: number): number {
    const now = Date.now()
    const seqKey = `${targetKey}|${kind}|${id}`
    const prev = this.passiveSeqMap.get(seqKey)
    const nextSeq = Math.max(prev && prev.expiresAt > now ? prev.seq : 0, currentSeq) + 1
    const expiresAt = prev && prev.expiresAt > now ? prev.expiresAt : now + PASSIVE_MSG_TTL_MS
    this.passiveSeqMap.set(seqKey, { seq: nextSeq, expiresAt })
    return nextSeq
  }

  private invalidatePassiveRef(targetKey: string, kind: 'msg_id' | 'event_id', id: string): void {
    this.passiveSeqMap.delete(`${targetKey}|${kind}|${id}`)
    const latest = this.passiveReplyMap.get(targetKey)
    if (latest && latest.kind === kind && latest.id === id) {
      this.passiveReplyMap.delete(targetKey)
    }
  }

  /** 回应 QQ 按钮交互（3 秒内调用 PUT /interactions/{interaction_id} 消除客户端 loading）。 */
  async ackInteraction(interactionId: string, code: 0 | 1 | 2 | 3 | 4 = 0): Promise<void> {
    const cfg = this.deps.config()
    const token = await this.getAccessToken(false)
    const res = await this.doFetch(`${resolveApiBase(cfg)}/interactions/${encodeURIComponent(interactionId)}`, {
      method: 'PUT',
      headers: {
        authorization: `QQBot ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ code }),
    })
    if (!res.ok) {
      const txt = await res.text().catch(() => '')
      throw new Error(`QQ 互动回包失败（HTTP ${res.status}）：${scrub(txt.slice(0, 160), cfg, token)}`)
    }
  }

  /** 向指定单聊/群聊发送消息：自动带被动 `msg_id` 序号、自动格式化分段，并在按钮无权限时无感降级纯文本重发。 */
  async send(input: {
    to: string
    chatType?: 'c2c' | 'group'
    text: string
    replyTo?: string
    keyboard?: QqKeyboard
    markdown?: QqMarkdown
  }): Promise<void> {
    const cfg = this.deps.config()
    if (!cfg.enabled) throw new Error('QQ 机器人未启用')
    const chatType = input.chatType ?? 'c2c'
    const targetKey = `${chatType}:${input.to}`
    const path = chatType === 'group'
      ? `/v2/groups/${encodeURIComponent(input.to)}/messages`
      : `/v2/users/${encodeURIComponent(input.to)}/messages`
    const plainFormatted = formatTextForQq(input.text, { markdownMode: false })
    const parts = splitForQq(plainFormatted, 1500)
    if (parts.length === 0) return

    const canTryRich = cfg.interactiveButtons && Date.now() >= this.richDisabledUntilMs && Boolean(input.keyboard || input.markdown)

    for (let i = 0; i < parts.length; i += 1) {
      const isLast = i === parts.length - 1
      const partText = parts[i]!
      const passive = this.nextPassiveRef(targetKey, i === 0 ? input.replyTo : undefined)

      if (isLast && canTryRich) {
        const keyboardObj = input.keyboard
          ? (cfg.keyboardTemplateId ? { id: cfg.keyboardTemplateId, ...input.keyboard } : input.keyboard)
          : undefined
        const richPayload: Record<string, unknown> = {}
        if (input.markdown) {
          richPayload.msg_type = 2
          richPayload.markdown = typeof input.markdown.content === 'string'
            ? { ...input.markdown, content: sanitizeQqMarkdownContent(input.markdown.content, 1800) }
            : input.markdown
        } else if (cfg.markdownTemplateId) {
          richPayload.msg_type = 2
          richPayload.markdown = {
            custom_template_id: cfg.markdownTemplateId,
            params: [{ key: 'content', values: [partText] }],
          }
        } else {
          const mdSource = parts.length === 1 ? formatTextForQq(input.text, { markdownMode: true }) : partText
          richPayload.msg_type = 2
          richPayload.markdown = { content: sanitizeQqMarkdownContent(mdSource, 1800) }
        }
        if (keyboardObj) {
          richPayload.keyboard = keyboardObj
        }
        if (passive) {
          richPayload[passive.kind] = passive.id
          richPayload.msg_seq = passive.seq
        }
        let richRes = await this.postMessageWithRetry(cfg, path, richPayload, true, targetKey)
        if (richRes.status === 'sent') {
          this.sentCount += 1
          continue
        }
        // 格式/长度/URL 校验失败时：用极简安全 Markdown（中和原始 URL 与尖括号）+ 原按钮重试一次，
        // 避免因特殊符号/外链导致按钮白白丢失；且绝不因此触发全局 10 分钟按钮冷却期。
        if (richRes.status === 'payload_fallback' && keyboardObj && !cfg.markdownTemplateId) {
          const retryPassive = this.nextPassiveRef(targetKey)
          const safeContent = sanitizeQqMarkdownContent(partText, 1000, true) || '请点击下方按钮操作'
          const retryPayload: Record<string, unknown> = {
            msg_type: 2,
            markdown: { content: safeContent },
            keyboard: keyboardObj,
            ...(retryPassive ? { [retryPassive.kind]: retryPassive.id, msg_seq: retryPassive.seq } : {}),
          }
          richRes = await this.postMessageWithRetry(cfg, path, retryPayload, true, targetKey)
          if (richRes.status === 'sent') {
            this.sentCount += 1
            continue
          }
        }
        if (richRes.status === 'perm_fallback') {
          this.richDisabledUntilMs = Date.now() + RICH_FALLBACK_COOLDOWN_MS
          this.emit({
            kind: 'qq.fallback',
            level: 'info',
            text: `QQ 自定义按钮/Markdown 未获授权，已自动切换纯文本优化排版下发（${richRes.detail}）`,
          })
        } else {
          this.emit({
            kind: 'qq.fallback',
            level: 'warn',
            text: `QQ 富文本消息格式校验失败，本条已降级纯文本（${richRes.detail}）`,
          })
        }
        const fallbackPassive = this.nextPassiveRef(targetKey)
        const plainPayload: Record<string, unknown> = {
          msg_type: 0,
          content: partText,
          ...(fallbackPassive ? { [fallbackPassive.kind]: fallbackPassive.id, msg_seq: fallbackPassive.seq } : {}),
        }
        await this.postMessageWithRetry(cfg, path, plainPayload, false, targetKey)
        this.sentCount += 1
        continue
      }

      const plainPayload: Record<string, unknown> = {
        msg_type: 0,
        content: partText,
        ...(passive ? { [passive.kind]: passive.id, msg_seq: passive.seq } : {}),
      }
      await this.postMessageWithRetry(cfg, path, plainPayload, false, targetKey)
      this.sentCount += 1
    }
  }

  private async postMessageWithRetry(
    cfg: QqConfig,
    path: string,
    payload: Record<string, unknown>,
    allowRichFallback: boolean,
    targetKey: string,
  ): Promise<{ status: 'sent' } | { status: 'perm_fallback'; detail: string } | { status: 'payload_fallback'; detail: string }> {
    const url = `${resolveApiBase(cfg)}${path}`
    const body: Record<string, unknown> = { ...payload }
    let refreshedToken = false
    let forceRefreshNext = false
    let seqRetries = 0
    let droppedPassive = false

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const token = await this.getAccessToken(forceRefreshNext)
      forceRefreshNext = false
      const res = await this.doFetch(url, {
        method: 'POST',
        headers: {
          authorization: `QQBot ${token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
      })
      if (res.ok) return { status: 'sent' }
      const txt = await res.text().catch(() => '')
      if (res.status === 401 && !refreshedToken) {
        refreshedToken = true
        forceRefreshNext = true
        continue
      }
      const passiveKind: 'msg_id' | 'event_id' | undefined = typeof body.msg_id === 'string'
        ? 'msg_id'
        : typeof body.event_id === 'string'
          ? 'event_id'
          : undefined
      const passiveId = passiveKind ? String(body[passiveKind]) : ''

      // 40054005 去重报错：递增 msg_seq 重试，绝不误判为按钮无权限
      if (passiveKind && passiveId && seqRetries < 2 && looksLikeMsgSeqDuplicate(res.status, txt)) {
        seqRetries += 1
        const curSeq = typeof body.msg_seq === 'number' && Number.isFinite(body.msg_seq) ? body.msg_seq : 1
        body.msg_seq = this.bumpPassiveSeq(targetKey, passiveKind, passiveId, curSeq)
        continue
      }
      // 被动凭证过期或达到回复次数上限：清除该凭证并改为无 msg_id 主动消息重发一次
      if (passiveKind && passiveId && !droppedPassive && looksLikePassiveRefInvalid(res.status, txt)) {
        droppedPassive = true
        this.invalidatePassiveRef(targetKey, passiveKind, passiveId)
        delete body.msg_id
        delete body.event_id
        delete body.msg_seq
        continue
      }

      const detail = scrub(txt.slice(0, 180), cfg, token)
      if (allowRichFallback && looksLikeRichPermissionDenied(res.status, txt)) {
        return { status: 'perm_fallback', detail }
      }
      if (allowRichFallback && looksLikeRichPayloadError(res.status, txt)) {
        return { status: 'payload_fallback', detail }
      }
      throw new Error(`发送 QQ 消息失败（HTTP ${res.status}）：${detail}`)
    }
    throw new Error('发送 QQ 消息重试耗尽')
  }
}
