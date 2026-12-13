import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createAdminApi } from '../src/admin/api.ts'
import { ApiKeyStore } from '../src/admin/api-keys.ts'
import { AdminAuth } from '../src/admin/auth.ts'
import { defaultOptions, OptionsStore } from '../src/admin/options.ts'
import { createRuntimeAdminHost, type RuntimeAdminDeps } from '../src/admin/runtime-host.ts'
import type { Ticket } from '../src/core/model.ts'
import { GoalService, resolveGoal } from '../src/goal/service.ts'
import { EventLog } from '../src/ledger/events.ts'
import { Ledger } from '../src/ledger/ledger.ts'
import { ProjectService } from '../src/projects/service.ts'
import { ProjectStore } from '../src/projects/store.ts'
import type { ProjectRunRecordsResponse } from '../src/shared/api-types.ts'
import { SqliteRepositories } from '../src/store/sqlite.ts'

describe('GET /api/workbench/project-records', () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'sa-project-runs-'))
  const repo = new SqliteRepositories(':memory:')
  const ledger = new Ledger(repo.db)
  const apiKeys = new ApiKeyStore(stateDir)
  const key = apiKeys.create({ name: 'records', scopes: ['read'] }).key
  const options = new OptionsStore(join(stateDir, 'options.json'), defaultOptions({}))
  const projects = new ProjectService({
    db: repo.db, root: join(stateDir, 'projects'), workspaceRoot: join(stateDir, 'work'),
    limits: () => options.get().projects,
  })
  const store = new ProjectStore(repo.db)
  const server = createServer()
  const workspaceRoot = join(stateDir, 'work')
  const host = createRuntimeAdminHost({ repo, ledger, projects, options, stateDir, workspaceRoot } as unknown as RuntimeAdminDeps)
  const at = (n: number) => new Date(Date.UTC(2026, 0, 1, 0, n)).toISOString()
  const defaults = { maxRounds: 1, maxUsd: 5, maxHours: 1, commandTimeoutSec: 5, judge: null }
  const run = vi.fn(async (_id: string, command: string) => ({
    command, code: command.includes('fail') ? 1 : 0, ms: 2, tail: 'PRIVATE_OUTPUT',
  }))
  const goals = new GoalService({
    db: repo.db, now: () => new Date(at(4)), settings: () => defaults,
    ticket: id => ({ triggerId: id, ended: !!repo.tickets.get(id)?.ended, waitsForPerson: false, undelivered: 0 }),
    spend: () => 0, run, judge: async () => ({ ok: false, error: 'unexpected judge' }), report: () => {},
  })
  let base = ''

  const dispatch = (id: string, projectId: string, start: number, patch: Partial<Ticket> = {}) => {
    const ticket: Ticket = {
      id, title: '修复移动端键盘', createdAt: at(0), updatedAt: at(100 - start),
      decisionId: id, channels: [], inputs: [{ kind: 'text', id, text: 'PRIVATE_PROMPT', at: at(0) }], undelivered: [],
      assignments: [{ id: 'a_' + id, state: 'pending', createdAt: at(start) }],
      origin: { triggerId: id, triggerIds: [id] },
      mandate: { actor: { source: 'cli', id: 'owner' }, strength: 'explicit', policyVersion: '1',
        basis: { via: 'addressed', addressed: 'direct' }, scope: 'records' },
      ...patch,
    }
    repo.tickets.save(ticket)
    projects.bindTicket(id, projectId, 'worktree')
    return ticket
  }

  beforeAll(async () => {
    vi.stubEnv('SA_DEV_AUTO_AUTH', '0')
    for (const id of ['p_A', 'p_B', 'p_C', 'p_D', 'p_E', 'p_F', 'p_G', 'p_H']) {
      store.insert({ id, name: '同名项目', sourceName: 'a.zip', archiveBytes: 1, files: 1, bytes: 1,
        status: 'ready', warnings: [], createdAt: at(0), updatedAt: at(0) })
    }
    const auth = new AdminAuth({ stateDir, env: { SA_ADMIN_PASSWORD: 'project-records-test' } })
    auth.init()
    const api = createAdminApi({ host, auth, apiKeys, options, ledger, events: new EventLog(repo.db), projects, goals,
      redact: text => text.replaceAll('PRIVATE_VALUE', '***') })
    server.on('request', async (req, res) => {
      if (!await api(req, res)) { res.statusCode = 404; res.end() }
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    base = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/api/workbench/project-records?'
  })
  afterAll(async () => {
    vi.unstubAllEnvs()
    await new Promise<void>(resolve => server.close(() => resolve()))
    projects.close()
    repo.close()
    rmSync(stateDir, { recursive: true, force: true })
  })
  const get = (query: string, token = key) => fetch(base + query, { headers: { authorization: 'Bearer ' + token } })
  const page = async (project: string, extra = '') => {
    const response = await get('projectId=' + project + extra)
    expect(response.status).toBe(200)
    return await response.json() as ProjectRunRecordsResponse
  }

  it('requires workbench read scope and exactly one real project', async () => {
    const other = apiKeys.create({ name: 'projects', scopes: ['projects'] }).key
    expect((await fetch(base + 'projectId=p_A')).status).toBe(401)
    expect((await get('projectId=p_A', other)).status).toBe(403)
    for (const query of ['', 'projectId=__none__', 'projectId=../', 'projectId=p_A&projectId=p_B']) {
      expect((await get(query)).status).toBe(400)
    }
    expect((await get('projectId=p_missing')).status).toBe(404)
  })

  it('keeps one stable row through dispatch, execution, checking, closure and reopening; rejects stale checks', async () => {
    const t = dispatch('task', 'p_A', 1)
    expect((await page('p_A')).items).toMatchObject([{ id: t.id, dispatchedAt: at(1), endedAt: null, status: 'dispatched' }])
    t.assignments[0]!.state = 'running'
    repo.tickets.save(t)
    expect((await page('p_A')).items[0]?.status).toBe('running')
    goals.set(t.id, resolveGoal({ text: '检查键盘', commands: ['ok PRIVATE_ARGS'], mode: 'commands' }, defaults))
    expect((await goals.gate(t.id, { state: 'ready', summary: 'PRIVATE_REPORT' })).action).toBe('pass')
    t.ended = { by: 'executor', at: at(5), outcome: 'completed' }
    t.assignments[0]!.state = 'ended'
    repo.tickets.save(t)
    const after = await page('p_A')
    expect(after.items).toMatchObject([{ id: t.id, ticketId: t.id, dispatchedAt: at(1), endedAt: at(5), status: 'completed', result: '当次 1 项命令检查通过' }])
    expect(JSON.stringify(after)).not.toContain('PRIVATE_')
    expect(await page('p_A')).toEqual(after)
    expect(run).toHaveBeenCalledTimes(1)
    delete t.ended
    t.assignments.push({ id: 'a_2', state: 'pending', createdAt: at(6) })
    repo.tickets.save(t)
    expect((await page('p_A')).items).toMatchObject([{ id: t.id, dispatchedAt: at(6), endedAt: null, status: 'dispatched' }])
    t.ended = { by: 'executor', at: at(7), outcome: 'completed' }
    repo.tickets.save(t)
    expect((await page('p_A')).items).toMatchObject([{ id: t.id, endedAt: at(7), status: 'unverified' }])
  })

  it('orders by end or dispatch before paging, ignores edits, survives inserts and keeps same-name projects distinct', async () => {
    dispatch('other', 'p_C', 99)
    dispatch('first', 'p_B', 1, { ended: { by: 'executor', at: at(9), outcome: 'completed' } })
    dispatch('third', 'p_B', 2)
    dispatch('second', 'p_B', 2)
    dispatch('unassigned', 'p_B', 8, { assignments: [] })
    const first = await page('p_B', '&limit=2')
    expect(first.items.map(t => t.id)).toEqual(['first', 'second'])
    dispatch('head', 'p_B', 10)
    repo.deleteTicket('second')
    const next = await page('p_B', '&limit=2&cursor=' + first.nextCursor)
    expect(next.items.map(t => t.id)).toEqual(['third'])
    expect(next.nextCursor).toBeNull()
    expect((await page('p_B')).items.map(t => t.id)).toEqual(['head', 'first', 'third'])
    expect((await get('projectId=p_C&cursor=' + first.nextCursor)).status).toBe(400)
    expect((await get('projectId=p_B&cursor=broken')).status).toBe(400)
  })

  it('distinguishes retryable failure, human stop, waiting and partial checks without inventing end times', async () => {
    dispatch('failed', 'p_D', 1, { assignments: [{ id: 'f', state: 'running', createdAt: at(1),
      report: { at: at(2), state: 'failed', summary: 'PRIVATE_ERROR' } }] })
    dispatch('stopped', 'p_D', 2, { ended: { by: 'human', at: at(3), outcome: 'stopped', reason: 'PRIVATE_REASON' } })
    dispatch('waiting', 'p_D', 4, { attention: { id: 'q', question: 'PRIVATE_QUESTION' } })
    dispatch('partial', 'p_D', 2, { attention: { id: 'q2', question: 'PRIVATE_QUESTION' } })
    goals.set('partial', resolveGoal({ text: '检查', commands: ['ok', 'fail'], mode: 'commands' }, defaults))
    await goals.gate('partial', { state: 'ready', summary: 'PRIVATE_REPORT' })
    const records = await page('p_D')
    expect(records.items).toMatchObject([
      { id: 'waiting', status: 'waiting', endedAt: null }, { id: 'stopped', status: 'stopped', endedAt: at(3) },
      { id: 'partial', status: 'partial', endedAt: null, result: '当次 1/2 项检查通过，1 项未通过' },
      { id: 'failed', status: 'failed', endedAt: null },
    ])
    expect(JSON.stringify(records)).not.toContain('PRIVATE_')
  })

  it('never copies prompts, logs, credentials or claimed success into the short record', async () => {
    const titles = ['修复 PRIVATE_VALUE 显示\nPRIVATE_PROMPT', 'API_KEY=PRIVATE_KEY', '[ERROR] PRIVATE_LOG',
      '密码是PRIVATE_PASSWORD', '优化移动端'.repeat(20)]
    titles.forEach((title, n) => dispatch('s' + n, 'p_E', 1, { title,
      ended: { by: 'executor', at: at(5), outcome: 'completed' },
      assignments: [{ id: 'a', state: 'ended', createdAt: at(1),
        report: { at: at(4), state: 'ready', summary: '所有测试通过 PRIVATE_LOG' } }] }))
    const result = await page('p_E')
    expect(JSON.stringify(result)).not.toContain('PRIVATE_')
    expect(result.items.every(item => item.status === 'unverified' && Array.from(item.title).length <= 40)).toBe(true)
    expect(result.items[0]?.title).toBe('修复 *** 显示')
    expect(result.items[1]?.title).toBe('任务标题已隐藏')
  })

  it('reads the selected project’s file metadata only on demand, limits scans and scopes the cursor', async () => {
    for (let n = 0; n < 7; n++) dispatch('result' + n, 'p_G', n)
    dispatch('unrelated', 'p_H', 9)
    for (const id of ['result0', 'result5', 'result6', 'unrelated']) {
      const dir = join(workspaceRoot, id, 'output')
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, '周报 #1.md'), 'PRIVATE_FILE_BODY')
    }
    const reads = vi.spyOn(host, 'deliverables')
    try {
      const overview = await page('p_G')
      expect(reads).not.toHaveBeenCalled()
      expect(overview.items[0]).not.toHaveProperty('files')
      const head = await page('p_G', '&view=files&limit=999')
      expect(head.view).toBe('files')
      expect(reads.mock.calls.map(([id]) => id)).toEqual(['result6', 'result5', 'result4', 'result3', 'result2'])
      expect(head.items[0]?.files).toEqual([{ path: 'output/周报 #1.md', size: 17, kind: 'md' }])
      expect(head.items[2]?.files).toEqual([])
      expect(JSON.stringify(head)).not.toContain('PRIVATE_')
      expect(head.nextCursor).toBeTruthy()
      expect((await get('projectId=p_G&cursor=' + head.nextCursor)).status).toBe(400)
      expect((await get('projectId=p_H&view=files&cursor=' + head.nextCursor)).status).toBe(400)
      expect((await get('projectId=p_G&view=files&view=files')).status).toBe(400)
      expect((await get('projectId=p_G&view=unknown')).status).toBe(400)
      const tail = await page('p_G', '&view=files&cursor=' + head.nextCursor)
      expect(tail.items.map(item => item.ticketId)).toEqual(['result1', 'result0'])
      expect(tail.items[1]?.files?.[0]?.path).toBe('output/周报 #1.md')
      expect(tail.nextCursor).toBeNull()
      expect(reads.mock.calls).toHaveLength(7)
      reads.mockImplementationOnce(id => {
        projects.bindTicket(id, 'p_H')
        return [{ path: 'do-not-display.md', kind: 'md', size: 23, mtime: at(9) }]
      })
      expect((await get('projectId=p_G&view=files')).status).toBe(409)
    } finally { reads.mockRestore() }
  })

  it('bounds the page and never reads all ticket aggregates, workspace files or receipts', async () => {
    for (let i = 0; i < 62; i++) dispatch('page' + i, 'p_F', i)
    const list = vi.spyOn(repo.tickets, 'list')
    const view = vi.spyOn(goals, 'buildReceipt')
    const page1 = await page('p_F', '&limit=999')
    expect(page1.items).toHaveLength(50)
    expect((await page('p_F', '&cursor=' + page1.nextCursor)).items).toHaveLength(12)
    expect(list).not.toHaveBeenCalled()
    expect(view).not.toHaveBeenCalled()
    list.mockRestore()
    view.mockRestore()
  })
})
