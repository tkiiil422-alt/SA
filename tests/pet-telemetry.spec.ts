/**
 * Ghosyn 悬浮宠物升级 — 后端态势聚合、插件 boardSnapshot 隔离缓存、
 * Director 页面上下文注入与活跃思考状态推送回归测试。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { createAdminApi } from '../src/admin/api.ts'
import { AdminAuth } from '../src/admin/auth.ts'
import type { AdminHost } from '../src/admin/host.ts'
import { OptionsStore, defaultOptions } from '../src/admin/options.ts'
import { Vault } from '../src/admin/vault.ts'
import { buildDirectorSystemPrompt } from '../src/director/prompt.ts'
import { DirectorService } from '../src/director/service.ts'
import { DirectorStore } from '../src/director/store.ts'
import { EventLog } from '../src/ledger/events.ts'
import { Ledger } from '../src/ledger/ledger.ts'
import { PluginRegistry } from '../src/plugins/registry.ts'

const dirs: string[] = []
const dbs: DatabaseSync[] = []
const servers: Array<() => Promise<void>> = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  while (servers.length > 0) {
    try { await servers.pop()!() } catch { /* ignore */ }
  }
  while (dbs.length > 0) {
    try { dbs.pop()!.close() } catch { /* ignore */ }
  }
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true })
  }
})

describe('PluginRegistry.collectBoardSnapshots', () => {
  it('caches snapshots within TTL, isolates errors, skips disabled plugins and clears on invalidate', () => {
    const errors: string[] = []
    const registry = new PluginRegistry({ onError: (id, phase) => errors.push(`${id}:${phase}`) })
    let calls = 0
    let enabled = true

    registry.register({
      id: 'missions',
      name: 'Missions',
      description: 'DAG',
      version: '1.0.0',
      enabled: () => enabled,
      boardSnapshot: () => {
        calls += 1
        return { running: calls }
      },
    })
    registry.register({
      id: 'broken',
      name: 'Broken',
      description: 'throws',
      version: '1.0.0',
      boardSnapshot: () => {
        throw new Error('boom')
      },
    })

    const first = registry.collectBoardSnapshots(5_000)
    expect(first.missions).toEqual({ running: 1 })
    expect(first.broken).toBeUndefined()
    expect(errors).toEqual(['broken:boardSnapshot'])

    // TTL 内命中缓存，不重复调用插件钩子
    const second = registry.collectBoardSnapshots(5_000)
    expect(second.missions).toEqual({ running: 1 })
    expect(calls).toBe(1)

    // 主动失效后重新采集
    registry.invalidateBoardSnapshots()
    const third = registry.collectBoardSnapshots(5_000)
    expect(third.missions).toEqual({ running: 2 })
    expect(calls).toBe(2)

    // 停用后立即跳过
    enabled = false
    registry.invalidateBoardSnapshots()
    const fourth = registry.collectBoardSnapshots(5_000)
    expect(fourth.missions).toBeUndefined()
  })
})

describe('Director page context injection & turn state listener', () => {
  it('injects pageLabel and pageRoute into buildDirectorSystemPrompt section 5', () => {
    const dir = makeTempDir('sa-pet-prompt-')
    const db = new DatabaseSync(join(dir, 'p.sqlite'))
    dbs.push(db)
    const store = new DirectorStore(db)
    const session = store.getOrCreateSession('web', 'console')
    store.updateSession(session.id, { focusTicketId: 't_abc123' })
    const refreshed = store.getSession(session.id)!

    const prompt = buildDirectorSystemPrompt({
      channel: 'web',
      nowIso: '2026-12-10T00:00:00.000Z',
      session: refreshed,
      pendingActions: [],
      sessionContext: {
        pageRoute: 'workbench',
        pageLabel: '多引擎工作台 (#abc123)',
      },
    })
    expect(prompt).toContain('主人当前浏览页面：多引擎工作台 (#abc123)（workbench）')
    expect(prompt).toContain('t_abc123')
  })

  it('notifies onTurnStateChange listeners and persists focusTicketId during chat', async () => {
    const dir = makeTempDir('sa-pet-dir-')
    const db = new DatabaseSync(join(dir, 'director.sqlite'))
    dbs.push(db)
    const store = new DirectorStore(db)
    const ledger = new Ledger(db)
    const events = new EventLog(db)
    const options = new OptionsStore(join(dir, 'options.json'), defaultOptions({}))
    options.update('director', { ...options.get().director, debounceMs: 0 })

    let observedBusyDuringCall = -1
    let capturedSystemPrompt = ''
    const turnChangeEvents: number[] = []

    const fakeHost = {
      overview: () => ({
        slots: { used: 0, max: 3, reservedForPerson: 1 },
        tickets: { open: 0, running: 0, needsPerson: 0, endedToday: 0 },
        usage: { todayUsd: 0, todayCalls: 0, monthUsd: 0 },
        upstream: { ok: true, model: 'test-model', provider: 'p_test' },
        alerts: [],
      }),
      listTickets: () => ({ items: [], total: 0 }),
      getTicket: () => undefined,
      secretRequests: () => [],
    } as unknown as AdminHost

    const director = new DirectorService({
      store,
      options,
      host: fakeHost,
      ledger,
      events,
      redact: s => s,
      callTool: async (_target, req) => {
        capturedSystemPrompt = req.system
        observedBusyDuringCall = director.activeTurnSummary().busyCount
        return {
          ok: true,
          status: 200,
          latencyMs: 5,
          text: '已收到工作台上下文。',
          toolCalls: [],
        }
      },
    })

    const unsub = director.onTurnStateChange(() => {
      turnChangeEvents.push(director.activeTurnSummary().busyCount)
    })

    const res = await director.chat({
      channel: 'web',
      userId: 'console',
      text: '帮我看下当前工单',
      context: {
        focusTicketId: 't_focus_99',
        pageRoute: 'workbench',
        pageLabel: '多引擎工作台 (#cus_99)',
      },
    })
    unsub()

    expect(res.reply).toBe('已收到工作台上下文。')
    expect(observedBusyDuringCall).toBe(1)
    expect(turnChangeEvents).toContain(1)
    expect(turnChangeEvents[turnChangeEvents.length - 1]).toBe(0)
    expect(capturedSystemPrompt).toContain('多引擎工作台 (#cus_99)')
    expect(capturedSystemPrompt).toContain('t_focus_99')
    expect(store.getSession(res.sessionId)?.focusTicketId).toBe('t_focus_99')
  })
})

describe('Admin API extended live telemetry for GhosynPet', () => {
  it('exposes host, director, approvals (with existsInVault), missions, schedules and modelHealth on /api/overview and /api/live/stream', async () => {
    const dir = makeTempDir('sa-pet-api-')
    const db = new DatabaseSync(join(dir, 'admin.sqlite'))
    dbs.push(db)
    const auth = new AdminAuth({
      stateDir: dir,
      env: { SA_ADMIN_PASSWORD: 'pet-test-password-123' },
    })
    auth.init()
    const options = new OptionsStore(join(dir, 'options.json'), defaultOptions({}))
    const vault = new Vault(join(dir, 'vault.json'), { env: {} })
    vault.create('EXISTING_KEY', 'super-secret-value', '已入库密钥', 'operator')
    const events = new EventLog(db)
    const ledger = new Ledger(db)
    const plugins = new PluginRegistry()

    plugins.register({
      id: 'missions',
      name: 'Missions',
      description: 'DAG',
      version: '1.0.0',
      boardSnapshot: () => ({
        missions: {
          running: 1,
          waitingApproval: 1,
          failed: 0,
          active: [{ id: 'm1', title: '发布计划', status: 'running', doneNodes: 2, totalNodes: 4 }],
        },
        approvalNodes: [{ missionId: 'm1', missionTitle: '发布计划', nodeKey: 'deploy', nodeTitle: '生产部署', planVersion: 3, prompt: '确认部署' }],
      }),
    })
    plugins.register({
      id: 'scheduler',
      name: 'Scheduler',
      description: 'Cron',
      version: '1.0.0',
      boardSnapshot: () => ({
        schedules: {
          enabledCount: 2,
          errorCount: 1,
          nextRun: { id: 'sc1', name: '每日巡检', nextRunAt: '2026-12-10T08:00:00.000Z' },
          recentErrors: [{ id: 'sc2', name: '备份校验', lastSummary: 'timeout' }],
        },
      }),
    })
    plugins.register({
      id: 'evolution',
      name: 'Evolution',
      description: 'Evo',
      version: '1.0.0',
      boardSnapshot: () => ({
        evolutionItems: [{ kind: 'skill_candidate', id: 'sk1', title: '部署规范 v2', summary: '新增健康检查', version: 2 }],
      }),
    })

    const fakeHost = {
      overview: () => ({
        paused: false,
        acceptMode: 'auto' as const,
        slots: { used: 1, max: 3, reservedForPerson: 1 },
        tickets: { open: 1, running: 1, needsPerson: 0, endedToday: 2 },
        upstream: { ok: true, model: 'claude-sonnet-4', provider: 'anthropic' },
        host: { load1: 0.42, cpuCount: 4, memUsedPct: 51, diskFreeGb: 48.2 },
        attentionTickets: [{ id: 't_blk', title: '待回复工单', kind: 'blocked' as const }],
      }),
      listTickets: () => ({ items: [], total: 0 }),
      listSecrets: () => vault.list(),
      secretRequests: () => [
        { id: 'sr1', status: 'pending', ticketId: 't1', ticketTitle: '部署', name: 'EXISTING_KEY', why: '已入库密钥', createdAt: new Date().toISOString() },
        { id: 'sr2', status: 'pending', ticketId: 't2', ticketTitle: '同步', name: 'MISSING_KEY', why: '尚未入库密钥', createdAt: new Date().toISOString() },
      ],
      info: () => ({
        version: '0.1.0',
        uptimeSec: 120,
        startedAt: new Date().toISOString(),
        node: process.version,
        platform: process.platform,
        stateDir: dir,
        configPath: '',
        gatewayUrl: '',
        mcpUrl: '',
      }),
      feishuStatus: () => ({ enabled: false, mode: 'off', state: 'off', recent: [] }),
      qqStatus: () => ({ enabled: false, mode: 'off', state: 'off', recent: [] }),
      emailStatus: () => ({ enabled: false, state: 'off', recent: [] }),
    } as unknown as AdminHost

    const fakeModelHealth = {
      snapshot: () => [
        { ref: 'p1/m1', circuitState: 'open' as const, calls24h: 5, successRate: 0.2, openUntil: '2026-12-10T09:00:00.000Z', lastError: '502 bad gateway' },
      ],
    }

    const fakeDirector = {
      activeTurnSummary: () => ({
        busyCount: 1,
        busySessions: [{ sessionId: 'ds_1', title: '架构排查', channel: 'web', startedAt: new Date().toISOString() }],
        pendingFollowups: 0,
      }),
      listPendingActions: () => [
        { id: 'pa1', sessionId: 'ds_1', toolName: 'host_exec', summary: '重启服务', expiresAt: '2026-12-10T09:00:00.000Z' },
      ],
      onTurnStateChange: () => () => {},
    }

    const api = createAdminApi({
      auth,
      options,
      host: fakeHost,
      ledger,
      events,
      plugins,
      modelHealth: fakeModelHealth as never,
      director: fakeDirector as never,
    })

    const srv = createServer(async (req, res) => {
      const handled = await api(req, res)
      if (!handled) {
        res.statusCode = 404
        res.end('not found')
      }
    })
    await new Promise<void>(resolve => srv.listen(0, '127.0.0.1', () => resolve()))
    servers.push(() => new Promise(resolve => srv.close(() => resolve())))
    const addr = srv.address() as { port: number }
    const base = `http://127.0.0.1:${addr.port}`

    const loginRes = await fetch(`${base}/api/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-sa-request': '1' },
      body: JSON.stringify({ password: 'pet-test-password-123' }),
    })
    expect(loginRes.status).toBe(200)
    const cookie = loginRes.headers.get('set-cookie')!.split(';')[0]!

    // 1. 验证 GET /api/overview 包含全部扩展遥测字段与 existsInVault 精确标注
    const ovRes = await fetch(`${base}/api/overview`, { headers: { cookie } })
    expect(ovRes.status).toBe(200)
    const ov = await ovRes.json() as Record<string, any>
    expect(ov.host).toBeDefined()
    expect(typeof ov.host.memUsedPct).toBe('number')
    expect(ov.director.busyCount).toBe(1)
    expect(ov.approvals.directorActions).toHaveLength(1)
    expect(ov.approvals.missionNodes).toHaveLength(1)
    expect(ov.approvals.evolutionItems).toHaveLength(1)
    expect(ov.approvals.secretRequests).toEqual([
      expect.objectContaining({ id: 'sr1', name: 'EXISTING_KEY', existsInVault: true }),
      expect.objectContaining({ id: 'sr2', name: 'MISSING_KEY', existsInVault: false }),
    ])
    expect(ov.approvals.total).toBe(5)
    expect(ov.missions.running).toBe(1)
    expect(ov.schedules.errorCount).toBe(1)
    expect(ov.modelHealth.openCircuits).toHaveLength(1)
    expect(ov.alerts[0].code).toBe('ticket.blocked')

    // 2. 验证 /api/live/stream 首帧推送与 /api/overview 结构一致
    const ctl = new AbortController()
    const streamRes = await fetch(`${base}/api/live/stream`, { headers: { cookie }, signal: ctl.signal })
    expect(streamRes.status).toBe(200)
    const reader = streamRes.body!.getReader()
    const dec = new TextDecoder()
    let raw = ''
    while (!/event: board\ndata: .*\n\n/.test(raw)) {
      const { value, done } = await reader.read()
      if (done) break
      raw += dec.decode(value)
    }
    ctl.abort()
    const frame = JSON.parse(/event: board\ndata: (.*)\n/.exec(raw)![1]!) as Record<string, any>
    expect(frame.approvals.total).toBe(5)
    expect(frame.director.busyCount).toBe(1)
    expect(frame.modelHealth.openCircuits[0].ref).toBe('p1/m1')
    expect(frame.missions.active[0].title).toBe('发布计划')
  })
})
