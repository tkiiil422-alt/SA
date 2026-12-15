/**
 * 全能能力中心与自定义插件管理路由（`/hub/*` & `/plugins/custom*` · SuperAgent 3.0）。
 */
import { z, ZodError } from 'zod'
import { AdminError } from '../host.ts'
import { decodeSegment, invalid, issuesOf, parseJsonBody, sendJson } from '../http.ts'
import { CUSTOM_PLUGIN_STARTER_TEMPLATES } from '../../plugins/custom-loader.ts'
import type { AdminRouteDeps, AdminRouteRequest } from './types.ts'

const UpsertPresetSchema = z.object({
  id: z.string().trim().max(49).optional(),
  name: z.string().trim().min(1, '请填写角色名称').max(60),
  description: z.string().trim().min(1, '请填写角色简介').max(300),
  rolePrompt: z.string().trim().min(1, '请填写角色行动指引').max(4000),
  defaultRunnerId: z.string().trim().min(1).max(40).default('pi'),
  defaultModel: z.string().trim().max(200).optional(),
  pluginIds: z.array(z.string().trim().min(1).max(60)).max(20).optional(),
  skillSlugs: z.array(z.string().trim().min(1).max(80)).max(20).optional(),
}).strict()

const HubLaunchSchema = z.object({
  presetId: z.string().trim().min(1).max(64).optional(),
  prompt: z.string().trim().min(1, '请描述要完成的任务内容').max(10_000),
  projectId: z.string().regex(/^p_[A-Za-z0-9]{1,32}$/, '项目编号不合法').optional(),
  projectMode: z.enum(['copy', 'direct', 'worktree']).optional(),
  runnerId: z.string().trim().max(40).optional(),
  model: z.string().max(200).optional(),
  thinkingLevel: z.enum(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']).optional(),
  permissionMode: z.enum(['plan', 'manual', 'acceptEdits', 'auto', 'bypassPermissions', 'dontAsk']).optional(),
}).strict()

const CustomPluginTestSchema = z.object({
  actionName: z.string().trim().min(1, '请指定要试跑的动作名称').max(64),
  args: z.record(z.string(), z.unknown()).default({}),
}).strict()

export async function handleHubRoutes(deps: AdminRouteDeps, { req, res, method, route }: AdminRouteRequest): Promise<boolean> {
  const { host, events, plugins, presets, customPlugins, skills, runners, store } = deps

  if (route === '/hub/summary' && method === 'GET') {
    const publicOpts = store.getPublic()
    sendJson(res, 200, {
      presets: presets?.list() ?? [],
      plugins: plugins?.list() ?? [],
      customPlugins: customPlugins?.listManifests() ?? [],
      templates: CUSTOM_PLUGIN_STARTER_TEMPLATES,
      runners: runners?.list() ?? [],
      skillsCount: skills?.list({ limit: 1 }).total ?? 0,
      externalMcpCount: publicOpts.mcp.servers.filter(s => s.enabled).length,
    })
    return true
  }

  if (route === '/hub/presets' && method === 'POST') {
    if (!presets) throw new AdminError('not_found', '角色预设模块尚未启用。', 404)
    const parsed = UpsertPresetSchema.safeParse(await parseJsonBody(req))
    if (!parsed.success) { invalid(res, issuesOf(parsed.error)); return true }
    try {
      const item = presets.upsert(parsed.data)
      events.add({
        kind: 'hub.preset_saved',
        level: 'info',
        text: `保存自定义角色预设「${item.name}」(${item.id})`,
        data: { presetId: item.id, runnerId: item.defaultRunnerId },
      })
      sendJson(res, 200, { ok: true, item })
    } catch (error) {
      throw new AdminError('invalid', error instanceof Error ? error.message : String(error), 400)
    }
    return true
  }

  const presetDelMatch = /^\/hub\/presets\/([^/]+)$/.exec(route)
  if (presetDelMatch !== null && method === 'DELETE') {
    if (!presets) throw new AdminError('not_found', '角色预设模块尚未启用。', 404)
    const id = decodeSegment(presetDelMatch[1] ?? '')
    if (!id) { sendJson(res, 400, { error: 'invalid_path', message: '角色预设编号不合法。' }); return true }
    const out = presets.delete(id)
    if (!out.ok) {
      sendJson(res, out.reason?.includes('不可删除') ? 400 : 404, { error: 'cannot_delete', message: out.reason || '删除失败' })
      return true
    }
    events.add({ kind: 'hub.preset_deleted', level: 'info', text: `删除自定义角色预设 ${id}` })
    sendJson(res, 200, { ok: true, id })
    return true
  }

  if (route === '/hub/launch' && method === 'POST') {
    const parsed = HubLaunchSchema.safeParse(await parseJsonBody(req))
    if (!parsed.success) { invalid(res, issuesOf(parsed.error)); return true }
    const preset = parsed.data.presetId ? presets?.get(parsed.data.presetId) : undefined
    if (parsed.data.presetId && !preset) {
      throw new AdminError('not_found', `找不到角色预设：${parsed.data.presetId}`, 404)
    }
    const runnerId = parsed.data.runnerId?.trim() || preset?.defaultRunnerId || 'pi'
    if (runnerId !== 'pi' && runners && !runners.get(runnerId)) {
      throw new AdminError('invalid', `未知的执行引擎：${runnerId}`, 400, {
        issues: [{ path: 'runnerId', message: `未注册的执行器：${runnerId}` }],
      })
    }
    const fullPrompt = preset
      ? `【角色预设：${preset.name}】\n${preset.rolePrompt}\n\n【具体任务目标】\n${parsed.data.prompt}`
      : parsed.data.prompt
    const selectedModel = parsed.data.model?.trim() || preset?.defaultModel
    const hasRunnerOpts = runnerId !== 'pi'
      || Boolean(selectedModel)
      || Boolean(parsed.data.thinkingLevel)
      || Boolean(parsed.data.permissionMode)
    const created = await host.createTicket(
      fullPrompt,
      selectedModel,
      undefined,
      parsed.data.projectId,
      undefined,
      undefined,
      parsed.data.projectId ? (parsed.data.projectMode ?? 'worktree') : undefined,
      hasRunnerOpts
        ? {
            runnerId,
            ...(selectedModel ? { model: selectedModel } : {}),
            ...(parsed.data.thinkingLevel ? { thinkingLevel: parsed.data.thinkingLevel } : {}),
            ...(parsed.data.permissionMode ? { permissionMode: parsed.data.permissionMode } : {}),
          }
        : undefined,
    )
    events.add({
      kind: 'hub.launched',
      level: 'info',
      ...(created.ticketId ? { ticketId: created.ticketId } : {}),
      text: `通过能力中心一键派单 [${preset?.name || runnerId}]`,
      data: { presetId: preset?.id, runnerId, ticketId: created.ticketId },
    })
    sendJson(res, 200, { ok: true, runnerId, ...created })
    return true
  }

  if (route === '/plugins/custom' && method === 'GET') {
    sendJson(res, 200, {
      items: customPlugins?.listManifests() ?? [],
      templates: CUSTOM_PLUGIN_STARTER_TEMPLATES,
    })
    return true
  }

  if (route === '/plugins/custom' && method === 'POST') {
    if (!customPlugins) throw new AdminError('not_found', '自定义插件引擎尚未启用。', 404)
    const body = await parseJsonBody(req)
    try {
      const saved = await customPlugins.saveAndRegister(body)
      events.add({
        kind: 'plugin.custom_saved',
        level: 'info',
        text: `${saved.replaced ? '热更新' : '安装并热启用'}自定义插件「${saved.manifest.name}」(${saved.manifest.id})`,
        data: { pluginId: saved.manifest.id, actionCount: saved.manifest.actions.length },
      })
      sendJson(res, 200, { ok: true, ...saved })
    } catch (error) {
      if (error instanceof ZodError) {
        invalid(res, issuesOf(error))
        return true
      }
      throw new AdminError('invalid', error instanceof Error ? error.message : String(error), 400)
    }
    return true
  }

  const customTestMatch = /^\/plugins\/custom\/([^/]+)\/test$/.exec(route)
  if (customTestMatch !== null && method === 'POST') {
    if (!customPlugins) throw new AdminError('not_found', '自定义插件引擎尚未启用。', 404)
    const id = decodeSegment(customTestMatch[1] ?? '')
    if (!id) { sendJson(res, 400, { error: 'invalid_path', message: '插件编号不合法。' }); return true }
    const parsed = CustomPluginTestSchema.safeParse(await parseJsonBody(req))
    if (!parsed.success) { invalid(res, issuesOf(parsed.error)); return true }
    try {
      const result = await customPlugins.testAction(id, parsed.data.actionName, parsed.data.args)
      sendJson(res, 200, result)
    } catch (error) {
      throw new AdminError('invalid', error instanceof Error ? error.message : String(error), 400)
    }
    return true
  }

  const customDelMatch = /^\/plugins\/custom\/([^/]+)$/.exec(route)
  if (customDelMatch !== null && method === 'DELETE') {
    if (!customPlugins) throw new AdminError('not_found', '自定义插件引擎尚未启用。', 404)
    const id = decodeSegment(customDelMatch[1] ?? '')
    if (!id) { sendJson(res, 400, { error: 'invalid_path', message: '插件编号不合法。' }); return true }
    const removed = await customPlugins.remove(id)
    if (!removed) {
      sendJson(res, 404, { error: 'not_found', message: `找不到自定义插件：${id}` })
      return true
    }
    events.add({ kind: 'plugin.custom_removed', level: 'info', text: `卸载并删除自定义插件 ${id}` })
    sendJson(res, 200, { ok: true, id })
    return true
  }

  return false
}
