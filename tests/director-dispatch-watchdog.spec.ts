import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AdminHost, TicketDetailView } from '../src/admin/host.ts'
import { defaultOptions, type OptionsStore } from '../src/admin/options.ts'
import { DirectorBridge, type PlatformNoticeEvent } from '../src/director/bridge.ts'
import type { DirectorService } from '../src/director/service.ts'
import { DirectorStore } from '../src/director/store.ts'
import { DirectorWatchdog } from '../src/director/watchdog.ts'
import { Effects, Later } from '../src/effects/effects.ts'
import { ActivityLog } from '../src/executor/activity.ts'
import { EventLog } from '../src/ledger/events.ts'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup() })
const minute = 60_000
const start = '2026-12-10T10:00:00.000Z'

function harness(queued = false) {
  const db = new DatabaseSync(':memory:')
  let clock = Date.parse(start)
  const advance = (minutes: number) => { clock += minutes * minute }
  const now = () => new Date(clock)
  const events = new EventLog(db, { now })
  const effects = new Effects(db, { now: () => clock, pollMs: 60 * minute })
  const activity = new ActivityLog(now, db)
  const config = defaultOptions({})
  Object.assign(config.director, { enabled: true, autoHeal: true, stallMinutes: 8, milestoneMinutes: 0, notifyScope: 'all' })
  const options = { get: () => config } as unknown as OptionsStore
  const ticket = {
    id: 'T', title: '项目整理', status: 'open', createdAt: start, updatedAt: start, needsPerson: false,
    stage: queued ? { stage: 'working', action: 'queued' } : { stage: 'working' },
    assignments: [{ id: 'A', state: queued ? 'pending' : 'running', createdAt: start, ...(!queued ? { startedAt: start } : {}) }],
    canRetry: false, reports: [], runnerId: 'pi',
  } as unknown as TicketDetailView
  const tickets = [ticket]
  const overview = { paused: false, slots: { used: 0, max: 1 }, host: { diskFreeGb: 12 },
    runningSteps: queued ? [] : [{ id: ticket.id, since: start }] }
  const grants: Array<{ ticketId: string; status: string }> = []
  const host = {
    overview: () => overview, ticket: (id: string) => tickets.find(t => t.id === id),
    listTickets: ({ offset, limit }: { offset: number; limit: number }) =>
      ({ total: tickets.length, items: tickets.slice(offset, offset + limit) }),
    secretRequests: () => grants,
  } as unknown as AdminHost
  const notify = vi.fn(async (_ev: PlatformNoticeEvent) => {})
  const onError = vi.fn()
  const make = (bridge = { notify } as unknown as DirectorBridge) =>
    new DirectorWatchdog({ bridge, host, effects, events, options, activity, now, onError })
  const wd = make()
  const tick = async () => { await wd.tick(); expect(onError).not.toHaveBeenCalled() }
  const warnings = () => events.list({ ticketId: 'T', level: 'warn' }).filter(e => e.kind === 'ticket.stalled')
  cleanups.push(async () => { await effects.drain(); db.close() })
  return { db, effects, config, ticket, tickets, overview, grants, onError, options, now, activity, events, host,
    make, advance, tick, notify, warnings }
}

describe('派单后首步与进展巡检', () => {
  it('不漏掉第 101 张票；样板启动、用量、状态心跳不会拖延首次提醒，重启后也不重复通知', async () => {
    const h = harness()
    for (let i = 0; i < 100; i++) h.tickets.unshift({ ...h.ticket, id: 'wait' + i, needsPerson: true })
    h.activity.recordUser('T', '整理文件')
    h.advance(7)
    h.activity.note('T', '引擎 [codex] 外部会话就绪：old')
    await h.tick()
    expect(h.notify).not.toHaveBeenCalled()
    h.advance(1)
    h.activity.recordUsage('T', { inputTokens: 10 })
    h.activity.emitDelta('T', { kind: 'status', text: 'ping' })
    h.activity.appendTerminal('T', 'waiting for connection...', 'stderr')
    await h.tick()
    expect(h.notify).toHaveBeenCalledWith(expect.objectContaining({ ticketId: 'T', diagnosticOnly: true, idleMinutes: 8 }))
    expect(h.warnings()[0]?.data).toMatchObject({ reason: 'launch_stalled', fingerprint: 'ticket:T:launch_stalled:A' })
    h.advance(20)
    h.activity.note('T', '外部会话就绪')
    await h.tick()
    await h.make().tick()
    expect(h.notify).toHaveBeenCalledTimes(1)
    expect(h.warnings()).toHaveLength(1)
  })

  it('长命令给双倍宽限，真正的流式输出刷新进度；静默后只给诊断，不把心跳当恢复', async () => {
    const h = harness()
    h.activity.recordToolStart('T', { callId: 'build', tool: 'bash', summary: 'build' })
    h.advance(12)
    await h.tick()
    h.activity.recordToolUpdate('T', { callId: 'build', output: 'compiled module 3' })
    h.advance(15)
    await h.tick()
    expect(h.notify).not.toHaveBeenCalled()
    h.advance(1)
    h.activity.recordUsage('T', { outputTokens: 2 })
    await h.tick()
    expect(h.warnings()[0]?.data).toMatchObject({ reason: 'progress_stalled', diagnosticOnly: true, kicked: false })
    h.advance(12)
    h.activity.emitDelta('T', { kind: 'status', text: 'still here' })
    await h.tick()
    expect(h.notify).toHaveBeenCalledTimes(1)
    expect(h.events.list().some(e => e.kind === 'ticket.progress_resumed')).toBe(false)
    h.activity.recordToolEnd('T', { callId: 'build', tool: 'bash', output: 'ok' })
    await h.tick()
    await h.tick()
    expect(h.events.list().filter(e => e.kind === 'ticket.progress_resumed')).toHaveLength(1)
    expect(h.notify).toHaveBeenCalledTimes(1)
    h.advance(9)
    await h.tick()
    expect(h.notify).toHaveBeenCalledTimes(2)
  })

  it('正常排队不报故障，暂停、待授权、已终止、预算暂停、审批与关闭巡检均不唤醒', async () => {
    const h = harness(true)
    const kick = vi.spyOn(h.effects, 'kickWaitingLaunch')
    h.advance(12)
    h.overview.slots.used = 1
    await h.tick()
    await h.tick()
    expect(h.events.list().filter(e => e.kind === 'ticket.queue_pressure')).toHaveLength(1)
    h.overview.slots.used = 0
    h.overview.paused = true
    await h.tick()
    h.overview.paused = false
    h.ticket.needsPerson = true
    await h.tick()
    h.ticket.needsPerson = false
    h.grants.push({ status: 'pending', ticketId: 'T' })
    await h.tick()
    h.grants.length = 0
    h.ticket.status = 'ended'
    await h.tick()
    h.ticket.status = 'open'
    h.config.director.stallMinutes = 0
    await h.tick()
    h.config.director.stallMinutes = 8
    h.activity.note('T', '已达到预算上限，本轮执行器调用已暂停。')
    await h.tick()
    h.events.add({ kind: 'budget.blocked', level: 'warn', ticketId: 'T', text: 'budget' })
    h.activity.note('T', '外部会话就绪')
    await h.tick()
    expect(h.notify).not.toHaveBeenCalled()
    expect(kick).not.toHaveBeenCalled()
  })

  it('只唤醒原来已到期的同一 launch，保留代次与排队顺序；重复扫描不再次唤醒', async () => {
    const h = harness(true)
    const launch = vi.fn()
    h.effects.handle('launch', launch)
    h.effects.start()
    h.effects.enqueue('launch', 'T', { ticketId: 'T', assignmentId: 'A' })
    h.db.prepare('UPDATE effects SET due=?').run(h.now().getTime() + 10 * minute)
    await h.effects.idle()
    expect(h.effects.kickWaitingLaunch('T', 'A')).toBe(false)
    h.advance(10)
    expect(h.effects.kickWaitingLaunch('T', 'B')).toBe(false)
    expect(h.effects.kickWaitingLaunch('X', 'A')).toBe(false)
    const kick = vi.spyOn(h.effects, 'kickWaitingLaunch')
    await h.tick()
    await h.effects.idle()
    h.advance(20)
    await h.tick()
    expect(kick).toHaveBeenCalledTimes(1)
    expect(kick).toHaveReturnedWith(true)
    expect(launch).toHaveBeenCalledTimes(1)
    expect(launch.mock.calls[0]?.[0]).toEqual({ ticketId: 'T', assignmentId: 'A' })
    expect(h.effects.pending('launch', 'T')).toBe(false)
    expect(h.warnings()[0]?.data).toMatchObject({ reason: 'queue_stalled', kicked: true, diagnosticOnly: true })
  })

  it('pending 包括已经运行的 launch；不能唤醒运行中或退避中的动作', async () => {
    const h = harness(true)
    let finish!: () => void
    const wait = new Promise<void>(resolve => { finish = resolve })
    const run = vi.fn(async () => { await wait; throw new Later(60_000) })
    h.effects.handle('launch', run, { limit: 2 })
    h.effects.start()
    h.effects.enqueue('launch', 'T', { ticketId: 'T', assignmentId: 'A' })
    await Promise.resolve()
    try {
      expect(run).toHaveBeenCalledTimes(1)
      expect(h.effects.pending('launch', 'T')).toBe(true)
      expect(h.effects.kickWaitingLaunch('T', 'A')).toBe(false)
    } finally { finish() }
    await h.effects.idle()
    expect(h.effects.kickWaitingLaunch('T', 'A')).toBe(false)
    expect(run).toHaveBeenCalledTimes(1)
  })

  it('扫描后现场变为已启动、待确认或后台停发时，不能碰队列', async () => {
    const h = harness(true)
    const kick = vi.spyOn(h.effects, 'kickWaitingLaunch')
    h.advance(12)
    h.host.ticket = () => ({ ...h.ticket, needsPerson: true })
    await h.tick()
    h.host.ticket = () => ({ ...h.ticket, stage: { stage: 'working' } })
    await h.tick()
    expect(h.notify).not.toHaveBeenCalled()
    h.host.ticket = () => h.ticket
    h.config.director.autoHeal = false
    await h.tick()
    expect(h.notify).toHaveBeenCalledOnce()
    expect(kick).not.toHaveBeenCalled()
  })

  it('外部执行器归属不明时，不走自愈重派或重试按钮，也不抢当前会话焦点', async () => {
    const h = harness(true)
    h.ticket.runnerId = 'codex'
    h.ticket.externalSessionId = 'external'
    h.config.feishu.enabled = true
    h.config.feishu.routingMode = 'director'
    const store = new DirectorStore(h.db)
    const session = store.getOrCreateSession('feishu', 'owner')
    store.linkTicket('T', session)
    store.updateSession(session.id, { focusTicketId: 'other' })
    const triggerAutoHeal = vi.fn()
    const recordEventInSession = vi.fn()
    const sendFeishu = vi.fn()
    const sendFeishuCard = vi.fn()
    const kick = vi.spyOn(h.effects, 'kickWaitingLaunch')
    const bridge = new DirectorBridge({
      director: { store, triggerAutoHeal, recordEventInSession } as unknown as DirectorService,
      options: h.options, host: h.host, events: h.events, now: h.now, sendFeishu, sendFeishuCard, sendWechat: vi.fn(),
    })
    h.advance(9)
    await h.make(bridge).tick()
    expect(h.onError).not.toHaveBeenCalled()
    expect(triggerAutoHeal).not.toHaveBeenCalled()
    expect(kick).not.toHaveBeenCalled()
    expect(sendFeishuCard).not.toHaveBeenCalled()
    expect(sendFeishu).toHaveBeenCalledOnce()
    expect(recordEventInSession).toHaveBeenCalledOnce()
    expect(store.getSession(session.id)?.focusTicketId).toBe('other')
  })
})
