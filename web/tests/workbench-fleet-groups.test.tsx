// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WorkbenchPage } from '../src/workbench'
import type { WorkbenchFleetItem } from '../../src/shared/api-types.ts'

function item(ticketId: string, title: string, projectId?: string, projectName?: string): WorkbenchFleetItem {
  return {
    ticketId, title, projectId, projectName, status: 'ended', outcome: 'completed',
    stage: 'completed', stageLabel: '已完成', needsPerson: false, runnerId: 'codex',
    createdAt: '2026-12-10T00:00:00Z', updatedAt: '2026-12-13T00:00:00Z', costUsd: 0,
  }
}

const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { 'content-type': 'application/json' },
})
const page = (items: WorkbenchFleetItem[], offset = 0, hasMore = false) =>
  json({ items, offset, limit: 30, total: offset + items.length + Number(hasMore), hasMore })

describe('WorkbenchPage 项目分组与历史会话', () => {
  const requests: URLSearchParams[] = []
  let history: (p: URLSearchParams) => Response | Promise<Response>
  let mobile = false
  const live = [
    item('tk_live', '实时标题', 'p_a', '同名项目'),
    { ...item('tk_wait', '请确认版本', 'p_a', '同名项目'), status: 'open', needsPerson: true, outcome: undefined },
    item('tk_b', '同名项目的另一会话', 'p_b', '同名项目'),
    { ...item('tk_free', '自由对话'), cwd: '/repo/demo', runnerId: 'pi' },
  ]
  const mount = () => render(<WorkbenchPage ticketId="tk_live" />)
  const search = (text: string) => fireEvent.change(screen.getByLabelText('搜索会话'), { target: { value: text } })
  const sidebar = () => within(screen.getByLabelText('多引擎会话列表'))

  beforeEach(() => {
    localStorage.clear()
    mobile = false
    requests.length = 0
    location.hash = '#/workbench/tk_live'
    history = () => page([])
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: mobile && query.includes('max-width: 959px'), media: query,
      addEventListener: vi.fn(), removeEventListener: vi.fn(),
    }))
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const { pathname, searchParams } = new URL(String(input), 'http://localhost/')
      if (pathname === '/api/workbench/fleet') return json({ items: live, runners: [] })
      if (pathname === '/api/workbench/history') {
        requests.push(searchParams)
        return history(searchParams)
      }
      if (pathname.endsWith('/activity')) return json({ items: [], last: 0 })
      if (pathname.endsWith('/terminal')) return json({ text: '' })
      const match = live.find(entry => pathname === '/api/tickets/' + entry.ticketId)
      return json(match ? { ...match, id: match.ticketId, inputs: [], deliverables: [] } : { items: [] })
    }))
  })
  afterEach(() => { cleanup(); vi.unstubAllGlobals() })

  it('按项目 ID 区分同名项目，收起后记住偏好，搜索临时展开，支持未分配及状态视图', async () => {
    localStorage.setItem('sa_wb_groups_v1', '{malformed')
    const view = mount()
    const first = await screen.findByTitle('同名项目 · p_a')
    expect(first.textContent).toContain('1 待办')
    expect(sidebar().getByTitle('同名项目 · p_b')).toBeTruthy()
    expect(sidebar().getByTitle('未分配项目')).toBeTruthy()
    const group = document.getElementById(first.getAttribute('aria-controls')!)!
    expect(within(group).getAllByRole('button', { pressed: false })[0]?.textContent).toContain('请确认版本')
    fireEvent.click(first)
    expect(first.getAttribute('aria-expanded')).toBe('false')
    expect(sidebar().queryByText('请确认版本')).toBeNull()
    expect(sidebar().getByText('同名项目的另一会话')).toBeTruthy()
    view.unmount()
    mount()
    expect((await screen.findByTitle('同名项目 · p_a')).getAttribute('aria-expanded')).toBe('false')
    search('P_A')
    expect(sidebar().getByText('请确认版本')).toBeTruthy()
    expect(sidebar().queryByText('自由对话')).toBeNull()
    search('repo/demo')
    expect(sidebar().getByText('自由对话')).toBeTruthy()
    search('')
    expect(sidebar().queryByText('请确认版本')).toBeNull()
    fireEvent.click(sidebar().getByText('按状态'))
    expect(sidebar().getByTitle('等你拍板')).toBeTruthy()
    fireEvent.click(sidebar().getByText('全部收起'))
    expect(sidebar().queryByText('自由对话')).toBeNull()
    fireEvent.click(sidebar().getByText('全部展开'))
    fireEvent.click(sidebar().getByText('自由对话'))
    expect(location.hash).toBe('#/workbench/tk_free')
  })

  it('跳过全部重叠的实时页并按 ID 去重，加载更早会话失败保留已加载页、从原偏移重试', async () => {
    const old = item('tk_old', '存档结果', 'p_old', '旧项目')
    const duplicate = item('tk_live', '过期摘要', 'p_a', '同名项目')
    let fail = true
    history = p => {
      const offset = Number(p.get('offset'))
      if (offset === 0) return page([duplicate], 0, true)
      if (offset === 1) return page([duplicate, old], 1, true)
      if (fail) { fail = false; return json({}, 503) }
      return page([old, item('tk_older', '更早的一条')], 3)
    }
    mount()
    fireEvent.click(await screen.findByText('加载更早会话'))
    expect(await screen.findByText('存档结果')).toBeTruthy()
    expect(sidebar().queryByText('过期摘要')).toBeNull()
    fireEvent.click(sidebar().getByText('加载更早会话'))
    const retry = await screen.findByText('重试加载')
    expect(sidebar().getByText('存档结果')).toBeTruthy()
    fireEvent.click(retry)
    expect(await screen.findByText('更早的一条')).toBeTruthy()
    expect(requests.map(q => q.get('offset'))).toEqual(['0', '1', '3', '3'])
    expect(sidebar().getAllByText('存档结果')).toHaveLength(1)
    expect(sidebar().queryByText('加载更早会话')).toBeNull()
  })

  it('防抖跨历史搜索；切词后迟到的响应不覆盖结果，翻页后改筛选从零开始', async () => {
    let finish!: (response: Response) => void
    const late = new Promise<Response>(resolve => { finish = resolve })
    history = p => {
      if (p.get('q') === '慢查询') return late
      if (p.get('runner') === 'pi') return page([])
      if (p.get('offset') === '0') return page([item('tk_a1', '验收报告 A')], 0, true)
      return page([item('tk_a2', '验收报告 B')], 1)
    }
    mount()
    await screen.findByTitle('未分配项目')
    search('慢')
    search('慢查询')
    await waitFor(() => expect(requests).toHaveLength(1))
    expect(requests[0].get('q')).toBe('慢查询')
    search('验收报告')
    await screen.findByText('验收报告 A')
    await act(async () => { finish(page([item('tk_stale', '验收报告来自慢查询')])) })
    expect(sidebar().queryByText('验收报告来自慢查询')).toBeNull()
    fireEvent.click(sidebar().getByText('查看更多结果'))
    await screen.findByText('验收报告 B')
    fireEvent.click(sidebar().getByRole('tab', { name: /^pi/i }))
    await screen.findByText('重置筛选')
    expect(requests.map(p => p.get('offset'))).toEqual(['0', '0', '1', '0'])
    expect(requests.at(-1)?.get('runner')).toBe('pi')
    fireEvent.click(sidebar().getByText('重置筛选'))
    expect(sidebar().getByText('自由对话')).toBeTruthy()
  })

  it('清空搜索后保留打开的历史会话，搜索服务离线时仍可筛选已翻页的本地别名', async () => {
    localStorage.setItem('sa_wb_titles_v1', JSON.stringify({ tk_named: '旧版别名' }))
    history = p => {
      if (!p.has('q')) return page([item('tk_named', '原始标题')])
      if (p.get('q') === '旧版别名') return json({}, 503)
      return page([item('tk_found', '归档命中', 'p_archived', '历史工程')])
    }
    mount()
    fireEvent.click(await screen.findByText('加载更早会话'))
    await screen.findByText('旧版别名')
    search('旧版别名')
    await screen.findByText('重试加载')
    expect(sidebar().getByText('旧版别名')).toBeTruthy()
    search('归档命中')
    fireEvent.click(await screen.findByText('归档命中'))
    expect(location.hash).toBe('#/workbench/tk_found')
    search('')
    expect(sidebar().getByTitle('历史工程')).toBeTruthy()
    expect(sidebar().getByText('归档命中').closest('button')?.getAttribute('aria-pressed')).toBe('true')
    expect(sidebar().getByText('旧版别名')).toBeTruthy()
  })

  it('手机切换会话抽屉使用相同项目分组与搜索，选中会话会关闭抽屉', async () => {
    mobile = true
    mount()
    fireEvent.click(await screen.findByRole('button', { name: '实时标题' }))
    const sheet = within(await screen.findByRole('dialog', { name: /切换会话/ }))
    fireEvent.click(sheet.getByTitle('未分配项目'))
    expect(sheet.queryByText('自由对话')).toBeNull()
    search('未分配')
    fireEvent.click(sheet.getByText('自由对话'))
    expect(screen.queryByRole('dialog', { name: /切换会话/ })).toBeNull()
    expect(location.hash).toBe('#/workbench/tk_free')
  })

  it('历史优先使用游标，实时重叠页跟进游标，接受增删后的实际排名，过期游标重试从头开始', async () => {
    history = p => {
      if (!p.has('cursor')) return json({ items: [live[0]], offset: 0, total: 4, hasMore: true, nextCursor: 'c/1+' })
      if (p.get('cursor') === 'c/1+') return json({ items: [item('tk_arch', '排名已变')], offset: 3, total: 5, hasMore: true, nextCursor: 'c2' })
      return json({}, 400)
    }
    mount()
    fireEvent.click(await screen.findByText('加载更早会话'))
    await screen.findByText('排名已变')
    fireEvent.click(sidebar().getByText('加载更早会话'))
    fireEvent.click(await screen.findByText('重试加载'))
    await screen.findByText('加载更早会话')
    expect(requests.map(p => [p.get('cursor'), p.get('offset')])).toEqual([
      [null, '0'], ['c/1+', null], ['c2', null], [null, '0'], ['c/1+', null],
    ])
    expect(sidebar().getAllByText('排名已变')).toHaveLength(1)
  })

  it('收藏不改变会话，只持久化 ID；刷新按需找回旧收藏，可搜索、取消和退出', async () => {
    const old = item('tk_old', '收藏的旧会话', 'p_old', '归档项目')
    history = () => page([old])
    const view = mount()
    fireEvent.click(await screen.findByText('加载更早会话'))
    fireEvent.click(await screen.findByLabelText('收藏会话 收藏的旧会话'))
    expect(location.hash).toBe('#/workbench/tk_live')
    const key = Object.keys(localStorage).find(k => k.startsWith('sa_wb_favorites_v1:'))!
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual(['tk_old'])
    view.unmount()
    mount()
    await screen.findByTitle('未分配项目')
    expect(requests).toHaveLength(1)
    fireEvent.click(sidebar().getByLabelText('只看收藏'))
    await screen.findByTitle('归档项目')
    expect(requests.at(-1)?.get('ids')).toBe('tk_old')
    expect(sidebar().queryByText('自由对话')).toBeNull()
    search('无匹配内容')
    expect(sidebar().queryByText('收藏的旧会话')).toBeNull()
    search('')
    fireEvent.click(sidebar().getByLabelText('收藏会话 收藏的旧会话'))
    expect(sidebar().getByText(/还没有收藏/)).toBeTruthy()
    fireEvent.click(sidebar().getByLabelText('只看收藏'))
    expect(sidebar().getByText('自由对话')).toBeTruthy()
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual([])
    expect(requests).toHaveLength(2)
  })
})
