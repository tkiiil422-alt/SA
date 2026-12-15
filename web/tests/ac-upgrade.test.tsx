// @vitest-environment jsdom
/**
 * 方案 A + 方案 C 前端接线回归单测：
 * 1. `useViewportLock` 单一真相源：与 `installMobileViewportLock` / `useMobileKeyboardOpen` 联动，零重复监听；
 * 2. `TicketDiffReviewPanel` + `DiffViewer`：单列/分栏切换、按需单文件完整加载、内联评论线程（新增/回复/编辑/解决/删除）与 PR/CI 反馈回灌；
 * 3. `Usage` 与 `Settings`：三级预算护栏进度条、按计费通道归因（网关 / 官方 CLI 直报 / 估算）；
 * 4. `MissionsPage`：DAG 中间态修改节点参数（PATCH）、人工覆写产物放行（override-output）、热插节点（insert）与费用占比展示。
 */
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useViewportLock, installMobileViewportLock } from '../src/hooks/useViewportLock'
import { useMobileKeyboardOpen, DialogHost, ToastHost } from '../src/ui'
import { TicketDiffReviewPanel } from '../src/ticket-review'
import { Usage } from '../src/pages'
import { MissionsPage } from '../src/missions'

describe('A+C 前端接线综合验证', () => {
  const origFetch = globalThis.fetch

  beforeEach(() => {
    cleanup()
  })

  afterEach(() => {
    cleanup()
    globalThis.fetch = origFetch
    vi.restoreAllMocks()
  })

  it('useViewportLock 与 useMobileKeyboardOpen 共享单一视口锁定源，响应软键盘弹起与系统键收起', () => {
    const vvListeners = new Map<string, Set<() => void>>()
    const mockVv = {
      height: 760,
      offsetTop: 0,
      addEventListener: (ev: string, fn: () => void) => {
        if (!vvListeners.has(ev)) vvListeners.set(ev, new Set())
        vvListeners.get(ev)!.add(fn)
      },
      removeEventListener: (ev: string, fn: () => void) => {
        vvListeners.get(ev)?.delete(fn)
      },
    }
    const prevWidth = window.innerWidth
    const prevHeight = window.innerHeight
    const prevVv = (window as any).visualViewport
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 })
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 760 })
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: mockVv })

    const dispose = installMobileViewportLock()

    function Probe() {
      const a = useViewportLock(true)
      const b = useMobileKeyboardOpen(true)
      return (
        <div>
          <input aria-label="移动端输入框" />
          <span data-testid="kb-state">{`${a}:${b}`}</span>
        </div>
      )
    }

    render(<Probe />)
    // 两个组件实例共享同一个全局 visualViewport resize 监听器（监听器数量严格为 1）
    expect(vvListeners.get('resize')?.size).toBe(1)
    expect(screen.getByTestId('kb-state').textContent).toBe('false:false')

    const input = screen.getByLabelText('移动端输入框')
    act(() => {
      input.focus()
      fireEvent.focusIn(input)
      mockVv.height = 440
      mockVv.offsetTop = 24
      for (const fn of vvListeners.get('resize') ?? []) fn()
    })

    expect(screen.getByTestId('kb-state').textContent).toBe('true:true')
    expect(document.documentElement.getAttribute('data-vv-kb')).toBe('1')
    expect(document.documentElement.style.getPropertyValue('--app-vh')).toBe('440px')

    // 模拟软键盘收起
    act(() => {
      mockVv.height = 760
      mockVv.offsetTop = 0
      for (const fn of vvListeners.get('resize') ?? []) fn()
    })
    expect(screen.getByTestId('kb-state').textContent).toBe('false:false')
    expect(document.documentElement.getAttribute('data-vv-kb')).toBeNull()

    dispose()
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: prevWidth })
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: prevHeight })
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: prevVv })
  })

  it('installMobileViewportLock 识别 iPhone 网页应用（standalone）模式并挂载与卸载 data-standalone', () => {
    const prevStandalone = (window.navigator as { standalone?: boolean }).standalone
    Object.defineProperty(window.navigator, 'standalone', { configurable: true, value: true })
    const dispose = installMobileViewportLock()
    expect(document.documentElement.getAttribute('data-standalone')).toBe('1')
    dispose()
    expect(document.documentElement.getAttribute('data-standalone')).toBeNull()
    if (prevStandalone === undefined) {
      Reflect.deleteProperty(window.navigator, 'standalone')
    } else {
      Object.defineProperty(window.navigator, 'standalone', { configurable: true, value: prevStandalone })
    }
  })

  it('TicketDiffReviewPanel 接入 DiffViewer：支持分栏切换、单文件完整加载、行内评论线程与 PR/CI 反馈回灌', async () => {
    const calls: Array<{ method: string; url: string; body?: any }> = []
    globalThis.fetch = vi.fn(async (input: any, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method || 'GET'
      const body = init?.body ? JSON.parse(String(init.body)) : undefined
      calls.push({ method, url, body })

      if (url.includes('api/tickets/tk_rev/diff/file')) {
        return new Response(JSON.stringify({
          available: true,
          path: 'src/large.ts',
          truncated: false,
          diff: [
            'diff --git a/src/large.ts b/src/large.ts',
            '@@ -1,1 +1,2 @@',
            ' export const a = 1',
            '+export const fullLoaded = true',
          ].join('\n'),
        }), { status: 200 })
      }
      if (url.includes('api/tickets/tk_rev/diff')) {
        return new Response(JSON.stringify({
          available: true,
          mode: 'worktree',
          branch: 'sa/tk_rev',
          headSha: 'ffffa4138634',
          canMerge: true,
          truncated: true,
          files: [
            { path: 'src/demo.ts', status: 'M', additions: 2, deletions: 1 },
            { path: 'src/large.ts', status: 'A', additions: 120, deletions: 0 },
          ],
          diff: [
            'diff --git a/src/demo.ts b/src/demo.ts',
            '@@ -1,2 +1,3 @@',
            ' const x = 1',
            '-const y = 2',
            '+const y = 3',
            '+const z = 4',
          ].join('\n'),
          reviews: [
            {
              id: 'rev_1',
              ticketId: 'tk_rev',
              file: 'src/demo.ts',
              line: 2,
              commitSha: 'ffffa413',
              treeFingerprint: 'fp',
              comment: '请确认常量命名',
              status: 'open',
              createdAt: new Date().toISOString(),
              threadId: 'rev_1',
              author: 'human',
            },
          ],
        }), { status: 200 })
      }
      if (url.includes('api/tickets/tk_rev/pr-feedback')) {
        return new Response(JSON.stringify({
          ok: true,
          prNumber: 88,
          prUrl: 'https://github.com/example/repo/pull/88',
          failedChecks: [{ name: 'unit-tests', state: 'FAILURE' }],
          reviewComments: [{ author: 'reviewer1', body: 'Need edge case test' }],
          prompt: 'fix pr #88',
        }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }) as typeof fetch

    render(
      <>
        <TicketDiffReviewPanel ticketId="tk_rev" />
        <ToastHost />
        <DialogHost />
      </>,
    )

    await screen.findByText('请确认常量命名')

    // 切换 Side-by-Side 分栏视图
    fireEvent.click(screen.getByRole('button', { name: 'Side-by-Side 分栏' }))
    expect(screen.getByText('+const y = 3')).toBeTruthy()

    // 在内联评论线程中回复
    fireEvent.click(screen.getByRole('button', { name: '回复' }))
    const replyBox = screen.getByLabelText('回复 src/demo.ts:2 的批注')
    fireEvent.change(replyBox, { target: { value: '已统一改为语义化命名' } })
    fireEvent.click(screen.getByRole('button', { name: '回复' }))

    await waitFor(() => {
      expect(calls.some(c =>
        c.method === 'POST'
        && c.url.includes('api/tickets/tk_rev/review')
        && c.body?.action === 'comment'
        && c.body?.threadId === 'rev_1'
        && c.body?.parentId === 'rev_1',
      )).toBe(true)
    })

    // 按需完整加载被全局截断的单文件
    const loadBtns = screen.getAllByRole('button', { name: '完整加载单文件' })
    fireEvent.click(loadBtns[loadBtns.length - 1]!)
    await screen.findByText('+export const fullLoaded = true')

    // 拉取 PR/CI 反馈并一键回灌
    fireEvent.click(screen.getByRole('button', { name: '拉取 PR/CI 反馈' }))
    await screen.findByText(/unit-tests/)
    fireEvent.click(screen.getByRole('button', { name: '一键回灌至工单修复' }))
    await waitFor(() => {
      expect(calls.some(c => c.url.includes('api/tickets/tk_rev/pr-feedback') && c.body?.dispatch === true)).toBe(true)
    })
  })

  it('Usage 页面展示三级预算护栏状态与按计费通道归因（网关 / 官方 CLI 估算）', async () => {
    globalThis.fetch = vi.fn(async (input: any) => {
      const url = String(input)
      if (url.includes('api/usage/calls')) {
        return new Response(JSON.stringify({
          items: [
            { id: 1, model: 'claude-sonnet-5-5', status: 200, costUsd: 0.42, billingMode: 'official_estimated', at: new Date().toISOString() },
          ],
        }), { status: 200 })
      }
      return new Response(JSON.stringify({
        totals: { usd: 1.85, calls: 6, hitRate: 0.64 },
        budget: { enabled: true, perTicketUsd: 0.5, perMissionUsd: 20, dailyUsd: 5, softWarnRatio: 0.8 },
        byDay: [{ day: '2026-12-12', usd: 1.85 }],
        byBillingMode: [
          { billingMode: 'gateway', usd: 1.43, calls: 5 },
          { billingMode: 'official_estimated', usd: 0.42, calls: 1 },
        ],
        bySource: [],
        byProvider: [],
        byModel: [],
        topTickets: [],
      }), { status: 200 })
    }) as typeof fetch

    render(<Usage />)
    await screen.findByText(/三级预算护栏：已启用/)
    expect(screen.getByText(/单计划上限 \$20/)).toBeTruthy()
    expect(screen.getAllByText(/官方 CLI 估算/).length).toBeGreaterThan(0)
  })

  it('MissionsPage 支持中间态修改节点参数、人工覆写产物放行与热插节点', async () => {
    const calls: Array<{ method: string; url: string; body?: any }> = []
    const sampleMission = {
      id: 'ms_demo',
      title: '全栈特性交付计划',
      goal: '前后端协同上线',
      status: 'paused',
      planVersion: 2,
      costUsd: 0.85,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      nodes: [
        {
          id: 'mn_1',
          key: 'backend',
          title: '后端接口实现',
          kind: 'ticket',
          status: 'failed',
          prompt: '实现 API',
          dependsOn: [],
          runnerId: 'claude-code',
          costUsd: 0.85,
          error: '单测超时',
        },
        {
          id: 'mn_2',
          key: 'frontend',
          title: '前端页面接线',
          kind: 'ticket',
          status: 'pending',
          prompt: '接入组件',
          dependsOn: ['backend'],
          runnerId: 'codex',
        },
      ],
    }

    globalThis.fetch = vi.fn(async (input: any, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method || 'GET'
      const body = init?.body ? JSON.parse(String(init.body)) : undefined
      calls.push({ method, url, body })

      if (method === 'GET' && url.includes('api/missions/ms_demo')) {
        return new Response(JSON.stringify({ item: sampleMission }), { status: 200 })
      }
      if (method === 'GET' && url.includes('api/missions')) {
        return new Response(JSON.stringify({ items: [sampleMission], total: 1 }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true, item: sampleMission }), { status: 200 })
    }) as typeof fetch

    render(
      <>
        <MissionsPage />
        <ToastHost />
        <DialogHost />
      </>,
    )

    await screen.findByText('累计 $0.8500')

    // 1. 修改节点参数 (PATCH)
    fireEvent.click(screen.getByRole('button', { name: '修改参数 / Prompt' }))
    const promptTextarea = screen.getByDisplayValue('实现 API')
    fireEvent.change(promptTextarea, { target: { value: '实现 API 并补充重试保护' } })
    fireEvent.click(screen.getByRole('button', { name: '保存节点修改' }))

    await waitFor(() => {
      expect(calls.some(c =>
        c.method === 'PATCH'
        && c.url.includes('api/missions/ms_demo/nodes/backend')
        && c.body?.prompt === '实现 API 并补充重试保护'
        && c.body?.planVersion === 2,
      )).toBe(true)
    })

    // 2. 人工覆写产物放行 (POST override-output)
    fireEvent.click(screen.getByRole('button', { name: '覆写产物放行' }))
    const summaryInput = screen.getByPlaceholderText(/总结本步已人工确认的结论/)
    fireEvent.change(summaryInput, { target: { value: '已手动验证通过' } })
    fireEvent.click(screen.getByRole('button', { name: '确认覆写并放行' }))

    await waitFor(() => {
      expect(calls.some(c =>
        c.method === 'POST'
        && c.url.includes('api/missions/ms_demo/nodes/backend/override-output')
        && c.body?.outputSummary === '已手动验证通过'
        && c.body?.resumeMission === true,
      )).toBe(true)
    })

    // 3. 热插节点 (POST nodes/insert)
    fireEvent.click(screen.getByRole('button', { name: '+ 热插节点' }))
    fireEvent.click(screen.getByRole('button', { name: '确认热插入' }))

    await waitFor(() => {
      expect(calls.some(c =>
        c.method === 'POST'
        && c.url.includes('api/missions/ms_demo/nodes/insert')
        && c.body?.afterNodeKey === 'backend'
        && c.body?.rewireDependents === true,
      )).toBe(true)
    })
  })
})
