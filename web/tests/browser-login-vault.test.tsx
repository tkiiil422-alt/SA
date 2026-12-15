// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BrowserHandoff } from '../src/components/BrowserHandoff'

const panel = (id = 'web', tick = 1) => <BrowserHandoff key={id} sessionId={id} lastMessage={tick} running={false} />
const login = 'api/browser/login'
const site = 'https://accounts.example.invalid'
const human = { state: 'human', origin: site, runId: 'fixture-run', reason: 'verification', remoteEnabled: true }
const status = { origin: site, saved: false, token: 'proof-fixture', canSave: true, canSubmit: true }
let number = 0

function fixture(info: Record<string, unknown> = status, state: Record<string, unknown> = human) {
  const runId = 'fixture-' + ++number
  const calls: Record<string, unknown>[] = []
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (url !== login) return Response.json({ ...state, runId })
    const body = JSON.parse(String(init?.body))
    calls.push(body)
    if (body.action === 'status') return Response.json(info)
    return Response.json({ ...status, token: 'replaced-fixture', saved: body.action !== 'forget',
      submitted: body.action === 'save_login' || body.action === 'login', human: true })
  })
  vi.stubGlobal('fetch', fetch)
  return { calls, fetch, runId }
}

function typeExample(password = '  demo-only  ') {
  const account = screen.getByLabelText('登录账号') as HTMLInputElement
  const secret = screen.getByLabelText('登录密码') as HTMLInputElement
  fireEvent.change(account, { target: { value: '  sample-person  ' } })
  fireEvent.change(secret, { target: { value: password } })
  return { account, secret }
}

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('登录保险箱 · 人工接管', () => {
  it('只在已确认的普通登录页自动弹一次；关闭后可手动打开，不把登录当成完成', async () => {
    const f = fixture()
    const { rerender } = render(panel())
    await screen.findByRole('dialog')
    expect(screen.getByText(site)).toBeTruthy()
    expect(f.calls).toEqual([{ action: 'status', sessionId: 'web', runId: f.runId }])
    expect((screen.getByText('打开远程画面') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByText('交还助手') as HTMLButtonElement).disabled).toBe(true)
    const { account, secret } = typeExample()
    for (const input of [account, secret]) {
      expect(input.type).toBe('password')
      expect(input.autocomplete).toBe('off')
      expect(input.name).toBe('')
    }
    fireEvent.keyDown(secret, { key: 'Enter' })
    expect(f.calls).toHaveLength(1)
    fireEvent.click(screen.getByText('取消'))
    expect(account.value + secret.value).toBe('')
    expect(screen.queryByRole('dialog')).toBeNull()
    rerender(panel('web', 2))
    await waitFor(() => expect(f.fetch.mock.calls.filter(([url]) => url !== login)).toHaveLength(2))
    expect(f.calls).toHaveLength(1)
    fireEvent.click(screen.getByText('登录保险箱'))
    await screen.findByRole('dialog')
    expect(f.calls.map(c => c.action)).toEqual(['status', 'status'])
    expect((screen.getByLabelText('登录密码') as HTMLInputElement).value).toBe('')
  })

  it('明确保存并登录只发一次；密码保留空格、账号去除空格，不回显、不写缓存', async () => {
    const f = fixture()
    render(panel())
    await screen.findByRole('dialog')
    const { account, secret } = typeExample()
    const save = screen.getByText('保存并登录')
    fireEvent.click(save)
    fireEvent.click(save)
    expect(account.value + secret.value).toBe('')
    await screen.findByText(/已尝试提交/)
    expect(screen.queryByText(/登录成功/)).toBeNull()
    expect(f.calls).toHaveLength(2)
    expect(f.calls[1]).toEqual({ action: 'save_login', sessionId: 'web', runId: f.runId,
      token: 'proof-fixture', username: 'sample-person', password: '  demo-only  ' })
    for (const [url, init] of f.fetch.mock.calls.filter(([url]) => url === login)) {
      expect(url).toBe(login)
      expect(init).toMatchObject({ method: 'POST', mode: 'same-origin', credentials: 'same-origin', redirect: 'error',
        cache: 'no-store', headers: { 'x-sa-request': '1' } })
    }
    expect(document.body.innerHTML + JSON.stringify(localStorage) + JSON.stringify(sessionStorage))
      .not.toMatch(/proof-fixture|sample-person|demo-only/)
    expect((screen.getByText('交还助手') as HTMLButtonElement).disabled).toBe(false)
  })

  it('登录按钮不明确时只保存，拒绝疑似验证码，用户明确同意才写入', async () => {
    const f = fixture({ ...status, canSubmit: false })
    render(panel())
    await screen.findByRole('dialog')
    expect(screen.queryByText('保存并登录')).toBeNull()
    const fields = typeExample('123-456')
    fireEvent.click(screen.getByText('只保存'))
    expect(fields.secret.value + fields.account.value).toBe('')
    expect(f.calls).toHaveLength(1)
    expect(screen.getByRole('alert').textContent).toMatch(/验证码/)
    typeExample()
    fireEvent.click(screen.getByText('只保存'))
    await screen.findByText(/已保存.*未提交/)
    expect(f.calls.map(c => c.action)).toEqual(['status', 'save'])
  })

  it('复用已有记录时不展示原账号，只发一次性凭据引用', async () => {
    const f = fixture({ ...status, saved: true })
    render(panel())
    const reuse = await screen.findByText('使用已保存凭据登录')
    expect(screen.queryByLabelText('登录账号')).toBeNull()
    expect(screen.queryByLabelText('登录密码')).toBeNull()
    fireEvent.click(reuse)
    await screen.findByText(/已尝试提交/)
    expect(f.calls[1]).toEqual({ action: 'login', sessionId: 'web', runId: f.runId, token: 'proof-fixture' })
  })

  it('复杂网页不自动弹，不给登录入口，已有记录必须二次确认才忘记', async () => {
    const f = fixture({ ...status, saved: true, canSave: false, canSubmit: false })
    render(panel())
    await waitFor(() => expect(f.calls).toHaveLength(1))
    expect(screen.queryByRole('dialog')).toBeNull()
    fireEvent.click(screen.getByText('登录保险箱'))
    fireEvent.click(await screen.findByText('忘记凭据'))
    expect(f.calls.map(c => c.action)).toEqual(['status', 'status'])
    expect(screen.queryByText('使用已保存凭据登录')).toBeNull()
    fireEvent.click(screen.getByText('确认忘记'))
    await screen.findByText(/已忘记/)
    expect(f.calls.at(-1)).toEqual({ action: 'forget', sessionId: 'web', runId: f.runId, token: 'proof-fixture' })
  })

  it('操作结果不明时清空、禁止自动重放，不回显服务端报错', async () => {
    const f = fixture()
    render(panel())
    await screen.findByRole('dialog')
    f.fetch.mockResolvedValueOnce(Response.json({ error: 'secret-error' }, { status: 409 }))
    const fields = typeExample()
    fireEvent.click(screen.getByText('保存并登录'))
    await screen.findByText(/不要重复提交/)
    expect(fields.secret.value + fields.account.value).toBe('')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.body.innerHTML).not.toContain('secret-error')
    expect(f.fetch.mock.calls.filter(([url]) => url === login)).toHaveLength(2)
  })

  it.each(['session', 'sa-401', 'pagehide'])('退出清空输入，未提交：%s', async reason => {
    const f = fixture()
    const { rerender } = render(panel())
    await screen.findByRole('dialog')
    const fields = typeExample()
    if (reason === 'session') {
      rerender(panel('another'))
      await screen.findByText('需要你验证')
    } else act(() => window.dispatchEvent(new Event(reason)))
    expect(fields.secret.value + fields.account.value).toBe('')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(f.calls.map(c => c.action)).toEqual(['status'])
  })

  it('不信任带登录路径、查询或账号的来源，禁止显示输入框', async () => {
    const f = fixture({ ...status, origin: 'https://user:fake@accounts.example.invalid/?token=raw' })
    render(panel())
    fireEvent.click(await screen.findByText('登录保险箱'))
    await screen.findByRole('alert')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.body.innerHTML).not.toContain('token=raw')
    expect(f.calls).toHaveLength(1)
  })

  it('站点与本次接管不符时，拒绝显示凭据框', async () => {
    const f = fixture({ ...status, origin: 'https://different.example.invalid' })
    render(panel())
    fireEvent.click(await screen.findByText('登录保险箱'))
    await screen.findByRole('alert')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(f.calls.map(c => c.action)).toEqual(['status'])
  })

  it('浏览器误填后台密码时清空而不发送', async () => {
    const f = fixture()
    render(panel())
    await screen.findByRole('dialog')
    const fields = typeExample()
    vi.stubGlobal('CSS', { supports: () => true, escape: (s: string) => s })
    fields.secret.matches = (selector: string) => selector === ':autofill'
    fireEvent.click(screen.getByText('保存并登录'))
    expect(screen.getByRole('alert').textContent).toMatch(/自动填入/)
    expect(fields.secret.value + fields.account.value).toBe('')
    expect(f.calls.map(c => c.action)).toEqual(['status'])
  })

  it('会话切换时中止未完成的检查，迟到的状态不能显示弹窗', async () => {
    let finish!: (r: Response) => void
    let currentSignal: AbortSignal | null | undefined
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url !== login) return Response.json(url.endsWith('web') ? human : { state: 'idle' })
      currentSignal = init?.signal
      return new Promise<Response>(resolve => { finish = resolve })
    })
    vi.stubGlobal('fetch', fetch)
    const { rerender } = render(panel())
    fireEvent.click(await screen.findByText('登录保险箱'))
    rerender(panel('new'))
    await screen.findByText('打开网站')
    expect(currentSignal?.aborted).toBe(true)
    await act(async () => finish(Response.json(status)))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('登录期间切到后台不重试，也不假定成功', async () => {
    const f = fixture()
    render(panel())
    await screen.findByRole('dialog')
    let finish!: (r: Response) => void
    f.fetch.mockImplementationOnce(async () => new Promise<Response>(resolve => { finish = resolve }))
    typeExample()
    fireEvent.click(screen.getByText('保存并登录'))
    act(() => window.dispatchEvent(new Event('pagehide')))
    await act(async () => finish(Response.json({ ...status, saved: true, human: true, submitted: true })))
    expect(f.fetch.mock.calls.at(-1)?.[1]?.signal?.aborted).toBe(true)
    expect(screen.getByRole('alert').textContent).toMatch(/不要重复提交/)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.queryByText(/已尝试提交/)).toBeNull()
    expect(f.fetch.mock.calls.filter(([url]) => url === login)).toHaveLength(2)
  })

  it('令牌有效期结束后清除未提交的内容，必须重新核对', async () => {
    vi.useFakeTimers()
    const f = fixture()
    render(panel())
    await act(async () => { await vi.advanceTimersByTimeAsync(1) })
    await act(async () => { await vi.advanceTimersByTimeAsync(400) })
    const fields = typeExample()
    await act(async () => { await vi.advanceTimersByTimeAsync(120000) })
    expect(screen.getByRole('alert').textContent).toMatch(/已过期/)
    expect(fields.secret.value + fields.account.value).toBe('')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(f.calls).toHaveLength(1)
  })

  it('助手正在操作时不请求网站保险箱', async () => {
    const f = fixture(status, { ...human, state: 'active' })
    render(panel())
    await screen.findByText('我来接管')
    expect(screen.queryByText('登录保险箱')).toBeNull()
    expect(f.calls).toHaveLength(0)
  })
})
