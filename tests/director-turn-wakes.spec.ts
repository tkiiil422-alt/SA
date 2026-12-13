import { mkdtempSync, rmdirSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AdminHost } from '../src/admin/host.ts'
import { defaultOptions, type OptionsStore } from '../src/admin/options.ts'
import { DirectorService, type DirectorServiceDeps } from '../src/director/service.ts'
import { DirectorStore } from '../src/director/store.ts'
import { EventLog } from '../src/ledger/events.ts'
import { Ledger } from '../src/ledger/ledger.ts'

const dbs: DatabaseSync[] = []
const services: DirectorService[] = []
const paths: string[] = []
afterEach(() => {
  for (const s of services.splice(0)) s.close()
  for (const db of dbs.splice(0)) if (db.isOpen) db.close()
  for (const dir of paths.splice(0)) {
    unlinkSync(join(dir, 'fixture.sqlite'))
    rmdirSync(dir)
  }
  vi.useRealTimers()
})

function open(path = ':memory:') {
  const db = new DatabaseSync(path)
  dbs.push(db)
  return { db, store: new DirectorStore(db) }
}

function fixture(path: string, callTool: NonNullable<DirectorServiceDeps['callTool']>) {
  const { db, store } = open(path)
  const options = defaultOptions({})
  options.models.providers = [{
    id: 'local', name: 'test', api: 'openai-completions', baseUrl: 'https://mock.invalid', apiKey: 'mock',
    sessionHeader: '', enabled: true,
    models: [{
      id: 'm', label: 'M', description: '', reasoning: false, vision: false, contextWindow: 64000,
      maxTokens: 4096, autoPick: true, price: { input: 0, cacheRead: 0, output: 0 },
    }],
  }]
  options.models.routing.worker = { provider: 'local', model: 'm' }
  options.director.enabled = true
  options.director.model = options.models.routing.worker
  options.director.maxRetries = 0
  const setPaused = vi.fn()
  const errors: unknown[] = []
  const svc = new DirectorService({
    host: {
      overview: () => ({
        paused: false, acceptMode: 'auto', slots: { used: 0, max: 2, reservedForPerson: 0 },
        tickets: { running: 0, open: 0, endedToday: 0, needsPerson: 0 }, attentionTickets: [],
        host: { load1: 0, cpuCount: 4, memUsedPct: 20, diskFreeGb: 25 },
        upstream: { ok: true, model: 'm', provider: 'local' },
      }),
      listTickets: () => ({ items: [], total: 0 }), secretRequests: () => [], setPaused,
    } as unknown as AdminHost,
    options: { get: () => options } as unknown as OptionsStore,
    store, ledger: new Ledger(db), events: new EventLog(db), redact: s => s, callTool,
    onError: err => errors.push(err),
  })
  services.push(svc)
  return { svc, db, store, errors, setPaused }
}

const user = { channel: 'web' as const, userId: 'owner' }
const failed = async () => ({ ok: false, status: 0, error: 'offline', text: '', toolCalls: [], latencyMs: 0 })
const ok = async () => ({ ok: true, status: 200, text: '已核对原任务的进度。', toolCalls: [], latencyMs: 1 })

function seed(store: DirectorStore, uncertainWrite = false) {
  const session = store.getOrCreateSession('web', 'owner')
  store.updateSession(session.id, { preferences: { projectId: 'project-a' }, focusTicketId: 'ticket-a' })
  const source = store.addMessage({ sessionId: session.id, role: 'user', content: '请整理报价' })
  const input = { sessionId: session.id, sourceId: source.id, reason: 'deadline' as const,
    depth: 1, dueAt: Date.now() + 100, uncertainWrite }
  return { session, input, wake: store.turnWakes.schedule(input)! }
}

describe('Director durable turn wakes', () => {
  it('reopens the on-disk SQLite file; two live schedulers resume once and later restarts never re-run it', async () => {
    vi.useFakeTimers()
    const dir = mkdtempSync(join(tmpdir(), 'sa-wake-'))
    paths.push(dir)
    const path = join(dir, 'fixture.sqlite')
    const first = fixture(path, failed)
    const res = await first.svc.chat({ ...user, text: '帮我整理上周的报价' })
    expect(res.resumeScheduled).toBe(true)
    const original = first.store.turnWakes.get(res.sessionId)!
    expect(original.state).toBe('pending')
    await first.svc.chat({ ...user, text: '/状态' })
    expect(first.store.turnWakes.get(res.sessionId)).toEqual(original)
    first.svc.close()
    first.db.close()
    const recovered = vi.fn(ok)
    const a = fixture(path, recovered)
    const b = fixture(path, recovered)
    await vi.advanceTimersByTimeAsync(31_000)
    expect([...a.errors, ...b.errors]).toEqual([])
    expect(recovered).toHaveBeenCalledTimes(1)
    expect(a.store.turnWakes.get(res.sessionId)).toMatchObject({ state: 'completed', sourceId: original.sourceId })
    expect(a.store.recentMessages(res.sessionId).filter(m => m.meta?.eventKind === 'turn_resume'))
      .toEqual([expect.objectContaining({ content: expect.stringContaining('帮我整理上周的报价') })])
    a.svc.close()
    b.svc.close()
    a.db.close()
    b.db.close()
    fixture(path, recovered)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(recovered).toHaveBeenCalledTimes(1)
  })

  it.each(['/停止', '改成整理明天的计划'])('revokes the old generation on %s and does not fire the old timer', async text => {
    vi.useFakeTimers()
    const calls = vi.fn<NonNullable<DirectorServiceDeps['callTool']>>(failed)
    const { svc, store } = fixture(':memory:', calls)
    const res = await svc.chat({ ...user, text: '帮我整理上周的报价' })
    const old = store.turnWakes.get(res.sessionId)!
    calls.mockImplementation(ok)
    await svc.chat({ ...user, text: '进度怎么样？' })
    expect(store.turnWakes.get(res.sessionId)).toEqual(old)
    await svc.chat({ ...user, text })
    expect(store.turnWakes.get(res.sessionId)?.state).toBe('cancelled')
    const before = calls.mock.calls.length
    await vi.advanceTimersByTimeAsync(31_000)
    expect(calls).toHaveBeenCalledTimes(before)
    expect(store.turnWakes.claim(old, old.dueAt)).toBe(false)
  })

  it('does not execute a new write that the model proposes when a wake rechecks the original request', async () => {
    vi.useFakeTimers()
    let n = 0
    const { svc, store, setPaused, errors } = fixture(':memory:', async () => {
      if (++n === 1) return failed()
      if (n === 2) return { ...await ok(), text: '', toolCalls: [{ id: 'w', name: 'platform_set_paused', arguments: { paused: true } }] }
      return ok()
    })
    const res = await svc.chat({ ...user, text: '帮我暂停接单' })
    await vi.advanceTimersByTimeAsync(31_000)
    expect(errors).toEqual([])
    expect(n).toBeGreaterThanOrEqual(2)
    expect(setPaused).not.toHaveBeenCalled()
    expect(store.recentMessages(res.sessionId).some(m => m.role === 'tool' && /只读/.test(m.content))).toBe(true)
  })

  it('pauses rather than arming a timer after a write was attempted and the next model turn failed', async () => {
    vi.useFakeTimers()
    let calls = 0
    const { svc, store } = fixture(':memory:', async () => {
      if (++calls === 1) return { ...await ok(), text: '', toolCalls: [{ id: 'w', name: 'platform_set_paused', arguments: { paused: true } }] }
      return failed()
    })
    const res = await svc.chat({ ...user, text: '帮我暂停接单' })
    expect(res.modelFailed).toBe(true)
    expect(res.resumeScheduled).not.toBe(true)
    expect(res.reply).toContain('已暂停自动续跑')
    expect(store.turnWakes.get(res.sessionId)?.state).toBe('paused')
    const before = calls
    await vi.advanceTimersByTimeAsync(120_000)
    expect(calls).toBe(before)
  })

  it('never replays an ambiguous external effect or an abandoned claim', () => {
    const { store } = open()
    const { wake } = seed(store, true)
    expect(wake.state).toBe('paused')
    expect(store.turnWakes.pending(wake.dueAt)).toEqual([])
    expect(store.turnWakes.claim(wake, wake.dueAt)).toBe(false)
    store.turnWakes.cancel(wake.sessionId)
    const next = seed(store).wake
    expect(store.turnWakes.claim(next, next.dueAt)).toBe(true)
    expect(store.turnWakes.pending(next.expiresAt)).toEqual([])
    expect(store.turnWakes.get(next.sessionId)?.state).toBe('paused')
  })

  it('uses the source session, scope, time bounds, generation and a single-use claim', () => {
    const { store } = open()
    const { wake, input, session } = seed(store)
    const q = store.turnWakes
    expect(wake).toMatchObject({ projectId: 'project-a', ticketId: 'ticket-a' })
    expect(q.schedule({ ...input, sessionId: store.getOrCreateSession('web', 'other').id })).toBeUndefined()
    expect(q.claim(wake, wake.dueAt - 1)).toBe(false)
    expect(q.claim(wake, wake.dueAt)).toBe(true)
    expect(q.claim(wake, wake.dueAt)).toBe(false)
    const successor = q.schedule({ ...input, previousGeneration: wake.generation, depth: 2 })!
    expect(successor.generation).toBeGreaterThan(wake.generation)
    expect(q.finish(wake, 'completed')).toBe(false)
    expect(q.claim(successor, successor.expiresAt)).toBe(false)
    expect(q.get(session.id)?.state).toBe('expired')
    const changed = seed(store).wake
    store.updateSession(session.id, { preferences: { projectId: 'other' } })
    expect(q.claim(changed, changed.dueAt)).toBe(false)
    expect(q.get(session.id)?.state).toBe('paused')
  })

  it('invalidates deleted source messages and leaves the foreground ticket alone when linking in the background', () => {
    const { store } = open()
    const { session, wake } = seed(store)
    store.linkTicket('ticket-other', session, { preserveFocus: true })
    expect(store.getSession(session.id)?.focusTicketId).toBe('ticket-a')
    expect(store.linkedTicketIds(session.id)).toContain('ticket-other')
    store.deleteMessages(session.id, [wake.sourceId])
    expect(store.turnWakes.claim(wake, wake.dueAt)).toBe(false)
    store.deleteSession(session.id)
    expect(store.turnWakes.get(session.id)).toBeUndefined()
  })
})
