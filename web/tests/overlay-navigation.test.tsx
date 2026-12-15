// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { markOverlayNavigationPending, pushOverlayBackState } from '../src/platform'

describe('移动端浮层返回栈与路由跳转隔离（overlay-navigation）', () => {
  let testClockMs = Date.parse('2026-12-15T06:00:00.000Z')

  beforeEach(() => {
    testClockMs += 60_000
    vi.useFakeTimers()
    vi.setSystemTime(testClockMs)
    history.replaceState({}, '', '#/director')
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('浮层打开时点击指向新路由的锚点链接触发关闭清理，绝不调用 history.back()', () => {
    const backSpy = vi.spyOn(history, 'back').mockImplementation(() => {})
    const onBack = vi.fn()
    let release = pushOverlayBackState('app-drawer', onBack)

    render(
      <div className="sdrawer">
        <a href="#/devenv" onClick={() => release()}>
          共享环境
        </a>
      </div>,
    )

    fireEvent.click(screen.getByText('共享环境'))
    vi.advanceTimersByTime(200)

    expect(backSpy).not.toHaveBeenCalled()
    expect(onBack).not.toHaveBeenCalled()
  })

  it('调用 markOverlayNavigationPending() 并变更 location.hash 后关闭浮层，不会调用 history.back()', () => {
    const backSpy = vi.spyOn(history, 'back').mockImplementation(() => {})
    const onBack = vi.fn()
    const release = pushOverlayBackState('app-cmd', onBack)

    markOverlayNavigationPending()
    location.hash = '#/settings'
    release()
    vi.advanceTimersByTime(200)

    expect(backSpy).not.toHaveBeenCalled()
    expect(onBack).not.toHaveBeenCalled()
  })

  it('仅关闭浮层而未发生任何导航时，50ms 后在 token 与 href 匹配时正常调用一次 history.back()', () => {
    const backSpy = vi.spyOn(history, 'back').mockImplementation(() => {
      history.replaceState({}, '', '#/director')
      window.dispatchEvent(new PopStateEvent('popstate', { state: {} }))
    })
    const onBack = vi.fn()
    const release = pushOverlayBackState('app-drawer', onBack)

    // 确认压栈后存在当前 token 且 URL 未改变
    expect((history.state as { __ghosynOverlay?: string; __ghosynOverlayToken?: number }).__ghosynOverlay).toBe('app-drawer')
    expect(typeof (history.state as { __ghosynOverlayToken?: number }).__ghosynOverlayToken).toBe('number')

    release()
    // 50ms 前尚未执行，给真实浏览器的异步导航留出防误回退窗口
    expect(backSpy).not.toHaveBeenCalled()

    vi.advanceTimersByTime(50)
    expect(backSpy).toHaveBeenCalledTimes(1)
    expect(onBack).not.toHaveBeenCalled()
  })

  it('按下物理返回键触发 popstate 时，正常回调 onBack() 关闭浮层且不再额外调用 history.back()', () => {
    const backSpy = vi.spyOn(history, 'back').mockImplementation(() => {})
    const onBack = vi.fn()
    const release = pushOverlayBackState('pet-deck-sheet', onBack)

    // 模拟浏览器硬件返回键弹出当前浮层历史条目
    history.replaceState({}, '', '#/director')
    window.dispatchEvent(new PopStateEvent('popstate', { state: {} }))

    expect(onBack).toHaveBeenCalledTimes(1)

    // React 随后卸载清理也不应二次调用 history.back()
    release()
    vi.advanceTimersByTime(200)
    expect(backSpy).not.toHaveBeenCalled()
  })
})
