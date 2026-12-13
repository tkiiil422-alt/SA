// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SchedulerPage } from '../src/scheduler'
import type { ScheduleRecord } from '../../src/shared/api-types.ts'

const now = '2026-12-14T05:30:00.000Z'
function plan(id: string, overrides: Partial<ScheduleRecord> = {}): ScheduleRecord {
  return {
    id, name: id, description: '', triggerKind: 'interval', intervalSec: 300, runAt: null, cronExpr: null,
    enabled: true, actionKind: 'director_prompt', actionConfig: {}, respectPause: true,
    lastStatus: 'never', lastRunAt: null, lastSummary: '', runCount: 0, failCount: 0,
    createdAt: now, updatedAt: now, nextRunAt: '2026-12-14T06:00:00.000Z', ...overrides,
  }
}
const items = [
  plan('周报', { lastStatus: 'ok', lastSummary: '已派发，等待工单', lastRunAt: '2026-12-13T05:00:00Z' }),
  plan('暂停的日报', { enabled: false, nextRunAt: null }),
  plan('GitHub 巡检', { description: '检查发布', lastStatus: 'changed', lastSummary: '发现新版本',
    nextRunAt: '2026-12-14T05:25:00Z', lastRunAt: '2026-12-14T04:25:00Z' }),
  plan('一次性导出', { triggerKind: 'once', enabled: false, nextRunAt: null, runAt: now, lastRunAt: now, lastStatus: 'error' }),
  plan('等待时间', { nextRunAt: null }),
]
const names = () => screen.queryAllByRole('article').map(node => node.getAttribute('aria-label'))
const choose = (name: RegExp) => fireEvent.click(screen.getByRole('button', { name }))
const stub = (data: ScheduleRecord[], status = 200) => {
  const calls: string[] = []
  vi.stubGlobal('fetch', async (url: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(url), 'https://example.invalid/').pathname
    calls.push((init?.method || 'GET') + ' ' + path)
    return new Response(JSON.stringify(path.endsWith('/runs') ? { items: [] } : { items: data, total: data.length, now }),
      { status, headers: { 'content-type': 'application/json' } })
  })
  return calls
}

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

describe('定时与巡检 · 计划视图', () => {
  it('按下次时间排列，注意项保留停用的单次失败，不把一次性执行说成手动暂停', async () => {
    const calls = stub(items)
    render(<SchedulerPage />)
    await screen.findByText('周报')
    choose(/^接下来/)
    expect(names()).toEqual(['GitHub 巡检', '周报', '等待时间'])
    expect(screen.getByText(/已到计划时间/)).toBeTruthy()
    expect(screen.getByText(/未排定/)).toBeTruthy()
    choose(/^需关注/)
    expect(names()).toEqual(['一次性导出', 'GitHub 巡检'])
    expect(screen.getByText('发现新版本')).toBeTruthy()
    choose(/^已停用/)
    expect(names()).toEqual(['一次性导出', '暂停的日报'])
    expect(screen.getByText('单次已触发')).toBeTruthy()
    expect(screen.getByText('已暂停')).toBeTruthy()
    choose(/^全部/)
    expect(names()).toHaveLength(5)
    expect(calls).toEqual(['GET /api/schedules'])
  })
  it('搜索名称、说明、最近结果，空结果可恢复且仍可读原有运行记录', async () => {
    const calls = stub(items)
    render(<SchedulerPage />)
    const field = await screen.findByRole('searchbox', { name: '搜索计划' })
    for (const value of ['  giThUb  ', '检查发布', '新版本']) {
      fireEvent.change(field, { target: { value } })
      expect(names()).toEqual(['GitHub 巡检'])
    }
    fireEvent.change(field, { target: { value: '不存在' } })
    expect(screen.getByText(/没有匹配的计划/)).toBeTruthy()
    choose(/^清空搜索/)
    expect(names()).toHaveLength(5)
    const weekly = within(screen.getByRole('article', { name: '周报' }))
    expect(weekly.getByText('已派发，等待工单')).toBeTruthy()
    expect(weekly.queryByText(/验收通过/)).toBeNull()
    fireEvent.click(weekly.getByRole('button', { name: '运行记录' }))
    expect(await screen.findByText('还没有运行记录。')).toBeTruthy()
    expect(calls).toEqual(['GET /api/schedules', 'GET /api/schedules/周报/runs'.replace('周报', encodeURIComponent('周报'))])
  })
  it('手动重试前不将服务错误显示成没有计划', async () => {
    stub([], 503)
    render(<SchedulerPage />)
    expect((await screen.findByRole('alert')).textContent).toContain('读取计划失败')
    expect(screen.queryByText(/还没有配置/)).toBeNull()
    stub([])
    choose(/^重新加载/)
    expect(await screen.findByText(/还没有配置/)).toBeTruthy()
  })
  it('不把正在运行的上次摘要显示成本次新结果，按服务端时间判断到期', async () => {
    stub([plan('运行中任务', { lastStatus: 'running', lastSummary: '旧的成功摘要', lastRunAt: now,
      nextRunAt: '2026-12-14T05:35:00Z' })])
    render(<SchedulerPage />)
    await screen.findByText('运行中任务')
    expect(screen.queryByText('旧的成功摘要')).toBeNull()
    expect(screen.queryByText(/已到计划时间/)).toBeNull()
    expect(screen.getByText(/5 分钟后/)).toBeTruthy()
  })
})
