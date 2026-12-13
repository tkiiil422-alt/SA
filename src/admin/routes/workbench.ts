/**
 * ORCA 级多引擎驾驶舱路由（`/workbench/*` · SuperAgent 3.0）。
 *
 * 提供：
 * - `GET /workbench/fleet`：跨引擎（`pi` / `claude-code` / `codex` / `opencode` / `script`）并发工单舰队快照；
 * - `GET /workbench/history`：按需分页查询完整会话索引，不计算 Diff 或实时日志；
 * - `POST /workbench/compare`：同一目标一键并行派发给多个执行引擎进行同题对比实验；
 * - `POST /workbench/tickets/:id/steer`：运行中实时改向（`steer`）或排队追加指令（`follow_up`）；
 * - `POST /workbench/tickets/:id/handoff`：开放或已完结工单热切换/分叉交接至另一执行引擎；
 * - `POST /workbench/design-feedback`：预览页面元素批注定位直接回传给当前工单执行引擎。
 */
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { z } from 'zod'
import { AdminError, type AdminHost, type TicketProjectView, type TicketSummaryView } from '../host.ts'
import { SECURITY_HEADERS, clampInt, decodeSegment, encodeRFC5987, header, invalid, issuesOf, labelSummary, parseJsonBody, relativeSegments, sendJson } from '../http.ts'
import {
  MAX_WORKBENCH_ATTACHMENT_BYTES,
  readRawBinaryBody,
  resolveStagedAttachmentFile,
  saveStagedWorkbenchAttachment,
  saveTicketWorkbenchAttachment,
} from '../workbench-attachments.ts'
import { findModel, parseRef } from '../options.ts'
import { validateCustomDir } from '../../shared/path-guard.ts'
import type { RunnerPermissionMode, ThinkingLevel, WorkbenchFleetItem, WorkbenchFleetResponse, WorkbenchHistoryResponse } from '../../shared/api-types.ts'
import type { AdminRouteDeps, AdminRouteRequest } from './types.ts'
import { projectRunRecord } from '../project-run-records.ts'
import type { ProjectRunRecordsResponse } from '../../shared/api-types.ts'

const ThinkingLevelSchema = z.enum(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
const PermissionModeSchema = z.enum(['plan', 'manual', 'acceptEdits', 'auto', 'bypassPermissions', 'dontAsk'])

const CompareSchema = z.object({
  prompt: z.string().trim().min(1, '请写一句需要对比执行的任务描述').max(10_000, '任务描述不能超过 10000 字'),
  runners: z.array(z.string().trim().min(1).max(40)).min(2, '至少选择 2 个对比引擎').max(4, '一次最多对比 4 个引擎'),
  projectId: z.string().regex(/^p_[A-Za-z0-9]{1,32}$/, '项目编号不合法').optional(),
  projectMode: z.enum(['copy', 'worktree']).optional(),
  model: z.string().max(200).optional(),
  models: z.record(z.string().trim().min(1).max(40), z.string().max(200)).optional(),
  thinkingLevel: ThinkingLevelSchema.optional(),
  permissionMode: PermissionModeSchema.optional(),
  customDir: z.string().trim().min(1, '自定义目录不能为空').max(500, '目录路径不能超过 500 字符').optional(),
}).strict()

const SteerSchema = z.object({
  text: z.string().trim().min(1, '指令内容不能为空').max(10_000, '指令内容不能超过 10000 字'),
  mode: z.enum(['steer', 'follow_up']).default('steer'),
  model: z.string().max(200).optional(),
  thinkingLevel: ThinkingLevelSchema.optional(),
  permissionMode: PermissionModeSchema.optional(),
}).strict()

const HandoffSchema = z.object({
  toRunnerId: z.string().trim().min(1, '请指定目标执行引擎').max(40),
  model: z.string().max(200).optional(),
  thinkingLevel: ThinkingLevelSchema.optional(),
  permissionMode: PermissionModeSchema.optional(),
  note: z.string().trim().max(4000).optional(),
  startNow: z.boolean().default(true),
  forkIfEnded: z.boolean().default(true),
}).strict()

const DesignFeedbackSchema = z.object({
  ticketId: z.string().trim().min(1).max(64),
  url: z.string().trim().max(1000).optional(),
  selector: z.string().trim().min(1, '请选定页面元素选择器').max(400),
  tagName: z.string().trim().max(60).optional(),
  textSnippet: z.string().trim().max(400).optional(),
  rect: z.object({
    x: z.number(),
    y: z.number(),
    width: z.number(),
    height: z.number(),
  }).strict().optional(),
  feedback: z.string().trim().min(1, '请填写修改意见').max(4000),
}).strict()

const DIFF_CACHE_TTL_MS = 5_000
interface DiffCacheEntry {
  at: number
  updatedAt: string
  stats?: WorkbenchFleetItem['diffStats']
}
interface HostDiffCache {
  entries: Map<string, DiffCacheEntry>
  inflight: Map<string, Promise<WorkbenchFleetItem['diffStats'] | undefined>>
}
const hostDiffCaches = new WeakMap<AdminHost, HostDiffCache>()

function getHostDiffCache(host: AdminHost): HostDiffCache {
  let cache = hostDiffCaches.get(host)
  if (!cache) {
    cache = { entries: new Map(), inflight: new Map() }
    hostDiffCaches.set(host, cache)
  }
  return cache
}

function invalidateDiffCache(host: AdminHost, ticketId: string): void {
  const cache = hostDiffCaches.get(host)
  if (!cache) return
  cache.entries.delete(ticketId)
  cache.inflight.delete(ticketId)
}

function isValidRunnerId(deps: AdminRouteDeps, runnerId: string): boolean {
  if (runnerId === 'pi') return true
  return Boolean(deps.runners?.get(runnerId))
}

type HistoryPosition = Pick<TicketSummaryView, 'updatedAt' | 'id'>

/** Keep queries and paths out of the token. The checksum guards against stale filters, not access. */
function historyCursor(scope: string, { updatedAt, id }: HistoryPosition): string {
  const checksum = createHash('sha256').update(JSON.stringify([1, scope, updatedAt, id])).digest('base64url')
  return Buffer.from(JSON.stringify([updatedAt, id, checksum])).toString('base64url')
}

function readHistoryCursor(scope: string, token: string): HistoryPosition | undefined {
  if (token.length > 512) return undefined
  try {
    const data: unknown = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'))
    if (!Array.isArray(data) || typeof data[0] !== 'string' || typeof data[1] !== 'string') return undefined
    const position = { updatedAt: data[0], id: data[1] }
    return historyCursor(scope, position) === token ? position : undefined
  } catch {
    return undefined
  }
}

/** History and live results use the same project mapping and engine preference precedence. */
function workbenchRow({ host, multiRunner }: AdminRouteDeps, raw: TicketSummaryView, proj?: TicketProjectView): WorkbenchFleetItem {
  const meta = multiRunner?.getRunnerMeta(raw.id)
  const prefs = host.ticketPrefs?.(raw.id)
  const model = meta?.model ?? prefs?.model
  const thinkingLevel = meta?.thinkingLevel ?? prefs?.thinkingLevel
  const permissionMode = meta?.permissionMode ?? prefs?.permissionMode
  const cwd = meta?.cwd ?? prefs?.cwd ?? prefs?.customDir
  return {
    ticketId: raw.id,
    title: raw.title,
    status: raw.status,
    stage: typeof raw.stage === 'string'
      ? raw.stage
      : ('action' in raw.stage && raw.stage.action ? `${raw.stage.stage}:${raw.stage.action}` : raw.stage.stage),
    stageLabel: labelSummary(raw).stageLabel,
    needsPerson: raw.needsPerson,
    ...(raw.question ? { question: raw.question } : {}),
    ...(raw.outcome ? { outcome: raw.outcome } : {}),
    runnerId: meta?.runnerId ?? prefs?.runnerId ?? 'pi',
    ...(meta?.externalSessionId ? { externalSessionId: meta.externalSessionId } : {}),
    ...(model ? { model } : {}),
    ...(thinkingLevel ? { thinkingLevel } : {}),
    ...(permissionMode ? { permissionMode } : {}),
    ...(cwd ? { cwd } : {}),
    ...(proj ? { projectId: proj.id, projectName: proj.name, ...(proj.mode ? { projectMode: proj.mode } : {}) } : {}),
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
    costUsd: raw.costUsd,
  }
}

export async function handleWorkbenchRoutes(deps: AdminRouteDeps, { req, res, url, method, route }: AdminRouteRequest): Promise<boolean> {
  const { host, events, activity, projects, runners, multiRunner } = deps

  // 工作台真实文件与图片附件上传（支持已有工单直落工作区 uploads/ 与新对话暂存，最大 25 MB 二进制直传）
  if (route === '/workbench/attachments' && method === 'POST') {
    const rawName = url.searchParams.get('name') || header(req, 'x-file-name') || 'attachment.bin'
    const rawMime = url.searchParams.get('mime') || header(req, 'x-file-mime') || header(req, 'content-type') || ''
    const ticketId = (url.searchParams.get('ticketId') ?? '').trim()

    if (ticketId) {
      if (host.ticket(ticketId) === undefined) {
        sendJson(res, 404, { error: 'not_found', message: '找不到这张任务票。' })
        return true
      }
    }

    const bodyRes = await readRawBinaryBody(req, MAX_WORKBENCH_ATTACHMENT_BYTES)
    if (!bodyRes.ok || !bodyRes.buffer) {
      const limitMb = Math.round(MAX_WORKBENCH_ATTACHMENT_BYTES / (1024 * 1024))
      if (bodyRes.reason === 'too_large') {
        sendJson(res, 413, { error: 'file_too_large', message: `附件太大，单个文件上限为 ${limitMb} MB。` })
      } else {
        sendJson(res, 400, { error: 'read_error', message: '读取上传文件内容失败，请重试。' })
      }
      return true
    }
    if (bodyRes.buffer.length === 0) {
      sendJson(res, 400, { error: 'empty_file', message: '上传的文件内容为空。' })
      return true
    }

    if (ticketId) {
      const wsDir = host.workspaceRoot(ticketId)
      if (!wsDir) {
        sendJson(res, 404, { error: 'not_found', message: '找不到该工单的工作区目录。' })
        return true
      }
      const saved = saveTicketWorkbenchAttachment({
        workspaceDir: wsDir,
        ticketId,
        name: rawName,
        mimeType: rawMime,
        buffer: bodyRes.buffer,
      })
      try {
        events.add({
          kind: 'workbench.attachment',
          level: 'info',
          ticketId,
          text: `工作台上传附件：${saved.savedName}（${saved.size} B）`,
          data: { savedName: saved.savedName, size: saved.size, isImage: saved.isImage, path: saved.workspaceRelPath },
        })
      } catch { /* best effort */ }
      sendJson(res, 200, saved)
      return true
    }

    const stateDir = host.info().stateDir
    const staged = saveStagedWorkbenchAttachment({
      stateDir,
      name: rawName,
      mimeType: rawMime,
      buffer: bodyRes.buffer,
    })
    sendJson(res, 200, staged)
    return true
  }

  // 工作台新对话暂存附件安全预览/下载（仅限合法 stageId）
  const stagedPreviewMatch = /^\/workbench\/attachments\/staged\/([^/]+)\/([^/]+)$/.exec(route)
  if (stagedPreviewMatch !== null && method === 'GET') {
    const stageId = decodeSegment(stagedPreviewMatch[1] ?? '')
    const filename = decodeSegment(stagedPreviewMatch[2] ?? '')
    if (!stageId || !filename) {
      sendJson(res, 400, { error: 'invalid_path', message: '暂存附件路径不合法。' })
      return true
    }
    const found = resolveStagedAttachmentFile(host.info().stateDir, stageId, filename)
    if (!found) {
      sendJson(res, 404, { error: 'not_found', message: '找不到该暂存附件或已过期。' })
      return true
    }
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'content-type': found.mimeType,
      'content-length': String(found.size),
      ...(found.isImage ? {} : { 'content-disposition': `attachment; filename*=UTF-8''${encodeRFC5987(filename)}` }),
    })
    createReadStream(found.filePath).pipe(res)
    return true
  }

  if (route === '/workbench/project-records' && method === 'GET') {
    if (!host.projectRuns) throw new AdminError('not_found', '当前未启用项目任务记录。', 404)
    const params = url.searchParams
    const projectId = params.get('projectId') ?? ''
    if (params.getAll('projectId').length !== 1 || !/^p_[A-Za-z0-9]{1,32}$/.test(projectId)) {
      invalid(res, [{ path: 'projectId', message: '请选择一个有效项目。' }])
      return true
    }
    const view = params.get('view')
    if (view !== null && (view !== 'files' || params.getAll('view').length !== 1)) {
      invalid(res, [{ path: 'view', message: '请选择有效的记录视图。' }])
      return true
    }
    const withFiles = view === 'files'
    const limit = withFiles ? clampInt(params.get('limit'), 5, 1, 5) : clampInt(params.get('limit'), 20, 1, 50)
    const scope = (withFiles ? 'project-files:' : 'project-records:') + projectId
    const token = params.get('cursor')
    const after = token ? readHistoryCursor(scope, token) : undefined
    if (token !== null && (!after || params.getAll('cursor').length !== 1)) {
      invalid(res, [{ path: 'cursor', message: '翻页位置无效或项目已变化，请重新加载。' }])
      return true
    }
    const { rows, hasMore } = host.projectRuns({
      projectId, limit, ...(after ? { after: { at: after.updatedAt, id: after.id } } : {}),
    })
    // Never scan on the regular timeline. A project files page reads at most five tickets;
    // include empty groups so its cursor can advance even if no files were found.
    const items = rows.map(row => projectRunRecord(row, deps.goals, deps.redact))
    if (withFiles) {
      const bound = (id: string) => projects?.ticketProject(id)?.id === projectId
      const changed = () => new AdminError('conflict', '任务所属项目已变化，请刷新后重试。', 409)
      for (const item of items) {
        if (!bound(item.ticketId)) throw changed()
        item.files = host.deliverables(item.ticketId).slice(0, 50)
          .filter(({ path }) => relativeSegments(path)?.join('/') === path && !/[:\x00-\x1f]/.test(path)
            && (!deps.redact || deps.redact(path) === path))
          .map(({ path, size, kind }) => ({ path, size, kind }))
      }
      if (items.some(item => !bound(item.ticketId))) throw changed()
    }
    const last = items.at(-1)
    const payload: ProjectRunRecordsResponse = {
      projectId, items, ...(withFiles ? { view: 'files' as const } : {}),
      nextCursor: last && hasMore ? historyCursor(scope, { id: last.ticketId, updatedAt: last.endedAt ?? last.dispatchedAt }) : null,
    }
    sendJson(res, 200, payload)
    return true
  }

  if (route === '/workbench/history' && method === 'GET') {
    const params = url.searchParams
    const status = params.get('status') ?? 'all'
    if (status !== 'all' && status !== 'open' && status !== 'ended' && status !== 'needs-person') {
      invalid(res, [{ path: 'status', message: '请选择有效的会话状态。' }])
      return true
    }
    const limit = clampInt(params.get('limit'), 30, 1, 100)
    const requestedOffset = clampInt(params.get('offset'), 0, 0, Number.MAX_SAFE_INTEGER)
    const q = params.get('q')?.trim().slice(0, 200).toLowerCase() || undefined
    const projectId = params.get('projectId')?.trim() || undefined
    const runner = params.get('runner')?.trim() || undefined
    const selection = params.get('ids')?.split(',')
    if (selection && (selection.length > 30 || selection.some(id => !/^[A-Za-z0-9_-]{1,64}$/.test(id)))) {
      invalid(res, [{ path: 'ids', message: '请提供 1 至 30 个有效的会话编号，用逗号隔开。' }])
      return true
    }
    const ids = selection ? [...new Set(selection)].sort() : undefined
    const scope = JSON.stringify({ status, q, projectId, runner, ids })
    const token = params.get('cursor')
    const after = token ? readHistoryCursor(scope, token) : undefined
    if (token !== null && (!after || requestedOffset !== 0)) {
      invalid(res, [{ path: 'cursor', message: '翻页位置无效或筛选条件已变化，请从第一页重新加载。' }])
      return true
    }
    const { items, total, offset = requestedOffset } = host.listTickets({
      status, limit, offset: requestedOffset, ...(q ? { q } : {}),
      workbench: {
        ...(projectId ? { projectId: projectId === '__none__' ? null : projectId } : {}),
        ...(runner ? { runner } : {}),
        ...(ids ? { ids } : {}),
        ...(after ? { after } : {}),
      },
    })
    const last = items.at(-1)
    const hasMore = !!last && offset + items.length < total
    const payload: WorkbenchHistoryResponse = {
      items: items.map(raw => workbenchRow(deps, raw, projects?.ticketProject(raw.id))),
      total, offset, limit, hasMore,
      nextCursor: hasMore ? historyCursor(scope, last) : null,
    }
    sendJson(res, 200, payload)
    return true
  }

  if (route === '/workbench/fleet' && method === 'GET') {
    const runnerFilter = (url.searchParams.get('runner') ?? '').trim()
    const includeEnded = url.searchParams.get('includeEnded') !== '0'
    const overview = host.overview()
    const open = host.listTickets({ status: 'open', limit: 60, offset: 0 }).items
    const ended = includeEnded ? host.listTickets({ status: 'ended', limit: 12, offset: 0 }).items : []
    const combined = [...open, ...ended]

    const runningMap = new Map((overview.runningSteps ?? []).map(s => [s.id, s]))

    const mapped = await Promise.all(combined.map(async raw => {
      const proj = projects?.ticketProject(raw.id)
      const base = workbenchRow(deps, raw, proj)
      if (runnerFilter && base.runnerId !== runnerFilter) return undefined

      const step = activity?.list(raw.id, 0, 1).items.at(-1)
      const runInfo = runningMap.get(raw.id)
      const resolvedModel = base.model ?? runInfo?.model ?? step?.model

      let diffStats: WorkbenchFleetItem['diffStats'] | undefined
      if (raw.status === 'open' && proj && projects) {
        const cache = getHostDiffCache(host)
        const nowMs = Date.now()
        const cached = cache.entries.get(raw.id)
        if (cached && cached.updatedAt === raw.updatedAt && nowMs - cached.at < DIFF_CACHE_TTL_MS) {
          diffStats = cached.stats
        } else {
          let pending = cache.inflight.get(raw.id)
          if (!pending) {
            pending = (async () => {
              let computed: WorkbenchFleetItem['diffStats'] | undefined
              try {
                const diff = await projects.ticketDiff(raw.id)
                if (diff.available) {
                  computed = {
                    files: diff.files.length,
                    added: diff.files.reduce((sum, f) => sum + f.additions, 0),
                    removed: diff.files.reduce((sum, f) => sum + f.deletions, 0),
                  }
                }
              } catch { /* best effort */ }
              if (cache.inflight.get(raw.id) === pending) {
                if (cache.entries.size > 120) {
                  for (const [k, v] of cache.entries) {
                    if (nowMs - v.at >= DIFF_CACHE_TTL_MS) cache.entries.delete(k)
                  }
                  if (cache.entries.size > 120) cache.entries.clear()
                }
                cache.entries.set(raw.id, { at: Date.now(), updatedAt: raw.updatedAt, stats: computed })
              }
              return computed
            })().finally(() => {
              if (cache.inflight.get(raw.id) === pending) cache.inflight.delete(raw.id)
            })
            cache.inflight.set(raw.id, pending)
          }
          diffStats = await pending
        }
      }

      const item: WorkbenchFleetItem = {
        ...base,
        ...(resolvedModel ? { model: resolvedModel } : {}),
        ...(runInfo?.since ? { startedAt: runInfo.since } : {}),
        ...(step ? {
          currentStep: {
            summary: step.summary,
            kind: step.kind,
            ...(step.tool ? { tool: step.tool } : {}),
            status: step.status,
            at: step.at,
            ...(step.detail ? { detail: step.detail.slice(0, 320) } : {}),
            ...(step.agents ? { agents: step.agents } : {}),
          },
        } : {}),
        ...(diffStats ? { diffStats } : {}),
      }
      return item
    }))

    const payload: WorkbenchFleetResponse = {
      now: new Date().toISOString(),
      slots: overview.slots,
      runners: runners?.list() ?? [],
      items: mapped.filter((x): x is WorkbenchFleetItem => x !== undefined),
    }
    sendJson(res, 200, payload)
    return true
  }

  if (route === '/workbench/compare' && method === 'POST') {
    const parsed = CompareSchema.safeParse(await parseJsonBody(req))
    if (!parsed.success) { invalid(res, issuesOf(parsed.error)); return true }
    if (parsed.data.customDir && parsed.data.projectId) {
      invalid(res, [{ path: 'customDir', message: '自定义宿主机目录与项目库模式不能同时使用' }])
      return true
    }
    let validCustomDir: string | undefined
    if (parsed.data.customDir) {
      const checked = validateCustomDir(parsed.data.customDir, {
        stateDir: host.info().stateDir,
        ...(process.env.SA_WORKSPACE_ROOT ? { workspaceRoot: process.env.SA_WORKSPACE_ROOT } : {}),
      })
      if (!checked.ok) {
        invalid(res, [{ path: 'customDir', message: checked.message }])
        return true
      }
      validCustomDir = checked.realPath
    }
    const deduped = [...new Set(parsed.data.runners.map(r => r.trim()).filter(Boolean))]
    if (deduped.length < 2) {
      throw new AdminError('invalid', '请至少选择 2 个互不相同的执行引擎发起对比。', 400, {
        issues: [{ path: 'runners', message: '去重后至少需要 2 个不同引擎' }],
      })
    }
    const invalidRunner = deduped.find(r => !isValidRunnerId(deps, r))
    if (invalidRunner) {
      throw new AdminError('invalid', `未知的执行引擎：${invalidRunner}`, 400, {
        issues: [{ path: 'runners', message: `未注册的执行器：${invalidRunner}` }],
      })
    }
    // 多引擎并行必须隔离工作区，未显式指定模式时默认使用 worktree
    const mode = parsed.data.projectId ? (parsed.data.projectMode ?? 'worktree') : undefined
    const cleanModel = parsed.data.model?.trim() || undefined
    if (parsed.data.projectId && projects) {
      projects.requireReady(parsed.data.projectId)
    }

    // 预校验所有对比引擎对应的模型参数，任何一项不合法直接整体返回 400，绝不创建半截工单
    const modelPlans = deduped.map(runnerId => {
      const targetModel = parsed.data.models?.[runnerId]?.trim() || cleanModel
      if (targetModel) {
        if (runnerId === 'pi') {
          const parsedRef = parseRef(targetModel)
          if (!parsedRef || !findModel(deps.store.get().models, parsedRef, { enabledOnly: true })) {
            throw new AdminError('invalid', `Pi 执行器所选模型不存在或未启用：${targetModel}`, 400, {
              issues: [{ path: 'model', message: `Pi 执行器模型无效：${targetModel}` }],
            })
          }
        } else if (runnerId === 'claude-code' || runnerId === 'codex' || runnerId === 'opencode' || runnerId === 'agy') {
          const parsedRef = parseRef(targetModel)
          const isGateway = Boolean(parsedRef && findModel(deps.store.get().models, parsedRef, { enabledOnly: true }))
          if (!isGateway && (!/^[A-Za-z0-9._:/() -]{1,120}$/.test(targetModel) || targetModel.includes('..'))) {
            throw new AdminError('invalid', `外部 CLI 模型标识不合法：${targetModel}`, 400, {
              issues: [{ path: 'model', message: `模型标识格式不合法：${targetModel}` }],
            })
          }
        }
      }
      return { runnerId, targetModel }
    })

    const groupId = `cmp_${Date.now().toString(36)}`
    const tickets = await Promise.all(modelPlans.map(async ({ runnerId, targetModel }) => {
      const created = await host.createTicket(
        parsed.data.prompt,
        targetModel,
        undefined,
        parsed.data.projectId,
        undefined,
        undefined,
        mode,
        {
          runnerId,
          ...(targetModel ? { model: targetModel } : {}),
          ...(parsed.data.thinkingLevel ? { thinkingLevel: parsed.data.thinkingLevel } : {}),
          ...(parsed.data.permissionMode && runnerId !== 'script' ? { permissionMode: parsed.data.permissionMode } : {}),
          ...(validCustomDir ? { customDir: validCustomDir } : {}),
        },
      )
      return {
        runnerId,
        ticketId: created.ticketId ?? null,
        triggerId: created.triggerId,
        threadId: created.threadId,
        ...(created.decision ? { decision: created.decision } : {}),
      }
    }))
    events.add({
      kind: 'workbench.compare',
      level: 'info',
      text: `发起多引擎并行对比 [${groupId}]：${deduped.join(' vs ')}`,
      data: { groupId, runners: deduped, ticketIds: tickets.map(t => t.ticketId).filter(Boolean) },
    })
    sendJson(res, 200, { ok: true, groupId, tickets })
    return true
  }

  const steerMatch = /^\/workbench\/tickets\/([^/]+)\/steer$/.exec(route)
  if (steerMatch !== null && method === 'POST') {
    const id = decodeSegment(steerMatch[1] ?? '')
    if (id === undefined) { sendJson(res, 400, { error: 'invalid_path', message: '任务票编号不合法。' }); return true }
    if (host.ticket(id) === undefined) { sendJson(res, 404, { error: 'not_found', message: '找不到这张任务票。' }); return true }
    const parsed = SteerSchema.safeParse(await parseJsonBody(req))
    if (!parsed.success) { invalid(res, issuesOf(parsed.error)); return true }

    const cleanModel = parsed.data.model?.trim() || undefined
    if (cleanModel && (!/^[A-Za-z0-9._:/() -]{1,120}$/.test(cleanModel) || cleanModel.includes('..'))) {
      invalid(res, [{ path: 'model', message: '模型标识格式不合法。' }])
      return true
    }

    invalidateDiffCache(host, id)
    if (multiRunner?.isRunning(id)) {
      const steerOpts = {
        ...(cleanModel ? { model: cleanModel } : {}),
        ...(parsed.data.thinkingLevel ? { thinkingLevel: parsed.data.thinkingLevel } : {}),
        ...(parsed.data.permissionMode ? { permissionMode: parsed.data.permissionMode } : {}),
      }
      const resSteer = Object.keys(steerOpts).length > 0
        ? multiRunner.steer(id, parsed.data.text, parsed.data.mode, steerOpts)
        : multiRunner.steer(id, parsed.data.text, parsed.data.mode)
      if (resSteer.ok) {
        events.add({
          kind: 'workbench.steer',
          level: 'info',
          ticketId: id,
          text: `${resSteer.mode === 'steer' ? '实时改向' : '排队追问'}：${parsed.data.text.slice(0, 80)}`,
        })
        sendJson(res, 200, {
          ok: true,
          engine: multiRunner.getRunnerMeta(id)?.runnerId ?? 'multi',
          mode: resSteer.mode,
          steered: true,
        })
        return true
      }
    }

    host.replyTicket(id, parsed.data.text, cleanModel, parsed.data.thinkingLevel, parsed.data.permissionMode)
    sendJson(res, 200, {
      ok: true,
      engine: multiRunner?.getRunnerMeta(id)?.runnerId ?? host.ticketPrefs?.(id)?.runnerId ?? 'pi',
      mode: parsed.data.mode,
      steered: false,
    })
    return true
  }

  const handoffMatch = /^\/workbench\/tickets\/([^/]+)\/handoff$/.exec(route)
  if (handoffMatch !== null && method === 'POST') {
    const id = decodeSegment(handoffMatch[1] ?? '')
    if (id === undefined) { sendJson(res, 400, { error: 'invalid_path', message: '任务票编号不合法。' }); return true }
    const ticket = host.ticket(id)
    if (!ticket) { sendJson(res, 404, { error: 'not_found', message: '找不到这张任务票。' }); return true }

    const parsed = HandoffSchema.safeParse(await parseJsonBody(req))
    if (!parsed.success) { invalid(res, issuesOf(parsed.error)); return true }
    const { toRunnerId, model, thinkingLevel, permissionMode, note, startNow, forkIfEnded } = parsed.data
    if (!isValidRunnerId(deps, toRunnerId)) {
      throw new AdminError('invalid', `未知的执行引擎：${toRunnerId}`, 400, {
        issues: [{ path: 'toRunnerId', message: `未注册的执行器：${toRunnerId}` }],
      })
    }
    if (!multiRunner) {
      throw new AdminError('not_found', '多执行器调度模块尚未就绪。', 404)
    }

    invalidateDiffCache(host, id)
    const prefs = host.ticketPrefs?.(id)
    const fromRunnerId = multiRunner.getRunnerMeta(id)?.runnerId ?? prefs?.runnerId ?? 'pi'
    const rawModel = model?.trim() || undefined
    let resolvedModel = rawModel
    // 从外置 CLI 交接切回 Pi 时，若未提供合法已启用的 provider/model，自动清除旧原生模型覆盖并回退默认 Pi 模型
    if (fromRunnerId !== 'pi' && toRunnerId === 'pi' && rawModel) {
      const parsedRef = parseRef(rawModel)
      const validPiModel = parsedRef ? findModel(deps.store.get().models, parsedRef, { enabledOnly: true }) : undefined
      if (!validPiModel) {
        resolvedModel = undefined
      }
    }
    // 从 Pi 切到外置 CLI 且未显式指定模型时，清空为目标引擎默认（不继承旧 Pi provider/model）
    if (fromRunnerId === 'pi' && toRunnerId !== 'pi' && !rawModel) {
      resolvedModel = undefined
    }
    const nextThinking: ThinkingLevel | undefined = thinkingLevel ?? prefs?.thinkingLevel
    const nextPermission: RunnerPermissionMode | undefined = toRunnerId === 'script'
      ? undefined
      : (permissionMode ?? prefs?.permissionMode)
    const inheritedCustomDir = !ticket.project?.id ? prefs?.customDir : undefined

    if (ticket.status === 'ended' && forkIfEnded) {
      const promptText = note || ticket.prompt?.text || ticket.title
      const created = await host.createTicket(
        promptText,
        resolvedModel,
        ticket.secrets,
        ticket.project?.id,
        undefined,
        undefined,
        ticket.project?.mode === 'direct' ? 'worktree' : ticket.project?.mode,
        {
          runnerId: toRunnerId,
          ...(resolvedModel ? { model: resolvedModel } : {}),
          ...(nextThinking ? { thinkingLevel: nextThinking } : {}),
          ...(nextPermission ? { permissionMode: nextPermission } : {}),
          ...(inheritedCustomDir ? { customDir: inheritedCustomDir } : {}),
        },
        id,
      )
      events.add({
        kind: 'workbench.handoff',
        level: 'info',
        ticketId: created.ticketId ?? id,
        text: `已分叉承接工单 ${id}（${fromRunnerId} -> ${toRunnerId}）`,
        data: { sourceTicketId: id, fromRunnerId, toRunnerId, newTicketId: created.ticketId },
      })
      sendJson(res, 200, {
        ok: true,
        forked: true,
        fromRunnerId,
        toRunnerId,
        ticketId: created.ticketId,
        triggerId: created.triggerId,
      })
      return true
    }

    if (startNow && host.getPolicy().paused) {
      throw new AdminError('conflict', '系统已暂停派活，请先恢复处理后再交接并启动。', 409)
    }

    // 无论 startNow 为 true 或 false，只要原工单处于运行态（含 Pi 与外置 CLI），均先中止当前运行态
    if (ticket.status === 'open' && (!ticket.needsPerson || multiRunner.isRunning(id))) {
      host.stopTicket(id, `执行引擎交接：${fromRunnerId} -> ${toRunnerId}`)
    }
    const handoffRes = multiRunner.handoff(id, toRunnerId, {
      ...(resolvedModel ? { model: resolvedModel } : {}),
      ...(nextThinking ? { thinkingLevel: nextThinking } : {}),
      ...(nextPermission ? { permissionMode: nextPermission } : {}),
      ...(inheritedCustomDir ? { customDir: inheritedCustomDir } : {}),
      ...(note ? { note } : {}),
    })
    if (startNow) {
      const handoffMsg = note || `已将本任务从 [${fromRunnerId}] 交接给 [${toRunnerId}]，请基于当前工作区已有文件继续完成并验收。`
      host.replyTicket(id, handoffMsg, resolvedModel, nextThinking, nextPermission)
    }
    events.add({
      kind: 'workbench.handoff',
      level: 'info',
      ticketId: id,
      text: `执行引擎交接：${handoffRes.fromRunnerId} -> ${handoffRes.toRunnerId}`,
      data: { fromRunnerId: handoffRes.fromRunnerId, toRunnerId: handoffRes.toRunnerId, started: startNow },
    })
    sendJson(res, 200, { ...handoffRes, forked: false, started: startNow })
    return true
  }

  if (route === '/workbench/design-feedback' && method === 'POST') {
    const parsed = DesignFeedbackSchema.safeParse(await parseJsonBody(req))
    if (!parsed.success) { invalid(res, issuesOf(parsed.error)); return true }
    const { ticketId, url: pageUrl, selector, tagName, textSnippet, rect, feedback } = parsed.data
    if (host.ticket(ticketId) === undefined) {
      sendJson(res, 404, { error: 'not_found', message: '找不到这张任务票。' })
      return true
    }

    const lines = [
      '【可视化设计反馈 · 请按此精准修改页面组件】',
      `- 目标选择器：\`${selector}\`${tagName ? `（标签：<${tagName.toLowerCase()}>）` : ''}`,
      ...(pageUrl ? [`- 所在页面地址：${pageUrl}`] : []),
      ...(rect ? [`- 视口坐标与尺寸：x=${Math.round(rect.x)}, y=${Math.round(rect.y)}, ${Math.round(rect.width)}×${Math.round(rect.height)}px`] : []),
      ...(textSnippet ? [`- 元素当前文本摘要：「${textSnippet}」`] : []),
      `- 修改意见：${feedback}`,
    ]
    const message = lines.join('\n')

    invalidateDiffCache(host, ticketId)
    if (multiRunner?.isRunning(ticketId)) {
      multiRunner.steer(ticketId, message, 'steer')
    } else {
      host.replyTicket(ticketId, message)
    }
    activity?.note?.(ticketId, `收到预览批注反馈（${selector}）：${feedback.slice(0, 80)}`)
    events.add({
      kind: 'workbench.design_feedback',
      level: 'info',
      ticketId,
      text: `预览设计反馈 [${selector}]：${feedback.slice(0, 80)}`,
    })
    sendJson(res, 200, { ok: true, ticketId, delivered: true })
    return true
  }

  return false
}
