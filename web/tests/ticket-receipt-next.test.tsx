// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TicketDetail } from '../src/tickets'

function fixture() {
  const item = (id: string, status: string, required = true) => ({
    id, status, required, text: 'private-condition', evidences: [],
  })
  return {
    id: 't1', status: 'ended', outcome: 'completed', stageLabel: '已完成', title: '核对结果', reports: [], inputs: [],
    goal: { status: 'met', last: { met: true, kind: 'check', commands: [{ code: 0, command: 'private-command' }] } },
    receipt: { ticketId: 't1', status: 'pending', needsDecision: false, contractVersion: 2, generatedAt: 'a',
      deliverables: [], pendingItems: ['private-log'],
      criteria: [item('c1', 'pending'), item('c2', 'passed'), item('c3', 'pending', false)],
      evidences: [{ id: 'e1', criterionId: 'c1', kind: 'file', passed: true, summary: 'private-record' }],
    },
  }
}
function setup(ticket = fixture()) {
  const posts: { url: string; body: string }[] = []
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'https://fixture.invalid/').pathname
    if (init?.method === 'POST') posts.push({ url, body: String(init.body) })
    return new Response(JSON.stringify(init?.method === 'POST' ? { ok: true } : ticket))
  })
  render(<TicketDetail id="t1" />)
  return { ticket, posts }
}
const draft = () => screen.findByRole('button', { name: '起草补验请求' })
const input = () => screen.getByPlaceholderText(/写一句话重新打开/) as HTMLTextAreaElement
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

describe('任务详情 → 结果与回执 → 补验交接', () => {
  it('执行完成不等于验收通过：解释未采用的旧证据，只起草必选项，不转发任务文本或记录', async () => {
    const { posts } = setup()
    const hint = within(await screen.findByRole('region', { name: '验收下一步' }))
    expect(hint.getByText(/退出码.*0/)).toBeTruthy()
    expect(hint.getByText(/同编号.*未计入/)).toBeTruthy()
    expect(hint.getByText(/缺证据 1 项/)).toBeTruthy()
    expect(screen.queryByText('已完成')).toBeNull()
    fireEvent.click(await draft())
    expect(input().value).toMatch(/v2.*c1/)
    expect(input().value).not.toMatch(/private-|c2|c3/)
    expect(document.activeElement).toBe(input())
    expect(posts).toEqual([])
    expect(screen.queryByRole('button', { name: '起草复用技能' })).toBeNull()
  })

  it('只在本人发送时重新打开，编辑后不还原草稿，生成时间变化不构成版本冲突', async () => {
    const { ticket, posts } = setup()
    fireEvent.click(await draft())
    fireEvent.change(input(), { target: { value: '改过的内容，只检查 c1' } })
    ticket.receipt.generatedAt = 'b'
    fireEvent.click(screen.getByRole('button', { name: '重新打开并发送' }))
    await waitFor(() => expect(posts).toEqual([{ url: '/api/tickets/t1/reply', body: JSON.stringify({ text: '改过的内容，只检查 c1' }) }]))
  })

  it('保留用户已有文字，不覆盖或追加；允许清空后起草', async () => {
    setup()
    await draft()
    fireEvent.change(input(), { target: { value: '尚未发出去的追问' } })
    fireEvent.click(await draft())
    expect(input().value).toBe('尚未发出去的追问')
    fireEvent.change(input(), { target: { value: '' } })
    expect((await draft() as HTMLButtonElement).disabled).toBe(false)
  })

  it('回执或约定变化拦住过期草稿，包括快捷键；不丢原文', async () => {
    const { ticket, posts } = setup()
    fireEvent.click(await draft())
    const original = input().value
    ticket.receipt.contractVersion++
    fireEvent.keyDown(input(), { key: 'Enter', ctrlKey: true })
    await screen.findByText(/请清空输入框后重新起草/)
    expect(posts).toEqual([])
    expect(input().value).toBe(original)
    expect((screen.getByRole('button', { name: '重新打开并发送' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(input(), { target: { value: '' } })
    fireEvent.click(await draft())
    expect(input().value).toMatch(/v3/)
  })

  it('标明失败项；不把任意自定义编号带入草稿，不把失败命令说成成功', async () => {
    const ticket = fixture()
    ticket.goal.last.commands[0]!.code = 7
    ticket.receipt.status = 'partial'
    Object.assign(ticket.receipt.criteria[0]!, { id: 'private-id', status: 'failed' })
    setup(ticket)
    const hint = within(await screen.findByRole('region', { name: '验收下一步' }))
    expect(hint.getByText(/未通过 1 项/)).toBeTruthy()
    expect(hint.queryByText(/退出码.*0/)).toBeNull()
    fireEvent.click(await draft())
    expect(input().value).toContain('第 1 项')
    expect(input().value).not.toMatch(/private-/)
  })

  it.each(['wrong-ticket', 'waiting', 'open', 'stopped', 'verified'])('不向 %s 任务推荐重新打开', async mode => {
    const ticket = fixture()
    if (mode === 'wrong-ticket') ticket.receipt.ticketId = 't2'
    if (mode === 'waiting') ticket.receipt.needsDecision = true
    if (mode === 'open') { ticket.status = 'open'; Object.assign(ticket, { attention: { question: '请确认' } }) }
    if (mode === 'stopped') ticket.outcome = 'stopped'
    if (mode === 'verified') {
      ticket.receipt.status = 'verified'
      ticket.receipt.pendingItems = []
      ticket.receipt.criteria[0]!.status = 'passed'
    }
    setup(ticket)
    await screen.findByText('核对结果')
    expect(screen.queryByRole('button', { name: '起草补验请求' })).toBeNull()
  })
})
