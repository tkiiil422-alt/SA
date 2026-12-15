/**
 * R1 + R3 工作台参数全链路透传、思考等级映射、自定义宿主机目录安全边界与 API 作用域集成测试。
 */
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Ticket, Trigger } from '../src/core/model.ts'
import { parseConfig } from '../src/config.ts'
import { createRuntime, type Runtime } from '../src/runtime.ts'
import { TicketLaunchPrefsStore } from '../src/executor/launch-prefs.ts'
import { RunnerRegistry, type RunnerAdapter } from '../src/executor/runner.ts'
import { ActivityLog } from '../src/executor/activity.ts'
import { MultiRunnerExecutor, estimateOfficialCliCostUsd, stripTicketInstructionWrapper } from '../src/executor/runner-executor.ts'
import {
  buildClaudeCliArgs,
  buildOpenCodeCliArgs,
  clearOpenCodeModelsCache,
  ClaudeCodeRunner,
  discoverOpenCodeModels,
  OpenCodeRunner,
  stripJsoncComments,
} from '../src/executor/adapters.ts'
import { buildCodexCliArgs, CodexRunner, mapCodexReasoningEffort } from '../src/executor/codex-runner.ts'
import { launchArgs, resolvePiThinkingLevel } from '../src/executor/pi-models.ts'
import { listSafeSubdirs, validateCustomDir } from '../src/shared/path-guard.ts'
import { apiKeyAllowsRoute } from '../src/admin/api-keys.ts'
import { EventLog } from '../src/ledger/events.ts'
import { Ledger } from '../src/ledger/ledger.ts'

const FAKE_PI = fileURLToPath(new URL('./fixtures/fake-pi.mjs', import.meta.url))
const PI_CONTAINER_SH = fileURLToPath(new URL('../deploy/pi-container.sh', import.meta.url))
process.env.SA_BACKUP_DIR = mkdtempSync(join(tmpdir(), 'sa-wb-params-backups-'))

const dirs: string[] = []
const runtimes: Runtime[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const rt of runtimes.splice(0)) {
    try { await rt.stop() } catch { /* ignore */ }
  }
  for (const d of dirs.splice(0)) {
    try { rmSync(d, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }) } catch { /* ignore EBUSY on Windows */ }
  }
})

async function createTestRuntime(extraEnv: Record<string, string> = {}) {
  const stateDir = makeTempDir('sa-wb-params-state-')
  const runtime = await createRuntime(parseConfig({
    stateDir,
    maxSlots: 4,
    operatorId: 'operator',
    launcher: {
      command: process.execPath,
      args: [FAKE_PI],
      env: { FAKE_PI_REPORT_READY: '1', FAKE_PI_RUN_MS: '120', ...extraEnv },
    },
    policy: { policy: { sources: { cli: { allowed: [{ id: 'operator', name: 'Operator' }] } } }, eval: { mode: 'auto' } },
  }))
  runtimes.push(runtime)
  const token = readFileSync(join(stateDir, 'cli-token'), 'utf8').trim()
  const base = runtime.adminUrl

  const call = async (method: string, path: string, body?: unknown, authToken = token) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${authToken}`,
        ...(body !== undefined ? { 'content-type': 'application/json', 'x-sa-request': '1' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
    const text = await res.text()
    let json: any
    try { json = text ? JSON.parse(text) : undefined } catch { json = text }
    return { status: res.status, json }
  }

  return { stateDir, runtime, token, base, call }
}

describe('R1 + R3 工作台参数全链路与安全边界', () => {
  it('TicketLaunchPrefsStore 支持 triggerId 登记、bindTicket、更新、24h 孤儿清理与历史回退', () => {
    const db = new DatabaseSync(':memory:')
    let fakeNow = Date.parse('2026-12-08T10:00:00.000Z')
    const store = new TicketLaunchPrefsStore(db, { now: () => new Date(fakeNow) })

    // 1. triggerId 登记与绑定工单
    store.setByTrigger({
      triggerId: 'trg_1',
      runnerId: 'claude-code',
      model: 'sonnet',
      thinkingLevel: 'high',
      customDir: '/tmp/demo-app',
    })
    store.bindTicket('trg_1', 'tk_1')
    expect(store.getEffective('tk_1')).toEqual({
      runnerId: 'claude-code',
      model: 'sonnet',
      thinkingLevel: 'high',
      customDir: '/tmp/demo-app',
    })

    // 2. 更新模型/思考等级，以及显式传入 null 清除模型覆盖
    store.updateByTicketId('tk_1', { runnerId: 'pi', model: null, thinkingLevel: 'medium' })
    expect(store.getEffective('tk_1')).toEqual({
      runnerId: 'pi',
      thinkingLevel: 'medium',
      customDir: '/tmp/demo-app',
    })

    // 3. 24h 清理未建单孤儿 trigger
    store.setByTrigger({ triggerId: 'trg_orphan', runnerId: 'codex', model: 'gpt-5.4' })
    fakeNow += 25 * 60 * 60 * 1000
    const cleaned = store.cleanupOrphans()
    expect(cleaned).toBe(1)
    expect(store.getByTriggerId('trg_orphan')).toBeUndefined()
    expect(store.getByTicketId('tk_1')).toBeDefined()

    // 4. 删除工单同步删除偏好；无记录的历史工单平滑回退默认 { runnerId: 'pi' }
    store.deleteByTicketId('tk_1', 'trg_1')
    expect(store.getByTicketId('tk_1')).toBeUndefined()
    expect(store.getEffective('tk_legacy_no_prefs')).toEqual({ runnerId: 'pi' })
    db.close()
  })

  it('各执行器思考等级参数映射（Pi / ClaudeCode / Codex / OpenCode）与未知 flag 自动降级重跑', async () => {
    const dir = makeTempDir('sa-thinking-args-')

    // 1. Pi：支持 thinkingLevelMap 映射与 max->xhigh 兜底，launchArgs 写入 --thinking
    expect(resolvePiThinkingLevel('off')).toBe('off')
    expect(resolvePiThinkingLevel('max')).toBe('xhigh')
    expect(resolvePiThinkingLevel('xhigh', { xhigh: null, high: 'high' })).toBe('high')
    const piArgs = launchArgs(['--provider', 'old', '--thinking', 'low'], { provider: 'openai', model: 'gpt-5.4' }, true, 'high')
    expect(piArgs).toEqual(['--provider', 'sa-openai', '--model', 'gpt-5.4', '--thinking', 'high', '--continue'])

    // 2. ClaudeCode：off 省略 --effort；minimal/low -> low；xhigh -> xhigh；max -> max（实测 claude 2.1.337 原生支持 xhigh）
    const claudeOff = buildClaudeCliArgs({ id: 'c_off', cwd: dir, model: 'sonnet', thinkingLevel: 'off' }, 'hi')
    expect(claudeOff).not.toContain('--effort')
    const claudeLow = buildClaudeCliArgs({ id: 'c_low', cwd: dir, thinkingLevel: 'minimal' }, 'hi')
    expect(claudeLow.slice(claudeLow.indexOf('--effort'), claudeLow.indexOf('--effort') + 2)).toEqual(['--effort', 'low'])
    const claudeXhigh = buildClaudeCliArgs({ id: 'c_xhigh', cwd: dir, thinkingLevel: 'xhigh' }, 'hi')
    expect(claudeXhigh.slice(claudeXhigh.indexOf('--effort'), claudeXhigh.indexOf('--effort') + 2)).toEqual(['--effort', 'xhigh'])
    const claudeMax = buildClaudeCliArgs({ id: 'c_max', cwd: dir, thinkingLevel: 'max' }, 'hi')
    expect(claudeMax.slice(claudeMax.indexOf('--effort'), claudeMax.indexOf('--effort') + 2)).toEqual(['--effort', 'max'])

    // 3. Codex：-c model_reasoning_effort=... 必须追加在 ['exec', ...sub, '--json', ...] 之后（保持前序切片兼容）
    expect(mapCodexReasoningEffort('off')).toBe('minimal')
    expect(mapCodexReasoningEffort('max')).toBe('xhigh')
    const codexExec = buildCodexCliArgs({ id: 'x1', cwd: dir, model: 'gpt-5.4', thinkingLevel: 'high' }, '修 Bug')
    expect(codexExec.slice(0, 3)).toEqual(['exec', '--json', '--skip-git-repo-check'])
    expect(codexExec.indexOf('-c')).toBeGreaterThan(codexExec.indexOf('--json'))
    expect(codexExec).toContain('model_reasoning_effort=high')

    const codexResume = buildCodexCliArgs({ id: 'x2', cwd: dir, resumeSessionId: 'th_1', thinkingLevel: 'max' }, '继续')
    expect(codexResume.slice(0, 4)).toEqual(['exec', 'resume', 'th_1', '--json'])
    expect(codexResume.indexOf('-c')).toBeGreaterThan(codexResume.indexOf('--json'))
    expect(codexResume).toContain('model_reasoning_effort=xhigh')

    const codexReview = buildCodexCliArgs({ id: 'x3', cwd: dir, reviewMode: true, thinkingLevel: 'off' }, '审查')
    expect(codexReview.slice(0, 3)).toEqual(['exec', 'review', '--json'])
    expect(codexReview).toContain('model_reasoning_effort=minimal')

    // 4. OpenCode：off 跳过 --thinking 与 --variant；其余透传 --thinking 与 --variant
    const ocOff = buildOpenCodeCliArgs({ id: 'o_off', cwd: dir, thinkingLevel: 'off' }, 'test')
    expect(ocOff).not.toContain('--thinking')
    expect(ocOff).not.toContain('--variant')
    const ocHigh = buildOpenCodeCliArgs({ id: 'o_high', cwd: dir, thinkingLevel: 'high' }, 'test')
    expect(ocHigh.slice(0, 6)).toEqual(['run', '--format', 'json', '--thinking', '--variant', 'high'])

    // 5. 未知 CLI flag 报错时自动去掉新增思考参数重试一次（在 cwd 放置同名 exec 脚本供 node 直接加载，跨平台无 .cmd EINVAL 问题）
    const flagLog = join(dir, 'codex-args.json')
    writeFileSync(join(dir, 'exec'), `
      const fs = require('fs');
      const args = process.argv.slice(2);
      fs.appendFileSync(${JSON.stringify(flagLog)}, JSON.stringify(args) + '\\n');
      if (args.includes('-c')) {
        console.error('error: unknown configuration model_reasoning_effort');
        process.exit(2);
      }
      console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: '降级重试成功' } }));
    `, 'utf8')
    const codexRunner = new CodexRunner({ command: process.execPath })
    const res = await codexRunner.runOnce({ id: 'r_fb', cwd: dir, prompt: 'check', thinkingLevel: 'high' })
    expect(res.ok).toBe(true)
    expect(res.stdout).toContain('降级重试成功')
    const calls = readFileSync(flagLog, 'utf8').trim().split('\n').map(l => JSON.parse(l) as string[])
    expect(calls).toHaveLength(2)
    expect(calls[0]).toContain('-c')
    expect(calls[1]).not.toContain('-c')
    expect(codexRunner.capabilities().supportsThinking).toBe(true)
    expect(new ClaudeCodeRunner().capabilities().thinkingLevels).toEqual(['off', 'low', 'medium', 'high', 'xhigh', 'max'])
    expect(new OpenCodeRunner().capabilities().supportsCustomDir).toBe(true)
  })

  it('validateCustomDir 与 listSafeSubdirs 严格拦截敏感系统目录、SA_STATE_DIR、凭据目录、vault 文件与软链接逃逸', () => {
    const root = makeTempDir('sa-pathguard-')
    const homeDir = join(root, 'home')
    const stateDir = join(root, 'state')
    const wsRoot = join(root, 'workspaces')
    const okRepo = join(homeDir, 'projects', 'demo-repo')
    const sshDir = join(homeDir, '.ssh')
    const cfgSuper = join(homeDir, '.config', 'superagent')
    const vaultDir = join(homeDir, 'has-vault')

    mkdirSync(join(okRepo, '.git'), { recursive: true })
    mkdirSync(sshDir, { recursive: true })
    mkdirSync(cfgSuper, { recursive: true })
    mkdirSync(join(stateDir, 'sub'), { recursive: true })
    mkdirSync(wsRoot, { recursive: true })
    mkdirSync(vaultDir, { recursive: true })
    writeFileSync(join(vaultDir, 'vault.json'), '{}', 'utf8')

    const opts = { stateDir, homeDir, workspaceRoot: wsRoot }

    // 1. 合法项目目录通过并标注 hasGit
    const okRes = validateCustomDir(okRepo, opts)
    expect(okRes.ok).toBe(true)
    const listed = listSafeSubdirs(join(homeDir, 'projects'), opts)
    expect(listed.ok).toBe(true)
    if (listed.ok) {
      expect(listed.data.items.some(i => i.name === 'demo-repo' && i.hasGit)).toBe(true)
    }

    // 2. 黑名单目录必须拒绝（含 $HOME 本身与 SA_STATE_DIR 任意祖先目录）
    for (const bad of ['/etc', homeDir, dirname(stateDir), sshDir, cfgSuper, stateDir, join(stateDir, 'sub'), vaultDir, '/']) {
      const r = validateCustomDir(bad, opts)
      expect(r.ok).toBe(false)
      if (!r.ok) expect(r.code).toBe('forbidden')
    }
    if (process.platform === 'win32') {
      const rootDrive = resolve(root).slice(0, 3)
      const rDrive = validateCustomDir(rootDrive, opts)
      expect(rDrive.ok).toBe(false)
    }

    // 2b. listSafeSubdirs 允许浏览 $HOME 但标记 canSelect=false 并附带 browseOnlyReason
    const homeList = listSafeSubdirs(homeDir, opts)
    expect(homeList.ok).toBe(true)
    if (homeList.ok) {
      expect(homeList.data.canSelect).toBe(false)
      expect(homeList.data.browseOnlyReason).toBeTruthy()
      const projSub = homeList.data.items.find(i => i.name === 'projects')
      expect(projSub?.canSelect).toBe(true)
      // 不得暴露 stateDir 进入浏览列表
      expect(homeList.data.items.some(i => i.path === stateDir)).toBe(false)
    }

    // 3. 软链接逃逸测试（link -> ~/.ssh 或 stateDir）
    const escapeLink = join(homeDir, 'projects', 'escape-ssh')
    let symlinkCreated = false
    try {
      symlinkSync(sshDir, escapeLink, process.platform === 'win32' ? 'junction' : 'dir')
      symlinkCreated = true
    } catch {
      symlinkCreated = false
    }
    if (symlinkCreated) {
      const escRes = validateCustomDir(escapeLink, opts)
      expect(escRes.ok).toBe(false)
      if (!escRes.ok) expect(escRes.code).toBe('forbidden')

      const parentList = listSafeSubdirs(join(homeDir, 'projects'), opts)
      expect(parentList.ok).toBe(true)
      if (parentList.ok) {
        expect(parentList.data.items.some(i => i.name === 'escape-ssh')).toBe(false)
      }
    }
  })

  it('api-keys 作用域允许 admin/read/tickets 访问 GET /system/dirs，拒绝未授权作用域', () => {
    expect(apiKeyAllowsRoute(['admin'], '/system/dirs', 'GET')).toBe(true)
    expect(apiKeyAllowsRoute(['read'], '/system/dirs', 'GET')).toBe(true)
    expect(apiKeyAllowsRoute(['tickets'], '/system/dirs', 'GET')).toBe(true)
    expect(apiKeyAllowsRoute(['projects'], '/system/dirs', 'GET')).toBe(false)
    expect(apiKeyAllowsRoute(['director'], '/system/dirs', 'GET')).toBe(false)
    expect(apiKeyAllowsRoute(['read'], '/system/dirs', 'POST')).toBe(false)
  })

  it('HTTP 全链路：POST /api/tickets、reply、steer、handoff、compare、/api/system/dirs、/api/models、/api/runners 与 /api/tickets/:id 元数据回显', async () => {
    const customProjectDir = makeTempDir('sa-custom-workdir-')
    writeFileSync(join(customProjectDir, 'README.md'), '# Demo', 'utf8')
    const envLog = join(makeTempDir('sa-pi-envlog-'), 'env.jsonl')
    const rt = await createTestRuntime({ FAKE_PI_ENV_LOG: envLog })

    // 1. GET /api/models 与 GET /api/runners 新增字段校验
    const modelsRes = await rt.call('GET', '/api/models')
    expect(modelsRes.status).toBe(200)
    expect(Array.isArray(modelsRes.json.items)).toBe(true)
    expect(modelsRes.json.items[0]).toHaveProperty('supportsThinking')

    const runnersRes = await rt.call('GET', '/api/runners')
    expect(runnersRes.status).toBe(200)
    const claudeDesc = runnersRes.json.items.find((r: any) => r.id === 'claude-code')
    const codexDesc = runnersRes.json.items.find((r: any) => r.id === 'codex')
    expect(claudeDesc).toMatchObject({
      supportsThinking: true,
      supportsCustomDir: true,
    })
    expect(claudeDesc.recommendedModels.some((m: any) => m.id === 'sonnet')).toBe(true)
    expect(codexDesc.recommendedModels.some((m: any) => m.id === 'gpt-5.4')).toBe(true)

    // 2. GET /api/system/dirs 正常目录 & 黑名单目录拒绝 & API Key 权限
    const dirOk = await rt.call('GET', `/api/system/dirs?path=${encodeURIComponent(customProjectDir)}`)
    expect(dirOk.status).toBe(200)
    expect(dirOk.json.current).toBeTruthy()
    expect(Array.isArray(dirOk.json.presets)).toBe(true)

    const dirStateBlocked = await rt.call('GET', `/api/system/dirs?path=${encodeURIComponent(rt.stateDir)}`)
    expect(dirStateBlocked.status).toBe(403)
    const dirEtcBlocked = await rt.call('GET', `/api/system/dirs?path=${encodeURIComponent('/etc')}`)
    expect(dirEtcBlocked.status).toBe(403)

    const createdTicketsKey = await rt.call('POST', '/api/api-keys', { name: 'tickets-only', scopes: ['tickets'] })
    expect(createdTicketsKey.status).toBe(201)
    const createdProjectsKey = await rt.call('POST', '/api/api-keys', { name: 'projects-only', scopes: ['projects'] })
    expect(createdProjectsKey.status).toBe(201)
    expect((await rt.call('GET', `/api/system/dirs?path=${encodeURIComponent(customProjectDir)}`, undefined, createdTicketsKey.json.key)).status).toBe(200)
    expect((await rt.call('GET', `/api/system/dirs?path=${encodeURIComponent(customProjectDir)}`, undefined, createdProjectsKey.json.key)).status).toBe(403)

    // 3. customDir 与 projectId 互斥校验 + 敏感目录拒绝
    const conflictCreate = await rt.call('POST', '/api/tickets', {
      text: '测试互斥',
      projectId: 'p_demo123',
      customDir: customProjectDir,
    })
    expect(conflictCreate.status).toBe(400)
    expect(JSON.stringify(conflictCreate.json)).toContain('不能同时使用')

    const blockedCreate = await rt.call('POST', '/api/tickets', {
      text: '测试敏感目录拦截',
      customDir: rt.stateDir,
    })
    expect(blockedCreate.status).toBe(400)

    // 4. 外部 CLI 原生模型名（sonnet / gpt-5.4）在新建、追问、steer 中不再被 parseRef 拦截
    const extTicket = await rt.call('POST', '/api/tickets', {
      text: '使用 claude-code 原生模型实现模块',
      runnerId: 'claude-code',
      model: 'sonnet',
      thinkingLevel: 'high',
      customDir: customProjectDir,
    })
    expect(extTicket.status).toBe(200)
    const extId = extTicket.json.ticketId as string
    expect(extId).toBeTruthy()

    const extDetail = await rt.call('GET', `/api/tickets/${encodeURIComponent(extId)}`)
    expect(extDetail.status).toBe(200)
    expect(extDetail.json.runnerId).toBe('claude-code')
    expect(extDetail.json.thinkingLevel).toBe('high')
    expect(extDetail.json.cwd).toBeTruthy()

    // 追问切换原生模型与思考等级不被 parseRef 拦截
    const replyExt = await rt.call('POST', `/api/tickets/${encodeURIComponent(extId)}/reply`, {
      text: '切换到 opus 并提高思考等级',
      model: 'opus',
      thinkingLevel: 'max',
    })
    expect(replyExt.status).toBe(200)

    // steer 切换模型与思考等级
    const steerExt = await rt.call('POST', `/api/workbench/tickets/${encodeURIComponent(extId)}/steer`, {
      text: '改为 gpt-5.4 口径继续',
      mode: 'steer',
      model: 'gpt-5.4',
      thinkingLevel: 'medium',
    })
    expect(steerExt.status).toBe(200)

    const detailAfterSteer = await rt.call('GET', `/api/tickets/${encodeURIComponent(extId)}`)
    expect(detailAfterSteer.json.thinkingLevel).toBe('medium')

    // 5. 从外部 CLI handoff 切回 pi 时自动清除旧原生模型名，不引发 InvalidModelError
    const handoffToPi = await rt.call('POST', `/api/workbench/tickets/${encodeURIComponent(extId)}/handoff`, {
      toRunnerId: 'pi',
      model: 'sonnet',
      thinkingLevel: 'high',
      startNow: true,
      forkIfEnded: true,
    })
    expect(handoffToPi.status).toBe(200)
    const piTicketId = (handoffToPi.json.ticketId as string) || extId
    const piDetail = await rt.call('GET', `/api/tickets/${encodeURIComponent(piTicketId)}`)
    expect(piDetail.status).toBe(200)
    expect(piDetail.json.runnerId).toBe('pi')
    expect(piDetail.json.thinkingLevel).toBe('high')
    // 模型已回退为合法网关 ref，而非残留原生模型 sonnet
    expect(piDetail.json.model.ref).toContain('/')

    // 6. 新建 Pi 工单校验 thinkingLevel 与 SA_CUSTOM_WORKDIR 注入
    const piCustom = await rt.call('POST', '/api/tickets', {
      text: '验证 Pi 自定义目录与思考等级透传',
      runnerId: 'pi',
      thinkingLevel: 'high',
      customDir: customProjectDir,
    })
    expect(piCustom.status).toBe(200)
    const piCustomId = piCustom.json.ticketId as string
    const deadline = Date.now() + 5000
    while (Date.now() < deadline) {
      try {
        const lines = readFileSync(envLog, 'utf8').trim().split('\n').filter(Boolean)
        if (lines.some(l => l.includes('--thinking'))) break
      } catch { /* wait */ }
      await new Promise(r => setTimeout(r, 40))
    }
    const piDetailCustom = await rt.call('GET', `/api/tickets/${encodeURIComponent(piCustomId)}`)
    expect(piDetailCustom.json.thinkingLevel).toBe('high')
    expect(piDetailCustom.json.cwd).toBeTruthy()
    if (readFileSync(envLog, 'utf8').trim()) {
      const lastLaunch = JSON.parse(readFileSync(envLog, 'utf8').trim().split('\n').at(-1)!) as { args: string[] }
      expect(lastLaunch.args).toContain('--thinking')
      expect(lastLaunch.args).toContain('high')
    }

    // 7. POST /api/workbench/compare 互斥校验与参数透传
    const cmpConflict = await rt.call('POST', '/api/workbench/compare', {
      prompt: '对比测试',
      runners: ['claude-code', 'codex'],
      projectId: 'p_abc123',
      customDir: customProjectDir,
    })
    expect(cmpConflict.status).toBe(400)

    const cmpOk = await rt.call('POST', '/api/workbench/compare', {
      prompt: '在自定义目录对比执行',
      runners: ['claude-code', 'codex'],
      model: 'gpt-5.4',
      thinkingLevel: 'high',
      customDir: customProjectDir,
    })
    expect(cmpOk.status).toBe(200)
    expect(cmpOk.json.tickets).toHaveLength(2)
    for (const tk of cmpOk.json.tickets as Array<{ ticketId: string; runnerId: string }>) {
      const td = await rt.call('GET', `/api/tickets/${encodeURIComponent(tk.ticketId)}`)
      expect(td.json.runnerId).toBe(tk.runnerId)
      expect(td.json.thinkingLevel).toBe('high')
      expect(td.json.cwd).toBeTruthy()
    }

    // 8. 混选 ['claude-code', 'pi'] + 不兼容 model:'sonnet' 时预校验返回 400 且不残留半截工单；传 models 映射时正常创建
    const beforeCount = (await rt.call('GET', '/api/tickets?status=all&limit=200')).json.total as number
    const cmpBadMixed = await rt.call('POST', '/api/workbench/compare', {
      prompt: '混选预校验拦截测试',
      runners: ['claude-code', 'pi'],
      model: 'sonnet',
    })
    expect(cmpBadMixed.status).toBe(400)
    const afterBadCount = (await rt.call('GET', '/api/tickets?status=all&limit=200')).json.total as number
    expect(afterBadCount).toBe(beforeCount)

    const defaultPiRef = modelsRes.json.default as string
    const cmpMixedModels = await rt.call('POST', '/api/workbench/compare', {
      prompt: '混选分引擎模型映射对比',
      runners: ['claude-code', 'pi'],
      models: { 'claude-code': 'sonnet', pi: defaultPiRef },
      thinkingLevel: 'medium',
    })
    expect(cmpMixedModels.status).toBe(200)
    expect(cmpMixedModels.json.tickets).toHaveLength(2)

    // 9. pi（带 customDir）建单后 handoff 切至 codex（未传 model）且 startNow=false：继承 customDir、清除旧 Pi 模型并停止运行中工单
    const piForHandoff = await rt.call('POST', '/api/tickets', {
      text: 'Pi 交接给 Codex 测试',
      runnerId: 'pi',
      model: defaultPiRef,
      thinkingLevel: 'high',
      customDir: customProjectDir,
    })
    expect(piForHandoff.status).toBe(200)
    const piHoId = piForHandoff.json.ticketId as string
    const hoCodex = await rt.call('POST', `/api/workbench/tickets/${encodeURIComponent(piHoId)}/handoff`, {
      toRunnerId: 'codex',
      startNow: false,
      forkIfEnded: false,
    })
    expect(hoCodex.status).toBe(200)
    expect(hoCodex.json.fromRunnerId).toBe('pi')
    expect(hoCodex.json.toRunnerId).toBe('codex')
    const tdAfterHo = await rt.call('GET', `/api/tickets/${encodeURIComponent(piHoId)}`)
    expect(tdAfterHo.status).toBe(200)
    expect(tdAfterHo.json.runnerId).toBe('codex')
    expect(tdAfterHo.json.cwd).toBeTruthy()
    // 确认旧 Pi 模型已清空，不再回显 defaultPiRef
    expect(tdAfterHo.json.model.ref).toBe('')
    expect(tdAfterHo.json.model.ref).not.toBe(defaultPiRef)

    // 10. GET /api/system/dirs 对 $HOME 本身返回 200 但 canSelect=false + browseOnlyReason
    const homeResp = await rt.call('GET', '/api/system/dirs')
    expect(homeResp.status).toBe(200)
    expect(homeResp.json.canSelect).toBe(false)
    expect(homeResp.json.browseOnlyReason).toBeTruthy()
  }, 30_000)

  it('MultiRunnerExecutor.runTicket 并发抢占竞态回归：旧回合被人工中断退出时不覆盖新回合 model 与状态', async () => {
    const wsRoot = makeTempDir('sa-mre-race-ws-')
    const db = new DatabaseSync(':memory:')
    const ledger = new Ledger(db)
    const events = new EventLog(db)
    const activity = new ActivityLog(undefined, db)

    let runIdx = 0
    let releaseFirst!: () => void
    let firstStartedResolve!: () => void
    const firstGate = new Promise<void>(r => { releaseFirst = r })
    const firstStarted = new Promise<void>(r => { firstStartedResolve = r })
    let secondStartedResolve!: () => void
    const secondStarted = new Promise<void>(r => { secondStartedResolve = r })

    const adapter: RunnerAdapter = {
      id: 'codex',
      name: 'Mock Codex',
      kind: 'agent',
      available: () => true,
      async runOnce(input) {
        runIdx += 1
        if (runIdx === 1) {
          firstStartedResolve()
          await firstGate
          // 旧回合被中止后延迟返回旧模型名，不应覆盖新回合的 model/status
          return { ok: false, runnerId: 'codex', exitCode: 130, stdout: '', stderr: 'aborted', durationMs: 20, costUsd: 0, artifacts: [], cancelled: true, model: 'old-stale-model' }
        }
        secondStartedResolve()
        return { ok: true, runnerId: 'codex', exitCode: 0, stdout: 'new ok', stderr: '', durationMs: 10, costUsd: 0, artifacts: [], model: input.model ?? 'gpt-5.4' }
      },
    }
    const registry = new RunnerRegistry().register(adapter)
    const tk = {
      id: 'tk_race_1',
      title: '并发抢占测试',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      origin: { triggerId: 'trg_race_1', triggerIds: ['trg_race_1'] },
      inputs: [{ id: 'in_r1', kind: 'trigger', triggerId: 'trg_race_1', at: new Date().toISOString() }],
      undelivered: ['in_r1'],
      assignments: [{ id: 'as_r1', state: 'pending', createdAt: new Date().toISOString() }],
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
      getTrigger: () => ({ id: 'trg_race_1', text: 'race test', human: true, at: new Date().toISOString(), threads: [] } as unknown as Trigger),
      getTicket: id => (id === tk.id ? tk : undefined),
      listOpenTickets: () => [tk],
    })

    mre.setSelection('trg_race_1', { runnerId: 'codex', model: 'old-stale-model' })
    mre.start(tk, tk.assignments[0]!)
    await firstStarted

    // 模拟人工触发 handoff/切换至新模型新回合，旧回合被标记 stoppedByUser=true
    mre.handoff(tk.id, 'codex', { model: 'gpt-5.4', note: '抢占新回合' })
    const as2 = { id: 'as_r2', state: 'pending', createdAt: new Date().toISOString() } as any
    tk.assignments.push(as2)
    mre.start(tk, as2)
    await secondStarted
    await vi.waitFor(() => expect(mre.getRunnerMeta(tk.id)?.status).toBe('completed'))

    // 放行旧回合退出，确认不覆写新回合 model 与 completed 状态
    releaseFirst()
    await new Promise(r => setTimeout(r, 30))
    const finalMeta = mre.getRunnerMeta(tk.id)
    expect(finalMeta?.model).toBe('gpt-5.4')
    expect(finalMeta?.status).toBe('completed')

    mre.close()
    db.close()
  })

  it('deploy/pi-container.sh 支持 SA_CUSTOM_WORKDIR 安全挂载至 /workspace/project:rw 且覆盖完整防御校验', () => {
    const raw = readFileSync(PI_CONTAINER_SH, 'utf8')
    expect(raw.includes('\r')).toBe(false)
    expect(raw).toContain('SA_CUSTOM_WORKDIR')
    expect(raw).toContain('SA_CUSTOM_WORKDIR="${SA_CUSTOM_WORKDIR%/}"')
    expect(raw).toContain('[[ "$SA_CUSTOM_WORKDIR" != *:* ]]')
    expect(raw).toContain('realpath -e "$SA_CUSTOM_WORKDIR"')
    expect(raw).toContain('! -L "$SA_CUSTOM_WORKDIR"')
    expect(raw).toContain('"$CUSTOM_DIR" == "$HOME_REAL"')
    expect(raw).toContain('"$STATE_REAL" == "$CUSTOM_DIR"/*')
    expect(raw).toContain('--volume "$CUSTOM_DIR:/workspace/project:rw"')
    expect(raw).toContain('.config/superagent')
    expect(raw).toContain('SA_STATE_DIR')
    expect(raw).toContain('vault.sqlite')
    expect(raw).toContain('vault.env')

    const bash = spawnSync('bash', ['-n', PI_CONTAINER_SH], { encoding: 'utf8' })
    if (bash.error === undefined) {
      expect(bash.status).toBe(0)
    }
  })

  it('stripTicketInstructionWrapper 正确剥离重开/换模/停滞/追问系统英文前缀且保留真实指令', () => {
    expect(
      stripTicketInstructionWrapper(
        'This ticket ended earlier (completed). A person reopened it with a new instruction; continue in the same workspace and report ready when it is done.\n\nInstruction: 看下实盘模块',
      ),
    ).toBe('看下实盘模块')

    expect(
      stripTicketInstructionWrapper(
        'A person switched the model for this ticket and sent a new instruction; continue from where the workspace is now.\n\nInstruction: 第一行\n第二行',
      ),
    ).toBe('第一行\n第二行')

    expect(
      stripTicketInstructionWrapper(
        'Your last turn stopped (failed). A person sent a new instruction; continue from where the workspace is now.\n\nInstruction: 修复测试',
      ),
    ).toBe('修复测试')

    expect(
      stripTicketInstructionWrapper('A person sent a new instruction on this ticket: 补充文档说明'),
    ).toBe('补充文档说明')

    expect(stripTicketInstructionWrapper('直接查看工作区日志')).toBe('直接查看工作区日志')
  })

  it('stripJsoncComments / discoverOpenCodeModels 正确解析 JSONC 注释与免费模型排序，且 mtime 变更即时失效及免费模型计费为 0', () => {
    clearOpenCodeModelsCache()
    const cfgDir = makeTempDir('sa-oc-cfg-')
    const dataDir = makeTempDir('sa-oc-data-')
    const rawJsonc = `{
      // 行注释不应影响 JSON 解析
      "$schema": "https://opencode.ai/config.json",
      /* 块注释也不应破坏 URL 与尾逗号 */
      "model": "opencode/deepseek-v4.1-flash-free",
      "small_model": "opencode/flint-v1.1-free",
      "provider": {
        "g1": {
          "options": { "baseURL": "https://ge2.blueorbit42.top:2083/v1", },
          "models": {
            "gemini-4-neon-task": { "name": "Gemini 4 Neon Task", "reasoning": true, },
          },
        },
      },
    }`
    const parsed = JSON.parse(stripJsoncComments(rawJsonc))
    expect(parsed.model).toBe('opencode/deepseek-v4.1-flash-free')
    expect(parsed.provider.g1.options.baseURL).toBe('https://ge2.blueorbit42.top:2083/v1')

    const jsoncFile = join(cfgDir, 'opencode.jsonc')
    writeFileSync(jsoncFile, rawJsonc, 'utf8')

    const discovered = discoverOpenCodeModels({
      configDir: cfgDir,
      dataDir,
      probeRunner: () => [
        'google/gemini-3.6-flash',
        'opencode/gpt-5.4',
        'opencode/hy4-flash-free',
        'opencode/deepseek-v4.1-flash-free',
        'opencode/flint-v1.1-free',
        'g1/gemini-4-neon-task',
      ].join('\n'),
    })
    // 1. 默认模型置顶，随后 small_model，再是其余 -free 免费模型（去重且带中文免费标签）
    expect(discovered[0]?.id).toBe('opencode/deepseek-v4.1-flash-free')
    expect(discovered[0]?.label).toContain('OpenCode 默认 · 免费')
    expect(discovered[1]?.id).toBe('opencode/flint-v1.1-free')
    expect(discovered[2]?.id).toBe('opencode/hy4-flash-free')
    expect(discovered[2]?.label).toContain('OpenCode 免费')
    expect(discovered.filter(m => m.id === 'opencode/deepseek-v4.1-flash-free')).toHaveLength(1)
    expect(discovered.some(m => m.id === 'g1/gemini-4-neon-task')).toBe(true)
    expect(discovered.some(m => m.id === 'google/gemini-3.6-flash')).toBe(true)

    // 2. 通过 OpenCodeRunner.capabilities() 注入发现器正常透出 recommendedModels
    const runner = new OpenCodeRunner({
      command: 'opencode',
      discoverModels: () => discovered,
    })
    expect(runner.capabilities().recommendedModels[0]?.id).toBe('opencode/deepseek-v4.1-flash-free')

    // 3. 文件内容/mtime 变更后缓存立即失效刷新
    vi.stubEnv('SA_SKIP_OPENCODE_MODEL_PROBE', '1')
    try {
      clearOpenCodeModelsCache()
      const c1 = discoverOpenCodeModels({ configDir: cfgDir, dataDir, ttlMs: 60_000 })
      expect(c1[0]?.id).toBe('opencode/deepseek-v4.1-flash-free')

      writeFileSync(jsoncFile, JSON.stringify({ model: 'opencode/mimo-v2.6-flash-free' }, null, 2), 'utf8')
      const c2 = discoverOpenCodeModels({ configDir: cfgDir, dataDir, ttlMs: 60_000 })
      expect(c2[0]?.id).toBe('opencode/mimo-v2.6-flash-free')
    } finally {
      vi.unstubAllEnvs()
      clearOpenCodeModelsCache()
    }

    // 4. 免费模型 CLI 用量费用估算为 0
    expect(estimateOfficialCliCostUsd('opencode/deepseek-v4.1-flash-free', { inputTokens: 100_000, outputTokens: 5_000 })).toBe(0)
  })
})
