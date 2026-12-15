/**
 * 海外高频 IM 双向通道适配器（Telegram / Slack / WhatsApp Cloud API）：
 * - 密钥全部存入 Vault（AES-256-GCM 加密，绝不明文落库或回传前端）
 * - Telegram：支持官方 Webhook 校验（`X-Telegram-Bot-Api-Secret-Token`）与长轮询 `getUpdates`，支持出站 `sendMessage` 与内联审批按钮
 * - Slack：支持 Events API HMAC-SHA256 签名与防重放时间戳校验（`X-Slack-Signature` / `X-Slack-Request-Timestamp`）、URL Challenge 验证与出站 `chat.postMessage`
 * - WhatsApp Cloud API：支持 Meta Webhook 握手校验（`hub.verify_token` / `hub.challenge`）、`X-Hub-Signature-256` HMAC 验签与出站 Graph API 发送
 */
import { createHmac, timingSafeEqual } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { Vault } from '../admin/vault.ts'
import type { EventLog } from '../ledger/events.ts'

export type GlobalImProvider = 'telegram' | 'slack' | 'whatsapp'

export interface GlobalImChannelConfig {
  provider: GlobalImProvider
  enabled: boolean
  /** Telegram 允许聊天的 chatId 白名单（空表示仅记录不限或按首个私聊绑定）；Slack 允许频道；WhatsApp 手机号 ID。 */
  allowedIds: string[]
  /** WhatsApp Cloud API Phone Number ID 或 Slack 默认频道 ID 或 Telegram 默认 Chat ID。 */
  defaultTargetId: string
  /** Telegram 启用长轮询模式（无需公网 Webhook）。 */
  useLongPolling: boolean
  /** 连通与统计 */
  received: number
  sent: number
  lastEventAt?: string | null
  lastError?: string | null
  updatedAt: string
}

export interface GlobalImPublicView extends GlobalImChannelConfig {
  name: string
  hasBotToken: boolean
  hasSigningSecret: boolean
  configured: boolean
  state: 'off' | 'ready' | 'connected' | 'error'
  webhookPath: string
}

export interface GlobalImInboundMessage {
  provider: GlobalImProvider
  senderId: string
  chatId: string
  text: string
  messageId?: string
}

const PROVIDER_META: Record<GlobalImProvider, { name: string; tokenSecret: string; signingSecret: string; webhookPath: string }> = {
  telegram: {
    name: 'Telegram Bot',
    tokenSecret: 'IM_TELEGRAM_BOT_TOKEN',
    signingSecret: 'IM_TELEGRAM_WEBHOOK_SECRET',
    webhookPath: '/api/im/telegram/webhook',
  },
  slack: {
    name: 'Slack App',
    tokenSecret: 'IM_SLACK_BOT_TOKEN',
    signingSecret: 'IM_SLACK_SIGNING_SECRET',
    webhookPath: '/api/im/slack/events',
  },
  whatsapp: {
    name: 'WhatsApp Cloud API',
    tokenSecret: 'IM_WHATSAPP_ACCESS_TOKEN',
    signingSecret: 'IM_WHATSAPP_APP_SECRET',
    webhookPath: '/api/im/whatsapp/webhook',
  },
}

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a)
  const bb = Buffer.from(b)
  return ba.length === bb.length && timingSafeEqual(ba, bb)
}

/** 校验 Slack Events API 请求签名（HMAC-SHA256 + 5 分钟防重放窗口）。 */
export function verifySlackSignature(input: {
  signingSecret: string
  timestamp: string
  rawBody: string
  signature: string
  nowMs?: number
}): boolean {
  const ts = Number(input.timestamp)
  if (!Number.isFinite(ts)) return false
  const nowSec = Math.floor((input.nowMs ?? Date.now()) / 1000)
  if (Math.abs(nowSec - ts) > 300) return false
  const expected = 'v0=' + createHmac('sha256', input.signingSecret).update(`v0:${input.timestamp}:${input.rawBody}`).digest('hex')
  return safeEqual(expected, input.signature.trim())
}

/** 校验 Meta WhatsApp Cloud API `X-Hub-Signature-256` 请求签名。 */
export function verifyWhatsappSignature(appSecret: string, rawBody: string, signatureHeader: string): boolean {
  const expected = 'sha256=' + createHmac('sha256', appSecret).update(rawBody).digest('hex')
  return safeEqual(expected, signatureHeader.trim())
}

export class GlobalImService {
  private readonly doFetch: typeof fetch
  private readonly doNow: () => Date
  private telegramPollTimer?: ReturnType<typeof setTimeout>
  private telegramOffset = 0
  private stopped = false
  private readonly seenSlackEvents = new Set<string>()

  constructor(private readonly deps: {
    db: DatabaseSync
    vault: Vault
    events?: EventLog
    onInbound?: (msg: GlobalImInboundMessage) => Promise<string | void>
    fetchImpl?: typeof fetch
    now?: () => Date
  }) {
    this.doFetch = deps.fetchImpl ?? globalThis.fetch.bind(globalThis)
    this.doNow = deps.now ?? (() => new Date())
    this.deps.db.exec(`
      CREATE TABLE IF NOT EXISTS global_im_channels (
        provider TEXT PRIMARY KEY,
        enabled INTEGER NOT NULL DEFAULT 0,
        allowed_ids_json TEXT NOT NULL DEFAULT '[]',
        default_target_id TEXT NOT NULL DEFAULT '',
        use_long_polling INTEGER NOT NULL DEFAULT 0,
        received INTEGER NOT NULL DEFAULT 0,
        sent INTEGER NOT NULL DEFAULT 0,
        last_event_at TEXT,
        last_error TEXT,
        updated_at TEXT NOT NULL
      );
    `)
  }

  private putSecret(name: string, val: string, desc: string): void {
    const clean = val.trim()
    if (!clean) return
    if (this.deps.vault.has(name)) this.deps.vault.update(name, { value: clean, description: desc, origin: 'operator' })
    else this.deps.vault.create(name, clean, desc, 'operator')
  }

  private reveal(name: string): string | undefined {
    if (!this.deps.vault.has(name)) return undefined
    try { return this.deps.vault.reveal(name) } catch { return undefined }
  }

  getConfig(provider: GlobalImProvider): GlobalImChannelConfig {
    const row = this.deps.db.prepare('SELECT * FROM global_im_channels WHERE provider = ?').get(provider) as Record<string, unknown> | undefined
    if (!row) {
      return {
        provider,
        enabled: false,
        allowedIds: [],
        defaultTargetId: '',
        useLongPolling: provider === 'telegram',
        received: 0,
        sent: 0,
        lastEventAt: null,
        lastError: null,
        updatedAt: '',
      }
    }
    let allowedIds: string[] = []
    try { allowedIds = JSON.parse(String(row.allowed_ids_json ?? '[]')) as string[] } catch { allowedIds = [] }
    return {
      provider,
      enabled: Number(row.enabled) === 1,
      allowedIds,
      defaultTargetId: String(row.default_target_id ?? ''),
      useLongPolling: Number(row.use_long_polling) === 1,
      received: Number(row.received ?? 0),
      sent: Number(row.sent ?? 0),
      lastEventAt: row.last_event_at ? String(row.last_event_at) : null,
      lastError: row.last_error ? String(row.last_error) : null,
      updatedAt: String(row.updated_at ?? ''),
    }
  }

  view(provider: GlobalImProvider): GlobalImPublicView {
    const cfg = this.getConfig(provider)
    const meta = PROVIDER_META[provider]
    const hasBotToken = this.deps.vault.has(meta.tokenSecret)
    const hasSigningSecret = this.deps.vault.has(meta.signingSecret)
    const configured = hasBotToken
    const state: GlobalImPublicView['state'] = !cfg.enabled ? 'off' : cfg.lastError ? 'error' : configured ? 'connected' : 'ready'
    return {
      ...cfg,
      name: meta.name,
      hasBotToken,
      hasSigningSecret,
      configured,
      state,
      webhookPath: meta.webhookPath,
    }
  }

  list(): GlobalImPublicView[] {
    return (['telegram', 'slack', 'whatsapp'] as const).map(p => this.view(p))
  }

  updateConfig(provider: GlobalImProvider, patch: {
    enabled?: boolean
    allowedIds?: string[]
    defaultTargetId?: string
    useLongPolling?: boolean
    botToken?: string
    signingSecret?: string
  }): GlobalImPublicView {
    const cur = this.getConfig(provider)
    const meta = PROVIDER_META[provider]
    if (patch.botToken?.trim()) this.putSecret(meta.tokenSecret, patch.botToken, `${meta.name} 访问令牌`)
    if (patch.signingSecret?.trim()) this.putSecret(meta.signingSecret, patch.signingSecret, `${meta.name} Webhook 校验密钥`)
    const next: GlobalImChannelConfig = {
      ...cur,
      ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
      ...(patch.allowedIds !== undefined ? { allowedIds: patch.allowedIds.map(s => s.trim()).filter(Boolean) } : {}),
      ...(patch.defaultTargetId !== undefined ? { defaultTargetId: patch.defaultTargetId.trim() } : {}),
      ...(patch.useLongPolling !== undefined ? { useLongPolling: patch.useLongPolling } : {}),
      updatedAt: this.doNow().toISOString(),
    }
    this.deps.db.prepare(`
      INSERT INTO global_im_channels (
        provider, enabled, allowed_ids_json, default_target_id, use_long_polling,
        received, sent, last_event_at, last_error, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(provider) DO UPDATE SET
        enabled = excluded.enabled,
        allowed_ids_json = excluded.allowed_ids_json,
        default_target_id = excluded.default_target_id,
        use_long_polling = excluded.use_long_polling,
        updated_at = excluded.updated_at
    `).run(
      provider, next.enabled ? 1 : 0, JSON.stringify(next.allowedIds), next.defaultTargetId,
      next.useLongPolling ? 1 : 0, next.received, next.sent, next.lastEventAt ?? null, next.lastError ?? null, next.updatedAt,
    )
    if (provider === 'telegram') {
      if (next.enabled && next.useLongPolling && !this.stopped) this.scheduleTelegramPoll(200)
      else this.stopTelegramPoll()
    }
    return this.view(provider)
  }

  private bumpCounter(provider: GlobalImProvider, field: 'received' | 'sent', error?: string | null): void {
    const now = this.doNow().toISOString()
    const col = field === 'received' ? 'received' : 'sent'
    this.deps.db.prepare(`
      INSERT INTO global_im_channels (provider, enabled, allowed_ids_json, default_target_id, use_long_polling, received, sent, last_event_at, last_error, updated_at)
      VALUES (?, 1, '[]', '', 0, ?, ?, ?, ?, ?)
      ON CONFLICT(provider) DO UPDATE SET
        ${col} = ${col} + 1,
        last_event_at = excluded.last_event_at,
        last_error = excluded.last_error,
        updated_at = excluded.updated_at
    `).run(provider, field === 'received' ? 1 : 0, field === 'sent' ? 1 : 0, now, error ?? null, now)
  }

  /** 向指定海外 IM 通道发送消息（支持 Telegram 内联确认按钮）。 */
  async sendMessage(provider: GlobalImProvider, input: {
    targetId?: string
    text: string
    replyMarkup?: unknown
  }): Promise<{ ok: boolean; detail: string }> {
    const cfg = this.getConfig(provider)
    const meta = PROVIDER_META[provider]
    const token = this.reveal(meta.tokenSecret)
    if (!token) throw new Error(`${meta.name} 尚未配置访问令牌（Bot Token）`)
    const targetId = (input.targetId || cfg.defaultTargetId).trim()
    if (!targetId) throw new Error(`${meta.name} 缺少目标会话/频道/手机号 ID`)

    if (provider === 'telegram') {
      const resp = await this.doFetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          chat_id: targetId,
          text: input.text.slice(0, 4000),
          ...(input.replyMarkup ? { reply_markup: input.replyMarkup } : {}),
        }),
      })
      const data = (await resp.json().catch(() => ({}))) as { ok?: boolean; description?: string }
      if (!resp.ok || data.ok === false) throw new Error(data.description || `Telegram 发送失败 (HTTP ${resp.status})`)
      this.bumpCounter('telegram', 'sent', null)
      return { ok: true, detail: `已发送至 Telegram 会话 ${targetId}` }
    }

    if (provider === 'slack') {
      const resp = await this.doFetch('https://slack.com/api/chat.postMessage', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ channel: targetId, text: input.text.slice(0, 4000) }),
      })
      const data = (await resp.json().catch(() => ({}))) as { ok?: boolean; error?: string }
      if (!resp.ok || data.ok === false) throw new Error(data.error || `Slack 发送失败 (HTTP ${resp.status})`)
      this.bumpCounter('slack', 'sent', null)
      return { ok: true, detail: `已发送至 Slack 频道 ${targetId}` }
    }

    // WhatsApp Cloud API
    const phoneNumberId = cfg.defaultTargetId.trim()
    if (!phoneNumberId) throw new Error('WhatsApp 缺少 Phone Number ID（请填在默认目标字段）')
    const resp = await this.doFetch(`https://graph.facebook.com/v21.0/${encodeURIComponent(phoneNumberId)}/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to: targetId,
        type: 'text',
        text: { body: input.text.slice(0, 4000) },
      }),
    })
    if (!resp.ok) throw new Error(`WhatsApp 发送失败 (HTTP ${resp.status})`)
    this.bumpCounter('whatsapp', 'sent', null)
    return { ok: true, detail: `已发送至 WhatsApp 号码 ${targetId}` }
  }

  /** 测试海外 IM 通道连通性。 */
  async testConnection(provider: GlobalImProvider): Promise<{ ok: boolean; message: string }> {
    const meta = PROVIDER_META[provider]
    const token = this.reveal(meta.tokenSecret)
    if (!token) return { ok: false, message: `${meta.name} 尚未配置访问令牌。` }
    try {
      if (provider === 'telegram') {
        const resp = await this.doFetch(`https://api.telegram.org/bot${token}/getMe`)
        const data = (await resp.json().catch(() => ({}))) as { ok?: boolean; result?: { username?: string }; description?: string }
        if (!resp.ok || !data.ok) return { ok: false, message: data.description || `HTTP ${resp.status}` }
        return { ok: true, message: `Telegram Bot 已连通：@${data.result?.username || 'bot'}` }
      }
      if (provider === 'slack') {
        const resp = await this.doFetch('https://slack.com/api/auth.test', {
          method: 'POST',
          headers: { authorization: `Bearer ${token}` },
        })
        const data = (await resp.json().catch(() => ({}))) as { ok?: boolean; team?: string; user?: string; error?: string }
        if (!resp.ok || !data.ok) return { ok: false, message: data.error || `HTTP ${resp.status}` }
        return { ok: true, message: `Slack 已连通：${data.team || ''} / ${data.user || ''}` }
      }
      const cfg = this.getConfig('whatsapp')
      if (!cfg.defaultTargetId) return { ok: false, message: '请先填写 WhatsApp Phone Number ID。' }
      const resp = await this.doFetch(`https://graph.facebook.com/v21.0/${encodeURIComponent(cfg.defaultTargetId)}`, {
        headers: { authorization: `Bearer ${token}` },
      })
      if (!resp.ok) return { ok: false, message: `WhatsApp Graph API 校验失败 (HTTP ${resp.status})` }
      return { ok: true, message: `WhatsApp Cloud API 已连通（Phone ID: ${cfg.defaultTargetId}）` }
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
  }

  /** 处理 Telegram 入站更新（Webhook 强制 fail-closed 验签；内部长轮询可传 trustedInternalPoll=true）。 */
  async handleTelegramUpdate(
    update: Record<string, unknown>,
    secretHeader?: string,
    opts?: { trustedInternalPoll?: boolean },
  ): Promise<{ ok: boolean; handled: boolean; reply?: string }> {
    const cfg = this.getConfig('telegram')
    if (!cfg.enabled) return { ok: true, handled: false }
    if (!opts?.trustedInternalPoll) {
      const expectedSecret = this.reveal(PROVIDER_META.telegram.signingSecret)
      if (!expectedSecret) {
        throw new Error('Telegram Webhook Secret 尚未配置，已 fail-closed 拒绝外部 Webhook 请求（请配置密钥或改用长轮询）')
      }
      if (!secretHeader || !safeEqual(expectedSecret, secretHeader)) {
        throw new Error('Telegram Webhook Secret 校验失败')
      }
    }
    const msg = (update.message ?? update.edited_message) as Record<string, unknown> | undefined
    const cb = update.callback_query as Record<string, unknown> | undefined
    const chatId = String(
      (msg?.chat as Record<string, unknown> | undefined)?.id
      ?? ((cb?.message as Record<string, unknown> | undefined)?.chat as Record<string, unknown> | undefined)?.id
      ?? '',
    )
    const senderId = String(
      (msg?.from as Record<string, unknown> | undefined)?.id
      ?? (cb?.from as Record<string, unknown> | undefined)?.id
      ?? chatId,
    )
    const text = String(msg?.text ?? cb?.data ?? '').trim()
    if (!chatId || !text) return { ok: true, handled: false }
    if (cfg.allowedIds.length > 0 && !cfg.allowedIds.includes(chatId) && !cfg.allowedIds.includes(senderId)) {
      return { ok: true, handled: false }
    }
    this.bumpCounter('telegram', 'received', null)
    const reply = await this.deps.onInbound?.({
      provider: 'telegram',
      senderId,
      chatId,
      text,
      messageId: msg?.message_id ? String(msg.message_id) : undefined,
    })
    if (reply && typeof reply === 'string' && this.reveal(PROVIDER_META.telegram.tokenSecret)) {
      await this.sendMessage('telegram', { targetId: chatId, text: reply }).catch(() => {})
    }
    return { ok: true, handled: true, ...(typeof reply === 'string' ? { reply } : {}) }
  }

  /** 处理 Slack Events API 入站请求（fail-closed HMAC 验签 + challenge 握手 + 防重放去重）。 */
  async handleSlackEvent(rawBody: string, headers: { signature?: string; timestamp?: string; retryNum?: string }): Promise<{ status: number; body: Record<string, unknown> }> {
    const secret = this.reveal(PROVIDER_META.slack.signingSecret)
    if (!secret) {
      return { status: 401, body: { error: 'slack_signing_secret_not_configured' } }
    }
    if (!verifySlackSignature({
      signingSecret: secret,
      timestamp: headers.timestamp ?? '',
      rawBody,
      signature: headers.signature ?? '',
      nowMs: this.doNow().getTime(),
    })) {
      return { status: 401, body: { error: 'invalid_slack_signature' } }
    }
    if (headers.retryNum && Number(headers.retryNum) > 0) {
      return { status: 200, body: { ok: true, handled: false, skippedRetry: true } }
    }
    let payload: Record<string, unknown>
    try {
      payload = JSON.parse(rawBody || '{}') as Record<string, unknown>
    } catch {
      return { status: 400, body: { error: 'invalid_json' } }
    }
    if (payload.type === 'url_verification' && typeof payload.challenge === 'string') {
      return { status: 200, body: { challenge: payload.challenge } }
    }
    const eventId = typeof payload.event_id === 'string' ? payload.event_id.trim() : ''
    if (eventId) {
      if (this.seenSlackEvents.has(eventId)) {
        return { status: 200, body: { ok: true, handled: false, duplicate: true } }
      }
      this.seenSlackEvents.add(eventId)
      if (this.seenSlackEvents.size > 500) {
        const first = this.seenSlackEvents.values().next().value
        if (first) this.seenSlackEvents.delete(first)
      }
    }
    const cfg = this.getConfig('slack')
    if (!cfg.enabled) return { status: 200, body: { ok: true, handled: false } }
    const ev = payload.event as Record<string, unknown> | undefined
    if (!ev || ev.bot_id || ev.subtype === 'bot_message') return { status: 200, body: { ok: true, handled: false } }
    const text = String(ev.text ?? '').trim()
    const chatId = String(ev.channel ?? '')
    const senderId = String(ev.user ?? '')
    if (!text || !chatId) return { status: 200, body: { ok: true, handled: false } }
    if (cfg.allowedIds.length > 0 && !cfg.allowedIds.includes(chatId) && !cfg.allowedIds.includes(senderId)) {
      return { status: 200, body: { ok: true, handled: false } }
    }
    this.bumpCounter('slack', 'received', null)
    const reply = await this.deps.onInbound?.({ provider: 'slack', senderId, chatId, text, messageId: String(ev.ts ?? '') })
    if (reply && typeof reply === 'string' && this.reveal(PROVIDER_META.slack.tokenSecret)) {
      await this.sendMessage('slack', { targetId: chatId, text: reply }).catch(() => {})
    }
    return { status: 200, body: { ok: true, handled: true } }
  }

  /** 处理 WhatsApp Cloud API 入站事件（fail-closed HMAC-SHA256 验签 + 自动回复）。 */
  async handleWhatsappWebhook(rawBody: string, signatureHeader?: string): Promise<{ status: number; body: Record<string, unknown> }> {
    const secret = this.reveal(PROVIDER_META.whatsapp.signingSecret)
    if (!secret) {
      return { status: 401, body: { error: 'whatsapp_app_secret_not_configured' } }
    }
    if (!signatureHeader || !verifyWhatsappSignature(secret, rawBody, signatureHeader)) {
      return { status: 401, body: { error: 'invalid_whatsapp_signature' } }
    }
    const cfg = this.getConfig('whatsapp')
    if (!cfg.enabled) return { status: 200, body: { ok: true, handled: false } }
    let payload: {
      entry?: Array<{ changes?: Array<{ value?: { messages?: Array<{ id?: string; from?: string; text?: { body?: string } }> } }> }>
    }
    try {
      payload = JSON.parse(rawBody || '{}') as typeof payload
    } catch {
      return { status: 400, body: { error: 'invalid_json' } }
    }
    let handled = 0
    for (const entry of payload.entry ?? []) {
      for (const ch of entry.changes ?? []) {
        for (const msg of ch.value?.messages ?? []) {
          const from = String(msg.from ?? '').trim()
          const text = String(msg.text?.body ?? '').trim()
          if (!from || !text) continue
          if (cfg.allowedIds.length > 0 && !cfg.allowedIds.includes(from)) continue
          this.bumpCounter('whatsapp', 'received', null)
          const reply = await this.deps.onInbound?.({ provider: 'whatsapp', senderId: from, chatId: from, text, messageId: msg.id })
          if (reply && typeof reply === 'string' && this.reveal(PROVIDER_META.whatsapp.tokenSecret) && cfg.defaultTargetId) {
            await this.sendMessage('whatsapp', { targetId: from, text: reply }).catch(() => {})
          }
          handled += 1
        }
      }
    }
    return { status: 200, body: { ok: true, handled } }
  }

  verifyWhatsappChallenge(mode: string, token: string, challenge: string): string | undefined {
    const expected = this.reveal(PROVIDER_META.whatsapp.signingSecret)
    if (mode === 'subscribe' && expected && safeEqual(expected, token) && challenge) {
      return challenge
    }
    return undefined
  }

  start(): void {
    this.stopped = false
    const tg = this.getConfig('telegram')
    if (tg.enabled && tg.useLongPolling && this.reveal(PROVIDER_META.telegram.tokenSecret)) {
      this.scheduleTelegramPoll(1000)
    }
  }

  stop(): void {
    this.stopped = true
    this.stopTelegramPoll()
  }

  private stopTelegramPoll(): void {
    if (this.telegramPollTimer) {
      clearTimeout(this.telegramPollTimer)
      this.telegramPollTimer = undefined
    }
  }

  private scheduleTelegramPoll(delayMs: number): void {
    this.stopTelegramPoll()
    if (this.stopped) return
    this.telegramPollTimer = setTimeout(() => { void this.pollTelegramOnce() }, delayMs)
    this.telegramPollTimer.unref?.()
  }

  private async pollTelegramOnce(): Promise<void> {
    if (this.stopped) return
    const cfg = this.getConfig('telegram')
    const token = this.reveal(PROVIDER_META.telegram.tokenSecret)
    if (!cfg.enabled || !cfg.useLongPolling || !token) return
    try {
      const resp = await this.doFetch(`https://api.telegram.org/bot${token}/getUpdates?timeout=20&offset=${this.telegramOffset}`)
      const data = (await resp.json().catch(() => ({}))) as { ok?: boolean; result?: Array<Record<string, unknown>> }
      if (data.ok && Array.isArray(data.result)) {
        for (const upd of data.result) {
          const uid = Number(upd.update_id)
          if (Number.isInteger(uid) && uid >= this.telegramOffset) this.telegramOffset = uid + 1
          await this.handleTelegramUpdate(upd, undefined, { trustedInternalPoll: true }).catch(() => {})
        }
      }
      this.scheduleTelegramPoll(1000)
    } catch {
      this.scheduleTelegramPoll(8000)
    }
  }
}
