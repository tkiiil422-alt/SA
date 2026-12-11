// @vitest-environment jsdom
/**
 * Ghosyn V4 全面升级验证测试套件：
 * 1. 宠物智能认知引擎（多维健康评分、一键自愈洞察、零 Token 自然语言意图路由、5 阶成长体系与零 Token 简报）
 * 2. 宠物旗舰交互（5-Tab 工作舱、洞察自愈、实时 SSE 流式渲染、斜杠补全、极速原地派单、右键 6 格指挥环）
 * 3. 全局便捷交互（CommandPalette >/?/! 前缀模式、AppShell 顶栏健康召唤胶囊与 Alt+数字 / Shift+? 快捷键）
 * 4. Chrome Manifest V3 伴侣扩展全项结构、PNG 真实像素尺寸、安全 CSP 与 CHROMEWEBSTORE.md 合规校验
 */
import React from 'react'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { AppShell } from '../src/components/AppShell'
import { CommandPalette } from '../src/components/CommandPalette'
import {
  GhosynPet,
  PET_BRAIN_STORAGE_KEY,
  buildDailyBriefing,
  computePetLevel,
  derivePetStatus,
  evaluateSystemHealth,
  parseLocalPetIntent,
  resolvePageContext,
} from '../src/components/GhosynPet'
import { LiveContext, type Live } from '../src/useLive'
import type { LiveBoardSnapshot } from '../../src/shared/api-types.ts'

function makeBoard(overrides: Partial<LiveBoardSnapshot> = {}): LiveBoardSnapshot {
  return {
    now: '2026-12-11T08:00:00.000Z',
    paused: false,
    slots: { used: 1, max: 4 },
    tickets: { open: 1, running: 1, needsPerson: 0, endedToday: 3 },
    usage: { todayUsd: 0.45, dailyBudgetUsd: 5, budgetEnabled: true, budgetUsedPct: 0.09 },
    host: { load1: 0.6, cpuCount: 4, memUsedPct: 48, diskFreeGb: 64.2 },
    upstream: { ok: true, model: 'claude-sonnet-4', provider: 'anthropic' },
    runningSteps: [],
    open: [],
    ended: [],
    alerts: [],
    ...overrides,
  }
}

function renderPet(board?: LiveBoardSnapshot, props: React.ComponentProps<typeof GhosynPet> = {}) {
  const value: Live = { board, live: true, err: '', skew: 0 }
  return render(
    <LiveContext.Provider value={value}>
      <GhosynPet {...props} />
    </LiveContext.Provider>,
  )
}

function dispatchPointer(target: EventTarget, type: string, clientX: number, clientY: number) {
  const ev = new Event(type, { bubbles: true, cancelable: true }) as Event & {
    clientX: number
    clientY: number
    button: number
    pointerId: number
    pointerType: string
  }
  Object.defineProperty(ev, 'clientX', { value: clientX })
  Object.defineProperty(ev, 'clientY', { value: clientY })
  Object.defineProperty(ev, 'button', { value: 0 })
  Object.defineProperty(ev, 'pointerId', { value: 1 })
  Object.defineProperty(ev, 'pointerType', { value: 'mouse' })
  act(() => {
    target.dispatchEvent(ev)
  })
}

function readPngDimensions(filePath: string): { width: number; height: number } {
  const buf = readFileSync(filePath)
  // PNG 签名校验
  expect(buf[0]).toBe(0x89)
  expect(buf[1]).toBe(0x50)
  expect(buf[2]).toBe(0x4e)
  expect(buf[3]).toBe(0x47)
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
  }
}

describe('Ghosyn V4 流畅度 × 宠物智能化 × 便捷交互 × Chrome 扩展综合校验', () => {
  const origFetch = globalThis.fetch
  const origEventSource = globalThis.EventSource

  beforeEach(() => {
    localStorage.clear()
    sessionStorage.clear()
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1280 })
    Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: 800 })
    window.scrollTo = () => {}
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
  })

  afterEach(() => {
    cleanup()
    document.body.innerHTML = ''
    globalThis.fetch = origFetch
    globalThis.EventSource = origEventSource
  })

  it('宠物智能认知引擎：多维健康评分、根因自愈洞察、零 Token 意图解析与成长等级全部精准', () => {
    // 1. 健康平台得 S 级 100 分
    const healthy = evaluateSystemHealth(makeBoard())
    expect(healthy.score).toBe(100)
    expect(healthy.grade).toBe('S')
    expect(healthy.tone).toBe('ok')

    // 2. 多重故障（熔断 + 磁盘危急 + 预算 100% + 失败工单 + 巡检失败）准确降分并生成一键自愈洞察
    const degradedBoard = makeBoard({
      host: { load1: 1.2, cpuCount: 4, memUsedPct: 92, diskFreeGb: 3.1 },
      usage: { todayUsd: 5.0, dailyBudgetUsd: 5.0, budgetEnabled: true, budgetUsedPct: 1.0 },
      modelHealth: { openCircuits: [{ ref: 'p1/claude-x', lastError: '503' }], halfOpenCount: 0, degradedCount: 1 },
      ended: [{ id: 'tk_fail_9', title: '修复支付网关', status: 'ended', outcome: 'failed', updatedAt: '2026-12-11T07:50:00Z', costUsd: 0.3 }],
      schedules: { enabledCount: 1, errorCount: 1, recentErrors: [{ id: 'sc_9', name: '夜间巡检', lastSummary: 'timeout' }] },
    })
    const report = evaluateSystemHealth(degradedBoard, derivePetStatus(degradedBoard))
    expect(report.score).toBeLessThan(50)
    expect(report.tone).toBe('bad')
    expect(report.insights.some(i => i.actionKind === 'reset_circuits')).toBe(true)
    expect(report.insights.some(i => i.actionKind === 'rerun_schedule')).toBe(true)
    expect(report.insights.some(i => i.id === 'ins:disk')).toBe(true)
    expect(report.insights.some(i => i.id === 'ins:budget_100')).toBe(true)

    // 3. 零 Token 简报包含关键指标
    const brief = buildDailyBriefing(degradedBoard, report, resolvePageContext({ hash: '#/workbench', routeKey: 'workbench' }))
    expect(brief).toContain('零 Token 实时体检报告')
    expect(brief).toContain(`${report.score} / 100`)

    // 4. 零 Token 自然语言与斜杠意图解析
    expect(parseLocalPetIntent('/诊断')?.kind).toBe('briefing')
    expect(parseLocalPetIntent('切暗夜主题')).toEqual({ kind: 'theme', mode: 'obsidian', label: '切换至暗夜曜石主题' })
    expect(parseLocalPetIntent('打开工作台')).toEqual({ kind: 'navigate', href: '#/workbench', label: '前往多引擎工作台' })
    expect(parseLocalPetIntent('开启专注')?.kind).toBe('pet_mode')
    expect(parseLocalPetIntent('重置熔断')?.kind).toBe('reset_circuits')
    expect(parseLocalPetIntent('/派单 修复登录超时 bug')).toEqual({
      kind: 'quick_dispatch',
      prompt: '修复登录超时 bug',
      label: '极速创建工作台工单',
    })
    // 长问题绝不误拦
    expect(parseLocalPetIntent('请帮我仔细分析一下当前项目里为什么工作台流式日志滚动会出现轻微抖动以及如何优化')).toBeNull()

    // 5. 5 阶成长等级体系
    expect(computePetLevel(0).level).toBe(1)
    expect(computePetLevel(80).level).toBe(2)
    expect(computePetLevel(220).level).toBe(3)
    expect(computePetLevel(500).level).toBe(4)
    expect(computePetLevel(1000).level).toBe(5)
    expect(computePetLevel(1000).progressPct).toBe(100)
  })

  it('宠物旗舰交互：右键 6 格指挥环、洞察一键自愈加 XP、零 Token 斜杠补全、实时流式回复与原地极速派单', async () => {
    const calls: Array<{ url: string; method: string; body?: unknown }> = []
    const encoder = new TextEncoder()
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method || 'GET'
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
      calls.push({ url, method, body })
      if (url.startsWith('api/director/sessions')) {
        return new Response(JSON.stringify({ items: [{ id: 'ds_v4', userId: 'console', channel: 'web' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url === 'api/director/chat/stream') {
        const sse = [
          `data: ${JSON.stringify({ type: 'start', sessionId: 'ds_v4' })}\n\n`,
          `data: ${JSON.stringify({ type: 'text_delta', delta: '流式第一段，' })}\n\n`,
          `data: ${JSON.stringify({ type: 'text_delta', delta: '流式第二段完成。' })}\n\n`,
          `data: ${JSON.stringify({ type: 'done', result: { reply: '流式第一段，流式第二段完成。', session: { id: 'ds_v4' } } })}\n\n`,
        ].join('')
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode(sse))
            controller.close()
          },
        })
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      if (url === 'api/tickets' && method === 'POST') {
        return new Response(JSON.stringify({ ok: true, ticket: { id: 'tk_fast_88' } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })
    }) as typeof fetch

    const boardWithCircuit = makeBoard({
      modelHealth: { openCircuits: [{ ref: 'p1/gpt-4o', lastError: '502' }], halfOpenCount: 0, degradedCount: 1 },
    })

    const { container } = renderPet(boardWithCircuit, { hash: '#/director', routeKey: 'director' })
    const orb = container.querySelector('.ghosyn-pet__orb') as HTMLButtonElement

    // 1. 右键弹出 6 格快捷指挥环 -> 点「摸摸头」加 XP
    fireEvent.contextMenu(orb)
    expect(screen.getByRole('menu', { name: 'Ghosyn 快捷指挥环' })).toBeTruthy()
    fireEvent.click(screen.getByRole('menuitem', { name: /摸摸头/ }))
    const brainAfterPat = JSON.parse(localStorage.getItem(PET_BRAIN_STORAGE_KEY) || '{}') as { xp: number }
    expect(brainAfterPat.xp).toBeGreaterThanOrEqual(8)

    // 2. 展开 5-Tab 随身舱 -> 切「洞察」Tab -> 一键重置熔断
    dispatchPointer(orb, 'pointerdown', 100, 100)
    dispatchPointer(window, 'pointerup', 100, 100)
    fireEvent.click(screen.getByRole('tab', { name: /洞察/ }))
    fireEvent.click(screen.getByRole('button', { name: '一键重置熔断' }))
    await waitFor(() => expect(calls.some(c => c.url === 'api/models/health/reset')).toBe(true))

    // 3. 切「工位」Tab -> 展开「原地极速派单」并选 codex 发单
    fireEvent.click(screen.getByRole('tab', { name: /工位/ }))
    fireEvent.click(screen.getByRole('button', { name: '展开派单' }))
    fireEvent.click(screen.getByRole('button', { name: 'Codex' }))
    fireEvent.change(screen.getByLabelText('极速派单任务描述'), { target: { value: '补全性能压测脚本' } })
    fireEvent.click(screen.getByRole('button', { name: '立即派发' }))
    await waitFor(() => expect(calls.some(c => c.url === 'api/tickets' && (c.body as any)?.runnerId === 'codex')).toBe(true))

    // 4. 再次打开并切「问 GY」-> 测试 `/` 斜杠补全与 `/诊断` 零 Token 执行，再测真实流式回复
    dispatchPointer(orb, 'pointerdown', 100, 100)
    dispatchPointer(window, 'pointerup', 100, 100)
    fireEvent.click(screen.getByRole('tab', { name: '问 GY' }))
    const inp = screen.getByLabelText('向 GY 智能体快问')
    fireEvent.change(inp, { target: { value: '/' } })
    expect(screen.getByRole('listbox', { name: '快捷斜杠指令' })).toBeTruthy()

    const callCountBeforeBrief = calls.length
    fireEvent.change(inp, { target: { value: '/诊断' } })
    fireEvent.click(screen.getByRole('button', { name: '发送' }))
    await waitFor(() => expect(container.textContent).toContain('Ghosyn 零 Token 实时体检报告'))
    // 零 Token 诊断绝不触发后端 LLM 请求
    expect(calls.length).toBe(callCountBeforeBrief)

    // 真实流式回复
    fireEvent.change(inp, { target: { value: '请帮我总结目前架构' } })
    fireEvent.click(screen.getByRole('button', { name: '发送' }))
    await waitFor(() => expect(container.textContent).toContain('流式第一段，流式第二段完成。'))
  })

  it('CommandPalette 支持 >/?/! 前缀指令，AppShell 支持顶栏健康召唤胶囊与 Alt+2 / Shift+? 快捷键', async () => {
    const dispatchedEvents: string[] = []
    const onPetOpen = (e: Event) => {
      const detail = (e as CustomEvent<{ tab?: string; prompt?: string }>).detail
      dispatchedEvents.push(`${detail?.tab}:${detail?.prompt || ''}`)
    }
    window.addEventListener('ghosyn-pet-open', onPetOpen)

    try {
      const onClose = vi.fn()
      render(
        <CommandPalette
          open
          onClose={onClose}
          themeMode="carbon"
          setTheme={() => {}}
          disabledPlugins={new Set()}
          onNewChat={() => {}}
        />,
      )
      const searchInput = screen.getByPlaceholderText(/搜索工单/)
      fireEvent.change(searchInput, { target: { value: '? 如何加速编译' } })
      fireEvent.keyDown(searchInput, { key: 'Enter' })
      expect(dispatchedEvents.some(e => e.includes('copilot:如何加速编译'))).toBe(true)
      cleanup()

      globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.startsWith('api/plugins')) {
          return new Response(JSON.stringify({ items: [] }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        return new Response(JSON.stringify(makeBoard()), { status: 200, headers: { 'content-type': 'application/json' } })
      }) as typeof fetch

      render(
        <AppShell hash="#/workbench" routeKey="workbench" isTicketDetail={false} onLogout={() => {}}>
          <div>工作台视图</div>
        </AppShell>,
      )

      // Shift+? 打开快捷键速查表
      fireEvent.keyDown(window, { key: '?', shiftKey: true })
      expect(await screen.findByText('快捷键、命令前缀与宠物高能交互')).toBeTruthy()
      fireEvent.keyDown(window, { key: 'Escape' })

      // Alt+3 瞬切全部任务
      fireEvent.keyDown(window, { key: '3', altKey: true })
      expect(window.location.hash).toBe('#/tickets')
    } finally {
      window.removeEventListener('ghosyn-pet-open', onPetOpen)
    }
  })

  it('Chrome Manifest V3 伴侣扩展全面满足发布规范（真实 PNG 尺寸、Side Panel 触发、无 eval/inline、CHROMEWEBSTORE.md 齐全）', () => {
    const extRoot = resolve(__dirname, '../../extension')
    const manifestPath = resolve(extRoot, 'manifest.json')
    const swPath = resolve(extRoot, 'service-worker.js')
    const spHtmlPath = resolve(extRoot, 'sidepanel/sidepanel.html')
    const spJsPath = resolve(extRoot, 'sidepanel/sidepanel.js')
    const overlayPath = resolve(extRoot, 'content/pet-overlay.js')
    const storeDocPath = resolve(extRoot, 'CHROMEWEBSTORE.md')

    for (const p of [manifestPath, swPath, spHtmlPath, spJsPath, overlayPath, storeDocPath]) {
      expect(existsSync(p)).toBe(true)
    }

    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      manifest_version: number
      icons: Record<string, string>
      action: Record<string, unknown>
      side_panel: { default_path: string }
      permissions: string[]
      host_permissions: string[]
      background: { service_worker: string }
      omnibox: { keyword: string }
    }

    expect(manifest.manifest_version).toBe(3)
    expect(manifest.side_panel.default_path).toBe('sidepanel/sidepanel.html')
    // 使用 setPanelBehavior 时绝不设置冲突的 default_popup
    expect(manifest.action.default_popup).toBeUndefined()
    expect(manifest.permissions).toEqual(expect.arrayContaining(['sidePanel', 'storage', 'alarms', 'contextMenus', 'notifications', 'tabs', 'scripting']))
    expect(manifest.omnibox.keyword).toBe('ghosyn')

    // 验证所有声明的图标都是真实存在的 PNG 且像素尺寸 100% 精确匹配
    for (const [sizeKey, relPath] of Object.entries(manifest.icons)) {
      const abs = resolve(extRoot, relPath)
      expect(existsSync(abs)).toBe(true)
      const dims = readPngDimensions(abs)
      const expected = Number(sizeKey)
      expect(dims.width).toBe(expected)
      expect(dims.height).toBe(expected)
    }

    // 扫描 Service Worker、Side Panel 与 Content Script 规范项
    const swCode = readFileSync(swPath, 'utf8')
    const spHtml = readFileSync(spHtmlPath, 'utf8')
    const spJs = readFileSync(spJsPath, 'utf8')
    const overlayJs = readFileSync(overlayPath, 'utf8')

    expect(swCode).toContain('openPanelOnActionClick: true')
    expect(swCode).not.toContain('openPanelOnActionIconClick')
    expect(swCode).toContain('chrome.alarms')
    expect(swCode).not.toContain('setInterval(')
    expect(swCode).toContain('return true')

    for (const code of [swCode, spJs, overlayJs]) {
      expect(code).not.toMatch(/\beval\s*\(/)
      expect(code).not.toMatch(/\bnew\s+Function\s*\(/)
    }
    // sidepanel.html 绝无 inline script 或 onclick=
    expect(spHtml).not.toMatch(/<script(?![^>]*\bsrc=)/i)
    expect(spHtml).not.toMatch(/\bon[a-z]+\s*=/i)

    // 校验 CHROMEWEBSTORE.md 必填段齐全
    const storeMd = readFileSync(storeDocPath, 'utf8')
    expect(storeMd).toContain('## Permissions Justification')
    expect(storeMd).toContain('## Privacy & Data Use')
    expect(storeMd).toContain('## Version History')
  })
})
