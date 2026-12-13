import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAdminApi } from '../src/admin/api.ts'
import { ApiKeyStore } from '../src/admin/api-keys.ts'
import { AdminAuth } from '../src/admin/auth.ts'
import type { AdminHost } from '../src/admin/host.ts'
import { OptionsStore, defaultOptions } from '../src/admin/options.ts'
import { EventLog } from '../src/ledger/events.ts'
import { Ledger } from '../src/ledger/ledger.ts'
import { ExternalMcpManager } from '../src/mcp/external.ts'
import type { McpConnectionSnapshot } from '../src/shared/mcp-connections.ts'

const app = { id: 'docs', name: '个人文档', url: 'https://fixture.invalid/private?api_key=NO_ECHO',
  headers: { Authorization: 'Bearer NO_ECHO' }, env: { TOKEN: 'NO_ECHO' }, args: ['NO_ECHO'] }
const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close()
  vi.unstubAllEnvs()
})

async function setup() {
  vi.stubEnv('SA_DEV_AUTO_AUTH', '0')
  const dir = mkdtempSync(join(tmpdir(), 'ghosyn-mcp-test-'))
  const db = new DatabaseSync(':memory:')
  const options = new OptionsStore(join(dir, 'options.json'), defaultOptions({}))
  options.updateMcp({ enabled: true, servers: [app, { id: 'off', name: '停用', enabled: false },
    { id: 'broken', name: '未填写' }, { id: 'local', name: '本机服务', transport: 'stdio', command: 'NO_ECHO' }] })
  const apiKeys = new ApiKeyStore(dir)
  const reader = apiKeys.create({ name: 'reader', scopes: ['read', 'tickets', 'director'] }).key
  const requests: string[] = []
  const state = { http: 200, notice: 204, wait: undefined as Promise<void> | undefined, tools: [{ name: 'NO_ECHO', description: 'NO_ECHO' }] as unknown, init: true }
  const externalMcp = new ExternalMcpManager({ fetch: async (_input, init) => {
    const { id, method } = JSON.parse(String(init?.body))
    requests.push(method)
    if (state.wait) await state.wait
    if (state.http !== 200) return new Response('NO_ECHO', { status: state.http })
    if (method === 'notifications/initialized') return new Response(null, { status: state.notice })
    const result = method === 'initialize' ? (state.init ? { serverInfo: { name: 'NO_ECHO' } } : null) : { tools: state.tools }
    return Response.json({ jsonrpc: '2.0', id, result })
  } })
  const api = createAdminApi({ host: {} as AdminHost, options, ledger: new Ledger(db), events: new EventLog(db),
    auth: new AdminAuth({ stateDir: dir }), apiKeys, cliToken: 'owner-fixture', externalMcp })
  const server = createServer((req, res) => { void api(req, res) })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  cleanup.push(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()))
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const address = server.address() as { port: number }
  const send = (body?: unknown, token = 'owner-fixture', suffix = 'status') =>
    fetch('http://127.0.0.1:' + address.port + '/api/settings/mcp/' + suffix, {
      headers: { authorization: token && 'Bearer ' + token, 'content-type': 'application/json' },
      ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
    })
  const first = async () => {
    const r = await send()
    expect(r.status).toBe(200)
    const text = await r.text()
    expect(text).not.toMatch(/NO_ECHO|fixture.invalid|Authorization|headers|command|envKeys|args/)
    return JSON.parse(text).servers[0]
  }
  return { options, requests, state, reader, externalMcp, first, send }
}

describe('MCP 能力中心：只读快照与单项重试', () => {
  it('访客、普通密钥不能读取或启动；禁用、配置不全和本机未确认均不探测', async () => {
    const { send, reader, requests, options, first } = await setup()
    expect((await send(undefined, '')).status).toBe(401)
    expect((await send(undefined, reader)).status).toBe(403)
    expect((await send({}, reader)).status).toBe(403)
    const item = await first()
    expect(item.last).toBeUndefined()
    const { servers } = await (await send()).json() as McpConnectionSnapshot
    expect(servers[1]!.blocked).toBe('disabled')
    expect(servers[2]!.blocked).toBe('incomplete')
    const body = { serverId: 'docs', revision: item.revision }
    for (const serverId of ['off', 'broken', 'missing']) expect((await send({ ...body, serverId })).status).toBe(409)
    expect((await send({ serverId: 'local', revision: servers[3]!.revision })).status).toBe(409)
    expect((await send({ ...body, server: app })).status).toBe(400)
    options.updateMcp({ enabled: false })
    expect((await send(body)).status).toBe(409)
    expect(requests).toEqual([])
  })

  it('只握手和列工具，页面重读保留状态，凭据或地址变化后旧按钮失效', async () => {
    const { first, send, requests, options } = await setup()
    const body = { serverId: 'docs', revision: (await first()).revision }
    const response = await send(body)
    expect(response.status).toBe(200)
    expect(await response.text()).not.toContain('NO_ECHO')
    expect((await first()).last).toMatchObject({ source: 'manual', toolCount: 1, checkedAt: expect.any(String) })
    expect(requests).toEqual(['initialize', 'notifications/initialized', 'tools/list'])
    options.updateMcp({ servers: [{ ...app, headers: { Authorization: 'Bearer changed' } }] })
    expect((await send(body)).status).toBe(409)
    expect((await first()).last).toBeUndefined()
    options.updateMcp({ servers: [app, app] })
    expect((await first()).blocked).toBe('duplicate')
    expect((await send(body)).status).toBe(409)
    expect(requests).toHaveLength(3)
  })

  it('确认后才启动本地模拟 stdio 进程，握手并读取列表，重启实例不沿用检查记录', async () => {
    const { first, send, options } = await setup()
    const script = [
      "require('readline').createInterface({input:process.stdin}).on('line',line=>{",
      "const {id,method}=JSON.parse(line); if(!id)return;",
      "const result=method==='initialize'?{}:method==='tools/list'?{tools:[{name:'local'}]}:null;",
      "console.log(JSON.stringify({jsonrpc:'2.0',id,result}))})",
    ].join('')
    options.updateMcp({ servers: [{ id: 'local', name: '本机模拟', transport: 'stdio', command: process.execPath, args: ['-e', script] }] })
    const body = { serverId: 'local', revision: (await first()).revision }
    expect((await send(body)).status).toBe(409)
    expect((await send({ ...body, confirmLocal: true })).status).toBe(200)
    expect((await first()).last).toMatchObject({ source: 'manual', toolCount: 1 })
    const restarted = new ExternalMcpManager().connections.snapshot(options.get().mcp).servers[0]!
    expect(restarted.last).toBeUndefined()
    expect(restarted.revision).not.toBe(body.revision)
  })

  it('授权失败、权限不足和空目录均不同；错误文本、响应内容不在快照中', async () => {
    const { first, send, state } = await setup()
    const body = { serverId: 'docs', revision: (await first()).revision }
    for (const [http, issue] of [[401, 'auth'], [403, 'forbidden'], [502, 'failed']] as const) {
      state.http = http
      expect(await (await send(body)).text()).not.toContain('NO_ECHO')
      expect((await first()).last.issue).toBe(issue)
    }
    state.http = 200
    state.notice = 500
    await send(body)
    expect((await first()).last.issue).toBe('failed')
    state.notice = 204
    state.tools = []
    await send(body)
    expect((await first()).last.toolCount).toBe(0)
    state.tools = 'not an array'
    await send(body)
    expect((await first()).last.issue).toBe('invalid')
    state.init = false
    await send(body)
    expect((await first()).last.issue).toBe('invalid')
  })

  it('同一项检查中禁止重入，检查期间更换地址后不沿用旧结果', async () => {
    const { first, state, send, requests, options } = await setup()
    const body = { serverId: 'docs', revision: (await first()).revision }
    let finish!: () => void
    state.wait = new Promise<void>(resolve => { finish = resolve })
    const pending = send(body)
    try {
      await vi.waitFor(() => expect(requests).toEqual(['initialize']))
      expect((await first()).pending).toBe(true)
      expect((await send(body)).status).toBe(409)
      options.updateMcp({ servers: [{ ...app, url: 'https://other.invalid/mcp' }] })
      expect((await first()).revision).not.toBe(body.revision)
    } finally { finish() }
    expect((await pending).status).toBe(409)
    expect((await first()).last).toBeUndefined()
  })

  it('记录现有角色发现和设置里按编号的手动探测，未保存的临时测试不污染历史', async () => {
    const { first, send, state, externalMcp, options, requests } = await setup()
    await externalMcp.discoverAll([options.get().mcp.servers[0]!], 'director')
    expect((await first()).last).toMatchObject({ source: 'discovery', toolCount: 1 })
    state.http = 401
    await send({ server: app }, undefined, 'test')
    expect((await first()).last.source).toBe('discovery')
    await send({ serverId: 'docs' }, undefined, 'test')
    expect((await first()).last).toMatchObject({ source: 'manual', issue: 'auth' })
    expect(requests).not.toContain('tools/call')
  })
})
