import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createAdminApi } from '../src/admin/api.ts'
import { ApiKeyStore } from '../src/admin/api-keys.ts'
import { AdminAuth } from '../src/admin/auth.ts'
import { defaultOptions, OptionsStore } from '../src/admin/options.ts'
import { createRuntimeAdminHost, type RuntimeAdminDeps } from '../src/admin/runtime-host.ts'
import { defaultSettings } from '../src/config.ts'
import { EventLog } from '../src/ledger/events.ts'
import { Ledger } from '../src/ledger/ledger.ts'
import type { ProjectService } from '../src/projects/service.ts'
import type { WorkbenchFleetResponse, WorkbenchHistoryResponse } from '../src/shared/api-types.ts'
import { SqliteRepositories } from '../src/store/sqlite.ts'

describe('GET /api/workbench/history', () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'sa-history-'))
  const repo = new SqliteRepositories(':memory:')
  const ledger = new Ledger(repo.db)
  const apiKeys = new ApiKeyStore(stateDir)
  const readKey = apiKeys.create({ name: 'history', scopes: ['read'] }).key
  const diff = vi.fn(async () => ({ available: false }))
  const server = createServer()
  let base = ''

  beforeAll(async () => {
    vi.stubEnv('SA_DEV_AUTO_AUTH', '0')
    // 62 open + 14 ended. The oldest two of each are outside the live window.
    for (let n = 0; n < 76; n++) {
      const id = `t${String(n).padStart(2, '0')}`
      const at = new Date(Date.UTC(2026, 0, 1, 0, n)).toISOString()
      repo.tickets.save({
        id, title: n === 1 ? '修复键盘' : `任务 ${n}`, createdAt: at, updatedAt: at,
        decisionId: id, channels: [], assignments: [], inputs: [], undelivered: [],
        origin: { triggerId: id, triggerIds: [id] },
        mandate: { actor: { source: 'cli', id: 'owner' }, strength: 'explicit', policyVersion: '1',
          basis: { via: 'addressed', addressed: 'direct' }, scope: 'history' },
        ...(n < 14 ? { ended: { by: 'executor' as const, at, outcome: 'completed' as const } } : {}),
      })
    }
    const projects = {
      ticketProject(id: string) {
        const projectId = ['t00', 't02', 't05', 't75'].includes(id) ? 'p_A' : id === 't01' ? 'p_B' : undefined
        return projectId ? { id: projectId, name: '同名项目', mode: 'worktree', preparing: false } : undefined
      },
      ticketDiff: diff,
    } as unknown as ProjectService
    const options = new OptionsStore(join(stateDir, 'options.json'), defaultOptions({}))
    const host = createRuntimeAdminHost({
      repo, ledger, projects, options, stateDir,
      slots: () => ({ used: 0, max: 2 }),
      settings: { get: () => defaultSettings('owner') },
      getTicketPrefs: ({ id }: { id: string }) => id === 't00' || id === 't02'
        ? { runnerId: 'codex', cwd: '/fixtures/OldDirectory', model: 'example' } : undefined,
    } as unknown as RuntimeAdminDeps)
    const auth = new AdminAuth({ stateDir, env: { SA_ADMIN_PASSWORD: 'history-test-password' } })
    auth.init()
    const api = createAdminApi({ host, auth, apiKeys, options, ledger, events: new EventLog(repo.db), projects })
    server.on('request', async (req, res) => {
      if (!await api(req, res)) { res.statusCode = 404; res.end() }
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/workbench/`
  })
  afterAll(async () => {
    vi.unstubAllEnvs()
    await new Promise<void>(resolve => server.close(() => resolve()))
    repo.close()
    rmSync(stateDir, { recursive: true, force: true })
  })
  const get = (path: string, key = readKey) => fetch(base + path, { headers: { authorization: `Bearer ${key}` } })
  const history = async (params = '') => {
    const res = await get('history?' + params)
    expect(res.status).toBe(200)
    return await res.json() as WorkbenchHistoryResponse
  }

  it('uses the existing workbench authorization and rejects invalid status values', async () => {
    const other = apiKeys.create({ name: 'projects', scopes: ['projects'] }).key
    expect((await fetch(base + 'history')).status).toBe(401)
    expect((await get('history', other)).status).toBe(403)
    expect((await get('history?status=missing')).status).toBe(400)
  })

  it('returns complete, non-overlapping pages without changing the 60 + 12 live window', async () => {
    const fleet = await (await get('fleet')).json() as WorkbenchFleetResponse
    expect(fleet.items.filter(item => item.status === 'open')).toHaveLength(60)
    expect(fleet.items.filter(item => item.status === 'ended')).toHaveLength(12)
    expect(fleet.items.some(item => item.ticketId === 't01' || item.ticketId === 't14')).toBe(false)
    diff.mockClear()
    const first = await history()
    const next = await history('offset=30')
    const last = await history('offset=60')
    expect(first).toMatchObject({ limit: 30, offset: 0, total: 76, hasMore: true })
    expect(last).toMatchObject({ offset: 60, total: 76, hasMore: false })
    expect(last.items).toHaveLength(16)
    const ids = [...first.items, ...next.items, ...last.items].map(item => item.ticketId)
    expect(new Set(ids).size).toBe(76)
    expect(ids[0]).toBe('t75')
    expect(ids.at(-1)).toBe('t00')
    expect(diff).not.toHaveBeenCalled()
    expect(await history('limit=300&offset=999')).toMatchObject({ items: [], limit: 100, total: 76, hasMore: false })
  })

  it('keeps the original boundary after a new head, a refreshed anchor or deletion of the previous page', async () => {
    const first = await history('limit=2')
    expect(first.items.map(item => item.ticketId)).toEqual(['t75', 't74'])
    expect(first.nextCursor).toMatch(/^[A-Za-z0-9_-]+$/)
    const continuation = `cursor=${first.nextCursor}&limit=2`
    const top = repo.tickets.get('t75')!
    const anchor = repo.tickets.get('t74')!
    try {
      const updatedAt = '2026-01-02T00:00:00.000Z'
      repo.tickets.save({ ...top, id: 'newHead', updatedAt })
      repo.tickets.save({ ...anchor, updatedAt })
      const next = await history(continuation)
      expect(next).toMatchObject({ total: 77, offset: 3, hasMore: true })
      expect(next.items.map(item => item.ticketId)).toEqual(['t73', 't72'])
      repo.deleteTicket('t74')
      repo.deleteTicket('t75')
      const replay = await history(continuation)
      expect(replay).toMatchObject({ total: 75, offset: 1, items: next.items })
    } finally {
      repo.deleteTicket('newHead')
      repo.tickets.save(top)
      repo.tickets.save(anchor)
    }
  })

  it('breaks timestamp ties by id and terminates when the remaining selection disappears', async () => {
    const original = repo.tickets.get('t02')!
    const ids = 'ids=t02,t00'
    try {
      repo.tickets.save({ ...original, updatedAt: repo.tickets.get('t00')!.updatedAt })
      const first = await history(ids + '&limit=1')
      expect(first.items[0]?.ticketId).toBe('t00')
      const last = await history(`ids=t00,t02&cursor=${first.nextCursor}`)
      expect(last).toMatchObject({ items: [{ ticketId: 't02' }], hasMore: false, nextCursor: null })
      repo.deleteTicket('t02')
      expect(await history(`${ids}&cursor=${first.nextCursor}`)).toMatchObject({
        total: 1, offset: 1, items: [], hasMore: false, nextCursor: null,
      })
    } finally {
      repo.tickets.save(original)
    }
  })

  it('rejects malformed, conflicting and cross-filter cursors instead of silently restarting', async () => {
    const { nextCursor } = await history('limit=1')
    for (const suffix of ['&q=hello', '&runner=pi', '&projectId=p_A', '&status=open', '&ids=t01', '&offset=1']) {
      expect((await get(`history?cursor=${nextCursor}${suffix}`)).status, suffix).toBe(400)
    }
    for (const token of ['', 'broken', 'A'.repeat(513), `${nextCursor}x`]) {
      expect((await get('history?cursor=' + token)).status).toBe(400)
    }
  })

  it('limits saved IDs to exact primary-key lookups, retaining all other filters', async () => {
    const list = vi.spyOn(repo.tickets, 'list')
    try {
      const selection = 'ids=t00,t01,t02,t00,missing,t1'
      expect((await history(selection)).items.map(item => item.ticketId)).toEqual(['t02', 't01', 't00'])
      expect((await history(selection + '&runner=codex&projectId=p_A&status=ended&q=t00')).items)
        .toMatchObject([{ ticketId: 't00' }])
      expect(list).not.toHaveBeenCalled()
    } finally {
      list.mockRestore()
    }
    for (const ids of ['', 't00,,t01', '../x', 'x'.repeat(65), Array(31).fill('t00').join(',')]) {
      expect((await get('history?ids=' + ids)).status).toBe(400)
    }
  })

  it('filters by project ID, runner and status before paging; same-name projects stay distinct', async () => {
    const totals = vi.spyOn(ledger, 'ticketTotals')
    const page = await history('projectId=p_A&status=ended&runner=codex&limit=1&offset=1')
    expect(totals).toHaveBeenCalledTimes(1)
    totals.mockRestore()
    expect(page).toMatchObject({ total: 2, hasMore: false, items: [
      { ticketId: 't00', runnerId: 'codex', model: 'example', projectId: 'p_A', projectMode: 'worktree' },
    ] })
    expect((await history('projectId=p_B')).items.map(i => i.ticketId)).toEqual(['t01'])
    expect((await history('projectId=__none__&status=open')).total).toBe(61)
    expect((await history('projectId=p_missing')).total).toBe(0)
  })

  it('searches titles, ticket IDs, project names and IDs, unassigned, runner and directory', async () => {
    for (const [q, count] of [['键盘', 1], ['T14', 1], ['同名项目', 5], ['p_a', 4], ['未分配项目', 71],
      ['未关联项目', 71], ['CODEX', 2], ['olddirectory', 2], ['not-found', 0]] as const) {
      expect((await history(new URLSearchParams({ q }).toString())).total, q).toBe(count)
    }
  })
})
