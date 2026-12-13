// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TicketDetail } from '../src/tickets'

const draft = { name: '数据核对', content: '核对字段与记录数。', proof: 'b'.repeat(64), revision: 0 }
const calls: { url: string; method: string; data?: unknown }[] = []
function setup(overrides = {}, conflict = false) {
  const receipt = { ticketId: 't1', status: 'verified', needsDecision: false,
    deliverables: [], evidences: [], criteria: [], pendingItems: [], generatedAt: new Date().toISOString() }
  const ticket = { id: 't1', status: 'ended', outcome: 'completed', title: '已完成测试任务',
    reports: [], inputs: [], receipt, ...overrides }
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'https://fixture.invalid/').pathname
    const method = init?.method || 'GET'
    const data = init?.body ? JSON.parse(String(init.body)) : undefined
    calls.push({ url, method, data })
    if (url.endsWith('/skill-draft')) return new Response(JSON.stringify(method === 'GET' ? draft : conflict
      ? { message: '验收结果有变化，请重新打开草稿。' } : { ...data, revision: 1 }), { status: method === 'PUT' && conflict ? 409 : 200 })
    return new Response(JSON.stringify(ticket))
  })
  render(<TicketDetail id="t1" />)
}
afterEach(() => { cleanup(); vi.unstubAllGlobals(); calls.length = 0 })
describe('任务详情 → 结果与回执 → 技能草稿', () => {
  it('用户再点才起草，保存前能编辑，不调用技能发布和计划接口', async () => {
    setup()
    const trigger = await screen.findByRole('button', { name: '起草复用技能' })
    expect(calls.map(c => c.url)).not.toContain('/api/tickets/t1/skill-draft')
    fireEvent.click(trigger)
    const sheet = within(await screen.findByRole('dialog', { name: '技能草稿' }))
    const content = await sheet.findByLabelText('复用步骤与验收方法')
    fireEvent.change(content, { target: { value: '按实际列名对照。' } })
    fireEvent.click(sheet.getByRole('button', { name: '保存草稿' }))
    await sheet.findByText(/已保存到这张任务/)
    expect(calls.filter(c => c.method !== 'GET')).toEqual([{ method: 'PUT', url: '/api/tickets/t1/skill-draft',
      data: { ...draft, content: '按实际列名对照。' } }])
    expect(sheet.getByRole('button', { name: '导出 Markdown' })).toBeTruthy()
  })
  it('更新冲突时保留未保存的文字，不自动重试', async () => {
    setup({}, true)
    fireEvent.click(await screen.findByRole('button', { name: '起草复用技能' }))
    const content = await screen.findByLabelText('复用步骤与验收方法') as HTMLTextAreaElement
    fireEvent.change(content, { target: { value: '待确认版本' } })
    fireEvent.click(screen.getByRole('button', { name: '保存草稿' }))
    expect((await screen.findByRole('alert')).textContent).toContain('验收结果有变化')
    expect(content.value).toBe('待确认版本')
    expect(calls.filter(c => c.method !== 'GET')).toHaveLength(1)
  })
  it.each(['dropped', 'closed', 'stopped'])('不从非成功终态 %s 起草', async outcome => {
    setup({ outcome })
    await waitFor(() => expect(screen.getByText('已完成测试任务')).toBeTruthy())
    expect(screen.queryByRole('button', { name: '起草复用技能' })).toBeNull()
  })
})
