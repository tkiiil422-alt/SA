/**
 * 研发工厂子系统插件（Engineering Factory Plugin）。
 *
 * 通过 `SubsystemPlugin` 协议统一装配 V2.1 能力（停用后工具、路由与提示词同步退出）：
 * - Worker MCP 工具：`sa_browser_verify`（运行端到端浏览器/表单断言，记录截图/trace 并喂给 GoalService）
 * - HTTP API：`/api/runners`（列出可用执行器与已登记脚本）、`/api/runners/run`（运行注册脚本或 CLI 适配器）
 * - Director 工具：`ticket_diff`、`ticket_review`、`ticket_merge`、`browser_verify`、`runners_list`、`runner_script_run`
 */
import { createHash, randomBytes } from 'node:crypto'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, resolve, sep } from 'node:path'
import { z } from 'zod'
import type { SubsystemPlugin } from '../plugins/types.ts'
import type { ProjectService } from '../projects/service.ts'
import type { GoalService } from '../goal/service.ts'
import type { AdminHost } from '../admin/host.ts'
import type { RunnerDescriptor, RunnerModelOption, RunnerPermissionMode, ThinkingLevel } from '../shared/api-types.ts'
import { AI_TOOL_COMPAT_PROFILES } from '../executor/cli-compat.ts'
import type { RegisteredScriptRunner, RunnerRegistry, RunnerExecutionResult } from '../executor/runner.ts'
import { runBrowserVerify } from './browser.ts'
import { issuesOf } from '../admin/http.ts'

export interface EngineeringFactoryPluginDeps {
  runners: RunnerRegistry
  scriptRunner: RegisteredScriptRunner
  workspaceRoot: string
  getProjects: () => ProjectService | undefined
  getGoals: () => (Pick<GoalService, 'recordEvidence' | 'view'> & Partial<Pick<GoalService, 'evidenceAttempt'>>) | undefined
  getAdminHost: () => AdminHost | undefined
  createTicketPr?: (ticketId: string, input: { repo: string; head: string; base?: string; title: string; body: string }) => Promise<{ ok: true; url: string; number: number } | { ok: false; message: string }>
}

const BrowserStepSchema = z.object({
  action: z.enum(['goto', 'fill', 'click', 'submit', 'reload', 'wait', 'assertText', 'assertNotText', 'assertVisible', 'assertValue', 'assertStatus']),
  url: z.string().max(1000).optional(),
  selector: z.string().max(300).optional(),
  name: z.string().max(200).optional(),
  value: z.string().max(4000).optional(),
  text: z.string().max(1000).optional(),
  status: z.number().int().min(100).max(599).optional(),
  ms: z.number().int().min(10).max(10_000).optional(),
}).strict()

const SAFE_TICKET_ID_RE = /^[A-Za-z0-9_-]{1,64}$/

/** 校验任务 ID 与工作区路径严格处于 `workspaceRoot` 之下，杜绝路径穿越。 */
export function resolveTicketWorkspace(workspaceRoot: string, ticketId?: string): string {
  const base = resolve(workspaceRoot)
  if (!ticketId) return base
  if (!SAFE_TICKET_ID_RE.test(ticketId)) {
    throw new Error(`任务编号不合法：${ticketId}`)
  }
  const target = resolve(base, ticketId)
  const b = process.platform === 'win32' ? base.toLowerCase() : base
  const t = process.platform === 'win32' ? target.toLowerCase() : target
  if (t !== b && !t.startsWith(b + sep) && !isAbsolute(target)) {
    throw new Error('任务工作区路径越界')
  }
  if (t !== b && !t.startsWith(b + sep)) {
    throw new Error('任务工作区路径越界')
  }
  return target
}

/** 只读本次已登记核验脚本列出的结果，不扫描整个工作区，拒绝越界、缺失或过大的文件。 */
function snapshotFiles(root: string, names: readonly string[]): string | undefined {
  if (!names.length || names.length > 8) return undefined
  try {
    const base = realpathSync(root)
    const hash = createHash('sha256')
    let bytes = 0
    for (const name of names) {
      if (!name || isAbsolute(name) || name.split(/[\\/]/).includes('..')) return undefined
      const file = realpathSync(resolve(base, name))
      if (!file.startsWith(base + sep)) return undefined
      const st = statSync(file)
      bytes += st.size
      if (!st.isFile() || !st.size || bytes > 8 * 1024 * 1024) return undefined
      hash.update(JSON.stringify([name, st.size])).update(readFileSync(file))
    }
    return 'sha256:' + hash.digest('hex')
  } catch { return undefined }
}

function recordRun(goals: ReturnType<EngineeringFactoryPluginDeps['getGoals']>, ticketId: string, runId: string,
  attemptId: string, cwd: string, result: RunnerExecutionResult, criterionId?: string, scriptId?: string, inputFile?: string,
) {
  if (!goals) return
  const names = [...(inputFile ? [inputFile] : []), ...result.artifacts.map(p => join('output', 'scripts', runId, p))]
  const recheck = () => snapshotFiles(cwd, names)
  const verifiedScript = scriptId === 'sales-report-check' && !!criterionId && !!inputFile
    && result.artifacts.includes('sales-summary.json') && result.artifacts.length >= 2 && !!result.data
  const artifactDigest = verifiedScript ? recheck() : undefined
  const passed = result.ok && result.exitCode === 0 && !result.timedOut && !result.cancelled
  goals.recordEvidence(ticketId, {
    kind: scriptId ? 'data' : 'command', runId,
    ...(criterionId ? { criterionId } : {}),
    artifactVersion: artifactDigest ?? 'unverified',
    passed,
    summary: `[${result.runnerId}${scriptId ? ':' + scriptId : ''}${artifactDigest ? '' : '·仅执行记录'}] ${(result.stdout || result.stderr || (passed ? '运行结束' : '执行失败')).slice(0, 300)}`,
  }, artifactDigest ? { source: 'verifier', attemptId, artifactDigest, recheck } : { source: 'runner', attemptId })
}

const RunnerRunSchema = z.object({
  runnerId: z.string().trim().min(1).max(60).default('script'),
  ticketId: z.string().trim().regex(SAFE_TICKET_ID_RE, '任务编号不合法').optional(),
  scriptId: z.string().trim().max(80).optional(),
  scriptParams: z.record(z.string(), z.unknown()).optional(),
  prompt: z.string().max(20_000).optional(),
  thinkingLevel: z.enum(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']).optional(),
  permissionMode: z.enum(['plan', 'manual', 'acceptEdits', 'auto', 'bypassPermissions', 'dontAsk']).optional(),
  timeoutMs: z.number().int().refine(v => v === 0 || (v >= 500 && v <= 86_400_000), 'timeoutMs 需为 0（不限）或 500..86400000 毫秒').optional(),
  idleTimeoutMs: z.number().int().refine(v => v === 0 || (v >= 500 && v <= 86_400_000), 'idleTimeoutMs 需为 0（关闭）或 500..86400000 毫秒').optional(),
  criterionId: z.string().trim().max(40).optional(),
  recoveryId: z.string().trim().max(80).optional(),
}).strict()

const RUNNER_DEFAULTS: Record<string, Partial<RunnerDescriptor>> = {
  pi: {
    description: '默认多轮隔离容器执行器（支持网关模型切换、思考深度调节与自定义项目挂载）',
    supportsThinking: true,
    thinkingLevels: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
    supportsCustomDir: true,
    supportedPermissionModes: ['plan', 'manual', 'acceptEdits', 'auto', 'bypassPermissions'] as RunnerPermissionMode[],
    defaultPermissionMode: 'acceptEdits' as RunnerPermissionMode,
    compat: AI_TOOL_COMPAT_PROFILES.pi,
    recommendedModels: [] as RunnerModelOption[],
  },
  'claude-code': {
    description: 'Anthropic Claude Code 宿主机 CLI 执行器',
    supportsThinking: true,
    thinkingLevels: ['off', 'low', 'medium', 'high', 'xhigh', 'max'],
    supportsCustomDir: true,
    supportedPermissionModes: ['plan', 'manual', 'acceptEdits', 'auto', 'dontAsk', 'bypassPermissions'] as RunnerPermissionMode[],
    defaultPermissionMode: 'acceptEdits' as RunnerPermissionMode,
    compat: AI_TOOL_COMPAT_PROFILES['claude-code'],
    recommendedModels: [
      { id: 'sonnet', label: 'Sonnet（默认均衡）', alias: 'sonnet', supportsThinking: true, defaultThinking: 'medium' },
      { id: 'opus', label: 'Opus（深度推理）', alias: 'opus', supportsThinking: true, defaultThinking: 'high' },
      { id: 'haiku', label: 'Haiku（极速轻量）', alias: 'haiku', supportsThinking: false },
      { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6', supportsThinking: true, defaultThinking: 'medium' },
      { id: 'claude-opus-4-6', label: 'Claude Opus 4.6', supportsThinking: true, defaultThinking: 'high' },
    ],
  },
  codex: {
    description: 'OpenAI Codex 宿主机 CLI 执行器',
    supportsThinking: true,
    thinkingLevels: ['minimal', 'low', 'medium', 'high', 'xhigh'],
    supportsCustomDir: true,
    supportedPermissionModes: ['plan', 'manual', 'acceptEdits', 'auto', 'bypassPermissions'] as RunnerPermissionMode[],
    defaultPermissionMode: 'acceptEdits' as RunnerPermissionMode,
    compat: AI_TOOL_COMPAT_PROFILES.codex,
    recommendedModels: [
      { id: 'gpt-5.4', label: 'GPT-5.4', supportsThinking: true, defaultThinking: 'medium' },
      { id: 'gpt-5.3-codex', label: 'GPT-5.3 Codex', supportsThinking: true, defaultThinking: 'high' },
      { id: 'o3', label: 'o3（深度推理）', supportsThinking: true, defaultThinking: 'high' },
      { id: 'o4-mini', label: 'o4-mini（高性价比）', supportsThinking: true, defaultThinking: 'medium' },
    ],
  },
  opencode: {
    description: 'OpenCode 多模型宿主机 CLI 执行器',
    supportsThinking: true,
    thinkingLevels: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
    supportsCustomDir: true,
    supportedPermissionModes: ['plan', 'manual', 'acceptEdits', 'auto', 'dontAsk', 'bypassPermissions'] as RunnerPermissionMode[],
    defaultPermissionMode: 'acceptEdits' as RunnerPermissionMode,
    compat: AI_TOOL_COMPAT_PROFILES.opencode,
    recommendedModels: [] as RunnerModelOption[],
  },
  agy: {
    description: 'Google Antigravity (AGY) 宿主机 CLI 执行器',
    supportsThinking: true,
    thinkingLevels: ['off', 'low', 'medium', 'high', 'xhigh', 'max'],
    supportsCustomDir: true,
    supportedPermissionModes: ['plan', 'manual', 'acceptEdits', 'auto', 'bypassPermissions'] as RunnerPermissionMode[],
    defaultPermissionMode: 'acceptEdits' as RunnerPermissionMode,
    compat: AI_TOOL_COMPAT_PROFILES.agy,
    recommendedModels: [
      { id: 'gemini-3.6-flash', label: 'Gemini 3.6 Flash（极速默认）', supportsThinking: true, defaultThinking: 'medium' },
      { id: 'gemini-3.5-pro', label: 'Gemini 3.5 Pro（深度推理）', supportsThinking: true, defaultThinking: 'high' },
      { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6（AGY 托管）', supportsThinking: true, defaultThinking: 'medium' },
      { id: 'claude-opus-4-6', label: 'Claude Opus 4.6（AGY 托管）', supportsThinking: true, defaultThinking: 'high' },
    ],
  },
  script: {
    description: '确定性零 Token 注册脚本执行器',
    supportsThinking: false,
    thinkingLevels: [] as ThinkingLevel[],
    supportsCustomDir: true,
    recommendedModels: [] as RunnerModelOption[],
  },
}

function enrichRunnerList(list: RunnerDescriptor[]): RunnerDescriptor[] {
  return list.map(item => {
    const fallback = RUNNER_DEFAULTS[item.id]
    if (!fallback) return item
    return {
      ...fallback,
      ...item,
      thinkingLevels: item.thinkingLevels ?? fallback.thinkingLevels,
      recommendedModels: item.recommendedModels ?? fallback.recommendedModels,
    }
  })
}

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')

export function createEngineeringFactoryPlugin(deps: EngineeringFactoryPluginDeps): SubsystemPlugin {
  return {
    id: 'engineering-factory',
    name: '研发工厂（并发分支审查 · 浏览器自检 · 多执行器）',
    description: '提供 Git Worktree Diff/批注/返工/合并、browser_verify 端到端断言与多执行器（Pi / 注册脚本 / Claude Code / Codex / OpenCode / AGY）',
    version: '2.1.0',
    routesPrefix: '/runners',

    handleRoute: async ctx => {
      const { req, res, method, route, sendJson, parseJsonBody, invalid } = ctx
      if (!route.startsWith('/runners')) return false

      if (route === '/runners' && method === 'GET') {
        sendJson(res, 200, {
          items: enrichRunnerList(deps.runners.list()),
          scripts: deps.scriptRunner.listScripts(),
        })
        return true
      }

      if (route === '/runners/run' && method === 'POST') {
        const parsed = RunnerRunSchema.safeParse(await parseJsonBody(req))
        if (!parsed.success) { invalid(res, issuesOf(parsed.error)); return true }
        const runner = deps.runners.get(parsed.data.runnerId)
        if (!runner) {
          sendJson(res, 404, { error: 'not_found', message: `找不到执行器 ${parsed.data.runnerId}` })
          return true
        }
        if (!runner.runOnce) {
          sendJson(res, 400, { error: 'unsupported', message: `执行器 ${runner.id} 仅支持常驻工单模式，不支持一次性调用` })
          return true
        }
        let cwd: string
        try {
          cwd = resolveTicketWorkspace(deps.workspaceRoot, parsed.data.ticketId)
        } catch (err) {
          sendJson(res, 400, { error: 'invalid', message: err instanceof Error ? err.message : String(err) })
          return true
        }
        const goals = deps.getGoals()
        const attemptId = parsed.data.ticketId ? goals?.evidenceAttempt?.(parsed.data.ticketId) : undefined
        const runId = `run_${randomBytes(10).toString('hex')}`
        const result = await runner.runOnce({
          id: runId,
          cwd,
          ...(parsed.data.scriptId ? { scriptId: parsed.data.scriptId } : {}),
          ...(parsed.data.scriptParams ? { scriptParams: parsed.data.scriptParams } : {}),
          ...(parsed.data.prompt ? { prompt: parsed.data.prompt } : {}),
          ...(parsed.data.thinkingLevel ? { thinkingLevel: parsed.data.thinkingLevel } : {}),
          ...(parsed.data.permissionMode ? { permissionMode: parsed.data.permissionMode } : {}),
          ...(parsed.data.timeoutMs !== undefined ? { timeoutMs: parsed.data.timeoutMs } : {}),
          ...(parsed.data.idleTimeoutMs !== undefined ? { idleTimeoutMs: parsed.data.idleTimeoutMs } : {}),
          ...(parsed.data.recoveryId ? { recoveryId: parsed.data.recoveryId } : {}),
        })
        if (parsed.data.ticketId) {
          recordRun(goals, parsed.data.ticketId, runId, attemptId ?? '', cwd, result, parsed.data.criterionId,
            runner === deps.scriptRunner ? parsed.data.scriptId : undefined, str(parsed.data.scriptParams?.inputFile))
        }
        sendJson(res, 200, { ok: result.ok, result })
        return true
      }

      return false
    },

    directorQueries: {
      runners_list: () => ({
        items: enrichRunnerList(deps.runners.list()),
        scripts: deps.scriptRunner.listScripts(),
      }),
      ticket_diff: async args => {
        const ticketId = str(args.ticketId) || str(args.id)
        if (!ticketId) return { ok: false, error: '请提供 ticketId' }
        const projects = deps.getProjects()
        if (!projects) return { ok: false, error: '项目服务未启用' }
        const diff = await projects.ticketDiff(ticketId)
        return { ok: true, ...diff }
      },
    },

    directorActions: {
      ticket_review: async args => {
        const ticketId = str(args.ticketId) || str(args.id)
        const action = str(args.action) || 'comment'
        if (!ticketId) throw new Error('ticket_review 需要 ticketId')
        const projects = deps.getProjects()
        const host = deps.getAdminHost()
        if (!projects) throw new Error('项目服务未启用')

        if (action === 'approve') {
          const state = await projects.approveReview(ticketId, str(args.note))
          return { ok: true, state }
        }
        if (action === 'rework') {
          if (str(args.file) && str(args.comment)) {
            await projects.addReviewComment(ticketId, {
              file: str(args.file),
              line: Number(args.line) || 1,
              comment: str(args.comment),
            })
          }
          const rw = await projects.requestRework(ticketId, str(args.note))
          if (host) host.replyTicket(ticketId, rw.prompt)
          return { ok: true, ...rw }
        }
        const item = await projects.addReviewComment(ticketId, {
          file: str(args.file),
          line: Number(args.line) || 1,
          comment: str(args.comment),
        })
        return { ok: true, item }
      },

      ticket_merge: async args => {
        const ticketId = str(args.ticketId) || str(args.id)
        if (!ticketId) throw new Error('ticket_merge 需要 ticketId')
        const projects = deps.getProjects()
        const host = deps.getAdminHost()
        if (!projects) throw new Error('项目服务未启用')

        const mode = str(args.mode) === 'pr' ? 'pr' : 'merge'
        if (mode === 'pr') {
          if (!deps.createTicketPr) throw new Error('未配置 GitHub PR 创建能力')
          const committed = await projects.commitTicketBranch(ticketId, str(args.commitMessage) || undefined)
          if (!committed.ok) return committed
          const repo = str(args.repo)
          if (!repo) throw new Error('创建 PR 模式必须提供 repo（例如 owner/name）')
          return deps.createTicketPr(ticketId, {
            repo,
            head: committed.branch,
            ...(str(args.base) ? { base: str(args.base) } : {}),
            title: str(args.title) || `feat: ticket ${ticketId}`,
            body: str(args.body) || `来自工单 ${ticketId}（commit ${committed.headSha.slice(0, 10)}）`,
          })
        }
        const isOpen = (id: string): boolean => host?.ticket(id)?.status === 'open'
        return projects.mergeTicketWorktree(ticketId, isOpen, { force: Boolean(args.force) })
      },

      browser_verify: async args => {
        const url = str(args.url)
        if (!/^https?:\/\/\S+$/i.test(url)) throw new Error('browser_verify 需要合法的 http/https url')
        const ticketId = str(args.ticketId) || undefined
        const outputDir = ticketId
          ? join(resolveTicketWorkspace(deps.workspaceRoot, ticketId), 'output', 'browser-verify')
          : join(resolveTicketWorkspace(deps.workspaceRoot), '_browser-verify')
        const steps = Array.isArray(args.steps)
          ? z.array(BrowserStepSchema).parse(args.steps)
          : []
        const res = await runBrowserVerify({
          url,
          steps,
          outputDir,
          ...(ticketId ? { ticketId } : {}),
          ...(str(args.criterionId) ? { criterionId: str(args.criterionId) } : {}),
          ...(str(args.artifactVersion) ? { artifactVersion: str(args.artifactVersion) } : {}),
          ...(deps.getGoals() ? { goals: deps.getGoals()! } : {}),
        })
        return { ok: res.ok, result: res }
      },

      runner_script_run: async args => {
        const scriptId = str(args.scriptId)
        if (!scriptId) throw new Error('runner_script_run 需要已登记的 scriptId')
        const ticketId = str(args.ticketId) || undefined
        const cwd = resolveTicketWorkspace(deps.workspaceRoot, ticketId)
        const goals = deps.getGoals()
        const attemptId = ticketId ? goals?.evidenceAttempt?.(ticketId) : undefined
        const runId = `scr_${randomBytes(10).toString('hex')}`
        const result = await deps.scriptRunner.runOnce({
          id: runId,
          cwd,
          scriptId,
          scriptParams: (typeof args.scriptParams === 'object' && args.scriptParams !== null && !Array.isArray(args.scriptParams))
            ? args.scriptParams as Record<string, unknown>
            : {},
        })
        if (ticketId) {
          recordRun(goals, ticketId, runId, attemptId ?? '', cwd, result, str(args.criterionId), scriptId,
            str((args.scriptParams as Record<string, unknown> | undefined)?.inputFile))
        }
        return { ok: result.ok, result }
      },
    },

    directorPromptSection: () => [
      '## 研发工厂（Git 并发审查 · 浏览器自检 · 多执行器）',
      '- 查询动作（`platform_query`）：`ticket_diff({ticketId})`、`runners_list`',
      '- 管理动作（`subsystem_action`）：`ticket_review({ticketId,action:"comment"|"approve"|"rework",file?,line?,comment?,note?})`、`ticket_merge({ticketId,mode?:"merge"|"pr",repo?,base?,title?,body?,force?})`、`browser_verify({url,steps,ticketId?,criterionId?})`、`runner_script_run({scriptId,scriptParams,ticketId?,criterionId?})`',
      '- 对同一 Git 仓库并发派单时，优先使用 `projectMode: "worktree"`，每张工单在独立分支 `sa/<ticketId>` 工作，审查通过后再一键合并或建 PR。',
    ].join('\n'),

    registerWorkerMcpTools: (server, ctx) => {
      server.registerTool('sa_browser_verify', {
        description: 'Run an end-to-end browser verification scenario (goto, fill, click/submit, reload, assertText, assertVisible, assertValue, assertStatus). Records screenshots, console errors, failure trace, and feeds objective evidence straight into GoalService.',
        inputSchema: z.strictObject({
          url: z.string().url().describe('Target HTTP/HTTPS URL (e.g. preview URL or local server).'),
          steps: z.array(BrowserStepSchema).max(40).default([]),
          criterion_id: z.string().trim().max(40).optional().describe('Optional contract criterion ID this check verifies.'),
          artifact_version: z.string().trim().max(80).optional(),
        }),
      }, async args => {
        const outputDir = join(resolveTicketWorkspace(deps.workspaceRoot, ctx.ticketId), 'output', 'browser-verify')
        const res = await runBrowserVerify({
          url: args.url,
          steps: args.steps,
          outputDir,
          ticketId: ctx.ticketId,
          ...(args.criterion_id ? { criterionId: args.criterion_id } : {}),
          ...(args.artifact_version ? { artifactVersion: args.artifact_version } : {}),
          ...(deps.getGoals() ? { goals: deps.getGoals()! } : {}),
        })
        return {
          content: [{ type: 'text', text: JSON.stringify(res) }],
          ...(res.ok ? {} : { isError: true }),
        }
      })
    },
  }
}
