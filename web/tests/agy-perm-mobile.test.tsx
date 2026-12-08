// @vitest-environment jsdom
import React from 'react'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WorkbenchPage } from '../src/workbench'
import { AiToolsPage } from '../src/tools'
import { LiveContext } from '../src/useLive'
import { installMobileViewportLock } from '../src/main'
import { DialogHost, ToastHost } from '../src/ui'

describe('AGY 引擎、AI 工具执行权限选择（最高完全权限）与移动端视口防缩放', () => {
  const origFetch = globalThis.fetch
  let requests: Array<{ url: string; method: string; body?: any }> = []
  let fleetItems: any[] = []

  beforeEach(() => {
    localStorage.clear()
    location.hash = '#/workbench'
    requests = []
    fleetItems = []
    window.matchMedia = vi.fn().mockImplementation((q: string) => ({
      matches: false,
      media: q,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }))
    Element.prototype.scrollIntoView = vi.fn()

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method || 'GET'
      const parsedBody = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
      requests.push({ url, method, body: parsedBody })

      const jsonRes = (data: unknown, status = 200) => new Response(JSON.stringify(data), {
        status,
        headers: { 'content-type': 'application/json' },
      })

      if (url.startsWith('api/workbench/fleet')) {
        return jsonRes({
          now: '2026-12-08T12:00:00.000Z',
          slots: { used: 0, max: 4, reservedForPerson: 1 },
          runners: [
            {
              id: 'claude-code',
              name: 'Claude Code CLI',
              kind: 'agent',
              available: true,
              supportsThinking: true,
              thinkingLevels: ['off', 'low', 'medium', 'high', 'max'],
              supportedPermissionModes: ['plan', 'manual', 'acceptEdits', 'auto', 'dontAsk', 'bypassPermissions'],
              supportsCustomDir: true,
            },
            {
              id: 'agy',
              name: 'Antigravity (AGY) CLI',
              kind: 'agent',
              available: true,
              supportsThinking: true,
              thinkingLevels: ['off', 'low', 'medium', 'high', 'max'],
              supportedPermissionModes: ['plan', 'manual', 'acceptEdits', 'auto', 'bypassPermissions'],
              supportsCustomDir: true,
              recommendedModels: [{ id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro', supportsThinking: true }],
            },
          ],
          items: fleetItems,
        })
      }
      if (url.startsWith('api/models')) {
        return jsonRes({ default: 'p1/claude-sonnet', items: [] })
      }
      if (url.startsWith('api/runners')) {
        return jsonRes({ items: [], scripts: [] })
      }
      if (url.startsWith('api/projects')) {
        return jsonRes({ items: [] })
      }
      if (url === 'api/tickets' && method === 'POST') {
        fleetItems = [{
          ticketId: 'tk_agy_1',
          title: 'AGY 完全权限任务',
          status: 'open',
          stage: 'working',
          needsPerson: false,
          runnerId: parsedBody.runnerId || 'agy',
          model: parsedBody.model || 'gemini-2.5-pro',
          thinkingLevel: parsedBody.thinkingLevel || 'high',
          permissionMode: parsedBody.permissionMode || 'bypassPermissions',
          createdAt: '2026-12-08T12:00:00.000Z',
          updatedAt: '2026-12-08T12:00:00.000Z',
          costUsd: 0,
        }]
        return jsonRes({ ok: true, ticketId: 'tk_agy_1' })
      }
      if (url.startsWith('api/tickets/tk_agy_1/activity')) return jsonRes({ items: [], last: 0 })
      if (url.startsWith('api/tickets/tk_agy_1/terminal')) return jsonRes({ ticketId: 'tk_agy_1', text: '' })
      if (url.startsWith('api/tickets/tk_agy_1')) {
        return jsonRes({
          id: 'tk_agy_1',
          title: 'AGY 完全权限任务',
          status: 'open',
          runnerId: 'agy',
          permissionMode: fleetItems[0]?.permissionMode || 'bypassPermissions',
          prompt: { text: '开始', at: '2026-12-08T12:00:00.000Z' },
          inputs: [],
          deliverables: [],
          previews: [],
        })
      }
      if (url === 'api/workbench/tickets/tk_agy_1/steer' && method === 'POST') {
        return jsonRes({ ok: true, engine: 'agy', mode: 'steer', steered: true })
      }
      if (url.startsWith('api/tools/status')) {
        return jsonRes({
          checkedAt: '2026-12-08T12:00:00.000Z',
          npmPrefix: '/home/ghost/.local',
          tools: [
            {
              id: 'agy',
              name: 'Antigravity (AGY)',
              runnerId: 'agy',
              description: 'Google Antigravity 官方命令行代理',
              color: '#38BDF8',
              bin: 'agy',
              binPath: '/home/ghost/.local/bin/agy',
              pkg: 'antigravity-cli',
              installKind: 'binary',
              installHint: '官方独立二进制，支持 agy update 自更新',
              installed: true,
              version: '0.9.5',
              configured: true,
              configHint: '~/.antigravity',
              releases: [],
              compat: {
                binary: 'agy',
                invocation: 'agy -p "<prompt>" --output-format stream-json',
                outputProtocol: 'stream-json',
                thinkingParam: '--effort <low|medium|high|max>',
                permissionMapping: {
                  plan: '--mode plan',
                  bypassPermissions: '--dangerously-skip-permissions',
                },
                supportsResume: true,
                supportsFork: false,
                supportsSystemPrompt: 'prepend',
                supportsStdinPrompt: true,
              },
            },
          ],
        })
      }
      return jsonRes({})
    }) as typeof fetch
  })

  afterEach(() => {
    cleanup()
    globalThis.fetch = origFetch
  })

  it('WorkbenchPage 支持选择 AGY 与「⚡ 完全权限」派发，并在活跃会话 HUD 中切换执行权限发送 steer', async () => {
    render(
      React.createElement(
        LiveContext.Provider,
        { value: { live: true, err: '', skew: 0 } },
        React.createElement(React.Fragment, null, React.createElement(WorkbenchPage, {}), React.createElement(ToastHost), React.createElement(DialogHost)),
      ),
    )

    // 1. 选择 AGY 引擎 + 完全权限
    fireEvent.click(await screen.findByRole('button', { name: /Antigravity \(AGY\)/ }))
    fireEvent.click(await screen.findByRole('button', { name: /完全权限/ }))

    const saved = JSON.parse(localStorage.getItem('sa_wb_prefs_v1') || '{}')
    expect(saved.runnerId).toBe('agy')
    expect(saved.permissionMode).toBe('bypassPermissions')

    // 2. 派发任务，校验 POST /api/tickets 携带 runnerId=agy + permissionMode=bypassPermissions
    const promptBox = screen.getByPlaceholderText(/向 Antigravity \(AGY\) 发送任务/)
    fireEvent.change(promptBox, { target: { value: '用 AGY 全权限重构模块' } })
    fireEvent.click(screen.getByRole('button', { name: '发送任务' }))

    await waitFor(() => {
      const postTicket = requests.find(r => r.url === 'api/tickets' && r.method === 'POST')
      expect(postTicket?.body).toMatchObject({
        text: '用 AGY 全权限重构模块',
        runnerId: 'agy',
        permissionMode: 'bypassPermissions',
      })
    })

    // 3. 在活跃会话 HUD 中将执行权限切为 plan 并发送 steer
    const permSelect = await screen.findByLabelText('执行权限') as HTMLSelectElement
    expect(permSelect.value).toBe('bypassPermissions')
    fireEvent.change(permSelect, { target: { value: 'plan' } })

    const steerInput = screen.getByPlaceholderText(/输入实时改向指令/)
    fireEvent.change(steerInput, { target: { value: '先切到只读规划模式检查' } })
    fireEvent.click(screen.getByRole('button', { name: '发送消息' }))

    await waitFor(() => {
      const steerReq = requests.find(r => r.url === 'api/workbench/tickets/tk_agy_1/steer' && r.method === 'POST')
      expect(steerReq?.body).toMatchObject({
        text: '先切到只读规划模式检查',
        permissionMode: 'plan',
      })
    })
  })

  it('AiToolsPage 正确渲染 AGY 独立二进制卡片与 CLI 兼容档案，不渲染 npm 版本下拉框', async () => {
    render(React.createElement(React.Fragment, null, React.createElement(AiToolsPage, {}), React.createElement(ToastHost), React.createElement(DialogHost)))

    expect(await screen.findByText('Antigravity (AGY)')).toBeTruthy()
    expect(screen.getByText('已安装（独立二进制）')).toBeTruthy()
    expect(screen.getByText(/agy -p "<prompt>" --output-format stream-json/)).toBeTruthy()
    expect(screen.getByText(/--dangerously-skip-permissions/)).toBeTruthy()
    expect(screen.getByRole('button', { name: '一键更新（agy update）' })).toBeTruthy()
    expect(screen.queryByLabelText('Antigravity (AGY) 目标版本')).toBeNull()
  })

  it('移动端 HTML viewport、CSS 视口锁定规则与 installMobileViewportLock 行为防滑屏放大无遗漏', () => {
    const html = readFileSync(resolve(process.cwd(), 'index.html'), 'utf8')
    expect(html).toContain('maximum-scale=1')
    expect(html).toContain('user-scalable=no')

    const css = readFileSync(resolve(process.cwd(), 'src/style.css'), 'utf8')
    expect(css).toContain('overscroll-behavior: none')
    expect(css).toContain('touch-action: pan-x pan-y')
    expect(css).toContain('position: fixed')
    expect(css).toContain('var(--app-vh, 100dvh)')
    expect(css).toContain('var(--app-vtop, 0px)')
    expect(css).toContain('font-size: 16px !important')
    expect(css).toContain('.sheet__content')
    expect(css).toContain('.dir-box__chips')
    // 不应再排除 .mono 或将移动端 <select> 设为小于 16px
    expect(css).not.toContain(':not(.mono)')

    // 直接在 jsdom 中验证 installMobileViewportLock() 同步 --app-vh/--app-vtop 及多指拦截、单指放行
    const listeners = new Map<string, Set<() => void>>()
    const mockVv = {
      height: 520,
      offsetTop: 48,
      addEventListener: (ev: string, fn: () => void) => {
        if (!listeners.has(ev)) listeners.set(ev, new Set())
        listeners.get(ev)!.add(fn)
      },
      removeEventListener: (ev: string, fn: () => void) => {
        listeners.get(ev)?.delete(fn)
      },
    }
    const prevInnerWidth = window.innerWidth
    const prevVv = (window as any).visualViewport
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 })
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: mockVv })

    installMobileViewportLock()
    expect(document.documentElement.style.getPropertyValue('--app-vh')).toBe('520px')
    expect(document.documentElement.style.getPropertyValue('--app-vtop')).toBe('48px')

    mockVv.height = 360
    mockVv.offsetTop = 64
    for (const fn of listeners.get('resize') ?? []) fn()
    expect(document.documentElement.style.getPropertyValue('--app-vh')).toBe('360px')
    expect(document.documentElement.style.getPropertyValue('--app-vtop')).toBe('64px')

    const gestureEv = new Event('gesturestart', { cancelable: true })
    document.dispatchEvent(gestureEv)
    expect(gestureEv.defaultPrevented).toBe(true)

    const pinchEv = new Event('touchmove', { cancelable: true }) as Event & { touches: unknown[] }
    Object.defineProperty(pinchEv, 'touches', { value: [{}, {}] })
    document.dispatchEvent(pinchEv)
    expect(pinchEv.defaultPrevented).toBe(true)

    const singleTouchEv = new Event('touchmove', { cancelable: true }) as Event & { touches: unknown[] }
    Object.defineProperty(singleTouchEv, 'touches', { value: [{}] })
    document.dispatchEvent(singleTouchEv)
    expect(singleTouchEv.defaultPrevented).toBe(false)

    Object.defineProperty(window, 'innerWidth', { configurable: true, value: prevInnerWidth })
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: prevVv })
  })
})
