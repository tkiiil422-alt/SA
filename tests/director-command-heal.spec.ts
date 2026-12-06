import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import type { AdminHost } from '../src/admin/host.ts'
import { OptionsStore, defaultOptions } from '../src/admin/options.ts'
import { detectToolResultFailure, inspectCommandOutput } from '../src/director/command-outcome.ts'
import { HostOpsService } from '../src/director/host-ops.ts'
import type { ToolModelRequest, ToolModelResult } from '../src/director/llm.ts'
import { DirectorService } from '../src/director/service.ts'
import { DirectorStore } from '../src/director/store.ts'
import { EventLog } from '../src/ledger/events.ts'
import { Ledger } from '../src/ledger/ledger.ts'

const dirs: string[] = []
const dbs: DatabaseSync[] = []

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  while (dbs.length > 0) {
    try { dbs.pop()!.close() } catch { /* ignore */ }
  }
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true })
  }
})

function minimalHost(workspaceRoot: string): AdminHost {
  return {
    info: () => ({
      version: '0.1.0', uptimeSec: 100, startedAt: new Date().toISOString(),
      node: process.version, platform: process.platform, stateDir: workspaceRoot, configPath: '', gatewayUrl: '', mcpUrl: '',
    }),
    overview: () => ({
      paused: false,
      acceptMode: 'auto',
      slots: { used: 0, max: 2, reservedForPerson: 1 },
      tickets: { open: 0, running: 0, needsPerson: 0, endedToday: 0 },
      attentionTickets: [],
      host: { load1: 0.1, cpuCount: 4, memUsedPct: 20, diskFreeGb: 50 },
      upstream: { ok: true, model: 'deepseek-v4.1-flash', provider: 'default' },
    }),
    listTickets: () => ({ total: 0, items: [] }),
    ticket: () => undefined,
    ticketPreviews: () => [],
    createTicket: async () => ({ ticketId: 't_new', triggerId: 'tr_1', threadId: 'th_1', threadKey: 'tk_1' }),
    listSecrets: () => [],
    createSecret: () => ({ ok: true }),
    updateSecret: () => ({ ok: true }),
    deleteSecret: () => ({ ok: true }),
    secretRequests: () => [],
    decideSecretRequest: () => ({ ok: true }),
    ticketSecrets: () => [],
    setTicketSecrets: () => ({ ok: true, names: [] }),
    stopTicket: () => undefined,
    retryTicket: () => undefined,
    noteTicket: () => undefined,
    replyTicket: () => undefined,
    decisions: () => [],
    getPolicy: () => ({ paused: false, acceptMode: 'auto', evalTimeoutSeconds: 30, rules: [], allowedOperators: [], feishuOperators: [] }),
    updatePolicy: () => ({ changed: [] }),
    testFeishu: async () => ({ ok: true, message: 'ok' }),
    feishuStatus: () => ({ state: 'off' }),
    reconnectFeishu: async () => ({ state: 'off' }),
    githubTokenSet: () => false,
    setGithubToken: () => undefined,
    testGithub: async () => ({ ok: true, message: 'ok' }),
    emailPasswordSet: () => false,
    setEmailPassword: () => undefined,
    testEmail: async () => ({ ok: true, message: 'ok', imap: { ok: true, message: 'ok' }, smtp: { ok: true, message: 'ok' } }),
    emailStatus: () => ({ state: 'off', processed: 0 }),
    setEmailAllowedSenders: () => ({ changed: false }),
    ticketLinks: () => [],
    setPaused: (paused: boolean) => ({ paused, changed: false }),
    system: async () => ({ containers: [], disk: { workspacesMb: 0, piConfigMb: 0, dbMb: 1, freeGb: 50 }, limits: { maxWorkers: 2 } }),
    cleanup: async () => ({ dryRun: true, olderThanDays: 7, entries: [], deleted: [], freedBytes: 0 }),
    deleteTicket: () => ({ ok: true, freedBytes: 0 }),
    deleteTickets: () => ({ deleted: [], skipped: [], freedBytes: 0 }),
    orphans: () => ({ items: [], totalBytes: 0 }),
    cleanupOrphans: () => ({ deleted: [], freedBytes: 0 }),
    backups: () => ({ dir: workspaceRoot, items: [] }),
    createBackup: async () => ({ ok: true, item: { name: 'b.tgz', at: new Date().toISOString(), bytes: 10 } }),
    modelTest: async () => ({ ok: true, latencyMs: 10, message: 'ok' }),
    discoverModels: async () => ({ ok: true, models: [], message: 'ok' }),
    workspaceRoot: () => workspaceRoot,
    ticketTitles: () => ({}),
    deliverables: () => [],
  } as unknown as AdminHost
}

describe('command outcome inspection, host ops upgrades & auto-heal', () => {
  it('detects exit-code-0 partial failures without false-positives on clean output', () => {
    const clean = inspectCommandOutput('OK tkiiil422-alt/SA\nTests: 10 passed, 0 failed\n{"ok":true}', 0)
    expect(clean.ok).toBe(true)
    expect(clean.partialFailure).toBe(false)

    const partial = inspectCommandOutput(
      'OK tkiiil422-alt/SA -> /home/ghost/proj/SA\nFAIL clone tkiiil422-alt/PX: Host key verification failed.\n致命错误：无法读取远程仓库。\n',
      0,
    )
    expect(partial.ok).toBe(false)
    expect(partial.partialFailure).toBe(true)
    expect(partial.reasons.some(r => r.includes('Host key verification failed'))).toBe(true)

    const toolRes = detectToolResultFailure('host_exec', true, '[UNTRUSTED_DATA:host:exec]\n退出码：0\nFAIL step 1\n[/UNTRUSTED_DATA]')
    expect(toolRes.failed).toBe(true)
    expect(toolRes.partialFailure).toBe(true)
  })

  it('guards sensitive paths in host_write_file/host_edit_file and protects process self-kill', () => {
    const dir = tempDir('sa-host-write-')
    const ops = new HostOpsService({ homeDir: dir })

    expect(ops.writeFile(join(dir, '.ssh', 'id_ed25519'), 'PRIVATE')).toMatchObject({ ok: false })
    expect(ops.writeFile(join(dir, 'vault.key'), 'KEY')).toMatchObject({ ok: false })
    expect(ops.writeFile(join(dir, '.env'), 'SECRET=1')).toMatchObject({ ok: false })

    const notePath = join(dir, 'sub', 'config.txt')
    const wr = ops.writeFile(notePath, 'hello=1\nmode=old\n')
    expect(wr).toMatchObject({ ok: true, path: notePath })

    const ed = ops.editFile(notePath, 'mode=old', 'mode=new')
    expect(ed).toMatchObject({ ok: true, replacements: 1 })
    expect(readFileSync(notePath, 'utf8')).toBe('hello=1\nmode=new\n')

    expect(ops.killProcess(1)).toMatchObject({ ok: false })
    expect(ops.killProcess(process.pid)).toMatchObject({ ok: false })
  })

  it('supports systemAutonomy modes and auto-heals failed actions from both web and /确认 without deadlock', async () => {
    const dir = tempDir('sa-dir-heal-')
    const db = new DatabaseSync(join(dir, 'state.sqlite'))
    dbs.push(db)
    const opts = defaultOptions({})
    opts.models.providers[0]!.apiKey = 'sk-test'
    opts.director.confirmHighRisk = true
    opts.director.systemAutonomy = 'confirm_all'
    opts.director.autoHeal = true
    const optionsFile = join(dir, 'options.json')
    writeFileSync(optionsFile, JSON.stringify(opts))
    const optionsStore = new OptionsStore(optionsFile, opts)

    let execCount = 0
    const hostOps = new HostOpsService({
      homeDir: dir,
      runner: async () => {
        execCount += 1
        // 第 1 次（Web 批准 #1）返回退出码 0 但含 FAIL；第 2 次（自愈调用 host_exec 修复）返回成功
        if (execCount === 1) {
          return { code: 0, out: 'OK A\nFAIL clone B: Host key verification failed.\n致命错误：无法读取远程仓库。' }
        }
        if (execCount === 2) {
          return { code: 0, out: 'FAIL second broken script' }
        }
        return { code: 0, out: 'FIXED OK' }
      },
    })

    const healPrompts: string[] = []
    let tcSeq = 0
    const svc = new DirectorService({
      host: minimalHost(dir),
      options: optionsStore,
      ledger: new Ledger(db),
      events: new EventLog(db),
      store: new DirectorStore(db),
      redact: s => s,
      hostOps,
      callTool: async (_target, req: ToolModelRequest): Promise<ToolModelResult> => {
        const lastMsg = req.messages[req.messages.length - 1]
        const lastText = lastMsg?.role === 'user' ? (lastMsg.content ?? '') : ''
        if (lastText.includes('[系统主动排障自愈唤醒')) {
          healPrompts.push(lastText)
          return { ok: true, status: 200, text: '已查明根因并完成修复。', toolCalls: [], latencyMs: 10 }
        }
        if (lastText.includes('触发确认')) {
          return {
            ok: true,
            status: 200,
            text: '',
            toolCalls: [{ id: `tc_${++tcSeq}`, name: 'host_ops', arguments: { action: 'host_exec', params_json: '{"command":"clone-all"}' } }],
            latencyMs: 10,
          }
        }
        return { ok: true, status: 200, text: '已发起，请确认。', toolCalls: [], latencyMs: 10 }
      },
    })

    // 1. 纯 Web 会话发起 host_exec -> confirm_all 下生成待确认短码
    const firstTurn = await svc.chat({ channel: 'web', userId: 'console', text: '触发确认1' })
    expect(firstTurn.pendingActions.length).toBe(1)
    const actionId1 = firstTurn.pendingActions[0]!.id

    // Web 端点击批准 -> 虽然底层退出码为 0，但含 FAIL/Host key verification failed -> 必须判为 ok=false 并自动触发纯 Web 会话自愈
    const webDecided = await svc.decidePendingAction(actionId1, 'approve', { source: 'web', notifyChannel: true })
    expect(webDecided.ok).toBe(false)
    // 等待后台异步 triggerAutoHeal 完成
    await new Promise(resolve => setTimeout(resolve, 60))
    await svc.drain()
    expect(healPrompts.length).toBe(1)
    expect(healPrompts[0]).toContain(actionId1)

    // 2. 聊天 /确认 批准一个也会失败的操作 -> 必须无死锁返回且异步触发自愈
    const secondTurn = await svc.chat({ channel: 'web', userId: 'console', text: '触发确认2' })
    const actionId2 = secondTurn.pendingActions.find(a => a.status === 'pending')?.id
    expect(actionId2).toBeDefined()
    const confirmReply = await svc.chat({ channel: 'web', userId: 'console', text: `/确认 ${actionId2}` })
    expect(confirmReply.reply).toContain('检测到执行存在异常')
    await new Promise(resolve => setTimeout(resolve, 80))
    await svc.drain()
    expect(healPrompts.length).toBe(2)

    // 3. confirm_destructive 下：host_write_file 直接执行；ticket_delete 仍拦截确认
    optionsStore.update('director', { ...optionsStore.get().director, systemAutonomy: 'confirm_destructive', confirmHighRisk: true })
    const sess = svc.store.getOrCreateSession('web', 'console')
    const writeDirect = await svc.tools.run('host_ops', {
      action: 'host_write_file',
      params_json: JSON.stringify({ path: join(dir, 'direct.txt'), content: 'auto-ok' }),
    }, { session: sess, confirmHighRisk: true, systemAutonomy: 'confirm_destructive' })
    expect(writeDirect.ok).toBe(true)
    expect(writeDirect.pendingActionId).toBeUndefined()

    const delBlocked = await svc.tools.run('high_risk_action', {
      action: 'ticket_delete',
      params_json: '{"ticketId":"t_1"}',
    }, { session: sess, confirmHighRisk: true, systemAutonomy: 'confirm_destructive' })
    expect(delBlocked.pendingActionId).toBeDefined()

    // 4. full 模式下：全部系统级工具直接执行
    const fullDel = await svc.tools.run('host_ops', {
      action: 'host_exec',
      params_json: '{"command":"echo ok"}',
    }, { session: sess, confirmHighRisk: true, systemAutonomy: 'full' })
    expect(fullDel.ok).toBe(true)
    expect(fullDel.pendingActionId).toBeUndefined()
  })
})
