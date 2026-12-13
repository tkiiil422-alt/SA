// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { DEFAULT_LAYOUT, WorkbenchLayout, fitWorkbenchLayout, parseWorkbenchLayout, type InspectorPanel } from '../src/components/WorkbenchLayout'

const prefsKey = 'ghosyn:workbench:layout:v1'
const node = (tab: InspectorPanel) => <WorkbenchLayout tab={tab}
  fleet={<div>项目会话</div>}
  stream={<input aria-label="对话草稿" />}
  inspector={<div>检查器内容</div>}
/>

afterEach(() => { cleanup(); localStorage.clear() })

describe('工作台布局', () => {
  it('拒绝坏配置，限幅时保留桌面主区与用户偏好', () => {
    expect(parseWorkbenchLayout('{')).toEqual(DEFAULT_LAYOUT)
    const prefs = parseWorkbenchLayout('{"dock":"unknown","fleet":5000,"panels":{"terminal":{"height":-5}}}')
    expect(prefs.dock).toBe('right')
    expect(prefs.fleet).toBe(540)
    expect(prefs.panels.terminal.height).toBe(135)
    const small = fitWorkbenchLayout(prefs, 780, 420, true, 'diff')
    expect(small.fleet + small.panelWidth + 20).toBeLessThanOrEqual(780 - 270)
    expect(fitWorkbenchLayout(prefs, 1600, 800, true, 'diff').fleet).toBe(540)
    expect(fitWorkbenchLayout(prefs, 1600, 800, false, 'diff').fleet).toBe(540)
  })

  it('用键盘调宽并独立记住终端与预览，重新打开仍还原', () => {
    const { rerender, unmount } = render(node('terminal'))
    const size = () => Number(screen.getByRole('separator', { name: '调整检查器宽度' }).getAttribute('aria-valuenow'))
    expect(size()).toBe(360)
    fireEvent.keyDown(screen.getByRole('separator', { name: '调整检查器宽度' }), { key: 'ArrowLeft', shiftKey: true })
    expect(size()).toBe(400)
    rerender(node('preview'))
    expect(size()).toBe(430)
    rerender(node('terminal'))
    expect(size()).toBe(400)
    unmount()
    render(node('terminal'))
    expect(size()).toBe(400)
  })

  it('停靠到底部可调高度，保留对话节点与输入并支持恢复默认', () => {
    const { container } = render(node('terminal'))
    const draft = screen.getByRole('textbox', { name: '对话草稿' })
    fireEvent.change(draft, { target: { value: '未发送的草稿' } })
    fireEvent.change(screen.getByRole('combobox', { name: '工作台布局' }), { target: { value: 'bottom' } })
    expect(container.querySelector('[data-dock="bottom"]')).not.toBeNull()
    const separator = screen.getByRole('separator', { name: '调整检查器高度' })
    expect(separator.getAttribute('aria-orientation')).toBe('horizontal')
    fireEvent.keyDown(separator, { key: 'ArrowUp' })
    expect(separator.getAttribute('aria-valuenow')).toBe('256')
    expect(screen.getByRole('textbox', { name: '对话草稿' })).toBe(draft)
    expect((draft as HTMLInputElement).value).toBe('未发送的草稿')
    fireEvent.click(screen.getByText('布局管理'))
    fireEvent.click(screen.getByRole('button', { name: '恢复默认' }))
    expect(within(container).getByRole('separator', { name: '调整检查器宽度' }).getAttribute('aria-valuenow')).toBe('360')
  })
  it('专注会话和检查器不卸载队列、草稿或面板，退出恢复原尺寸', () => {
    const { container } = render(node('terminal'))
    const field = screen.getByRole('textbox', { name: '对话草稿' })
    fireEvent.change(field, { target: { value: '继续写这段，不发送' } })
    const size = screen.getByRole('separator', { name: '调整会话列表宽度' })
    fireEvent.keyDown(size, { key: 'ArrowRight' })
    const selector = screen.getByRole('combobox', { name: '显示面板' })
    fireEvent.change(selector, { target: { value: 'inspector' } })
    expect(container.querySelector('[data-focus-view="inspector"]')).not.toBeNull()
    expect(screen.queryByRole('textbox', { name: '对话草稿' })).toBeNull()
    expect(container.querySelector('input')).toBe(field)
    fireEvent.change(selector, { target: { value: 'chat' } })
    expect(screen.getByRole('textbox', { name: '对话草稿' })).toBe(field)
    expect((field as HTMLInputElement).value).toBe('继续写这段，不发送')
    fireEvent.keyDown(selector, { key: 'Escape' })
    expect(container.querySelector('[data-focus-view="all"]')).not.toBeNull()
    expect(size.getAttribute('aria-valuenow')).toBe('281')
  })

  it('常用布局在复位与重新打开后仍能恢复', () => {
    const { unmount } = render(node('preview'))
    fireEvent.change(screen.getByRole('combobox', { name: '工作台布局' }), { target: { value: 'left' } })
    fireEvent.click(screen.getByText('布局管理'))
    fireEvent.click(screen.getByRole('button', { name: '保存为常用布局' }))
    fireEvent.click(screen.getByText('布局管理'))
    fireEvent.click(screen.getByRole('button', { name: '恢复默认' }))
    unmount()
    render(node('preview'))
    fireEvent.click(screen.getByText('布局管理'))
    fireEvent.click(screen.getByRole('button', { name: '恢复常用布局' }))
    expect((screen.getByRole('combobox', { name: '工作台布局' }) as HTMLSelectElement).value).toBe('left')
  })

})
