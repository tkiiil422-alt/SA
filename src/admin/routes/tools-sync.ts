/**
 * 跨工具统一 MCP/SKILL 同步、服务商双模式与本地代理探测路由（`/tools/sync/*`、`/tools/assignments`、`/tools/provider-policy`、`/tools/proxy-probe`）。
 *
 * 与既有 `councils-runtime.ts` 中的 `/tools/status` 等版本管理路由完全隔离，不产生任何路径冲突。
 */
import { z } from 'zod'
import { AdminError } from '../host.ts'
import { invalid, issuesOf, parseJsonBody, sendJson } from '../http.ts'
import { SyncToolIdSchema } from '../options.ts'
import { ToolSyncError } from '../../tools/sync-service.ts'
import type { ToolProviderPolicyConfig } from '../../shared/api-types.ts'
import type { AdminRouteDeps, AdminRouteRequest } from './types.ts'

const AssignmentsSchema = z.object({
  mcps: z.array(z.object({
    id: z.string().trim().min(1).max(64),
    tools: z.array(SyncToolIdSchema).max(10),
  }).strict()).max(100).optional(),
  skills: z.array(z.object({
    id: z.string().trim().min(1).max(64),
    enabledTools: z.array(SyncToolIdSchema).max(10),
  }).strict()).max(300).optional(),
}).strict()

const SyncTargetBodySchema = z.object({
  tools: z.array(SyncToolIdSchema).max(10).optional(),
}).strict()

const ToolBindingSchema = z.object({
  mode: z.enum(['official', 'third_party']),
  providerId: z.string().trim().max(64).optional(),
  model: z.string().trim().max(120).optional(),
  modelOverride: z.record(z.string().trim().min(1).max(120), z.string().trim().min(1).max(120)).optional(),
}).strict()

const ProviderPolicySchema = z.object({
  defaultMode: z.enum(['official', 'third_party']),
  defaultProviderId: z.string().trim().max(64).optional(),
  defaultModel: z.string().trim().max(120).optional(),
  tools: z.record(z.string(), ToolBindingSchema).default({}),
}).strict()

const ProxyProbeSchema = z.object({
  toolIds: z.array(SyncToolIdSchema).max(10).optional(),
  timeoutMs: z.number().int().min(1_000).max(30_000).optional(),
}).strict()

const HANDLED_ROUTES = new Set([
  '/tools/sync/state',
  '/tools/assignments',
  '/tools/sync/preview',
  '/tools/sync',
  '/tools/provider-policy',
  '/tools/proxy-probe',
])

export async function handleToolsSyncRoutes(
  deps: AdminRouteDeps,
  { req, res, method, route }: AdminRouteRequest,
): Promise<boolean> {
  if (!HANDLED_ROUTES.has(route)) return false

  const requireSync = () => {
    if (!deps.toolSync) throw new AdminError('not_found', '跨工具同步服务未启用。', 404)
    return deps.toolSync
  }

  const runSync = <T>(work: () => T): T => {
    try {
      return work()
    } catch (err) {
      if (err instanceof ToolSyncError) {
        throw new AdminError('tools_sync', err.message, err.status)
      }
      throw err
    }
  }

  if (route === '/tools/sync/state' && method === 'GET') {
    const sync = requireSync()
    sendJson(res, 200, runSync(() => sync.getState()))
    return true
  }

  if (route === '/tools/assignments' && method === 'PUT') {
    const sync = requireSync()
    const parsed = AssignmentsSchema.safeParse(await parseJsonBody(req))
    if (!parsed.success) {
      invalid(res, issuesOf(parsed.error))
      return true
    }
    const state = runSync(() => sync.updateAssignments({
      ...(parsed.data.mcps ? { mcps: parsed.data.mcps } : {}),
      ...(parsed.data.skills ? { skills: parsed.data.skills } : {}),
    }))
    try {
      deps.events.add({
        kind: 'tools.assignments_updated',
        level: 'info',
        text: `已更新跨工具 MCP/SKILL 应用勾选配置（MCP ${parsed.data.mcps?.length ?? 0} 项，SKILL ${parsed.data.skills?.length ?? 0} 项）`,
      })
    } catch { /* best effort */ }
    sendJson(res, 200, state)
    return true
  }

  if (route === '/tools/sync/preview' && method === 'POST') {
    const sync = requireSync()
    const raw = await parseJsonBody(req)
    const parsed = SyncTargetBodySchema.safeParse(raw ?? {})
    if (!parsed.success) {
      invalid(res, issuesOf(parsed.error))
      return true
    }
    const preview = runSync(() => sync.previewSync(parsed.data.tools))
    sendJson(res, 200, preview)
    return true
  }

  if (route === '/tools/sync' && method === 'POST') {
    const sync = requireSync()
    const raw = await parseJsonBody(req)
    const parsed = SyncTargetBodySchema.safeParse(raw ?? {})
    if (!parsed.success) {
      invalid(res, issuesOf(parsed.error))
      return true
    }
    const result = runSync(() => sync.applySync(parsed.data.tools))
    try {
      deps.events.add({
        kind: 'tools.synced',
        level: result.ok ? 'info' : 'warn',
        text: result.ok
          ? `已完成跨工具配置同步（覆盖 ${result.results.length} 个工具）`
          : '跨工具同步部分失败，请检查同步结果明细',
      })
    } catch { /* best effort */ }
    sendJson(res, result.ok ? 200 : 207, result)
    return true
  }

  if (route === '/tools/provider-policy' && method === 'GET') {
    const sync = requireSync()
    sendJson(res, 200, runSync(() => sync.getProviderPolicy()))
    return true
  }

  if (route === '/tools/provider-policy' && method === 'PUT') {
    const sync = requireSync()
    const parsed = ProviderPolicySchema.safeParse(await parseJsonBody(req))
    if (!parsed.success) {
      invalid(res, issuesOf(parsed.error))
      return true
    }
    const policy = runSync(() => sync.updateProviderPolicy(parsed.data as ToolProviderPolicyConfig))
    const { proxyCapabilities } = sync.getProviderPolicy()
    try {
      deps.events.add({
        kind: 'tools.provider_policy_updated',
        level: 'info',
        text: `已更新 AI 工具服务商策略（默认模式：${policy.defaultMode === 'official' ? '官方账号登录' : '三方服务商'}）`,
      })
    } catch { /* best effort */ }
    sendJson(res, 200, { ok: true, policy, proxyCapabilities })
    return true
  }

  if (route === '/tools/proxy-probe' && method === 'POST') {
    if (!deps.proxyProbe) {
      throw new AdminError('not_found', '本地代理可行性探测服务未启用。', 404)
    }
    const raw = await parseJsonBody(req)
    const parsed = ProxyProbeSchema.safeParse(raw ?? {})
    if (!parsed.success) {
      invalid(res, issuesOf(parsed.error))
      return true
    }
    const result = await deps.proxyProbe.probe({
      ...(parsed.data.toolIds ? { toolIds: parsed.data.toolIds } : {}),
      ...(parsed.data.timeoutMs !== undefined ? { timeoutMs: parsed.data.timeoutMs } : {}),
    })
    try {
      deps.events.add({
        kind: 'tools.proxy_probed',
        level: 'info',
        text: `已完成 ${result.results.length} 个 AI 工具的本地代理转发与回退策略实测`,
      })
    } catch { /* best effort */ }
    sendJson(res, 200, result)
    return true
  }

  sendJson(res, 405, { error: 'method_not_allowed', message: '请求方法不被支持。' })
  return true
}
