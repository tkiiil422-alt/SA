// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WorkbenchPage } from '../src/workbench'
import type { ProjectRunRecord, WorkbenchFleetItem } from '../../src/shared/api-types.ts'

const at = '2026-12-10T07:00:00.000Z'
const endedAt = '2026-12-10T08:00:00.000Z'
const row = (ticketId: string, projectId?: string): WorkbenchFleetItem => ({
  ticketId, projectId, projectName: projectId ? '相同项目名' : undefined, title: ticketId, status: 'ended',
  outcome: 'completed', stage: 'completed', stageLabel: '已完成', needsPerson: false, runnerId: 'codex',
  createdAt: at, updatedAt: endedAt, costUsd: 0,
})
const record = (id: string, overrides: Partial<ProjectRunRecord> = {}): ProjectRunRecord => ({
  ticketId: id, id, title: '任务 ' + id, dispatchedAt: at, endedAt: null,
  status: 'running', statusLabel: '运行中', result: '', ...overrides,
})
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { 'content-type': 'application/json' },
})
const response = (items: ProjectRunRecord[], nextCursor: string | null = null, projectId = 'p_a') =>
  json({ projectId, items, nextCursor })

describe('项目记录 · 工作台入口', () => {
  let records: (params: URLSearchParams) => Response | Promise<Response>
  let lookup: (params: URLSearchParams) => Response
  const requests: URLSearchParams[] = []
  const lookups: URLSearchParams[] = []
  const writes: string[] = []
  let mobile = false
  let ticketFiles: (id: string, projectId: string | null) => Response | Promise<Response>
  let detail: Record<string, unknown>
  const fileReads: string[] = []
  const mount = () => render(<WorkbenchPage ticketId="tk_live" />)
  const open = async (project = 'p_a') => {
    fireEvent.click(await screen.findByLabelText('查看项目记录：相同项目名 · ' + project))
    return within(await screen.findByRole('dialog', { name: '项目记录' }))
  }
  beforeEach(() => {
    localStorage.clear()
    fileReads.length = 0
    ticketFiles = (ticketId, projectId) => json({ ticketId, projectId, items: [] })
    detail = {}
    mobile = false
    requests.length = lookups.length = writes.length = 0
    location.hash = '#/workbench/tk_live'
    records = () => response([])
    lookup = () => json({ items: [row('tk_arch', 'p_a')] })
    const items = [row('tk_live', 'p_a'), row('tk_other', 'p_b'), row('tk_free')]
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: mobile && query.includes('max-width: 959px'), media: query,
      addEventListener: vi.fn(), removeEventListener: vi.fn(),
    }))
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const { pathname, searchParams } = new URL(String(input), 'http://localhost/')
      if (init?.method && init.method !== 'GET') writes.push(pathname)
      if (pathname === '/api/workbench/fleet') return json({ items, runners: [] })
      if (pathname === '/api/workbench/project-records') { requests.push(searchParams); return records(searchParams) }
      if (pathname === '/api/workbench/history') { lookups.push(searchParams); return lookup(searchParams) }
      if (pathname.endsWith('/deliverables')) {
        fileReads.push(pathname + '?' + searchParams)
        return ticketFiles(pathname.split('/')[3]!, searchParams.get('projectId'))
      }
      if (pathname.endsWith('/activity')) return json({ items: [], last: 0 })
      if (pathname.endsWith('/terminal')) return json({ text: '' })
      const item = [...items, row('tk_arch', 'p_a')].find(i => pathname === '/api/tickets/' + i.ticketId)
      return json(item ? { ...item, id: item.ticketId, inputs: [], deliverables: [], ...detail } : { items: [] })
    }))
  })
  afterEach(() => { cleanup(); vi.unstubAllGlobals() })

  it('只给真实项目显示独立按钮；折叠不受影响，同名项目按 ID 分开且只在打开后读取', async () => {
    mount()
    const first = await screen.findByTitle('相同项目名 · p_a')
    expect(screen.getAllByLabelText(/查看项目记录/)).toHaveLength(2)
    expect(requests).toHaveLength(0)
    fireEvent.click(first)
    const sheet = await open()
    expect(await sheet.findByText('这个项目还没有任务记录。')).toBeTruthy()
    expect(requests.map(p => p.get('projectId'))).toEqual(['p_a'])
    fireEvent.click(sheet.getByLabelText('关闭'))
    expect(first.getAttribute('aria-expanded')).toBe('false')
    records = () => response([record('tk_b')], null, 'p_b')
    expect(await (await open('p_b')).findByText('任务 tk_b')).toBeTruthy()
    expect(requests.map(p => p.get('projectId'))).toEqual(['p_a', 'p_b'])
    fireEvent.keyDown(window, { key: 'Escape' })
    fireEvent.click(screen.getByText('按状态'))
    expect(screen.queryByLabelText(/查看项目记录/)).toBeNull()
    expect(writes).toEqual([])
  })

  it('刷新后同一任务原位更新，顺序来自后端，派发与结束时间分开，无额外工具日志', async () => {
    let finish!: (res: Response) => void
    records = () => new Promise(resolve => { finish = resolve })
    mount()
    const sheet = await open()
    expect(sheet.getByText('正在读取项目记录…')).toBeTruthy()
    finish(response([record('tk_1'), record('tk_2', { status: 'dispatched', statusLabel: '待执行' })]))
    expect(await sheet.findByText('待执行')).toBeTruthy()
    expect(sheet.getByText('运行中')).toBeTruthy()
    expect(sheet.queryByText('结束')).toBeNull()
    records = () => response([
      record('tk_2', { status: 'unverified', statusLabel: '未验收', endedAt, result: '缺少测试结果。' }),
      { ...record('tk_1', { status: 'completed', statusLabel: '已完成', endedAt, result: '已生成报告。' }), rawLog: 'private log' } as ProjectRunRecord,
    ])
    fireEvent.click(sheet.getByText('刷新'))
    await sheet.findByText('缺少测试结果。')
    const tasks = sheet.getAllByRole('listitem')
    expect(tasks).toHaveLength(2)
    expect(tasks[0]!.textContent).toContain('任务 tk_2')
    expect(tasks[1]!.textContent).toContain('已生成报告。')
    expect(Array.from(tasks[1]!.querySelectorAll('time'), el => el.dateTime)).toEqual([at, endedAt])
    expect(sheet.queryByText('运行中')).toBeNull()
    expect(sheet.queryByText('private log')).toBeNull()
    expect(requests.every(p => !p.has('cursor'))).toBe(true)
  })

  it('翻页失败保留前一页，按原游标重试、去重，拒绝错误项目响应', async () => {
    records = () => response([record('tk_bad')], null, 'p_b')
    mount()
    const sheet = await open()
    await sheet.findByText('未能读取项目记录。')
    expect(sheet.queryByText('任务 tk_bad')).toBeNull()
    records = () => response([record('tk_1')], 'abc/+')
    fireEvent.click(sheet.getByText('重试'))
    await sheet.findByText('任务 tk_1')
    records = () => json({}, 503)
    fireEvent.click(sheet.getByText('加载更多记录'))
    await sheet.findByText('重试')
    expect(sheet.getByText('任务 tk_1')).toBeTruthy()
    records = () => response([record('tk_1'), record('tk_2', { status: 'failed', statusLabel: '失败', result: '任务未能启动。', endedAt })])
    fireEvent.click(sheet.getByText('重试'))
    await sheet.findByText('任务未能启动。')
    expect(sheet.getAllByRole('listitem')).toHaveLength(2)
    expect(requests.map(p => p.get('cursor'))).toEqual([null, null, 'abc/+', 'abc/+'])
  })

  it.each([false, true])('从真实交付回执读取并下载当前票的文件（手机：%s）', async small => {
    mobile = small
    detail = { receipt: { ticketId: 'tk_live', deliverables: [{ path: 'output/周报 #1.md', size: 30 }] } }
    mount()
    fireEvent.click(await (mobile ? screen.findByTitle('查看交付文件') : screen.findByText(/交付文件 \(1\)/)))
    const link = await screen.findByRole('link', { name: /周报/ })
    const url = new URL((link as HTMLAnchorElement).href)
    expect(url.pathname).toBe('/api/tickets/tk_live/files')
    expect(url.searchParams.get('path')).toBe('output/周报 #1.md')
    expect(url.searchParams.get('download')).toBe('1')
    expect(fileReads).toEqual([])
  })

  it('只在展开时读取这一条的交付物，按项目和任务绑定，拒绝错误路径和失效归属', async () => {
    records = () => response([record('tk_arch', { endedAt }), record('tk_other', { endedAt })])
    mount()
    const sheet = await open()
    const toggle = await sheet.findByLabelText('交付文件：任务 tk_arch')
    expect(fileReads).toHaveLength(0)
    ticketFiles = () => json({ ticketId: 'tk_arch', projectId: 'p_b', items: [{ path: '错项目.pdf' }] })
    fireEvent.click(toggle)
    expect(await sheet.findByText('未能读取交付文件，请刷新记录或重试。')).toBeTruthy()
    expect(sheet.queryByText(/错项目/)).toBeNull()
    ticketFiles = (ticketId, projectId) => json({
      ticketId, projectId, items: [{ path: 'output/财报 & 1.pdf', size: 123 }, { path: '../越界.txt' }, { path: 'C:/越界.txt' }],
    })
    fireEvent.click(sheet.getByText('重试'))
    const link = await sheet.findByRole('link', { name: /财报/ })
    const url = new URL((link as HTMLAnchorElement).href)
    expect(url.pathname).toBe('/api/tickets/tk_arch/files')
    expect(url.searchParams.get('path')).toBe('output/财报 & 1.pdf')
    expect(url.searchParams.get('download')).toBe('1')
    expect(url.searchParams.get('projectId')).toBe('p_a')
    expect(sheet.queryByText(/越界/)).toBeNull()
    expect(fileReads).toEqual(Array(2).fill('/api/tickets/tk_arch/deliverables?projectId=p_a'))
    fireEvent.click(toggle)
    expect(sheet.queryByRole('link', { name: /财报/ })).toBeNull()
    expect(location.hash).toBe('#/workbench/tk_live')
    expect(writes).toEqual([])
  })

  it('手机展开另一条后，慢响应不覆盖新记录；空结果明确可见', async () => {
    mobile = true
    let finish!: (res: Response) => void
    ticketFiles = (ticketId, projectId) => ticketId === 'tk_arch'
      ? new Promise(resolve => { finish = resolve })
      : json({ ticketId, projectId, items: [] })
    records = () => response([record('tk_arch', { endedAt }), record('tk_other', { endedAt })])
    mount()
    fireEvent.click(await screen.findByRole('button', { name: 'tk_live' }))
    const sheet = await open()
    fireEvent.click(await sheet.findByLabelText('交付文件：任务 tk_arch'))
    fireEvent.click(sheet.getByLabelText('交付文件：任务 tk_other'))
    expect(await sheet.findByText('当前没有可下载的交付文件。')).toBeTruthy()
    finish(json({ ticketId: 'tk_arch', projectId: 'p_a', items: [{ path: '过期.pdf' }] }))
    await waitFor(() => expect(sheet.getByText('当前没有可下载的交付文件。')).toBeTruthy())
    expect(sheet.queryByText(/过期.pdf/)).toBeNull()
    expect(fileReads).toHaveLength(2)
  })

  it('成果页按任务汇总当前文件，只按页请求、支持筛选、下载、回到原会话', async () => {
    records = params => params.get('view') === 'files' ? json({
      projectId: 'p_a', view: 'files', nextCursor: params.has('cursor') ? null : 'next/files+',
      items: params.has('cursor')
        ? [record('tk_empty', { files: [] }), record('tk_arch', { files: [{ path: 'output/周报 2.pdf' }] })]
        : [record('tk_live', { files: [{ path: 'docs/设计.md' }, { path: 'reports/周报 1.pdf' }] })],
    }) : response([record('tk_live')])
    mount()
    const sheet = await open()
    await sheet.findByText('任务 tk_live')
    fireEvent.click(sheet.getByRole('button', { name: '项目成果' }))
    await sheet.findByRole('link', { name: /设计.md/ })
    const search = sheet.getByRole('searchbox')
    fireEvent.change(search, { target: { value: '周报' } })
    expect(sheet.queryByText(/设计.md/)).toBeNull()
    fireEvent.click(sheet.getByText('查看更早任务的成果'))
    const file = await sheet.findByRole('link', { name: /周报 2/ })
    const url = new URL((file as HTMLAnchorElement).href)
    expect(url.pathname).toBe('/api/tickets/tk_arch/files')
    expect(url.searchParams.get('projectId')).toBe('p_a')
    expect(url.searchParams.get('download')).toBe('1')
    expect(sheet.getAllByRole('link', { name: /周报/ })).toHaveLength(2)
    expect(sheet.queryByText('任务 tk_empty')).toBeNull()
    fireEvent.change(search, { target: { value: 'tk_arch' } })
    expect(sheet.queryByText('任务 tk_live')).toBeNull()
    expect(requests.map(p => [p.get('view'), p.get('cursor')])).toEqual([[null, null], ['files', null], ['files', 'next/files+']])
    expect(fileReads).toEqual([])
    fireEvent.click(sheet.getByText('打开原会话'))
    await waitFor(() => expect(location.hash).toBe('#/workbench/tk_arch'))
    expect(writes).toEqual([])
  })

  it('手机成果没有文件仍可翻页，拒绝旧服务响应，切回记录不混淆列表', async () => {
    mobile = true
    records = () => response([record('tk_live')])
    mount()
    fireEvent.click(await screen.findByRole('button', { name: 'tk_live' }))
    const sheet = await open()
    await sheet.findByText('任务 tk_live')
    fireEvent.click(sheet.getByRole('button', { name: '项目成果' }))
    await sheet.findByText('未能读取项目成果。')
    records = () => json({ projectId: 'p_a', view: 'files', nextCursor: 'older', items: [record('tk_live', { files: [] })] })
    fireEvent.click(sheet.getByText('重试'))
    await sheet.findByText('已加载的任务暂无可下载文件。')
    expect(sheet.getByText('查看更早任务的成果')).toBeTruthy()
    records = () => response([record('tk_live')])
    fireEvent.click(sheet.getByRole('button', { name: '任务记录' }))
    await sheet.findByText('任务 tk_live')
    expect(sheet.queryByRole('searchbox')).toBeNull()
    expect(fileReads).toEqual([])
  })

  it('手机验证会话所属项目，失败可重试，打开旧会话后同时关闭两个抽屉', async () => {
    mobile = true
    records = () => response([record('tk_arch', { status: 'stopped', statusLabel: '停止', result: '任务已终止。', endedAt })])
    mount()
    fireEvent.click(await screen.findByRole('button', { name: 'tk_live' }))
    const sheet = await open()
    lookup = () => json({ items: [row('tk_arch', 'p_b')] })
    fireEvent.click(await sheet.findByText('打开原会话'))
    await sheet.findByText(/未能打开原会话/)
    expect(location.hash).toBe('#/workbench/tk_live')
    lookup = () => json({ items: [row('tk_arch', 'p_a')] })
    fireEvent.click(sheet.getByText('打开原会话'))
    await waitFor(() => expect(location.hash).toBe('#/workbench/tk_arch'))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(lookups.map(p => [p.get('projectId'), p.get('ids')])).toEqual([['p_a', 'tk_arch'], ['p_a', 'tk_arch']])
    expect(writes).toEqual([])
  })
})
