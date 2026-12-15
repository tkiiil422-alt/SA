// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Director } from '../src/director'
import { SchedulerPage } from '../src/scheduler'
import { Settings } from '../src/settings'

afterEach(() => { cleanup(); vi.unstubAllGlobals(); window.location.hash = ''; sessionStorage.clear() })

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
      failed && String(url).includes('/event-inbox') ? json({ error: 'failed' }, 500) : json({ items: [] }))
    render(<SchedulerPage />)
    fireEvent.click(screen.getByRole('button', { name: '事件收件箱' }))
    await screen.findByText(/收件箱读取失败/)
    expect(screen.queryByText(/暂无匹配的 GitHub 事件/)).toBeNull()
    failed = false
    fireEvent.click(screen.getByRole('button', { name: '刷新收件箱' }))
    await screen.findByText(/暂无匹配的 GitHub 事件/)
  })

  it('统计未读，不把重复投递算作新事件；按精确仓库、类型和已读状态交叉筛选', async () => {
    const writes: unknown[] = []
    let seen = false
    vi.stubGlobal('fetch', async (url: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'PUT') {
        writes.push([String(url), JSON.parse(String(init.body))])
        seen = !seen
        return json({ ok: true })
      }
      return json({ items: String(url).includes('/event-inbox?limit=500') ? [
        { ...event, readAt: seen ? event.receivedAt : null },
        { ...event, id: 2, kind: 'pull_request', number: 35, duplicates: 0, readAt: event.receivedAt },
        { ...event, id: 3, repo: 'sample/weekly-archive', duplicates: 0, readAt: null },
      ] : [] })
    })
    render(<SchedulerPage />)
    fireEvent.click(screen.getByRole('button', { name: '事件收件箱' }))
    const filter = await screen.findByLabelText('按仓库筛选')
    expect(screen.getByText('未读 2')).toBeTruthy()
    fireEvent.change(filter, { target: { value: event.repo } })
    expect(screen.queryByText(/weekly-archive ·/)).toBeNull()
    expect(screen.getByText('未读 1')).toBeTruthy()
    fireEvent.change(screen.getByLabelText('按事件类型筛选'), { target: { value: 'pull_request' } })
    expect(screen.queryByText(/Issue #12/)).toBeNull()
    expect(screen.getByText(/PR #35/)).toBeTruthy()
    fireEvent.change(screen.getByLabelText('按事件类型筛选'), { target: { value: '' } })
    fireEvent.click(screen.getByText('未读 1'))
    expect(screen.queryByText(/PR #35/)).toBeNull()
    expect(writes).toEqual([])
    fireEvent.click(screen.getByRole('button', { name: '标为已读' }))
    await screen.findByText('没有未读事件。')
    expect(writes).toEqual([['api/schedules/event-inbox/read', {
      id: 1, ruleId: 'new_issue', repo: 'sample/weekly', kind: 'issues', number: 12,
      receivedAt: event.receivedAt, read: true,
    }]])
    fireEvent.click(screen.getByText('全部 2'))
    fireEvent.change(screen.getByLabelText('按事件类型筛选'), { target: { value: 'issues' } })
    fireEvent.click(screen.getByRole('button', { name: '标为未读' }))
    await screen.findByText('未读 1')
    expect(writes[1]).toMatchObject(['api/schedules/event-inbox/read', { read: false }])
  })

  it('在保留范围内筛选更早的事件；写入失败时不虚报成功', async () => {
    vi.stubGlobal('fetch', async (url: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'PUT') return json({ error: 'failed' }, 404)
      return json({ items: String(url).includes('/event-inbox') ? [
        ...Array.from({ length: 50 }, (_, i) => ({ ...event, number: 62 - i, id: 51 - i })),
        { ...event, repo: 'other/repo' },
      ] : [] })
    })
    render(<SchedulerPage />)
    fireEvent.click(screen.getByRole('button', { name: '事件收件箱' }))
    const filter = await screen.findByLabelText('按仓库筛选')
    expect(screen.queryByRole('link', { name: /other\/repo/ })).toBeNull()
    fireEvent.change(filter, { target: { value: 'other/repo' } })
    expect(screen.getByRole('link', { name: /other\/repo/ })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '标为已读' }))
    await screen.findByText(/更新已读状态失败/)
    expect(screen.getByText('未读 1')).toBeTruthy()
  })

  it('只从已验签的结构化事实生成草稿；显式转交到真实助手输入框，不发送或覆盖待转交文本', async () => {
    const writes: string[] = []
    vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }))
    vi.stubGlobal('fetch', async (url: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method && init.method !== 'GET') writes.push(String(url))
      return json({ items: String(url).includes('/event-inbox') ? [
        { ...event, kind: 'pull_request', body: 'PRIVATE_BODY' }, { ...event, id: 2, repo: 'sample/..' },
      ] : [] })
    })
    const page = render(<SchedulerPage />)
    fireEvent.click(screen.getByRole('button', { name: '事件收件箱' }))
    fireEvent.click(await screen.findByRole('button', { name: '起草待办' }))
    const field = screen.getByLabelText('待办草稿') as HTMLTextAreaElement
    expect(field.value).toContain('https://github.com/sample/weekly/pull/12')
    expect(field.value).not.toContain('PRIVATE_')
    const text = field.value + '\n优先核对测试覆盖。'
    fireEvent.change(field, { target: { value: text } })
    expect(sessionStorage.getItem('sa-director-handoff')).toBeNull()
    sessionStorage.setItem('sa-director-handoff', '先前的草稿')
    fireEvent.click(screen.getByRole('button', { name: '填入助手输入框' }))
    expect(sessionStorage.getItem('sa-director-handoff')).toBe('先前的草稿')
    expect(screen.getByText(/已有待转交的草稿/)).toBeTruthy()
    sessionStorage.removeItem('sa-director-handoff')
    fireEvent.click(screen.getByRole('button', { name: '填入助手输入框' }))
    expect(window.location.hash).toBe('#/director')
    expect(sessionStorage.getItem('sa-director-handoff')).toBe(text)
    page.unmount()
    const assistant = render(<Director />)
    await waitFor(() => expect(assistant.container.querySelector('textarea')?.value).toBe(text))
    expect(sessionStorage.getItem('sa-director-handoff')).toBeNull()
    expect(writes).toEqual([])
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
