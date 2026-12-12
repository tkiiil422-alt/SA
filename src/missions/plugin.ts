/**
 * DAG 任务计划与编排子系统插件（Missions Plugin）。
 *
 * 通过 `SubsystemPlugin` 协议接入（停用后路由、工具与后台任务同步退出）：
 * - HTTP API：`/api/missions*`（创建、查询、启停、绑定真实用户与计划版本的幂等审批、局部重试/跳过、删除）
 * - Director 工具：`missions_list`、`mission_detail`、`mission_create`、`mission_start`、`mission_pause`、`mission_resume`、`mission_cancel`、`mission_retry_node`、`mission_approve_node`
 * - 领域事件：自动订阅 `ticket.ended` 收集实际交付产物与提交 SHA，驱动 DAG 推进下游
 */
import { z } from 'zod'
import type { SubsystemPlugin } from '../plugins/types.ts'
import type { MissionNodeConfig, MissionRecord } from '../shared/api-types.ts'
import type { MissionService } from './service.ts'
import type { MissionNodeInput } from './store.ts'
import { issuesOf } from '../admin/http.ts'

const RunnerIdSchema = z.enum(['pi', 'pi-cli', 'claude-code', 'codex', 'opencode', 'agy', 'script'])
const ThinkingLevelSchema = z.enum(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
const PermissionModeSchema = z.enum(['plan', 'manual', 'acceptEdits', 'auto', 'bypassPermissions', 'dontAsk'])
const ProjectModeSchema = z.enum(['copy', 'direct', 'worktree'])

const MissionNodeConfigSchema = z.object({
  runnerId: RunnerIdSchema.optional(),
  engine: RunnerIdSchema.optional(),
  model: z.string().trim().max(200).optional(),
  thinkingLevel: ThinkingLevelSchema.optional(),
  permissionMode: PermissionModeSchema.optional(),
  customDir: z.string().trim().min(1).max(500).optional(),
  inheritUpstreamWorkdir: z.boolean().optional(),
  projectId: z.string().trim().min(1).max(80).optional(),
  projectMode: ProjectModeSchema.optional(),
  collab: z.boolean().optional(),
  goal: z.record(z.string(), z.unknown()).optional(),
  scriptId: z.string().trim().min(1).max(80).optional(),
  scriptParams: z.record(z.string(), z.unknown()).optional(),
}).passthrough()

const NodeInputSchema = z.object({
  key: z.string().trim().min(1).max(40),
  title: z.string().trim().min(1).max(160),
  kind: z.enum(['ticket', 'council', 'director', 'approval']).default('ticket'),
  prompt: z.string().trim().min(1).max(10_000),
  dependsOn: z.array(z.string().trim().min(1).max(40)).max(20).default([]),
  config: MissionNodeConfigSchema.default({}),
  runnerId: RunnerIdSchema.optional(),
  model: z.string().trim().max(200).optional(),
  thinkingLevel: ThinkingLevelSchema.optional(),
  permissionMode: PermissionModeSchema.optional(),
  customDir: z.string().trim().min(1).max(500).optional(),
  inheritUpstreamWorkdir: z.boolean().optional(),
  projectId: z.string().trim().min(1).max(80).optional(),
  projectMode: ProjectModeSchema.optional(),
  collab: z.boolean().optional(),
  goal: z.record(z.string(), z.unknown()).optional(),
  scriptId: z.string().trim().min(1).max(80).optional(),
  scriptParams: z.record(z.string(), z.unknown()).optional(),
}).strict()

const MissionCreateSchema = z.object({
  sessionId: z.string().trim().max(120).nullable().optional(),
  title: z.string().trim().min(1, '请填写任务计划标题').max(160),
  goal: z.string().trim().min(1, '请填写总体目标').max(8_000),
  autoStart: z.boolean().default(true),
  nodes: z.array(NodeInputSchema).min(1, '至少需要 1 个执行节点').max(30),
}).strict()

export interface MissionPluginDeps {
  missions: MissionService
  getTicketResult?: (ticketId: string) => {
    outcome: string
    summary: string
    artifacts?: string[]
    commitSha?: string
    cwd?: string
    runnerId?: string
  } | undefined
  /** 回填关联工单当前执行引擎、模型、运行态与累计费用（供 listMissions / getMission 展示）。 */
  getTicketInfo?: (ticketId: string) => {
    runnerId?: string
    model?: string
    ticketStatus?: string
    costUsd?: number
  } | undefined
  /** 聚合单个 DAG 计划的总花费（美元）。 */
  getMissionCostUsd?: (missionId: string, ticketIds: string[]) => number
  afterCommit?: (fn: () => void) => void
}

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')

function normalizeRunnerId(raw: unknown): string | undefined {
  const s = str(raw)
  if (!s) return undefined
  return s === 'pi-cli' ? 'pi' : s
}

function mergeNodeConfig(
  baseConfig: Record<string, unknown>,
  top: Record<string, unknown>,
): Record<string, unknown> {
  const cfg: Record<string, unknown> = { ...baseConfig }
  const runnerId = normalizeRunnerId(cfg.runnerId ?? cfg.engine ?? top.runnerId ?? top.engine)
  if (runnerId) cfg.runnerId = runnerId
  if ('engine' in cfg) delete cfg.engine
  if (!str(cfg.model) && str(top.model)) cfg.model = str(top.model)
  if (!str(cfg.thinkingLevel) && str(top.thinkingLevel)) cfg.thinkingLevel = str(top.thinkingLevel)
  if (!str(cfg.permissionMode) && str(top.permissionMode)) cfg.permissionMode = str(top.permissionMode)
  if (!str(cfg.customDir) && str(top.customDir)) cfg.customDir = str(top.customDir)
  if (cfg.inheritUpstreamWorkdir === undefined && typeof top.inheritUpstreamWorkdir === 'boolean') {
    cfg.inheritUpstreamWorkdir = top.inheritUpstreamWorkdir
  }
  if (!str(cfg.projectId) && str(top.projectId)) cfg.projectId = str(top.projectId)
  if (!str(cfg.projectMode) && str(top.projectMode)) cfg.projectMode = str(top.projectMode)
  if (cfg.collab === undefined && typeof top.collab === 'boolean') cfg.collab = top.collab
  if (cfg.goal === undefined && top.goal !== undefined) cfg.goal = top.goal
  if (!str(cfg.scriptId) && str(top.scriptId)) cfg.scriptId = str(top.scriptId)
  if (cfg.scriptParams === undefined && typeof top.scriptParams === 'object' && top.scriptParams !== null && !Array.isArray(top.scriptParams)) {
    cfg.scriptParams = top.scriptParams
  }
  return cfg
}

export function createMissionsPlugin(deps: MissionPluginDeps): SubsystemPlugin {
  const { missions, getTicketResult, getTicketInfo, getMissionCostUsd, afterCommit } = deps

  const hydrateMission = (mission: MissionRecord): MissionRecord => {
    const ticketIds: string[] = []
    let nodeCostSum = 0
    const nodes = mission.nodes.map(node => {
      if (node.ticketId) ticketIds.push(node.ticketId)
      const info = node.ticketId ? getTicketInfo?.(node.ticketId) : undefined
      const cfgRunnerId = normalizeRunnerId(node.config?.runnerId ?? node.config?.engine)
      const cfgModel = str(node.config?.model) || undefined
      const runnerId = normalizeRunnerId(info?.runnerId) ?? normalizeRunnerId(node.runnerId) ?? cfgRunnerId
      const model = str(info?.model) || str(node.model) || cfgModel
      const ticketStatus = str(info?.ticketStatus) || str(node.ticketStatus) || undefined
      const costUsd = typeof info?.costUsd === 'number' ? info.costUsd : node.costUsd
      if (typeof costUsd === 'number' && costUsd > 0) nodeCostSum += costUsd
      return {
        ...node,
        ...(runnerId ? { runnerId } : {}),
        ...(model ? { model } : {}),
        ...(ticketStatus ? { ticketStatus } : {}),
        ...(typeof costUsd === 'number' ? { costUsd } : {}),
      }
    })
    const missionCost = getMissionCostUsd ? getMissionCostUsd(mission.id, ticketIds) : nodeCostSum
    return {
      ...mission,
      costUsd: missionCost,
      nodes,
    }
  }

  const hydrateList = (res: { items: MissionRecord[]; total: number }) => ({
    ...res,
    items: res.items.map(hydrateMission),
  })

  return {
    id: 'missions',
    name: 'DAG 任务计划编排',
    description: '将复杂多步骤需求拆解为并行依赖图（工单 / 会商 / SA助手 / 人工拍板），支持产物与提交交接、断点恢复与幂等审批',
    version: '2.2.0',
    routesPrefix: '/missions',

    start: () => missions.start(),
    stop: () => missions.stop(),

    boardSnapshot: () => {
      const list = missions.list({ limit: 30 }).items
      let running = 0
      let waitingApproval = 0
      let failed = 0
      const active: Array<{ id: string; title: string; status: string; doneNodes: number; totalNodes: number }> = []
      const approvalNodes: Array<{ missionId: string; missionTitle: string; nodeKey: string; nodeTitle: string; planVersion: number; prompt?: string }> = []
      for (const m of list) {
        if (m.status === 'running') running += 1
        if (m.status === 'failed') failed += 1
        const waiting = m.nodes.filter(n => n.status === 'waiting_approval')
        waitingApproval += waiting.length
        for (const n of waiting) {
          approvalNodes.push({
            missionId: m.id,
            missionTitle: m.title,
            nodeKey: n.key,
            nodeTitle: n.title,
            planVersion: m.planVersion,
            ...(n.prompt ? { prompt: n.prompt.slice(0, 160) } : {}),
          })
        }
        if (m.status === 'running' || m.status === 'paused' || waiting.length > 0) {
          active.push({
            id: m.id,
            title: m.title,
            status: m.status,
            doneNodes: m.nodes.filter(n => n.status === 'completed' || n.status === 'skipped').length,
            totalNodes: m.nodes.length,
          })
        }
      }
      return {
        missions: { running, waitingApproval, failed, active: active.slice(0, 6) },
        approvalNodes: approvalNodes.slice(0, 10),
      }
    },

    handleRoute: async ctx => {
      const { req, res, url, method, route, sendJson, parseJsonBody, invalid, decodeSegment, clampInt } = ctx
      if (!route.startsWith('/missions')) return false

      if (route === '/missions' && method === 'GET') {
        const sessionId = url.searchParams.get('sessionId') || undefined
        const rawStatus = url.searchParams.get('status')
        const status = rawStatus === 'draft' || rawStatus === 'running' || rawStatus === 'paused' || rawStatus === 'completed' || rawStatus === 'failed' || rawStatus === 'cancelled'
          ? rawStatus
          : undefined
        const limit = clampInt(url.searchParams.get('limit'), 30, 1, 100)
        sendJson(res, 200, hydrateList(missions.list({ ...(sessionId ? { sessionId } : {}), ...(status ? { status } : {}), limit })))
        return true
      }

      if (route === '/missions' && method === 'POST') {
        const parsed = MissionCreateSchema.safeParse(await parseJsonBody(req))
        if (!parsed.success) { invalid(res, issuesOf(parsed.error)); return true }
        try {
          const item = await missions.create({
            ...(parsed.data.sessionId !== undefined ? { sessionId: parsed.data.sessionId } : {}),
            title: parsed.data.title,
            goal: parsed.data.goal,
            autoStart: parsed.data.autoStart,
            nodes: parsed.data.nodes.map(n => ({
              key: n.key,
              title: n.title,
              kind: n.kind,
              prompt: n.prompt,
              dependsOn: n.dependsOn,
              config: mergeNodeConfig(n.config as Record<string, unknown>, n as unknown as Record<string, unknown>),
            })),
          })
          sendJson(res, 200, { ok: true, item: hydrateMission(item) })
        } catch (error) {
          sendJson(res, 400, { error: 'invalid', message: error instanceof Error ? error.message : String(error) })
        }
        return true
      }

      const nodeAction = /^\/missions\/([^/]+)\/nodes\/([^/]+)\/(approve|retry|skip)$/.exec(route)
      if (nodeAction !== null && method === 'POST') {
        const id = decodeSegment(nodeAction[1] ?? '')
        const key = decodeSegment(nodeAction[2] ?? '')
        const action = nodeAction[3]
        if (!id || !key) { sendJson(res, 400, { error: 'invalid_path', message: '参数不合法。' }); return true }
        const body = (await parseJsonBody(req).catch(() => ({}))) as Record<string, unknown>
        const note = str(body?.note) || undefined
        try {
          if (action === 'approve') {
            const actorId = str(body?.actorId) || 'web:admin'
            const planVersion = typeof body?.planVersion === 'number' ? body.planVersion : undefined
            const idempotencyKey = str(body?.idempotencyKey) || undefined
            const out = await missions.approveNode(id, key, {
              actorId,
              ...(planVersion !== undefined ? { planVersion } : {}),
              ...(idempotencyKey ? { idempotencyKey } : {}),
              ...(note ? { note } : {}),
            })
            sendJson(res, 200, { ok: true, item: hydrateMission(out.item), idempotent: out.idempotent })
            return true
          }
          const cascade = body?.cascade === true
          const item = action === 'retry'
            ? await missions.retryNode(id, key, { cascade })
            : await missions.skipNode(id, key, note)
          sendJson(res, 200, { ok: true, item: hydrateMission(item) })
        } catch (error) {
          sendJson(res, 400, { error: 'invalid', message: error instanceof Error ? error.message : String(error) })
        }
        return true
      }

      const nodeEditMatch = /^\/missions\/([^/]+)\/nodes\/([^/]+)$/.exec(route)
      if (nodeEditMatch !== null && method === 'PATCH') {
        const id = decodeSegment(nodeEditMatch[1] ?? '')
        const key = decodeSegment(nodeEditMatch[2] ?? '')
        if (!id || !key) { sendJson(res, 400, { error: 'invalid_path', message: '参数不合法。' }); return true }
        const body = (await parseJsonBody(req).catch(() => ({}))) as Record<string, unknown>
        try {
          const item = missions.editNode(id, key, {
            ...(typeof body?.title === 'string' ? { title: body.title } : {}),
            ...(typeof body?.prompt === 'string' ? { prompt: body.prompt } : {}),
            ...(body?.runnerId !== undefined ? { runnerId: typeof body.runnerId === 'string' ? body.runnerId : null } : {}),
            ...(body?.model !== undefined ? { model: typeof body.model === 'string' ? body.model : null } : {}),
            ...(typeof body?.planVersion === 'number' ? { planVersion: body.planVersion } : {}),
          })
          sendJson(res, 200, { ok: true, item: hydrateMission(item) })
        } catch (error) {
          sendJson(res, 400, { error: 'invalid', message: error instanceof Error ? error.message : String(error) })
        }
        return true
      }

      const nodeOverrideMatch = /^\/missions\/([^/]+)\/nodes\/([^/]+)\/override-output$/.exec(route)
      if (nodeOverrideMatch !== null && method === 'POST') {
        const id = decodeSegment(nodeOverrideMatch[1] ?? '')
        const key = decodeSegment(nodeOverrideMatch[2] ?? '')
        if (!id || !key) { sendJson(res, 400, { error: 'invalid_path', message: '参数不合法。' }); return true }
        const body = (await parseJsonBody(req).catch(() => ({}))) as Record<string, unknown>
        try {
          const artifacts = Array.isArray(body?.artifacts)
            ? body.artifacts.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
            : undefined
          const item = await missions.overrideNodeOutput(id, key, {
            outputSummary: typeof body?.outputSummary === 'string' ? body.outputSummary : '',
            ...(artifacts ? { artifacts } : {}),
            ...(typeof body?.planVersion === 'number' ? { planVersion: body.planVersion } : {}),
            ...(typeof body?.resumeMission === 'boolean' ? { resumeMission: body.resumeMission } : {}),
          })
          sendJson(res, 200, { ok: true, item: hydrateMission(item) })
        } catch (error) {
          sendJson(res, 400, { error: 'invalid', message: error instanceof Error ? error.message : String(error) })
        }
        return true
      }

      const nodeInsertMatch = /^\/missions\/([^/]+)\/nodes\/insert$/.exec(route)
      if (nodeInsertMatch !== null && method === 'POST') {
        const id = decodeSegment(nodeInsertMatch[1] ?? '')
        if (!id) { sendJson(res, 400, { error: 'invalid_path', message: '计划编号不合法。' }); return true }
        const body = (await parseJsonBody(req).catch(() => ({}))) as Record<string, unknown>
        const key = str(body?.key)
        const title = str(body?.title)
        const kindRaw = str(body?.kind)
        const kind = kindRaw === 'council' || kindRaw === 'director' || kindRaw === 'approval' ? kindRaw : 'ticket'
        if (!key || !title) { sendJson(res, 400, { error: 'invalid', message: '热插入节点必须填写 key 和 title。' }); return true }
        try {
          const item = await missions.insertNodeAfter(id, {
            key,
            title,
            kind,
            prompt: typeof body?.prompt === 'string' ? body.prompt : '',
            ...(str(body?.afterNodeKey) ? { afterNodeKey: str(body?.afterNodeKey) } : {}),
            ...(str(body?.runnerId) ? { runnerId: str(body?.runnerId) } : {}),
            ...(str(body?.model) ? { model: str(body?.model) } : {}),
            ...(typeof body?.rewireDependents === 'boolean' ? { rewireDependents: body.rewireDependents } : {}),
            ...(typeof body?.planVersion === 'number' ? { planVersion: body.planVersion } : {}),
          })
          sendJson(res, 200, { ok: true, item: hydrateMission(item) })
        } catch (error) {
          sendJson(res, 400, { error: 'invalid', message: error instanceof Error ? error.message : String(error) })
        }
        return true
      }

      const missionAction = /^\/missions\/([^/]+)\/(start|pause|resume|cancel)$/.exec(route)
      if (missionAction !== null && method === 'POST') {
        const id = decodeSegment(missionAction[1] ?? '')
        const action = missionAction[2]
        if (!id) { sendJson(res, 400, { error: 'invalid_path', message: '计划编号不合法。' }); return true }
        try {
          const item = action === 'start'
            ? await missions.startMission(id)
            : action === 'pause'
              ? missions.pauseMission(id)
              : action === 'resume'
                ? await missions.resumeMission(id)
                : missions.cancelMission(id)
          sendJson(res, 200, { ok: true, item: hydrateMission(item) })
        } catch (error) {
          sendJson(res, 400, { error: 'invalid', message: error instanceof Error ? error.message : String(error) })
        }
        return true
      }

      const idMatch = /^\/missions\/([^/]+)$/.exec(route)
      if (idMatch !== null) {
        const id = decodeSegment(idMatch[1] ?? '')
        if (!id) { sendJson(res, 400, { error: 'invalid_path', message: '计划编号不合法。' }); return true }
        if (method === 'GET') {
          const item = missions.get(id)
          if (!item) { sendJson(res, 404, { error: 'not_found', message: '找不到这个任务计划。' }); return true }
          sendJson(res, 200, { item: hydrateMission(item) })
          return true
        }
        if (method === 'DELETE') {
          if (!missions.delete(id)) { sendJson(res, 404, { error: 'not_found', message: '找不到这个任务计划。' }); return true }
          sendJson(res, 200, { ok: true })
          return true
        }
        sendJson(res, 404, { error: 'not_found', message: '没有这个接口。' })
        return true
      }

      return false
    },

    directorQueries: {
      missions_list: args => {
        const rawStatus = args.status
        const status = rawStatus === 'draft' || rawStatus === 'running' || rawStatus === 'paused' || rawStatus === 'completed' || rawStatus === 'failed' || rawStatus === 'cancelled'
          ? rawStatus
          : undefined
        return hydrateList(missions.list({ ...(status ? { status } : {}), limit: Math.max(1, Math.min(50, Number(args.limit) || 20)) }))
      },
      mission_detail: args => {
        const id = str(args.id) || str(args.missionId)
        if (!id) return { ok: false, error: '缺少任务计划 id' }
        const item = missions.get(id)
        if (!item) return { ok: false, error: `找不到任务计划 ${id}` }
        const hydrated = hydrateMission(item)
        if (args.full === true) return { ok: true, item: hydrated }
        // 默认精简各节点超长 prompt / outputSummary，避免高频巡检 DAG 时单次返回 30KB+ 重复 JSON 撑爆上下文
        const clip = (s: string | undefined | null, max: number): string | undefined => {
          if (!s) return undefined
          return s.length > max ? `${s.slice(0, max)}…（共 ${s.length} 字，传 full:true 查看全文）` : s
        }
        return {
          ok: true,
          item: {
            ...hydrated,
            goal: clip(hydrated.goal, 600) ?? hydrated.goal,
            ...(hydrated.summary ? { summary: clip(hydrated.summary, 1_000) } : {}),
            nodes: hydrated.nodes.map(n => ({
              ...n,
              prompt: clip(n.prompt, 480) ?? n.prompt,
              ...(n.outputSummary ? { outputSummary: clip(n.outputSummary, 600) } : {}),
              ...(n.error ? { error: clip(n.error, 400) } : {}),
            })),
          },
        }
      },
    },

    directorActions: {
      mission_create: async (args, ctx) => {
        const title = str(args.title)
        const goal = str(args.goal) || title
        const rawNodes = Array.isArray(args.nodes) ? args.nodes : []
        const nodes: MissionNodeInput[] = rawNodes.map((n, idx) => {
          const obj = typeof n === 'object' && n !== null ? n as Record<string, unknown> : {}
          const rawCfg = typeof obj.config === 'object' && obj.config !== null && !Array.isArray(obj.config)
            ? (obj.config as Record<string, unknown>)
            : {}
          const mergedCfg = mergeNodeConfig(rawCfg, obj)
          const cfgParsed = MissionNodeConfigSchema.safeParse(mergedCfg)
          if (!cfgParsed.success) {
            const firstIssue = cfgParsed.error.issues[0]
            throw new Error(`节点「${str(obj.key) || idx + 1}」配置不合法：${firstIssue?.message ?? '参数校验失败'}`)
          }
          return {
            key: str(obj.key) || `step-${idx + 1}`,
            title: str(obj.title) || `步骤 ${idx + 1}`,
            kind: obj.kind === 'council' || obj.kind === 'director' || obj.kind === 'approval' ? obj.kind : 'ticket',
            prompt: str(obj.prompt),
            dependsOn: Array.isArray(obj.dependsOn) ? obj.dependsOn.filter((d): d is string => typeof d === 'string') : [],
            config: cfgParsed.data as MissionNodeConfig,
          }
        })
        const item = await missions.create({
          sessionId: ctx.sessionId,
          title,
          goal,
          autoStart: typeof args.autoStart === 'boolean' ? args.autoStart : true,
          nodes,
        })
        return { ok: true, item: hydrateMission(item) }
      },
      mission_start: async args => ({ ok: true, item: hydrateMission(await missions.startMission(str(args.id) || str(args.missionId))) }),
      mission_pause: args => ({ ok: true, item: hydrateMission(missions.pauseMission(str(args.id) || str(args.missionId))) }),
      mission_resume: async args => ({ ok: true, item: hydrateMission(await missions.resumeMission(str(args.id) || str(args.missionId))) }),
      mission_cancel: args => ({ ok: true, item: hydrateMission(missions.cancelMission(str(args.id) || str(args.missionId))) }),
      mission_retry_node: async args => ({
        ok: true,
        item: hydrateMission(await missions.retryNode(
          str(args.id) || str(args.missionId),
          str(args.nodeKey) || str(args.key),
          { cascade: args.cascade === true },
        )),
      }),
      mission_approve_node: async (args, ctx) => {
        const res = await missions.approveNode(str(args.id) || str(args.missionId), str(args.nodeKey) || str(args.key), {
          actorId: `${ctx.channel}:${ctx.userId}`,
          ...(typeof args.planVersion === 'number' ? { planVersion: args.planVersion } : {}),
          ...(str(args.idempotencyKey) ? { idempotencyKey: str(args.idempotencyKey) } : {}),
          ...(str(args.note) ? { note: str(args.note) } : {}),
        })
        return { ok: true, item: hydrateMission(res.item), idempotent: res.idempotent }
      },
    },

    directorPromptSection: () => {
      const active = missions.list({ limit: 8 }).items.filter(m => m.status === 'running' || m.status === 'draft' || m.status === 'paused')
      const lines: string[] = [
        '## DAG 多步骤与多 AI 工具协同编排（已启用）',
        '- 复杂需求必须使用 `subsystem_action(mission_create)` 拆解为 DAG 计划；`ticket` 节点可通过 `config` 指定不同 AI 工具接力协作：',
        '  - 支持字段：`runnerId`（`pi` | `claude-code` | `codex` | `opencode` | `agy` | `script`）、`model`、`thinkingLevel`、`permissionMode`、`customDir`、`inheritUpstreamWorkdir`（默认 `true`，自动继承上游安全 `cwd` 与 `worktree`/`direct` 上下文并交接 `artifacts` 与 `commitSha`）、`projectId`、`projectMode`、`scriptId`/`scriptParams`。',
        '- 多工具接力示例：`{"title":"开发并多引擎审查","goal":"完成接口开发与审查","nodes":[{"key":"code","title":"编码实现","kind":"ticket","prompt":"实现功能与单测","config":{"runnerId":"claude-code","permissionMode":"acceptEdits"}},{"key":"review","title":"代码审查","kind":"ticket","dependsOn":["code"],"prompt":"审查上游改动并补充边界测试","config":{"runnerId":"codex","inheritUpstreamWorkdir":true}},{"key":"approve","title":"上线确认","kind":"approval","dependsOn":["review"],"prompt":"确认审查无误后放行"}]}`',
        '- 动作：`missions_list` / `mission_detail` / `mission_create` / `mission_start` / `mission_pause` / `mission_resume` / `mission_cancel` / `mission_retry_node({cascade})` / `mission_approve_node`。',
      ]
      if (active.length > 0) {
        lines.push('', `### 当前活跃的任务计划（共 ${active.length} 项）`)
        for (const m of active.slice(0, 5)) {
          const done = m.nodes.filter(n => n.status === 'completed' || n.status === 'skipped').length
          const wait = m.nodes.filter(n => n.status === 'waiting_approval').length
          lines.push(`- \`${m.id}\` **${m.title}** [v${m.planVersion} · ${m.status} · ${done}/${m.nodes.length} 步${wait > 0 ? ` · ${wait} 步待审批` : ''}]`)
        }
      }
      return lines.join('\n')
    },

    onDomainEvent: event => {
      if (event.type !== 'ticket.ended' || !getTicketResult) return
      const run = (): void => {
        const res = getTicketResult(event.data.ticketId)
        if (!res) return
        void missions.onTicketEnded(event.data.ticketId, res.outcome, res.summary, {
          ...(res.artifacts ? { artifacts: res.artifacts } : {}),
          ...(res.commitSha ? { commitSha: res.commitSha } : {}),
          ...(res.cwd ? { cwd: res.cwd } : {}),
          ...(res.runnerId ? { runnerId: res.runnerId } : {}),
        })
      }
      if (afterCommit) afterCommit(run)
      else run()
    },
  }
}
