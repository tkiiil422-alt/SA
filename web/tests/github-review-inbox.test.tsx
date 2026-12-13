// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SchedulerPage } from '../src/scheduler'
import { Settings } from '../src/settings'

afterEach(() => { cleanup(); vi.unstubAllGlobals(); window.location.hash = '' })

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } })
const event = {
  id: 1, ruleId: 'new_issue', repo: 'sample/weekly', kind: 'issues', number: 12, duplicates: 2,
  receivedAt: '2026-12-10T04:05:00.000Z', html_url: 'https://example.invalid/PRIVATE_URL', title: 'PRIVATE_TITLE',
}

describe('GitHub 事件收件箱', () => {
  it('只在用户打开时请求，显示重复计数，只用可信字段构造来源链接', async () => {
    const calls: string[] = []
    vi.stubGlobal('fetch', async (url: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(url), 'https://example.invalid/').pathname
      calls.push((init?.method || 'GET') + ' ' + path)
      return json({ items: path.endsWith('/event-inbox') ? [
        event, { ...event, id: 2, kind: 'pull_request', duplicates: 0, number: 45 },
        { ...event, id: 3, repo: 'sample/..', duplicates: 0 },
      ] : [] })
    })
    render(<SchedulerPage />)
    expect(calls).toEqual(['GET /api/schedules'])
    fireEvent.click(screen.getByRole('button', { name: '事件收件箱' }))
    const source = await screen.findByRole('link', { name: 'sample/weekly · Issue #12' })
    expect(source.getAttribute('href')).toBe('https://github.com/sample/weekly/issues/12')
    expect(screen.getByRole('link', { name: /PR #45/ }).getAttribute('href')).toBe('https://github.com/sample/weekly/pull/45')
    expect(screen.getByText(/已合并 2 次重复投递/)).toBeTruthy()
    expect(screen.queryByRole('link', { name: /^sample\/\.\./ })).toBeNull()
    expect(document.body.innerHTML).not.toContain('PRIVATE_')
    fireEvent.click(screen.getByRole('button', { name: '关闭' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(calls).toEqual(['GET /api/schedules', 'GET /api/schedules/event-inbox'])
  })

  it('读取失败不显示空记录，刷新成功后能展示空态', async () => {
    let failed = true
    vi.stubGlobal('fetch', async (url: RequestInfo | URL) =>
      failed && String(url).endsWith('/event-inbox') ? json({ error: 'failed' }, 500) : json({ items: [] }))
    render(<SchedulerPage />)
    fireEvent.click(screen.getByRole('button', { name: '事件收件箱' }))
    await screen.findByText(/收件箱读取失败/)
    expect(screen.queryByText(/暂无匹配的 GitHub 事件/)).toBeNull()
    failed = false
    fireEvent.click(screen.getByRole('button', { name: '刷新收件箱' }))
    await screen.findByText(/暂无匹配的 GitHub 事件/)
  })

  it('设置只收件动作会切换到独立回调，隐藏自动派单参数，显式保存才发出 PUT', async () => {
    const writes: unknown[] = []
    window.location.hash = '#/settings/webhooks'
    vi.stubGlobal('fetch', async (_url: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'PUT') writes.push(JSON.parse(String(init.body)))
      return json({ inbound: [], outbound: [], deliveries: [] })
    })
    render(<Settings />)
    fireEvent.click(await screen.findByRole('button', { name: /添加入站规则/ }))
    const change = (label: RegExp, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } })
    change(/触发动作/, 'review_issue')
    expect(screen.getByText(/\/webhooks\/in_.*\/review/)).toBeTruthy()
    expect(screen.getByText(/application\/json 和 Issues/)).toBeTruthy()
    expect(screen.queryByText(/触发关键词/)).toBeNull()
    change(/触发动作/, 'review_pr')
    expect(screen.getByText(/application\/json 和 Pull requests/)).toBeTruthy()
    change(/^名称$/, 'PR 记录')
    change(/指定仓库/, 'sample/weekly')
    change(/GitHub 签名密钥/, 'synthetic-test-only-secret')
    expect(writes).toEqual([])
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(writes).toHaveLength(1))
    expect(writes[0]).toMatchObject({ inbound: [{ kind: 'github', action: 'review_pr', repoFilter: 'sample/weekly', name: 'PR 记录' }] })
    expect(JSON.stringify(writes[0])).not.toContain('_new')
  })
})
