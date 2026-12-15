/**
 * PWA Web Push 原生推送插件：
 * - HTTP API：`/api/push/vapid-public-key`、`/api/push/subscriptions`、`/api/push/subscribe`、`/api/push/test`
 * - 自动监听领域事件（工单完工/需人工介入），向已订阅的手机/桌面 PWA 推送原生系统提醒
 */
import type { DatabaseSync } from 'node:sqlite'
import type { SubsystemPlugin } from '../plugins/types.ts'
import { WebPushService } from './service.ts'

export function createWebPushPlugin(deps: {
  db: DatabaseSync
  stateDir: string
  fetchImpl?: typeof fetch
}): { plugin: SubsystemPlugin; service: WebPushService } {
  const service = new WebPushService(deps)

  const plugin: SubsystemPlugin = {
    id: 'pwa-web-push',
    name: 'PWA 原生推送与后台提醒',
    description: '基于标准 P-256 VAPID 协议向手机与桌面 PWA 推送审批待办、定时巡检变更与工单完工提醒。',
    version: '1.0.0',
    category: 'integration',
    source: 'builtin',
    routesPrefix: '/push',

    handleRoute: async ctx => {
      if (!ctx.route.startsWith('/push')) return false
      const { req, res, method, route, sendJson, parseJsonBody, decodeSegment } = ctx

      if (route === '/push/vapid-public-key' && method === 'GET') {
        sendJson(res, 200, { publicKey: service.keys.publicKey })
        return true
      }
      if (route === '/push/subscriptions' && method === 'GET') {
        sendJson(res, 200, { items: service.list() })
        return true
      }
      if (route === '/push/subscribe' && method === 'POST') {
        try {
          const body = (await parseJsonBody(req)) as { endpoint?: string; keys?: { p256dh?: string; auth?: string } }
          if (!body?.endpoint) { sendJson(res, 400, { error: 'invalid', message: '缺少推送订阅 endpoint' }); return true }
          const ua = typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : ''
          const item = service.subscribe({ endpoint: body.endpoint, keys: body.keys, userAgent: ua })
          sendJson(res, 200, { ok: true, item })
        } catch (err) {
          sendJson(res, 400, { error: 'invalid', message: err instanceof Error ? err.message : '订阅失败' })
        }
        return true
      }
      if (route === '/push/subscribe' && method === 'DELETE') {
        const endpoint = ctx.url.searchParams.get('endpoint') ?? ''
        const ok = service.unsubscribe(endpoint)
        sendJson(res, ok ? 200 : 404, ok ? { ok: true } : { error: 'not_found' })
        return true
      }
      const delMatch = /^\/push\/subscriptions\/([^/]+)$/.exec(route)
      if (delMatch && method === 'DELETE') {
        const id = decodeSegment(delMatch[1] ?? '')
        const ok = id ? service.unsubscribe(id) : false
        sendJson(res, ok ? 200 : 404, ok ? { ok: true, id } : { error: 'not_found' })
        return true
      }
      if (route === '/push/test' && method === 'POST') {
        const body = (await parseJsonBody(req).catch(() => ({}))) as { title?: string; body?: string }
        const out = await service.broadcast({
          title: body?.title?.trim() || 'Ghosyn 后台推送测试',
          body: body?.body?.trim() || 'PWA 原生推送通道已联通，待审批与定时巡检将实时送达。',
          url: '/#/director',
          tag: 'ghosyn-test',
        })
        sendJson(res, 200, { ok: true, ...out })
        return true
      }
      return false
    },

    onDomainEvent: event => {
      if (event.type === 'ticket.ended') {
        const abnormal = event.data.outcome === 'stopped' || event.data.outcome === 'dropped'
        void service.broadcast({
          title: abnormal ? 'Ghosyn 工单已中止' : 'Ghosyn 工单已完成',
          body: `工单 ${event.data.ticketId} 已结束（${event.data.outcome}），点击查看结果与验收回执。`,
          url: `/#/tickets/${encodeURIComponent(event.data.ticketId)}`,
          tag: `ticket-${event.data.ticketId}`,
        }).catch(() => {})
      }
    },
  }

  return { plugin, service }
}
