// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BrowserHandoff } from '../src/components/BrowserHandoff'

const panel = (id = 'session-a', running = false) =>
  <BrowserHandoff key={id} sessionId={id} lastMessage={1} running={running} />
const site = 'https://portal.example'
const active = { state: 'active', origin: site, runId: 'a1' }

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('个人浏览器控制', () => {
  it('关闭或未接入时不占用对话空间，也不持续轮询', async () => {
    vi.useFakeTimers()
    const fetch = vi.fn(async () => Response.json({ state: 'disabled' }))
    vi.stubGlobal('fetch', fetch)
    const { container, rerender } = render(panel())
    await act(async () => { await vi.advanceTimersByTimeAsync(10000) })
    rerender(panel('session-a', true))
    await act(async () => { await vi.advanceTimersByTimeAsync(10000) })
    expect(container.childElementCount).toBe(0)
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('只在用户提交合法地址时打开，携带会话与现有请求标识，不通过聊天发送地址', async () => {
    const fetch = vi.fn(async (_url: string, init?: RequestInit) =>
      Response.json(init?.method === 'POST' ? active : { state: 'idle' }))
    vi.stubGlobal('fetch', fetch)
    render(panel())
    fireEvent.click(await screen.findByText('打开网站'))
    const input = screen.getByLabelText('网站地址')
    for (const value of [site + '/a?code=abc', 'http://x.example', 'https://user:pass@x.example', site + '#private']) {
      fireEvent.change(input, { target: { value } })
      fireEvent.click(screen.getByText('打开'))
      expect(screen.getByRole('alert')).toBeTruthy()
    }
    expect(fetch).toHaveBeenCalledTimes(1)
    fireEvent.change(input, { target: { value: site + '/invoices' } })
    fireEvent.click(screen.getByText('打开'))
    await screen.findByText('助手可操作')
    expect(fetch.mock.calls[1][0]).toBe('api/browser/control')
    const init = fetch.mock.calls[1][1]!
    expect(new Headers(init.headers).get('x-sa-request')).toBe('1')
    expect(JSON.parse(String(init.body))).toEqual({ sessionId: 'session-a', url: site + '/invoices', action: 'open' })
    expect(screen.queryByLabelText('网站地址')).toBeNull()
  })

  it('保留唯一受支持的登录选择器，拒绝附加参数及片段', async () => {
    const fetch = vi.fn(async (_url: string, init?: RequestInit) =>
      Response.json(init?.method === 'POST' ? { ...active, state: 'human', reason: 'verification' } : { state: 'idle' }))
    vi.stubGlobal('fetch', fetch)
    render(panel())
    fireEvent.click(await screen.findByText('打开网站'))
    const input = screen.getByLabelText('网站地址')
    const url = site + '/client.php?p=login'
    for (const value of [url + '&token=example', url + '#', url + '?', url + '#extra']) {
      fireEvent.change(input, { target: { value } })
      fireEvent.click(screen.getByText('打开'))
      expect(screen.getByRole('alert')).toBeTruthy()
    }
    expect(fetch).toHaveBeenCalledTimes(1)
    fireEvent.change(input, { target: { value: url } })
    fireEvent.click(screen.getByText('打开'))
    await screen.findByText('需要你验证')
    expect(JSON.parse(String(fetch.mock.calls[1]![1]!.body))).toEqual({ sessionId: 'session-a', url, action: 'open' })
  })

  it('切换对话时取消请求，过期控制响应不能覆盖其他对话', async () => {
    let finish!: (res: Response) => void
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') return new Promise<Response>(resolve => { finish = resolve })
      return Response.json(url.endsWith('session-a') ? active : { state: 'busy', origin: site, runId: 'a1' })
    })
    vi.stubGlobal('fetch', fetch)
    const { rerender } = render(panel())
    const take = await screen.findByText('我来接管')
    fireEvent.click(take)
    fireEvent.click(take)
    expect(fetch).toHaveBeenCalledTimes(2)
    rerender(panel('session-b'))
    await screen.findByText(/其他会话使用/)
    expect(fetch.mock.calls[1][1]?.signal?.aborted).toBe(true)
    await act(async () => finish(Response.json({ ...active, state: 'human' })))
    expect(screen.queryByText('交还助手')).toBeNull()
    expect(screen.queryByText('停止浏览器')).toBeNull()
    expect(screen.queryByText('portal.example')).toBeNull()
  })

  it('交还结果未知时不会重放，刷新后才能继续；不显示服务端原始错误', async () => {
    const fetch = vi.fn(async (_url: string, init?: RequestInit) => init?.method === 'POST'
      ? Response.json({ message: 'secret-invalid' }, { status: 409 })
      : Response.json({ ...active, state: 'human', reason: 'verification' }))
    vi.stubGlobal('fetch', fetch)
    render(panel())
    fireEvent.click(await screen.findByText('交还助手'))
    await screen.findByText(/状态已变化/)
    expect(screen.queryByText(/secret-invalid/)).toBeNull()
    expect(screen.queryByText('交还助手')).toBeNull()
    fireEvent.click(screen.getByText('刷新浏览器状态'))
    await screen.findByText('交还助手')
    expect(fetch.mock.calls.filter(c => c[1]?.method === 'POST')).toHaveLength(1)
  })

  it('验证仍在时明确提示，并在交还成功后提醒用户继续', async () => {
    const human = { ...active, state: 'human', reason: 'verification' }
    const responses = [human, human, active]
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(responses.shift())))
    render(panel())
    fireEvent.click(await screen.findByText('交还助手'))
    await screen.findByText(/页面仍需验证/)
    fireEvent.click(screen.getByText('交还助手'))
    await screen.findByText(/已交还。请在对话里告诉助手继续/)
    expect(screen.queryByText(/页面仍需验证/)).toBeNull()
  })

  it('仅限登录网页会话，跨域或令牌客户端不请求浏览器接口', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    window.__GHOSYN_PLATFORM__ = { authToken: 'mock-token' }
    try {
      const { container } = render(panel())
      expect(container.childElementCount).toBe(0)
      expect(fetch).not.toHaveBeenCalled()
    } finally {
      delete window.__GHOSYN_PLATFORM__
    }
  })

  it('后台启动后可转人工并停止；空闲和已关闭时停止轮询', async () => {
    vi.useFakeTimers()
    const states = [{ state: 'idle' }, { ...active, state: 'starting' }, { ...active, state: 'human', reason: 'verification' }, { state: 'closed' }]
    const fetch = vi.fn(async () => Response.json(states.shift() ?? { state: 'closed' }))
    vi.stubGlobal('fetch', fetch)
    const { rerender } = render(panel())
    await act(async () => { await vi.advanceTimersByTimeAsync(12000) })
    expect(fetch).toHaveBeenCalledTimes(1)
    rerender(panel('session-a', true))
    await act(async () => { await vi.advanceTimersByTimeAsync(1) })
    expect(screen.getByText('浏览器启动中')).toBeTruthy()
    await act(async () => { await vi.advanceTimersByTimeAsync(3000) })
    expect(screen.getByText('需要你验证')).toBeTruthy()
    rerender(panel())
    await act(async () => { await vi.advanceTimersByTimeAsync(100) })
    expect(screen.getByText('浏览器已关闭')).toBeTruthy()
    await act(async () => { await vi.advanceTimersByTimeAsync(15000) })
    expect(fetch).toHaveBeenCalledTimes(4)
  })

  it('后端开启 allowHttp 时允许在输入框中打开公网 HTTP 网址并正常展示域名', async () => {
    const httpSite = 'http://legacy.example'
    const fetch = vi.fn(async (_url: string, init?: RequestInit) =>
      Response.json(init?.method === 'POST'
        ? { state: 'active', origin: httpSite, runId: 'h1', allowHttp: true }
        : { state: 'idle', allowHttp: true }))
    vi.stubGlobal('fetch', fetch)
    render(panel())
    fireEvent.click(await screen.findByText('打开网站'))
    const input = screen.getByLabelText('网站地址')
    fireEvent.change(input, { target: { value: httpSite + '/docs' } })
    fireEvent.click(screen.getByText('打开'))
    await screen.findByText('legacy.example')
    expect(JSON.parse(String(fetch.mock.calls[1]![1]!.body))).toEqual({
      sessionId: 'session-a',
      url: httpSite + '/docs',
      action: 'open',
    })
  })
})
