/**
 * 专项综合回归与边界测试：
 * 1. 长耗时防强停（消除 300s 墙钟误杀、静默看门狗流式续期、ActivityLog 活动保活、Script 超时放开）
 * 2. 新增 AGY（Antigravity CLI）执行器、NDJSON 流式解析与多阶段参数降级兼容
 * 3. 全 AI 工具参数兼容与执行权限选择（plan / manual / acceptEdits / auto / dontAsk / bypassPermissions 完全权限）
 * 4. 真实 Runtime HTTP 端到端链路（/api/runners、/api/settings/executor、/api/tickets、reply、steer、handoff、compare、fleet）
 */
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { z } from 'zod'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ClaudeCodeRunner,
  OpenCodeRunner,
  buildClaudeCliArgs,
  buildOpenCodeCliArgs,
  buildOpenCodePermissionEnv,
  mapClaudeEffort,
  spawnCliProcess,
} from '../src/executor/adapters.ts'
import { CodexRunner, buildCodexCliArgs } from '../src/executor/codex-runner.ts'
import { AgyRunner, buildAgyCliArgs, mapAgyEffort } from '../src/executor/agy-runner.ts'
import {
  clearCliHelpCache,
  extractHelpFlags,
  isCliFlagCompatError,
  normalizePermissionMode,
  resolveSpawnCommand,
} from '../src/executor/cli-compat.ts'
import { callModel } from '../src/assessor/model-call.ts'
import { launchArgs } from '../src/executor/pi-models.ts'
import { ActivityLog } from '../src/executor/activity.ts'
import { RegisteredScriptRunner, type RunnerExecutionInput, type RunnerStreamEvent } from '../src/executor/runner.ts'
import { parseConfig } from '../src/config.ts'
import { createRuntime, type Runtime } from '../src/runtime.ts'

const temps: string[] = []
const cleanups: Array<() => Promise<void> | void> = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}

function baseInput(cwd: string, extra: Partial<RunnerExecutionInput> = {}): RunnerExecutionInput {
  return {
    id: 'run_test_1',
    cwd,
    prompt: '测试任务',
    ...extra,
  }
}

afterEach(async () => {
  clearCliHelpCache()
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!
    try { await fn() } catch { /* ignore */ }
  }
  while (temps.length > 0) {
    const dir = temps.pop()!
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

describe('长耗时防强停与看门狗机制', () => {
  it('默认不设墙钟强停，持续输出会自动续期静默看门狗；真正静默或显式墙钟才中止', async () => {
    const dir = makeTempDir('sa-timeout-')

    // 1) 持续流式输出的长任务：总耗时 > idleTimeoutMs，但每 120ms 有输出 -> 自动续期，绝不误杀
    const alive = await spawnCliProcess({
      runnerId: 'test-alive',
      command: process.execPath,
      args: ['-e', 'let i=0; const t=setInterval(()=>{ console.log("tick-"+(++i)); if(i>=5){ clearInterval(t); } }, 120);'],
      input: baseInput(dir, { timeoutMs: 0, idleTimeoutMs: 420 }),
    })
    expect(alive.timedOut).toBeFalsy()
    expect(alive.timeoutReason).toBeUndefined()
    expect(alive.exitCode).toBe(0)
    expect(alive.stdout).toContain('tick-5')

    // 2) 真正卡死无输出进程 -> 触发静默看门狗（timeoutReason = 'idle'）
    const silent = await spawnCliProcess({
      runnerId: 'test-idle',
      command: process.execPath,
      args: ['-e', 'setTimeout(() => {}, 10000)'],
      input: baseInput(dir, { timeoutMs: 0, idleTimeoutMs: 320 }),
    })
    expect(silent.timedOut).toBe(true)
    expect(silent.timeoutReason).toBe('idle')
    expect(silent.stderr).toContain('无任何输出')

    // 3) 显式设置了墙钟上限 -> 触发墙钟超时（timeoutReason = 'wall'）
    const wall = await spawnCliProcess({
      runnerId: 'test-wall',
      command: process.execPath,
      args: ['-e', 'setInterval(() => console.log("still-running"), 80)'],
      input: baseInput(dir, { timeoutMs: 350, idleTimeoutMs: 5000 }),
    })
    expect(wall.timedOut).toBe(true)
    expect(wall.timeoutReason).toBe('wall')
    expect(wall.stderr).toContain('总执行时长上限')

    // 4) 超长 prompt 通过 stdin 管道完整投递
    const huge = 'A'.repeat(24_000)
    const echoed = await spawnCliProcess({
      runnerId: 'test-stdin',
      command: process.execPath,
      args: ['-e', 'let d=""; process.stdin.on("data",c=>d+=c); process.stdin.on("end",()=>process.stdout.write(String(d.length)));'],
      input: baseInput(dir, { timeoutMs: 0, idleTimeoutMs: 0 }),
      stdin: huge,
    })
    expect(echoed.exitCode).toBe(0)
    expect(echoed.stdout.trim()).toBe('24000')
  })

  it('ActivityLog 的 emitDelta / appendTerminal / recordToolEnd 均会推进 updatedAt，避免长耗时步骤误报卡死', async () => {
    const log = new ActivityLog()
    log.recordToolStart('t_long', { callId: 'c1', tool: 'bash', summary: 'npm run build' })
    const initial = log.list('t_long').updatedAt!
    expect(initial).toBeTruthy()
    await new Promise(r => setTimeout(r, 25))

    log.emitDelta('t_long', { kind: 'tool_output', text: 'compiling chunk 1...\n', tool: 'bash' })
    const afterDelta = log.list('t_long').updatedAt!
    expect(Date.parse(afterDelta)).toBeGreaterThan(Date.parse(initial))

    await new Promise(r => setTimeout(r, 25))
    log.appendTerminal('t_long', 'compiling chunk 2...\n')
    const afterTerm = log.list('t_long').updatedAt!
    expect(Date.parse(afterTerm)).toBeGreaterThan(Date.parse(afterDelta))

    await new Promise(r => setTimeout(r, 25))
    log.recordToolEnd('t_long', { callId: 'c1', tool: 'bash', output: 'build ok', failed: false })
    const afterEnd = log.list('t_long').updatedAt!
    expect(Date.parse(afterEnd)).toBeGreaterThan(Date.parse(afterTerm))

    // 即使尚无任何历史步骤，仅凭流式 emitDelta / appendTerminal 也要初始化 updatedAt 保活
    log.emitDelta('t_fresh_delta', { kind: 'message', text: 'streaming...' })
    expect(log.list('t_fresh_delta').updatedAt).toBeTruthy()
    log.appendTerminal('t_fresh_term', 'compiling...\n')
    expect(log.list('t_fresh_term').updatedAt).toBeTruthy()
  })

  it('callModel 在 timeoutMs > 240s 时自动改用 nodeHttpFetch 绕过 undici 300s 限制并正常返回', async () => {
    const server = createServer((req, res) => {
      let body = ''
      req.on('data', c => { body += String(c) })
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          choices: [{ message: { content: `ok:${body.length}` } }],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        }))
      })
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    cleanups.push(() => new Promise<void>(resolve => server.close(() => resolve())))
    const addr = server.address() as { port: number }

    const out = await callModel(
      {
        baseUrl: `http://127.0.0.1:${addr.port}/v1`,
        api: 'openai-completions',
        apiKey: 'sk-test',
      },
      {
        model: 'test-model',
        system: 'sys',
        user: 'ping',
        maxTokens: 64,
      },
      { timeoutMs: 600_000 },
    )
    expect(out.ok).toBe(true)
    expect(out.text).toMatch(/^ok:\d+$/)
    expect(out.usage?.prompt_tokens).toBe(10)
  })

  it('RegisteredScriptRunner 允许 timeoutMs=0（不限）以及超过 300s 的长脚本超时配置', async () => {
    const dir = makeTempDir('sa-script-to-')
    let aborted = false
    const runner = new RegisteredScriptRunner()
    runner.registerScript({
      id: 'long-job',
      name: '长耗时校验脚本',
      description: '模拟长耗时校验脚本',
      paramsSchema: z.object({}).passthrough(),
      execute: async ({ signal }) => {
        aborted = signal.aborted
        return { ok: true, summary: 'done' }
      },
    })

    const r1 = await runner.runOnce(baseInput(dir, { scriptId: 'long-job', timeoutMs: 0 }))
    expect(r1.ok).toBe(true)
    expect(aborted).toBe(false)

    const r2 = await runner.runOnce(baseInput(dir, { scriptId: 'long-job', timeoutMs: 7_200_000 }))
    expect(r2.ok).toBe(true)
    expect(aborted).toBe(false)
  })
})

describe('AGY（Antigravity CLI）参数构建与流式协议解析', () => {
  it('mapAgyEffort 与 buildAgyCliArgs 正确映射思考等级、全部权限档位、- 前缀防护与超长 stdin', () => {
    expect(mapAgyEffort('off')).toBeUndefined()
    expect(mapAgyEffort('minimal')).toBe('low')
    expect(mapAgyEffort('xhigh')).toBe('xhigh')
    expect(mapAgyEffort('high')).toBe('high')
    expect(mapAgyEffort('max')).toBe('max')

    const bypass = buildAgyCliArgs(
      baseInput('/tmp', {
        permissionMode: 'bypassPermissions',
        model: 'gemini-4-carbon-high',
        thinkingLevel: 'xhigh',
        resumeSessionId: 'conv_abc',
        addDirs: ['/extra/lib'],
      }),
      '执行全量修复',
    )
    expect(bypass).toContain('--dangerously-skip-permissions')
    expect(bypass).not.toContain('--sandbox')
    expect(bypass).toContain('--conversation')
    expect(bypass).toContain('conv_abc')
    expect(bypass).toContain('--model')
    expect(bypass).toContain('gemini-4-carbon-high')
    expect(bypass).toContain('--effort')
    expect(bypass).toContain('xhigh')
    expect(bypass).toContain('--add-dir')
    expect(bypass).toContain('/extra/lib')

    const plan = buildAgyCliArgs(baseInput('/tmp', { permissionMode: 'plan' }), '只读分析')
    expect(plan).toContain('--mode')
    expect(plan).toContain('plan')
    expect(plan).not.toContain('--dangerously-skip-permissions')

    const manual = buildAgyCliArgs(baseInput('/tmp', { permissionMode: 'manual' }), '沙箱执行')
    expect(manual).toContain('--sandbox')

    // 实测 agy 1.5.26：合法值为复数 accept-edits，传 accept-edit 会被警告忽略
    const accept = buildAgyCliArgs(baseInput('/tmp', { permissionMode: 'acceptEdits' }), '编辑代码')
    expect(accept).toContain('accept-edits')
    expect(accept).not.toContain('accept-edit')

    // 实测 agy 1.5.26：省略 -p 才从 stdin 读取完整提示词，传入 -p <text> 会忽略 stdin
    const stdinArgs = buildAgyCliArgs(baseInput('/tmp', { permissionMode: 'auto' }), 'HUGE_TEXT', { useStdin: true })
    expect(stdinArgs).not.toContain('-p')
    expect(stdinArgs).not.toContain('HUGE_TEXT')

    // - 开头提示词改用 -p=... 避免被 Go flag 误判为命令行选项
    const dashArgs = buildAgyCliArgs(baseInput('/tmp', { permissionMode: 'auto' }), '-fix-bug')
    expect(dashArgs).toContain('-p=-fix-bug')
  })

  it('AgyRunner 兼容真实 agy 1.5.26 嵌套 step_update/result 协议、流式工具输出及错误态 ok=false', async () => {
    const dir = makeTempDir('sa-agy-real-proto-')
    const fakeRealAgy = join(dir, 'fake-real-agy.mjs')
    writeFileSync(fakeRealAgy, `
console.log(JSON.stringify({ event: 'init', conversation_id: 'conv_real_1', init: { model: 'Gemini 4 Carbon Task', cwd: '/tmp', permission_mode: 'request-review' } }));
console.log(JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'conv_real_1', step_index: 0, state: 'DONE', step_type: 'user_input' } }));
console.log(JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'conv_real_1', step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: '正在修改 ' } }));
console.log(JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'conv_real_1', step_index: 2, state: 'ACTIVE', step_type: 'tool', tool_name: 'write_file', tool_info: { name: 'write_file', parameters: { Path: 'src/real.ts' }, output: 'chunk-1' } } }));
console.log(JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'conv_real_1', step_index: 2, state: 'DONE', step_type: 'tool', tool_name: 'write_file', tool_info: { name: 'write_file', parameters: { Path: 'src/real.ts' }, output: 'written ok' } } }));
console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'conv_real_1', status: 'SUCCESS', response: '真实协议解析完成', usage: { input_tokens: 1000, output_tokens: 200, thinking_tokens: 50, cache_read_tokens: 100 } } }));
`, 'utf8')

    const agyRunner = new AgyRunner({ command: process.execPath, extraArgs: [fakeRealAgy] })
    const events: RunnerStreamEvent[] = []
    const res = await agyRunner.runOnce(baseInput(dir, {
      prompt: '测试真实嵌套协议',
      onEvent: ev => events.push(ev),
    }))

    expect(res.ok).toBe(true)
    expect(res.sessionId).toBe('conv_real_1')
    expect(res.model).toBe('Gemini 4 Carbon Task')
    expect(res.stdout).toBe('真实协议解析完成')
    expect(res.usage).toEqual({ inputTokens: 1000, cachedTokens: 100, outputTokens: 250 })
    expect(events.some(e => e.type === 'text_delta' && e.text === '正在修改 ')).toBe(true)
    const starts = events.filter(e => e.type === 'tool_start')
    const outputs = events.filter(e => e.type === 'tool_output')
    const ends = events.filter(e => e.type === 'tool_end')
    expect(starts).toHaveLength(1)
    expect(outputs).toHaveLength(1)
    expect(ends).toHaveLength(1)
    expect(starts[0]?.callId).toBe('step_2')
    expect(ends[0]?.callId).toBe('step_2')
    expect(events.some(e => e.type === 'diff' && e.files?.includes('src/real.ts'))).toBe(true)

    // 退出码为 0 但 result.status === 'ERROR' 时必须判定 ok: false
    const fakeErrAgy = join(dir, 'fake-err-agy.mjs')
    writeFileSync(fakeErrAgy, `
console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'conv_err', status: 'ERROR', response: '', error: 'model unavailable' } }));
`, 'utf8')
    const errRunner = new AgyRunner({ command: process.execPath, extraArgs: [fakeErrAgy] })
    const errRes = await errRunner.runOnce(baseInput(dir, { prompt: '触发协议错误' }))
    expect(errRes.exitCode).toBe(0)
    expect(errRes.ok).toBe(false)
  })

  it('AgyRunner 解析真实子进程 stream-json 事件（init/step_update/result）并产出思考、工具与 Diff', async () => {
    const dir = makeTempDir('sa-agy-runner-')
    const fakeAgy = join(dir, 'fake-agy.mjs')
    writeFileSync(fakeAgy, `
console.log(JSON.stringify({ event: 'init', conversation_id: 'conv_999', model: 'gemini-3.5-pro' }));
console.log(JSON.stringify({ event: 'step_update', step_type: 'thought', thought: '分析目标文件' }));
console.log(JSON.stringify({
  event: 'step_update',
  step_type: 'tool_call',
  call_id: 'c1',
  tool_name: 'edit_file',
  input: { path: 'src/app.ts', old_str: 'const x = 1', new_str: 'const x = 2' },
  status: 'running',
}));
console.log(JSON.stringify({
  event: 'step_update',
  step_type: 'tool_result',
  call_id: 'c1',
  tool_name: 'edit_file',
  output: 'updated src/app.ts',
  status: 'done',
}));
console.log(JSON.stringify({
  event: 'result',
  conversation_id: 'conv_999',
  text: '已完成 AGY 修改与验证',
  usage: { input_tokens: 1200, cached_tokens: 300, output_tokens: 450, cost_usd: 0.012 },
}));
`, 'utf8')

    const agyRunner = new AgyRunner({ command: process.execPath, extraArgs: [fakeAgy] })
    const events: RunnerStreamEvent[] = []
    const res = await agyRunner.runOnce(baseInput(dir, {
      prompt: '修改 app.ts',
      thinkingLevel: 'high',
      permissionMode: 'bypassPermissions',
      onEvent: ev => events.push(ev),
    }))

    expect(res.ok).toBe(true)
    expect(res.sessionId).toBe('conv_999')
    expect(res.stdout).toContain('已完成 AGY 修改与验证')
    expect(res.usage?.inputTokens).toBe(1200)
    expect(res.costUsd).toBeCloseTo(0.012, 4)
    expect(events.some(e => e.type === 'thought' && e.text?.includes('分析目标文件'))).toBe(true)
    expect(events.some(e => e.type === 'diff' && e.files?.includes('src/app.ts'))).toBe(true)
    expect(events.some(e => e.type === 'tool_end' && e.tool === 'edit_file')).toBe(true)
  })
})

describe('全 AI 工具兼容参数与执行权限映射（含最高完全权限）', () => {
  it('normalizePermissionMode / extractHelpFlags / isCliFlagCompatError 处理合法值与非法边界', () => {
    expect(normalizePermissionMode('bypassPermissions')).toBe('bypassPermissions')
    expect(normalizePermissionMode('plan')).toBe('plan')
    expect(normalizePermissionMode('manual')).toBe('manual')
    expect(normalizePermissionMode('acceptEdits')).toBe('acceptEdits')
    expect(normalizePermissionMode('auto')).toBe('auto')
    expect(normalizePermissionMode('dontAsk')).toBe('dontAsk')
    expect(normalizePermissionMode('unknown-mode')).toBeUndefined()
    expect(normalizePermissionMode('')).toBeUndefined()
    expect(normalizePermissionMode(null)).toBeUndefined()

    const flags = extractHelpFlags('Options:\n  --dangerously-skip-permissions  Bypass\n  --approve-for-me  Auto\n  -s, --sandbox <mode>')
    expect(flags.has('--dangerously-skip-permissions')).toBe(true)
    expect(flags.has('--approve-for-me')).toBe(true)
    expect(flags.has('--sandbox')).toBe(true)

    expect(isCliFlagCompatError('error: unknown option "--effort"')).toBe(true)
    expect(isCliFlagCompatError("unexpected argument '--approve-for-me' found")).toBe(true)
    expect(isCliFlagCompatError('flags provided but not defined: -effort')).toBe(true)
    expect(isCliFlagCompatError('warning: unrecognized --mode value "accept-edit"')).toBe(true)
    expect(isCliFlagCompatError('invalid argument "foo" for "--mode" flag')).toBe(true)
    expect(isCliFlagCompatError('network connection reset')).toBe(false)
  })

  it('Windows 下 resolveSpawnCommand 自动解析 PATH 裸命令 .cmd shim 为 node 入口并可在 shell:false 下运行', async () => {
    if (process.platform !== 'win32') return
    const dir = makeTempDir('sa-win-shim-')
    const binDir = join(dir, 'bin')
    mkdirSync(binDir, { recursive: true })
    writeFileSync(join(binDir, 'cli.js'), 'process.stdout.write("SHIM_OK:" + process.argv.slice(2).join(","));\n', 'utf8')
    writeFileSync(
      join(binDir, 'fakecli.cmd'),
      '@ECHO off\r\nSETLOCAL\r\n"%dp0%\\node.exe"  "%dp0%\\cli.js" %*\r\n',
      'utf8',
    )
    writeFileSync(
      join(binDir, 'fakecli2.cmd'),
      '@ECHO off\r\nnode "%~dp0/cli.js" %*\r\n',
      'utf8',
    )
    const testEnv = { PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}` }
    const r1 = resolveSpawnCommand('fakecli', ['a', 'b'], testEnv)
    expect(r1.command).toBe(process.execPath)
    expect(r1.args[0]?.toLowerCase()).toBe(join(binDir, 'cli.js').toLowerCase())
    expect(r1.args.slice(1)).toEqual(['a', 'b'])

    const r2 = resolveSpawnCommand('fakecli2', ['c'], testEnv)
    expect(r2.command).toBe(process.execPath)
    expect(r2.args[0]?.toLowerCase()).toBe(join(binDir, 'cli.js').toLowerCase())

    const runRes = await spawnCliProcess({
      runnerId: 'win-shim-test',
      command: 'fakecli',
      args: ['hello', 'world'],
      input: baseInput(dir),
      extraEnv: testEnv,
    })
    expect(runRes.ok).toBe(true)
    expect(runRes.stdout).toBe('SHIM_OK:hello,world')
  })

  it('Claude Code 精确映射 6 档权限、xhigh 思考、manual 降级、- 前缀 prompt 防护、超长 stdin 与 is_error 校验', async () => {
    expect(mapClaudeEffort('xhigh')).toBe('xhigh')
    const bypass = buildClaudeCliArgs(
      baseInput('/tmp', { permissionMode: 'bypassPermissions', addDirs: ['/tmp/shared'], forkSession: true }),
      '-leading dash prompt',
    )
    expect(bypass).toContain('--dangerously-skip-permissions')
    expect(bypass).toContain('--permission-mode')
    expect(bypass).toContain('bypassPermissions')
    expect(bypass).toContain('--add-dir')
    expect(bypass).toContain('/tmp/shared')
    // 无 resumeSessionId 时不应误传 --fork-session
    expect(bypass).not.toContain('--fork-session')
    const dashIdx = bypass.indexOf('--')
    expect(dashIdx).toBeGreaterThan(-1)
    expect(bypass[dashIdx + 1]).toBe('-leading dash prompt')

    const manual = buildClaudeCliArgs(baseInput('/tmp', { permissionMode: 'manual' }), 'hi')
    expect(manual).toContain('manual')
    expect(manual).toContain('--permission-prompts')
    expect(manual).toContain('none')

    const manualFallback = buildClaudeCliArgs(baseInput('/tmp', { permissionMode: 'manual' }), 'hi', { manualFallbackDefault: true })
    expect(manualFallback).toContain('default')
    expect(manualFallback).not.toContain('manual')

    const stdinArgs = buildClaudeCliArgs(baseInput('/tmp', { permissionMode: 'auto' }), 'HUGE_PROMPT', { useStdin: true })
    expect(stdinArgs).not.toContain('HUGE_PROMPT')

    // 退出码 0 但 result.is_error === true 必须判定 ok: false
    const dir = makeTempDir('sa-claude-err-')
    const fakeClaude = join(dir, 'fake-claude.mjs')
    writeFileSync(fakeClaude, `console.log(JSON.stringify({ type: 'result', is_error: true, result: 'permission denied' }));\n`, 'utf8')
    const cRes = await new ClaudeCodeRunner({ command: process.execPath, extraArgs: [fakeClaude] }).runOnce(baseInput(dir))
    expect(cRes.exitCode).toBe(0)
    expect(cRes.ok).toBe(false)
  })

  it('Codex 修复 exec review 误传 -C、resume/fork/review 下 plan 只读注入、turn.failed 报错与权限映射', async () => {
    const review = buildCodexCliArgs(
      baseInput('/repo', { reviewMode: true, permissionMode: 'bypassPermissions' }),
      '审查变更',
    )
    expect(review.slice(0, 2)).toEqual(['exec', 'review'])
    expect(review).not.toContain('-C')
    expect(review).toContain('--dangerously-bypass-approvals-and-sandbox')

    const reviewPlan = buildCodexCliArgs(
      baseInput('/repo', { reviewMode: true, permissionMode: 'plan' }),
      '只读审查',
    )
    expect(reviewPlan).toContain('-c')
    expect(reviewPlan).toContain('sandbox_mode="read-only"')

    const resumePlan = buildCodexCliArgs(
      baseInput('/repo', { resumeSessionId: 'thr_plan', permissionMode: 'plan' }),
      '继续只读分析',
    )
    expect(resumePlan.slice(0, 2)).toEqual(['exec', 'resume'])
    expect(resumePlan).toContain('sandbox_mode="read-only"')

    const fork = buildCodexCliArgs(
      baseInput('/repo', { resumeSessionId: 'thr_123', forkSession: true, permissionMode: 'bypassPermissions' }),
      '从历史会话分叉',
    )
    expect(fork.slice(0, 2)).toEqual(['exec', 'fork'])
    expect(fork).not.toContain('-C')
    expect(fork).toContain('--dangerously-bypass-approvals-and-sandbox')
    expect(fork).toContain('thr_123')

    const plan = buildCodexCliArgs(baseInput('/repo', { permissionMode: 'plan' }), '仅分析')
    expect(plan).toContain('-s')
    expect(plan).toContain('read-only')

    const autoNew = buildCodexCliArgs(baseInput('/repo', { permissionMode: 'auto' }), '自动修复', { autoMode: 'approve-for-me' })
    expect(autoNew).toContain('--approve-for-me')

    const autoOld = buildCodexCliArgs(baseInput('/repo', { permissionMode: 'auto' }), '自动修复', { autoMode: 'full-auto' })
    expect(autoOld).toContain('--full-auto')
    expect(autoOld).not.toContain('--approve-for-me')

    const stdinCodex = buildCodexCliArgs(baseInput('/repo', { permissionMode: 'bypassPermissions' }), 'HUGE', { useStdin: true })
    expect(stdinCodex.at(-1)).toBe('-')

    // turn.failed 且退出码 0 时必须判定 ok: false
    const dir = makeTempDir('sa-codex-err-')
    const fakeCodex = join(dir, 'fake-codex.mjs')
    writeFileSync(fakeCodex, `console.log(JSON.stringify({ type: 'turn.failed', error: { message: 'rate limit' } }));\n`, 'utf8')
    const cxRes = await new CodexRunner({ command: process.execPath, extraArgs: [fakeCodex] }).runOnce(baseInput(dir))
    expect(cxRes.exitCode).toBe(0)
    expect(cxRes.ok).toBe(false)
  })

  it('OpenCode 精确映射 --auto + OPENCODE_PERMISSION、无 resume 不传 --fork 与 error 事件 ok=false', async () => {
    const bypassArgs = buildOpenCodeCliArgs(
      baseInput('/repo', { permissionMode: 'bypassPermissions', forkSession: true }),
      '-start with dash',
    )
    expect(bypassArgs).toContain('--auto')
    expect(bypassArgs).not.toContain('--fork')
    expect(bypassArgs).toContain('--')
    expect(bypassArgs.at(-1)).toBe('-start with dash')

    const bypassEnv = buildOpenCodePermissionEnv('bypassPermissions')
    expect(bypassEnv?.OPENCODE_PERMISSION).toBe('{"*":"allow"}')

    const planArgs = buildOpenCodeCliArgs(baseInput('/repo', { permissionMode: 'plan' }), '只读检查')
    expect(planArgs).not.toContain('--auto')
    const planEnv = buildOpenCodePermissionEnv('plan')
    expect(planEnv?.OPENCODE_PERMISSION).toContain('"write":"deny"')
    expect(planEnv?.OPENCODE_PERMISSION).toContain('"bash":"deny"')

    const dir = makeTempDir('sa-oc-err-')
    const fakeOc = join(dir, 'fake-oc.mjs')
    writeFileSync(fakeOc, `console.log(JSON.stringify({ type: 'error', error: { message: 'auth error' } }));\n`, 'utf8')
    const ocRes = await new OpenCodeRunner({ command: process.execPath, extraArgs: [fakeOc] }).runOnce(baseInput(dir))
    expect(ocRes.exitCode).toBe(0)
    expect(ocRes.ok).toBe(false)
  })

  it('Pi 容器 launchArgs 正确映射完全权限（--approve）与只读规划模式（--tools）', () => {
    const base = ['--mode', 'rpc', '--no-approve']
    const bypass = launchArgs(base, { provider: 'default', model: 'deepseek-chat' }, false, 'high', 'bypassPermissions')
    expect(bypass).toContain('--approve')
    expect(bypass).not.toContain('--no-approve')
    expect(bypass).toContain('--thinking')
    expect(bypass).toContain('high')

    const plan = launchArgs(base, { provider: 'default', model: 'deepseek-chat' }, false, undefined, 'plan')
    expect(plan).toContain('--no-approve')
    expect(plan).toContain('--tools')
    expect(plan).toContain('read,grep,find,ls')

    const def = launchArgs(base, { provider: 'default', model: 'deepseek-chat' }, false)
    expect(def).toContain('--no-approve')
    expect(def).not.toContain('--approve')
  })

  it('所有 Runner 均通过 capabilities() 暴露权限档位与 compat 兼容描述', () => {
    for (const r of [new ClaudeCodeRunner(), new CodexRunner(), new OpenCodeRunner(), new AgyRunner()]) {
      const cap = r.capabilities()
      expect(cap.supportedPermissionModes).toContain('bypassPermissions')
      expect(cap.supportedPermissionModes).toContain('plan')
      expect(cap.compat?.invocation).toBeTruthy()
      expect(cap.compat?.permissionMapping.bypassPermissions).toBeTruthy()
    }
  })
})

describe('Runtime HTTP 全链路：AGY + 执行权限透传 + 执行器长超时设置', () => {
  it('完整支持 /api/runners(含 agy)、/api/settings/executor、POST /api/tickets、reply、steer、handoff、compare 与 fleet', async () => {
    const root = makeTempDir('sa-rt-perm-')
    const stateDir = join(root, 'state')
    const wsRoot = join(root, 'workspaces')
    const projRoot = join(root, 'projects')
    mkdirSync(wsRoot, { recursive: true })
    mkdirSync(projRoot, { recursive: true })

    const prevWs = process.env.SA_WORKSPACE_ROOT
    const prevProj = process.env.SA_PROJECTS_ROOT
    process.env.SA_WORKSPACE_ROOT = wsRoot
    process.env.SA_PROJECTS_ROOT = projRoot
    cleanups.push(() => {
      if (prevWs === undefined) delete process.env.SA_WORKSPACE_ROOT
      else process.env.SA_WORKSPACE_ROOT = prevWs
      if (prevProj === undefined) delete process.env.SA_PROJECTS_ROOT
      else process.env.SA_PROJECTS_ROOT = prevProj
    })

    const rt: Runtime = await createRuntime(parseConfig({
      stateDir,
      maxSlots: 2,
      operatorId: 'operator',
      launcher: { command: process.execPath, args: ['-e', 'process.exit(0)'], env: {} },
      policy: {
        policy: { sources: { cli: { allowed: [{ id: 'operator', name: 'Operator' }] } } },
        eval: { mode: 'auto' },
      },
    }))
    cleanups.push(() => rt.stop('test'))

    const cliToken = readFileSync(join(stateDir, 'cli-token'), 'utf8').trim()
    const api = async (path: string, init: RequestInit = {}) => {
      const res = await fetch(`${rt.adminUrl}/api${path}`, {
        ...init,
        headers: {
          authorization: `Bearer ${cliToken}`,
          'content-type': 'application/json',
          ...(init.headers ?? {}),
        },
      })
      return { status: res.status, body: (await res.json().catch(() => ({}))) as any }
    }

    // 1. /api/runners 暴露 agy 与各引擎 supportedPermissionModes/compat
    const runners = await api('/runners')
    expect(runners.status).toBe(200)
    const agy = (runners.body.items as any[]).find(r => r.id === 'agy')
    expect(agy).toBeDefined()
    expect(agy.supportedPermissionModes).toContain('bypassPermissions')
    expect(agy.compat?.binary).toBe('agy')

    // 2. /api/settings/executor 写入长耗时配置与默认完全权限
    const execBefore = await api('/settings/executor')
    expect(execBefore.status).toBe(200)
    const execPut = await api('/settings/executor', {
      method: 'PUT',
      body: JSON.stringify({
        ...execBefore.body,
        runnerTimeoutSec: 0,
        idleTimeoutMin: 240,
        defaultPermissionMode: 'bypassPermissions',
      }),
    })
    expect(execPut.status).toBe(200)
    expect(execPut.body.changed).toContain('executor.idleTimeoutMin')
    expect(execPut.body.changed).toContain('executor.defaultPermissionMode')

    // 3. POST /api/tickets 指定 runnerId=agy + permissionMode=bypassPermissions
    const created = await api('/tickets', {
      method: 'POST',
      body: JSON.stringify({
        text: '使用 AGY 完全权限分析仓库结构',
        runnerId: 'agy',
        model: 'gemini-3.5-pro',
        thinkingLevel: 'high',
        permissionMode: 'bypassPermissions',
      }),
    })
    expect(created.status).toBe(200)
    const tid = created.body.ticketId as string
    expect(tid).toBeTruthy()

    const detail = await api(`/tickets/${encodeURIComponent(tid)}`)
    expect(detail.status).toBe(200)
    expect(detail.body.permissionMode).toBe('bypassPermissions')

    const fleet = await api('/workbench/fleet')
    expect(fleet.status).toBe(200)
    const fleetItem = (fleet.body.items as any[]).find(i => i.ticketId === tid)
    expect(fleetItem?.runnerId).toBe('agy')
    expect(fleetItem?.permissionMode).toBe('bypassPermissions')

    // 4. steer 切换 permissionMode 为 auto
    const steered = await api(`/workbench/tickets/${encodeURIComponent(tid)}/steer`, {
      method: 'POST',
      body: JSON.stringify({ text: '切到自动模式继续', mode: 'follow_up', permissionMode: 'auto' }),
    })
    expect(steered.status).toBe(200)
    const detailAfterSteer = await api(`/tickets/${encodeURIComponent(tid)}`)
    expect(detailAfterSteer.body.permissionMode).toBe('auto')

    // 5. reply 切换 permissionMode 为 plan
    const replied = await api(`/tickets/${encodeURIComponent(tid)}/reply`, {
      method: 'POST',
      body: JSON.stringify({ text: '只做规划不改文件', permissionMode: 'plan' }),
    })
    expect(replied.status).toBe(200)
    const detailAfterReply = await api(`/tickets/${encodeURIComponent(tid)}`)
    expect(detailAfterReply.body.permissionMode).toBe('plan')

    // 6. handoff 切换到 claude-code 并恢复 bypassPermissions；再切到 script 时必须清除 AI 权限不残留
    const handoff = await api(`/workbench/tickets/${encodeURIComponent(tid)}/handoff`, {
      method: 'POST',
      body: JSON.stringify({ toRunnerId: 'claude-code', permissionMode: 'bypassPermissions', startNow: false }),
    })
    expect(handoff.status).toBe(200)
    const fleetAfterHandoff = await api('/workbench/fleet')
    const handedItem = (fleetAfterHandoff.body.items as any[]).find(i => i.ticketId === tid)
    expect(handedItem?.runnerId).toBe('claude-code')
    expect(handedItem?.permissionMode).toBe('bypassPermissions')

    const handoffScript = await api(`/workbench/tickets/${encodeURIComponent(tid)}/handoff`, {
      method: 'POST',
      body: JSON.stringify({ toRunnerId: 'script', startNow: false, forkIfEnded: false }),
    })
    expect(handoffScript.status).toBe(200)
    expect(handoffScript.body.forked).toBe(false)
    const detailAfterScriptHandoff = await api(`/tickets/${encodeURIComponent(tid)}`)
    expect(detailAfterScriptHandoff.body.runnerId).toBe('script')
    expect(detailAfterScriptHandoff.body.permissionMode).toBeUndefined()

    // 7. compare 并行派发 claude-code vs agy 且携带 bypassPermissions
    const cmp = await api('/workbench/compare', {
      method: 'POST',
      body: JSON.stringify({
        prompt: '对比实现同一个工具函数',
        runners: ['claude-code', 'agy'],
        permissionMode: 'bypassPermissions',
      }),
    })
    expect(cmp.status).toBe(200)
    expect(cmp.body.tickets).toHaveLength(2)
    for (const tk of cmp.body.tickets as Array<{ ticketId: string }>) {
      const d = await api(`/tickets/${encodeURIComponent(tk.ticketId)}`)
      expect(d.body.permissionMode).toBe('bypassPermissions')
    }

    // 8. /api/hub/launch 支持指定 agy、thinkingLevel 与 permissionMode=bypassPermissions
    const hubLaunch = await api('/hub/launch', {
      method: 'POST',
      body: JSON.stringify({
        prompt: 'AGY 兼容性与全权限验证任务',
        runnerId: 'agy',
        thinkingLevel: 'xhigh',
        permissionMode: 'bypassPermissions',
      }),
    })
    expect(hubLaunch.status).toBe(200)
    expect(hubLaunch.body.ticketId).toBeTruthy()
    const hd = await api(`/tickets/${encodeURIComponent(hubLaunch.body.ticketId)}`)
    expect(hd.status).toBe(200)
    expect(hd.body.permissionMode).toBe('bypassPermissions')
    expect(hd.body.thinkingLevel).toBe('xhigh')
  }, 30_000)
})
