// @vitest-environment jsdom
/**
 * M5b Ghosyn 品牌视觉与自由移动状态小宠物（GhosynPet）单元测试：
 * - 验证 Ghosyn 品牌标识、HTML/Manifest 兼容契约（保留 SA助手、无“总控”残留）
 * - 验证 6 种运行态随 LiveBoardSnapshot 精准切换与浮卡展示
 * - 验证 Pointer Events 自由拖拽（5px 阈值）、视口边界钳制、resize 重钳制、localStorage 持久化
 * - 验证最小化收起/展开、一键停靠默认角，以及软键盘/Sheet 遮罩层让位隐藏
 */
import React from 'react'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { AppShell } from '../src/components/AppShell'
import {
  GhosynPet,
  PET_STORAGE_KEY,
  clampPetPosition,
  computePopoverLayout,
  derivePetAction,
  derivePetStatus,
  detectMagneticPerch,
  diffBoardEvents,
  createBoardDiffMemory,
  findEscapePosition,
  getRoamProfile,
  pickNextWanderTarget,
  resolvePageContext,
} from '../src/components/GhosynPet'
import { GhosynLogo, GhosynMark, Logo } from '../src/icons'
import { LiveContext, type Live } from '../src/useLive'
import type { LiveBoardSnapshot } from '../../src/shared/api-types.ts'

function makeBoard(overrides: Partial<LiveBoardSnapshot> = {}): LiveBoardSnapshot {
  return {
    now: '2026-12-08T12:00:00.000Z',
    paused: false,
    slots: { used: 0, max: 4 },
    tickets: { open: 0, running: 0, needsPerson: 0, endedToday: 2 },
    usage: { todayUsd: 0.12 },
    upstream: { ok: true, model: 'claude-sonnet-4', provider: 'anthropic' },
    runningSteps: [],
    open: [],
    ended: [],
    alerts: [],
    ...overrides,
  }
}

function renderPetWithBoard(board?: LiveBoardSnapshot, props: React.ComponentProps<typeof GhosynPet> = {}) {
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

describe('Ghosyn 品牌视觉与 GhosynPet 状态小宠物', () => {
  const origFetch = globalThis.fetch
  const origEventSource = globalThis.EventSource

  beforeEach(() => {
    localStorage.clear()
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

  it('品牌资源（index.html / manifest.json / favicon.svg / icons）升级为 Ghosyn 且采用 GY 智能体、无“总控 / SA助手”', () => {
    const webRoot = resolve(__dirname, '..')
    const indexHtml = readFileSync(resolve(webRoot, 'index.html'), 'utf8')
    const manifestRaw = readFileSync(resolve(webRoot, 'public/manifest.json'), 'utf8')
    const manifest = JSON.parse(manifestRaw) as { name: string; short_name: string; description: string }
    const faviconSvg = readFileSync(resolve(webRoot, 'public/favicon.svg'), 'utf8')

    expect(indexHtml).toContain('Ghosyn')
    expect(indexHtml).toContain('GY 智能体')
    expect(indexHtml).not.toContain('总控')
    expect(indexHtml).not.toContain('SA助手')

    expect(manifest.name).toContain('Ghosyn')
    expect(manifest.short_name).toBe('Ghosyn')
    expect(manifest.description).toContain('GY 智能体')
    expect(manifestRaw).not.toContain('总控')
    expect(manifestRaw).not.toContain('SA助手')

    expect(faviconSvg).toContain('<svg')
    expect(faviconSvg).toContain('viewBox="0 0 32 32"')

    const { container } = render(
      <div>
        <GhosynMark size={28} />
        <GhosynLogo size={36} heading subtitle="多引擎 AI 工程与 GY 智能体指挥台" />
        <Logo size={24} />
      </div>,
    )
    expect(container.querySelectorAll('svg.ghosyn-mark')).toHaveLength(3)
    expect(screen.getByRole('heading', { name: 'Ghosyn' })).toBeTruthy()
    expect(container.textContent).toContain('GY 智能体')
  })

  it('AppShell 呈现 Ghosyn 品牌标、后缀标题 — Ghosyn 并挂载 GhosynPet，采用 GY 智能体文案', async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.startsWith('api/plugins')) {
        return new Response(JSON.stringify({ items: [] }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response(JSON.stringify(makeBoard()), { status: 200, headers: { 'content-type': 'application/json' } })
    }) as typeof fetch

    const { container } = render(
      <AppShell hash="#/director" routeKey="director" isTicketDetail={false} onLogout={() => {}}>
        <div>主舞台</div>
      </AppShell>,
    )

    expect(container.querySelector('.aside__brand')?.textContent).toContain('Ghosyn')
    expect(document.title).toBe('GY 智能体 — Ghosyn')
    expect(container.querySelector('[data-testid="ghosyn-pet"]')).not.toBeNull()
    expect(container.textContent).toContain('GY 智能体')
    expect(container.textContent).not.toContain('总控')
    expect(container.textContent).not.toContain('SA助手')
  })

  it('根据 LiveBoardSnapshot 精准切换 6 种运行态（paused / alert / needs_person / multi_running / running / idle）', () => {
    // 1. paused
    const pausedBoard = makeBoard({ paused: true, alerts: [{ level: 'warn', text: '测试告警' }] })
    const { rerender, container } = renderPetWithBoard(pausedBoard)
    const pet = () => container.querySelector('[data-testid="ghosyn-pet"]') as HTMLElement
    const orb = () => container.querySelector('.ghosyn-pet__orb') as HTMLButtonElement

    expect(pet().getAttribute('data-pet-state')).toBe('paused')
    dispatchPointer(orb(), 'pointerdown', 10, 10)
    dispatchPointer(window, 'pointerup', 10, 10)
    expect(container.textContent).toContain('调度已暂停')

    // 2a. alert via alerts
    rerender(
      <LiveContext.Provider value={{ board: makeBoard({ alerts: [{ level: 'error', text: '节点离线告警' }] }), live: true, err: '', skew: 0 }}>
        <GhosynPet />
      </LiveContext.Provider>,
    )
    expect(pet().getAttribute('data-pet-state')).toBe('alert')
    expect(container.textContent).toContain('系统告警')
    expect(container.textContent).toContain('节点离线告警')

    // 2b. alert via upstream.error
    rerender(
      <LiveContext.Provider
        value={{
          board: makeBoard({ upstream: { ok: false, error: '上游密钥鉴权失败' } as unknown as LiveBoardSnapshot['upstream'] }),
          live: true,
          err: '',
          skew: 0,
        }}
      >
        <GhosynPet />
      </LiveContext.Provider>,
    )
    expect(pet().getAttribute('data-pet-state')).toBe('alert')
    expect(container.textContent).toContain('上游密钥鉴权失败')

    // 3. needs_person
    rerender(
      <LiveContext.Provider value={{ board: makeBoard({ tickets: { open: 2, running: 1, needsPerson: 3, endedToday: 0 } }), live: true, err: '', skew: 0 }}>
        <GhosynPet />
      </LiveContext.Provider>,
    )
    expect(pet().getAttribute('data-pet-state')).toBe('needs_person')
    expect(container.querySelector('.ghosyn-pet__badge')?.textContent).toBe('3')
    expect(container.textContent).toContain('待人工处理 (3)')

    // 4. multi_running
    rerender(
      <LiveContext.Provider
        value={{
          board: makeBoard({
            slots: { used: 2, max: 4 },
            tickets: { open: 2, running: 2, needsPerson: 0, endedToday: 1 },
            runningSteps: [
              { id: 's1', summary: '编写接口', kind: 'tool', at: '2026-12-08T12:00:00Z', runnerId: 'claude-code' },
              { id: 's2', summary: '生成单测', kind: 'tool', at: '2026-12-08T12:00:01Z', runnerId: 'pi' },
            ],
          }),
          live: true,
          err: '',
          skew: 0,
        }}
      >
        <GhosynPet />
      </LiveContext.Provider>,
    )
    expect(pet().getAttribute('data-pet-state')).toBe('multi_running')
    expect(container.textContent).toContain('多任务并行中 (2)')
    expect(container.textContent).toContain('claude-code')
    expect(container.textContent).toContain('pi')

    // 5. running
    rerender(
      <LiveContext.Provider
        value={{
          board: makeBoard({
            slots: { used: 1, max: 4 },
            tickets: { open: 1, running: 1, needsPerson: 0, endedToday: 1 },
            runningSteps: [
              { id: 's1', summary: '运行 vitest 检查', kind: 'tool', at: '2026-12-08T12:00:00Z', runnerId: 'codex', tool: 'bash', model: 'gpt-5' },
            ],
          }),
          live: true,
          err: '',
          skew: 0,
        }}
      >
        <GhosynPet />
      </LiveContext.Provider>,
    )
    expect(pet().getAttribute('data-pet-state')).toBe('running')
    expect(container.textContent).toContain('任务执行中')
    expect(container.textContent).toContain('运行 vitest 检查')

    // 6. idle
    rerender(
      <LiveContext.Provider value={{ board: makeBoard(), live: true, err: '', skew: 0 }}>
        <GhosynPet />
      </LiveContext.Provider>,
    )
    expect(pet().getAttribute('data-pet-state')).toBe('idle')
    expect(container.textContent).toContain('空闲待命')
  })

  it('支持 Pointer Events 拖拽（5px 阈值区分点击）、视口边界钳制、resize 重钳制与 localStorage 持久化', () => {
    const { container } = renderPetWithBoard(makeBoard())
    const pet = container.querySelector('[data-testid="ghosyn-pet"]') as HTMLElement
    const orb = container.querySelector('.ghosyn-pet__orb') as HTMLButtonElement

    // 1. 小于 5px 移动视为点击，展开状态浮卡而不变更 docked 状态
    dispatchPointer(orb, 'pointerdown', 500, 500)
    dispatchPointer(window, 'pointermove', 502, 502)
    dispatchPointer(window, 'pointerup', 502, 502)
    expect(container.querySelector('.ghosyn-pet__popover')).not.toBeNull()
    expect(pet.getAttribute('data-docked')).toBe('true')

    // 2. 拖拽超过 5px：更新坐标、钳制在边界内并持久化至 localStorage('ghosyn.pet.state.v1')
    const beforeTransform = pet.style.transform
    dispatchPointer(orb, 'pointerdown', 1100, 700)
    dispatchPointer(window, 'pointermove', 400, 300)
    dispatchPointer(window, 'pointerup', 400, 300)

    expect(pet.getAttribute('data-docked')).toBe('false')
    expect(pet.style.transform).not.toBe(beforeTransform)
    expect(container.querySelector('.ghosyn-pet__popover')).toBeNull()

    const saved = JSON.parse(localStorage.getItem(PET_STORAGE_KEY) || '{}') as {
      x: number
      y: number
      docked: boolean
      collapsed: boolean
    }
    expect(saved.docked).toBe(false)
    expect(saved.x).toBeGreaterThanOrEqual(10)
    expect(saved.y).toBeGreaterThanOrEqual(12)

    // 3. 越界拖拽（负坐标与超大坐标）自动钳制
    dispatchPointer(orb, 'pointerdown', 500, 500)
    dispatchPointer(window, 'pointermove', -3000, -3000)
    dispatchPointer(window, 'pointerup', -3000, -3000)
    const clampedMin = JSON.parse(localStorage.getItem(PET_STORAGE_KEY) || '{}') as { x: number; y: number }
    expect(clampedMin.x).toBe(10)
    expect(clampedMin.y).toBe(12)

    dispatchPointer(orb, 'pointerdown', 10, 12)
    dispatchPointer(window, 'pointermove', 5000, 5000)
    dispatchPointer(window, 'pointerup', 5000, 5000)
    const clampedMax = JSON.parse(localStorage.getItem(PET_STORAGE_KEY) || '{}') as { x: number; y: number }
    expect(clampedMax.x).toBeLessThanOrEqual(1280 - 58 - 10)
    expect(clampedMax.y).toBeLessThanOrEqual(800 - 58 - 12)

    // 4. window.resize 缩小视口后自动重钳制坐标
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 480 })
    Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: 640 })
    act(() => {
      window.dispatchEvent(new Event('resize'))
    })
    const resized = JSON.parse(localStorage.getItem(PET_STORAGE_KEY) || '{}') as { x: number; y: number }
    const expectedLimit = clampPetPosition(9999, 9999, 480, 640, false)
    expect(resized.x).toBeLessThanOrEqual(expectedLimit.x)
    expect(resized.y).toBeLessThanOrEqual(expectedLimit.y)
  })

  it('支持最小化收起/展开与一键停靠回默认角', () => {
    const { container } = renderPetWithBoard(makeBoard())
    const pet = container.querySelector('[data-testid="ghosyn-pet"]') as HTMLElement
    const orb = container.querySelector('.ghosyn-pet__orb') as HTMLButtonElement

    // 拖离开默认角
    dispatchPointer(orb, 'pointerdown', 1000, 600)
    dispatchPointer(window, 'pointermove', 800, 400)
    dispatchPointer(window, 'pointerup', 800, 400)
    expect(pet.getAttribute('data-docked')).toBe('false')

    // 点击打开浮卡 -> 点击「最小化收起」
    dispatchPointer(orb, 'pointerdown', 100, 100)
    dispatchPointer(window, 'pointerup', 100, 100)
    fireEvent.click(screen.getByRole('button', { name: '最小化收起' }))
    expect(pet.getAttribute('data-collapsed')).toBe('true')
    expect(JSON.parse(localStorage.getItem(PET_STORAGE_KEY) || '{}').collapsed).toBe(true)

    // 再次点击小宠物展开并显示浮卡 -> 点击「停靠默认角」
    dispatchPointer(orb, 'pointerdown', 100, 100)
    dispatchPointer(window, 'pointerup', 100, 100)
    expect(pet.getAttribute('data-collapsed')).toBe('false')
    fireEvent.click(screen.getByRole('button', { name: '停靠默认角' }))
    expect(pet.getAttribute('data-docked')).toBe('true')
    expect(JSON.parse(localStorage.getItem(PET_STORAGE_KEY) || '{}').docked).toBe(true)
  })

  it('在软键盘弹起、modalOpen 或 Sheet/cmdk 遮罩打开时自动隐藏让位', async () => {
    const { container, rerender } = renderPetWithBoard(makeBoard(), { kbOpen: false, modalOpen: false })
    const pet = container.querySelector('[data-testid="ghosyn-pet"]') as HTMLElement
    expect(pet.getAttribute('data-hidden')).toBe('false')

    // 1. kbOpen 让位
    rerender(
      <LiveContext.Provider value={{ board: makeBoard(), live: true, err: '', skew: 0 }}>
        <GhosynPet kbOpen />
      </LiveContext.Provider>,
    )
    expect(pet.getAttribute('data-hidden')).toBe('true')

    // 2. modalOpen 让位
    rerender(
      <LiveContext.Provider value={{ board: makeBoard(), live: true, err: '', skew: 0 }}>
        <GhosynPet modalOpen />
      </LiveContext.Provider>,
    )
    expect(pet.getAttribute('data-hidden')).toBe('true')

    // 3. 恢复可见后，DOM 插入 .sheet-backdrop 或 .cmdk-overlay 自动触发隐藏
    rerender(
      <LiveContext.Provider value={{ board: makeBoard(), live: true, err: '', skew: 0 }}>
        <GhosynPet />
      </LiveContext.Provider>,
    )
    expect(pet.getAttribute('data-hidden')).toBe('false')

    const sheetEl = document.createElement('div')
    sheetEl.className = 'sheet-backdrop'
    act(() => {
      document.body.appendChild(sheetEl)
    })
    await waitFor(() => expect(pet.getAttribute('data-hidden')).toBe('true'))

    act(() => {
      sheetEl.remove()
    })
    await waitFor(() => expect(pet.getAttribute('data-hidden')).toBe('false'))

    const cmdkEl = document.createElement('div')
    cmdkEl.className = 'cmdk-overlay'
    act(() => {
      document.body.appendChild(cmdkEl)
    })
    await waitFor(() => expect(pet.getAttribute('data-hidden')).toBe('true'))
    act(() => {
      cmdkEl.remove()
    })
    await waitFor(() => expect(pet.getAttribute('data-hidden')).toBe('false'))
  })

  it('在 375x667 小屏拖拽至屏幕中段（x = 120 / x = 200）展开浮卡时水平位置绝不越界', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 375 })
    Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: 667 })

    // 纯计算覆盖小屏中段及边界
    for (const testX of [10, 88, 120, 187, 200, 229, 307]) {
      const layout = computePopoverLayout(testX, 300, 375, 667, false)
      const viewportLeft = testX + layout.leftOffset
      const viewportRight = viewportLeft + layout.width
      expect(viewportLeft).toBeGreaterThanOrEqual(12)
      expect(viewportRight).toBeLessThanOrEqual(375 - 12)
    }

    // 真实渲染 + 拖拽到 x = 120 并点击展开浮卡
    const { container, unmount } = renderPetWithBoard(makeBoard())
    const pet = container.querySelector('[data-testid="ghosyn-pet"]') as HTMLElement
    const orb = container.querySelector('.ghosyn-pet__orb') as HTMLButtonElement

    // 默认停靠点在 375x667 下为 x = 375 - 58 - 14 = 303，拖到 x = 120（dx = -183）
    dispatchPointer(orb, 'pointerdown', 303, 531)
    dispatchPointer(window, 'pointermove', 120, 300)
    dispatchPointer(window, 'pointerup', 120, 300)
    expect(pet.style.transform).toContain('translate3d(120px,')

    // 375x667 属于移动端 (<960px)，点击后展开为底部 3-detent Bottom Sheet（portaled 到 body，全宽居中不越界）
    dispatchPointer(orb, 'pointerdown', 120, 300)
    dispatchPointer(window, 'pointerup', 120, 300)
    const sheetHalf = document.body.querySelector('.ghosyn-deck.is-mobile-sheet') as HTMLElement
    expect(sheetHalf).not.toBeNull()
    expect(sheetHalf.classList.contains('is-detent-half')).toBe(true)
    expect(document.body.querySelector('.ghosyn-sheet-mask')).not.toBeNull()

    // 切换全屏档位并验证收起
    const expandBtn = sheetHalf.querySelector('button[aria-label="展开至全屏"]') as HTMLButtonElement | null
    expect(expandBtn).not.toBeNull()
    fireEvent.click(expandBtn!)
    expect(sheetHalf.classList.contains('is-detent-full')).toBe(true)

    const closeBtn = sheetHalf.querySelector('button[aria-label="收起工作舱"]') as HTMLButtonElement
    fireEvent.click(closeBtn)
    expect(document.body.querySelector('.ghosyn-deck.is-mobile-sheet')).toBeNull()

    // 再从 x = 120 拖到 x = 200（dx = +80），确认小屏仍可自由拖动停靠
    dispatchPointer(orb, 'pointerdown', 120, 300)
    dispatchPointer(window, 'pointermove', 200, 300)
    dispatchPointer(window, 'pointerup', 200, 300)
    expect(pet.style.transform).toContain('translate3d(200px,')

    unmount()
  })

  it('支持在页面安全区域内自主巡游移动，并按运行态切换不同速度、表情动作与朝向', () => {
    vi.useFakeTimers()
    try {
      let nowMs = 1000
      const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(cb => {
        return window.setTimeout(() => {
          nowMs += 250
          cb(nowMs)
        }, 16)
      })
      const cancelSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(id => {
        window.clearTimeout(id)
      })
      const perfSpy = vi.spyOn(performance, 'now').mockImplementation(() => nowMs)

      // 1. 纯函数校验各状态巡游速度与目标点合法钳制
      expect(getRoamProfile('paused').canRoam).toBe(false)
      expect(getRoamProfile('multi_running').speedPxPerSec).toBeGreaterThan(getRoamProfile('running').speedPxPerSec)
      expect(getRoamProfile('running').speedPxPerSec).toBeGreaterThan(getRoamProfile('idle').speedPxPerSec)
      for (const st of ['idle', 'running', 'multi_running', 'needs_person', 'alert'] as const) {
        const next = pickNextWanderTarget(1200, 720, 1280, 800, st, false)
        expect(next.x).toBeGreaterThanOrEqual(10)
        expect(next.x).toBeLessThanOrEqual(1280 - 58 - 10)
        expect(next.y).toBeGreaterThanOrEqual(12)
        expect(next.y).toBeLessThanOrEqual(800 - 58 - 12)
      }

      // 2. 动作与表情推导验证
      expect(derivePetAction({ state: 'paused', moving: false, celebrating: false, happyPulse: false, idleMood: 'calm' })).toBe('sleep')
      expect(derivePetAction({ state: 'alert', moving: false, celebrating: false, happyPulse: false, idleMood: 'calm' })).toBe('panic')
      expect(derivePetAction({ state: 'needs_person', moving: false, celebrating: false, happyPulse: false, idleMood: 'calm' })).toBe('wave')
      expect(derivePetAction({ state: 'multi_running', moving: true, celebrating: false, happyPulse: false, idleMood: 'calm' })).toBe('dash')
      expect(derivePetAction({ state: 'running', moving: false, celebrating: false, happyPulse: false, idleMood: 'calm' })).toBe('work')
      expect(derivePetAction({ state: 'running', moving: true, celebrating: false, happyPulse: false, idleMood: 'calm' })).toBe('walk')
      expect(derivePetAction({ state: 'idle', moving: false, celebrating: true, happyPulse: false, idleMood: 'calm' })).toBe('celebrate')

      // 3. 真实挂载后推进定时器，小宠物会自动更新 translate3d 坐标而不破坏 docked 标记
      const runningBoard = makeBoard({
        slots: { used: 1, max: 4 },
        tickets: { open: 1, running: 1, needsPerson: 0, endedToday: 2 },
        runningSteps: [{ id: 's1', summary: '测试构建', kind: 'tool', at: '2026-12-08T12:00:00Z', runnerId: 'claude-code', tool: 'bash' }],
      })
      const { container, rerender } = renderPetWithBoard(runningBoard)
      const pet = container.querySelector('[data-testid="ghosyn-pet"]') as HTMLElement
      const initialTransform = pet.style.transform
      expect(pet.getAttribute('data-roaming')).toBe('true')
      expect(pet.getAttribute('data-pet-action')).toBe('work')

      act(() => {
        vi.advanceTimersByTime(3000)
      })
      expect(pet.style.transform).not.toBe(initialTransform)
      expect(pet.getAttribute('data-docked')).toBe('true')

      // 4. 任务完成（endedToday 增加且切回 idle）触发欢呼庆祝动作与微气泡
      rerender(
        <LiveContext.Provider
          value={{
            board: makeBoard({ tickets: { open: 0, running: 0, needsPerson: 0, endedToday: 3 } }),
            live: true,
            err: '',
            skew: 0,
          }}
        >
          <GhosynPet />
        </LiveContext.Provider>,
      )
      expect(pet.getAttribute('data-pet-action')).toBe('celebrate')
      expect(container.querySelector('.ghosyn-pet__bubble')?.textContent).toContain('任务完成')

      // 5. 浮卡中可一键「停止巡游 / 开启巡游」并持久化到 localStorage
      const orb = container.querySelector('.ghosyn-pet__orb') as HTMLButtonElement
      dispatchPointer(orb, 'pointerdown', 100, 100)
      dispatchPointer(window, 'pointerup', 100, 100)
      fireEvent.click(screen.getByRole('button', { name: '停止巡游' }))
      expect(pet.getAttribute('data-roaming')).toBe('false')
      expect(JSON.parse(localStorage.getItem(PET_STORAGE_KEY) || '{}').roaming).toBe(false)

      const frozenTransform = pet.style.transform
      act(() => {
        vi.advanceTimersByTime(6000)
      })
      expect(pet.style.transform).toBe(frozenTransform)

      fireEvent.click(screen.getByRole('button', { name: '开启巡游' }))
      expect(pet.getAttribute('data-roaming')).toBe('true')
      expect(JSON.parse(localStorage.getItem(PET_STORAGE_KEY) || '{}').roaming).toBe(true)

      rafSpy.mockRestore()
      cancelSpy.mockRestore()
      perfSpy.mockRestore()
    } finally {
      vi.useRealTimers()
    }
  })

  it('修复状态机 3 处缺陷（auth.generated 不锁死告警 / ticket.blocked 归待人工 / 失败工单不误庆祝）并映射细分工具与 SA 思考子态', () => {
    // 1. auth.generated 非阻塞 warn 不应误判为系统告警
    const stAuth = derivePetStatus(makeBoard({
      alerts: [{ level: 'warn', code: 'auth.generated', text: '仍在使用默认密码' }],
    }))
    expect(stAuth.state).toBe('idle')

    // 2. ticket.blocked 应进入 needs_person 而非 alert
    const stBlocked = derivePetStatus(makeBoard({
      alerts: [{ level: 'warn', code: 'ticket.blocked', text: '工单等待人工确认' }],
    }))
    expect(stBlocked.state).toBe('needs_person')

    // 3. SA 助手后台思考时即使无工单也在 running + director_thinking
    const stDir = derivePetStatus(makeBoard({
      director: {
        busyCount: 1,
        busySessions: [{ sessionId: 'ds_1', title: '深度分析', channel: 'web', startedAt: '2026-12-08T12:00:00Z' }],
        pendingFollowups: 0,
      },
    }))
    expect(stDir.state).toBe('running')
    expect(stDir.substate).toBe('director_thinking')

    // 4. 运行中工具映射正确子态（bash -> tool_term / edit_file -> tool_edit / subagent -> tool_agent）
    const stTerm = derivePetStatus(makeBoard({
      tickets: { open: 1, running: 1, needsPerson: 0, endedToday: 0 },
      runningSteps: [{ id: 't1', summary: '执行构建', kind: 'tool', at: '2026-12-08T12:00:00Z', runnerId: 'codex', tool: 'bash' }],
    }))
    expect(stTerm.substate).toBe('tool_term')

    const stAgent = derivePetStatus(makeBoard({
      tickets: { open: 1, running: 1, needsPerson: 0, endedToday: 0 },
      runningSteps: [{ id: 't2', summary: '派发子代理', kind: 'tool', at: '2026-12-08T12:00:00Z', runnerId: 'claude-code', tool: 'subagent' }],
    }))
    expect(stAgent.substate).toBe('tool_agent')

    // 5. diffBoardEvents：失败工单绝不误庆祝，成功工单才庆祝
    const pageCtx = resolvePageContext({ hash: '#/workbench', routeKey: 'workbench' })
    const b0 = makeBoard({ ended: [] })
    const mem0 = createBoardDiffMemory(b0, derivePetStatus(b0))

    const bFail = makeBoard({
      ended: [{ id: 't_fail', title: '失败任务', status: 'ended', outcome: 'failed', updatedAt: '2026-12-08T12:01:00Z', costUsd: 0.1 }],
      tickets: { open: 0, running: 0, needsPerson: 0, endedToday: 3 },
    })
    const failRes = diffBoardEvents(mem0, bFail, derivePetStatus(bFail), pageCtx)
    expect(failRes.diff.celebrate).toBe(false)
    expect(failRes.diff.bubbles[0]?.tone).toBe('error')
    expect(failRes.diff.bubbles[0]?.text).toContain('执行失败')

    const bOk = makeBoard({
      ended: [
        ...bFail.ended,
        { id: 't_ok', title: '成功发布', status: 'ended', outcome: 'completed', updatedAt: '2026-12-08T12:02:00Z', costUsd: 0.2 },
      ],
      tickets: { open: 0, running: 0, needsPerson: 0, endedToday: 4 },
    })
    const okRes = diffBoardEvents(failRes.next, bOk, derivePetStatus(bOk), pageCtx)
    expect(okRes.diff.celebrate).toBe(true)
    expect(okRes.diff.bubbles[0]?.tone).toBe('success')
    expect(okRes.diff.bubbles[0]?.actionLabel).toBe('看结果')
  })

  it('4-Tab 随身工作舱支持原地审批（SA高危/DAG/未入库密钥安全录入/工单回复）、工位改向与系统脉搏重置', async () => {
    const calls: Array<{ url: string; method: string; body?: unknown }> = []
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method || 'GET'
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
      calls.push({ url, method, body })
      return new Response(JSON.stringify({ ok: true, items: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }) as typeof fetch

    const richBoard = makeBoard({
      tickets: { open: 2, running: 1, needsPerson: 1, endedToday: 1 },
      slots: { used: 1, max: 3 },
      host: { load1: 0.85, cpuCount: 4, memUsedPct: 62, diskFreeGb: 42.5 },
      usage: { todayUsd: 1.25, dailyBudgetUsd: 5, budgetEnabled: true, budgetUsedPct: 0.25 },
      open: [
        { id: 't_run', title: '重构接口', status: 'open', needsPerson: false, updatedAt: '2026-12-08T12:00:00Z', costUsd: 0.35, runnerId: 'claude-code' },
        { id: 't_need', title: '等待确认', status: 'open', needsPerson: true, question: '是否允许覆盖配置？', updatedAt: '2026-12-08T12:00:00Z', costUsd: 0.1 },
      ],
      runningSteps: [
        { id: 't_run', summary: '运行单测', kind: 'tool', at: '2026-12-08T12:00:00Z', runnerId: 'claude-code', tool: 'bash' },
      ],
      approvals: {
        total: 4,
        directorActions: [{ id: 'act_1', sessionId: 'ds_1', toolName: 'host_exec', summary: '重启构建服务', expiresAt: '2099-01-01T00:00:00Z' }],
        missionNodes: [{ missionId: 'm_1', missionTitle: '版本发布', nodeKey: 'n_deploy', nodeTitle: '灰度放行', planVersion: 2 }],
        secretRequests: [
          { id: 'sec_ok', ticketId: 't_run', ticketTitle: '重构接口', name: 'GITHUB_TOKEN', why: '推送分支', existsInVault: true },
          { id: 'sec_missing', ticketId: 't_run', ticketTitle: '重构接口', name: 'NEW_API_KEY', why: '未入库密钥', existsInVault: false },
        ],
      },
      modelHealth: { openCircuits: [{ ref: 'p1/gpt-x', lastError: '502' }], halfOpenCount: 0, degradedCount: 1 },
      schedules: {
        enabledCount: 2,
        errorCount: 1,
        nextRun: { id: 'sc_1', name: '每日巡检', nextRunAt: '2026-12-08T18:00:00Z' },
        recentErrors: [{ id: 'sc_err', name: '日志备份', lastSummary: 'disk busy' }],
      },
    })

    const { container } = renderPetWithBoard(richBoard, { hash: '#/workbench/t_run', routeKey: 'workbench' })
    const orb = container.querySelector('.ghosyn-pet__orb') as HTMLButtonElement
    dispatchPointer(orb, 'pointerdown', 100, 100)
    dispatchPointer(window, 'pointerup', 100, 100)

    // 有待审批项，单击默认自动落在「待办」Tab
    expect(screen.getByRole('tab', { name: /待办/ }).getAttribute('aria-selected')).toBe('true')

    // 1. 批准 SA 高危操作
    fireEvent.click(screen.getByRole('button', { name: '批准执行' }))
    await waitFor(() => expect(calls.some(c => c.url === 'api/director/actions/act_1/decide' && (c.body as any)?.decision === 'approve')).toBe(true))

    // 2. 批准 DAG 放行
    fireEvent.click(screen.getByRole('button', { name: '批准放行' }))
    await waitFor(() => expect(calls.some(c => c.url === 'api/missions/m_1/nodes/n_deploy/approve')).toBe(true))

    // 3. 已入库密钥直接授权
    fireEvent.click(screen.getByRole('button', { name: '批准授权' }))
    await waitFor(() => expect(calls.some(c => c.url === 'api/secrets/requests/sec_ok' && (c.body as any)?.decision === 'grant')).toBe(true))

    // 4. 未入库密钥必须先安全录入再授权（先 POST api/secrets，再 POST api/secrets/requests/sec_missing）
    fireEvent.click(screen.getByRole('button', { name: '录入并授权' }))
    const secInput = screen.getByLabelText('输入密钥 NEW_API_KEY') as HTMLInputElement
    expect(secInput.type).toBe('password')
    fireEvent.change(secInput, { target: { value: 'sk-secret-value-123' } })
    fireEvent.click(screen.getByRole('button', { name: '保存并授权' }))
    await waitFor(() => {
      const createIdx = calls.findIndex(c => c.url === 'api/secrets' && (c.body as any)?.name === 'NEW_API_KEY')
      const grantIdx = calls.findIndex(c => c.url === 'api/secrets/requests/sec_missing' && (c.body as any)?.decision === 'grant')
      expect(createIdx).toBeGreaterThanOrEqual(0)
      expect(grantIdx).toBeGreaterThan(createIdx)
    })

    // 5. 阻塞工单原地回复
    const replyInput = screen.getByLabelText('回复工单 等待确认')
    fireEvent.change(replyInput, { target: { value: '同意覆盖' } })
    fireEvent.click(screen.getByRole('button', { name: '发送回复' }))
    await waitFor(() => expect(calls.some(c => c.url === 'api/tickets/t_need/reply' && (c.body as any)?.text === '同意覆盖')).toBe(true))

    // 6. 切到「工位」Tab 发送实时改向（steer）
    fireEvent.click(screen.getByRole('tab', { name: /工位/ }))
    fireEvent.click(screen.getByRole('button', { name: '实时改向' }))
    const steerInput = screen.getByLabelText('给工单 重构接口 发送指令')
    fireEvent.change(steerInput, { target: { value: '优先修复鉴权测试' } })
    fireEvent.click(screen.getByRole('button', { name: '发送指令' }))
    await waitFor(() => expect(calls.some(c => c.url === 'api/workbench/tickets/t_run/steer' && (c.body as any)?.mode === 'steer')).toBe(true))

    // 7. 切到「脉搏」Tab 验证主机指标、一键重置熔断与重跑出错巡检
    fireEvent.click(screen.getByRole('tab', { name: /脉搏/ }))
    expect(container.textContent).toContain('62%')
    expect(container.textContent).toContain('42.5 GB')
    fireEvent.click(screen.getByRole('button', { name: '重置' }))
    await waitFor(() => expect(calls.some(c => c.url === 'api/models/health/reset' && (c.body as any)?.ref === 'p1/gpt-x')).toBe(true))
    fireEvent.click(screen.getByRole('button', { name: '重跑' }))
    await waitFor(() => expect(calls.some(c => c.url === 'api/schedules/sc_err/run')).toBe(true))
  })

  it('随身「问 SA」支持携带页面上下文、Ctrl+Shift+G 直达、拖拽文本喂食与 DOM 避让/贴边栖息', async () => {
    const encoder = new TextEncoder()
    let capturedChatBody: Record<string, any> | null = null

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.startsWith('api/director/sessions')) {
        return new Response(JSON.stringify({ items: [{ id: 'ds_main', userId: 'console', channel: 'web' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url === 'api/director/chat/stream') {
        capturedChatBody = JSON.parse(String(init?.body || '{}'))
        const ssePayload = [
          `data: ${JSON.stringify({ type: 'start', sessionId: 'ds_main' })}\n\n`,
          `data: ${JSON.stringify({ type: 'done', result: { reply: '已收到工作台工单上下文并分析完毕。', session: { id: 'ds_main' } } })}\n\n`,
        ].join('')
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode(ssePayload))
            controller.close()
          },
        })
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })
    }) as typeof fetch

    // 1. 纯函数校验 DOM 禁区避让与贴边停栖检测
    const noGo = [{ left: 1000, top: 650, right: 1280, bottom: 800 }]
    const escaped = findEscapePosition(1180, 720, 1280, 800, false, noGo)
    expect(escaped).not.toBeNull()
    expect(escaped!.y).toBeLessThan(650)
    expect(detectMagneticPerch(10, 1280, false)).toBe('left')
    expect(detectMagneticPerch(1212, 1280, false)).toBe('right')
    expect(detectMagneticPerch(600, 1280, false)).toBe('none')

    // 2. Ctrl+Shift+G 在非输入态直达「问 GY」并透传当前页面聚焦工单上下文
    const { container } = renderPetWithBoard(makeBoard(), { hash: '#/workbench/t_ctx_42', routeKey: 'workbench' })
    fireEvent.keyDown(window, { key: 'G', ctrlKey: true, shiftKey: true })
    await waitFor(() => expect(screen.getByRole('tab', { name: '问 GY' }).getAttribute('aria-selected')).toBe('true'))
    expect(container.textContent).toContain('多引擎工作台 (#ctx_42)')

    const askInput = screen.getByLabelText('向 GY 智能体快问')
    fireEvent.change(askInput, { target: { value: '帮我查这个工单的报错' } })
    fireEvent.click(screen.getByRole('button', { name: '发送' }))

    await waitFor(() => expect(container.textContent).toContain('已收到工作台工单上下文并分析完毕。'))
    expect(capturedChatBody?.context).toEqual({
      focusTicketId: 't_ctx_42',
      pageRoute: 'workbench',
      pageLabel: '多引擎工作台 (#ctx_42)',
    })

    // 3. 拖拽文本直接喂食给小宠物，自动切至「问 GY」并回填输入框
    const orb = container.querySelector('.ghosyn-pet__orb') as HTMLButtonElement
    fireEvent.drop(orb, {
      dataTransfer: {
        types: ['text/plain'],
        getData: () => 'TypeError: Cannot read properties of undefined',
      },
    })
    await waitFor(() => {
      const inp = screen.getByLabelText('向 GY 智能体快问') as HTMLInputElement
      expect(inp.value).toContain('TypeError: Cannot read properties of undefined')
    })
  })
})
