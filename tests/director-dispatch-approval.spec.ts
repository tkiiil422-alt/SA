import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AdminHost, CreateTicketResult } from '../src/admin/host.ts'
import { defaultOptions, OptionsStore } from '../src/admin/options.ts'
import { DirectorStore } from '../src/director/store.ts'
import { DirectorService } from '../src/director/service.ts'
import { EventLog } from '../src/ledger/events.ts'
import { Ledger } from '../src/ledger/ledger.ts'

const release: Array<() => void> = []
afterEach(() => { for (const close of release.splice(0)) close() })

function fixture(options: { missing?: boolean; ignored?: boolean; followup?: string; failure?: string } = {}) {
  const db = new DatabaseSync(':memory:')
  const store = new DirectorStore(db)
  const session = store.getOrCreateSession('web', 'owner')
  const config = defaultOptions({})
  config.models.providers = [{
    id: 'mock', name: 'Mock', api: 'openai-completions', baseUrl: 'http://127.0.0.1:9',
    apiKey: 'fake', sessionHeader: '', enabled: true,
    models: [{ id: 'm', label: 'M', description: '', reasoning: false, vision: false,
      contextWindow: 64000, maxTokens: 4096, autoPick: true, price: { input: 0, cacheRead: 0, output: 0 } }],
  }]
  config.models.routing.worker = { provider: 'mock', model: 'm' }
  config.models.routing.assessor = { ...config.models.routing.assessor, provider: 'mock', model: 'm' }
  config.director.model = { provider: 'mock', model: 'm' }
  config.director.confirmHighRisk = true
  config.director.enabled = true
  config.director.systemAutonomy = 'confirm_all'
  config.director.autoHeal = true
  let sourceExists = !options.missing
  const createTicket = vi.fn<AdminHost['createTicket']>(async (): Promise<CreateTicketResult> => ({
    triggerId: 'trigger', threadKey: 'web:thread', threadId: 'thread',
    ...(options.ignored ? { decision: 'ignore' } : { ticketId: 'report_new', decision: 'accept' }),
  }))
  const host = {
    createTicket,
    overview: () => ({ paused: false, slots: { used: 0, max: 2 }, tickets: { open: 0, running: 0, needsPerson: 0 }, attentionTickets: [] }),
    listTickets: () => ({ items: [], total: 0 }),
    ticket: (id: string) => sourceExists && id === 'report_base'
      ? { id, title: '上月报表', status: 'ended', outcome: 'completed' } : undefined,
  } as unknown as AdminHost
  const followup = options.followup ?? '检查报表行数并汇报'
  const dispatch = {
    prompt: '整理本月报表并核对合计', fromTicketId: 'report_base', runnerId: 'codex', secrets: ['REPORT_READONLY'],
    goal_json: JSON.stringify({ description: '汇总金额', criteria: ['金额一致', '日期准确'], requireEvidence: true, maxRounds: 3, maxUsd: 1 }),
    onComplete: followup, onFailure: options.failure ?? 'report',
  }
  let step = 0
  const model = vi.fn(async () => ++step === 1
    ? { ok: true as const, status: 200, latencyMs: 1, text: '', toolCalls: [{ id: 'dispatch', name: 'dispatch_ticket', arguments: dispatch }] }
    : { ok: true as const, status: 200, latencyMs: 1, text: '已完成报表并登记后续动作。', toolCalls: [] })
  const svc = new DirectorService({
    host, options: new OptionsStore(join(tmpdir(), randomUUID() + '.json'), config),
    store, events: new EventLog(db), ledger: new Ledger(db), callTool: model, redact: s => s.replaceAll('test-private-value', '***'),
  })
  release.push(() => { svc.close(); db.close() })
  const chat = (text = '用 Codex 承接 report_base 工单，整理报表，完成后检查报表行数并汇报') =>
    svc.chat({ channel: 'web', userId: 'owner', sessionId: session.id, text })
  return { store, chat, svc, session, createTicket, model, dispatch, removeSource: () => { sourceExists = false } }
}

describe('Director：授权派单必须保持原任务和后续约定', () => {
  it('审批未通过时，用真实短码收口；不能把模型自述写进对话当成任务完成', async () => {
    const h = fixture()
    const first = await h.chat()
    expect(h.createTicket).not.toHaveBeenCalled()
    expect(h.store.listFollowups()).toHaveLength(0)
    expect(first.pendingActions).toHaveLength(1)
    const action = first.pendingActions[0]!
    expect(first.reply).toContain(action.id)
    expect(first.reply).toContain('尚未派发')
    expect(first.reply).not.toContain('已完成报表')
    expect(action.summary).toContain(h.dispatch.fromTicketId)
    expect(action.summary).toContain(h.dispatch.onComplete)
    expect(action.summary).toContain('失败仅汇报')
    expect(h.model).toHaveBeenCalledTimes(1)
    expect(h.store.activeMessages(first.sessionId, 10).at(-1)?.content).toBe(first.reply)
  })

  it.each(['report', 'continue'])('单次批准后按原来源、逐项验收条件、失败策略 %s 建立一次续接', async failure => {
    const h = fixture({ failure })
    const first = await h.chat()
    const code = first.pendingActions[0]!.id
    const approved = await h.chat('/确认 ' + code)
    expect(approved.reply).toContain('report_new')
    expect(approved.reply).toContain('已登记')
    expect(approved.reply).not.toContain('已完成报表')
    expect(h.createTicket).toHaveBeenCalledTimes(1)
    const call = h.createTicket.mock.calls[0]!
    expect(call[8]).toBe('report_base')
    expect(call[2]).toEqual(['REPORT_READONLY'])
    expect(call[7]).toMatchObject({ runnerId: 'codex' })
    expect(call[5]).toMatchObject({
      requireEvidence: true, maxUsd: 1, maxRounds: 3,
      criteria: [{ id: 'c1', text: '金额一致', required: true }, { id: 'c2', text: '日期准确', required: true }],
    })
    expect(call[5]?.text.split('验收标准：')).toHaveLength(2)
    expect(h.store.listFollowups(h.session.id, true)).toMatchObject([{
      targetId: 'report_new', triggerKind: 'ticket.ended', instruction: h.dispatch.onComplete, onFailure: failure,
    }])
    await h.chat('/确认 ' + code)
    expect(h.createTicket).toHaveBeenCalledTimes(1)
    expect(h.store.claimPendingFollowups('ticket.ended', 'report_base')).toHaveLength(0)
    expect(h.store.claimPendingFollowups('ticket.ended', 'report_new')).toHaveLength(1)
    expect(h.store.claimPendingFollowups('ticket.ended', 'report_new')).toHaveLength(0)
  })

  it('一开始就没有承接来源，不生成无效审批或声称成功', async () => {
    const h = fixture({ missing: true })
    const result = await h.chat()
    expect(result.reply).toContain('不存在')
    expect(result.pendingActions).toHaveLength(0)
    expect(h.createTicket).not.toHaveBeenCalled()
    expect(h.model).toHaveBeenCalledTimes(1)
  })

  it('自动续接说明中含需脱敏文本时，不生成隐藏范围的审批', async () => {
    const h = fixture({ followup: '检查 test-private-value' })
    const result = await h.chat()
    expect(result.pendingActions).toHaveLength(0)
    expect(h.createTicket).not.toHaveBeenCalled()
    expect(result.reply).not.toContain('test-private-value')
  })

  it('取消后，旧短码不能启动派单或登记续接', async () => {
    const h = fixture()
    const code = (await h.chat()).pendingActions[0]!.id
    await h.svc.decidePendingAction(code, 'reject')
    expect((await h.svc.decidePendingAction(code, 'approve')).ok).toBe(false)
    expect(h.createTicket).not.toHaveBeenCalled()
    expect(h.store.listFollowups()).toHaveLength(0)
  })

  it('承接来源在确认前消失不能降级成全新空白工单，也不能启动自动重派', async () => {
    const h = fixture()
    const code = (await h.chat()).pendingActions[0]!.id
    h.removeSource()
    const healed = vi.spyOn(h.svc, 'triggerAutoHeal')
    const response = await h.chat('/确认 ' + code)
    expect(response.reply).toContain('不存在')
    expect(response.reply).not.toContain('已自动启动')
    await new Promise(resolve => setImmediate(resolve))
    expect(healed).not.toHaveBeenCalled()
    expect(h.createTicket).not.toHaveBeenCalled()
    expect(h.store.listFollowups()).toHaveLength(0)
  })

  it('没有工单 ID 时不声称派发成功，也不重复派单', async () => {
    const h = fixture({ ignored: true })
    const code = (await h.chat()).pendingActions[0]!.id
    const result = await h.svc.decidePendingAction(code, 'approve')
    expect(result.ok).toBe(false)
    expect(result.message).toContain('工单 ID')
    expect(h.store.listFollowups()).toHaveLength(0)
    expect((await h.svc.decidePendingAction(code, 'approve')).ok).toBe(false)
    expect(h.createTicket).toHaveBeenCalledTimes(1)
  })

  it.each(['推测承诺', '前置失败仅汇报'])('%s 即使模型请求派单也只能汇报，不能误称完成', async mode => {
    const h = fixture()
    h.dispatch.secrets.length = 0
    const inferred = mode === '推测承诺'
    if (!inferred) h.store.createFollowup({ sessionId: h.session.id, triggerKind: 'ticket.ended',
      targetId: 'report_base', instruction: '继续派单', onFailure: 'report' })
    const followups = h.store.claimPendingFollowups('ticket.ended', 'report_base')
    await h.svc.triggerAutoFollowup({ sessionId: h.session.id, eventKind: 'ticket.ended',
      targetId: 'report_base', outcomeOk: inferred, noticeText: '报表任务已结束',
      followups, inferredFromChat: inferred, pushReply: false })
    expect(h.createTicket).not.toHaveBeenCalled()
    expect(h.store.listPendingActions(h.session.id, true)).toHaveLength(0)
    const last = h.store.activeMessages(h.session.id, 12).at(-1)?.content
    expect(last).toContain('仅汇报')
    expect(last).not.toContain('已完成报表')
  })

  it.each(['已取消', '目标不匹配'])('不使用%s的续接记录发起新一轮', async reason => {
    const h = fixture()
    const fw = h.store.createFollowup({ sessionId: h.session.id, triggerKind: 'ticket.ended',
      targetId: 'report_base', instruction: '继续派单', onFailure: 'continue' })
    if (reason === '已取消') h.store.cancelFollowup(fw.id)
    const result = await h.svc.triggerAutoFollowup({ sessionId: h.session.id, eventKind: 'ticket.ended',
      targetId: reason === '已取消' ? 'report_base' : 'other', outcomeOk: true,
      noticeText: '报表任务已结束', followups: [fw], pushReply: false })
    expect(result).toBe(false)
    expect(h.model).not.toHaveBeenCalled()
    expect(h.createTicket).not.toHaveBeenCalled()
    expect(h.store.getFollowup(fw.id)?.status).toBe(reason === '已取消' ? 'cancelled' : 'pending')
  })

  it('失败仍继续须按原审批规则重新确认，不能复用先前许可', async () => {
    const h = fixture()
    h.store.createFollowup({ sessionId: h.session.id, triggerKind: 'ticket.ended',
      targetId: 'report_base', instruction: '继续派单', onFailure: 'continue' })
    const followups = h.store.claimPendingFollowups('ticket.ended', 'report_base')
    await h.svc.triggerAutoFollowup({ sessionId: h.session.id, eventKind: 'ticket.ended',
      targetId: 'report_base', outcomeOk: false, noticeText: '报表任务失败', followups, pushReply: false })
    expect(h.createTicket).not.toHaveBeenCalled()
    expect(h.store.listPendingActions(h.session.id, true)).toHaveLength(1)
    expect(h.store.activeMessages(h.session.id, 12).at(-1)?.content).toContain('尚未派发')
  })

  it('旧审批只有原始描述，不从摘要、原对话或旧焦点推断续接与承接任务', async () => {
    const h = fixture()
    h.store.addMessage({ sessionId: h.session.id, role: 'user', content: '承接 report_base，再定期发送。' })
    const legacy = h.store.createPendingAction({ sessionId: h.session.id, toolName: 'dispatch_ticket',
      summary: '完成后再执行外部动作', args: { prompt: '仅检查报表', secrets: ['REPORT_READONLY'] } })
    const result = await h.svc.decidePendingAction(legacy.id, 'approve')
    expect(result.ok).toBe(true)
    expect(h.createTicket.mock.calls[0]?.[8]).toBeUndefined()
    expect(h.store.listFollowups()).toHaveLength(0)
  })
})
