// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Events } from '../src/pages'

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json' },
})
const at = '2026-12-13T15:00:00.000Z'
const main = { id: 6, kind: 'system', level: 'info', text: '系统已启动', at }
const blocked = {
  id: 5, kind: 'director.precheck_blocked', level: 'warn', text: '派发任务：本轮只读，不执行写入或派发。', at,
  approval: { status: 'blocked', tool: 'dispatch_ticket', rule: 'READ_ONLY_TURN' },
}
const failed = {
  id: 4, kind: 'director.confirm_approved', level: 'warn', text: '派发任务：已批准，但执行失败。', at,
  approval: { status: 'failed', tool: 'dispatch_ticket', reference: 'AB23' },
}

describe('事件流 → 审批记录', () => {
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); location.hash = '' })

  it('opens from the keyboard; searches the current page locally and returns from older records', async () => {
    const fetcher = vi.fn(async (input: string) => {
      const { pathname, searchParams } = new URL(input, 'http://localhost')
      if (pathname === '/api/events') return json({ items: [main] })
      if (pathname !== '/api/events/approvals') return json({}, 404)
      if (searchParams.get('before') === '4') return json({ items: [{ ...failed, id: 3, text: '派发任务：已发起确认，当时尚未执行。', approval: { status: 'requested' } }] })
      return json({ items: [blocked, failed], nextBefore: 4 })
    })
    vi.stubGlobal('fetch', fetcher)
    location.hash = '#/events'
    render(<Events />)
    await screen.findByText(main.text)
    fireEvent.keyDown(screen.getByRole('tab', { name: '全部' }), { key: 'End' })
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: '审批记录' }))
    await screen.findByText('预检拦截')
    expect(screen.queryByText(main.text)).toBeNull()
    expect(screen.getByText('执行失败')).toBeTruthy()
    expect(screen.getByText('READ_ONLY_TURN')).toBeTruthy()
    expect(screen.queryByText('执行成功')).toBeNull()
    const search = screen.getByRole('searchbox')
    fireEvent.change(search, { target: { value: '#ab23' } })
    expect(screen.queryByText('预检拦截')).toBeNull()
    expect(screen.getByText(failed.text)).toBeTruthy()
    fireEvent.change(search, { target: { value: 'read_only' } })
    expect(screen.queryByText(failed.text)).toBeNull()
    expect(screen.getByText(blocked.text)).toBeTruthy()
    expect(fetcher).toHaveBeenCalledTimes(2)
    fireEvent.keyDown(search, { key: 'Escape' })
    fireEvent.click(screen.getByRole('button', { name: '更早记录' }))
    expect(await screen.findByText('发起确认')).toBeTruthy()
    expect(fetcher.mock.calls.at(-1)?.[0]).toContain('before=4')
    fireEvent.click(screen.getByRole('button', { name: '上一页' }))
    await screen.findByText('执行失败')
    fireEvent.click(screen.getByRole('tab', { name: '全部' }))
    expect(await screen.findByText(main.text)).toBeTruthy()
    expect(screen.queryByText('发起确认')).toBeNull()
  })

  it('does not mistake an old server’s general-purpose feed for a sanitized history', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ items: [main] })))
    location.hash = '#/events'
    render(<Events />)
    await screen.findByText(main.text)
    fireEvent.click(screen.getByRole('tab', { name: '审批记录' }))
    expect(await screen.findByText('没有审批或拦截记录。')).toBeTruthy()
    expect(screen.queryByText(main.text)).toBeNull()
  })
})
