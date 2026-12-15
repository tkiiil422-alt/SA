// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { rfbInstances, MockRFB } = vi.hoisted(() => {
  const rfbInstances: any[] = []
  class MockRFB extends EventTarget {
    viewOnly = false
    focusOnClick = true
    clipViewport = false
    dragViewport = false
    scaleViewport = false
    resizeSession = false
    showDotCursor = false
    background = ''
    qualityLevel = 6
    compressionLevel = 2
    disconnect = vi.fn()
    focus = vi.fn()
    blur = vi.fn()
    sendKey = vi.fn()
    sendCtrlAltDel = vi.fn()
    clipboardPasteFrom = vi.fn()
    constructor(public target: HTMLElement, public url: string, public options?: unknown) {
      super()
      rfbInstances.push(this)
    }
  }
  return { rfbInstances, MockRFB }
})

vi.mock('@novnc/novnc', () => ({ default: MockRFB }))

import { BrowserHandoff } from '../src/components/BrowserHandoff'

const panel = (id = 'mobile') => <BrowserHandoff key={id} sessionId={id} lastMessage={1} running={false} />
const target = { state: 'human', runId: 'run1', remoteEnabled: true, headless: true, reason: 'verification' }
let image = 0
const create = vi.fn(() => 'blob:test-' + ++image)
const revoke = vi.fn()
beforeEach(() => {
  image = 0
  rfbInstances.length = 0
  Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: create })
  Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revoke })
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
  Reflect.deleteProperty(URL, 'createObjectURL')
  Reflect.deleteProperty(URL, 'revokeObjectURL')
})

function fixture(state: Record<string, unknown> = target) {
  const commands: { action: string; [key: string]: unknown }[] = []
  const frame = (action: string) => Response.json({
    frameId: 'id-' + commands.length, ...(action === 'start' ? { token: 'owner-secret' } : {}),
    width: 800, height: 600, origin: 'https://fixture.example.invalid', canType: true, image: 'dGVzdA==',
    stale: action === 'scroll',
  })
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === 'api/browser/remote') {
      const body = JSON.parse(String(init?.body))
      commands.push(body)
      return frame(body.action)
    }
    return Response.json(state)
  })
  vi.stubGlobal('fetch', fetch)
  return { commands, fetch }
}

describe('手机人工接管', () => {
  it('仅在启用且人工接管时显示；无头主机也不会自动发画面', async () => {
    const f = fixture({ ...target, state: 'active' })
    const { rerender } = render(panel())
    await screen.findByText('助手可操作')
    expect(screen.queryByText('打开远程画面')).toBeNull()
    f.fetch.mockResolvedValueOnce(Response.json(target))
    rerender(panel('new'))
    await screen.findByText(/请在网页中接管/)
    expect(screen.getByText('打开远程画面')).toBeTruthy()
    expect(f.commands).toEqual([])
  })

  it('映射缩放后的点按坐标，按帧串行，输入即清，过期操作不重放，结束后才能交还', async () => {
    const f = fixture()
    render(panel())
    fireEvent.click(await screen.findByText('打开远程画面'))
    const img = await screen.findByAltText('当前网页画面，点按可操作') as HTMLImageElement
    expect((screen.getByText('交还助手') as HTMLButtonElement).disabled).toBe(true)
    expect(f.fetch.mock.calls[1][1]).toMatchObject({ credentials: 'same-origin', mode: 'same-origin',
      cache: 'no-store', redirect: 'error', headers: { 'x-sa-request': '1' } })
    const ready = async (n: number) => {
      await waitFor(() => expect(img.getAttribute('src')).toBe('blob:test-' + n))
      fireEvent.load(img)
    }
    await ready(1)
    img.getBoundingClientRect = () => ({ width: 320, height: 240, left: 20, top: 80 }) as DOMRect
    fireEvent.pointerDown(img)
    fireEvent.click(img, { clientX: 180, clientY: 200 })
    await ready(2)
    expect(f.commands[1]).toEqual({ action: 'tap', x: 400, y: 300, sessionId: 'mobile',
      runId: 'run1', token: 'owner-secret', frameId: 'id-1' })
    const field = screen.getByLabelText('网页输入内容') as HTMLInputElement
    expect(field.type).toBe('password')
    fireEvent.change(field, { target: { value: '临时样例' } })
    fireEvent.click(screen.getByText('填入网页'))
    expect(field.value).toBe('')
    await ready(3)
    expect(f.commands[2]).toMatchObject({ action: 'type', text: '临时样例', frameId: 'id-2' })
    expect(document.body.innerHTML).not.toMatch(/owner-secret|临时样例|dGVzdA==/)
    fireEvent.click(screen.getByText('向下滚'))
    await ready(4)
    expect(screen.getByText(/本次操作没有执行/)).toBeTruthy()
    expect(f.commands.filter(c => c.action === 'scroll')).toHaveLength(1)
    fireEvent.click(screen.getByText('结束遥控'))
    expect(f.commands.at(-1)?.action).toBe('end')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(revoke).toHaveBeenCalledWith('blob:test-4')
    expect((screen.getByText('交还助手') as HTMLButtonElement).disabled).toBe(false)
  })

  it.each(['pagehide', 'sa-401', 'session'])('退出时注销临时查看并清除图像：%s', async reason => {
    const f = fixture()
    const { rerender } = render(panel())
    fireEvent.click(await screen.findByText('打开远程画面'))
    await screen.findByRole('img')
    if (reason === 'session') {
      rerender(panel('another'))
      await screen.findByText('需要你验证')
    } else {
      act(() => window.dispatchEvent(new Event(reason)))
    }
    expect(f.commands.map(c => c.action)).toEqual(['start', 'end'])
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(revoke).toHaveBeenCalledWith('blob:test-1')
  })

  it('操作结果未知时关闭画面，警告勿重复，不显示服务端原始消息', async () => {
    const f = fixture()
    render(panel())
    fireEvent.click(await screen.findByText('打开远程画面'))
    fireEvent.load(await screen.findByRole('img'))
    f.fetch.mockResolvedValueOnce(Response.json({ error: 'not-for-screen' }, { status: 409 }))
    fireEvent.click(screen.getByText('退格'))
    await screen.findByText(/操作结果未知/)
    expect(screen.queryByText(/not-for-screen/)).toBeNull()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('changed 为 true 但 focusChanged 为 false 时不误清空待填输入框；focusChanged 为 true 时才清空', async () => {
    vi.useFakeTimers()
    try {
      const commands: { action: string }[] = []
      let nextFocusChanged = false
      const fetch = vi.fn(async (url: string, init?: RequestInit) => {
        if (url === 'api/browser/remote') {
          const body = JSON.parse(String(init?.body))
          commands.push(body)
          return Response.json({
            frameId: 'id-' + commands.length,
            ...(body.action === 'start' ? { token: 'owner-secret' } : {}),
            width: 800,
            height: 600,
            origin: 'https://fixture.example.invalid',
            canType: true,
            changed: true,
            focusChanged: nextFocusChanged,
            image: 'dGVzdA==',
          })
        }
        return Response.json(target)
      })
      vi.stubGlobal('fetch', fetch)
      render(panel())
      await act(async () => { await Promise.resolve() })
      fireEvent.click(screen.getByText('打开远程画面'))
      await act(async () => { await Promise.resolve() })
      const img = screen.getByAltText('当前网页画面，点按可操作') as HTMLImageElement
      fireEvent.load(img)

      const field = screen.getByLabelText('网页输入内容') as HTMLInputElement
      fireEvent.change(field, { target: { value: '保留测试文本' } })

      await act(async () => { await vi.advanceTimersByTimeAsync(2600) })
      expect(commands.filter(c => c.action === 'frame')).toHaveLength(1)
      expect(field.value).toBe('保留测试文本')

      nextFocusChanged = true
      fireEvent.load(img)
      await act(async () => { await vi.advanceTimersByTimeAsync(2600) })
      expect(commands.filter(c => c.action === 'frame')).toHaveLength(2)
      expect(field.value).toBe('')
    } finally {
      vi.useRealTimers()
    }
  })

  it('地址栏输入裸域名自动补全 https:// 并发起 navigate goto 请求', async () => {
    const f = fixture()
    render(panel())
    fireEvent.click(await screen.findByText('打开远程画面'))
    const img = await screen.findByAltText('当前网页画面，点按可操作') as HTMLImageElement
    await waitFor(() => expect(img.getAttribute('src')).toBe('blob:test-1'))
    fireEvent.load(img)

    const navInput = screen.getByLabelText('跳转网页地址') as HTMLInputElement
    fireEvent.change(navInput, { target: { value: 'baidu.com' } })
    fireEvent.click(screen.getByText('前往'))
    await waitFor(() => expect(img.getAttribute('src')).toBe('blob:test-2'))

    expect(f.commands.at(-1)).toEqual({
      action: 'navigate',
      command: 'goto',
      url: 'https://baidu.com/',
      sessionId: 'mobile',
      runId: 'run1',
      token: 'owner-secret',
      frameId: 'id-1',
    })
  })

  it('vncEnabled 为 true 但实时通道初始化失败时，自动降级为 HTTP 兼容截屏模式', async () => {
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === 'api/browser/vnc') {
        return Response.json({ message: 'VNC 暂不可用' }, { status: 503 })
      }
      if (url === 'api/browser/remote') {
        const body = JSON.parse(String(init?.body))
        return Response.json({
          frameId: 'fallback-1',
          ...(body.action === 'start' ? { token: 'fallback-secret' } : {}),
          width: 1280,
          height: 800,
          origin: 'https://fixture.example.invalid',
          canType: false,
          image: 'dGVzdA==',
        })
      }
      return Response.json({ ...target, vncEnabled: true, remoteEnabled: true })
    })
    vi.stubGlobal('fetch', fetch)

    render(panel())
    fireEvent.click(await screen.findByText('打开远程画面'))
    const img = await screen.findByAltText('当前网页画面，点按可操作') as HTMLImageElement
    expect(img.getAttribute('src')).toBe('blob:test-1')
    expect(screen.getByText(/自动切换兼容模式/)).toBeTruthy()
  })

  it('手机端 VNC 全屏模式支持触控光标、适应/拖屏/放大点按切换、IME 防误触及折叠快捷抽屉', async () => {
    vi.stubGlobal('matchMedia', vi.fn((query: string) => ({
      matches: query.includes('max-width: 720px') || query.includes('pointer: coarse'),
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(() => false),
    })))

    const vncCalls: Record<string, unknown>[] = []
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === 'api/browser/vnc') {
        const body = JSON.parse(String(init?.body))
        vncCalls.push(body)
        if (body.action === 'ticket') {
          return Response.json({
            ok: true,
            wsPath: '/api/browser/vnc/ws?ticket=t-mobile',
            origin: 'https://fixture.example.invalid',
            pathname: '/login',
            title: '手机登录页',
            tabs: [{ index: 0, title: '手机登录页', origin: 'https://fixture.example.invalid', active: true }],
          })
        }
        return Response.json({
          origin: 'https://fixture.example.invalid',
          pathname: '/login',
          title: '手机登录页',
          tabs: [{ index: 0, title: '手机登录页', origin: 'https://fixture.example.invalid', active: true }],
        })
      }
      return Response.json({ ...target, vncEnabled: true, remoteEnabled: true })
    })
    vi.stubGlobal('fetch', fetch)

    render(panel('m-vnc'))
    fireEvent.click(await screen.findByText('打开远程画面'))

    await waitFor(() => expect(rfbInstances).toHaveLength(1))
    const rfb = rfbInstances[0]!
    expect(rfb.showDotCursor).toBe(true)
    expect(rfb.scaleViewport).toBe(true)
    expect(rfb.clipViewport).toBe(false)
    expect(rfb.dragViewport).toBe(false)

    act(() => { rfb.dispatchEvent(new Event('connect')) })

    const dlg = screen.getByRole('dialog')
    expect(dlg.getAttribute('data-mobile')).toBe('1')

    // 切换画面模式：适应 -> 拖屏 -> 放大点按 -> 适应
    fireEvent.click(screen.getByText('适应'))
    expect(rfb.scaleViewport).toBe(false)
    expect(rfb.clipViewport).toBe(true)
    expect(rfb.dragViewport).toBe(true)
    expect(screen.getByText('拖屏')).toBeTruthy()

    fireEvent.click(screen.getByText('拖屏'))
    expect(rfb.scaleViewport).toBe(false)
    expect(rfb.clipViewport).toBe(true)
    expect(rfb.dragViewport).toBe(false)
    expect(screen.getByText('放大点按')).toBeTruthy()

    // 打开按键与滚屏抽屉并触发向下滚 + 回车
    fireEvent.click(screen.getByText('按键'))
    await waitFor(() => expect((screen.getByText('向下滚') as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(screen.getByText('向下滚'))
    await waitFor(() => expect(vncCalls.some(c => c.action === 'scroll' && c.deltaY === 350)).toBe(true))
    fireEvent.click(screen.getByText('回车'))
    await waitFor(() => expect(vncCalls.some(c => c.action === 'key' && c.key === 'Enter')).toBe(true))

    // 打开输入抽屉：IME 选词回车不误触发提交，正常点填入网页发送并在完成后收起抽屉
    fireEvent.click(screen.getByText('输入'))
    const textInput = screen.getByLabelText('网页输入内容') as HTMLInputElement
    fireEvent.change(textInput, { target: { value: '中文验证' } })
    fireEvent.keyDown(textInput, { key: 'Enter', isComposing: true })
    expect(vncCalls.filter(c => c.action === 'type')).toHaveLength(0)

    fireEvent.click(screen.getByText('填入网页'))
    await waitFor(() => expect(vncCalls.some(c => c.action === 'type' && c.text === '中文验证')).toBe(true))
    expect(screen.queryByLabelText('网页输入内容')).toBeNull()

    // 网址抽屉输入裸域并跳转
    fireEvent.click(screen.getByText('网址'))
    const urlInput = screen.getByLabelText('跳转网页地址') as HTMLInputElement
    fireEvent.change(urlInput, { target: { value: 'm.example.com' } })
    fireEvent.click(screen.getByText('前往'))
    await waitFor(() => expect(vncCalls.some(c => c.action === 'navigate' && c.url === 'https://m.example.com/')).toBe(true))
  })
})
