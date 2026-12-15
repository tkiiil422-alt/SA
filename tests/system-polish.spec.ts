import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { apiKeyAllowsRoute, ApiKeyStore } from '../src/admin/api-keys.ts'
import { createAdminServer, type AdminServer } from '../src/admin/server.ts'
import { createStaticHandler } from '../src/admin/static.ts'
import { handleWorkbenchRoutes } from '../src/admin/routes/workbench.ts'
import { handleHubRoutes } from '../src/admin/routes/hub.ts'
import { AdminError } from '../src/admin/host.ts'
import { AdminAuth } from '../src/admin/auth.ts'
import { createAdminApi } from '../src/admin/api.ts'
import { defaultOptions, OptionsStore } from '../src/admin/options.ts'
import { EventLog } from '../src/ledger/events.ts'
import { Ledger } from '../src/ledger/ledger.ts'
import { DatabaseSync } from 'node:sqlite'
import type { AdminHost, OverviewFacts } from '../src/admin/host.ts'
import type { AdminRouteDeps } from '../src/admin/routes/types.ts'
import { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'

const dirs: string[] = []
const servers: AdminServer[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sa-polish-'))
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const s of servers.splice(0)) await s.close()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('static handler Vite hashed asset caching', () => {
  it('sets immutable long-term cache for /assets/*.{js,css,mjs} while keeping root files no-cache', async () => {
    const root = tempDir()
    mkdirSync(join(root, 'assets'), { recursive: true })
    writeFileSync(join(root, 'index.html'), '<!doctype html><title>App</title>')
    writeFileSync(join(root, 'app.js'), 'console.log("root")')
    writeFileSync(join(root, 'assets', 'index-AbCd1234.js'), 'console.log("chunk")')
    writeFileSync(join(root, 'assets', 'index-AbCd1234.css'), 'body{}')
    writeFileSync(join(root, 'assets', 'worker-AbCd1234.mjs'), 'export default 1')
    writeFileSync(join(root, 'assets', 'readme.txt'), 'plain')

    const server = createAdminServer({ api: async () => false, staticHandler: createStaticHandler(root), port: 0 })
    servers.push(server)
    const { port } = await server.listen()
    const base = `http://127.0.0.1:${port}`

    const jsChunk = await fetch(`${base}/assets/index-AbCd1234.js`)
    expect(jsChunk.status).toBe(200)
    expect(jsChunk.headers.get('cache-control')).toBe('public, max-age=31536000, immutable')

    const cssChunk = await fetch(`${base}/assets/index-AbCd1234.css`)
    expect(cssChunk.status).toBe(200)
    expect(cssChunk.headers.get('cache-control')).toBe('public, max-age=31536000, immutable')

    const mjsChunk = await fetch(`${base}/assets/worker-AbCd1234.mjs`)
    expect(mjsChunk.status).toBe(200)
    expect(mjsChunk.headers.get('cache-control')).toBe('public, max-age=31536000, immutable')

    const rootJs = await fetch(`${base}/app.js`)
    expect(rootJs.headers.get('cache-control')).toBe('no-cache')

    const txtAsset = await fetch(`${base}/assets/readme.txt`)
    expect(txtAsset.headers.get('cache-control')).not.toContain('immutable')

    const html = await fetch(`${base}/`)
    expect(html.headers.get('cache-control')).toBe('no-store, no-cache, must-revalidate, max-age=0')
  })
})

describe('apiKeyAllowsRoute v3 scopes & least-privilege enforcement', () => {
  it('enforces read / tickets / admin boundaries on workbench and hub routes', () => {
    // read 作用域：可读 workbench 与 hub 摘要，但不可改向/派单/改插件
    expect(apiKeyAllowsRoute(['read'], '/workbench/fleet', 'GET')).toBe(true)
    expect(apiKeyAllowsRoute(['read'], '/hub/summary', 'GET')).toBe(true)
    expect(apiKeyAllowsRoute(['read'], '/plugins/custom', 'GET')).toBe(true)
    expect(apiKeyAllowsRoute(['read'], '/workbench/tickets/t1/steer', 'POST')).toBe(false)
    expect(apiKeyAllowsRoute(['read'], '/hub/launch', 'POST')).toBe(false)
    expect(apiKeyAllowsRoute(['read'], '/hub/presets', 'POST')).toBe(false)
    expect(apiKeyAllowsRoute(['read'], '/plugins/custom', 'POST')).toBe(false)

    // tickets 作用域：允许工作台操控与能力中心派单，但禁止修改全局角色预设或插件配置
    expect(apiKeyAllowsRoute(['tickets'], '/workbench/fleet', 'GET')).toBe(true)
    expect(apiKeyAllowsRoute(['tickets'], '/workbench/compare', 'POST')).toBe(true)
    expect(apiKeyAllowsRoute(['tickets'], '/workbench/tickets/t1/steer', 'POST')).toBe(true)
    expect(apiKeyAllowsRoute(['tickets'], '/workbench/tickets/t1/handoff', 'POST')).toBe(true)
    expect(apiKeyAllowsRoute(['tickets'], '/hub/launch', 'POST')).toBe(true)
    expect(apiKeyAllowsRoute(['tickets'], '/hub/presets', 'POST')).toBe(false)
    expect(apiKeyAllowsRoute(['tickets'], '/hub/presets/p1', 'DELETE')).toBe(false)
    expect(apiKeyAllowsRoute(['tickets'], '/plugins/custom', 'POST')).toBe(false)

    // 狭窄无关作用域（如仅 projects / director）：不可读取 /hub/summary 或 /plugins/custom
    expect(apiKeyAllowsRoute(['projects'], '/hub/summary', 'GET')).toBe(false)
    expect(apiKeyAllowsRoute(['projects'], '/plugins/custom', 'GET')).toBe(false)
    expect(apiKeyAllowsRoute(['director'], '/plugins/custom', 'GET')).toBe(false)
    expect(apiKeyAllowsRoute(['tickets'], '/hub/summary', 'GET')).toBe(true)
    expect(apiKeyAllowsRoute(['tickets'], '/plugins/custom', 'GET')).toBe(false)

    // admin 作用域：允许全部管理动作
    expect(apiKeyAllowsRoute(['admin'], '/hub/presets', 'POST')).toBe(true)
    expect(apiKeyAllowsRoute(['admin'], '/plugins/custom', 'POST')).toBe(true)
  })

  it('grants least-privilege director/read access to browser extension, sites, artifacts, team, knowledge & multimodal routes', async () => {
    // director 作用域：允许 Chrome 扩展协同与 Boost 智能体子系统路由
    expect(apiKeyAllowsRoute(['director'], '/browser/extension/tabs', 'GET')).toBe(true)
    expect(apiKeyAllowsRoute(['director'], '/browser/extension/tabs', 'POST')).toBe(true)
    expect(apiKeyAllowsRoute(['director'], '/browser/extension/commands', 'GET')).toBe(true)
    expect(apiKeyAllowsRoute(['director'], '/browser/extension/commands', 'POST')).toBe(true)
    expect(apiKeyAllowsRoute(['director'], '/browser/sites', 'GET')).toBe(true)
    expect(apiKeyAllowsRoute(['director'], '/browser/sites', 'POST')).toBe(true)
    expect(apiKeyAllowsRoute(['director'], '/browser/sites', 'DELETE')).toBe(true)
    expect(apiKeyAllowsRoute(['director'], '/artifacts', 'GET')).toBe(true)
    expect(apiKeyAllowsRoute(['director'], '/artifacts/run', 'POST')).toBe(true)
    expect(apiKeyAllowsRoute(['director'], '/artifacts/art_1/download', 'GET')).toBe(true)
    expect(apiKeyAllowsRoute(['director'], '/artifacts/art_1', 'DELETE')).toBe(true)
    expect(apiKeyAllowsRoute(['director'], '/team/bots', 'GET')).toBe(true)
    expect(apiKeyAllowsRoute(['director'], '/team/relay', 'POST')).toBe(true)
    expect(apiKeyAllowsRoute(['director'], '/knowledge/docs', 'POST')).toBe(true)
    expect(apiKeyAllowsRoute(['director'], '/knowledge/search', 'GET')).toBe(true)
    expect(apiKeyAllowsRoute(['director'], '/multimodal/tts', 'POST')).toBe(true)
    expect(apiKeyAllowsRoute(['director'], '/multimodal/meetings', 'GET')).toBe(true)

    // 最小权限红线：director 不得触碰浏览器登录库/远程画面/VNC/控制、密钥库、API Key、路径穿越或未知扩展子路由
    expect(apiKeyAllowsRoute(['director'], '/browser/extension/tabs', 'DELETE')).toBe(false)
    expect(apiKeyAllowsRoute(['director'], '/browser/extension/unknown', 'POST')).toBe(false)
    expect(apiKeyAllowsRoute(['director'], '/browser/extension/../login', 'POST')).toBe(false)
    expect(apiKeyAllowsRoute(['director'], '/artifacts/%2e%2e/secrets', 'GET')).toBe(false)
    expect(apiKeyAllowsRoute(['admin'], '/secrets/../api-keys', 'GET')).toBe(false)
    expect(apiKeyAllowsRoute(['director'], '/browser/login', 'POST')).toBe(false)
    expect(apiKeyAllowsRoute(['director'], '/browser/remote', 'POST')).toBe(false)
    expect(apiKeyAllowsRoute(['director'], '/browser/vnc', 'POST')).toBe(false)
    expect(apiKeyAllowsRoute(['director'], '/browser/control', 'POST')).toBe(false)
    expect(apiKeyAllowsRoute(['director'], '/browser/record', 'POST')).toBe(false)
    expect(apiKeyAllowsRoute(['director'], '/browser/sites-evil', 'POST')).toBe(false)
    expect(apiKeyAllowsRoute(['director'], '/secrets', 'GET')).toBe(false)
    expect(apiKeyAllowsRoute(['director'], '/api-keys', 'GET')).toBe(false)
    expect(apiKeyAllowsRoute(['director'], '/security/policies', 'POST')).toBe(false)

    // read 作用域：仅允许只读 GET（且禁止读 extension/commands 指令队列与所有写操作）
    expect(apiKeyAllowsRoute(['read'], '/browser/extension/tabs', 'GET')).toBe(true)
    expect(apiKeyAllowsRoute(['read'], '/browser/extension/tabs', 'POST')).toBe(false)
    expect(apiKeyAllowsRoute(['read'], '/browser/extension/commands', 'GET')).toBe(false)
    expect(apiKeyAllowsRoute(['read'], '/browser/sites', 'GET')).toBe(true)
    expect(apiKeyAllowsRoute(['read'], '/browser/sites', 'POST')).toBe(false)
    expect(apiKeyAllowsRoute(['read'], '/artifacts', 'GET')).toBe(true)
    expect(apiKeyAllowsRoute(['read'], '/artifacts/run', 'POST')).toBe(false)
    expect(apiKeyAllowsRoute(['read'], '/team/bots', 'GET')).toBe(true)
    expect(apiKeyAllowsRoute(['read'], '/team/bots', 'POST')).toBe(false)
    expect(apiKeyAllowsRoute(['read'], '/knowledge/search', 'GET')).toBe(true)
    expect(apiKeyAllowsRoute(['read'], '/knowledge/docs', 'POST')).toBe(false)
    expect(apiKeyAllowsRoute(['read'], '/multimodal/meetings', 'GET')).toBe(true)
    expect(apiKeyAllowsRoute(['read'], '/multimodal/tts', 'POST')).toBe(false)

    // 无关作用域（tickets / projects）严格拒绝访问上述路由
    expect(apiKeyAllowsRoute(['tickets'], '/browser/extension/tabs', 'GET')).toBe(false)
    expect(apiKeyAllowsRoute(['tickets'], '/browser/sites', 'POST')).toBe(false)
    expect(apiKeyAllowsRoute(['projects'], '/team/bots', 'GET')).toBe(false)
    expect(apiKeyAllowsRoute(['projects'], '/knowledge/search', 'GET')).toBe(false)

    // HTTP 集成验证：使用真实 director 作用域 API Key 请求 createAdminApi 路由不再被 403 拦截
    const dir = tempDir()
    const db = new DatabaseSync(':memory:')
    const apiKeys = new ApiKeyStore(dir)
    const { key } = apiKeys.create({ name: 'Chrome 伴侣扩展', scopes: ['director'] })
    const auth = new AdminAuth({ stateDir: dir, env: {} })
    auth.init()
    const plugins = new (await import('../src/plugins/registry.ts')).PluginRegistry()
    const { createBrowserPlugin } = await import('../src/browser/plugin.ts')
    plugins.register(createBrowserPlugin({
      stateDir: dir,
      db,
      origins: 'https://docs.example.invalid',
      paused: () => false,
      redact: s => s,
      session: () => ({ channel: 'web', userId: 'console' }),
    }))
    const api = createAdminApi({
      host: {
        overview: () => ({} as OverviewFacts),
        listTickets: () => ({ items: [], total: 0 }),
        listSecrets: () => [],
        secretRequests: () => [],
      } as unknown as AdminHost,
      auth,
      options: new OptionsStore(join(dir, 'options.json'), defaultOptions({})),
      ledger: new Ledger(db),
      events: new EventLog(db),
      plugins,
      apiKeys,
    })
    const server = createAdminServer({ api, staticHandler: () => false, port: 0 })
    servers.push(server)
    const { port } = await server.listen()
    const base = `http://127.0.0.1:${port}`
    const authHeaders = { Authorization: `Bearer ${key}`, 'content-type': 'application/json' }

    const syncRes = await fetch(`${base}/api/browser/extension/tabs`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        tabs: [{ tabId: 7, title: 'Docs', url: 'https://docs.example.invalid/a', origin: 'https://docs.example.invalid', active: true, trusted: true }],
      }),
    })
    expect(syncRes.status).toBe(200)

    const siteRes = await fetch(`${base}/api/browser/sites`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ origin: 'https://api.example.invalid', source: 'chrome_extension' }),
    })
    expect(siteRes.status).toBe(200)

    const cmdRes = await fetch(`${base}/api/browser/extension/commands`, { headers: { Authorization: `Bearer ${key}` } })
    expect(cmdRes.status).toBe(200)

    const forbiddenSecrets = await fetch(`${base}/api/secrets`, { headers: { Authorization: `Bearer ${key}` } })
    expect(forbiddenSecrets.status).toBe(403)
    const forbiddenLogin = await fetch(`${base}/api/browser/login`, { method: 'POST', headers: authHeaders, body: '{}' })
    expect(forbiddenLogin.status).toBe(403)
  })
})

describe('auth.generated alert link points to #/settings/account', () => {
  it('returns #/settings/account when using generated password', async () => {
    const dir = tempDir()
    const db = new DatabaseSync(':memory:')
    const ledger = new Ledger(db)
    const events = new EventLog(db)
    const store = new OptionsStore(join(dir, 'options.json'), defaultOptions({}))
    const auth = new AdminAuth({ stateDir: dir, env: {} })
    const init = auth.init()
    expect(init.generated).toBe(true)

    const overviewFacts: OverviewFacts = {
      paused: false,
      acceptMode: 'auto',
      slots: { used: 0, max: 2, reservedForPerson: 1 },
      tickets: { open: 0, running: 0, needsPerson: 0, endedToday: 0 },
      host: { load1: 0, cpuCount: 4, memUsedPct: 30, diskFreeGb: 20 },
      upstream: { ok: true, model: 'test/m', provider: 'test' },
      attentionTickets: [],
    }
    const fakeHost = {
      overview: () => overviewFacts,
      info: () => ({ uptimeSec: 1, version: '0.1.0', startedAt: new Date().toISOString(), stateDir: dir }),
      listTickets: () => ({ items: [], total: 0 }),
    } as unknown as AdminHost

    const api = createAdminApi({ auth, host: fakeHost, ledger, events, options: store })
    const server = createAdminServer({ api, staticHandler: createStaticHandler(dir), port: 0 })
    servers.push(server)
    const { port } = await server.listen()

    const loginRes = await fetch(`http://127.0.0.1:${port}/api/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-sa-request': '1' },
      body: JSON.stringify({ password: init.plaintext }),
    })
    expect(loginRes.status).toBe(200)
    const cookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0]!

    const res = await fetch(`http://127.0.0.1:${port}/api/overview`, {
      headers: { cookie },
    })
    expect(res.status).toBe(200)
    const body = await res.json() as { alerts: Array<{ code: string; link?: string }> }
    const genAlert = body.alerts.find(a => a.code === 'auth.generated')
    expect(genAlert).toBeDefined()
    expect(genAlert?.link).toBe('#/settings/account')
    db.close()
  })
})

describe('workbench fleet diffStats TTL cache and invalidation', () => {
  async function callRoute(deps: AdminRouteDeps, method: string, pathAndQuery: string, body?: unknown) {
    const rawBody = body === undefined ? '' : JSON.stringify(body)
    const req = Readable.from(rawBody ? [Buffer.from(rawBody)] : []) as unknown as IncomingMessage
    req.method = method
    req.url = `/api${pathAndQuery}`
    req.headers = body === undefined ? {} : { 'content-type': 'application/json' }

    let statusCode = 0
    let payload = ''
    const res = {
      writeHead(code: number) { statusCode = code; return this },
      setHeader() { return this },
      end(chunk?: unknown) { if (chunk) payload += String(chunk); return this },
    } as unknown as ServerResponse

    const url = new URL(`http://127.0.0.1${pathAndQuery}`)
    const handled = await handleWorkbenchRoutes(deps, { req, res, url, method, route: url.pathname })
    return { handled, statusCode, json: payload ? JSON.parse(payload) : null }
  }

  it('caches ticketDiff within TTL, refreshes on updatedAt change, and invalidates on steer', async () => {
    const ticketId = `t_cache_${Date.now()}`
    let updatedAt = '2026-12-08T00:00:00.000Z'
    const ticketDiff = vi.fn(async () => ({
      available: true,
      files: [{ path: 'a.ts', status: 'M', additions: 5, deletions: 2 }],
    }))

    const deps = {
      host: {
        overview: () => ({ runningSteps: [] }),
        listTickets: (q: { status?: string }) => q.status === 'open'
          ? {
            items: [{
              id: ticketId,
              title: '缓存测试工单',
              status: 'open',
              stage: 'running',
              needsPerson: false,
              costUsd: 0.1,
              turns: 1,
              createdAt: updatedAt,
              updatedAt,
            }],
            total: 1,
          }
          : { items: [], total: 0 },
        ticket: () => ({ id: ticketId, status: 'open', title: '缓存测试工单', stage: 'running', updatedAt }),
        replyTicket: vi.fn(),
      },
      events: { add: vi.fn() },
      projects: {
        ticketProject: () => ({ projectId: 'p_demo', projectName: 'Demo', mode: 'worktree', branch: 'feat/test' }),
        ticketDiff,
      },
      multiRunner: {
        getRunnerMeta: () => ({ runnerId: 'pi' }),
        isRunning: () => false,
      },
      runners: { list: () => [] },
    } as unknown as AdminRouteDeps

    // 连续两次请求：第二次应命中 5s 缓存
    const r1 = await callRoute(deps, 'GET', '/workbench/fleet')
    expect(r1.handled).toBe(true)
    expect(r1.statusCode).toBe(200)
    expect(r1.json.items[0].diffStats).toEqual({ files: 1, added: 5, removed: 2 })
    expect(ticketDiff).toHaveBeenCalledTimes(1)

    const r2 = await callRoute(deps, 'GET', '/workbench/fleet')
    expect(r2.statusCode).toBe(200)
    expect(ticketDiff).toHaveBeenCalledTimes(1)

    // 工单 updatedAt 推进后自动刷新
    updatedAt = '2026-12-08T00:00:02.000Z'
    const r3 = await callRoute(deps, 'GET', '/workbench/fleet')
    expect(r3.statusCode).toBe(200)
    expect(ticketDiff).toHaveBeenCalledTimes(2)

    // 触发 steer 后缓存主动失效，即使 updatedAt 未变也会重新计算 diff
    const steerRes = await callRoute(deps, 'POST', `/workbench/tickets/${ticketId}/steer`, { text: '调整样式', mode: 'steer' })
    expect(steerRes.statusCode).toBe(200)
    const r4 = await callRoute(deps, 'GET', '/workbench/fleet')
    expect(r4.statusCode).toBe(200)
    expect(ticketDiff).toHaveBeenCalledTimes(3)
  })

  it('deduplicates concurrent in-flight ticketDiff calls and isolates cache per AdminHost', async () => {
    const sharedTicketId = 't_shared_id_1'
    const updatedAt = '2026-12-08T00:05:00.000Z'
    let resolveSlowDiff!: (v: unknown) => void
    const slowDiff = vi.fn(() => new Promise(res => { resolveSlowDiff = res }))

    const makeDeps = (diffFn: ReturnType<typeof vi.fn>) => ({
      host: {
        overview: () => ({ runningSteps: [], slots: { used: 1, max: 3 } }),
        listTickets: (q: { status?: string }) => q.status === 'open'
          ? {
            items: [{
              id: sharedTicketId,
              title: '并发去重测试',
              status: 'open',
              stage: 'running',
              needsPerson: false,
              costUsd: 0,
              turns: 1,
              createdAt: updatedAt,
              updatedAt,
            }],
            total: 1,
          }
          : { items: [], total: 0 },
      },
      events: { add: vi.fn() },
      projects: {
        ticketProject: () => ({ id: 'p_demo', name: 'Demo', mode: 'worktree' }),
        ticketDiff: diffFn,
      },
      multiRunner: { getRunnerMeta: () => ({ runnerId: 'pi' }) },
      runners: { list: () => [] },
    } as unknown as AdminRouteDeps)

    const depsA = makeDeps(slowDiff)
    // 并发两次 GET /workbench/fleet，只应触发 1 次 ticketDiff
    const p1 = callRoute(depsA, 'GET', '/workbench/fleet')
    const p2 = callRoute(depsA, 'GET', '/workbench/fleet')
    await new Promise(r => setTimeout(r, 15))
    expect(slowDiff).toHaveBeenCalledTimes(1)
    resolveSlowDiff({ available: true, files: [{ path: 'x.ts', status: 'M', additions: 3, deletions: 1 }] })
    const [res1, res2] = await Promise.all([p1, p2])
    expect(res1.json.items[0].diffStats).toEqual({ files: 1, added: 3, removed: 1 })
    expect(res2.json.items[0].diffStats).toEqual({ files: 1, added: 3, removed: 1 })

    // 另一独立 host 实例即便存在相同 ticketId 也不应串用 hostA 缓存
    const diffB = vi.fn(async () => ({
      available: true,
      files: [{ path: 'y.ts', status: 'A', additions: 9, deletions: 0 }],
    }))
    const depsB = makeDeps(diffB)
    const resB = await callRoute(depsB, 'GET', '/workbench/fleet')
    expect(diffB).toHaveBeenCalledTimes(1)
    expect(resB.json.items[0].diffStats).toEqual({ files: 1, added: 9, removed: 0 })
  })
})

describe('hub/launch runner validation', () => {
  it('rejects unknown runnerId with 400 AdminError', async () => {
    const rawBody = JSON.stringify({ prompt: '测试未知引擎校验', runnerId: 'nonexistent-engine' })
    const req = Readable.from([Buffer.from(rawBody)]) as unknown as IncomingMessage
    req.method = 'POST'
    req.url = '/api/hub/launch'
    req.headers = { 'content-type': 'application/json' }
    const res = { writeHead() { return this }, setHeader() { return this }, end() { return this } } as unknown as ServerResponse
    const deps = {
      host: { createTicket: vi.fn() },
      events: { add: vi.fn() },
      runners: { get: (id: string) => (id === 'codex' ? { id } : undefined), list: () => [] },
      store: { getPublic: () => ({ mcp: { servers: [] } }) },
    } as unknown as AdminRouteDeps

    const url = new URL('http://127.0.0.1/hub/launch')
    await expect(handleHubRoutes(deps, { req, res, url, method: 'POST', route: '/hub/launch' }))
      .rejects.toThrow(AdminError)
    expect(deps.host.createTicket).not.toHaveBeenCalled()
  })
})
