import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApprovalGrantStore, deriveApprovalScope } from '../src/director/approval-grants.ts'
import { OptionsStore, defaultOptions } from '../src/admin/options.ts'
import { AdminAuth } from '../src/admin/auth.ts'
import { createAdminApi } from '../src/admin/api.ts'
import { DirectorService } from '../src/director/service.ts'
import { DirectorStore } from '../src/director/store.ts'
import { EventLog } from '../src/ledger/events.ts'
import { Ledger } from '../src/ledger/ledger.ts'
import { createServer } from 'node:http'

const dbs: DatabaseSync[] = []
const dirs: string[] = []
afterEach(() => {
  while (dbs.length) dbs.pop()?.close()
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

describe('分级记忆式审批与授权规则撤销 (P0-2)', () => {
  it('高危破坏与涉密命令绝不可记忆；安全命令作用域精准匹配、到期失效并支持撤销', () => {
    let nowMs = Date.parse('2026-12-01T00:00:00Z')
    const db = new DatabaseSync(':memory:')
    dbs.push(db)
    const grants = new ApprovalGrantStore(db, () => new Date(nowMs))

    expect(deriveApprovalScope('secret_manage', { op: 'create', name: 'K' }).rememberable).toBe(false)
    expect(deriveApprovalScope('ticket_delete', { ticketId: 'tk_1' }).rememberable).toBe(false)
    expect(deriveApprovalScope('host_exec', { command: 'rm -rf /tmp/foo', cwd: '/app' }).rememberable).toBe(false)
    expect(deriveApprovalScope('host_exec', { command: 'ls && whoami', cwd: '/app' }).rememberable).toBe(false)
    expect(deriveApprovalScope('dispatch_ticket', { prompt: 'x', secrets: ['TOKEN'] }).rememberable).toBe(false)

    const okScope = deriveApprovalScope('host_exec', { command: 'git status', cwd: '/app' })
    expect(okScope.rememberable).toBe(true)

    const saved = grants.grant({ ownerKey: 'u1', sessionId: 's1', toolName: 'host_exec', args: { command: 'git status', cwd: '/app' }, ttlHours: 24 })
    expect(saved.ok).toBe(true)
    if (!saved.ok) return

    // 同目录同类命令命中放行
    const hit1 = grants.match('u1', 'host_exec', { command: 'git diff', cwd: '/app' })
    expect(hit1?.grant.usedCount).toBe(1)
    // 不同目录不误命中
    expect(grants.match('u1', 'host_exec', { command: 'git status', cwd: '/other' })).toBeUndefined()
    // 过期失效
    nowMs += 25 * 3600_000
    expect(grants.match('u1', 'host_exec', { command: 'git status', cwd: '/app' })).toBeUndefined()

    // 续期并撤销后不再命中
    grants.grant({ ownerKey: 'u1', sessionId: 's1', toolName: 'host_exec', args: { command: 'git status', cwd: '/app' }, ttlHours: 24 })
    const active = grants.list({ ownerKey: 'u1' })
    expect(active).toHaveLength(1)
    expect(grants.revoke(active[0]!.id)).toBe(true)
    expect(grants.match('u1', 'host_exec', { command: 'git status', cwd: '/app' })).toBeUndefined()
  })

  it('DirectorService + HTTP API 支持 approve_always 记忆规则、二次免审批自动执行与 DELETE 撤销', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-grants-'))
    dirs.push(dir)
    const db = new DatabaseSync(join(dir, 'state.sqlite'))
    dbs.push(db)
    const options = new OptionsStore(join(dir, 'options.json'), defaultOptions({}))
    options.update('models', {
      ...options.get().models,
      providers: [{
        id: 'mock', name: 'Mock', api: 'openai-completions', baseUrl: 'http://127.0.0.1:9', apiKey: 'k', sessionHeader: '', enabled: true,
        models: [{ id: 'm1', label: 'M1', description: '', reasoning: false, vision: false, contextWindow: 64000, maxTokens: 4096, autoPick: true, price: { input: 1, cacheRead: 0.1, output: 2 } }],
      }],
      routing: { ...options.get().models.routing, worker: { provider: 'mock', model: 'm1' }, assessor: { ...options.get().models.routing.assessor, provider: 'mock', model: 'm1' } },
    })
    options.update('director', { ...options.get().director, model: { provider: 'mock', model: 'm1' }, debounceMs: 0 })

    const execMock = vi.fn(async () => ({ code: 0, out: 'clean' }))
    let callIdx = 0
    const director = new DirectorService({
      host: {
        overview: () => ({ paused: false, slots: { used: 0, max: 2 }, tickets: { open: 0, running: 0, needsPerson: 0 }, attentionTickets: [] }),
        listTickets: () => ({ items: [], total: 0 }),
      } as never,
      options,
      ledger: new Ledger(db),
      events: new EventLog(db),
      store: new DirectorStore(db),
      redact: s => s,
      hostOps: {
        exec: execMock,
        serviceControl: async () => ({ ok: true, out: '' }),
        serviceStatus: async () => ({ code: 0, out: '' }),
        podmanAction: async () => ({ code: 0, out: '' }),
        inspect: async () => ({}),
        logs: async () => ({ code: 0, out: '' }),
        files: async () => [],
        readFile: async () => ({ ok: true, text: '', totalLines: 0, truncated: false }),
        podmanPs: async () => ({ code: 0, out: '' }),
        podmanImages: async () => ({ code: 0, out: '' }),
        podmanLogs: async () => ({ code: 0, out: '' }),
      } as never,
      callTool: async (_m, req) => {
        callIdx += 1
        if (callIdx === 1 || callIdx === 3) {
          return {
            ok: true, status: 200, latencyMs: 5, text: '',
            toolCalls: [{ id: 'tc_' + callIdx, name: 'host_ops', arguments: { action: 'host_exec', params_json: JSON.stringify({ command: 'git status', cwd: '/repo' }) } }],
          }
        }
        return { ok: true, status: 200, latencyMs: 5, text: req.messages.some(m => m.role === 'tool') ? '已确认或放行执行完毕' : '完成', toolCalls: [] }
      },
    })

    const auth = new AdminAuth({ stateDir: dir, env: { SA_ADMIN_PASSWORD: 'test-password' } })
    auth.init()
    const api = createAdminApi({ host: {} as never, auth, options, ledger: new Ledger(db), events: new EventLog(db), cliToken: 'tok-g', director })
    const srv = createServer((req, res) => { void api(req, res) })
    await new Promise<void>(resolve => srv.listen(0, '127.0.0.1', () => resolve()))
    try {
      const port = (srv.address() as { port: number }).port
      const base = `http://127.0.0.1:${port}/api/`
      const hdrs = { authorization: 'Bearer tok-g', 'content-type': 'application/json' }

      // 第 1 次触发需要确认
      const first = await director.chat({ channel: 'web', userId: 'u_owner', text: '帮我检查 /repo 的 git status' })
      expect(first.pendingActions).toHaveLength(1)
      expect(first.pendingActions[0]!.meta?.rememberable).toBe(true)
      const aid = first.pendingActions[0]!.id

      // 点「记住同类」批准并建规则
      const decideRes = await fetch(base + `director/actions/${aid}/decide`, {
        method: 'POST', headers: hdrs, body: JSON.stringify({ decision: 'approve_always' }),
      }).then(r => r.json()) as { ok: boolean; grant?: { id: string } }
      expect(decideRes.ok).toBe(true)
      expect(decideRes.grant?.id).toBeTruthy()
      expect(execMock).toHaveBeenCalledTimes(1)

      // 第 2 次同类命令无需再弹出确认，直接放行执行
      const second = await director.chat({ channel: 'web', userId: 'u_owner', text: '再看一眼 /repo 的 git status' })
      expect(second.pendingActions).toHaveLength(0)
      expect(execMock).toHaveBeenCalledTimes(2)

      // 查询规则列表并撤销
      const listRes = await fetch(base + 'director/approval-grants', { headers: hdrs }).then(r => r.json()) as { items: Array<{ id: string; usedCount: number }> }
      expect(listRes.items).toHaveLength(1)
      expect(listRes.items[0]!.usedCount).toBeGreaterThanOrEqual(1)

      const delResp = await fetch(base + `director/approval-grants/${listRes.items[0]!.id}`, { method: 'DELETE', headers: hdrs })
      expect(delResp.status).toBe(200)
      expect(director.listApprovalGrants('u_owner')).toHaveLength(0)
    } finally {
      await new Promise<void>(resolve => srv.close(() => resolve()))
      director.close()
    }
  })
})
