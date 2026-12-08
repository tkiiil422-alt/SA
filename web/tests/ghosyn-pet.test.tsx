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
  getRoamProfile,
  pickNextWanderTarget,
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

  it('品牌资源（index.html / manifest.json / favicon.svg / icons）升级为 Ghosyn 且保留 SA助手、无“总控”', () => {
    const webRoot = resolve(__dirname, '..')
    const indexHtml = readFileSync(resolve(webRoot, 'index.html'), 'utf8')
    const manifestRaw = readFileSync(resolve(webRoot, 'public/manifest.json'), 'utf8')
    const manifest = JSON.parse(manifestRaw) as { name: string; short_name: string; description: string }
    const faviconSvg = readFileSync(resolve(webRoot, 'public/favicon.svg'), 'utf8')

    expect(indexHtml).toContain('Ghosyn')
    expect(indexHtml).toContain('SA助手')
    expect(indexHtml).not.toContain('总控')

    expect(manifest.name).toContain('Ghosyn')
    expect(manifest.short_name).toBe('Ghosyn')
    expect(manifest.description).toContain('SA助手')
    expect(manifestRaw).not.toContain('总控')

    expect(faviconSvg).toContain('<svg')
    expect(faviconSvg).toContain('viewBox="0 0 32 32"')

    const { container } = render(
      <div>
        <GhosynMark size={28} />
        <GhosynLogo size={36} heading subtitle="多引擎 AI 工程与 SA助手指挥台" />
        <Logo size={24} />
      </div>,
    )
    expect(container.querySelectorAll('svg.ghosyn-mark')).toHaveLength(3)
    expect(screen.getByRole('heading', { name: 'Ghosyn' })).toBeTruthy()
    expect(container.textContent).toContain('SA助手')
  })

  it('AppShell 呈现 Ghosyn 品牌标、后缀标题 — Ghosyn 并挂载 GhosynPet，同时兼容 SA助手文案', async () => {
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
    expect(document.title).toBe('SA助手 — Ghosyn')
    expect(container.querySelector('[data-testid="ghosyn-pet"]')).not.toBeNull()
    expect(container.textContent).toContain('SA助手')
    expect(container.textContent).not.toContain('总控')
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

    dispatchPointer(orb, 'pointerdown', 120, 300)
    dispatchPointer(window, 'pointerup', 120, 300)
    const pop120 = container.querySelector('.ghosyn-pet__popover') as HTMLElement
    expect(pop120).not.toBeNull()
    const pop120Left = 120 + Number.parseFloat(pop120.style.left)
    const pop120Width = Number.parseFloat(pop120.style.width)
    expect(pop120Left).toBeGreaterThanOrEqual(12)
    expect(pop120Left + pop120Width).toBeLessThanOrEqual(375 - 12)

    // 再从 x = 120 拖到 x = 200（dx = +80），收起后再点击展开浮卡
    dispatchPointer(orb, 'pointerdown', 120, 300)
    dispatchPointer(window, 'pointermove', 200, 300)
    dispatchPointer(window, 'pointerup', 200, 300)
    expect(pet.style.transform).toContain('translate3d(200px,')

    dispatchPointer(orb, 'pointerdown', 200, 300)
    dispatchPointer(window, 'pointerup', 200, 300)
    const pop200 = container.querySelector('.ghosyn-pet__popover') as HTMLElement
    expect(pop200).not.toBeNull()
    const pop200Left = 200 + Number.parseFloat(pop200.style.left)
    const pop200Width = Number.parseFloat(pop200.style.width)
    expect(pop200Left).toBeGreaterThanOrEqual(12)
    expect(pop200Left + pop200Width).toBeLessThanOrEqual(375 - 12)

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
})
