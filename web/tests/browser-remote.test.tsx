// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BrowserHandoff } from '../src/components/BrowserHandoff'

const panel = (id = 'mobile') => <BrowserHandoff key={id} sessionId={id} lastMessage={1} running={false} />
const target = { state: 'human', runId: 'run1', remoteEnabled: true, headless: true, reason: 'verification' }
let image = 0
const create = vi.fn(() => 'blob:test-' + ++image)
const revoke = vi.fn()
beforeEach(() => {
  image = 0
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
})
