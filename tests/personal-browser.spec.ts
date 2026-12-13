import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { chromium, type Page } from 'playwright-core'
import { describe, expect, it, vi } from 'vitest'
import { createAdminApi } from '../src/admin/api.ts'
import { AdminAuth } from '../src/admin/auth.ts'
import type { AdminHost } from '../src/admin/host.ts'
import { defaultOptions, OptionsStore } from '../src/admin/options.ts'
import { createAdminServer } from '../src/admin/server.ts'
import { allowedSites, publicIPv4, siteURL } from '../src/browser/network.ts'
import { createBrowserPlugin } from '../src/browser/plugin.ts'
import { PersonalBrowser } from '../src/browser/session.ts'
import { DirectorService } from '../src/director/service.ts'
import { DirectorStore } from '../src/director/store.ts'
import { EventLog } from '../src/ledger/events.ts'
import { Ledger } from '../src/ledger/ledger.ts'
import { PluginRegistry } from '../src/plugins/registry.ts'

const origin = 'https://fixture.example.invalid'
const sites = allowedSites(origin)
const open = { action: 'browser_open', params_json: JSON.stringify({ url: origin }) }
const read = { action: 'browser_read', params_json: '{}' }

describe('个人浏览器 · 站点与控制权', () => {
  it('只接收明确配置、默认端口的 HTTPS 外站，解析结果排除私网、元数据、回环与保留地址', () => {
    for (const value of ['127.0.0.1', '0.0.0.0', '192.168.0.1', '169.254.169.254', '10.0.0.1',
      '100.64.0.1', '172.16.0.9', '192.0.2.1', '::ffff:127.0.0.1', '::1', 'bad']) expect(publicIPv4(value)).toBe(false)
    expect(publicIPv4('8.8.8.8')).toBe(true)
    for (const value of ['http://localhost', 'https://localhost', 'https://127.1', 'https://[::1]',
      'https://device.lan', 'https://user@test.com', 'https://x.test:8443', origin + '/path', '*']) {
      expect(allowedSites(origin + ',' + value).size).toBe(0)
    }
    for (const value of ['file:///secrets', 'javascript:alert(1)', 'https://user@fixture.example.invalid',
      'https://fixture.example.invalid.evil.test', origin + '?key=secret', origin + '#x']) {
      expect(siteURL(value, sites, true)).toBeUndefined()
    }
    expect(siteURL(origin + '/articles', sites, true)?.origin).toBe(origin)
  })

  it('未启用或暂停接单时不启动，未启用不暴露工具', async () => {
    const launch = vi.fn()
    const settings = { stateDir: '', origins: '', launch, paused: () => false, redact: (s: string) => s, session: () => undefined }
    expect(createBrowserPlugin(settings).directorQueries).toBeUndefined()
    const off = new PersonalBrowser({ ...settings, sites: new Set() })
    await expect(off.open('a', origin)).rejects.toThrow('没有启用')
    expect(launch).not.toHaveBeenCalled()
    const disabled = new PersonalBrowser({ ...settings, sites, paused: () => true })
    await expect(disabled.open('a', origin)).rejects.toThrow('暂停')
    expect(launch).not.toHaveBeenCalled()
  })
})

// No external requests: the browser fulfils the reserved .invalid fixture in memory.
// Run explicitly with SA_BROWSER_FIXTURE=1 on a host with Chrome, Chromium or Edge.
it.runIf(process.env.SA_BROWSER_FIXTURE === '1')('真实 Chrome + 登录 API + Director：暂停、交还、同页读取、翻页与重新打开', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ghosyn-browser-spec-'))
  const db = new DatabaseSync(':memory:')
  const store = new DirectorStore(db)
  const session = store.getOrCreateSession('web', 'console')
  const other = store.getOrCreateSession('web', 'web-other')
  const opts = defaultOptions({})
  opts.models.providers = [{
    id: 'mock', name: 'Mock', api: 'openai-completions', baseUrl: 'http://127.0.0.1:9', apiKey: 'fake', sessionHeader: '', enabled: true,
    models: [{ id: 'm1', label: 'M1', description: '', reasoning: false, vision: false, contextWindow: 64000, maxTokens: 4096, autoPick: true, price: { input: 1, cacheRead: 0.1, output: 2 } }],
  }]
  opts.models.routing.worker = { provider: 'mock', model: 'm1' }
  opts.models.routing.assessor = { ...opts.models.routing.assessor, provider: 'mock', model: 'm1' }
  opts.director.model = { provider: 'mock', model: 'm1' }
  opts.director.enabled = true
  const host = {
    overview: () => ({ paused: false, slots: { used: 0, max: 2 }, tickets: { open: 0, running: 0, needsPerson: 0 }, attentionTickets: [] }),
    listTickets: () => ({ items: [], total: 0 }),
  } as unknown as AdminHost
  const deps = { host, ledger: new Ledger(db), events: new EventLog(db), options: new OptionsStore(join(dir, 'options.json'), opts) }
  const auth = new AdminAuth({ stateDir: dir, env: { SA_ADMIN_PASSWORD: 'test-browser-only' } })
  auth.init()
  const login = auth.login('127.0.0.1', 'test-browser-only')
  if (!login.ok) throw new Error('test login failed')
  const headers = { cookie: 'sa_session=' + login.token, 'x-sa-request': '1', 'content-type': 'application/json' }
  let current!: Page
  let launches = 0
  const paths: string[] = []
  const block = Promise.withResolvers<void>()
  const navigating = Promise.withResolvers<void>()
  const plugins = new PluginRegistry().register(createBrowserPlugin({
    session: id => store.getSession(id), stateDir: dir, origins: origin,
    formSites: new Set([origin]), remoteEnabled: true, headless: true,
    redact: s => s, paused: () => false,
    launch: async (profile, options) => {
      expect(options?.headless).toBe(true)
      expect(options?.chromiumSandbox).toBe(true)
      expect(profile).toBe(join(dir, 'browser-personal-v1'))
      const context = await chromium.launchPersistentContext(profile, options)
      launches++
      current = context.pages()[0]!
      await context.route('**/*', async route => {
        const u = new URL(route.request().url())
        if (u.origin !== origin || route.request().method() !== 'GET') return route.abort()
        paths.push(u.pathname)
        if (u.pathname === '/page') {
          navigating.resolve()
          await block.promise
        }
        const body = u.pathname === '/page' ? '<h1>第二页</h1>'
          : '<h1>验证码</h1><input type=password value="not-for-model"><span>do-not-collect</span>'
        await route.fulfill({ contentType: 'text/html; charset=utf-8', body })
      })
      return context
    },
  }))
  const seen: string[] = []
  const scripted: Array<typeof read> = []
  const director = new DirectorService({
    ...deps, plugins, store, redact: s => s,
    callTool: async (_model, req) => {
      seen.push(JSON.stringify(req))
      const action = scripted.shift() ?? (seen.length === 1 ? open : seen.length === 2 ? read : undefined)
      return { ok: true, status: 200, latencyMs: 2, text: action ? '' : '已查看。',
        toolCalls: action ? [{ id: 'tool' + seen.length, name: 'platform_query', arguments: action }] : [] }
    },
  })
  const server = createAdminServer({ api: createAdminApi({ ...deps, plugins, auth, director }), staticHandler: () => false, port: 0 })
  try {
    const { port } = await server.listen()
    const base = 'http://127.0.0.1:' + port + '/api/'
    const get = (id = session.id) => fetch(base + 'browser/session?sessionId=' + id, { headers }).then(async r => await r.json() as { state: string; runId?: string })
    const post = async (data: object, path = 'browser/control') => {
      const reply = await fetch(base + path, { headers, method: 'POST', body: JSON.stringify({ sessionId: session.id, ...data }) })
      return { status: reply.status, data: await reply.json() as { state?: string; runId?: string; reply?: string } }
    }
    const tool = (action: typeof read, overrides = {}) => director.tools.run('platform_query', action, {
      session, userMessage: '使用浏览器查看网页 ' + origin, browserConsole: true, confirmHighRisk: true, ...overrides,
    })
    expect((await fetch(base + 'browser/session?sessionId=' + session.id)).status).toBe(401)
    expect((await fetch(base + 'browser/control', { method: 'POST', headers: { cookie: headers.cookie }, body: '{}' })).status).toBe(403)
    expect(await get()).toMatchObject({ state: 'idle' })
    expect((await post({ action: 'open', url: 'https://elsewhere.invalid' })).status).toBe(409)
    for (const overrides of [{ browserConsole: false }, { userMessage: '仅用本地浏览器' }, { quotedOrHypothetical: true }, { userMessage: '查看网页 https://other.invalid' }]) {
      expect((await tool(open, overrides)).ok).toBe(false)
    }
    expect(launches).toBe(0)
    const first = await post({ text: '用浏览器打开 ' + origin }, 'director/chat')
    expect(first.data.reply).toContain('交还助手')
    expect(seen).toHaveLength(1)
    expect(seen[0]).toContain('browser_open')
    const status = await get()
    expect(status).toMatchObject({ state: 'human', origin, reason: 'verification' })
    expect(store.turnWakes.get(session.id)?.state).not.toBe('pending')
    const runId = status.runId
    const request = async (target: 'remote' | 'form', command: object, overrides = {}) => {
      const r = await fetch(base + 'browser/' + target, {
        headers: { ...headers, origin: new URL(base).origin, ...overrides }, method: 'POST',
        body: JSON.stringify({ sessionId: session.id, runId, ...command }),
      })
      return { status: r.status, cache: r.headers.get('cache-control'),
        data: await r.json() as { token?: string; image?: string; draftId?: string; fields?: unknown[] } }
    }
    const original = current
    const controls = (action: string) => post({ action, runId })
    const readSpy = vi.spyOn(current, 'evaluate')
    expect((await tool(read)).browserHandoff).toBe(true)
    expect(readSpy).not.toHaveBeenCalled()
    expect(await get(other.id)).toMatchObject({ state: 'busy' })
    expect((await post({ action: 'resume', sessionId: other.id, runId })).status).toBe(409)
    expect((await controls('resume')).data.state).toBe('human')
    expect((await post({ action: 'start', runId }, 'browser/remote')).status).toBe(403)
    expect((await request('remote', { action: 'start' }, { origin: 'https://another.invalid' })).status).toBe(403)
    expect((await request('remote', { action: 'start', sessionId: other.id })).status).toBe(409)
    expect((await request('remote', { action: 'start' }, { 'x-sa-request': '' })).status).toBe(403)
    const remote = await request('remote', { action: 'start' })
    expect(remote.status).toBe(200)
    expect(remote.cache).toContain('no-store')
    expect(remote.data.token).toBeTruthy()
    expect(remote.data.image?.length).toBeGreaterThan(50)
    const alternate = auth.login('127.0.0.1', 'test-browser-only')
    if (!alternate.ok) throw new Error('test login failed')
    expect((await request('remote', { action: 'frame', token: remote.data.token },
      { cookie: 'sa_session=' + alternate.token })).status).toBe(409)
    expect(JSON.stringify(store.activeMessages(session.id, 30))).not.toContain(remote.data.token)
    // Simulate a person completing the fixture step, not an actual verification service.
    await current.setContent('<h1>fixture-visible-only</h1><form>private-form</form><textarea>field-secret</textarea><a href="/page">下一页</a><a href="/logout">退出</a><a href="https://elsewhere.invalid">别处</a>')
    await current.evaluate("localStorage.setItem('theme','navy');document.cookie='persist=synthetic;Max-Age=900;Secure;Path=/'")
    expect((await controls('resume')).data.state).toBe('active')
    expect((await request('remote', { action: 'frame', token: remote.data.token })).status).toBe(409)
    expect(current).toBe(original)
    expect(launches).toBe(1)
    const second = await post({ text: '继续查看浏览器网页' }, 'director/chat')
    expect(second.status).toBe(200)
    expect(seen.join(' ')).toContain('fixture-visible-only')
    expect(seen.join(' ')).not.toMatch(/field-secret|not-for-model|do-not-collect|private-form|persist=synthetic/)
    expect(JSON.stringify(store.activeMessages(session.id, 30))).not.toContain('fixture-visible-only')
    const token = {}
    const result = JSON.parse((await tool(read, { turnToken: token })).output)
    expect(result.links).toHaveLength(1)
    expect((await tool({ action: 'tickets_list', params_json: '{}' }, { turnToken: token })).ok).toBe(false)
    const follow = (ref: string) => tool({ action: 'browser_follow', params_json: JSON.stringify({ ref }) })
    expect((await controls('takeover')).data).toMatchObject({ state: 'human', reason: 'manual' })
    expect((await controls('resume')).data.state).toBe('active')
    expect((await follow(result.links[0].ref)).ok).toBe(false)
    const fresh = JSON.parse((await tool(read)).output)
    const pending = follow(fresh.links[0].ref)
    await navigating.promise
    expect((await controls('takeover')).status).toBe(409)
    block.resolve()
    expect((await pending).ok).toBe(true)
    expect((await tool(read)).output).toContain('第二页')
    expect(paths).toContain('/page')
    const markup = '<form method="post" action="/feedback"><label>标题<input name="subject"></label><label>备注<textarea name="notes"></textarea></label><button type="submit">提交反馈</button></form>'
    const ask = '填写网页表单，标题：月报；备注：合计已检查。'
    const fields = async () => JSON.parse((await tool(read)).output).fields as { label: string; ref: string }[] | undefined
    const makeDraft = async () => {
      const refs = await fields()
      expect(refs?.map(f => f.label)).toEqual(['标题', '备注'])
      return { action: 'browser_draft', params_json: JSON.stringify({
        values: refs!.map(({ ref }, i) => ({ ref, text: i ? '合计已检查' : '月报' })),
      }) }
    }
    for (const unsafe of [markup.replace('/feedback', 'https://elsewhere.invalid/post'),
      markup.replace('name="subject"', 'name="phone"'), markup.replace('标题', '支付'),
      markup.replace('name="subject"', 'name="subject" value="autofilled"')]) {
      await current.setContent(unsafe)
      expect(await fields()).toBeUndefined()
    }
    await current.setContent(markup)
    const initial = await makeDraft()
    expect((await tool(initial, { userMessage: '帮我填写网页表单' })).ok).toBe(false)
    expect((await tool(initial, { userMessage: ask, readOnly: true })).ok).toBe(false)
    expect((await tool(initial, { userMessage: ask })).browserDraft).toBe(true)
    expect(await current.locator('input').inputValue()).toBe('')
    const preview = await request('form', { action: 'preview' })
    expect(preview.cache).toContain('no-store')
    expect(preview.data.fields).toEqual([{ label: '标题', text: '月报' }, { label: '备注', text: '合计已检查' }])
    const stale = { action: 'apply', draftId: preview.data.draftId }
    expect((await request('form', stale, { origin: 'https://bad.invalid' })).status).toBe(403)
    expect((await request('form', { ...stale, sessionId: other.id })).status).toBe(409)
    await current.evaluate("const el=document.querySelector('input');el.replaceWith(el.cloneNode(true))")
    expect((await request('form', stale)).status).toBe(409)
    expect(await current.locator('input').inputValue()).toBe('')
    expect((await tool(await makeDraft(), { userMessage: ask })).browserDraft).toBe(true)
    const cancelled = await request('form', { action: 'preview' })
    expect((await request('form', { action: 'cancel', draftId: cancelled.data.draftId })).status).toBe(200)
    expect((await request('form', { action: 'apply', draftId: cancelled.data.draftId })).status).toBe(409)
    scripted.push(await makeDraft())
    const generated = await post({ text: ask }, 'director/chat')
    expect(generated.data.reply).toContain('尚未填入或提交')
    const final = await request('form', { action: 'preview' })
    expect(final.data.draftId).toBeTruthy()
    expect(JSON.stringify(store.activeMessages(session.id, 30))).not.toContain(final.data.draftId)
    await current.evaluate(`(() => {
      window.fixtureEvents = []
      for (const name of ['submit','change','input']) document.addEventListener(name,e=>{
        e.preventDefault(); window.fixtureEvents.push(e.type)
      })
      const poll = setInterval(() => {
        if(document.querySelector('input').value) {
          clearInterval(poll)
          fetch('/autosave').catch(()=>{})
        }
      }, 15)
    })()`)
    const apply = { action: 'apply', draftId: final.data.draftId }
    expect((await request('form', apply)).data).toMatchObject({ state: 'human', filled: true, submitted: false })
    expect((await request('form', apply)).status).toBe(409)
    expect(await current.locator('input').inputValue()).toBe('月报')
    expect(await current.locator('textarea').inputValue()).toBe('合计已检查')
    expect(await current.evaluate('window.fixtureEvents')).toEqual([])
    expect(paths).not.toContain('/autosave')
    expect((await request('remote', { action: 'frame', token: remote.data.token })).status).toBe(409)
    expect((await tool(read)).browserHandoff).toBe(true)
    // The only submit event is the simulated owner's click in this local fixture.
    await current.locator('button').click()
    expect(await current.evaluate('window.fixtureEvents')).toEqual(['submit'])
    expect((await controls('stop')).data.state).toBe('closed')
    const next = await post({ action: 'open', url: origin })
    expect(next.data.runId).not.toEqual(runId)
    expect((await controls('resume')).status).toBe(409)
    expect(await current.evaluate("localStorage.getItem('theme')")).toBe('navy')
    expect(await current.evaluate('document.cookie')).toContain('persist=synthetic')
    expect((await post({ action: 'stop', runId: next.data.runId })).status).toBe(200)
  } finally {
    block.resolve()
    await plugins.get('personal-browser')?.stop?.()
    director.close()
    await server.close()
    db.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  }
}, 60_000)
