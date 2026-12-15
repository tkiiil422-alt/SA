/**
 * 「幕僚长」多角色常驻 Bot 团队与自然语言 Routine 插件：
 * - HTTP API：`/api/team/bots*`、`/api/team/templates*`、`/api/team/nl-routine/*`、`/api/team/relay`、`/api/team/handoffs`
 * - Director 工具：`team_bots_list`、`team_handoff`、`team_template_activate`、`team_routine_compile`
 */
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import type { MemoryStore } from '../memory/store.ts'
import type { SubsystemPlugin } from '../plugins/types.ts'
import type { SchedulerService } from '../scheduler/service.ts'
import { compileNaturalLanguageRoutine } from './nl-routine.ts'
import { BotTeamStore, type PersistentBotRecord } from './store.ts'
import { CHIEF_OF_STAFF_TEMPLATES, getRoutineTemplate } from './templates.ts'

const BotCreateSchema = z.object({
  handle: z.string().trim().min(2).max(32),
  name: z.string().trim().min(1).max(40),
  avatar: z.string().trim().max(8).optional(),
  roleTitle: z.string().trim().max(80).optional(),
  persona: z.string().trim().min(4).max(4000),
  allowedTools: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
  autonomyLevel: z.enum(['read_only', 'confirm_write', 'autonomous']).optional(),
  modelOverride: z.string().trim().max(120).nullable().optional(),
  enabled: z.boolean().optional(),
}).strict()

const BotUpdateSchema = BotCreateSchema.omit({ handle: true }).partial().strict()

const RelaySchema = z.object({
  sessionId: z.string().trim().max(200).default('console'),
  fromHandle: z.string().trim().max(40).default('chief'),
  toHandle: z.string().trim().min(1).max(40),
  task: z.string().trim().min(1).max(2000),
}).strict()

export interface BotTeamPluginDeps {
  db: DatabaseSync
  memories: MemoryStore
  scheduler?: SchedulerService
  runBotTurn?: (input: {
    bot: PersistentBotRecord
    task: string
    sessionId: string
  }) => Promise<{ reply: string }>
}

const TEAM_HANDLES = new WeakMap<SubsystemPlugin, BotTeamStore>()

/** 读取幕僚长多角色团队插件绑定的底层 BotTeamStore（供 Director 实时执行角色权限边界与独立记忆隔离）。 */
export function getBotTeamStore(plugin: SubsystemPlugin | undefined): BotTeamStore | undefined {
  return plugin ? TEAM_HANDLES.get(plugin) : undefined
}

export function createBotTeamPlugin(deps: BotTeamPluginDeps): { plugin: SubsystemPlugin; store: BotTeamStore } {
  const store = new BotTeamStore(deps.db)

  const executeHandoff = async (input: { sessionId: string; fromHandle: string; toHandle: string; task: string }) => {
    const bot = store.getByHandle(input.toHandle)
    if (!bot || !bot.enabled) {
      throw new Error(`找不到已启用的常驻角色 @${input.toHandle}`)
    }
    const botMemories = deps.memories.list({
      scope: 'user',
      ownerKey: bot.memoryNamespace,
      enforceVisibility: true,
      trustedOwner: true,
      limit: 6,
    }).items

    let reply = ''
    let status: 'completed' | 'failed' = 'completed'
    if (deps.runBotTurn) {
      try {
        const res = await deps.runBotTurn({ bot, task: input.task, sessionId: input.sessionId })
        reply = res.reply
      } catch (err) {
        status = 'failed'
        reply = `交接执行失败：${err instanceof Error ? err.message : String(err)}`
      }
    } else {
      reply = `[${bot.avatar} ${bot.name} (@${bot.handle})] 已接收来自 @${input.fromHandle} 的任务（独立记忆 ${botMemories.length} 条，权限档位：${bot.autonomyLevel}）：${input.task}`
    }

    const handoff = store.recordHandoff({
      sessionId: input.sessionId,
      fromHandle: input.fromHandle.replace(/^@/, ''),
      toHandle: bot.handle,
      task: input.task,
      resultSummary: reply,
      status,
    })
    return { ok: status === 'completed', bot, handoff, reply, memoryCount: botMemories.length }
  }

  const plugin: SubsystemPlugin = {
    id: 'chief-team',
    name: '幕僚长与常驻角色团队',
    description: '多角色常驻 Bot 团队（独立人设、独立记忆、独立权限）、@ 接力协作、幕僚长主动 Routine 模板与自然语言托管编译。',
    version: '1.0.0',
    category: 'planning',
    source: 'builtin',
    routesPrefix: '/team',

    boardSnapshot: () => {
      const bots = store.listBots()
      return {
        team: {
          totalBots: bots.length,
          enabledBots: bots.filter(b => b.enabled).length,
          templates: CHIEF_OF_STAFF_TEMPLATES.length,
        },
      }
    },

    handleRoute: async ctx => {
      if (!ctx.route.startsWith('/team')) return false
      const { req, res, url, method, route, sendJson, parseJsonBody, decodeSegment, clampInt } = ctx

      if (route === '/team/bots' && method === 'GET') {
        const bots = store.listBots().map(b => ({
          ...b,
          memoryCount: deps.memories.list({
            scope: 'user',
            ownerKey: b.memoryNamespace,
            enforceVisibility: true,
            trustedOwner: true,
            limit: 100,
          }).total,
        }))
        sendJson(res, 200, { items: bots, total: bots.length })
        return true
      }

      if (route === '/team/bots' && method === 'POST') {
        try {
          const parsed = BotCreateSchema.parse(await parseJsonBody(req))
          const item = store.createBot(parsed)
          sendJson(res, 200, { ok: true, item })
        } catch (err) {
          sendJson(res, 400, { error: 'invalid', message: err instanceof Error ? err.message : '创建角色失败' })
        }
        return true
      }

      const botMemMatch = /^\/team\/bots\/([^/]+)\/memories$/.exec(route)
      if (botMemMatch) {
        const id = decodeSegment(botMemMatch[1] ?? '')
        const bot = id ? (store.getById(id) ?? store.getByHandle(id)) : undefined
        if (!bot) { sendJson(res, 404, { error: 'not_found', message: '找不到该角色。' }); return true }
        if (method === 'GET') {
          const items = deps.memories.list({
            scope: 'user',
            ownerKey: bot.memoryNamespace,
            enforceVisibility: true,
            trustedOwner: true,
            limit: 100,
          }).items
          sendJson(res, 200, { bot, items, total: items.length })
          return true
        }
        if (method === 'POST') {
          const body = (await parseJsonBody(req)) as { title?: string; content?: string; kind?: 'preference' | 'fact' | 'pitfall' | 'decision' | 'retro' }
          if (!body?.title?.trim() || !body?.content?.trim()) {
            sendJson(res, 400, { error: 'invalid', message: '请填写标题与内容' })
            return true
          }
          const saved = deps.memories.save({
            scope: 'user',
            kind: body.kind ?? 'fact',
            ownerKey: bot.memoryNamespace,
            title: body.title.trim(),
            content: body.content.trim(),
            source: 'user',
          })
          sendJson(res, 200, { ok: true, item: saved })
          return true
        }
      }

      const botIdMatch = /^\/team\/bots\/([^/]+)$/.exec(route)
      if (botIdMatch) {
        const id = decodeSegment(botIdMatch[1] ?? '')
        if (!id) { sendJson(res, 400, { error: 'invalid_path' }); return true }
        if (method === 'PUT') {
          try {
            const parsed = BotUpdateSchema.parse(await parseJsonBody(req))
            const item = store.updateBot(id, parsed)
            sendJson(res, item ? 200 : 404, item ? { ok: true, item } : { error: 'not_found', message: '找不到该角色。' })
          } catch (err) {
            sendJson(res, 400, { error: 'invalid', message: err instanceof Error ? err.message : '更新失败' })
          }
          return true
        }
        if (method === 'DELETE') {
          try {
            const ok = store.deleteBot(id)
            sendJson(res, ok ? 200 : 404, ok ? { ok: true, id } : { error: 'not_found', message: '找不到该角色。' })
          } catch (err) {
            sendJson(res, 400, { error: 'invalid', message: err instanceof Error ? err.message : '删除失败' })
          }
          return true
        }
      }

      if (route === '/team/templates' && method === 'GET') {
        sendJson(res, 200, { items: CHIEF_OF_STAFF_TEMPLATES })
        return true
      }

      const tplActivateMatch = /^\/team\/templates\/([^/]+)\/activate$/.exec(route)
      if (tplActivateMatch && method === 'POST') {
        const tplId = decodeSegment(tplActivateMatch[1] ?? '')
        const tpl = tplId ? getRoutineTemplate(tplId) : undefined
        if (!tpl) { sendJson(res, 404, { error: 'not_found', message: '找不到该 Routine 模板。' }); return true }
        if (!deps.scheduler) { sendJson(res, 400, { error: 'unavailable', message: '调度服务未启用。' }); return true }
        const body = (await parseJsonBody(req).catch(() => ({}))) as { cronExpr?: string; intervalSec?: number; channel?: string; userId?: string }
        const schedule = deps.scheduler.create({
          name: tpl.name,
          description: tpl.description,
          enabled: true,
          triggerKind: tpl.triggerKind,
          cronExpr: tpl.triggerKind === 'cron' ? (body.cronExpr?.trim() || tpl.cronExpr || '30 8 * * *') : null,
          intervalSec: tpl.triggerKind === 'interval' ? (Number(body.intervalSec) || tpl.intervalSec || 1800) : null,
          runAt: null,
          actionKind: tpl.actionKind,
          actionConfig: {
            prompt: tpl.prompt,
            botHandle: tpl.botHandle,
            allowBrowser: tpl.allowBrowser === true,
            channel: body.channel || 'web',
            userId: body.userId || 'console',
            deliverToWechat: true,
          },
          respectPause: true,
        })
        sendJson(res, 200, { ok: true, template: tpl, schedule })
        return true
      }

      if (route === '/team/nl-routine/compile' && method === 'POST') {
        const body = (await parseJsonBody(req)) as { text?: string }
        try {
          const compiled = compileNaturalLanguageRoutine(String(body?.text ?? ''))
          sendJson(res, 200, { ok: true, compiled })
        } catch (err) {
          sendJson(res, 400, { error: 'compile_failed', message: err instanceof Error ? err.message : '编译失败' })
        }
        return true
      }

      if (route === '/team/nl-routine/activate' && method === 'POST') {
        if (!deps.scheduler) { sendJson(res, 400, { error: 'unavailable', message: '调度服务未启用。' }); return true }
        const body = (await parseJsonBody(req)) as { text?: string; name?: string }
        try {
          const compiled = compileNaturalLanguageRoutine(String(body?.text ?? ''))
          const schedule = deps.scheduler.create({
            name: body?.name?.trim() || compiled.name,
            description: compiled.description,
            enabled: true,
            triggerKind: compiled.triggerKind,
            cronExpr: compiled.cronExpr,
            intervalSec: compiled.intervalSec,
            runAt: compiled.runAt,
            actionKind: compiled.actionKind,
            actionConfig: compiled.actionConfig,
            respectPause: true,
          })
          sendJson(res, 200, { ok: true, compiled, schedule })
        } catch (err) {
          sendJson(res, 400, { error: 'activate_failed', message: err instanceof Error ? err.message : '启用失败' })
        }
        return true
      }

      if (route === '/team/relay' && method === 'POST') {
        try {
          const parsed = RelaySchema.parse(await parseJsonBody(req))
          const result = await executeHandoff(parsed)
          sendJson(res, 200, result)
        } catch (err) {
          sendJson(res, 400, { error: 'relay_failed', message: err instanceof Error ? err.message : '角色接力失败' })
        }
        return true
      }

      if (route === '/team/handoffs' && method === 'GET') {
        const sid = url.searchParams.get('sessionId') || undefined
        const limit = clampInt(url.searchParams.get('limit'), 30, 1, 100)
        sendJson(res, 200, { items: store.listHandoffs(sid, limit) })
        return true
      }

      return false
    },

    directorQueries: {
      team_bots_list: () => ({
        bots: store.listBots(),
        templates: CHIEF_OF_STAFF_TEMPLATES,
      }),
      team_routine_compile: args => {
        const text = typeof args.text === 'string' ? args.text : ''
        return { ok: true, compiled: compileNaturalLanguageRoutine(text) }
      },
    },

    directorActions: {
      team_handoff: async (args, ctx) => {
        const toHandle = typeof args.toHandle === 'string' ? args.toHandle.trim() : ''
        const task = typeof args.task === 'string' ? args.task.trim() : ''
        const fromHandle = typeof args.fromHandle === 'string' && args.fromHandle.trim() ? args.fromHandle.trim() : 'chief'
        if (!toHandle || !task) throw new Error('team_handoff 需要提供 toHandle 和 task')
        return executeHandoff({ sessionId: ctx.sessionId, fromHandle, toHandle, task })
      },
      team_template_activate: args => {
        if (!deps.scheduler) throw new Error('当前未启用调度服务')
        const tplId = typeof args.templateId === 'string' ? args.templateId.trim() : ''
        const tpl = getRoutineTemplate(tplId)
        if (!tpl) throw new Error(`未知模板 ${tplId}`)
        const schedule = deps.scheduler.create({
          name: tpl.name,
          description: tpl.description,
          enabled: true,
          triggerKind: tpl.triggerKind,
          cronExpr: tpl.cronExpr ?? null,
          intervalSec: tpl.intervalSec ?? null,
          runAt: null,
          actionKind: tpl.actionKind,
          actionConfig: { prompt: tpl.prompt, botHandle: tpl.botHandle, allowBrowser: tpl.allowBrowser === true, deliverToWechat: true },
          respectPause: true,
        })
        return { ok: true, template: tpl, schedule }
      },
    },

    directorPromptSection: ctx => {
      const msg = ctx.userMessage ?? ''
      const mentioned = store.parseMentions(msg)
      const explicitBot = typeof (ctx as { botHandle?: string }).botHandle === 'string'
        ? store.getByHandle((ctx as { botHandle?: string }).botHandle!)
        : undefined
      // 本轮消息显式 `@botHandle` 点名优先于常驻选择栏的粘性角色，确保临时跨角色提及/接力立即生效
      const active = mentioned[0] ?? (explicitBot && explicitBot.enabled ? explicitBot : undefined)
      if (active) {
        const botMems = deps.memories.list({
          scope: 'user',
          ownerKey: active.memoryNamespace,
          enforceVisibility: true,
          trustedOwner: true,
          limit: 6,
        }).items
        const memLines = botMems.length > 0
          ? ['### 该角色独立长期记忆', ...botMems.map(m => `- **${m.title}**：${m.content.slice(0, 180)}`)]
          : []
        const relayNote = mentioned.length > 1
          ? `\n- 本轮同时点名了多个角色（${mentioned.map(b => `@${b.handle}`).join(' -> ')}），完成当前职责后可调用 \`subsystem_action(team_handoff, {"toHandle":"...","task":"..."})\` 接力给下一位角色。`
          : ''
        return [
          `## 当前激活常驻角色：${active.avatar} ${active.name} (@${active.handle})`,
          `- 角色定位：${active.roleTitle}`,
          `- 权限边界：允许能力 [${active.allowedTools.join(', ')}]，自主等级 \`${active.autonomyLevel}\`${active.autonomyLevel === 'read_only' ? '（运行时强制只读，禁止写操作与派单）' : ''}`,
          `- 人设要求：${active.persona}`,
          ...memLines,
          relayNote,
        ].filter(Boolean).join('\n')
      }
      if (/(?:幕僚长|晨报|日终复盘|角色团队|routine|交接|@)/i.test(msg)) {
        const handles = store.listBots().filter(b => b.enabled).map(b => `@${b.handle}(${b.name})`).join('、')
        return [
          `## 幕僚长与常驻角色团队（可用：${handles}）`,
          '- 可调用 `subsystem_action(team_handoff, {"toHandle":"researcher|engineer|ops|secretary|chief","task":"..."})` 在多角色间接力协作。',
          '- 可调用 `platform_query(team_routine_compile, {"text":"每天早上8点半发晨报"})` 或 `subsystem_action(team_template_activate, {"templateId":"morning-brief"})` 激活主动 Routine。',
        ].join('\n')
      }
      return undefined
    },
  }

  TEAM_HANDLES.set(plugin, store)
  return { plugin, store }
}
