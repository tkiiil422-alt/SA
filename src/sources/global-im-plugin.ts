/**
 * 海外高频 IM 双向通道插件（Telegram / Slack / WhatsApp Cloud API）：
 * - HTTP 管理 API：`/api/im/channels`、`PUT /api/im/channels/:provider`、`POST /api/im/channels/:provider/test`、`POST /api/im/channels/:provider/send`
 * - Webhook 入口：`/api/im/telegram/webhook`、`/api/im/slack/events`、`/api/im/whatsapp/webhook`
 * - Director 工具：`im_channels_status`、`im_channel_send`
 */
import type { DatabaseSync } from 'node:sqlite'
import type { IncomingMessage } from 'node:http'
import type { Vault } from '../admin/vault.ts'
import type { EventLog } from '../ledger/events.ts'
import type { SubsystemPlugin } from '../plugins/types.ts'
import { GlobalImService, type GlobalImInboundMessage, type GlobalImProvider } from './global-im.ts'

function readRawBody(req: IncomingMessage, maxBytes = 1024 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    req.on('data', (c: Buffer) => {
      total += c.length
      if (total > maxBytes) { reject(new Error('请求体超过大小限制')); req.destroy(); return }
      chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function isProvider(v: string | undefined): v is GlobalImProvider {
  return v === 'telegram' || v === 'slack' || v === 'whatsapp'
}

export function createGlobalImPlugin(deps: {
  db: DatabaseSync
  vault: Vault
  events?: EventLog
  onInbound?: (msg: GlobalImInboundMessage) => Promise<string | void>
  fetchImpl?: typeof fetch
}): { plugin: SubsystemPlugin; service: GlobalImService } {
  const service = new GlobalImService(deps)

  const plugin: SubsystemPlugin = {
    id: 'global-im-channels',
    name: '海外 IM 双向通道（Telegram / Slack / WhatsApp）',
    description: '支持 Telegram Bot、Slack Events API 与 WhatsApp Cloud API 双向对话、加密令牌托管、签名校验与消息推送。',
    version: '1.0.0',
    category: 'integration',
    source: 'builtin',
    routesPrefix: '/im',

    start: () => service.start(),
    stop: () => service.stop(),

    handleRoute: async ctx => {
      if (!ctx.route.startsWith('/im')) return false
      const { req, res, url, method, route, sendJson, parseJsonBody, decodeSegment } = ctx

      if (route === '/im/channels' && method === 'GET') {
        sendJson(res, 200, { items: service.list() }, { 'cache-control': 'no-store' })
        return true
      }

      if (route === '/im/telegram/webhook' && method === 'POST') {
        try {
          const raw = await readRawBody(req)
          let parsed: Record<string, unknown>
          try {
            parsed = JSON.parse(raw || '{}') as Record<string, unknown>
          } catch {
            sendJson(res, 400, { ok: false, error: 'invalid_json' })
            return true
          }
          const secret = typeof req.headers['x-telegram-bot-api-secret-token'] === 'string'
            ? req.headers['x-telegram-bot-api-secret-token']
            : undefined
          const out = await service.handleTelegramUpdate(parsed, secret)
          sendJson(res, 200, out)
        } catch (err) {
          sendJson(res, 403, { ok: false, error: err instanceof Error ? err.message : 'webhook_error' })
        }
        return true
      }

      if (route === '/im/slack/events' && method === 'POST') {
        const raw = await readRawBody(req)
        const out = await service.handleSlackEvent(raw, {
          signature: typeof req.headers['x-slack-signature'] === 'string' ? req.headers['x-slack-signature'] : undefined,
          timestamp: typeof req.headers['x-slack-request-timestamp'] === 'string' ? req.headers['x-slack-request-timestamp'] : undefined,
          retryNum: typeof req.headers['x-slack-retry-num'] === 'string' ? req.headers['x-slack-retry-num'] : undefined,
        })
        sendJson(res, out.status, out.body)
        return true
      }

      if (route === '/im/whatsapp/webhook') {
        if (method === 'GET') {
          const challenge = service.verifyWhatsappChallenge(
            url.searchParams.get('hub.mode') ?? '',
            url.searchParams.get('hub.verify_token') ?? '',
            url.searchParams.get('hub.challenge') ?? '',
          )
          if (challenge) {
            res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
            res.end(challenge)
          } else {
            sendJson(res, 403, { error: 'verify_failed' })
          }
          return true
        }
        if (method === 'POST') {
          const raw = await readRawBody(req)
          const sig = typeof req.headers['x-hub-signature-256'] === 'string' ? req.headers['x-hub-signature-256'] : undefined
          const out = await service.handleWhatsappWebhook(raw, sig)
          sendJson(res, out.status, out.body)
          return true
        }
      }

      const subMatch = /^\/im\/channels\/([^/]+)\/(test|send)$/.exec(route)
      if (subMatch && method === 'POST') {
        const provider = decodeSegment(subMatch[1] ?? '')
        const action = subMatch[2]
        if (!isProvider(provider)) { sendJson(res, 404, { error: 'unknown_provider' }); return true }
        if (action === 'test') {
          sendJson(res, 200, await service.testConnection(provider))
          return true
        }
        try {
          const body = (await parseJsonBody(req)) as { targetId?: string; text?: string }
          if (!body?.text?.trim()) { sendJson(res, 400, { error: 'invalid', message: '消息内容不能为空' }); return true }
          sendJson(res, 200, await service.sendMessage(provider, { targetId: body.targetId, text: body.text }))
        } catch (err) {
          sendJson(res, 400, { ok: false, message: err instanceof Error ? err.message : String(err) })
        }
        return true
      }

      const cfgMatch = /^\/im\/channels\/([^/]+)$/.exec(route)
      if (cfgMatch && method === 'PUT') {
        const provider = decodeSegment(cfgMatch[1] ?? '')
        if (!isProvider(provider)) { sendJson(res, 404, { error: 'unknown_provider' }); return true }
        const body = (await parseJsonBody(req)) as {
          enabled?: boolean
          allowedIds?: string[]
          defaultTargetId?: string
          useLongPolling?: boolean
          botToken?: string
          signingSecret?: string
        }
        const item = service.updateConfig(provider, body ?? {})
        sendJson(res, 200, { ok: true, item })
        return true
      }

      return false
    },

    directorQueries: {
      im_channels_status: () => ({ items: service.list() }),
    },

    directorActions: {
      im_channel_send: async args => {
        const provider = typeof args.provider === 'string' ? args.provider.trim() : ''
        const text = typeof args.text === 'string' ? args.text.trim() : ''
        const targetId = typeof args.targetId === 'string' ? args.targetId.trim() : undefined
        if (!isProvider(provider) || !text) throw new Error('im_channel_send 需要 provider (telegram|slack|whatsapp) 与 text')
        return service.sendMessage(provider, { targetId, text })
      },
    },
  }

  return { plugin, service }
}
