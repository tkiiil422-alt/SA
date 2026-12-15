/**
 * 一键 OAuth SaaS 连接器中心插件（Connectors Hub Plugin）：
 * - HTTP API：`/api/connectors*`（目录与状态查询、PKCE OAuth 向导、OAuth 回调、API Token 直连、实时体检、断开与宿主机受控代调）
 * - Director 工具：`connectors_list`、`connector_call`
 */
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import type { Vault } from '../admin/vault.ts'
import type { SubsystemPlugin } from '../plugins/types.ts'
import { ConnectorService } from './store.ts'

const ConnectTokenSchema = z.object({
  token: z.string().trim().min(6, '请填写有效的 API Token').max(4096),
  accountLabel: z.string().trim().max(120).optional(),
}).strict()

const StartOAuthSchema = z.object({
  clientId: z.string().trim().min(1, '请填写 Client ID').max(256),
  clientSecret: z.string().trim().max(512).optional(),
  redirectUri: z.string().trim().min(8).max(512),
  scopes: z.array(z.string().trim().min(1).max(160)).max(20).optional(),
}).strict()

const OAuthExchangeSchema = z.object({
  state: z.string().trim().min(8).max(256),
  code: z.string().trim().min(1).max(2048),
}).strict()

export interface ConnectorsPluginDeps {
  db: DatabaseSync
  vault: Vault
  fetchImpl?: typeof fetch
  now?: () => Date
}

export function createConnectorsPlugin(deps: ConnectorsPluginDeps): { plugin: SubsystemPlugin; service: ConnectorService } {
  const service = new ConnectorService(deps)

  const plugin: SubsystemPlugin = {
    id: 'connectors-hub',
    name: 'OAuth SaaS 连接器中心',
    description: '一键接入 Gmail、Google 日历/网盘、Outlook、Notion、Linear、Slack、GitHub，支持 PKCE OAuth 2.0、Vault 加密托管与实时体检。',
    version: '1.0.0',
    category: 'integration',
    source: 'builtin',
    routesPrefix: '/connectors',

    boardSnapshot: () => {
      const all = service.list()
      return {
        connectors: {
          total: all.length,
          connected: all.filter(c => c.connection.status === 'connected').length,
          expired: all.filter(c => c.connection.status === 'expired').length,
        },
      }
    },

    handleRoute: async ctx => {
      if (!ctx.route.startsWith('/connectors')) return false
      const { req, res, url, method, route, sendJson, parseJsonBody, decodeSegment } = ctx

      if (route === '/connectors' && method === 'GET') {
        sendJson(res, 200, { items: service.list() }, { 'cache-control': 'no-store' })
        return true
      }

      if (route === '/connectors/oauth/callback' && method === 'GET') {
        const state = url.searchParams.get('state') ?? ''
        const code = url.searchParams.get('code') ?? ''
        const err = url.searchParams.get('error') ?? ''
        if (err) {
          res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' })
          res.end(`<!doctype html><meta charset="utf-8"><p>授权取消或失败：${err.replace(/[<>&"]/g, '')}</p>`)
          return true
        }
        try {
          const view = await service.completeOAuthCallback({ state, code })
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
          res.end(`<!doctype html><meta charset="utf-8"><title>授权成功</title><p>已成功连接 ${view.name}，正在返回 Ghosyn 控制台…</p><script>try{window.opener&&window.opener.postMessage({type:'ghosyn-oauth-done',connectorId:${JSON.stringify(view.id)}},window.location.origin);window.close();}catch(e){}</script>`)
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error)
          res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' })
          res.end(`<!doctype html><meta charset="utf-8"><p>OAuth 授权失败：${msg.replace(/[<>&"]/g, '')}</p>`)
        }
        return true
      }

      const subMatch = /^\/connectors\/([^/]+)\/(connect|oauth\/start|oauth\/exchange|health|disconnect|call)$/.exec(route)
      if (subMatch && method === 'POST') {
        const id = decodeSegment(subMatch[1] ?? '')
        const action = subMatch[2]
        if (!id) { sendJson(res, 400, { error: 'invalid_path' }); return true }
        try {
          const body = await parseJsonBody(req).catch(() => ({}))
          if (action === 'connect') {
            const parsed = ConnectTokenSchema.parse(body)
            const view = service.connectWithToken(id, parsed)
            sendJson(res, 200, { ok: true, item: view })
            return true
          }
          if (action === 'oauth/start') {
            const parsed = StartOAuthSchema.parse(body)
            const out = service.startOAuth(id, parsed)
            sendJson(res, 200, { ok: true, ...out })
            return true
          }
          if (action === 'oauth/exchange') {
            const parsed = OAuthExchangeSchema.parse(body)
            const view = await service.completeOAuthCallback(parsed)
            sendJson(res, 200, { ok: true, item: view })
            return true
          }
          if (action === 'health') {
            const out = await service.healthCheck(id)
            sendJson(res, 200, out)
            return true
          }
          if (action === 'disconnect') {
            const view = service.disconnect(id)
            sendJson(res, 200, { ok: true, item: view })
            return true
          }
          if (action === 'call') {
            const callObj = body as { path?: string; method?: 'GET' | 'POST' | 'PATCH' | 'PUT'; body?: unknown; query?: Record<string, string> }
            if (!callObj?.path || typeof callObj.path !== 'string') {
              sendJson(res, 400, { error: 'invalid', message: '缺少 path 参数' })
              return true
            }
            const out = await service.callApi(id, {
              path: callObj.path,
              method: callObj.method,
              body: callObj.body,
              query: callObj.query,
            })
            sendJson(res, 200, out)
            return true
          }
        } catch (error) {
          sendJson(res, 400, { error: 'connector_error', message: error instanceof Error ? error.message : String(error) })
          return true
        }
      }

      const idMatch = /^\/connectors\/([^/]+)$/.exec(route)
      if (idMatch && method === 'GET') {
        const id = decodeSegment(idMatch[1] ?? '')
        const view = id ? service.view(id) : undefined
        if (!view) { sendJson(res, 404, { error: 'not_found', message: '找不到该连接器。' }); return true }
        sendJson(res, 200, { item: view })
        return true
      }

      return false
    },

    directorQueries: {
      connectors_list: () => {
        const items = service.list().map(c => ({
          id: c.id,
          name: c.name,
          category: c.category,
          status: c.connection.status,
          accountLabel: c.connection.accountLabel,
          lastHealthAt: c.connection.lastHealthAt,
        }))
        return { items, connectedCount: items.filter(i => i.status === 'connected').length }
      },
    },

    directorActions: {
      connector_call: async args => {
        const connectorId = typeof args.connectorId === 'string' ? args.connectorId.trim() : ''
        const path = typeof args.path === 'string' ? args.path.trim() : ''
        if (!connectorId || !path) throw new Error('connector_call 缺少 connectorId 或 path 参数')
        const method = args.method === 'POST' || args.method === 'PATCH' || args.method === 'PUT' ? args.method : 'GET'
        const query = typeof args.query === 'object' && args.query !== null && !Array.isArray(args.query)
          ? Object.fromEntries(Object.entries(args.query as Record<string, unknown>).map(([k, v]) => [k, String(v ?? '')]))
          : undefined
        return service.callApi(connectorId, { path, method, body: args.body, query })
      },
    },

    directorPromptSection: ctx => {
      const connected = service.list().filter(c => c.connection.status === 'connected')
      if (connected.length === 0 && !/(?:gmail|calendar|日历|drive|网盘|outlook|notion|linear|slack|连接器|oauth)/i.test(ctx.userMessage ?? '')) {
        return undefined
      }
      const names = connected.map(c => `${c.name}(${c.id})`).join('、')
      return [
        '## OAuth SaaS 连接器中心（已启用）',
        connected.length > 0
          ? `- 当前已连接：${names}。可调用 \`subsystem_action(connector_call, {"connectorId":"...","path":"...","method":"GET"|"POST"})\` 在宿主机安全代调接口（令牌加密托管不暴露）。`
          : '- 可调用 `platform_query(connectors_list, {})` 查看 Gmail / Google 日历 / 网盘 / Outlook / Notion / Linear / Slack / GitHub 接入状态。',
      ].join('\n')
    },
  }

  return { plugin, service }
}
