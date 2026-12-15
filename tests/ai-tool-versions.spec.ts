import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { parseConfig } from '../src/config.ts'
import {
  AI_TOOL_CATALOG,
  AiToolVersionError,
  AiToolVersionService,
  buildToolEnv,
} from '../src/executor/ai-tool-versions.ts'
import type { Runner } from '../src/executor/pi-versions.ts'
import { createRuntime, type Runtime } from '../src/runtime.ts'

const dirs: string[] = []
const cleanups: Array<() => Promise<void> | void> = []

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

const until = async (cond: () => boolean) => {
  for (let i = 0; i < 120 && !cond(); i++) {
    await new Promise(r => setTimeout(r, 10))
  }
}

afterEach(async () => {
  while (cleanups.length) {
    try { await cleanups.pop()!() } catch { /* ignore */ }
  }
  while (dirs.length) {
    rmSync(dirs.pop()!, { recursive: true, force: true })
  }
})

function buildMockRegistryFetch(
  packages: Record<string, { latest: string; versions: string[] }>,
  opts: { failPrimary?: boolean; logUrls?: string[] } = {},
): typeof fetch {
  return (async (input: string | URL) => {
    const url = String(input)
    opts.logUrls?.push(url)
    if (opts.failPrimary && url.startsWith('https://registry.npmjs.org')) {
      throw new Error('ECONNRESET')
    }
    const entry = AI_TOOL_CATALOG.find(item => url.includes(encodeURIComponent(item.pkg)) || url.includes(item.pkg.replace('/', '%2f')))
    if (!entry) return new Response('{}', { status: 404 })
    const meta = packages[entry.pkg]
    if (!meta) return new Response('{}', { status: 404 })
    return new Response(JSON.stringify({
      'dist-tags': { latest: meta.latest },
      versions: Object.fromEntries(meta.versions.map(v => [v, {}])),
      time: Object.fromEntries(meta.versions.map(v => [v, '2026-12-01T00:00:00.000Z'])),
    }), { status: 200, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch
}

describe('buildToolEnv & AiToolVersionService', () => {
  it('strips secrets and control-plane env vars while prepending user global bin dirs to PATH', () => {
    const home = join('/home', 'tester')
    const env = buildToolEnv(home, {
      PATH: '/usr/bin:/bin',
      HOME: '/ignored',
      HTTPS_PROXY: 'http://127.0.0.1:7897',
      HTTP_PROXY: 'http://127.0.0.1:7897',
      NO_PROXY: 'localhost,127.0.0.1',
      npm_config_registry: 'https://registry.npmmirror.com',
      SA_ADMIN_TOKEN: 'secret-sa-token',
      SA_DIRECTOR_PASS: 'secret-pass',
      OPENAI_API_KEY: 'sk-test-1234',
      ANTHROPIC_API_KEY: 'sk-ant-test',
      FEISHU_APP_SECRET: 'feishu-secret',
      QQ_BOT_TOKEN: 'qq-token',
      SMTP_PASSWORD: 'mail-password',
      SSH_PRIVATE_KEY: '-----BEGIN OPENSSH PRIVATE KEY-----',
    })

    expect(env.HOME).toBe(home)
    expect(env.NO_COLOR).toBe('1')
    expect(env.HTTPS_PROXY).toBe('http://127.0.0.1:7897')
    expect(env.HTTP_PROXY).toBe('http://127.0.0.1:7897')
    expect(env.NO_PROXY).toBe('localhost,127.0.0.1')
    expect(env.npm_config_registry).toBe('https://registry.npmmirror.com')

    for (const leakedKey of [
      'SA_ADMIN_TOKEN',
      'SA_DIRECTOR_PASS',
      'OPENAI_API_KEY',
      'ANTHROPIC_API_KEY',
      'FEISHU_APP_SECRET',
      'QQ_BOT_TOKEN',
      'SMTP_PASSWORD',
      'SSH_PRIVATE_KEY',
    ]) {
      expect(env[leakedKey]).toBeUndefined()
    }

    const parts = env.PATH!.split(delimiter)
    expect(parts[0]).toBe(join(home, '.local', 'bin'))
    expect(parts).toContain(join(home, 'superagent-tools', 'bin'))
    expect(parts).toContain(join(home, 'superagent-tools', 'npm', 'bin'))
    expect(parts).toContain(join(home, '.npm-global', 'bin'))
    expect(parts.indexOf('/usr/local/bin')).toBeGreaterThanOrEqual(0)
    expect(parts.indexOf('/usr/local/bin')).toBeLessThan(parts.length - 1)
    expect(parts.filter(p => p === '/usr/local/bin')).toHaveLength(1)
  })

  it('probes 4 AI CLIs, config directories, and falls back to npmmirror when official npm fails', async () => {
    const home = tempDir('sa-aitools-home-')
    mkdirSync(join(home, '.claude'), { recursive: true })
    mkdirSync(join(home, '.codex'), { recursive: true })
    mkdirSync(join(home, '.pi'), { recursive: true })

    const fetchUrls: string[] = []
    const versionCalls: string[] = []
    const binMap: Record<string, string | undefined> = {
      npm: '/usr/local/bin/npm',
      claude: join(home, '.local', 'bin', 'claude'),
      codex: join(home, '.local', 'bin', 'codex'),
      pi: join(home, '.local', 'bin', 'pi'),
      opencode: undefined,
    }

    const run: Runner = async (file, args) => {
      if (file.endsWith('npm') && args[0] === 'prefix' && args[1] === '-g') {
        return { code: 0, out: `${join(home, '.local')}\n` }
      }
      if (args[0] === '--version') {
        versionCalls.push(file)
        if (file.endsWith('claude')) return { code: 0, out: '2.1.337 (Claude Code)\n' }
        if (file.endsWith('codex')) return { code: 0, out: 'codex-cli 0.174.0\n' }
        if (file.endsWith('pi')) return { code: 0, out: '1.8.0\n' }
      }
      return { code: 127, out: 'command not found' }
    }

    const svc = new AiToolVersionService({
      homeDir: home,
      resolveBin: bin => binMap[bin],
      run,
      fallbackRegistries: ['https://registry.npmmirror.com'],
      fetch: buildMockRegistryFetch({
        '@anthropic-ai/claude-code': { latest: '2.1.340', versions: ['2.1.337', '2.1.340'] },
        '@openai/codex': { latest: '0.175.0', versions: ['0.174.0', '0.175.0'] },
        '@earendil-works/pi-coding-agent': { latest: '1.8.0', versions: ['1.7.9', '1.8.0'] },
        'opencode-ai': { latest: '0.3.12', versions: ['0.3.10', '0.3.12'] },
      }, { failPrimary: true, logUrls: fetchUrls }),
    })

    const status = await svc.status()
    expect(status.npmPrefix).toBe(join(home, '.local'))
    expect(status.tools).toHaveLength(5)
    expect(fetchUrls.some(u => u.startsWith('https://registry.npmjs.org'))).toBe(true)
    expect(fetchUrls.some(u => u.startsWith('https://registry.npmmirror.com'))).toBe(true)
    // 二进制工具 agy 不应发 npm registry 请求
    expect(fetchUrls.some(u => u.includes('antigravity') || u.includes('agy'))).toBe(false)

    const byId = new Map(status.tools.map(t => [t.id, t]))
    expect(byId.get('claude-code')).toMatchObject({
      installed: true,
      version: '2.1.337',
      configured: true,
      latest: '2.1.340',
      upgrade: '2.1.340',
    })
    expect(byId.get('codex')).toMatchObject({
      installed: true,
      version: '0.174.0',
      configured: true,
      latest: '0.175.0',
      upgrade: '0.175.0',
    })
    expect(byId.get('pi-cli')).toMatchObject({
      installed: true,
      version: '1.8.0',
      configured: true,
      latest: '1.8.0',
    })
    expect(byId.get('pi-cli')?.upgrade).toBeUndefined()
    expect(byId.get('opencode')).toMatchObject({
      installed: false,
      configured: false,
      latest: '0.3.12',
    })
    expect(byId.get('agy')).toMatchObject({
      installed: false,
      installKind: 'binary',
    })
    expect(byId.get('agy')?.compat?.permissionMapping.bypassPermissions).toContain('--dangerously-skip-permissions')

    // 针对单一工具 check('codex') 仅刷新 codex 缓存，不重复探测其它 3 个工具
    const beforeCheckCalls = versionCalls.length
    await svc.check('codex')
    const afterCheckCalls = versionCalls.slice(beforeCheckCalls)
    expect(afterCheckCalls).toHaveLength(1)
    expect(afterCheckCalls[0]).toContain('codex')
  })

  it('installs/upgrades with mirror-to-official fallback, enforces 409 lock, validates inputs, and verifies --version', async () => {
    const home = tempDir('sa-aitools-install-')
    let installedCodexVersion = '0.174.0'
    let releaseInstall!: () => void
    const installGate = new Promise<void>(r => { releaseInstall = r })
    const npmCalls: string[][] = []
    const notes: string[] = []

    const run: Runner = async (file, args, { onLine }) => {
      if (file.endsWith('npm') && args[0] === 'prefix') return { code: 0, out: `${join(home, '.local')}\n` }
      if (file.endsWith('npm') && args[0] === 'install') {
        npmCalls.push(args)
        if (args.some(a => a.includes('registry.npmmirror.com'))) {
          await installGate
          onLine?.('npm ERR! 503 Service Unavailable')
          return { code: 1, out: 'npm ERR! 503 Service Unavailable' }
        }
        onLine?.('added 1 package in 2s')
        installedCodexVersion = '0.175.0'
        return { code: 0, out: 'added 1 package in 2s' }
      }
      if (args[0] === '--version') {
        if (file.endsWith('codex')) return { code: 0, out: `codex-cli ${installedCodexVersion}\n` }
        if (file.endsWith('claude')) return { code: 0, out: '2.1.337 (Claude Code)\n' }
        if (file.endsWith('pi')) return { code: 0, out: '1.8.0\n' }
      }
      return { code: 127, out: 'missing' }
    }

    const svc = new AiToolVersionService({
      homeDir: home,
      resolveBin: bin => bin === 'opencode' ? undefined : `/usr/local/bin/${bin}`,
      run,
      fallbackRegistries: ['https://registry.npmmirror.com'],
      fetch: buildMockRegistryFetch({
        '@anthropic-ai/claude-code': { latest: '2.1.337', versions: ['2.1.337'] },
        '@openai/codex': { latest: '0.175.0', versions: ['0.174.0', '0.175.0'] },
        '@earendil-works/pi-coding-agent': { latest: '1.8.0', versions: ['1.8.0'] },
        'opencode-ai': { latest: '0.3.12', versions: ['0.3.12'] },
      }),
      note: (_lvl, text) => notes.push(text),
    })

    // 1. 非法 toolId / 非法版本号 / 不存在的发布版本必须被受控拒绝
    await expect(svc.startInstall('evil-tool')).rejects.toMatchObject({ status: 400 })
    await expect(svc.startInstall('codex', { version: '0.175.0; rm -rf /' })).rejects.toThrow(AiToolVersionError)
    await expect(svc.startInstall('codex', { version: '9.9.9' })).rejects.toThrow(/npm 上未找到/)

    // 2. 启动 codex 升级任务期间，并发触发第二个安装任务应抛出 409
    const started = await svc.startInstall('codex', { version: '0.175.0', mirrors: true })
    expect(started.state).toBe('running')
    expect(started.pkg).toBe('@openai/codex')

    await expect(svc.startInstall('claude-code', { version: 'latest' })).rejects.toMatchObject({
      status: 409,
    })

    // 放行镜像源失败 -> 自动回退官方源成功 -> --version 自检验证
    releaseInstall()
    await until(() => svc.jobs().find(j => j.toolId === 'codex')?.state !== 'running')

    const jobs = svc.jobs()
    const codexJob = jobs.find(j => j.toolId === 'codex')!
    expect(codexJob.state).toBe('done')
    expect(codexJob.installedVersion).toBe('0.175.0')
    expect(codexJob.log.some(line => line.includes('自动回退下一源重试'))).toBe(true)
    expect(codexJob.log.some(line => line.includes('安装后自检'))).toBe(true)
    expect(codexJob.log.some(line => line.includes('0.175.0'))).toBe(true)
    expect(npmCalls).toHaveLength(2)
    expect(npmCalls[0]).toContain('--registry=https://registry.npmmirror.com')
    expect(npmCalls[1]).toContain('--registry=https://registry.npmjs.org')

    const refreshed = await svc.status()
    const codexView = refreshed.tools.find(t => t.id === 'codex')!
    expect(codexView.version).toBe('0.175.0')
    expect(codexView.upgrade).toBeUndefined()
    expect(notes.some(n => n.includes('0.175.0'))).toBe(true)
  })

  it('supports binary tool AGY: updates via `agy update`, rejects pinned semver, and skips npm registry', async () => {
    const home = tempDir('sa-aitools-agy-')
    mkdirSync(join(home, '.antigravity'), { recursive: true })
    let agyVer = '0.9.1'
    const calls: Array<{ file: string; args: string[] }> = []

    const svc = new AiToolVersionService({
      homeDir: home,
      resolveBin: bin => bin === 'agy' ? '/usr/local/bin/agy' : undefined,
      run: async (file, args, { onLine }) => {
        calls.push({ file, args })
        if (file.endsWith('agy') && args[0] === '--version') return { code: 0, out: `agy ${agyVer}\n` }
        if (file.endsWith('agy') && args[0] === 'update') {
          agyVer = '0.9.2'
          onLine?.('Updated agy to 0.9.2')
          return { code: 0, out: 'Updated agy to 0.9.2\n' }
        }
        return { code: 1, out: 'unexpected' }
      },
      fetch: buildMockRegistryFetch({}),
    })

    const initial = await svc.status()
    const agy = initial.tools.find(t => t.id === 'agy')!
    expect(agy.installed).toBe(true)
    expect(agy.version).toBe('0.9.1')
    expect(agy.configured).toBe(true)
    expect(agy.installKind).toBe('binary')

    // 二进制工具不允许指定历史版本
    await expect(svc.startInstall('agy', { version: '0.8.0' })).rejects.toThrow(/独立二进制/)

    const job = await svc.startInstall('agy', { version: 'latest' })
    expect(job.toolId).toBe('agy')
    await until(() => svc.jobs().find(j => j.toolId === 'agy')?.state !== 'running')

    const done = svc.jobs().find(j => j.toolId === 'agy')!
    expect(done.state).toBe('done')
    expect(done.installedVersion).toBe('0.9.2')
    expect(calls.some(c => c.file.endsWith('agy') && c.args[0] === 'update')).toBe(true)
  })

  it('marks job failed if binary is missing or --version fails after npm install', async () => {
    const home = tempDir('sa-aitools-fail-')
    const svc = new AiToolVersionService({
      homeDir: home,
      resolveBin: bin => bin === 'npm' ? '/usr/local/bin/npm' : undefined,
      run: async (file, args) => {
        if (file.endsWith('npm') && args[0] === 'install') return { code: 0, out: 'ok' }
        return { code: 127, out: 'not found' }
      },
      fetch: buildMockRegistryFetch({
        '@anthropic-ai/claude-code': { latest: '2.1.337', versions: ['2.1.337'] },
        '@openai/codex': { latest: '0.175.0', versions: ['0.175.0'] },
        '@earendil-works/pi-coding-agent': { latest: '1.8.0', versions: ['1.8.0'] },
        'opencode-ai': { latest: '0.3.12', versions: ['0.3.12'] },
      }),
    })

    await svc.startInstall('opencode', { version: 'latest', mirrors: false })
    await until(() => svc.jobs()[0]?.state !== 'running')
    const job = svc.jobs()[0]!
    expect(job.state).toBe('failed')
    expect(job.error).toContain('opencode')
  })
})

describe('createRuntime /api/tools/*, API key scope & retired novel/fanqie 404s', () => {
  it('serves /api/tools/* with read vs admin API key boundaries and returns 404 for retired novel/fanqie endpoints', async () => {
    const root = tempDir('sa-aitools-rt-')
    const stateDir = join(root, 'state')
    const wsRoot = join(root, 'workspaces')
    const projRoot = join(root, 'projects')
    mkdirSync(wsRoot, { recursive: true })
    mkdirSync(projRoot, { recursive: true })

    const prevWs = process.env.SA_WORKSPACE_ROOT
    const prevProj = process.env.SA_PROJECTS_ROOT
    process.env.SA_WORKSPACE_ROOT = wsRoot
    process.env.SA_PROJECTS_ROOT = projRoot

    // 仅拦截发往 npm registry 的外网请求，确保单测离线且秒级完成；本地 HTTP 请求直通原 fetch
    const origFetch = globalThis.fetch
    const registryMock = buildMockRegistryFetch({
      '@anthropic-ai/claude-code': { latest: '2.1.340', versions: ['2.1.340'] },
      '@openai/codex': { latest: '0.175.0', versions: ['0.175.0'] },
      '@earendil-works/pi-coding-agent': { latest: '1.8.0', versions: ['1.8.0'] },
      'opencode-ai': { latest: '0.3.12', versions: ['0.3.12'] },
    })
    globalThis.fetch = ((input: string | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.startsWith('https://registry.npmjs.org') || url.startsWith('https://registry.npmmirror.com')) {
        return registryMock(input, init)
      }
      return origFetch(input, init)
    }) as typeof fetch

    cleanups.push(() => {
      globalThis.fetch = origFetch
      if (prevWs === undefined) delete process.env.SA_WORKSPACE_ROOT
      else process.env.SA_WORKSPACE_ROOT = prevWs
      if (prevProj === undefined) delete process.env.SA_PROJECTS_ROOT
      else process.env.SA_PROJECTS_ROOT = prevProj
    })

    const rt: Runtime = await createRuntime(parseConfig({
      stateDir,
      maxSlots: 2,
      operatorId: 'operator',
      launcher: { command: process.execPath, args: ['-e', 'process.exit(0)'], env: {} },
      policy: {
        policy: { sources: { cli: { allowed: [{ id: 'operator', name: 'Operator' }] } } },
        eval: { mode: 'auto' },
      },
    }))
    cleanups.push(() => rt.stop('test'))

    const cliToken = readFileSync(join(stateDir, 'cli-token'), 'utf8').trim()
    const api = async (path: string, init: RequestInit = {}, token = cliToken) => {
      const res = await origFetch(`${rt.adminUrl}/api${path}`, {
        ...init,
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          ...(init.headers ?? {}),
        },
      })
      const body = (await res.json().catch(() => ({}))) as any
      return { status: res.status, body }
    }

    // 1. /api/tools/status 返回 5 个 AI CLI 工具（含 agy）与 npmPrefix/piContainer 结构
    const st = await api('/tools/status')
    expect(st.status).toBe(200)
    expect((st.body.tools as Array<{ id: string }>).map(t => t.id)).toEqual([
      'claude-code',
      'codex',
      'pi-cli',
      'opencode',
      'agy',
    ])
    expect(st.body.piContainer).toBeDefined()

    // 2. /api/tools/jobs 与参数校验、/api/pi/status 兼容保留
    const jobsRes = await api('/tools/jobs')
    expect(jobsRes.status).toBe(200)
    expect(Array.isArray(jobsRes.body.jobs)).toBe(true)

    const badInstall = await api('/tools/install', {
      method: 'POST',
      body: JSON.stringify({ toolId: 'unknown-cli' }),
    })
    expect(badInstall.status).toBe(400)

    const piRes = await api('/pi/status')
    expect(piRes.status).toBe(200)

    // 3. 已下线的小说与番茄功能路由及插件全部移除/返回 404
    expect((await api('/novels')).status).toBe(404)
    expect((await api('/fanqie/status')).status).toBe(404)
    expect((await api('/settings/novel')).status).toBe(404)
    const pluginsRes = await api('/plugins')
    expect(pluginsRes.status).toBe(200)
    const pluginIds = (pluginsRes.body.items as Array<{ id: string }>).map(p => p.id)
    expect(pluginIds).not.toContain('novel')
    expect(pluginIds).not.toContain('fanqie')

    // 4. 只读作用域 API Key 可访问只读查询，禁止触发写操作（check / install）
    const createdKey = await api('/api-keys', {
      method: 'POST',
      body: JSON.stringify({ name: 'readonly-monitor', scopes: ['read'] }),
    })
    expect(createdKey.status).toBe(201)
    const readToken = String(createdKey.body.key)

    expect((await api('/tools/status', {}, readToken)).status).toBe(200)
    expect((await api('/tools/jobs', {}, readToken)).status).toBe(200)
    expect((await api('/pi/status', {}, readToken)).status).toBe(200)
    expect((await api('/tools/check', { method: 'POST', body: '{}' }, readToken)).status).toBe(403)
    expect((await api('/tools/install', {
      method: 'POST',
      body: JSON.stringify({ toolId: 'codex', version: 'latest' }),
    }, readToken)).status).toBe(403)
  }, 25_000)
})
