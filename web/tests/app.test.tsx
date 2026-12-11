// @vitest-environment jsdom
/**
 * 控制台全站交互与 R3 盲区回归测试：
 * - 当存在 `SA_UI_INFO` 环境变量时，在 jsdom 中对接真实后台运行全页 E2E；
 * - 独立运行 `pnpm --dir web exec vitest run` 时，全面验证 SA助手品牌/导航路由、Projects `.zip` accept、
 *   `api.ts` `patch()` 与分场景超时、`useLiveSource` / `useSteps` 401 SSE 防重连死循环及 `TerminalPage` 体验。
 */
import React from 'react'
import { readFileSync } from 'node:fs'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { get, HttpError, patch, post } from '../src/api'
import { NAV_ITEMS } from '../src/nav'
import { Projects } from '../src/pages'
import { TerminalPage } from '../src/terminal'
import { AppShell } from '../src/components/AppShell'
import { useLiveSource } from '../src/useLive'
import { useSteps } from '../src/useSteps'

const SA_UI_INFO = process.env.SA_UI_INFO
const hasDaemon = Boolean(SA_UI_INFO)

describe.skipIf(!hasDaemon)('new console in a browser DOM against a real daemon', () => {
  let cookie = ''
  const calls: string[] = []
  let info: { url: string; password: string }

  beforeAll(async () => {
    info = JSON.parse(readFileSync(SA_UI_INFO!, 'utf8')) as { url: string; password: string }
    const nodeFetch = globalThis.fetch
    globalThis.fetch = (async (input: any, init: any = {}) => {
      const u = new URL(String(input), info.url + '/')
      calls.push(`${init.method || 'GET'} ${u.pathname}`)
      const r = await nodeFetch(u, { ...init, headers: { ...(init.headers || {}), ...(cookie ? { cookie } : {}) } })
      const sc = r.headers.get('set-cookie')
      if (sc) cookie = sc.split(';')[0]!.endsWith('=') ? '' : sc.split(';')[0]!
      return r
    }) as typeof fetch
    window.scrollTo = () => {}
    document.body.innerHTML = '<div id="root"></div>'
    await import('../src/main.tsx')
  })

  const go = (h: string) => { location.hash = h; window.dispatchEvent(new HashChangeEvent('hashchange')) }
  const noError = () => expect(document.body.textContent).not.toMatch(/读取失败|连不上后台/)

  it('logs in, sends a task, shows its steps, walks every page, logs out', async () => {
    const pw = await screen.findByPlaceholderText('管理口令', {}, { timeout: 5000 })
    fireEvent.change(pw, { target: { value: 'wrong' } })
    fireEvent.click(screen.getByRole('button', { name: '登录' }))
    const alert = await screen.findByRole('alert', {}, { timeout: 5000 })
    expect(alert.textContent).toMatch(/口令|错误|不对/)
    fireEvent.change(pw, { target: { value: info.password } })
    fireEvent.click(await screen.findByRole('button', { name: '登录' }))
    await screen.findByRole('heading', { name: '有什么可以帮你？' }, { timeout: 5000 })
    expect(cookie).toMatch(/^sa_session=/)

    go('#/new')
    const box = await screen.findByPlaceholderText(/想让它做什么/)
    fireEvent.change(box, { target: { value: '写个 hello.py' } })
    fireEvent.click(screen.getByRole('button', { name: '发送' }))
    await waitFor(() => expect(location.hash).toMatch(/^#\/tickets\/[0-9a-f]+/), { timeout: 5000 })
    await screen.findByRole('heading', { name: /hello/ }, { timeout: 8000 })
    fireEvent.click(await screen.findByRole('tab', { name: '过程' }))
    await screen.findByText('执行过程', { exact: false })
    await waitFor(() => expect(document.querySelectorAll('.steps li').length).toBeGreaterThan(0), { timeout: 10000 })
    expect(document.querySelectorAll('.steps li').length).toBeLessThanOrEqual(10)
    for (const t of ['结果与回执', '文件', '会商', '信息']) { fireEvent.click(screen.getByRole('tab', { name: t })); await new Promise(r => setTimeout(r, 300)); noError() }
    fireEvent.click(screen.getByRole('tab', { name: '文件' }))
    await screen.findByText(/AGENTS\.md/, {}, { timeout: 5000 })
    noError()

    for (const [hash, heading] of [['#/today', '今日概览'], ['#/hub', '能力与插件中心'], ['#/missions', 'DAG 任务计划'], ['#/memory', '记忆与自进化'], ['#/tickets', '任务'], ['#/projects', '项目'], ['#/pentest', '渗透工作台'], ['#/usage', '花费'], ['#/events', '事件'],
      ['#/decisions', '判断记录'], ['#/system', '系统'], ['#/connections', '连接'], ['#/secrets', '密钥'], ['#/tools', 'AI 工具版本管理'], ['#/pi', 'AI 工具版本管理'], ['#/settings', '设置'], ['#/councils', '会商'], ['#/more', '全部功能']]) {
      go(hash!)
      await screen.findByRole('heading', { name: heading }, { timeout: 5000 })
      await waitFor(() => expect(document.body.textContent).not.toContain('加载中…'), { timeout: 5000 })
      noError()
    }
    go('#/workbench')
    await screen.findByRole('button', { name: '多引擎对比' }, { timeout: 5000 })
    noError()

    go('#/more'); fireEvent.click((await screen.findAllByRole('button', { name: '退出登录' }))[0]!)
    await screen.findByPlaceholderText('管理口令', {}, { timeout: 5000 })
    expect(calls.every(c => !c.includes('/next/') && !c.includes('/legacy/'))).toBe(true)
  }, 60_000)
})

describe.skipIf(hasDaemon)('前端全站交互与 R3 盲区回归（SA助手品牌、.zip accept、401 防循环、api.ts 超时/patch、Terminal）', () => {
  const origFetch = globalThis.fetch
  const origEventSource = globalThis.EventSource

  beforeEach(() => {
    localStorage.clear()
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
    globalThis.fetch = origFetch
    globalThis.EventSource = origEventSource
  })

  it('NAV_ITEMS 与 AppShell 呈现「GY 智能体」与「#/tools」且无用户可见「总控 / SA助手」残留', async () => {
    const dirNav = NAV_ITEMS.find(n => n.key === 'director')!
    expect(dirNav.label).toBe('GY 智能体')
    expect(dirNav.shortLabel).toBe('GY 智能体')
    expect(NAV_ITEMS.some(n => n.key === 'tools')).toBe(true)
    expect(NAV_ITEMS.some(n => n.key === 'novel')).toBe(false)

    // 检查所有导航可见字段不含「总控」与「SA助手」（允许 keywords 检索索引含兼容词）
    for (const item of NAV_ITEMS) {
      expect(item.label).not.toContain('总控')
      expect(item.shortLabel).not.toContain('总控')
      expect(item.desc).not.toContain('总控')
      expect(item.label).not.toContain('SA助手')
      expect(item.label).not.toContain('SA 助手')
    }

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.startsWith('api/plugins')) return new Response(JSON.stringify({ items: [] }), { status: 200, headers: { 'content-type': 'application/json' } })
      return new Response(JSON.stringify({ now: '2026-12-08T12:00:00.000Z', slots: { used: 0, max: 4 }, tickets: { open: 0, running: 0, needsPerson: 0 }, open: [], ended: [], runningSteps: [], usage: {} }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }) as typeof fetch

    const { container } = render(
      <AppShell hash="#/director" routeKey="director" isTicketDetail={false} onLogout={() => {}}>
        <div>GY 智能体主面板</div>
      </AppShell>,
    )
    expect(await screen.findAllByText('GY 智能体')).not.toHaveLength(0)
    const activeLink = container.querySelector('a.aside__item.is-active[href="#/director"]')
    expect(activeLink).not.toBeNull()
    expect(activeLink?.getAttribute('aria-current')).toBe('page')
    expect(activeLink?.textContent).toContain('GY 智能体')
    expect(container.textContent).not.toContain('总控')
    expect(container.textContent).not.toContain('SA助手')
  })

  it('Projects 页面文件上传 input 的 accept 严格为 ".zip" 且提示仅支持 zip', async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.startsWith('api/projects')) return new Response(JSON.stringify({ items: [] }), { status: 200, headers: { 'content-type': 'application/json' } })
      if (url.startsWith('api/projects/github-sources')) return new Response(JSON.stringify({ presets: [], defaultBase: 'main' }), { status: 200, headers: { 'content-type': 'application/json' } })
      return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } })
    }) as typeof fetch

    const { container } = render(<Projects />)
    const fileInput = await waitFor(() => {
      const el = container.querySelector('input[type="file"]') as HTMLInputElement | null
      expect(el).not.toBeNull()
      return el!
    })
    expect(fileInput.getAttribute('accept')).toBe('.zip')
    expect(container.textContent).toContain('仅支持 `.zip` 压缩包')
  })

  it('api.ts 支持 patch()、分场景 timeoutMs 超时与 401 事件派发', async () => {
    const fetchCalls: Array<{ url: string; init?: RequestInit }> = []
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      fetchCalls.push({ url, init })
      if (url === 'api/slow') {
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })
        })
      }
      if (url === 'api/unauth') {
        return new Response(JSON.stringify({ message: '未登录或会话过期' }), { status: 401, headers: { 'content-type': 'application/json' } })
      }
      return new Response(JSON.stringify({ ok: true, id: 's1' }), { status: 200, headers: { 'content-type': 'application/json' } })
    }) as typeof fetch

    // 1. patch() 发送 PATCH 与 x-sa-request: 1
    const patchRes = await patch('api/director/sessions/s1', { title: '新会话名' })
    expect(patchRes.ok).toBe(true)
    const patchCall = fetchCalls.find(c => c.url === 'api/director/sessions/s1')!
    expect(patchCall.init?.method).toBe('PATCH')
    expect((patchCall.init?.headers as Record<string, string>)['x-sa-request']).toBe('1')

    // 2. post() 默认 timeoutMs=0 不注入自动 AbortSignal，避免误杀长接口
    await post('api/director/chat', { text: 'hello' })
    const postCall = fetchCalls.find(c => c.url === 'api/director/chat')!
    expect(postCall.init?.signal).toBeUndefined()

    // 3. get() 指定 timeoutMs 超时抛出中文错误
    await expect(get('api/slow', { timeoutMs: 20 })).rejects.toThrow(/请求超时/)

    // 4. 401 响应触发 sa-401 事件
    let fired401 = 0
    const on401 = () => { fired401 += 1 }
    window.addEventListener('sa-401', on401)
    try {
      await expect(get('api/unauth')).rejects.toBeInstanceOf(HttpError)
      expect(fired401).toBe(1)
    } finally {
      window.removeEventListener('sa-401', on401)
    }
  })

  it('useLiveSource 与 useSteps 在 SSE onerror 时探针校验 api/me 为 401 则停止重连循环并派发 sa-401', async () => {
    const createdStreams: Array<{ url: string; closed: boolean; onerror: ((ev?: any) => void) | null }> = []
    class MockEventSource {
      readyState = 0
      onerror: ((ev?: any) => void) | null = null
      closed = false
      constructor(public url: string) {
        createdStreams.push(this)
      }
      addEventListener() {}
      close() {
        this.closed = true
        this.readyState = 2
      }
    }
    globalThis.EventSource = MockEventSource as any

    let meStatus = 401
    let meProbes = 0
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url === 'api/me') {
        meProbes += 1
        return new Response('{}', { status: meStatus })
      }
      return new Response(JSON.stringify({ items: [], last: 0, open: [], ended: [], runningSteps: [], slots: { used: 0, max: 4 }, usage: {} }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }) as typeof fetch

    let fired401 = 0
    const on401 = () => { fired401 += 1 }
    window.addEventListener('sa-401', on401)

    function ProbeHarness() {
      useLiveSource(true)
      useSteps('tk_401')
      return null
    }
    const { unmount } = render(<ProbeHarness />)

    await waitFor(() => expect(createdStreams).toHaveLength(2))
    // 模拟两条 SSE 同时触发 onerror
    createdStreams[0]!.onerror?.()
    createdStreams[1]!.onerror?.()

    await waitFor(() => expect(fired401).toBe(2))
    expect(meProbes).toBe(2)
    expect(createdStreams.every(s => s.closed)).toBe(true)

    unmount()
    window.removeEventListener('sa-401', on401)
  })

  it('TerminalPage 支持容器空态切回宿主机引导与清空输出历史', async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url === 'api/system') {
        return new Response(JSON.stringify({ containers: [] }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url === 'api/system/terminal/exec') {
        return new Response(JSON.stringify({ ok: true, code: 0, cwd: '/srv/app', stdout: 'hello-terminal', stderr: '', durationMs: 12, timedOut: false }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response('{}', { status: 200 })
    }) as typeof fetch

    const { container } = render(<TerminalPage />)
    const cmdInput = await screen.findByPlaceholderText(/输入要执行的/)
    fireEvent.change(cmdInput, { target: { value: 'echo ok' } })
    fireEvent.click(screen.getByRole('button', { name: '执行' }))
    expect(await screen.findByText('hello-terminal')).toBeTruthy()

    // 清空记录按钮可用
    fireEvent.click(screen.getByRole('button', { name: /清空输出/ }))
    await waitFor(() => expect(screen.queryByText('hello-terminal')).toBeNull())

    // 切到容器模式，无运行容器时显示一键切回宿主机引导
    const targetSelect = container.querySelector('select')!
    fireEvent.change(targetSelect, { target: { value: 'container' } })
    const switchHostBtn = await screen.findByRole('button', { name: /一键切回宿主机 Shell/ })
    fireEvent.click(switchHostBtn)
    await waitFor(() => expect(targetSelect.value).toBe('host'))
  })
})
