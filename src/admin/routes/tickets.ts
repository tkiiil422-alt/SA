/**
 * 密钥库、工单、决策、账本用量与事件审计路由
 * （`/secrets/*`、`/tickets/*`、`/decisions`、`/usage*`、`/events`）。
 */
import { lstatSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { AdminError, type AdminHost, type TicketRunnerInput, type TicketStatusFilter } from '../host.ts'
import type { TicketFileScope } from '../../shared/api-types.ts'
import { validateCustomDir } from '../../shared/path-guard.ts'
import {
  SECURITY_HEADERS,
  SecretNameSchema,
  clampInt,
  decodeSegment,
  handleTicketFileContent,
  handleTicketFileSave,
  handleTicketFileTree,
  invalid,
  isInside,
  issuesOf,
  labelSummary,
  optionalCursor,
  parseJsonBody,
  sendJson,
  serveTarArchive,
} from '../http.ts'
import { decisionKindLabel, reasonLabels, ticketStatusLabel } from '../labels.ts'
import type { EventLevel } from '../../ledger/events.ts'
import { SystemIssueInputError, validateSystemIssueDescription } from '../../ledger/system-issues.ts'
import type { UsageRange } from '../../ledger/ledger.ts'
import { GoalError, resolveGoal, type GoalSpec } from '../../goal/service.ts'
import { readLatestPiSession } from '../../executor/pi-sessions.ts'
import { runBrowserVerify } from '../../verify/browser.ts'
import { materializeStagedAttachments, STAGED_ATTACHMENT_ID_RE } from '../workbench-attachments.ts'
import type { AdminRouteDeps, AdminRouteRequest } from './types.ts'
import { handleTicketSkillDraft } from './skill-drafts.ts'

const CriterionSchema = z.union([
  z.string().trim().min(1).max(500),
  z.object({
    id: z.string().trim().max(40).default(''),
    text: z.string().trim().min(1).max(500),
    required: z.boolean().default(true),
  }).strict(),
])

const GoalInputSchema = z.object({
  text: z.string().trim().min(1, '请写清目标').max(4000, '目标不能超过 4000 字'),
  commands: z.array(z.string().trim().min(1, '验收命令不能是空的').max(1000, '一条验收命令不能超过 1000 字')).max(20, '最多 20 条验收命令').optional(),
  mode: z.enum(['commands+ai', 'commands', 'ai']).optional(),
  maxRounds: z.number().int('必须是整数').min(1, '至少 1 轮').max(200, '最多 200 轮').optional(),
  maxUsd: z.number().min(0.01, '至少 $0.01').max(100, '最多 $100').optional(),
  maxHours: z.number().min(0.1, '至少 0.1 小时').max(72, '最多 72 小时').optional(),
  criteria: z.array(CriterionSchema).max(30).optional(),
  requireEvidence: z.boolean().optional(),
}).strict()

const EvidenceInputSchema = z.object({
  kind: z.enum(['command', 'file', 'git', 'browser', 'data', 'judge']),
  criterionId: z.string().trim().max(40).optional(),
  runId: z.string().trim().min(1).max(80).default('manual'),
  artifactVersion: z.string().trim().max(80).default('working-tree'),
  passed: z.boolean(),
  summary: z.string().trim().min(1).max(400),
  detail: z.string().max(2000).optional(),
}).strict()

const AcceptTicketSchema = z.object({
  mode: z.enum(['manual', 'ai']),
  note: z.string().trim().max(2000).optional(),
  criteria: z.string().trim().max(4000).optional(),
}).strict()

const ThinkingLevelSchema = z.enum(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
const PermissionModeSchema = z.enum(['plan', 'manual', 'acceptEdits', 'auto', 'bypassPermissions', 'dontAsk'])

const CreateTicketSchema = z.object({
  text: z.string().trim().min(1, '请写一句任务内容').max(10_000, '任务内容不能超过 10000 字'),
  model: z.string().max(200, '模型名过长').optional(),
  secrets: z.array(SecretNameSchema).max(100, '一次最多授权 100 个密钥').optional(),
  projectId: z.string().regex(/^p_[A-Za-z0-9]{1,32}$/, '项目编号不合法').optional(),
  projectMode: z.enum(['copy', 'direct', 'worktree']).optional(),
  collab: z.boolean().optional(),
  goal: GoalInputSchema.optional(),
  runnerId: z.string().trim().max(40).optional(),
  scriptId: z.string().trim().max(80).optional(),
  scriptParams: z.record(z.string(), z.unknown()).optional(),
  thinkingLevel: ThinkingLevelSchema.optional(),
  permissionMode: PermissionModeSchema.optional(),
  customDir: z.string().trim().min(1, '自定义目录不能为空').max(500, '目录路径不能超过 500 字符').optional(),
  attachmentStageIds: z.array(z.string().regex(STAGED_ATTACHMENT_ID_RE, '暂存附件编号不合法')).max(6, '单次最多附带 6 个附件').optional(),
}).strict()

const ReviewPostSchema = z.object({
  action: z.enum(['comment', 'approve', 'rework', 'resolve', 'reopen', 'delete', 'edit']).default('comment'),
  file: z.string().trim().max(400).optional(),
  line: z.number().int().min(1).max(1_000_000).optional(),
  comment: z.string().trim().max(2000).optional(),
  note: z.string().trim().max(2000).optional(),
  commentId: z.string().trim().max(80).optional(),
  threadId: z.string().trim().max(80).optional(),
  parentId: z.string().trim().max(80).optional(),
  side: z.enum(['old', 'new']).optional(),
}).strict()

const MergePostSchema = z.object({
  mode: z.enum(['merge', 'pr']).default('merge'),
  force: z.boolean().optional(),
  repo: z.string().trim().max(200).optional(),
  base: z.string().trim().max(120).optional(),
  title: z.string().trim().max(200).optional(),
  body: z.string().max(10_000).optional(),
}).strict()

const BrowserVerifyPostSchema = z.object({
  url: z.string().url('请提供合法的 http/https 地址'),
  steps: z.array(z.object({
    action: z.enum(['goto', 'fill', 'click', 'submit', 'reload', 'wait', 'assertText', 'assertNotText', 'assertVisible', 'assertValue', 'assertStatus']),
    url: z.string().max(1000).optional(),
    selector: z.string().max(300).optional(),
    name: z.string().max(200).optional(),
    value: z.string().max(4000).optional(),
    text: z.string().max(1000).optional(),
    status: z.number().int().min(100).max(599).optional(),
    ms: z.number().int().min(10).max(10_000).optional(),
  }).strict()).max(40).default([]),
  criterionId: z.string().trim().max(40).optional(),
  artifactVersion: z.string().trim().max(80).optional(),
  preferPlaywright: z.boolean().optional(),
}).strict()

const PreviewScanSchema = z.object({
  port: z.number().int().min(1024).max(65535).optional(),
  dir: z.string().trim().min(1).max(300).optional(),
  title: z.string().trim().min(1).max(60).optional(),
}).strict()

const ArchiveQuerySchema = z.enum(['project', 'output'])
const SecretCreateSchema = z.object({
  name: SecretNameSchema,
  value: z.string().min(1, '密钥值不能为空').max(8192, '密钥值不能超过 8192 个字符'),
  description: z.string().trim().max(300, '描述不能超过 300 个字').optional(),
}).strict()
const SecretUpdateSchema = z.object({
  value: z.string().min(1, '密钥值不能为空').max(8192, '密钥值不能超过 8192 个字符').optional(),
  description: z.string().trim().max(300, '描述不能超过 300 个字').optional(),
}).strict()
const TicketSecretsSchema = z.object({ names: z.array(SecretNameSchema).max(100, '一次最多授权 100 个密钥') }).strict()
const SecretDecisionSchema = z.object({ decision: z.enum(['grant', 'deny'], { message: '决定只能是 grant 或 deny' }) }).strict()
const StopSchema = z.object({ reason: z.string().trim().max(2_000, '停止原因不能超过 2000 字').optional() }).strict()
const TextSchema = z.object({ text: z.string().trim().min(1, '内容不能为空').max(10_000, '内容不能超过 10000 字') }).strict()
const ReplySchema = z.object({
  text: z.string().trim().min(1, '内容不能为空').max(10_000, '内容不能超过 10000 字'),
  model: z.string().max(200, '模型名过长').optional(),
  thinkingLevel: ThinkingLevelSchema.optional(),
  permissionMode: PermissionModeSchema.optional(),
}).strict()
const DeleteTicketSchema = z.object({
  deleteWorkspace: z.boolean().optional(),
  force: z.boolean().optional(),
}).strict()
const BatchDeleteSchema = z.object({
  ids: z.array(z.string().min(1)).min(1, '至少选择一个任务').max(200, '一次最多删除 200 个任务'),
  deleteWorkspace: z.boolean().optional(),
  force: z.boolean().optional(),
}).strict()

const FileScopeSchema = z.enum(['project', 'workspace', 'output'])
const FileSaveSchema = z.object({
  scope: FileScopeSchema,
  path: z.string().min(1, '文件路径不能为空').max(1000, '文件路径过长'),
  content: z.string(),
  expectedMtime: z.string().max(80).optional(),
}).strict()

function resolveTicketBrowseTarget(
  host: AdminHost,
  ticketId: string,
  scope: TicketFileScope,
): { root: string; rootLabel: string; availableScopes: TicketFileScope[] } | undefined {
  const info = host.ticketBrowseRoots?.(ticketId)
  if (info) {
    const exact = info.roots[scope]
    if (exact) {
      return { root: exact.path, rootLabel: exact.label, availableScopes: info.availableScopes }
    }
    if (scope === 'workspace') {
      const ws = host.workspaceRoot(ticketId)
      if (ws !== undefined) return { root: ws, rootLabel: '工作区', availableScopes: info.availableScopes }
    }
    if (scope === 'output') {
      const ws = host.workspaceRoot(ticketId)
      if (ws !== undefined) return { root: join(ws, 'output'), rootLabel: '产出', availableScopes: info.availableScopes }
    }
    const first = info.availableScopes[0]
    if (first && info.roots[first]) {
      return { root: info.roots[first]!.path, rootLabel: info.roots[first]!.label, availableScopes: info.availableScopes }
    }
  }
  const ws = host.workspaceRoot(ticketId)
  if (ws === undefined) return undefined
  const availableScopes: TicketFileScope[] = ['project', 'output']
  if (scope === 'output') return { root: join(ws, 'output'), rootLabel: '产出', availableScopes }
  return { root: ws, rootLabel: '工作区', availableScopes }
}

export async function handleTicketsAndAuditRoutes(deps: AdminRouteDeps, { req, res, url, method, route }: AdminRouteRequest): Promise<boolean> {
  const { host, store, ledger, events, projects, councils, activity, goals, contracts, createTicketPr, handleFiles, multiRunner, redact } = deps

  // Secrets.
  if (route === '/secrets' && method === 'GET') {
    sendJson(res, 200, { items: host.listSecrets() })
    return true
  }
  if (route === '/secrets' && method === 'POST') {
    const parsed = SecretCreateSchema.safeParse(await parseJsonBody(req))
    if (!parsed.success) { invalid(res, issuesOf(parsed.error)); return true }
    try { host.createSecret(parsed.data) } catch (error) {
      if (error instanceof AdminError && error.code === 'exists') {
        sendJson(res, 409, { error: 'exists', message: error.message })
        return true
      }
      throw error
    }
    sendJson(res, 200, { ok: true })
    return true
  }
  if (route === '/secrets/requests' && method === 'GET') {
    sendJson(res, 200, { items: host.secretRequests() })
    return true
  }
  const secretRequestMatch = /^\/secrets\/requests\/([^/]+)$/.exec(route)
  if (secretRequestMatch !== null && method === 'POST') {
    const id = decodeSegment(secretRequestMatch[1] ?? '')
    if (id === undefined) { sendJson(res, 400, { error: 'invalid_path', message: '请求编号不合法。' }); return true }
    const parsed = SecretDecisionSchema.safeParse(await parseJsonBody(req))
    if (!parsed.success) { invalid(res, issuesOf(parsed.error)); return true }
    host.decideSecretRequest(id, parsed.data.decision)
    sendJson(res, 200, { ok: true })
    return true
  }
  const secretMatch = /^\/secrets\/([^/]+)$/.exec(route)
  if (secretMatch !== null && method === 'PUT') {
    const name = decodeSegment(secretMatch[1] ?? '')
    if (name === undefined) { sendJson(res, 400, { error: 'invalid_path', message: '密钥名称不合法。' }); return true }
    const parsed = SecretUpdateSchema.safeParse(await parseJsonBody(req))
    if (!parsed.success) { invalid(res, issuesOf(parsed.error)); return true }
    host.updateSecret(name, parsed.data)
    sendJson(res, 200, { ok: true })
    return true
  }
  if (secretMatch !== null && method === 'DELETE') {
    const name = decodeSegment(secretMatch[1] ?? '')
    if (name === undefined) { sendJson(res, 400, { error: 'invalid_path', message: '密钥名称不合法。' }); return true }
    host.deleteSecret(name)
    sendJson(res, 200, { ok: true })
    return true
  }

  // Tickets.
  if (route === '/tickets' && method === 'GET') {
    const statusValue = url.searchParams.get('status') ?? 'all'
    if (statusValue !== 'open' && statusValue !== 'ended' && statusValue !== 'needs-person' && statusValue !== 'all') {
      sendJson(res, 400, { error: 'invalid', message: 'status 只能是 open、ended、needs-person 或 all。' })
      return true
    }
    const q = (url.searchParams.get('q') ?? '').trim().slice(0, 200)
    const limit = clampInt(url.searchParams.get('limit'), 50, 1, 200)
    const offset = clampInt(url.searchParams.get('offset'), 0, 0, 1_000_000)
    const result = host.listTickets({ status: statusValue as TicketStatusFilter, ...(q === '' ? {} : { q }), limit, offset })
    sendJson(res, 200, { total: result.total, items: result.items.map(labelSummary) })
    return true
  }
  if (route === '/tickets' && method === 'POST') {
    const parsed = CreateTicketSchema.safeParse(await parseJsonBody(req))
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
    let goal: GoalSpec | undefined
    if (parsed.data.goal !== undefined) {
      try { goal = resolveGoal(parsed.data.goal, store.get().goal) } catch (error) {
        if (error instanceof GoalError) { invalid(res, [{ path: `goal.${error.field}`, message: error.message }]); return true }
        throw error
      }
    }
    const cleanModel = parsed.data.model?.trim() || undefined
    const attachmentStageIds = parsed.data.attachmentStageIds && parsed.data.attachmentStageIds.length > 0
      ? [...new Set(parsed.data.attachmentStageIds)]
      : undefined
    const runner: TicketRunnerInput | undefined =
      parsed.data.runnerId || parsed.data.thinkingLevel || parsed.data.permissionMode || validCustomDir || attachmentStageIds
        ? {
            runnerId: parsed.data.runnerId || 'pi',
            ...(parsed.data.scriptId ? { scriptId: parsed.data.scriptId } : {}),
            ...(parsed.data.scriptParams ? { scriptParams: parsed.data.scriptParams } : {}),
            ...(cleanModel ? { model: cleanModel } : {}),
            ...(parsed.data.thinkingLevel ? { thinkingLevel: parsed.data.thinkingLevel } : {}),
            ...(parsed.data.permissionMode ? { permissionMode: parsed.data.permissionMode } : {}),
            ...(validCustomDir ? { customDir: validCustomDir } : {}),
            ...(attachmentStageIds ? { attachmentStageIds } : {}),
          }
        : undefined
    const result = await host.createTicket(
      parsed.data.text,
      cleanModel,
      parsed.data.secrets,
      parsed.data.projectId,
      parsed.data.collab,
      goal,
      parsed.data.projectMode,
      ...(runner ? [runner] : []),
    )
    // 兜底幂等物化（防止无 runtime.ts 的测试 host 漏掉附件复制）
    if (attachmentStageIds && result.ticketId) {
      const wsDir = host.workspaceRoot(result.ticketId)
      if (wsDir) {
        try {
          materializeStagedAttachments(host.info().stateDir, attachmentStageIds, wsDir)
        } catch { /* best effort */ }
      }
    }
    sendJson(res, 200, { ok: true, ...result })
    return true
  }
  if (route === '/tickets/delete' && method === 'POST') {
    const parsed = BatchDeleteSchema.safeParse(await parseJsonBody(req))
    if (!parsed.success) { invalid(res, issuesOf(parsed.error)); return true }
    sendJson(res, 200, host.deleteTickets(parsed.data.ids, {
      deleteWorkspace: parsed.data.deleteWorkspace ?? true,
      force: parsed.data.force ?? false,
    }))
    return true
  }

  const streamMatch = /^\/tickets\/([^/]+)\/activity\/stream$/.exec(route)
  if (streamMatch !== null && method === 'GET') {
    const id = decodeSegment(streamMatch[1] ?? '')
    if (id === undefined || host.ticket(id) === undefined) {
      sendJson(res, 404, { error: 'not_found', message: '找不到这张任务票。' })
      return true
    }
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store, no-transform',
      'x-accel-buffering': 'no',
      connection: 'keep-alive',
    })
    let last = clampInt(String(req.headers['last-event-id'] ?? url.searchParams.get('after') ?? ''), 0, 0, Number.MAX_SAFE_INTEGER)
    let beat = 0
    const writeStep = (item: { seq: number }): void => {
      res.write(`id: ${item.seq}\nevent: step\ndata: ${JSON.stringify(item)}\n\n`)
    }
    const pushCatchUp = (canPing = false): void => {
      if (res.writableEnded || res.destroyed) return
      const view = activity ? activity.list(id, last, 120) : { items: [], last: 0 }
      if (view.last < last) last = 0
      for (const item of view.items) writeStep(item)
      if (view.items.length > 0) {
        last = Math.max(last, view.last)
        beat = 0
      } else if (canPing && ++beat % 3 === 0) {
        res.write(': ping\n\n')
      }
    }
    const unsubscribe = activity?.subscribe?.(id, ev => {
      if (res.writableEnded || res.destroyed) return
      try {
        if (ev.type === 'step' && ev.entry) {
          if (ev.entry.seq > last) {
            writeStep(ev.entry)
            last = ev.entry.seq
            beat = 0
          }
        } else if (ev.type === 'delta' && ev.delta) {
          // 切勿给 delta 写入 id:，以免覆盖浏览器 SSE Last-Event-ID 游标
          res.write(`event: delta\ndata: ${JSON.stringify(ev.delta)}\n\n`)
          beat = 0
        }
      } catch { /* keep stream */ }
    })
    res.write('retry: 3000\n\n')
    try { pushCatchUp(false) } catch { /* next tick */ }
    const fallbackMs = unsubscribe ? 5000 : 1000
    const timer = setInterval(() => {
      try {
        if (unsubscribe) {
          pushCatchUp(true)
        } else {
          if (res.writableEnded || res.destroyed) return
          const view = activity ? activity.list(id, last, 120) : { items: [], last: 0 }
          if (view.last < last) last = 0
          for (const item of view.items) writeStep(item)
          if (view.items.length > 0) { last = Math.max(last, view.last); beat = 0 }
          else if (++beat % 15 === 0) res.write(': ping\n\n')
        }
      } catch { /* keep stream */ }
    }, fallbackMs)
    timer.unref()
    const stopStream = (): void => {
      clearInterval(timer)
      unsubscribe?.()
    }
    res.on('close', stopStream)
    res.on('error', stopStream)
    return true
  }

  const terminalMatch = /^\/tickets\/([^/]+)\/terminal$/.exec(route)
  if (terminalMatch !== null && method === 'GET') {
    const id = decodeSegment(terminalMatch[1] ?? '')
    if (id === undefined) { sendJson(res, 400, { error: 'invalid_path', message: '任务票编号不合法。' }); return true }
    if (host.ticket(id) === undefined) { sendJson(res, 404, { error: 'not_found', message: '找不到这张任务票。' }); return true }
    const rawTail = url.searchParams.get('tailBytes')
    const rawLimit = url.searchParams.get('limit')
    const rawBefore = url.searchParams.get('before')
    const rawAfter = url.searchParams.get('after')
    const query = {
      ...(rawTail !== null ? { tailBytes: clampInt(rawTail, 32 * 1024, 1024, 128 * 1024) } : {}),
      ...(rawLimit !== null ? { limit: clampInt(rawLimit, 32 * 1024, 1024, 128 * 1024) } : {}),
      ...(rawBefore !== null ? { before: clampInt(rawBefore, 0, 0, Number.MAX_SAFE_INTEGER) } : {}),
      ...(rawAfter !== null ? { after: clampInt(rawAfter, 0, 0, Number.MAX_SAFE_INTEGER) } : {}),
    }
    const buf = activity?.getTerminal?.(id, query) ?? { text: '', startOffset: 0, endOffset: 0, totalBytes: 0, hasMore: false }
    const text = redact ? redact(buf.text) : buf.text
    sendJson(res, 200, {
      ticketId: id,
      text,
      startOffset: buf.startOffset,
      endOffset: buf.endOffset,
      totalBytes: buf.totalBytes,
      hasMore: buf.hasMore,
      ...(buf.updatedAt ? { updatedAt: buf.updatedAt } : {}),
    })
    return true
  }

  const activityMatch = /^\/tickets\/([^/]+)\/activity$/.exec(route)
  if (activityMatch !== null && method === 'GET') {
    const id = decodeSegment(activityMatch[1] ?? '')
    if (id === undefined) { sendJson(res, 400, { error: 'invalid_path', message: '任务票编号不合法。' }); return true }
    if (host.ticket(id) === undefined) { sendJson(res, 404, { error: 'not_found', message: '找不到这张任务票。' }); return true }
    const after = clampInt(url.searchParams.get('after'), 0, 0, Number.MAX_SAFE_INTEGER)
    const before = clampInt(url.searchParams.get('before'), 0, 0, Number.MAX_SAFE_INTEGER)
    const limit = clampInt(url.searchParams.get('limit'), 120, 1, 300)
    sendJson(res, 200, activity ? activity.list(id, after, limit, before) : { items: [], last: 0, hasMore: false })
    return true
  }

  const sessionMatch = /^\/tickets\/([^/]+)\/session$/.exec(route)
  if (sessionMatch !== null && method === 'GET') {
    const id = decodeSegment(sessionMatch[1] ?? '')
    if (id === undefined) { sendJson(res, 400, { error: 'invalid_path', message: '任务票编号不合法。' }); return true }
    if (host.ticket(id) === undefined) { sendJson(res, 404, { error: 'not_found', message: '找不到这张任务票。' }); return true }
    const limit = clampInt(url.searchParams.get('limit'), 30, 1, 200)
    const maxChars = clampInt(url.searchParams.get('maxChars'), 800, 80, 6000)
    const includeTools = url.searchParams.get('tools') === '1'
    const meta = multiRunner?.getRunnerMeta(id)
    if (meta && meta.runnerId !== 'pi') {
      const steps = activity ? activity.list(id, 0, Math.min(limit * 3, 300)).items : []
      const filtered = steps.filter(s => includeTools || s.kind !== 'tool').slice(-limit)
      const messages = filtered.map(s => ({
        role: s.kind === 'user' ? 'user' : s.kind === 'tool' ? 'toolResult' : (s.kind === 'turn' ? 'system' : 'assistant'),
        at: s.at,
        text: (s.detail ?? s.summary).slice(0, maxChars),
        ...(s.kind === 'think' ? { thinking: (s.detail ?? s.summary).slice(0, maxChars) } : {}),
        ...(s.tool ? { tool: s.tool } : {}),
        ...(s.model ? { model: s.model } : {}),
      }))
      sendJson(res, 200, {
        exists: messages.length > 0 || Boolean(meta.externalSessionId),
        engine: meta.runnerId,
        ...(meta.externalSessionId ? { sessionId: meta.externalSessionId } : {}),
        ...(meta.model ? { model: meta.model } : {}),
        status: meta.status,
        sessions: meta.externalSessionId ? 1 : 0,
        messages,
      })
      return true
    }
    const dir = host.piConfigDir?.(id)
    const view = dir ? readLatestPiSession(dir, { limit, maxChars, includeTools }) : undefined
    sendJson(res, 200, view ? { exists: true, engine: 'pi', ...view } : { exists: false, sessions: 0, messages: [] })
    return true
  }

  const goalMatch = /^\/tickets\/([^/]+)\/goal$/.exec(route)
  if (goalMatch !== null) {
    if (goals === undefined) throw new AdminError('not_found', '目标功能没有开启。', 404)
    const id = decodeSegment(goalMatch[1] ?? '')
    if (id === undefined) { sendJson(res, 400, { error: 'invalid_path', message: '任务票编号不合法。' }); return true }
    const ticket = host.ticket(id)
    if (ticket === undefined) { sendJson(res, 404, { error: 'not_found', message: '找不到这张任务票。' }); return true }
    if (method === 'GET') { sendJson(res, 200, { goal: goals.view(id) ?? null }); return true }
    if (method === 'PUT') {
      if (ticket.status === 'ended') {
        sendJson(res, 400, { error: 'invalid', message: '任务已经结束。先在任务里发一句话重新打开，再设目标。' })
        return true
      }
      const parsed = GoalInputSchema.safeParse(await parseJsonBody(req))
      if (!parsed.success) { invalid(res, issuesOf(parsed.error)); return true }
      let spec: GoalSpec
      try { spec = resolveGoal(parsed.data, store.get().goal) } catch (error) {
        if (error instanceof GoalError) { invalid(res, [{ path: error.field, message: error.message }]); return true }
        throw error
      }
      sendJson(res, 200, { ok: true, goal: goals.set(id, spec) ?? null })
      return true
    }
    if (method === 'DELETE') { sendJson(res, 200, { ok: goals.cancel(id) }); return true }
    sendJson(res, 404, { error: 'not_found', message: '没有这个接口。' })
    return true
  }

  const previewScanMatch = /^\/tickets\/([^/]+)\/preview\/scan$/.exec(route)
  if (previewScanMatch !== null && method === 'POST') {
    const id = decodeSegment(previewScanMatch[1] ?? '')
    if (id === undefined) { sendJson(res, 400, { error: 'invalid_path', message: '任务票编号不合法。' }); return true }
    if (host.ticket(id) === undefined) { sendJson(res, 404, { error: 'not_found', message: '找不到这张任务票。' }); return true }
    const rawBody = await parseJsonBody(req)
    const parsed = PreviewScanSchema.safeParse(rawBody === undefined ? {} : rawBody)
    if (!parsed.success) { invalid(res, issuesOf(parsed.error)); return true }
    if (!host.scanTicketPreview) {
      sendJson(res, 200, { ok: true, registered: false, previews: host.ticketPreviews(id) })
      return true
    }
    const result = await host.scanTicketPreview(id, {
      ...(parsed.data.port !== undefined ? { port: parsed.data.port } : {}),
      ...(parsed.data.dir !== undefined ? { dir: parsed.data.dir } : {}),
      ...(parsed.data.title !== undefined ? { title: parsed.data.title } : {}),
    })
    sendJson(res, 200, result)
    return true
  }

  const diffFileMatch = /^\/tickets\/([^/]+)\/diff\/file$/.exec(route)
  if (diffFileMatch !== null && method === 'GET') {
    const id = decodeSegment(diffFileMatch[1] ?? '')
    if (id === undefined) { sendJson(res, 400, { error: 'invalid_path', message: '任务票编号不合法。' }); return true }
    if (host.ticket(id) === undefined) { sendJson(res, 404, { error: 'not_found', message: '找不到这张任务票。' }); return true }
    if (!projects) { sendJson(res, 200, { available: false, path: '', diff: '', truncated: false, reason: '项目服务未启用' }); return true }
    const filePath = url.searchParams.get('path') ?? ''
    if (!filePath.trim()) { sendJson(res, 400, { error: 'invalid', message: '缺少 path 参数。' }); return true }
    const fileDiff = await projects.ticketFileDiff(id, filePath)
    sendJson(res, 200, fileDiff)
    return true
  }

  const prFeedbackMatch = /^\/tickets\/([^/]+)\/pr-feedback$/.exec(route)
  if (prFeedbackMatch !== null && method === 'POST') {
    const id = decodeSegment(prFeedbackMatch[1] ?? '')
    if (id === undefined) { sendJson(res, 400, { error: 'invalid_path', message: '任务票编号不合法。' }); return true }
    if (host.ticket(id) === undefined) { sendJson(res, 404, { error: 'not_found', message: '找不到这张任务票。' }); return true }
    if (!projects) throw new AdminError('not_found', '项目服务未启用。', 404)
    const body = (await parseJsonBody(req).catch(() => ({}))) as { dispatch?: boolean }
    const fb = await projects.fetchTicketPrFeedback(id)
    if (!fb.ok) { sendJson(res, 400, { error: 'pr_feedback_failed', message: fb.message }); return true }
    if (body?.dispatch === true && (fb.failedChecks.length > 0 || fb.reviewComments.length > 0)) {
      host.replyTicket(id, fb.prompt)
      try { events.add({ kind: 'ticket.rework', level: 'info', ticketId: id, text: `已将 PR #${fb.prNumber ?? ''} 反馈回灌给工单（${fb.failedChecks.length} 项失败检查 / ${fb.reviewComments.length} 条意见）` }) } catch { /* ignore */ }
    }
    sendJson(res, 200, fb)
    return true
  }

  const diffMatch = /^\/tickets\/([^/]+)\/diff$/.exec(route)
  if (diffMatch !== null && method === 'GET') {
    const id = decodeSegment(diffMatch[1] ?? '')
    if (id === undefined) { sendJson(res, 400, { error: 'invalid_path', message: '任务票编号不合法。' }); return true }
    if (host.ticket(id) === undefined) { sendJson(res, 404, { error: 'not_found', message: '找不到这张任务票。' }); return true }
    if (!projects) { sendJson(res, 200, { available: false, reason: '项目服务未启用', files: [], diff: '', truncated: false }); return true }
    const diff = await projects.ticketDiff(id)
    sendJson(res, 200, diff)
    return true
  }

  const reviewMatch = /^\/tickets\/([^/]+)\/review$/.exec(route)
  if (reviewMatch !== null) {
    const id = decodeSegment(reviewMatch[1] ?? '')
    if (id === undefined) { sendJson(res, 400, { error: 'invalid_path', message: '任务票编号不合法。' }); return true }
    if (host.ticket(id) === undefined) { sendJson(res, 404, { error: 'not_found', message: '找不到这张任务票。' }); return true }
    if (!projects) throw new AdminError('not_found', '项目服务未启用。', 404)
    if (method === 'GET') {
      const diff = await projects.ticketDiff(id)
      sendJson(res, 200, {
        reviews: diff.reviews ?? [],
        reviewState: diff.reviewState ?? null,
        needsReverify: Boolean(diff.needsReverify),
        ...(diff.staleReason ? { staleReason: diff.staleReason } : {}),
        ...(diff.headSha ? { headSha: diff.headSha } : {}),
      })
      return true
    }
    if (method === 'POST') {
      const parsed = ReviewPostSchema.safeParse(await parseJsonBody(req))
      if (!parsed.success) { invalid(res, issuesOf(parsed.error)); return true }
      const d = parsed.data
      if (d.action === 'approve') {
        const state = await projects.approveReview(id, d.note ?? '')
        try { events.add({ kind: 'ticket.reviewed', level: 'info', ticketId: id, text: `审查通过（${state.reviewedSha.slice(0, 8)}）` }) } catch { /* ignore */ }
        sendJson(res, 200, { ok: true, state })
        return true
      }
      if (d.action === 'resolve') {
        const count = projects.resolveReviewComments(id, d.commentId ? [d.commentId] : d.threadId ? [d.threadId] : undefined)
        sendJson(res, 200, { ok: true, count })
        return true
      }
      if (d.action === 'reopen') {
        const target = d.commentId || d.threadId
        if (!target) { invalid(res, [{ path: 'commentId', message: '重新打开批注需要提供 commentId 或 threadId' }]); return true }
        const count = projects.reopenReviewComments(id, [target])
        sendJson(res, 200, { ok: true, count })
        return true
      }
      if (d.action === 'delete') {
        if (!d.commentId) { invalid(res, [{ path: 'commentId', message: '删除批注需要提供 commentId' }]); return true }
        const deleted = projects.deleteReviewComment(id, d.commentId)
        sendJson(res, 200, { ok: deleted })
        return true
      }
      if (d.action === 'edit') {
        if (!d.commentId || !d.comment) { invalid(res, [{ path: 'comment', message: '编辑批注需要提供 commentId 和 comment' }]); return true }
        const item = projects.updateReviewComment(id, d.commentId, d.comment)
        if (!item) { sendJson(res, 404, { error: 'not_found', message: '找不到这条批注。' }); return true }
        sendJson(res, 200, { ok: true, item })
        return true
      }
      if (d.action === 'rework') {
        if (d.file && d.comment) {
          await projects.addReviewComment(id, {
            file: d.file,
            line: d.line ?? 1,
            comment: d.comment,
            ...(d.threadId ? { threadId: d.threadId } : {}),
            ...(d.parentId ? { parentId: d.parentId } : {}),
            ...(d.side ? { side: d.side } : {}),
          })
        }
        const rw = await projects.requestRework(id, d.note ?? '')
        host.replyTicket(id, rw.prompt)
        try { events.add({ kind: 'ticket.rework', level: 'info', ticketId: id, text: `发起一键返工（${rw.openCount} 条批注）` }) } catch { /* ignore */ }
        sendJson(res, 200, { ok: true, ...rw })
        return true
      }
      if (!d.file || !d.comment) {
        invalid(res, [{ path: 'comment', message: '添加行级批注必须填写 file 和 comment' }])
        return true
      }
      const item = await projects.addReviewComment(id, {
        file: d.file,
        line: d.line ?? 1,
        comment: d.comment,
        ...(d.threadId ? { threadId: d.threadId } : {}),
        ...(d.parentId ? { parentId: d.parentId } : {}),
        ...(d.side ? { side: d.side } : {}),
      })
      sendJson(res, 200, { ok: true, item })
      return true
    }
    sendJson(res, 404, { error: 'not_found', message: '没有这个接口。' })
    return true
  }

  const mergeMatch = /^\/tickets\/([^/]+)\/merge$/.exec(route)
  if (mergeMatch !== null && method === 'POST') {
    const id = decodeSegment(mergeMatch[1] ?? '')
    if (id === undefined) { sendJson(res, 400, { error: 'invalid_path', message: '任务票编号不合法。' }); return true }
    const ticket = host.ticket(id)
    if (ticket === undefined) { sendJson(res, 404, { error: 'not_found', message: '找不到这张任务票。' }); return true }
    if (!projects) throw new AdminError('not_found', '项目服务未启用。', 404)
    const parsed = MergePostSchema.safeParse(await parseJsonBody(req))
    if (!parsed.success) { invalid(res, issuesOf(parsed.error)); return true }

    if (parsed.data.mode === 'pr') {
      if (!createTicketPr) {
        sendJson(res, 400, { error: 'github_unavailable', message: '未配置 GitHub PR 创建能力。' })
        return true
      }
      if (!parsed.data.repo) {
        invalid(res, [{ path: 'repo', message: '创建 PR 必须填写目标仓库（例如 owner/repo）' }])
        return true
      }
      if (!parsed.data.force) {
        const diff = await projects.ticketDiff(id)
        if (diff.needsReverify) {
          sendJson(res, 409, { error: 'needs_reverify', needsReverify: true, message: diff.staleReason ?? '审查后代码已变化，请重新校验审查后再创建 PR。' })
          return true
        }
      }
      const committed = await projects.commitTicketBranch(id)
      if (!committed.ok) { sendJson(res, 400, { error: 'commit_failed', message: committed.message }); return true }
      const pr = await createTicketPr(id, {
        repo: parsed.data.repo,
        head: committed.branch,
        ...(parsed.data.base ? { base: parsed.data.base } : {}),
        title: parsed.data.title || ticket.title,
        body: parsed.data.body || `来自工单 ${id}（分支 ${committed.branch}，commit ${committed.headSha.slice(0, 10)}）`,
      })
      if (!pr.ok) { sendJson(res, 400, { error: 'pr_failed', message: pr.message }); return true }
      sendJson(res, 200, { ...pr, mode: 'pr', branch: committed.branch })
      return true
    }

    const result = await projects.mergeTicketWorktree(
      id,
      tid => host.ticket(tid)?.status === 'open',
      { force: Boolean(parsed.data.force) },
    )
    if (!result.ok) {
      sendJson(res, 409, { error: result.needsReverify ? 'needs_reverify' : 'merge_conflict', ...result })
      return true
    }
    try {
      events.add({
        kind: 'ticket.merged',
        level: 'info',
        ticketId: id,
        text: `已将工单分支 ${result.branch} 合并回项目主分支（${result.mergedCommit.slice(0, 8)}）`,
      })
    } catch { /* ignore */ }
    sendJson(res, 200, { ...result, mode: 'merge' })
    return true
  }

  const bvMatch = /^\/tickets\/([^/]+)\/browser-verify$/.exec(route)
  if (bvMatch !== null && method === 'POST') {
    const id = decodeSegment(bvMatch[1] ?? '')
    if (id === undefined) { sendJson(res, 400, { error: 'invalid_path', message: '任务票编号不合法。' }); return true }
    if (host.ticket(id) === undefined) { sendJson(res, 404, { error: 'not_found', message: '找不到这张任务票。' }); return true }
    const ws = host.workspaceRoot(id)
    if (!ws) { sendJson(res, 404, { error: 'not_found', message: '找不到该工单的工作区。' }); return true }
    const parsed = BrowserVerifyPostSchema.safeParse(await parseJsonBody(req))
    if (!parsed.success) { invalid(res, issuesOf(parsed.error)); return true }
    const result = await runBrowserVerify({
      url: parsed.data.url,
      steps: parsed.data.steps,
      outputDir: join(ws, 'output', 'browser-verify'),
      ticketId: id,
      ...(parsed.data.criterionId ? { criterionId: parsed.data.criterionId } : {}),
      ...(parsed.data.artifactVersion ? { artifactVersion: parsed.data.artifactVersion } : {}),
      ...(parsed.data.preferPlaywright !== undefined ? { preferPlaywright: parsed.data.preferPlaywright } : {}),
      ...(goals ? { goals } : {}),
    })
    sendJson(res, 200, { ok: result.ok, result })
    return true
  }

  if (route.endsWith('/skill-draft') && await handleTicketSkillDraft(deps, { req, res, url, method, route })) return true

  const acceptMatch = /^\/tickets\/([^/]+)\/accept$/.exec(route)
  if (acceptMatch !== null && method === 'POST') {
    if (goals === undefined) throw new AdminError('not_found', '目标验收服务未启用。', 404)
    const id = decodeSegment(acceptMatch[1] ?? '')
    if (id === undefined) { sendJson(res, 400, { error: 'invalid_path', message: '任务票编号不合法。' }); return true }
    const ticket = host.ticket(id)
    if (ticket === undefined) { sendJson(res, 404, { error: 'not_found', message: '找不到这张任务票。' }); return true }
    const rawBody = await parseJsonBody(req)
    const parsed = AcceptTicketSchema.safeParse(rawBody === undefined ? {} : rawBody)
    if (!parsed.success) { invalid(res, issuesOf(parsed.error)); return true }

    const contract = contracts?.get('ticket', id)
    let met = false
    let goalView: unknown = null
    let summary = ''
    if (parsed.data.mode === 'manual') {
      if (!goals.acceptManually) throw new AdminError('not_found', '当前不支持一键人工验收。', 501)
      const resManual = await goals.acceptManually(id, {
        ...(parsed.data.note ? { note: parsed.data.note } : {}),
        ...(contract?.criteria ? { contractCriteria: contract.criteria } : {}),
      })
      if (!resManual.ok) { sendJson(res, 400, { error: 'accept_failed', message: resManual.message }); return true }
      met = true
      goalView = resManual.goal
      summary = resManual.summary
    } else {
      if (!goals.verifyByAi) throw new AdminError('not_found', '当前不支持 AI 自动验收。', 501)
      const lastReport = ticket.reports?.at(-1)?.summary
      const resAi = await goals.verifyByAi(id, {
        ...(parsed.data.criteria ? { criteria: parsed.data.criteria } : {}),
        ...(contract?.criteria ? { contractCriteria: contract.criteria } : {}),
        ...(ticket.prompt?.text || ticket.title ? { promptText: ticket.prompt?.text || ticket.title } : {}),
        ...(lastReport ? { reportSummary: lastReport } : {}),
      })
      if (!resAi.ok) { sendJson(res, 502, { error: 'ai_verify_failed', message: resAi.message }); return true }
      met = resAi.met
      goalView = resAi.goal
      summary = resAi.summary
    }

    let deliverables: { path: string; size?: number; kind?: string }[] = []
    try { deliverables = host.deliverables(id).map(d => ({ path: d.path, size: d.size, kind: d.kind })) } catch { /* mock host */ }
    const receipt = goals.buildReceipt(id, {
      deliverables,
      contractVersion: contract?.version ?? null,
      ...(contract?.criteria ? { contractCriteria: contract.criteria } : {}),
      needsPerson: Boolean(ticket.attention?.question),
      ...(ticket.attention?.question ? { question: ticket.attention.question } : {}),
      ended: ticket.status === 'ended',
      ...(ticket.outcome ? { outcome: ticket.outcome } : {}),
    })
    sendJson(res, 200, { ok: true, mode: parsed.data.mode, met, message: summary, goal: goalView, receipt })
    return true
  }

  const receiptMatch = /^\/tickets\/([^/]+)\/receipt$/.exec(route)
  if (receiptMatch !== null && method === 'GET') {
    const id = decodeSegment(receiptMatch[1] ?? '')
    if (id === undefined) { sendJson(res, 400, { error: 'invalid_path', message: '任务票编号不合法。' }); return true }
    const ticket = host.ticket(id)
    if (ticket === undefined) { sendJson(res, 404, { error: 'not_found', message: '找不到这张任务票。' }); return true }
    const contract = contracts?.get('ticket', id)
    const deliverables = host.deliverables(id).map(d => ({ path: d.path, size: d.size, kind: d.kind }))
    const receipt = goals?.buildReceipt(id, {
      deliverables,
      contractVersion: contract?.version ?? null,
      ...(contract?.criteria ? { contractCriteria: contract.criteria } : {}),
      needsPerson: Boolean(ticket.attention?.question),
      ...(ticket.attention?.question ? { question: ticket.attention.question } : {}),
      ended: ticket.status === 'ended',
      ...(ticket.outcome ? { outcome: ticket.outcome } : {}),
    }) ?? null
    sendJson(res, 200, { receipt, contract: contract ?? null })
    return true
  }

  const evMatch = /^\/tickets\/([^/]+)\/evidences$/.exec(route)
  if (evMatch !== null) {
    if (goals === undefined) throw new AdminError('not_found', '目标验收服务未启用。', 404)
    const id = decodeSegment(evMatch[1] ?? '')
    if (id === undefined) { sendJson(res, 400, { error: 'invalid_path', message: '任务票编号不合法。' }); return true }
    if (host.ticket(id) === undefined) { sendJson(res, 404, { error: 'not_found', message: '找不到这张任务票。' }); return true }
    if (method === 'GET') {
      sendJson(res, 200, { items: goals.listEvidences(id) })
      return true
    }
    if (method === 'POST') {
      const parsed = EvidenceInputSchema.safeParse(await parseJsonBody(req))
      if (!parsed.success) { invalid(res, issuesOf(parsed.error)); return true }
      const item = goals.recordEvidence(id, {
        kind: parsed.data.kind,
        ...(parsed.data.criterionId ? { criterionId: parsed.data.criterionId } : {}),
        runId: parsed.data.runId,
        artifactVersion: parsed.data.artifactVersion,
        passed: parsed.data.passed,
        summary: parsed.data.summary,
        ...(parsed.data.detail ? { detail: parsed.data.detail } : {}),
      })
      sendJson(res, 200, { ok: true, item })
      return true
    }
    sendJson(res, 404, { error: 'not_found', message: '没有这个接口。' })
    return true
  }

  const filesTreeMatch = /^\/tickets\/([^/]+)\/files\/tree$/.exec(route)
  if (filesTreeMatch !== null && method === 'GET') {
    const id = decodeSegment(filesTreeMatch[1] ?? '')
    if (id === undefined) { sendJson(res, 400, { error: 'invalid_path', message: '任务票编号不合法。' }); return true }
    if (host.ticket(id) === undefined) { sendJson(res, 404, { error: 'not_found', message: '找不到这张任务票。' }); return true }
    const scopeRaw = url.searchParams.get('scope') ?? 'project'
    const scopeParsed = FileScopeSchema.safeParse(scopeRaw)
    if (!scopeParsed.success) {
      sendJson(res, 400, { error: 'invalid', message: 'scope 只能是 project、workspace 或 output。' })
      return true
    }
    const target = resolveTicketBrowseTarget(host, id, scopeParsed.data)
    if (!target) { sendJson(res, 404, { error: 'not_found', message: '找不到该工单的文件目录。' }); return true }
    const showHidden = url.searchParams.get('showHidden') === '1' || url.searchParams.get('showHidden') === 'true'
    handleTicketFileTree(res, {
      root: target.root,
      rootLabel: target.rootLabel,
      scope: scopeParsed.data,
      availableScopes: target.availableScopes,
      requestedPath: url.searchParams.get('path') ?? '',
      showHidden,
    })
    return true
  }

  const filesContentMatch = /^\/tickets\/([^/]+)\/files\/content$/.exec(route)
  if (filesContentMatch !== null && (method === 'GET' || method === 'PUT')) {
    const id = decodeSegment(filesContentMatch[1] ?? '')
    if (id === undefined) { sendJson(res, 400, { error: 'invalid_path', message: '任务票编号不合法。' }); return true }
    if (host.ticket(id) === undefined) { sendJson(res, 404, { error: 'not_found', message: '找不到这张任务票。' }); return true }
    if (method === 'GET') {
      const scopeRaw = url.searchParams.get('scope') ?? 'project'
      const scopeParsed = FileScopeSchema.safeParse(scopeRaw)
      if (!scopeParsed.success) {
        sendJson(res, 400, { error: 'invalid', message: 'scope 只能是 project、workspace 或 output。' })
        return true
      }
      const target = resolveTicketBrowseTarget(host, id, scopeParsed.data)
      if (!target) { sendJson(res, 404, { error: 'not_found', message: '找不到该工单的文件目录。' }); return true }
      handleTicketFileContent(res, {
        ticketId: id,
        root: target.root,
        scope: scopeParsed.data,
        requestedPath: url.searchParams.get('path') ?? '',
        raw: url.searchParams.get('raw') === '1',
        download: url.searchParams.get('download') === '1',
      })
      return true
    }
    const parsed = FileSaveSchema.safeParse(await parseJsonBody(req))
    if (!parsed.success) { invalid(res, issuesOf(parsed.error)); return true }
    const target = resolveTicketBrowseTarget(host, id, parsed.data.scope)
    if (!target) { sendJson(res, 404, { error: 'not_found', message: '找不到该工单的文件目录。' }); return true }
    handleTicketFileSave(res, {
      root: target.root,
      requestedPath: parsed.data.path,
      content: parsed.data.content,
      ...(parsed.data.expectedMtime !== undefined ? { expectedMtime: parsed.data.expectedMtime } : {}),
    })
    return true
  }

  const actionMatch = /^\/tickets\/([^/]+)\/(stop|retry|note|reply|files|secrets|deliverables|archive)$/.exec(route)
  const ticketMatch = /^\/tickets\/([^/]+)$/.exec(route)
  if (ticketMatch !== null && method === 'GET') {
    const id = decodeSegment(ticketMatch[1] ?? '')
    if (id === undefined) { sendJson(res, 400, { error: 'invalid_path', message: '任务票编号不合法。' }); return true }
    const ticket = host.ticket(id)
    if (ticket === undefined) { sendJson(res, 404, { error: 'not_found', message: '找不到这张任务票。' }); return true }
    const totals = ledger.ticketTotals(id)
    const label = ticket.project?.preparing
      ? { label: '正在准备项目文件', hint: '正在把项目复制到这个任务的工作区，第一次会久一点。' }
      : ticketStatusLabel(ticket)
    const council = councils?.forTicket(id)
    const contract = contracts?.get('ticket', id)
    let receipt
    if (goals) {
      let deliverables: { path: string; size?: number; kind?: string }[] = []
      try { deliverables = host.deliverables(id).map(d => ({ path: d.path, size: d.size, kind: d.kind })) } catch { /* mock host */ }
      receipt = goals.buildReceipt(id, {
        deliverables,
        contractVersion: contract?.version ?? null,
        ...(contract?.criteria ? { contractCriteria: contract.criteria } : {}),
        needsPerson: Boolean(ticket.attention?.question),
        ...(ticket.attention?.question ? { question: ticket.attention.question } : {}),
        ended: ticket.status === 'ended',
        ...(ticket.outcome ? { outcome: ticket.outcome } : {}),
      })
    }
    sendJson(res, 200, {
      ...ticket,
      ...(council === undefined ? {} : { council }),
      ...(contract === undefined ? {} : { contract }),
      ...(receipt === undefined ? {} : { receipt }),
      secrets: host.ticketSecrets(id),
      previews: host.ticketPreviews(id),
      links: host.ticketLinks(id),
      stageLabel: label.label,
      stageHint: label.hint,
      usage: { totalUsd: totals.usd, calls: totals.calls, hit: totals.hit, miss: totals.miss, out: totals.out, hitRate: totals.hitRate },
      calls: ledger.calls({ ticketId: id, limit: 50 }),
      byAgent: ledger.ticketByAgent(id),
      ...(goals ? { goal: goals.view(id) } : {}),
      events: events.list({ ticketId: id, limit: 100 }),
    })
    return true
  }
  if (ticketMatch !== null && method === 'DELETE') {
    const id = decodeSegment(ticketMatch[1] ?? '')
    if (id === undefined) { sendJson(res, 400, { error: 'invalid_path', message: '任务票编号不合法。' }); return true }
    const parsed = DeleteTicketSchema.safeParse(await parseJsonBody(req))
    if (!parsed.success) { invalid(res, issuesOf(parsed.error)); return true }
    sendJson(res, 200, host.deleteTicket(id, {
      deleteWorkspace: parsed.data.deleteWorkspace ?? true,
      force: parsed.data.force ?? false,
    }))
    return true
  }
  if (actionMatch !== null) {
    const id = decodeSegment(actionMatch[1] ?? '')
    const action = actionMatch[2]
    if (id === undefined) { sendJson(res, 400, { error: 'invalid_path', message: '任务票编号不合法。' }); return true }
    // Project-record links pin the current binding at both list and download time.
    // Neither an old record nor its previously listed filename authorizes a new download.
    if ((action === 'deliverables' || action === 'files') && method === 'GET' && url.searchParams.has('projectId')) {
      const params = url.searchParams
      const projectId = params.get('projectId') ?? ''
      const matches = () => projects?.ticketProject(id)?.id === projectId
      const unavailable = () => {
        sendJson(res, 404, { error: 'not_found', message: '找不到这条记录的交付文件，请刷新后重试。' })
        return true
      }
      if (params.getAll('projectId').length !== 1 || !/^p_[A-Za-z0-9]{1,32}$/.test(projectId)
        || !matches() || !host.ticket(id)) return unavailable()
      const items = host.deliverables(id)
      if (!matches()) return unavailable()
      if (action === 'deliverables') {
        sendJson(res, 200, { projectId, ticketId: id, items })
        return true
      }
      const path = params.get('path')
      if (!path || params.getAll('path').length !== 1 || params.get('download') !== '1'
        || !items.some(item => item.path === path)) return unavailable()
      handleFiles(res, id, path, false, true)
      return true
    }
    if (action === 'files' && method === 'GET') {
      handleFiles(res, id, url.searchParams.get('path') ?? '', url.searchParams.get('raw') === '1', url.searchParams.get('download') === '1')
      return true
    }
    if (action === 'deliverables' && method === 'GET') {
      if (host.ticket(id) === undefined) { sendJson(res, 404, { error: 'not_found', message: '找不到这张任务票。' }); return true }
      sendJson(res, 200, { items: host.deliverables(id) })
      return true
    }
    if (action === 'archive' && method === 'GET') {
      const which = url.searchParams.get('path') ?? ''
      if (!ArchiveQuerySchema.safeParse(which).success) {
        sendJson(res, 400, { error: 'invalid_path', message: 'path 只能是 project 或 output。' })
        return true
      }
      const workspace = host.workspaceRoot(id)
      if (workspace === undefined) { sendJson(res, 404, { error: 'not_found', message: '找不到这张任务票。' }); return true }
      const directory = join(workspace, which)
      let info
      try { info = lstatSync(directory) } catch {
        sendJson(res, 404, { error: 'not_found', message: which === 'project' ? '这张票没有项目目录。' : '这张票没有产出目录。' })
        return true
      }
      if (!info.isDirectory() || info.isSymbolicLink()) { sendJson(res, 404, { error: 'not_found', message: '这个目录不存在。' }); return true }
      let realDirectory: string
      let realWorkspace: string
      try { realDirectory = realpathSync(directory); realWorkspace = realpathSync(workspace) }
      catch { sendJson(res, 404, { error: 'not_found', message: '这个目录不存在。' }); return true }
      if (!isInside(realWorkspace, realDirectory)) { sendJson(res, 403, { error: 'forbidden', message: '这个目录超出了任务的工作区。' }); return true }
      serveTarArchive(res, realDirectory, `${id}-${which}.tar.gz`)
      return true
    }
    if (action === 'secrets' && method === 'PUT') {
      const parsed = TicketSecretsSchema.safeParse(await parseJsonBody(req))
      if (!parsed.success) { invalid(res, issuesOf(parsed.error)); return true }
      sendJson(res, 200, host.setTicketSecrets(id, parsed.data.names))
      return true
    }
    if (action === 'stop' && method === 'POST') {
      const parsed = StopSchema.safeParse(await parseJsonBody(req))
      if (!parsed.success) { invalid(res, issuesOf(parsed.error)); return true }
      host.stopTicket(id, parsed.data.reason === undefined || parsed.data.reason === '' ? undefined : parsed.data.reason)
      sendJson(res, 200, { ok: true })
      return true
    }
    if (action === 'retry' && method === 'POST') { host.retryTicket(id); sendJson(res, 200, { ok: true }); return true }
    if (action === 'note' && method === 'POST') {
      const parsed = TextSchema.safeParse(await parseJsonBody(req))
      if (!parsed.success) { invalid(res, issuesOf(parsed.error)); return true }
      host.noteTicket(id, parsed.data.text)
      sendJson(res, 200, { ok: true })
      return true
    }
    if (action === 'reply' && method === 'POST') {
      const parsed = ReplySchema.safeParse(await parseJsonBody(req))
      if (!parsed.success) { invalid(res, issuesOf(parsed.error)); return true }
      const cleanModel = parsed.data.model?.trim() || undefined
      if (parsed.data.permissionMode !== undefined) {
        host.replyTicket(id, parsed.data.text, cleanModel, parsed.data.thinkingLevel, parsed.data.permissionMode)
      } else if (parsed.data.thinkingLevel !== undefined) {
        host.replyTicket(id, parsed.data.text, cleanModel, parsed.data.thinkingLevel)
      } else if (cleanModel) {
        host.replyTicket(id, parsed.data.text, cleanModel)
      } else {
        host.replyTicket(id, parsed.data.text)
      }
      sendJson(res, 200, { ok: true })
      return true
    }
    sendJson(res, 404, { error: 'not_found', message: '没有这个接口。' })
    return true
  }

  // Decisions.
  if (route === '/decisions' && method === 'GET') {
    const limit = clampInt(url.searchParams.get('limit'), 50, 1, 200)
    const offset = clampInt(url.searchParams.get('offset'), 0, 0, 1_000_000)
    const kindValue = url.searchParams.get('kind') ?? ''
    const kinds = ['accept', 'ignore', 'stop', 'unavailable', 'reopen']
    if (kindValue !== '' && !kinds.includes(kindValue)) {
      sendJson(res, 400, { error: 'invalid', message: 'kind 只能是 accept、ignore、stop、unavailable 或 reopen。' })
      return true
    }
    const items = host.decisions(limit, offset, kindValue === '' ? undefined : kindValue).map(decision => {
      const { texts, unknown } = reasonLabels(decision.reasons)
      return {
        id: decision.id,
        at: decision.at,
        kind: decision.kind,
        kindLabel: decisionKindLabel(decision.kind),
        threadKey: decision.threadKey,
        ...(decision.ticketId === undefined ? {} : { ticketId: decision.ticketId }),
        triggerText: decision.triggerText,
        reasonText: texts,
        strength: decision.strength,
        ...(unknown.length === 0 ? {} : { data: { reasons: unknown } }),
      }
    })
    sendJson(res, 200, { items })
    return true
  }

  // Usage.
  if (route === '/usage' && method === 'GET') {
    const rangeValue = url.searchParams.get('range') ?? 'today'
    if (rangeValue !== 'today' && rangeValue !== '7d' && rangeValue !== '30d') {
      sendJson(res, 400, { error: 'invalid', message: 'range 只能是 today、7d 或 30d。' })
      return true
    }
    const range = rangeValue as UsageRange
    const summary = ledger.summary(range)
    const titles = host.ticketTitles(summary.topTickets.map(ticket => ticket.ticketId))
    const budget = deps.store.getPublic().budget
    sendJson(res, 200, {
      totals: summary.totals,
      budget,
      byDay: summary.byDay,
      byModel: summary.byModel,
      byProvider: ledger.breakdownByProvider(range),
      bySource: ledger.breakdownBySource(range),
      byBillingMode: ledger.breakdownByBillingMode(range),
      topTickets: summary.topTickets.map(ticket => ({
        ticketId: ticket.ticketId,
        title: titles[ticket.ticketId] ?? '',
        usd: ticket.usd,
        calls: ticket.calls,
      })),
    })
    return true
  }
  if (route === '/usage/export' && method === 'GET') {
    const rangeValue = url.searchParams.get('range') ?? '7d'
    if (rangeValue !== 'today' && rangeValue !== '7d' && rangeValue !== '30d') {
      sendJson(res, 400, { error: 'invalid', message: 'range 只能是 today、7d 或 30d。' })
      return true
    }
    const calls = ledger.callsInRange(rangeValue as UsageRange, 10_000)
    const csvCell = (val: string | number): string => {
      const s = String(val ?? '')
      if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`
      return s
    }
    const lines = [
      'id,at,ticket_id,agent,provider,model,status,prompt_hit,prompt_miss,completion,cost_usd,latency_ms',
      ...calls.map(c => [
        c.id,
        c.at,
        c.ticketId,
        c.agent ?? '',
        c.provider ?? '',
        c.model,
        c.status,
        c.promptHit,
        c.promptMiss,
        c.completion,
        c.costUsd.toFixed(6),
        c.latencyMs,
      ].map(csvCell).join(',')),
    ]
    const payload = `﻿${lines.join('\r\n')}\r\n`
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename="superagent-usage-${rangeValue}.csv"`,
      'content-length': String(Buffer.byteLength(payload)),
    })
    res.end(payload)
    return true
  }
  if (route === '/usage/calls' && method === 'GET') {
    const ticketId = url.searchParams.get('ticketId') ?? undefined
    const model = url.searchParams.get('model') ?? undefined
    const limit = clampInt(url.searchParams.get('limit'), 100, 1, 500)
    const before = optionalCursor(url.searchParams.get('before'))
    sendJson(res, 200, {
      items: ledger.calls({
        ...(ticketId === undefined || ticketId === '' ? {} : { ticketId }),
        ...(model === undefined || model === '' ? {} : { model }),
        limit,
        ...(before === undefined ? {} : { before }),
      }),
    })
    return true
  }

  // Local-only issue register. Do not echo unknown body fields or forward feedback to the event stream.
  if (route === '/events/issues' && method === 'GET') {
    const filter = url.searchParams.get('status') ?? 'all'
    if (filter !== 'all' && filter !== 'open' && filter !== 'resolved') {
      sendJson(res, 400, { error: 'invalid', message: '问题状态无效。' })
      return true
    }
    const limit = clampInt(url.searchParams.get('limit'), 100, 1, 500)
    const offset = clampInt(url.searchParams.get('offset'), 0, 0, Number.MAX_SAFE_INTEGER)
    const resolved = filter === 'all' ? undefined : filter === 'resolved'
    sendJson(res, 200, {
      items: events.issues.list({ limit, offset, resolved }),
      open: events.issues.count(false),
      resolved: events.issues.count(true),
    }, { 'cache-control': 'no-store' })
    return true
  }
  if (route === '/events/issues' && method === 'POST') {
    const parsed = z.object({ description: z.string() }).strict().safeParse(await parseJsonBody(req, 4096))
    try {
      if (!parsed.success) throw new SystemIssueInputError()
      const description = validateSystemIssueDescription(parsed.data.description)
      if (redact && redact(description) !== description) throw new SystemIssueInputError()
      sendJson(res, 200, { item: events.issues.report(description) })
    } catch (error) {
      if (!(error instanceof SystemIssueInputError)) throw error
      sendJson(res, 400, { error: 'invalid', message: error.message })
    }
    return true
  }
  const issueMatch = /^\/events\/issues\/([1-9]\d*)$/.exec(route)
  if (issueMatch && method === 'PUT') {
    const id = Number(issueMatch[1])
    const parsed = z.object({ resolved: z.boolean(), expectedCount: z.number().int().positive() }).strict()
      .safeParse(await parseJsonBody(req, 4096))
    if (!Number.isSafeInteger(id) || !parsed.success) {
      sendJson(res, 400, { error: 'invalid', message: '请提供有效的问题编号、状态和当前次数。' })
      return true
    }
    const item = events.issues.setResolved(id, parsed.data.resolved, parsed.data.expectedCount)
    if (!item) sendJson(res, 409, { error: 'changed', message: '问题已变化，请刷新后再次确认。' })
    else sendJson(res, 200, { item })
    return true
  }

  // Read-only approval history, never an actionable queue.
  if (route === '/events/approvals' && method === 'GET') {
    const limit = clampInt(url.searchParams.get('limit'), 100, 1, 100)
    const before = optionalCursor(url.searchParams.get('before'))
    sendJson(res, 200, events.approvals({ limit, before }), { 'cache-control': 'no-store' })
    return true
  }

  // Events.
  if (route === '/events' && method === 'GET') {
    const ticketId = url.searchParams.get('ticketId') ?? undefined
    const level = url.searchParams.get('level') ?? undefined
    if (level !== undefined && level !== 'info' && level !== 'warn' && level !== 'error') {
      sendJson(res, 400, { error: 'invalid', message: 'level 只能是 info、warn 或 error。' })
      return true
    }
    const limit = clampInt(url.searchParams.get('limit'), 100, 1, 500)
    const before = optionalCursor(url.searchParams.get('before'))
    sendJson(res, 200, {
      items: events.list({
        ...(ticketId === undefined || ticketId === '' ? {} : { ticketId }),
        ...(level === undefined ? {} : { level: level as EventLevel }),
        limit,
        ...(before === undefined ? {} : { before }),
      }),
    })
    return true
  }

  return false
}
