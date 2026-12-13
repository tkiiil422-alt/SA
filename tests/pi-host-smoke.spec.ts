/** Exercise the real host launcher, not a mock spawn: local Pi shim → gateway → stub provider → MCP. */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { parseConfig } from '../src/config.ts'
import { DevEnvService } from '../src/executor/dev-env.ts'
import { ProjectHistory } from '../src/projects/history.ts'
import { createRuntime, type Runtime } from '../src/runtime.ts'

/** Absolute shim paths keep the machine's actual Pi installation out of this test. */
function makePi(root: string): string {
  const file = join(root, 'fixture.mjs')
  writeFileSync(file, String.raw`
    import { readFileSync, writeFileSync, existsSync } from 'node:fs'
    import { join, dirname, delimiter, sep } from 'node:path'
    import { fileURLToPath } from 'node:url'
    const root = dirname(fileURLToPath(import.meta.url))
    const env = process.env
    const cwd = process.cwd()
    if (![cwd, env.SA_OUTPUT_DIR, env.PI_CODING_AGENT_DIR].every(p => p?.startsWith(root + sep))) throw Error('not a fixture path')
    const config = name => JSON.parse(readFileSync(join(env.PI_CODING_AGENT_DIR, name), 'utf8'))
    const provider = config('models.json').providers['sa-default']
    const mcp = config('mcp.json').mcpServers.superagent
    if ([provider.baseUrl, env.SA_MCP_URL].some(url => new URL(url).hostname !== '127.0.0.1')) throw Error('not loopback')
    const res = await fetch(provider.baseUrl + '/chat/completions', {
      method: 'POST', redirect: 'error',
      headers: { authorization: 'Bearer ' + env.SA_TICKET_TOKEN, 'content-type': 'application/json' },
      body: JSON.stringify({ model: provider.models[0].id, messages: [{ role: 'user', content: 'fixture' }] }),
    })
    const marker = existsSync('marker.txt') ? readFileSync('marker.txt', 'utf8') : 'plain'
    const bucket = join(env.npm_config_cache, 'fixture-hit')
    const cacheHit = existsSync(bucket) && readFileSync(bucket, 'utf8') === 'warm'
    if (!cacheHit && bucket.startsWith(root + sep)) writeFileSync(bucket, 'warm')
    writeFileSync(join(env.SA_OUTPUT_DIR, 'receipt.json'), JSON.stringify({
      cwd, marker, workspace: env.SA_WORKSPACE, home: env.HOME, config: env.PI_CODING_AGENT_DIR,
      cacheHit, cache: env.SA_SHARED_CACHE_DIR, npm: env.npm_config_cache, tools: env.SA_SHARED_TOOLS_DIR,
      binOnPath: env.PATH.split(delimiter).includes(env.SA_SHARED_BIN_DIR),
      granted: env.DEMO_SERVICE_KEY === 'synthetic-grant', leaked: Boolean(env.DEEPSEEK_API_KEY || env.DEMO_UNGRANTED || env.SA_VAULT_KEY),
      args: process.argv.slice(2, 4), mcp: mcp.url === env.SA_MCP_URL,
      provider: res.ok && (await res.json()).choices[0].message.content,
    }))
    process.env.FAKE_PI_REPORT_READY = '1'
    await import(${JSON.stringify(new URL('./fixtures/fake-pi.mjs', import.meta.url).href)})
  `)
  const win = process.platform === 'win32'
  const launcher = join(root, win ? 'pi.cmd' : 'pi')
  writeFileSync(launcher, win ? '@node "%dp0%\\fixture.mjs" %*\r\n' : '#!/usr/bin/env node\nimport("./fixture.mjs")\n', { mode: 0o755 })
  return launcher
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

it('runs host Pi in the selected project, shares tools and cache, and scopes grants, config and output to each ticket', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sa pi host-')))
  const stateDir = join(root, 'state')
  const workspaces = join(root, 'workspaces')
  const library = join(root, 'library')
  const cache = join(root, 'cache')
  const tools = join(root, 'tools')
  const home = join(root, 'home')
  const custom = join(root, 'custom project')
  const calls: boolean[] = []
  const provider = createServer((req, res) => {
    req.resume()
    calls.push(req.headers.authorization === 'Bearer mock-provider-key' && !!req.url?.endsWith('/chat/completions'))
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'mock-ok' } }] }))
  })
  let runtime: Runtime | undefined
  try {
    await new Promise<void>(ready => provider.listen(0, '127.0.0.1', ready))
    const address = provider.address()
    if (!address || typeof address === 'string') throw Error('no mock provider port')
    for (const dir of [home, custom, join(cache, 'npm'), join(tools, 'bin')]) mkdirSync(dir, { recursive: true })
    // No image probes, git snapshots, user settings, credentials or production state.
    const probe = vi.spyOn(DevEnvService.prototype, 'status').mockRejectedValue(new Error('no container probes'))
    vi.spyOn(ProjectHistory.prototype, 'snapshot').mockResolvedValue('mock-snapshot')
    vi.spyOn(ProjectHistory.prototype, 'resolve').mockResolvedValue(undefined)
    for (const key of Object.keys(process.env)) {
      if (/^(SA_|FAKE_PI_)/i.test(key)) vi.stubEnv(key, undefined)
    }
    const env = {
      HOME: home, USERPROFILE: home, SA_BACKUP_DIR: join(root, 'backups'), SA_WORKSPACE_ROOT: workspaces,
      SA_PROJECTS_ROOT: library, SA_TOOLS_ROOT: tools, SA_CACHE_ROOT: cache, SA_DEV_MIRRORS: '0',
      SA_DEEPSEEK_UPSTREAM: 'http://127.0.0.1:' + address.port, DEEPSEEK_API_KEY: 'mock-provider-key',
      SA_VAULT_KEY: Buffer.alloc(32, 7).toString('base64'), DEMO_UNGRANTED: 'not-authorized',
    }
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value)
    runtime = await createRuntime(parseConfig({
      stateDir, launcher: { command: makePi(root), args: ['--mode', 'rpc', '--no-approve'] },
    }))
    const rt = runtime
    const token = readFileSync(join(stateDir, 'cli-token'), 'utf8').trim()
    const post = async (path: string, body: object, status = 200) => {
      const response = await fetch(rt.adminUrl + '/api' + path, {
        method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', 'x-sa-request': '1' },
        body: JSON.stringify(body),
      })
      expect(response.status, path).toBe(status)
      return await response.json() as Record<string, string>
    }
    await post('/secrets', { name: 'DEMO_SERVICE_KEY', value: 'synthetic-grant' })
    await post('/tickets', { text: 'blocked', runnerId: 'pi', customDir: stateDir }, 400)
    const original = join(library, '.imports', 'sample')
    mkdirSync(original, { recursive: true })
    writeFileSync(join(original, 'marker.txt'), 'library')
    writeFileSync(join(original, 'AGENTS.md'), 'keep project instructions')
    // The independent Goal command must see the same cwd and cache without the worker's grant or token.
    writeFileSync(join(original, 'check.cjs'), `
      const assert = require('node:assert/strict')
      const { readFileSync } = require('node:fs')
      const { join } = require('node:path')
      const env = process.env
      const receipt = JSON.parse(readFileSync(join(env.SA_WORKSPACE_OUTPUT_DIR, 'receipt.json'), 'utf8'))
      assert.equal(process.cwd(), receipt.cwd)
      assert.equal(env.npm_config_cache, receipt.npm)
      assert.equal(readFileSync(join(env.npm_config_cache, 'fixture-hit'), 'utf8'), 'warm')
      assert.ok(!env.SA_TICKET_TOKEN && !env.SA_MCP_URL && !env.PI_CODING_AGENT_DIR && !env.DEMO_SERVICE_KEY && !env.DEEPSEEK_API_KEY)
      console.log('checker-ok')
    `)
    writeFileSync(join(custom, 'marker.txt'), 'custom')
    const projectId = (await post('/projects/import', { path: original, name: 'sample' })).projectId!
    const tree = join(library, projectId, 'tree')
    const homes = new Set<string>()
    for (const mode of ['copy', 'custom', 'direct', 'plain']) {
      const opts = mode === 'custom' ? { customDir: custom } : mode === 'plain' ? {} : { projectId, projectMode: mode }
      const id = (await post('/tickets', {
        text: 'fixture ' + mode, runnerId: 'pi', collab: false, ...opts, secrets: mode === 'copy' ? ['DEMO_SERVICE_KEY'] : [],
        ...(mode === 'copy' ? { goal: { text: 'verify host', mode: 'commands', commands: ['node check.cjs'], maxRounds: 1 } } : {}),
      })).ticketId!
      const ws = join(workspaces, id)
      const cwd = mode === 'custom' ? custom : mode === 'direct' ? tree : mode === 'copy' ? join(ws, 'project') : ws
      await expect.poll(() => {
        const ticket = rt.ticket(id)
        return ticket?.ended?.outcome ?? ticket?.latestReport?.summary ?? ticket?.stage
      }, { timeout: 8000, message: 'Pi ' + mode }).toBe('completed')
      if (mode === 'copy') {
        expect(rt.goals.view(id)?.last?.commands[0]).toMatchObject({ code: 0, tail: expect.stringContaining('checker-ok') })
      }
      const receipt = JSON.parse(readFileSync(join(ws, 'output', 'receipt.json'), 'utf8'))
      expect(receipt).toMatchObject({
        cwd, workspace: ws, config: join(stateDir, 'pi-config', id), args: ['--mode', 'rpc'],
        marker: ['custom', 'plain'].includes(mode) ? mode : 'library', mcp: true, provider: 'mock-ok',
        granted: mode === 'copy', leaked: false, cache, npm: join(cache, 'npm'), tools, binOnPath: true,
        cacheHit: mode !== 'copy',
      })
      expect(receipt.home).not.toBe(home)
      homes.add(receipt.home)
      for (const file of ['models.json', 'mcp.json']) {
        const config = readFileSync(join(receipt.config, file), 'utf8')
        expect(config).toContain('${SA_TICKET_TOKEN}')
        expect(config).not.toMatch(/synthetic-grant|mock-provider-key/)
      }
    }
    expect(probe).not.toHaveBeenCalled()
    expect(homes.size).toBe(4)
    expect(calls).toEqual([true, true, true, true])
    for (const dir of [tree, custom]) expect(existsSync(join(dir, 'receipt.json'))).toBe(false)
    expect(readFileSync(join(tree, 'marker.txt'), 'utf8')).toBe('library')
    expect(readFileSync(join(tree, 'AGENTS.md'), 'utf8')).toBe('keep project instructions')
    expect(readFileSync(join(custom, 'marker.txt'), 'utf8')).toBe('custom')
  } finally {
    await runtime?.stop('host-pi-smoke')
    provider.closeAllConnections()
    await new Promise<void>(resolve => provider.close(() => resolve()))
    rmSync(root, { force: true, recursive: true, maxRetries: 5 })
  }
}, 40_000)
