/**
 * SuperAgent 3.0 阶段 0 + 阶段 1 全面单元测试与集成回归：
 * 1. 安全加固：factory-plugin 路径穿越、runner 脚本防越界、buildSafeCliEnv 屏蔽敏感变量；
 * 2. Gateway / Billing：/v1 路径前缀去重、POST 缺 model allow-list 校验、OpenAI Responses vs Anthropic 计费区分；
 * 3. ActivityLog：事件总线 subscribe(ticketId / '*') 实时步进与 delta 推送、96KB 终端缓冲截断；
 * 4. ClaudeCodeRunner & CodexRunner：CLI 参数构造（stream-json / resume / fork / exec / review）与真实子进程实时流式事件解析；
 * 5. MultiRunnerExecutor：deliver 运行中排队追问、steer 实时中断改向携 sessionId 续跑、finishWithGoal reply/replace 回环、handoff 切换、Ledger 真实 Token 写账；
 * 6. HTTP / SSE 端到端：/api/tickets/:id/activity/stream delta+step、/terminal 脱敏、非 Pi /session、/api/workbench/{fleet,compare,steer,handoff,design-feedback}。
 */
import { createServer, type Server } from 'node:http'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Ticket, Trigger } from '../src/core/model.ts'
import { createRuntime, type Runtime } from '../src/runtime.ts'
import { parseConfig } from '../src/config.ts'
import { resolveTicketWorkspace } from '../src/verify/factory-plugin.ts'
import { RegisteredScriptRunner, RunnerRegistry, type RunnerAdapter, type RunnerExecutionInput, type RunnerStreamEvent } from '../src/executor/runner.ts'
import { buildClaudeCliArgs, buildOpenCodeCliArgs, buildSafeCliEnv, ClaudeCodeRunner, OpenCodeRunner } from '../src/executor/adapters.ts'
import { buildCodexCliArgs, CodexRunner } from '../src/executor/codex-runner.ts'
import { ActivityLog } from '../src/executor/activity.ts'
import { MultiRunnerExecutor } from '../src/executor/runner-executor.ts'
import { DirectorStore } from '../src/director/store.ts'
import { DirectorToolExecutor, buildDirectorToolDefinitions } from '../src/director/tools.ts'
import { OptionsStore, defaultOptions } from '../src/admin/options.ts'
import { createGateway, type Gateway } from '../src/gateway/gateway.ts'
import { createSseUsageParser } from '../src/gateway/usage.ts'
import { EventLog } from '../src/ledger/events.ts'
import { Ledger } from '../src/ledger/ledger.ts'

const tempDirs: string[] = []
const cleanups: Array<() => Promise<void> | void> = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    try { await fn() } catch { /* ignore */ }
  }
  delete process.env.SA_WORKSPACE_ROOT
  delete process.env.SA_PROJECTS_ROOT
  delete process.env.SA_MCP_TOKEN
  delete process.env.DEEPSEEK_API_KEY
  delete process.env.FEISHU_APP_SECRET
  for (const d of tempDirs.splice(0)) {
    rmSync(d, { recursive: true, force: true })
  }
})

describe('Stage 0+1 — 安全加固、Gateway/Responses 计费、流式总线、多执行器与 ORCA Workbench API', () => {
  it('拒绝工单/脚本路径穿越并从子进程环境彻底剔除敏感凭据', async () => {
    const wsRoot = makeTempDir('sa-sec-ws-')
    expect(() => resolveTicketWorkspace(wsRoot, '../etc')).toThrow()
    expect(() => resolveTicketWorkspace(wsRoot, 't_ok-123')).not.toThrow()

    const scriptRunner = new RegisteredScriptRunner()
    const ws = join(wsRoot, 't1')
    mkdirSync(ws, { recursive: true })
    writeFileSync(join(wsRoot, 'secret.csv'), 'paid_at,amount\n2026-12-01,100\n', 'utf8')

    const resSales = await scriptRunner.runOnce({
      id: 's1',
      cwd: ws,
      scriptId: 'sales-report-check',
      scriptParams: { inputFile: '../secret.csv', outputName: '../escape.md' },
    })
    expect(resSales.ok).toBe(false)
    expect(resSales.stderr).toContain('越界')

    const resManifest = await scriptRunner.runOnce({
      id: 's2',
      cwd: ws,
      scriptId: 'workspace-manifest',
      scriptParams: { subDir: '../../' },
    })
    expect(resManifest.ok).toBe(false)
    expect(resManifest.stderr).toContain('越界')

    process.env.SA_MCP_TOKEN = 'secret-mcp'
    process.env.DEEPSEEK_API_KEY = 'sk-secret'
    process.env.FEISHU_APP_SECRET = 'fs-secret'
    const env = buildSafeCliEnv({
      CUSTOM_SAFE: 'yes',
      SA_ADMIN_TOKEN: 'bad-override',
      SA_SHARED_CACHE_DIR: '/tmp/shared-cache',
      PIP_CACHE_DIR: '/tmp/shared-cache/pip',
      npm_config_prefix: '/tmp/shared-tools/npm',
    })
    expect(env.CUSTOM_SAFE).toBe('yes')
    expect(env.SA_SHARED_CACHE_DIR).toBe('/tmp/shared-cache')
    expect(env.PIP_CACHE_DIR).toBe('/tmp/shared-cache/pip')
    expect(env.npm_config_prefix).toBe('/tmp/shared-tools/npm')
    expect(env.SA_MCP_TOKEN).toBeUndefined()
    expect(env.DEEPSEEK_API_KEY).toBeUndefined()
    expect(env.FEISHU_APP_SECRET).toBeUndefined()
    expect(env.SA_ADMIN_TOKEN).toBeUndefined()
  })

  it('Gateway 正确对 /v1 前缀去重、拦截 POST 缺 model 请求并准确区分 Responses 与 Anthropic 计费', async () => {
    const parserResp = createSseUsageParser()
    parserResp.push('data: {"type":"response.completed","response":{"usage":{"input_tokens":100,"input_tokens_details":{"cached_tokens":40},"output_tokens":25}}}\n\n')
    parserResp.flush()
    expect(parserResp.usage()).toEqual({
      prompt_tokens: 100,
      completion_tokens: 25,
      prompt_cache_hit_tokens: 40,
      prompt_cache_miss_tokens: 60,
    })

    const parserAnth = createSseUsageParser()
    parserAnth.push('data: {"type":"message_start","message":{"usage":{"input_tokens":60,"cache_read_input_tokens":40,"cache_creation_input_tokens":10}}}\n\n')
    parserAnth.push('data: {"type":"message_delta","usage":{"output_tokens":30}}\n\n')
    parserAnth.flush()
    expect(parserAnth.usage()).toEqual({
      prompt_tokens: 110,
      completion_tokens: 30,
      prompt_cache_hit_tokens: 40,
      prompt_cache_miss_tokens: 70,
    })

    const seenPaths: string[] = []
    const upstream: Server = createServer((req, res) => {
      seenPaths.push(req.url ?? '')
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        id: 'resp_1',
        usage: { input_tokens: 50, input_tokens_details: { cached_tokens: 20 }, output_tokens: 10 },
      }))
    })
    await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve))
    cleanups.push(() => new Promise<void>(resolve => upstream.close(() => resolve())))
    const upPort = (upstream.address() as { port: number }).port

    const records: Array<{ status: number; hit?: number; miss?: number; out?: number }> = []
    const gw: Gateway = createGateway({
      host: '127.0.0.1',
      port: 0,
      resolveProvider: id => id === 'oai'
        ? { api: 'openai-responses', baseUrl: `http://127.0.0.1:${upPort}/v1`, apiKey: 'sk-real', models: ['gpt-5-codex'] }
        : undefined,
      authorize: token => token === 'tk-1' ? { ticketId: 't1', role: 'worker' } : { denied: 'unknown' },
      record: e => {
        records.push({
          status: e.status,
          hit: e.usage?.prompt_cache_hit_tokens,
          miss: e.usage?.prompt_cache_miss_tokens,
          out: e.usage?.completion_tokens,
        })
      },
    })
    const { port: gwPort } = await gw.listen()
    cleanups.push(() => gw.close())
    const gwBase = `http://127.0.0.1:${gwPort}`

    // 1. /p/oai/v1/responses + baseUrl http://.../v1 应去重为单 /v1/responses
    const okRes = await fetch(`${gwBase}/p/oai/v1/responses`, {
      method: 'POST',
      headers: { authorization: 'Bearer tk-1', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-5-codex', input: 'hi' }),
    })
    expect(okRes.status).toBe(200)
    expect(seenPaths[0]).toBe('/v1/responses')
    expect(records.at(-1)).toMatchObject({ status: 200, hit: 20, miss: 30, out: 10 })

    // 2. POST 请求缺少 model 时应被 allow-list 规则直接拒绝（不到达上游）
    const noModelRes = await fetch(`${gwBase}/p/oai/v1/responses`, {
      method: 'POST',
      headers: { authorization: 'Bearer tk-1', 'content-type': 'application/json' },
      body: JSON.stringify({ input: 'missing model' }),
    })
    expect(noModelRes.status).toBe(400)
    expect(seenPaths).toHaveLength(1)
  })

  it('ActivityLog 实时事件总线分发 step / delta 并对终端日志执行 96KB 上限截断', () => {
    const db = new DatabaseSync(':memory:')
    const log = new ActivityLog(undefined, db)
    const ticketEvs: string[] = []
    const globalEvs: string[] = []

    const offTicket = log.subscribe('t1', ev => ticketEvs.push(`${ev.type}:${ev.delta?.kind ?? ev.entry?.kind}:${ev.delta?.text ?? ev.entry?.summary ?? ''}`))
    const offGlobal = log.subscribe('*', ev => globalEvs.push(ev.ticketId))

    log.setRunnerMeta('t1', { runnerId: 'codex', sessionId: 'th_123', model: 'gpt-5-codex' })
    log.emitDelta('t1', { kind: 'thought', runnerId: 'codex', text: '正在规划' })
    log.recordToolStart('t1', { callId: 'c1', tool: 'bash', summary: 'pnpm test', runnerId: 'codex' })
    log.recordToolUpdate('t1', { callId: 'c1', tool: 'bash', output: 'PASS 1\n', runnerId: 'codex' })
    log.recordToolEnd('t1', { callId: 'c1', tool: 'bash', output: 'PASS ALL', runnerId: 'codex' })
    log.recordUsage('t1', { inputTokens: 10, cachedTokens: 5, outputTokens: 8, costUsd: 0.01 }, { runnerId: 'codex' })

    expect(ticketEvs.some(x => x === 'delta:thought:正在规划')).toBe(true)
    expect(ticketEvs.some(x => x.startsWith('delta:tool_output:'))).toBe(true)
    expect(ticketEvs.some(x => x === 'step:tool:pnpm test')).toBe(true)
    expect(ticketEvs.some(x => x === 'delta:usage:')).toBe(true)
    expect(globalEvs.every(id => id === 't1')).toBe(true)

    offTicket()
    offGlobal()

    // 验证 96KB 截断上限（96 * 1024 = 98304）
    const huge = 'X'.repeat(120 * 1024)
    log.appendTerminal('t1', huge, 'stdout')
    const term = log.getTerminal('t1')
    expect(term.text.length).toBeLessThanOrEqual(96 * 1024)
    expect(term.updatedAt).toBeTruthy()
  })

  it('ClaudeCodeRunner 与 CodexRunner 参数构造准确且能真实解析子进程流式事件', async () => {
    const dir = makeTempDir('sa-runners-')
    const claudeArgs = buildClaudeCliArgs({
      id: 'a1',
      cwd: dir,
      resumeSessionId: 'ses_prev',
      forkSession: true,
      permissionMode: 'plan',
      model: 'claude-sonnet-4-6',
      appendSystemPrompt: 'AGENTS_CTX',
    }, '完成重构')
    expect(claudeArgs).toContain('--output-format')
    expect(claudeArgs).toContain('stream-json')
    expect(claudeArgs).toContain('--resume')
    expect(claudeArgs).toContain('ses_prev')
    expect(claudeArgs).toContain('--fork-session')
    expect(claudeArgs).toContain('plan')

    const codexNormal = buildCodexCliArgs({ id: 'c1', cwd: dir, model: 'gpt-5-codex' }, '修 bug')
    expect(codexNormal.slice(0, 3)).toEqual(['exec', '--json', '--skip-git-repo-check'])
    expect(codexNormal).toContain('--approve-for-me')

    const codexResume = buildCodexCliArgs({ id: 'c2', cwd: dir, resumeSessionId: 'th_9' }, '继续')
    expect(codexResume.slice(0, 4)).toEqual(['exec', 'resume', 'th_9', '--json'])

    const codexReview = buildCodexCliArgs({ id: 'c3', cwd: dir, reviewMode: true }, '审查')
    expect(codexReview.slice(0, 3)).toEqual(['exec', 'review', '--json'])

    const fakeClaude = join(dir, 'fake-claude.mjs')
    writeFileSync(fakeClaude, `
      console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'cs_live_1', model: 'claude-opus-4-6' }));
      console.log(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: '分析中' } } }));
      console.log(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '准备修改' } } }));
      console.log(JSON.stringify({ type: 'assistant', message: { content: [
        { type: 'tool_use', id: 'tu_1', name: 'Bash', input: { command: 'echo ok' } },
        { type: 'text', text: '已修改完成' }
      ] } }));
      console.log(JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'ok', is_error: false }] } }));
      console.log(JSON.stringify({ type: 'result', subtype: 'success', result: '已修改完成', total_cost_usd: 0.042, usage: { input_tokens: 120, cache_read_input_tokens: 80, output_tokens: 45 } }));
    `, 'utf8')

    const cEvents: RunnerStreamEvent[] = []
    const claude = new ClaudeCodeRunner({ command: process.execPath, extraArgs: [fakeClaude] })
    const cRes = await claude.runOnce({ id: 'run_c', cwd: dir, prompt: 'test', onEvent: e => cEvents.push(e) })
    expect(cRes.ok).toBe(true)
    expect(cRes.sessionId).toBe('cs_live_1')
    expect(cRes.model).toBe('claude-opus-4-6')
    expect(cRes.costUsd).toBeCloseTo(0.042, 4)
    expect(cRes.usage).toEqual({ inputTokens: 120, cachedTokens: 80, outputTokens: 45 })
    expect(cEvents.map(e => e.type)).toEqual(expect.arrayContaining(['session', 'thought_delta', 'text_delta', 'tool_start', 'message', 'tool_end', 'usage']))

    const fakeCodex = join(dir, 'fake-codex.mjs')
    writeFileSync(fakeCodex, `
      console.log(JSON.stringify({ type: 'thread.started', thread_id: 'th_codex_1' }));
      console.log(JSON.stringify({ type: 'item.updated', item: { id: 'r1', type: 'reasoning', text: '定位路由问题' } }));
      console.log(JSON.stringify({ type: 'item.completed', item: { id: 'r1', type: 'reasoning', text: '定位路由问题' } }));
      console.log(JSON.stringify({ type: 'item.started', item: { id: 'cmd1', type: 'command_execution', command: 'pnpm test' } }));
      console.log(JSON.stringify({ type: 'item.updated', item: { id: 'cmd1', type: 'command_execution', command: 'pnpm test', aggregated_output: 'running...\\n' } }));
      console.log(JSON.stringify({ type: 'item.completed', item: { id: 'cmd1', type: 'command_execution', command: 'pnpm test', aggregated_output: 'running...\\ndone', exit_code: 0 } }));
      console.log(JSON.stringify({ type: 'item.completed', item: { id: 'fc1', type: 'file_change', changes: [{ path: 'src/a.ts' }] } }));
      console.log(JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'Codex 修复完成' } }));
      console.log(JSON.stringify({ type: 'turn.completed', total_cost_usd: 0.015, usage: { input_tokens: 100, cached_input_tokens: 30, output_tokens: 20 } }));
    `, 'utf8')

    const xEvents: RunnerStreamEvent[] = []
    const codex = new CodexRunner({ command: process.execPath, extraArgs: [fakeCodex] })
    const xRes = await codex.runOnce({ id: 'run_x', cwd: dir, prompt: 'test', onEvent: e => xEvents.push(e) })
    expect(xRes.ok).toBe(true)
    expect(xRes.sessionId).toBe('th_codex_1')
    expect(xRes.stdout).toBe('Codex 修复完成')
    expect(xRes.usage).toEqual({ inputTokens: 70, cachedTokens: 30, outputTokens: 20 })
    expect(xEvents.map(e => e.type)).toEqual(expect.arrayContaining(['session', 'thought_delta', 'thought', 'tool_start', 'tool_output', 'tool_end', 'diff', 'message', 'usage']))
  })

  it('MultiRunnerExecutor 支持 deliver 排队、steer 携 sessionId 中断续跑、Goal reply 回环、handoff 与 Ledger 写账', async () => {
    const wsRoot = makeTempDir('sa-mre-ws-')
    const db = new DatabaseSync(':memory:')
    const ledger = new Ledger(db)
    const events = new EventLog(db)
    const activity = new ActivityLog(undefined, db)
    const calls: RunnerExecutionInput[] = []
    const reported: Array<{ ticketId: string; state: string; summary: string }> = []
    let gateCount = 0

    let abortSignalSeen = false
    const fakeAdapter: RunnerAdapter = {
      id: 'claude-code',
      name: 'Fake Claude',
      kind: 'agent',
      available: () => true,
      async runOnce(input) {
        calls.push(input)
        input.onEvent?.({ runnerId: 'claude-code', type: 'session', sessionId: `cs_turn_${calls.length}`, model: 'claude-sonnet-4-6' })
        // 第 1 次启动时阻塞等待外部 steer() 触发 abort
        if (calls.length === 1) {
          await new Promise<void>(resolve => {
            if (input.signal?.aborted) { abortSignalSeen = true; resolve(); return }
            input.signal?.addEventListener('abort', () => { abortSignalSeen = true; resolve() }, { once: true })
          })
          return {
            ok: false,
            runnerId: 'claude-code',
            exitCode: 130,
            stdout: '',
            stderr: 'aborted by steer',
            durationMs: 25,
            costUsd: 0.005,
            artifacts: [],
            cancelled: true,
            sessionId: 'cs_turn_1',
            usage: { inputTokens: 10, cachedTokens: 2, outputTokens: 3 },
          }
        }
        return {
          ok: true,
          runnerId: 'claude-code',
          exitCode: 0,
          stdout: `completed:${input.prompt}`,
          stderr: '',
          durationMs: 30,
          costUsd: 0.02,
          artifacts: [],
          sessionId: `cs_turn_${calls.length}`,
          model: 'claude-sonnet-4-6',
          usage: { inputTokens: 40, cachedTokens: 15, outputTokens: 12 },
        }
      },
    }

    const secondaryAdapter: RunnerAdapter = {
      id: 'codex',
      name: 'Fake Codex',
      kind: 'agent',
      available: () => true,
      async runOnce(input) {
        return { ok: true, runnerId: 'codex', exitCode: 0, stdout: `codex:${input.prompt}`, stderr: '', durationMs: 10, costUsd: 0.01, artifacts: [] }
      },
    }

    const registry = new RunnerRegistry().register(fakeAdapter).register(secondaryAdapter)
    const ticketObj = {
      id: 'tk_mre_1',
      title: '初始任务',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      origin: { triggerId: 'trg_1', triggerIds: ['trg_1'] },
      inputs: [
        { id: 'in_1', kind: 'trigger', triggerId: 'trg_1', at: new Date().toISOString() },
        { id: 'in_2', kind: 'text', text: '追加追问要求', at: new Date().toISOString() },
      ],
      undelivered: ['in_1'],
      assignments: [{ id: 'as_1', state: 'pending', createdAt: new Date().toISOString() }],
    } as unknown as Ticket

    const mockEngine = {
      assignmentStarted: vi.fn(() => { ticketObj.assignments[0]!.state = 'running' }),
      inputsDelivered: vi.fn((_tid: string, _aid: string, ids: string[]) => {
        ticketObj.undelivered = ticketObj.undelivered.filter(x => !ids.includes(x))
      }),
      inputsRead: vi.fn(),
      turnEnded: vi.fn(),
      deliveryFailed: vi.fn(),
      assignmentInterrupted: vi.fn(),
      report: vi.fn((ticketId: string, r: { state: string; summary: string }) => {
        reported.push({ ticketId, state: r.state, summary: r.summary })
        return ticketObj
      }),
      markUnrelated: vi.fn(),
      handback: vi.fn(),
      followForContext: vi.fn(),
      reply: vi.fn(),
    }

    const mre = new MultiRunnerExecutor({
      db,
      engine: () => mockEngine,
      runners: registry,
      ledger,
      events,
      activity,
      goals: () => ({
        recordEvidence: vi.fn(),
        gate: vi.fn(async () => {
          gateCount += 1
          if (gateCount === 1) return { action: 'reply' as const, reply: '补齐目标验证后再提交' }
          return { action: 'pass' as const }
        }),
      }),
      workspaceRoot: wsRoot,
      getTrigger: id => id === 'trg_1' ? { id: 'trg_1', text: '首轮提示词', human: true, at: new Date().toISOString(), threads: [] } as unknown as Trigger : undefined,
      getTicket: id => id === ticketObj.id ? ticketObj : undefined,
      listOpenTickets: () => [ticketObj],
    })
    cleanups.push(() => mre.close())

    mre.setSelection('trg_1', { runnerId: 'claude-code' })
    expect(mre.handles(ticketObj)).toBe(true)

    mre.start(ticketObj, ticketObj.assignments[0]!)
    await vi.waitFor(() => expect(calls).toHaveLength(1))
    expect(mre.isRunning('tk_mre_1')).toBe(true)

    // 验证 deliver() 在运行中追加新输入时，先抽取文本入队而不丢失
    ticketObj.undelivered = ['in_2']
    mre.deliver(ticketObj, ticketObj.assignments[0]!)
    await new Promise(r => setTimeout(r, 30))
    expect(mockEngine.inputsDelivered).toHaveBeenCalledWith('tk_mre_1', 'as_1', ['in_2'])

    // 验证 steer() 立即中止第 1 次执行并携 sessionId 续跑，同时不漏掉排队跟进与 Goal reply
    const steerRes = mre.steer('tk_mre_1', '改用紧凑接口', 'steer')
    expect(steerRes).toEqual({ ok: true, mode: 'steer' })

    await vi.waitFor(() => expect(reported.some(r => r.state === 'ready')).toBe(true), { timeout: 3000 })
    expect(abortSignalSeen).toBe(true)
    expect(calls.length).toBeGreaterThanOrEqual(3)
    expect(calls[1]!.resumeSessionId).toBe('cs_turn_1')
    expect(calls[1]!.prompt).toContain('改用紧凑接口')
    expect(calls.some(c => (c.prompt ?? '').includes('补齐目标验证后再提交'))).toBe(true)

    // 校验 Ledger 记录了真实 token 与费用
    const totals = ledger.ticketTotals('tk_mre_1')
    expect(totals.usd).toBeGreaterThan(0.02)
    expect(totals.hit).toBeGreaterThan(0)
    expect(totals.miss).toBeGreaterThan(0)
    expect(totals.out).toBeGreaterThan(0)

    // 校验 handoff 切换引擎并清空旧 external_session_id
    const ho = mre.handoff('tk_mre_1', 'codex', { model: 'gpt-5-codex' })
    expect(ho).toEqual({ ok: true, fromRunnerId: 'claude-code', toRunnerId: 'codex' })
    const metaAfter = mre.getRunnerMeta('tk_mre_1')
    expect(metaAfter?.runnerId).toBe('codex')
    expect(metaAfter?.externalSessionId).toBeUndefined()
    expect(metaAfter?.model).toBe('gpt-5-codex')
  })

  it('真实 Runtime 端到端：SSE delta+step、/terminal 脱敏、非 Pi /session 与 /api/workbench/*', async () => {
    const root = makeTempDir('sa-v3-e2e-')
    const stateDir = join(root, 'state')
    const wsRoot = join(root, 'workspaces')
    const projRoot = join(root, 'projects')
    mkdirSync(wsRoot, { recursive: true })
    mkdirSync(projRoot, { recursive: true })
    process.env.SA_WORKSPACE_ROOT = wsRoot
    process.env.SA_PROJECTS_ROOT = projRoot

    const rt: Runtime = await createRuntime(parseConfig({
      stateDir,
      maxSlots: 3,
      operatorId: 'operator',
      launcher: { command: process.execPath, args: ['-e', 'process.exit(0)'], env: {} },
      policy: {
        policy: { sources: { cli: { allowed: [{ id: 'operator', name: 'Operator' }] } } },
        eval: { mode: 'auto' },
      },
    }))
    cleanups.push(() => rt.stop('test'))

    const token = readFileSync(join(stateDir, 'cli-token'), 'utf8').trim()
    const api = async (path: string, init: RequestInit = {}) => {
      const res = await fetch(`${rt.adminUrl}/api${path}`, {
        ...init,
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          ...(init.headers ?? {}),
        },
      })
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const body = (await res.json().catch(() => ({}))) as any
      return { status: res.status, body }
    }

    // 1. 先建一条 script 工单，生成文件清单产物并完成
    const created = await api('/tickets', {
      method: 'POST',
      body: JSON.stringify({
        text: '扫描工作区并核对清单一览',
        runnerId: 'script',
        scriptId: 'workspace-manifest',
        scriptParams: { subDir: '.' },
      }),
    })
    expect(created.status).toBe(200)
    const tid = created.body.ticketId as string
    expect(tid).toBeTruthy()

    await vi.waitFor(async () => {
      const t = await api(`/tickets/${tid}`)
      expect(t.body.status).toBe('ended')
    }, { timeout: 4000 })

    // 2. 验证 GET /tickets/:id/session 对非 Pi 引擎返回 engine='script' 轨迹且含 user 角色发言
    const sess = await api(`/tickets/${tid}/session`)
    expect(sess.status).toBe(200)
    expect(sess.body.engine).toBe('script')
    expect(Array.isArray(sess.body.messages)).toBe(true)
    expect(sess.body.messages.some((m: any) => m.role === 'user' && String(m.text).includes('扫描工作区'))).toBe(true)

    // 3. 验证 GET /tickets/:id/terminal 返回可读 JSON
    const termRes = await api(`/tickets/${tid}/terminal`)
    expect(termRes.status).toBe(200)
    expect(termRes.body.ticketId).toBe(tid)
    expect(typeof termRes.body.text).toBe('string')

    // 4. 验证 /workbench/fleet 返回可用执行器（含 codex 与 claude-code）与该工单
    const fleetRes = await api('/workbench/fleet')
    expect(fleetRes.status).toBe(200)
    const runnerIds = (fleetRes.body.runners as Array<{ id: string }>).map(r => r.id)
    expect(runnerIds).toEqual(expect.arrayContaining(['pi', 'script', 'claude-code', 'codex']))
    expect((fleetRes.body.items as Array<{ ticketId: string; runnerId: string }>).some(i => i.ticketId === tid && i.runnerId === 'script')).toBe(true)

    // 5. 验证 SSE /tickets/:id/activity/stream 收到 event: step，以及 /design-feedback 触发实时写入后流式可读
    const ctl = new AbortController()
    const sse = await fetch(`${rt.adminUrl}/api/tickets/${tid}/activity/stream`, {
      headers: { authorization: `Bearer ${token}` },
      signal: ctl.signal,
    })
    expect(sse.status).toBe(200)
    const reader = sse.body!.getReader()
    const dec = new TextDecoder()

    // 通过 design-feedback 给工单发一条设计批注（已完结工单会被重新打开并记录 note）
    const fbRes = await api('/workbench/design-feedback', {
      method: 'POST',
      body: JSON.stringify({
        ticketId: tid,
        url: 'http://localhost:3000/#/',
        selector: '.hero > button.primary',
        tagName: 'button',
        textSnippet: '立即提交',
        rect: { x: 100, y: 200, width: 120, height: 44 },
        feedback: '按钮内边距太小，手机端需增大点击热区',
      }),
    })
    expect(fbRes.status).toBe(200)
    expect(fbRes.body.delivered).toBe(true)

    let sseText = ''
    const deadline = Date.now() + 3000
    while (Date.now() < deadline && !sseText.includes('按钮内边距太小')) {
      const chunk = await Promise.race([
        reader.read(),
        new Promise<{ value?: Uint8Array; done: boolean }>(r => setTimeout(() => r({ done: true }), 400)),
      ])
      if (chunk.value) sseText += dec.decode(chunk.value)
      if (chunk.done) break
    }
    ctl.abort()
    expect(sseText).toContain('event: step')
    expect(sseText).toContain('按钮内边距太小')

    // 6. 验证 POST /workbench/compare 同题对比派发两张工单，以及 /steer & /handoff
    const cmpRes = await api('/workbench/compare', {
      method: 'POST',
      body: JSON.stringify({
        prompt: '同题对比测试任务',
        runners: ['pi', 'script'],
      }),
    })
    expect(cmpRes.status).toBe(200)
    expect(cmpRes.body.tickets).toHaveLength(2)
    const piTid = (cmpRes.body.tickets as Array<{ runnerId: string; ticketId: string }>).find(t => t.runnerId === 'pi')?.ticketId
    expect(piTid).toBeTruthy()

    const steerRes = await api(`/workbench/tickets/${piTid}/steer`, {
      method: 'POST',
      body: JSON.stringify({ text: '补充约束：只改文档', mode: 'follow_up' }),
    })
    expect(steerRes.status).toBe(200)
    expect(steerRes.body.ok).toBe(true)

    const handoffRes = await api(`/workbench/tickets/${tid}/handoff`, {
      method: 'POST',
      body: JSON.stringify({ toRunnerId: 'codex', note: '交由 Codex 复核', startNow: false, forkIfEnded: false }),
    })
    expect(handoffRes.status).toBe(200)
    expect(handoffRes.body.toRunnerId).toBe('codex')
  }, 25_000)
})

describe('Stage 2A — Director v3 多引擎调度与渐进式工具披露', () => {
  it('按用户上下文与对话领域渐进裁剪工具枚举，并能真实执行 workbench_fleet / compare / steer / handoff', async () => {
    const db = new DatabaseSync(':memory:')
    const store = new DirectorStore(db)
    const ledger = new Ledger(db)
    const events = new EventLog(db)
    const optsDir = makeTempDir('sa-dir-v3-')
    const options = new OptionsStore(join(optsDir, 'settings.json'), defaultOptions({}))

    // 1. 渐进式披露验证
    const codingDefs = buildDirectorToolDefinitions(undefined, {
      compact: true,
      userMessage: '请用 Codex 帮我重构登录接口并跑测试',
    })
    const queryActionsCoding = (codingDefs.find(d => d.name === 'platform_query')?.parameters as { properties: { action: { enum: string[] } } }).properties.action.enum
    const subActionsCoding = (codingDefs.find(d => d.name === 'subsystem_action')?.parameters as { properties: { action: { enum: string[] } } }).properties.action.enum
    const dispatchProps = (codingDefs.find(d => d.name === 'dispatch_ticket')?.parameters as { properties: { runnerId: { enum: string[] } } }).properties
    expect(dispatchProps.runnerId.enum).toEqual(expect.arrayContaining(['pi', 'claude-code', 'codex', 'opencode', 'script']))
    expect(queryActionsCoding).toContain('workbench_fleet')
    expect(subActionsCoding).toEqual(expect.arrayContaining(['workbench_compare', 'workbench_steer', 'workbench_handoff']))
    expect(queryActionsCoding).not.toContain('pentest_list')

    const secDefs = buildDirectorToolDefinitions(undefined, {
      compact: true,
      userMessage: '启动 OWASP 红队漏洞渗透扫描',
    })
    const secQueries = (secDefs.find(d => d.name === 'platform_query')?.parameters as { properties: { action: { enum: string[] } } }).properties.action.enum
    expect(secQueries).toContain('pentest_list')

    // 2. DirectorToolExecutor 执行 workbench_* 动作
    const session = store.getOrCreateSession('web', 'op1', 'Stage2A')
    const ctx = { session, confirmHighRisk: false, systemAutonomy: 'full' as const }
    const createdCalls: Array<{ text: string; runner?: unknown }> = []
    const replyCalls: Array<{ id: string; text: string }> = []
    const stopCalls: string[] = []
    const mockHost = {
      listTickets: vi.fn(() => ({
        total: 1,
        items: [{
          id: 'tk_1',
          title: '已有开发任务',
          status: 'open' as const,
          stage: 'running' as const,
          needsPerson: false,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          costUsd: 0.12,
        }],
      })),
      ticket: vi.fn((id: string) => id === 'tk_1' ? {
        id: 'tk_1',
        title: '已有开发任务',
        status: 'open',
        stage: 'running',
        stageLabel: '进行中',
        needsPerson: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        costUsd: 0.12,
      } : undefined),
      createTicket: vi.fn(async (text: string, _m?: string, _s?: string[], _p?: string, _c?: boolean, _g?: unknown, _pm?: string, runner?: unknown) => {
        createdCalls.push({ text, runner })
        return { ticketId: `tk_cmp_${createdCalls.length}`, triggerId: `trg_${createdCalls.length}`, threadId: 'th1', threadKey: 'web:1' }
      }),
      replyTicket: vi.fn((id: string, text: string) => { replyCalls.push({ id, text }) }),
      stopTicket: vi.fn((id: string) => { stopCalls.push(id) }),
    }

    const registry = new RunnerRegistry()
      .register({ id: 'pi', name: 'Pi', kind: 'agent', available: () => true })
      .register({ id: 'claude-code', name: 'Claude', kind: 'agent', available: () => true })
      .register({ id: 'codex', name: 'Codex', kind: 'agent', available: () => true })
    const mockMre = {
      getRunnerMeta: vi.fn(() => ({ triggerId: 'trg_0', ticketId: 'tk_1', runnerId: 'claude-code', status: 'running' })),
      isRunning: vi.fn((id: string) => id === 'tk_1'),
      steer: vi.fn((_id: string, _text: string, mode: 'steer' | 'follow_up') => ({ ok: true, mode })),
      handoff: vi.fn((_id: string, to: string) => ({ ok: true as const, fromRunnerId: 'claude-code', toRunnerId: to })),
    } as unknown as MultiRunnerExecutor

    const exec = new DirectorToolExecutor({
      host: mockHost as never,
      options,
      ledger,
      events,
      store,
      redact: s => s,
      runners: registry,
      multiRunner: mockMre,
    })

    const fleetOut = await exec.run('platform_query', { action: 'workbench_fleet', params_json: '{}' }, ctx)
    expect(fleetOut.ok).toBe(true)
    expect(JSON.parse(fleetOut.output).items[0].runnerId).toBe('claude-code')

    const cmpOut = await exec.run('subsystem_action', {
      action: 'workbench_compare',
      params_json: JSON.stringify({ prompt: '重构认证中间件', runners: ['claude-code', 'codex'] }),
    }, ctx)
    expect(cmpOut.ok).toBe(true)
    expect(createdCalls).toHaveLength(2)
    expect(JSON.parse(cmpOut.output).tickets).toHaveLength(2)

    const steerOut = await exec.run('subsystem_action', {
      action: 'workbench_steer',
      params_json: JSON.stringify({ ticketId: 'tk_1', text: '先跑测试再修改', mode: 'steer' }),
    }, ctx)
    expect(steerOut.ok).toBe(true)
    expect(mockMre.steer).toHaveBeenCalledWith('tk_1', '先跑测试再修改', 'steer')

    const hoOut = await exec.run('subsystem_action', {
      action: 'workbench_handoff',
      params_json: JSON.stringify({ ticketId: 'tk_1', toRunnerId: 'codex', note: '交由 Codex 审查' }),
    }, ctx)
    expect(hoOut.ok).toBe(true)
    expect(stopCalls).toContain('tk_1')
    expect(mockMre.handoff).toHaveBeenCalledWith('tk_1', 'codex', { note: '交由 Codex 审查' })
    expect(replyCalls).toContainEqual({ id: 'tk_1', text: '交由 Codex 审查' })
  })

  it('MultiRunnerExecutor 仅向 agent 执行器注入共享开发环境变量，而不注入 script 执行器', async () => {
    const wsRoot = makeTempDir('sa-mre-shared-ws-')
    const db = new DatabaseSync(':memory:')
    const ledger = new Ledger(db)
    const events = new EventLog(db)
    const activity = new ActivityLog(undefined, db)
    const recordedInputs: Array<{ id: string; kind: string; input: RunnerExecutionInput }> = []

    const agentAdapter: RunnerAdapter = {
      id: 'codex',
      name: 'Mock Codex',
      kind: 'agent',
      available: () => true,
      async runOnce(input) {
        recordedInputs.push({ id: 'codex', kind: 'agent', input })
        return { ok: true, runnerId: 'codex', exitCode: 0, stdout: 'agent ok', stderr: '', durationMs: 5, costUsd: 0, artifacts: [] }
      },
    }
    const scriptAdapter: RunnerAdapter = {
      id: 'script',
      name: 'Mock Script',
      kind: 'script',
      available: () => true,
      async runOnce(input) {
        recordedInputs.push({ id: 'script', kind: 'script', input })
        return { ok: true, runnerId: 'script', exitCode: 0, stdout: 'script ok', stderr: '', durationMs: 5, costUsd: 0, artifacts: [] }
      },
    }

    const registry = new RunnerRegistry().register(agentAdapter).register(scriptAdapter)
    const makeTicket = (tid: string, trgid: string) => ({
      id: tid,
      title: `任务 ${tid}`,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      origin: { triggerId: trgid, triggerIds: [trgid] },
      inputs: [{ id: `in_${tid}`, kind: 'trigger', triggerId: trgid, at: new Date().toISOString() }],
      undelivered: [`in_${tid}`],
      assignments: [{ id: `as_${tid}`, state: 'pending', createdAt: new Date().toISOString() }],
    } as unknown as Ticket)

    const tAgent = makeTicket('tk_shared_agent', 'trg_agent')
    const tScript = makeTicket('tk_shared_script', 'trg_script')
    const ticketMap = new Map<string, Ticket>([[tAgent.id, tAgent], [tScript.id, tScript]])

    const mockEngine = {
      assignmentStarted: vi.fn(),
      inputsDelivered: vi.fn((tid: string, _aid: string, ids: string[]) => {
        const tk = ticketMap.get(tid)
        if (tk) tk.undelivered = tk.undelivered.filter(x => !ids.includes(x))
      }),
      inputsRead: vi.fn(),
      turnEnded: vi.fn(),
      deliveryFailed: vi.fn(),
      assignmentInterrupted: vi.fn(),
      report: vi.fn((tid: string) => ticketMap.get(tid) ?? tAgent),
      markUnrelated: vi.fn(),
      handback: vi.fn(),
      followForContext: vi.fn(),
      reply: vi.fn(),
    }

    const sharedStub = {
      PIP_CACHE_DIR: '/srv/shared-cache/pip',
      UV_CACHE_DIR: '/srv/shared-cache/uv',
      SA_SHARED_CACHE_DIR: '/srv/shared-cache',
      SA_SHARED_TOOLS_DIR: '/srv/shared-tools',
      npm_config_prefix: '/srv/shared-tools/npm',
    }
    const mre = new MultiRunnerExecutor({
      db,
      engine: () => mockEngine,
      runners: registry,
      ledger,
      events,
      activity,
      workspaceRoot: wsRoot,
      proxyEnv: () => ({ HTTP_PROXY: 'http://127.0.0.1:7890', HTTPS_PROXY: 'http://127.0.0.1:7890' }),
      sharedDevEnv: () => sharedStub,
      getTrigger: id => ({ id, text: '测试执行环境', human: true, at: new Date().toISOString(), threads: [] } as unknown as Trigger),
      getTicket: id => ticketMap.get(id),
      listOpenTickets: () => [...ticketMap.values()],
    })
    cleanups.push(() => mre.close())

    mre.setSelection('trg_agent', { runnerId: 'codex' })
    mre.setSelection('trg_script', { runnerId: 'script', scriptId: 'demo' })

    mre.start(tAgent, tAgent.assignments[0]!)
    mre.start(tScript, tScript.assignments[0]!)
    await vi.waitFor(() => expect(recordedInputs).toHaveLength(2))

    const agentRun = recordedInputs.find(r => r.kind === 'agent')!
    const scriptRun = recordedInputs.find(r => r.kind === 'script')!
    expect(agentRun.input.env).toEqual({ ...sharedStub, SA_WORKTREE_ID: 'tk_shared_agent' })
    expect(agentRun.input.proxyEnv).toEqual({ HTTP_PROXY: 'http://127.0.0.1:7890', HTTPS_PROXY: 'http://127.0.0.1:7890' })
    expect(scriptRun.input.env).toBeUndefined()
  })

  it('ClaudeCodeRunner 还原 tool_end 工具名与 Edit diff、OpenCodeRunner 解析 JSONL 流、MultiRunnerExecutor 写入 user/diff 活动记录', async () => {
    const dir = makeTempDir('sa-orca-events-')

    // 1. ClaudeCodeRunner 还原 tool_end.tool、产生 Edit diff 与 stderr_line
    const fakeClaude = join(dir, 'claude-orca.mjs')
    writeFileSync(fakeClaude, `
      console.error('claude warning line');
      console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'cs_orca_1', model: 'claude-sonnet-4-6' }));
      console.log(JSON.stringify({ type: 'assistant', message: { content: [
        { type: 'tool_use', id: 't_grep', name: 'Grep', input: { pattern: 'WorkbenchPage', path: 'web/src' } },
        { type: 'tool_use', id: 't_edit', name: 'Edit', input: { file_path: 'web/src/workbench.tsx' } }
      ] } }));
      console.log(JSON.stringify({ type: 'user', message: { content: [
        { type: 'tool_result', tool_use_id: 't_grep', content: 'web/src/workbench.tsx:1', is_error: false },
        { type: 'tool_result', tool_use_id: 't_edit', content: 'updated', is_error: false }
      ] } }));
      console.log(JSON.stringify({ type: 'result', subtype: 'success', result: '已改造工作台', total_cost_usd: 0.01 }));
    `, 'utf8')
    const claudeEvents: RunnerStreamEvent[] = []
    const claudeRunner = new ClaudeCodeRunner({ command: process.execPath, extraArgs: [fakeClaude] })
    const claudeRes = await claudeRunner.runOnce({ id: 'rc1', cwd: dir, prompt: 'test', onEvent: e => claudeEvents.push(e) })
    expect(claudeRes.ok).toBe(true)
    expect(claudeEvents.filter(e => e.type === 'tool_end').map(e => (e as any).tool)).toEqual(['Grep', 'Edit'])
    expect(claudeEvents.some(e => e.type === 'diff' && e.files.includes('web/src/workbench.tsx'))).toBe(true)
    expect(claudeEvents.some(e => e.type === 'stderr_line' && e.text.includes('claude warning line'))).toBe(true)

    // 2. buildOpenCodeCliArgs + OpenCodeRunner JSONL 流式事件解析
    const ocArgs = buildOpenCodeCliArgs({ id: 'o1', cwd: dir, resumeSessionId: 'oc_prev', forkSession: true, model: 'openai/gpt-5' }, '写单测')
    expect(ocArgs.slice(0, 4)).toEqual(['run', '--format', 'json', '--thinking'])
    expect(ocArgs).toEqual(expect.arrayContaining(['-s', 'oc_prev', '--fork', '-m', 'openai/gpt-5', '--auto', '写单测']))

    const fakeOc = join(dir, 'opencode-orca.mjs')
    writeFileSync(fakeOc, `
      console.error('opencode stderr note');
      console.log(JSON.stringify({ type: 'step_start', sessionID: 'ses_oc_9', part: { type: 'step-start' } }));
      console.log(JSON.stringify({ type: 'reasoning', sessionID: 'ses_oc_9', part: { type: 'reasoning', text: '先检查接口定义' } }));
      console.log(JSON.stringify({ type: 'tool_use', sessionID: 'ses_oc_9', part: { type: 'tool', callID: 'c_oc_1', tool: 'Edit', state: { status: 'completed', input: { file_path: 'src/a.ts' }, output: 'patched src/a.ts' } } }));
      console.log(JSON.stringify({ type: 'text', sessionID: 'ses_oc_9', part: { type: 'text', text: 'OpenCode 完成改造' } }));
      console.log(JSON.stringify({ type: 'step_finish', sessionID: 'ses_oc_9', part: { type: 'step-finish', cost: 0.02, tokens: { input: 90, output: 30, reasoning: 10, cache: { read: 20, write: 0 } } } }));
    `, 'utf8')
    const ocEvents: RunnerStreamEvent[] = []
    const ocRunner = new OpenCodeRunner({ command: process.execPath, extraArgs: [fakeOc] })
    const ocRes = await ocRunner.runOnce({ id: 'ro1', cwd: dir, prompt: 'test', onEvent: e => ocEvents.push(e) })
    expect(ocRes.ok).toBe(true)
    expect(ocRes.sessionId).toBe('ses_oc_9')
    expect(ocRes.stdout).toBe('OpenCode 完成改造')
    expect(ocRes.costUsd).toBeCloseTo(0.02, 4)
    expect(ocRes.usage).toEqual({ inputTokens: 90, cachedTokens: 20, outputTokens: 40 })
    expect(ocEvents.map(e => e.type)).toEqual(expect.arrayContaining(['session', 'thought', 'tool_start', 'tool_end', 'diff', 'message', 'usage', 'stderr_line']))

    // 3. MultiRunnerExecutor 在 start + steer + diff 事件后写入 ActivityLog 的 user/tool(file_change) 条目
    const wsRoot = makeTempDir('sa-mre-user-ws-')
    const db = new DatabaseSync(':memory:')
    const ledger = new Ledger(db)
    const events = new EventLog(db)
    const activity = new ActivityLog(undefined, db)
    let turnNo = 0
    const mockAdapter: RunnerAdapter = {
      id: 'claude-code',
      name: 'Mock Claude',
      kind: 'agent',
      available: () => true,
      async runOnce(input) {
        turnNo += 1
        if (turnNo === 1) {
          await new Promise<void>(resolve => {
            if (input.signal?.aborted) { resolve(); return }
            input.signal?.addEventListener('abort', () => resolve(), { once: true })
          })
          return { ok: false, runnerId: 'claude-code', exitCode: 130, stdout: '', stderr: '', durationMs: 10, costUsd: 0, artifacts: [], cancelled: true }
        }
        input.onEvent?.({ runnerId: 'claude-code', type: 'diff', files: ['src/workbench.ts'], summary: '修改工作台文件' })
        input.onEvent?.({ runnerId: 'claude-code', type: 'message', text: `已完成：${input.prompt}` })
        return { ok: true, runnerId: 'claude-code', exitCode: 0, stdout: 'done', stderr: '', durationMs: 10, costUsd: 0, artifacts: [] }
      },
    }
    const registry = new RunnerRegistry().register(mockAdapter)
    const tk = {
      id: 'tk_user_log',
      title: '对话气泡回归',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      origin: { triggerId: 'trg_u1', triggerIds: ['trg_u1'] },
      inputs: [{ id: 'in_u1', kind: 'trigger', triggerId: 'trg_u1', at: new Date().toISOString() }],
      undelivered: ['in_u1'],
      assignments: [{ id: 'as_u1', state: 'pending', createdAt: new Date().toISOString() }],
    } as unknown as Ticket
    const mockEngine = {
      assignmentStarted: vi.fn(),
      inputsDelivered: vi.fn(() => { tk.undelivered = [] }),
      inputsRead: vi.fn(),
      turnEnded: vi.fn(),
      deliveryFailed: vi.fn(),
      assignmentInterrupted: vi.fn(),
      report: vi.fn(() => tk),
      markUnrelated: vi.fn(),
      handback: vi.fn(),
      followForContext: vi.fn(),
      reply: vi.fn(),
    }
    const mre = new MultiRunnerExecutor({
      db,
      engine: () => mockEngine,
      runners: registry,
      ledger,
      events,
      activity,
      workspaceRoot: wsRoot,
      getTrigger: () => ({ id: 'trg_u1', text: '初始需求原文', human: true, at: new Date().toISOString(), threads: [] } as unknown as Trigger),
      getTicket: id => id === tk.id ? tk : undefined,
      listOpenTickets: () => [tk],
    })
    cleanups.push(() => mre.close())
    mre.setSelection('trg_u1', { runnerId: 'claude-code' })
    mre.start(tk, tk.assignments[0]!)
    await vi.waitFor(() => expect(turnNo).toBe(1))
    expect(mre.steer(tk.id, '补充实时改向要求', 'steer').ok).toBe(true)
    await vi.waitFor(() => expect(activity.list(tk.id).items.some(i => i.kind === 'say')).toBe(true))

    const items = activity.list(tk.id).items
    expect(items.filter(i => i.kind === 'user').map(i => ({ tool: i.tool, detail: i.detail }))).toEqual([
      { tool: 'initial', detail: '初始需求原文' },
      { tool: 'steer', detail: '补充实时改向要求' },
    ])
    expect(items.some(i => i.tool === 'file_change' && i.phase === 'diff')).toBe(true)
  })
})
