import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { defaultOptions } from '../src/admin/options.ts'
import { requestedRunner, runnerIntent } from '../src/director/capability-selection.ts'
import { DirectorStore } from '../src/director/store.ts'
import { DirectorToolExecutor, type DirectorToolsDeps } from '../src/director/tools.ts'

describe('明确的执行器选择与否定', () => {
  it.each([
    ['不要用 Codex，交给 Claude Code', 'claude-code'],
    ['不要使用 Codex', undefined],
    ['别再用 PI-CLI，改用 CodeX', 'codex'],
    ['请禁止使用 CLAUDECODE；交给 OpenCode', 'opencode'],
    ['用 Codex，不对，改用 PI', 'pi'],
    ['用 Claude Code，别用 Claude-Code', undefined],
    ['不要用 Pi，不要派给 Codex', undefined],
    ['不允许使用 Codex，改交给 PI-cli', 'pi'],
    ['不是用 Codex，而是让 Claude Code 做', 'claude-code'],
    ['用 Codex，改交给 ClaudeCode', 'claude-code'],
    ['请使用 API 检查 pipelines，不用拼接参数', undefined],
    ['使用 pi-tools 统计数据', undefined],
    ['用 PiP 整理 API 文档', undefined],
    ['只用 PI-CLI 完成', 'pi'],
    ['请交给 clAUdeCode 整理', 'claude-code'],
    ['指定 Claude-Code', 'claude-code'],
    ['派给 Script', 'script'],
    ['切换到 AGY', 'agy'],
    ['由 Codex 实现，让 Pi 复查', 'codex'],
  ])('%s → %s', (text, expected) => {
    expect(requestedRunner(text)).toBe(expected)
  })
})

describe('排除范围只跟随本条指令和同一名单', () => {
  it('收集多个明确排除项，不把 API、路径或裸名称当作执行器选择', () => {
    const intent = runnerIntent('请不要再把任务交给 Codex、PI-cli 或 Claude Code，请用 OpenCode 查看 API')
    expect([...intent.excluded]).toEqual(['codex', 'pi', 'claude-code'])
    expect(intent.required).toBe('opencode')
    expect(runnerIntent('看看 Codex 的结果，使用 API 或 pip 安装工具').excluded.size).toBe(0)
    expect(requestedRunner('读取 /bin/pi 与 Claude Code 的说明')).toBeUndefined()
  })

  it('分别用不表示禁止，不会把对比组当成排除名单', () => {
    expect(runnerIntent('请分别用 Codex 和 Pi 整理报表').excluded.size).toBe(0)
  })

  it('明确改口才可撤销同名排除，不清除其他禁用项', () => {
    const intent = runnerIntent('别用 Pi；不要使用 Claude-Code，还是用 ClaudeCode 吧。')
    expect(intent.required).toBe('claude-code')
    expect([...intent.excluded]).toEqual(['pi'])
    expect(requestedRunner('不要用 Codex，用 Codex 写的报告做参考')).toBeUndefined()
  })
})

const databases: DatabaseSync[] = []
afterEach(() => { for (const db of databases.splice(0)) db.close() })

function fixture() {
  const db = new DatabaseSync(':memory:')
  databases.push(db)
  const store = new DirectorStore(db)
  const session = store.getOrCreateSession('web', 'owner')
  const config = defaultOptions({})
  const createTicket = vi.fn(async (..._args: unknown[]) => ({ triggerId: 'tr_1', ticketId: 'ticket_1', decision: 'accept' }))
  const stopTicket = vi.fn()
  const tools = new DirectorToolExecutor({
    store,
    options: { get: () => config },
    redact: (s: string) => s,
    host: { createTicket, stopTicket, ticket: (id: string) => ({ id, title: '样例', status: 'open', needsPerson: false }) },
    runners: { get: (id: string) => ['codex', 'claude-code', 'pi'].includes(id) ? { id, available: () => true } : undefined },
    multiRunner: { getRunnerMeta: () => ({ runnerId: 'pi' }) },
  } as unknown as DirectorToolsDeps)
  const run = (name: string, args: Record<string, unknown>, userMessage: string) =>
    tools.run(name, args, { session, userMessage, confirmHighRisk: true })
  return { createTicket, stopTicket, run, store }
}

describe('真实 Director 工具入口尊重被排除的执行器', () => {
  it('用户否定旧引擎并指定新引擎，模型省略时按新选择派发', async () => {
    const h = fixture()
    const res = await h.run('dispatch_ticket', { prompt: '整理报表' }, '不要用 Codex，交给 Claude Code 整理报表')
    expect(res.ok).toBe(true)
    expect(h.createTicket).toHaveBeenCalledTimes(1)
    expect(h.createTicket.mock.calls[0]?.[7]).toMatchObject({ runnerId: 'claude-code' })
  })

  it.each([
    ['不要使用 Codex', 'codex'],
    ['不要使用 Codex', undefined],
    ['不要用 Pi', undefined],
    ['不要用 Codex，交给 Claude Code', 'codex'],
    ['不要用 Codex，交给 Claude Code', 'pi'],
  ])('拒绝违规/隐式派发：%s，模型给出 %s', async (text, runnerId) => {
    const h = fixture()
    const res = await h.run('dispatch_ticket', { prompt: '整理报表', runnerId }, text)
    expect(res.ok).toBe(false)
    expect(h.createTicket).not.toHaveBeenCalled()
    expect(h.store.listPendingActions()).toHaveLength(0)
  })

  it('对比组包含排除项时，不能部分派单；交接也不能先停原工单', async () => {
    const h = fixture()
    const text = '不要使用 Codex'
    const compare = await h.run('workbench_compare', { prompt: '对比报表', runners: ['pi', 'codex'] }, text)
    expect(compare.ok).toBe(false)
    expect(h.createTicket).not.toHaveBeenCalled()
    const handoff = await h.run('workbench_handoff', { ticketId: 'ticket_1', toRunnerId: 'codex' }, text)
    expect(handoff.ok).toBe(false)
    expect(h.stopTicket).not.toHaveBeenCalled()
  })
})
