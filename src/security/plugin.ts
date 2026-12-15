/**
 * 安全策略编译器与出站代位凭据（Sentinel）代理插件：
 * - HTTP API：`/api/security/policies*`、`/api/security/sentinel/*`
 * - Director 工具：`security_policies_list`、`security_policy_compile`、`sentinel_bindings_list`
 */
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import type { Vault } from '../admin/vault.ts'
import type { EventLog } from '../ledger/events.ts'
import type { SubsystemPlugin } from '../plugins/types.ts'
import { compileNaturalLanguagePolicy, PolicyRuleStore } from './policy-compiler.ts'
import { domainMatchesAllowlist, isDisallowedPrivateHost, SentinelProxyService } from './sentinel-proxy.ts'

const CreatePolicySchema = z.object({
  name: z.string().trim().min(1).max(120),
  sourceText: z.string().trim().max(500).optional(),
  effect: z.enum(['allow', 'deny', 'confirm']),
  toolPattern: z.string().trim().min(1).max(120),
  projectScope: z.string().trim().max(80).nullable().optional(),
  domainScope: z.string().trim().max(120).nullable().optional(),
  commandPrefix: z.string().trim().max(80).nullable().optional(),
  priority: z.number().int().min(1).max(200).optional(),
  enabled: z.boolean().optional(),
}).strict()

const CreateBindingSchema = z.object({
  name: z.string().trim().min(1).max(80),
  vaultSecretName: z.string().trim().min(1).max(64),
  allowedDomains: z.array(z.string().trim().min(2).max(120)).min(1).max(20),
  headerName: z.string().trim().min(1).max(64).optional(),
  headerPrefix: z.string().max(32).optional(),
}).strict()

const SentinelFetchSchema = z.object({
  url: z.string().trim().min(1).max(2048),
  method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD']).default('GET'),
  headers: z.record(z.string().min(1).max(120), z.string().max(1000)).optional(),
  body: z.string().max(64_000).optional(),
  timeoutMs: z.number().int().min(500).max(30_000).optional(),
}).strict()

export function createSecuritySentinelPlugin(deps: {
  db: DatabaseSync
  vault: Vault
  events: EventLog
  fetchImpl?: typeof fetch
}): {
  plugin: SubsystemPlugin
  policies: PolicyRuleStore
  sentinel: SentinelProxyService
} {
  const policies = new PolicyRuleStore(deps.db)
  const sentinel = new SentinelProxyService({
    db: deps.db,
    vault: deps.vault,
    events: deps.events,
    fetchImpl: deps.fetchImpl,
  })

  const plugin: SubsystemPlugin = {
    id: 'security-sentinel',
    name: '策略规则编译与代位凭据代理',
    description: '自然语言安全策略编译为确定性规则表（含撤销与模拟测试）+ 宿主机出站代位凭据（Sentinel）域名绑定防外泄代理。',
    version: '1.0.0',
    category: 'core',
    source: 'builtin',
    routesPrefix: '/security',

    start: async () => { await sentinel.start() },
    stop: async () => { await sentinel.stop() },

    boardSnapshot: () => ({
      security: {
        activePolicies: policies.list().filter(p => p.enabled).length,
        sentinelBindings: sentinel.listBindings().length,
        sentinelBlocked: sentinel.listBindings().reduce((acc, b) => acc + b.blockedCount, 0),
        sentinelProxyUrl: sentinel.proxyUrl || null,
      },
    }),

    handleRoute: async ctx => {
      if (!ctx.route.startsWith('/security')) return false
      const { req, res, method, route, sendJson, parseJsonBody, decodeSegment } = ctx

      if (route === '/security/policies' && method === 'GET') {
        sendJson(res, 200, { items: policies.list() }, { 'cache-control': 'no-store' })
        return true
      }
      if (route === '/security/policies/compile' && method === 'POST') {
        const body = (await parseJsonBody(req)) as { text?: string }
        const draft = compileNaturalLanguagePolicy(String(body?.text ?? ''))
        sendJson(res, draft.ok ? 200 : 400, draft)
        return true
      }
      if (route === '/security/policies/evaluate' && method === 'POST') {
        const body = (await parseJsonBody(req)) as { toolName?: string; args?: Record<string, unknown>; projectId?: string }
        const result = policies.evaluate(String(body?.toolName ?? ''), body?.args ?? {}, {
          projectId: body?.projectId,
          dryRun: true,
        })
        sendJson(res, 200, result)
        return true
      }
      if (route === '/security/policies' && method === 'POST') {
        const raw = (await parseJsonBody(req)) as Record<string, unknown>
        if (typeof raw?.text === 'string' && !raw.toolPattern) {
          const draft = compileNaturalLanguagePolicy(raw.text)
          if (!draft.ok) {
            sendJson(res, 400, { error: 'rejected', message: draft.rejectedReason || draft.explanation })
            return true
          }
          const item = policies.create(draft)
          sendJson(res, 200, { ok: true, item, draft })
          return true
        }
        const parsed = CreatePolicySchema.safeParse(raw)
        if (!parsed.success) {
          sendJson(res, 400, { error: 'invalid', message: parsed.error.issues[0]?.message || '策略参数无效' })
          return true
        }
        const item = policies.create(parsed.data)
        sendJson(res, 200, { ok: true, item })
        return true
      }
      const polIdMatch = /^\/security\/policies\/([^/]+)$/.exec(route)
      if (polIdMatch) {
        const id = decodeSegment(polIdMatch[1] ?? '')
        if (!id) { sendJson(res, 400, { error: 'invalid_path' }); return true }
        if (method === 'PUT') {
          const body = (await parseJsonBody(req)) as { enabled?: boolean }
          const item = policies.setEnabled(id, body?.enabled !== false)
          sendJson(res, item ? 200 : 404, item ? { ok: true, item } : { error: 'not_found' })
          return true
        }
        if (method === 'DELETE') {
          const ok = policies.revoke(id)
          sendJson(res, ok ? 200 : 404, ok ? { ok: true, id } : { error: 'not_found' })
          return true
        }
      }

      if (route === '/security/sentinel/status' && method === 'GET') {
        const bindings = sentinel.listBindings()
        sendJson(res, 200, {
          running: Boolean(sentinel.proxyUrl),
          proxyUrl: sentinel.proxyUrl || null,
          bindingsCount: bindings.length,
          totalUseCount: bindings.reduce((s, b) => s + b.useCount, 0),
          totalBlockedCount: bindings.reduce((s, b) => s + b.blockedCount, 0),
        })
        return true
      }
      if (route === '/security/sentinel/bindings' && method === 'GET') {
        sendJson(res, 200, { items: sentinel.listBindings(), proxyUrl: sentinel.proxyUrl || null })
        return true
      }
      if (route === '/security/sentinel/bindings' && method === 'POST') {
        const parsed = CreateBindingSchema.safeParse(await parseJsonBody(req))
        if (!parsed.success) {
          sendJson(res, 400, { error: 'invalid', message: parsed.error.issues[0]?.message || '代位凭据参数无效' })
          return true
        }
        try {
          const item = sentinel.createBinding(parsed.data)
          sendJson(res, 200, { ok: true, item })
        } catch (err) {
          sendJson(res, 400, { error: 'invalid', message: err instanceof Error ? err.message : String(err) })
        }
        return true
      }
      const bindDelMatch = /^\/security\/sentinel\/bindings\/([^/]+)$/.exec(route)
      if (bindDelMatch && method === 'DELETE') {
        const id = decodeSegment(bindDelMatch[1] ?? '')
        const ok = id ? sentinel.deleteBinding(id) : false
        sendJson(res, ok ? 200 : 404, ok ? { ok: true, id } : { error: 'not_found' })
        return true
      }
      if (route === '/security/sentinel/test' && method === 'POST') {
        const body = (await parseJsonBody(req)) as { surrogateToken?: string; targetUrl?: string }
        const binding = sentinel.findBySurrogate(String(body?.surrogateToken ?? '').trim())
        if (!binding) {
          sendJson(res, 404, { ok: false, message: '未找到该代位令牌' })
          return true
        }
        try {
          const u = new URL(String(body?.targetUrl ?? ''))
          const allowed = u.protocol === 'https:'
            && !isDisallowedPrivateHost(u.hostname)
            && domainMatchesAllowlist(u.hostname, binding.allowedDomains)
          sendJson(res, 200, {
            ok: allowed,
            hostname: u.hostname,
            allowedDomains: binding.allowedDomains,
            message: allowed ? `放行：${u.hostname} 在绑定域名白名单内，代位替换允许执行。` : `拦截：${u.hostname} 不在白名单内或属于禁止的内网/非 HTTPS 地址，将触发 403 外泄阻断。`,
          })
        } catch {
          sendJson(res, 400, { ok: false, message: '测试 URL 格式无效' })
        }
        return true
      }

      return false
    },

    directorQueries: {
      security_policies_list: () => ({ items: policies.list() }),
      security_policy_compile: args => compileNaturalLanguagePolicy(String(args.text ?? '')),
      sentinel_bindings_list: () => ({ items: sentinel.listBindings(), proxyUrl: sentinel.proxyUrl || null }),
    },

    directorActions: {
      sentinel_fetch: async args => {
        const parsed = SentinelFetchSchema.parse(args)
        const out = await sentinel.forwardRequest({
          targetUrl: parsed.url,
          method: parsed.method,
          headers: parsed.headers,
          body: parsed.body,
          timeoutMs: parsed.timeoutMs ?? 15_000,
        })
        return {
          ok: out.ok,
          status: out.status,
          ...(out.blocked ? { blocked: true, reason: out.reason } : {}),
          headers: out.headers,
          body: out.body.slice(0, 12_000),
        }
      },
    },

    directorPromptSection: ctx => {
      const bindings = sentinel.listBindings()
      if (bindings.length === 0 && !/(?:sentinel|代位|凭据代理|策略规则)/i.test(ctx.userMessage ?? '')) {
        return undefined
      }
      return [
        `## 安全策略与 Sentinel 代位凭据代理（已配置 ${bindings.length} 条域名绑定）`,
        '- 自定义插件 HTTP 动作、host_http_probe 与 `subsystem_action(sentinel_fetch)` 检测到 `ghosyn_surr_*` 代位令牌时会自动经宿主机 Sentinel 代理执行域名白名单校验、SSRF/重定向阻断、末跳真凭据注入与响应脱敏。',
      ].join('\n')
    },
  }

  return { plugin, policies, sentinel }
}
