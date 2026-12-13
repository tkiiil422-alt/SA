// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Events } from '../src/pages'
import { ToastHost } from '../src/ui'

const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { 'content-type': 'application/json' },
})

describe('事件流 → 系统问题总结', () => {
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); location.hash = '' })

  it('opens from events and keeps the original event feed; reports, resolves and reopens a single issue', async () => {
    const description = '键盘挡住了输入框'
    const time = '2026-12-13T15:00:00.000Z'
    const item = { id: 7, source: 'user', description, firstAt: time, lastAt: time, count: 2, resolved: false }
    let saved = false
    const writes: unknown[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const { pathname, searchParams } = new URL(String(input), 'http://localhost/')
      if (pathname === '/api/events') return json({ items: [{ id: 1, kind: 'info', text: '服务已启动', at: time }] })
      if (init?.method === 'POST' || init?.method === 'PUT') {
        const body = JSON.parse(String(init.body))
        writes.push([pathname, init.method, body])
        saved = true
        if (init.method === 'PUT') item.resolved = body.resolved
        return json({ item })
      }
      const filter = searchParams.get('status')
      const match = filter === 'all' || (filter === 'resolved') === item.resolved
      return json({ open: Number(saved && !item.resolved), resolved: Number(saved && item.resolved), items: saved && match ? [item] : [] })
    }))
    location.hash = '#/events'
    const view = render(<Events />)
    expect(await screen.findByText('服务已启动')).toBeTruthy()
    location.hash = screen.getByRole('link', { name: /系统问题总结/ }).getAttribute('href')!
    view.rerender(<Events />)
    expect(await screen.findByText('还没有问题记录。')).toBeTruthy()
    const input = screen.getByLabelText('记录一个问题') as HTMLTextAreaElement
    fireEvent.change(input, { target: { value: description } })
    fireEvent.click(screen.getByRole('button', { name: '记录问题' }))
    expect(await screen.findByText(/用户反馈 · 2 次/)).toBeTruthy()
    expect(input.value).toBe('')
    fireEvent.click(screen.getByRole('button', { name: '标为已解决问题 #7' }))
    fireEvent.click(await screen.findByRole('tab', { name: '已解决 1' }))
    fireEvent.click(await screen.findByRole('button', { name: '重新打开问题 #7' }))
    await waitFor(() => expect(screen.getByText('暂无已解决的问题。')).toBeTruthy())
    expect(writes).toEqual([
      ['/api/events/issues', 'POST', { description }],
      ['/api/events/issues/7', 'PUT', { resolved: true, expectedCount: 2 }],
      ['/api/events/issues/7', 'PUT', { resolved: false, expectedCount: 2 }],
    ])
  })

  it('keeps a rejected draft and does not claim success', async () => {
    const err = '请勿提交日志'
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => init?.method === 'POST'
      ? json({ message: err }, 400) : json({ open: 0, resolved: 0, items: [] })))
    location.hash = '#/events/issues'
    render(<><Events /><ToastHost /></>)
    const input = screen.getByLabelText('记录一个问题') as HTMLTextAreaElement
    fireEvent.change(input, { target: { value: '[ERROR] test' } })
    fireEvent.click(screen.getByRole('button', { name: '记录问题' }))
    expect((await screen.findByRole('status')).textContent).toContain(err)
    expect(input.value).toBe('[ERROR] test')
    expect(screen.queryByText('问题已记录')).toBeNull()
  })

  it('keeps search local, navigates filters by keyboard and preserves an encoded ticket link', async () => {
    const at = '2026-12-13T15:00:00.000Z'
    const fetcher = vi.fn(async (url: string) => {
      const { searchParams } = new URL(url, 'http://localhost/')
      const items = [
        { id: 2, at, text: '刷新失败', level: 'warn', kind: 'director.retry', ticketId: 'demo/t7' },
        { id: 1, at, text: '已连接', level: 'info', kind: 'session.start' },
      ]
      return json({ items: items.filter(e => !searchParams.get('level') || e.level === searchParams.get('level')) })
    })
    vi.stubGlobal('fetch', fetcher)
    location.hash = '#/events'
    render(<Events />)
    expect(await screen.findByText('已连接')).toBeTruthy()
    const search = screen.getByRole('searchbox')
    fireEvent.change(search, { target: { value: 'T7' } })
    expect(screen.queryByText('已连接')).toBeNull()
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('link', { name: '查看任务' }).getAttribute('href')).toBe('#/tickets/demo%2Ft7')
    fireEvent.keyDown(search, { key: 'Escape' })
    expect(screen.getByText('已连接')).toBeTruthy()
    fireEvent.keyDown(screen.getByRole('tab', { name: '全部' }), { key: 'ArrowRight' })
    await screen.findByText('刷新失败')
    expect(fetcher.mock.calls.at(-1)?.[0]).toContain('&level=warn')
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: '警告' }))
    expect(screen.queryByText('已连接')).toBeNull()
  })

  it('preserves the issue form and keyboard shortcut without double submission', async () => {
    const writes: unknown[] = []
    const d = { open: 0, resolved: 0, items: [] }
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
      if (init?.method === 'POST') writes.push(JSON.parse(String(init.body)))
      return json(d)
    }))
    location.hash = '#/events/issues'
    render(<Events />)
    const field = screen.getByLabelText('记录一个问题') as HTMLTextAreaElement
    fireEvent.change(field, { target: { value: '手机端未显示通知' } })
    fireEvent.keyDown(field, { key: 'Enter', ctrlKey: true, isComposing: true })
    expect(writes).toEqual([])
    fireEvent.keyDown(field, { key: 'Enter', ctrlKey: true })
    await waitFor(() => expect(field.value).toBe(''))
    expect(writes).toEqual([{ description: '手机端未显示通知' }])
    expect(screen.getByRole('link', { name: '返回事件流' }).getAttribute('href')).toBe('#/events')
  })
})
