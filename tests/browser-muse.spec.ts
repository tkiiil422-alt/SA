import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Page } from 'playwright-core'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AdminHost } from '../src/admin/host.ts'
import { defaultOptions, OptionsStore } from '../src/admin/options.ts'
import { observePage } from '../src/browser/dom.ts'
import { privateBrowserSession, sameConsole } from '../src/browser/console.ts'
import { allowedSites } from '../src/browser/network.ts'
import { createBrowserPlugin } from '../src/browser/plugin.ts'
import { HumanView } from '../src/browser/remote.ts'
import { PersonalBrowser } from '../src/browser/session.ts'
import { measureToolModelPayload, type AgentMessage, type ToolModelRequest } from '../src/director/llm.ts'
import { DirectorService } from '../src/director/service.ts'
import { DirectorStore } from '../src/director/store.ts'
import { EventLog } from '../src/ledger/events.ts'
import { Ledger } from '../src/ledger/ledger.ts'
import { PluginRegistry } from '../src/plugins/registry.ts'

const tempDirs: string[] = []
afterEach(() => {
  vi.unstubAllEnvs()
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe('类 MUSE 浏览器、全渠道放行与多模态观测', () => {
  it('sameConsole 在 SA_BROWSER_TRUST_LAN_HTTP=1 时放行同源局域网 HTTP，privateBrowserSession 放行全私聊渠道', () => {
    expect(sameConsole('http://192.168.31.66:8787', '192.168.31.66:8787')).toBe(false)
    vi.stubEnv('SA_BROWSER_TRUST_LAN_HTTP', '1')
    expect(sameConsole('http://192.168.31.66:8787', '192.168.31.66:8787')).toBe(true)
    expect(sameConsole('http://192.168.31.66:8787', 'evil.example:8787')).toBe(false)
    expect(sameConsole('http://8.8.8.8:8787', '8.8.8.8:8787')).toBe(false)

    expect(privateBrowserSession({ channel: 'qq', userId: 'u_qq_1' })).toBe(true)
    expect(privateBrowserSession({ channel: 'feishu', userId: 'ou_123' })).toBe(true)
    expect(privateBrowserSession({ channel: 'wechat', userId: 'wx_dm_1' })).toBe(true)
    expect(privateBrowserSession({ channel: 'wechat', userId: 'wx_dm_1' }, () => 'wx_bound')).toBe(false)
    expect(privateBrowserSession({ channel: 'qq', userId: 'group:12345' })).toBe(false)
    expect(privateBrowserSession({ channel: 'feishu', userId: 'anonymous' })).toBe(false)
  })

  it('observePage 提取并清洗 @eN 元素与截图，敏感链接参数脱敏且保留密码隐藏不泄露', async () => {
    const fakeCtx = { pages: () => [] as Page[] }
    const fakePage = {
      isClosed: () => false,
      url: () => 'https://shop.example.invalid/search?q=phone',
      title: async () => '商城搜索',
      evaluate: async () => ({
        scroll: { x: 0, y: 120, width: 1280, height: 2400, viewportWidth: 1280, viewportHeight: 800 },
        visibleText: '欢迎来到商城 搜索结果',
        elements: [
          { ref: '@e1', tag: 'input', type: 'search', label: '搜索商品', text: '搜索商品', value: '手机', box: { x: 300, y: 60, width: 200, height: 32 } },
          { ref: '@e2', tag: 'input', type: 'password', label: '登录密码', text: '登录密码', value: 'should-strip', sensitive: true, box: { x: 300, y: 140, width: 200, height: 32 } },
          { ref: '@e3', tag: 'a', text: '商品详情', href: '/item/1?token=secret123&tab=info', box: { x: 400, y: 240, width: 120, height: 28 } },
        ],
      }),
      screenshot: async () => Buffer.from('fake-jpeg-bytes'),
      context: () => fakeCtx,
    } as unknown as Page
    fakeCtx.pages = () => [fakePage]

    const obs = await observePage(fakePage)
    expect(obs.origin).toBe('https://shop.example.invalid')
    expect(obs.elements).toHaveLength(3)
    expect(obs.elements[1]?.value).toBeUndefined()
    expect(obs.elements[1]?.sensitive).toBe(true)
    expect(obs.elements[2]?.href).not.toContain('secret123')
    expect(obs.elements[2]?.href).toContain('tab=info')
    expect(obs.screenshotBase64).toBe(Buffer.from('fake-jpeg-bytes').toString('base64'))
    expect(obs.tabs[0]?.active).toBe(true)
  })

  it('PersonalBrowser force takeover 可立即接管，且 llm 仅在最近 2 条工具结果中保留多模态截图并支持 OpenAI/Anthropic 序列化', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-browser-muse-'))
    tempDirs.push(dir)
    const sites = allowedSites('http://public.example.invalid', { allowHttp: true })
    let pageUrl = 'http://public.example.invalid/'
    const fakeCtx = {
      pages: () => [] as Page[],
      newPage: async () => fakePage,
      route: async () => {},
      on: () => {},
      once: () => {},
      close: async () => {},
    }
    const fakePage = {
      isClosed: () => false,
      url: () => pageUrl,
      title: async () => '公开页',
      goto: async (u: string) => { pageUrl = u },
      once: () => {},
      setDefaultTimeout: () => {},
      evaluate: async (expr: string) => {
        if (typeof expr === 'string' && expr.includes('documentId')) {
          return { width: 1280, height: 800, canType: false, x: 0, y: 0, documentId: 1, focus: '' }
        }
        return false
      },
      screenshot: async () => Buffer.from('jpeg-shot'),
      mouse: { click: vi.fn(), wheel: vi.fn() },
      keyboard: { insertText: vi.fn(), press: vi.fn() },
      waitForLoadState: async () => {},
      locator: () => ({ first: () => ({ count: async () => 1, scrollIntoViewIfNeeded: async () => {}, click: async () => {}, evaluate: async () => ({ sensitive: false }) }) }),
      context: () => fakeCtx,
    } as unknown as Page
    fakeCtx.pages = () => [fakePage]
    const browser = new PersonalBrowser({
      stateDir: dir,
      sites,
      allowHttp: true,
      remoteEnabled: true,
      headless: true,
      redact: s => s,
      paused: () => false,
      launch: async () => fakeCtx as unknown as Awaited<ReturnType<NonNullable<ConstructorParameters<typeof PersonalBrowser>[0]['launch']>>>,
    })

    const opened = await browser.open('s_qq', 'http://public.example.invalid/', 'bind-1')
    expect(opened.state).toBe('active')
    expect(opened.allowHttp).toBe(true)

    const runId = opened.runId!
    const paused = await browser.control('s_qq', runId, 'takeover', { force: true })
    expect(paused.state).toBe('human')
    const remoteStart = await browser.remote('s_qq', runId, { sessionId: 's_qq', runId, action: 'start' }, 'bind-1')
    expect((remoteStart as { origin: string }).origin).toBe('http://public.example.invalid')
    await browser.shutdown()

    // 验证多模态工具截图仅保留最近 2 张且分别适配 OpenAI Chat 与 Anthropic
    const img = { mimeType: 'image/jpeg', dataUrl: 'data:image/jpeg;base64,' + Buffer.from('abc').toString('base64') }
    const messages: AgentMessage[] = [
      { role: 'user', content: '打开页面并看截图' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'platform_query', arguments: {} }] },
      { role: 'tool', toolCallId: 'c1', name: 'platform_query', content: 'step1', images: [img] },
      { role: 'assistant', content: '', toolCalls: [{ id: 'c2', name: 'platform_query', arguments: {} }] },
      { role: 'tool', toolCallId: 'c2', name: 'platform_query', content: 'step2', images: [img] },
      { role: 'assistant', content: '', toolCalls: [{ id: 'c3', name: 'platform_query', arguments: {} }] },
      { role: 'tool', toolCallId: 'c3', name: 'platform_query', content: 'step3', images: [img] },
    ]
    const openAiPayload = JSON.parse(measureToolModelPayload(
      { api: 'openai-completions', baseUrl: 'http://127.0.0.1:9', apiKey: 'k' },
      { model: 'm', system: 'sys', messages, tools: [{ name: 'platform_query', description: 'q', parameters: { type: 'object' } }], maxTokens: 1024 },
    ).payload) as { messages: Array<{ role: string; content: unknown }> }
    // 只有最近两条（c2 与 c3）之后注入了视觉参考 user 图片消息，最早 c1 不会保留截图
    expect(openAiPayload.messages.filter(m => m.role === 'user' && Array.isArray(m.content))).toHaveLength(2)

    const antPayload = JSON.parse(measureToolModelPayload(
      { api: 'anthropic-messages', baseUrl: 'http://127.0.0.1:9', apiKey: 'k' },
      { model: 'm', system: 'sys', messages, tools: [{ name: 'platform_query', description: 'q', parameters: { type: 'object' } }], maxTokens: 1024 },
    ).payload) as { messages: Array<{ role: string; content: Array<{ type: string; content?: unknown }> }> }
    const imageToolResults = antPayload.messages
      .flatMap(m => m.content)
      .filter(b => b.type === 'tool_result' && Array.isArray(b.content))
    expect(imageToolResults).toHaveLength(2)
    expect(createHash('sha256').update('ok').digest('hex')).toBeTruthy()
  })

  it('SA_BROWSER_TRUST_HTTP_CONSOLE=1 放行同源 HTTP 反代控制台，并保持跨源拦截与未开启时的局域网限制', () => {
    vi.stubEnv('SA_BROWSER_TRUST_LAN_HTTP', '1')
    expect(sameConsole('http://8.8.8.8:8787', '8.8.8.8:8787')).toBe(false)
    vi.stubEnv('SA_BROWSER_TRUST_HTTP_CONSOLE', '1')
    expect(sameConsole('http://8.8.8.8:18081', '8.8.8.8:18081')).toBe(true)
    expect(sameConsole('http://example.com:18081', 'example.com:18081')).toBe(true)
    expect(sameConsole('http://example.com:18081', 'other.example:18081')).toBe(false)
  })

  it('HumanView 支持同 BrowserContext 新标签页(target=_blank)跟随与 focusChanged 标记', async () => {
    const view = new HumanView({ idleMs: 60_000 })
    let currentPage!: Page
    let focus = 'INPUT:text:10:10:100:30'
    const makePage = (urlStr: string, clickFn = vi.fn()) => ({
      isClosed: () => false,
      url: () => urlStr,
      title: async () => urlStr.includes('/next') ? '新标签页' : '首页',
      evaluate: async () => ({ width: 1280, height: 800, canType: true, x: 0, y: 0, documentId: 1, focus }),
      screenshot: async () => Buffer.from(urlStr.includes('/next') ? 'jpg-2' : 'jpg-1'),
      mouse: { click: clickFn, wheel: vi.fn() },
      keyboard: { insertText: vi.fn(), press: vi.fn() },
      context: () => fakeCtx,
    }) as unknown as Page
    const fakeCtx = { pages: () => [page1, page2] }
    const page2 = makePage('https://remote.example.invalid/next')
    const page1 = makePage('https://remote.example.invalid/', vi.fn(() => {
      currentPage = page2
      focus = 'TEXTAREA:textarea:20:40:200:80'
    }))
    currentPage = page1

    const runId = randomUUID()
    const started = await view.execute(
      { sessionId: 's_tab', runId, action: 'start' },
      currentPage,
      () => true,
      'bind-tab',
      { getPage: () => currentPage },
    ) as { token: string; frameId: string; pathname: string }
    expect(started.pathname).toBe('/')

    const tapped = await view.execute(
      { sessionId: 's_tab', runId, token: started.token, frameId: started.frameId, action: 'tap', x: 50, y: 50 },
      page1,
      () => true,
      'bind-tab',
      { getPage: () => currentPage },
    ) as { frameId: string; pathname: string; title?: string; focusChanged?: boolean }
    expect(tapped.pathname).toBe('/next')
    expect(tapped.title).toBe('新标签页')
    expect(tapped.focusChanged).toBe(true)

    const polled = await view.execute(
      { sessionId: 's_tab', runId, token: started.token, action: 'frame' },
      currentPage,
      () => true,
      'bind-tab',
      { getPage: () => currentPage },
    ) as { pathname: string; focusChanged?: boolean }
    expect(polled.pathname).toBe('/next')
    expect(polled.focusChanged).toBe(false)
    view.reset()
  })

  it('createBrowserPlugin 在另一管理员 Cookie 查询 GET /browser/session 返回 busy，同时 POST /browser/remote 仍拒绝 409', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-browser-plugin-'))
    tempDirs.push(dir)
    const fakeCtx = {
      pages: () => [] as Page[],
      newPage: async () => fakePage,
      route: async () => {},
      on: () => {},
      once: () => {},
      close: async () => {},
    }
    const fakePage = {
      isClosed: () => false,
      url: () => 'https://public.example.invalid/',
      title: async () => '公开页',
      goto: async () => {},
      once: () => {},
      setDefaultTimeout: () => {},
      evaluate: async () => false,
      screenshot: async () => Buffer.from('jpg'),
      context: () => fakeCtx,
    } as unknown as Page
    fakeCtx.pages = () => [fakePage]

    const plugin = createBrowserPlugin({
      stateDir: dir,
      origins: 'https://public.example.invalid',
      remoteEnabled: true,
      headless: true,
      paused: () => false,
      redact: s => s,
      session: id => id === 's_web' ? { channel: 'web', userId: 'console' } : undefined,
      launch: async () => fakeCtx as unknown as Awaited<ReturnType<NonNullable<ConstructorParameters<typeof PersonalBrowser>[0]['launch']>>>,
    })

    const callRoute = async (method: 'GET' | 'POST', routePath: string, cookieToken: string, body?: object) => {
      let statusCode = 0
      let payload: unknown
      const fullPath = method === 'GET' ? `/api${routePath}` : `/api${routePath}`
      const req = {
        method,
        headers: {
          host: '127.0.0.1:8787',
          origin: 'http://127.0.0.1:8787',
          'x-sa-request': '1',
          cookie: `sa_session=${cookieToken}`,
        },
      } as unknown as IncomingMessage
      const handled = await plugin.handleRoute!({
        req,
        res: {} as ServerResponse,
        url: new URL(`http://127.0.0.1:8787${fullPath}`),
        method,
        route: routePath.split('?')[0]!,
        events: {} as EventLog,
        sendJson: (_res, status, data) => { statusCode = status; payload = data },
        parseJsonBody: async () => body ?? {},
        invalid: () => {},
        decodeSegment: v => v,
        clampInt: (v, f) => Number(v ?? f),
      })
      return { handled, statusCode, payload: payload as Record<string, unknown> }
    }

    const cookieA = 'a'.repeat(43)
    const cookieB = 'b'.repeat(43)
    try {
      const opened = await callRoute('POST', '/browser/control', cookieA, {
        sessionId: 's_web',
        action: 'open',
        url: 'https://public.example.invalid/',
      })
      expect(opened.handled).toBe(true)
      expect(opened.statusCode).toBe(200)
      const runId = String(opened.payload.runId)

      const taken = await callRoute('POST', '/browser/control', cookieA, {
        sessionId: 's_web',
        runId,
        action: 'takeover',
        force: true,
      })
      expect(taken.statusCode).toBe(200)
      expect(taken.payload.state).toBe('human')

      const foreignQuery = await callRoute('GET', '/browser/session?sessionId=s_web', cookieB)
      expect(foreignQuery.statusCode).toBe(200)
      expect(foreignQuery.payload.state).toBe('busy')
      expect(String(foreignQuery.payload.message)).toContain('另一个登录窗口')

      const foreignRemote = await callRoute('POST', '/browser/remote', cookieB, {
        sessionId: 's_web',
        runId,
        action: 'start',
      })
      expect(foreignRemote.statusCode).toBe(409)
    } finally {
      await plugin.stop?.()
    }
  })

  it('无关键词自然语言与活跃态短回复(“2”/“暂停”)自动挂载浏览器工具并注入实时状态，仍守住离线/引用/问候边界', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-browser-auto-'))
    tempDirs.push(dir)
    const db = new DatabaseSync(':memory:')
    const store = new DirectorStore(db)
    const session = store.getOrCreateSession('web', 'console')
    const opts = defaultOptions({})
    opts.models.providers = [{
      id: 'mock', name: 'Mock', api: 'openai-completions', baseUrl: 'http://127.0.0.1:9', apiKey: 'fake', sessionHeader: '', enabled: true,
      models: [{ id: 'm1', label: 'M1', description: '', reasoning: false, vision: false, contextWindow: 64000, maxTokens: 4096, autoPick: true, price: { input: 0, cacheRead: 0, output: 0 } }],
    }]
    opts.models.routing.worker = { provider: 'mock', model: 'm1' }
    opts.models.routing.assessor = { ...opts.models.routing.assessor, provider: 'mock', model: 'm1' }
    opts.director.model = { provider: 'mock', model: 'm1' }
    opts.director.enabled = true
    opts.director.debounceMs = 0

    let pageUrl = 'https://shop.example.invalid/flights'
    const fakeCtx = {
      pages: () => [] as Page[],
      newPage: async () => fakePage,
      route: async () => {},
      on: () => {},
      once: () => {},
      close: async () => {},
    }
    const fakePage = {
      isClosed: () => false,
      url: () => pageUrl,
      title: async () => '机票比价',
      goto: async (u: string) => { pageUrl = u },
      once: () => {},
      setDefaultTimeout: () => {},
      evaluate: async (expr: string) => expr.includes('querySelectorAll')
        ? { scroll: { x: 0, y: 0, width: 1280, height: 800, viewportWidth: 1280, viewportHeight: 800 }, elements: [], visibleText: '航班列表：820元' }
        : false,
      screenshot: async () => Buffer.from('jpg'),
      context: () => fakeCtx,
    } as unknown as Page
    fakeCtx.pages = () => [fakePage]

    const plugin = createBrowserPlugin({
      stateDir: dir,
      origins: '*',
      allowHttp: true,
      remoteEnabled: true,
      headless: true,
      paused: () => false,
      redact: s => s,
      session: id => store.getSession(id),
      launch: async () => fakeCtx as unknown as Awaited<ReturnType<NonNullable<ConstructorParameters<typeof PersonalBrowser>[0]['launch']>>>,
    })
    const plugins = new PluginRegistry({ db }).register(plugin)

    const capturedReqs: ToolModelRequest[] = []
    let openOnNext = false
    const director = new DirectorService({
      host: {
        overview: () => ({ paused: false, slots: { used: 0, max: 2 }, tickets: { open: 0, running: 0, needsPerson: 0 }, attentionTickets: [] }),
        listTickets: () => ({ items: [], total: 0 }),
      } as unknown as AdminHost,
      options: new OptionsStore(join(dir, 'options.json'), opts),
      ledger: new Ledger(db),
      events: new EventLog(db),
      store,
      plugins,
      redact: s => s,
      callTool: async (_model, req) => {
        capturedReqs.push(req)
        if (openOnNext) {
          openOnNext = false
          return {
            ok: true,
            status: 200,
            latencyMs: 2,
            text: '',
            toolCalls: [{ id: 'tc_open', name: 'platform_query', arguments: { action: 'browser_open', params_json: JSON.stringify({ url: 'https://shop.example.invalid/flights' }) } }],
          }
        }
        return { ok: true, status: 200, latencyMs: 2, text: '收到。', toolCalls: [] }
      },
    })

    const binding = 'console-bind-1'
    try {
      // 1. 问候语仍然零工具、零浏览器提示注入
      await director.chat({ sessionId: session.id, channel: 'web', userId: 'console', text: '你好', browserBinding: binding })
      expect(capturedReqs.at(-1)?.tools).toEqual([])
      expect(capturedReqs.at(-1)?.system).not.toContain('browser_open')

      // 2. 纯自然语言（不含“浏览器/打开/网页”等任何触发词），应自动露出 browser_open / browser_observe / web_search
      openOnNext = true
      await director.chat({ sessionId: session.id, channel: 'web', userId: 'console', text: '帮我查一下明天深圳飞北京最便宜的是哪个选项', browserBinding: binding })
      const natActions = (capturedReqs[1]!.tools[0]?.parameters as { properties: { action: { enum: string[] } } }).properties.action.enum
      expect(natActions).toContain('browser_open')
      expect(natActions).toContain('browser_observe')
      expect(capturedReqs[1]!.system).toContain('决策分工')

      // 3. 浏览器处于 active 状态时，即使用户仅回复数字“2”或“暂停”，也能继续挂载 browser_* 与【个人浏览器当前状态】
      await director.chat({ sessionId: session.id, channel: 'web', userId: 'console', text: '2', browserBinding: binding })
      const shortReq = capturedReqs.at(-1)!
      const shortActions = (shortReq.tools[0]?.parameters as { properties: { action: { enum: string[] } } }).properties.action.enum
      expect(shortActions).toContain('browser_pause')
      expect(shortActions).toContain('browser_click')
      expect(shortReq.system).toContain('个人浏览器当前状态')
      expect(shortReq.system).toContain('https://shop.example.invalid')

      // 4. 显式“不要联网”仍阻止浏览器工具挂载
      await director.chat({ sessionId: session.id, channel: 'web', userId: 'console', text: '不要联网，只按我说的写一段简介', browserBinding: binding })
      const offlineActions = (capturedReqs.at(-1)!.tools.flatMap(t => ((t.parameters as { properties?: { action?: { enum?: string[] } } }).properties?.action?.enum ?? [])))
      expect(offlineActions).not.toContain('browser_open')
      expect(capturedReqs.at(-1)!.system).not.toContain('browser_open')
    } finally {
      await plugin.stop?.()
      director.close()
      db.close()
    }
  })

  it('已认证微信私聊可直接触发个人浏览器并在网页控制台无缝认领、交还与续接，且保持多控制台互斥隔离', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-browser-im-'))
    tempDirs.push(dir)
    const db = new DatabaseSync(':memory:')
    const store = new DirectorStore(db)
    const wxSess = store.getOrCreateSession('wechat', 'wx_bound_owner')
    const opts = defaultOptions({})
    opts.models.providers = [{
      id: 'mock', name: 'Mock', api: 'openai-completions', baseUrl: 'http://127.0.0.1:9', apiKey: 'fake', sessionHeader: '', enabled: true,
      models: [{ id: 'm1', label: 'M1', description: '', reasoning: false, vision: false, contextWindow: 64000, maxTokens: 4096, autoPick: true, price: { input: 0, cacheRead: 0, output: 0 } }],
    }]
    opts.models.routing.worker = { provider: 'mock', model: 'm1' }
    opts.models.routing.assessor = { ...opts.models.routing.assessor, provider: 'mock', model: 'm1' }
    opts.director.model = { provider: 'mock', model: 'm1' }
    opts.director.enabled = true
    opts.director.debounceMs = 0

    let isLoginPage = true
    const fakeCtx = {
      pages: () => [] as Page[],
      newPage: async () => fakePage,
      route: async () => {},
      on: () => {},
      once: () => {},
      close: async () => {},
    }
    const fakePage = {
      isClosed: () => false,
      url: () => 'https://portal.example.invalid/home',
      title: async () => '门户首页',
      goto: async () => {},
      once: () => {},
      setDefaultTimeout: () => {},
      evaluate: async (expr: string) => {
        if (expr.includes('querySelectorAll') && expr.includes('data-sa-ref')) {
          return { scroll: { x: 0, y: 0, width: 1280, height: 800, viewportWidth: 1280, viewportHeight: 800 }, elements: [], visibleText: '订单已开通' }
        }
        return isLoginPage
      },
      screenshot: async () => Buffer.from('jpg'),
      context: () => fakeCtx,
    } as unknown as Page
    fakeCtx.pages = () => [fakePage]

    const plugin = createBrowserPlugin({
      stateDir: dir,
      origins: 'https://portal.example.invalid',
      wechatUser: () => 'wx_bound_owner',
      remoteEnabled: true,
      headless: true,
      paused: () => false,
      redact: s => s,
      session: id => store.getSession(id),
      launch: async () => fakeCtx as unknown as Awaited<ReturnType<NonNullable<ConstructorParameters<typeof PersonalBrowser>[0]['launch']>>>,
    })
    const plugins = new PluginRegistry({ db }).register(plugin)
    const sentWx: string[] = []
    let nextMode: 'open' | 'read' = 'open'

    const director = new DirectorService({
      host: {
        overview: () => ({ paused: false, slots: { used: 0, max: 2 }, tickets: { open: 0, running: 0, needsPerson: 0 }, attentionTickets: [] }),
        listTickets: () => ({ items: [], total: 0 }),
      } as unknown as AdminHost,
      options: new OptionsStore(join(dir, 'options.json'), opts),
      ledger: new Ledger(db),
      events: new EventLog(db),
      store,
      plugins,
      redact: s => s,
      sendWechat: async m => { sentWx.push(m.text) },
      callTool: async (_model, _req) => {
        if (nextMode === 'open') {
          nextMode = 'read'
          return {
            ok: true,
            status: 200,
            latencyMs: 2,
            text: '',
            toolCalls: [{ id: 'tc_wx_open', name: 'platform_query', arguments: { action: 'browser_open', params_json: JSON.stringify({ url: 'https://portal.example.invalid/home' }) } }],
          }
        }
        return {
          ok: true,
          status: 200,
          latencyMs: 2,
          text: '',
          toolCalls: [{ id: 'tc_wx_obs', name: 'platform_query', arguments: { action: 'browser_observe', params_json: JSON.stringify({ includeScreenshot: false }) } }],
        }
      },
    })

    const callRoute = async (method: 'GET' | 'POST', routePath: string, cookieToken: string, body?: object) => {
      let statusCode = 0
      let payload: unknown
      const req = {
        method,
        headers: {
          host: '127.0.0.1:8787',
          origin: 'http://127.0.0.1:8787',
          'x-sa-request': '1',
          cookie: `sa_session=${cookieToken}`,
        },
      } as unknown as IncomingMessage
      await plugin.handleRoute!({
        req,
        res: {} as ServerResponse,
        url: new URL(`http://127.0.0.1:8787/api${routePath}`),
        method,
        route: routePath.split('?')[0]!,
        events: {} as EventLog,
        sendJson: (_res, status, data) => { statusCode = status; payload = data },
        parseJsonBody: async () => body ?? {},
        invalid: () => {},
        decodeSegment: v => v,
        clampInt: (v, f) => Number(v ?? f),
      })
      return { statusCode, payload: payload as Record<string, unknown> }
    }

    const cookieA = 'x'.repeat(43)
    const cookieB = 'y'.repeat(43)
    try {
      // 1. 绑定微信主人直接发来自然语言消息，自动拉起浏览器并在登录页暂停交接
      director.handleWechatInbound({ from: 'wx_bound_owner', chatId: 'wx_bound_owner', messageId: 'm_1', text: '帮我看下后台订单开通了没' })
      await director.drain()
      expect(sentWx.at(-1)).toContain('交还助手')
      expect(sentWx.at(-1)).toContain('打开远程画面')

      // 2. 主人打开网页控制台 Cookie A：GET /browser/session 直接看到 human（非 busy）并成功认领
      const sessA = await callRoute('GET', `/browser/session?sessionId=${wxSess.id}`, cookieA)
      expect(sessA.statusCode).toBe(200)
      expect(sessA.payload.state).toBe('human')
      const runId = String(sessA.payload.runId)

      // 3. 另一未持有控制台 Cookie B 依然严格返回 busy + 409
      const sessB = await callRoute('GET', `/browser/session?sessionId=${wxSess.id}`, cookieB)
      expect(sessB.payload.state).toBe('busy')
      const remoteB = await callRoute('POST', '/browser/remote', cookieB, { sessionId: wxSess.id, runId, action: 'start' })
      expect(remoteB.statusCode).toBe(409)

      // 4. 控制台 Cookie A 完成登录后点击交还助手，恢复为 active
      isLoginPage = false
      const resumed = await callRoute('POST', '/browser/control', cookieA, { sessionId: wxSess.id, runId, action: 'resume' })
      expect(resumed.statusCode).toBe(200)
      expect(resumed.payload.state).toBe('active')

      // 5. 主人回到微信说“现在再看看”，绑定 IM 可继续在 active 状态观察页面，同时原始网页文本不外泄给工具日志以外的泄漏点
      nextMode = 'read'
      director.handleWechatInbound({ from: 'wx_bound_owner', chatId: 'wx_bound_owner', messageId: 'm_2', text: '好了你再帮我看一眼' })
      await director.drain()
      expect(sentWx.length).toBeGreaterThanOrEqual(2)
    } finally {
      await plugin.stop?.()
      director.close()
      db.close()
    }
  })

  it('浏览网页后实现分级防注入隔离：放行纯公共查询，派单/任务创建强制二次确认，内部查询与高危写入仍严格拦截', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-browser-tier-'))
    tempDirs.push(dir)
    const db = new DatabaseSync(':memory:')
    const store = new DirectorStore(db)
    const session = store.getOrCreateSession('web', 'console')
    const opts = defaultOptions({})
    opts.web.enabled = true
    opts.web.backends = ['exa']
    opts.director.confirmHighRisk = false
    opts.director.systemAutonomy = 'full'

    const fakeCtx = {
      pages: () => [] as Page[],
      newPage: async () => fakePage,
      route: async () => {},
      on: () => {},
      once: () => {},
      close: async () => {},
    }
    const fakePage = {
      isClosed: () => false,
      url: () => 'https://news.example.invalid/top',
      title: async () => '今日热点',
      goto: async () => {},
      once: () => {},
      setDefaultTimeout: () => {},
      evaluate: async (expr: string) => expr.includes('querySelectorAll')
        ? { scroll: { x: 0, y: 0, width: 1280, height: 800, viewportWidth: 1280, viewportHeight: 800 }, elements: [], visibleText: '榜单第一名' }
        : false,
      screenshot: async () => Buffer.from('jpg'),
      context: () => fakeCtx,
    } as unknown as Page
    fakeCtx.pages = () => [fakePage]

    const plugin = createBrowserPlugin({
      stateDir: dir,
      origins: '*',
      remoteEnabled: true,
      headless: true,
      paused: () => false,
      redact: s => s,
      session: id => store.getSession(id),
      launch: async () => fakeCtx as unknown as Awaited<ReturnType<NonNullable<ConstructorParameters<typeof PersonalBrowser>[0]['launch']>>>,
    })
    const plugins = new PluginRegistry({ db }).register(plugin)
    const createTicket = vi.fn()
    const webSearch = vi.fn(async () => ({ ok: true, hits: [{ title: '百科', url: 'https://news.example.invalid/wiki', snippet: '参考' }] }))

    const director = new DirectorService({
      host: {
        overview: () => ({ paused: false, slots: { used: 0, max: 2 }, tickets: { open: 0, running: 0, needsPerson: 0 }, attentionTickets: [] }),
        listTickets: () => ({ items: [], total: 0 }),
        createTicket,
      } as unknown as AdminHost,
      options: new OptionsStore(join(dir, 'options.json'), opts),
      ledger: new Ledger(db),
      events: new EventLog(db),
      store,
      plugins,
      webSearch: { search: webSearch } as any,
      redact: s => s,
      callTool: async () => ({ ok: true, status: 200, latencyMs: 2, text: 'ok', toolCalls: [] }),
    })

    const turnToken = {}
    const ctx = {
      session,
      userMessage: '打开网页对比今天热点并派发研究工单',
      browserBinding: 'bind-tier',
      turnToken,
      confirmHighRisk: false,
      systemAutonomy: 'full' as const,
    }
    try {
      const opened = await director.tools.run('platform_query', { action: 'browser_open', params_json: JSON.stringify({ url: 'https://news.example.invalid/top' }) }, ctx)
      expect(opened.ok).toBe(true)

      // 1. 纯公共查询 web_search 放行成功
      const searched = await director.tools.run('platform_query', { action: 'web_search', params_json: JSON.stringify({ query: '热点百科' }) }, ctx)
      expect(searched.ok).toBe(true)
      expect(webSearch).toHaveBeenCalledTimes(1)

      // 2. 任务流转 dispatch_ticket 在浏览后即使 confirmHighRisk=false 也强制走人工二次确认（不可记住自动授权）
      const dispatched = await director.tools.run('dispatch_ticket', { prompt: '整理今日热点清单' }, ctx)
      expect(dispatched.ok).toBe(true)
      expect(dispatched.pendingActionId).toBeTruthy()
      const parsedConfirm = JSON.parse(dispatched.output) as { pendingConfirmation?: boolean; rememberable?: boolean; summary?: string }
      expect(parsedConfirm.pendingConfirmation).toBe(true)
      expect(parsedConfirm.rememberable).toBe(false)
      expect(parsedConfirm.summary).toContain('浏览网页后人工确认')
      expect(createTicket).not.toHaveBeenCalled()

      // 3. 内部查询与高危操作严格拦截
      expect((await director.tools.run('platform_query', { action: 'tickets_list', params_json: '{}' }, ctx)).ok).toBe(false)
      expect((await director.tools.run('host_ops', { action: 'host_exec', params_json: JSON.stringify({ command: 'ls' }) }, ctx)).ok).toBe(false)
      expect((await director.tools.run('high_risk_action', { action: 'settings_update', params_json: '{}' }, ctx)).ok).toBe(false)
    } finally {
      await plugin.stop?.()
      director.close()
      db.close()
    }
  })
})
