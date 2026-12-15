import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { McpSchema } from '../src/admin/options.ts'
import { buildSafeCliEnv } from '../src/executor/adapters.ts'
import {
  buildPiHostLaunch, guardPiHostMcp, piHostBaseEnv, piHostGrants, preparePiHostWorkspace,
  resolvePiHostScope, resolvePiLauncherMode, sharedCliEnvironment,
} from '../src/executor/pi-host.ts'
import { launchArgs } from '../src/executor/pi-models.ts'
import { localFiles, localRunner } from '../src/goal/runner.ts'
import { buildPiMcpConfig } from '../src/mcp/pi-mcp-config.ts'

describe('native Pi host contract', () => {
  let root: string
  const paths = () => ({
    stateDir: join(root, 'state'), projectsRoot: join(root, 'library'),
    workspaceRoot: join(root, 'tickets'), ticketId: 't_sample',
  })
  const dev = () => ({ SA_CACHE_ROOT: join(root, 'shared cache'), SA_TOOLS_ROOT: join(root, 'tools'), SA_DEV_MIRRORS: '0' })
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'sa-pi-scope-')))
    vi.stubEnv('HOME', join(root, 'user'))
    vi.stubEnv('USERPROFILE', join(root, 'user'))
    vi.stubEnv('SA_DEV_SHARED', '1')
    preparePiHostWorkspace(paths())
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    if (dirname(root) === realpathSync(tmpdir())) rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  })

  it('recognizes only Pi, retains the existing container mode and never reclassifies other wrappers', () => {
    for (const cmd of ['pi', '/opt/bin/pi', 'C:\\Program Files\\npm\\PI.CMD', 'pi.exe', 'pi.bat']) {
      expect(resolvePiLauncherMode(cmd)).toBe('host')
    }
    expect(resolvePiLauncherMode('/srv/ghosyn/deploy/pi-container.sh')).toBe('container')
    for (const cmd of ['/opt/bin/start-pi', 'podman', 'node', 'pi-wrapper.sh', 'custom.cmd']) {
      expect(resolvePiLauncherMode(cmd)).toBe('custom')
    }
  })

  it('uses one configured cache and SDK PATH in Pi and the existing agent adapter, and respects opt-out', () => {
    const scope = resolvePiHostScope(paths())
    const sdk = join(dev().SA_TOOLS_ROOT, 'sdks', 'demo', 'bin')
    mkdirSync(sdk, { recursive: true })
    vi.stubEnv('SA_TOOLS_ROOT', join(root, 'other'))
    vi.stubEnv('NODE_PATH', 'not-a-shared-module')
    const shared = sharedCliEnvironment(dev())
    const other = buildSafeCliEnv(shared.env)
    const pi = piHostBaseEnv(scope, dev())
    for (const key of ['npm_config_cache', 'PIP_CACHE_DIR', 'GOMODCACHE', 'PLAYWRIGHT_BROWSERS_PATH', 'SA_SHARED_TOOLS_DIR']) {
      expect(pi[key]).toBeTruthy()
      expect(pi[key]).toBe(other[key])
    }
    expect(pi[shared.pathKey]).toEqual(other[shared.pathKey])
    expect(pi[shared.pathKey]!.split(delimiter)).toContain(sdk)
    expect(pi.NODE_PATH).not.toContain('not-a-shared-module')
    expect(pi.PIP_INDEX_URL).toBeUndefined()
    const off = piHostBaseEnv(scope, { ...dev(), SA_DEV_SHARED: '0' })
    expect(off.SA_SHARED_CACHE_DIR).toBeUndefined()
    expect(off.npm_config_cache).toBeUndefined()
    expect(off[shared.pathKey]!.split(delimiter)).not.toContain(sdk)
  })

  it('resolves the configured Pi before a shared namesake, merges all prompts and scopes grants', () => {
    const scope = resolvePiHostScope(paths())
    const bin = join(root, 'configured bin')
    const shared = join(dev().SA_TOOLS_ROOT, 'bin')
    const win = process.platform === 'win32'
    for (const dir of [bin, shared]) {
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'fixture.mjs'), 'export {}')
      writeFileSync(join(dir, win ? 'pi.cmd' : 'pi'), win ? '@node "%dp0%\\fixture.mjs" %*' : '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    }
    vi.stubEnv('SSH_AUTH_SOCK', 'synthetic')
    vi.stubEnv('SA_VAULT_KEY', 'synthetic')
    vi.stubEnv('GITHUB_TOKEN', 'synthetic')
    const grants = {
      names: ['DEMO_KEY', 'SSH_KEY_DEMO', 'SSH_AUTH_SOCK', 'LD_PRELOAD', 'SA_TICKET_TOKEN', 'PATH'],
      env: { DEMO_KEY: 'scoped', SSH_KEY_DEMO: 'key', SSH_AUTH_SOCK: 'sock', LD_PRELOAD: 'x', SA_TICKET_TOKEN: 'not-valid', PATH: 'override' },
    }
    expect(piHostGrants(grants).names).toEqual(['DEMO_KEY'])
    const launch = buildPiHostLaunch({
      scope, command: 'pi', launcherEnv: { ...dev(), PATH: bin, OPENAI_API_KEY: 'not granted' }, grants,
      args: [
        ...launchArgs(['--mode', 'rpc', '--no-approve'], { model: 'model', provider: 'provider' }, true, 'high', 'plan'),
        '--append-system-prompt', 'first goal', '--append-system-prompt', 'second role',
      ],
      ticketToken: 'ticket-only', mcpUrl: 'http://127.0.0.1:1234', gatewayUrl: 'http://127.0.0.1:2345',
      idleTimeoutMs: 900, previewPorts: [4001],
    })
    expect(launch.command).toBe(win ? process.execPath : join(bin, 'pi'))
    if (win) expect(launch.args[0]).toEqual(join(bin, 'fixture.mjs'))
    expect(launch.args).toContain('--continue')
    expect(launch.args).toContain('read,grep,find,ls')
    expect(launch.args).not.toContain('--approve')
    expect(launch.args.filter(x => x === '--append-system-prompt')).toHaveLength(1)
    for (const part of ['first goal', 'second role', scope.outputDir]) expect(launch.args.at(-1)).toContain(part)
    expect(launch.inheritEnv).toBe(false)
    expect(launch.env).toMatchObject({ SA_TICKET_TOKEN: 'ticket-only', DEMO_KEY: 'scoped', SA_SECRET_NAMES: 'DEMO_KEY' })
    for (const key of ['SA_PI_IMAGE', 'SA_STATE_DIR', 'SSH_AUTH_SOCK', 'SSH_KEY_DEMO', 'SA_VAULT_KEY', 'OPENAI_API_KEY', 'GITHUB_TOKEN', 'LD_PRELOAD']) {
      expect(launch.env![key]).toBeUndefined()
    }
  })

  it('uses the worktree for checks, the ticket output for reports, and no daemon or worker credentials', async () => {
    const initial = resolvePiHostScope(paths())
    const worktree = join(initial.workspace, 'project')
    mkdirSync(join(worktree, 'output'), { recursive: true })
    writeFileSync(join(worktree, 'source.txt'), 'project evidence')
    writeFileSync(join(worktree, 'output', 'result.txt'), 'not the ticket report')
    writeFileSync(join(initial.outputDir, 'result.txt'), 'this ticket')
    writeFileSync(join(initial.workspace, 'outside.txt'), 'out of scope')
    const scope = () => resolvePiHostScope({ ...paths(), project: { id: 'p_demo', mode: 'worktree' } })
    expect(scope().cwd).toEqual(worktree)
    const read = localFiles(scope)
    const files = await read(initial.ticketId, ['project/source.txt', 'output/result.txt', 'output/../outside.txt', '../outside.txt'])
    expect(files.map(f => f.text)).toEqual(['project evidence', 'this ticket'])
    vi.stubEnv('SA_TICKET_TOKEN', 'not for checks')
    vi.stubEnv('DEMO_UNGRANTED', 'not for checks')
    writeFileSync(join(worktree, 'check.cjs'), [
      "const fs = require('node:fs')",
      "if (!fs.existsSync('source.txt') || !process.env.SA_SHARED_CACHE_DIR || process.env.SA_TICKET_TOKEN || process.env.DEMO_UNGRANTED) process.exit(9)",
      "console.log('scope-ok')",
    ].join('\n'))
    const check = localRunner(() => ({ cwd: scope().cwd, env: piHostBaseEnv(scope(), dev()) }))
    const command = '"' + process.execPath + '" check.cjs'
    expect(await check(initial.ticketId, command, 10)).toMatchObject({ code: 0, tail: 'scope-ok' })
    renameSync(worktree, join(initial.workspace, 'removed'))
    expect((await check(initial.ticketId, command, 10)).code).not.toBe(0)
    expect(existsSync(worktree)).toBe(false)
    expect(await read(initial.ticketId, ['source.txt'])).toEqual([])
  })

  it('never follows a replacement project junction, falls back on an invalid custom path, or overwrites an edited contract', () => {
    const scope = resolvePiHostScope(paths())
    const contract = join(scope.workspace, 'AGENTS.md')
    expect(readFileSync(contract, 'utf8')).not.toContain('隔离的容器')
    writeFileSync(contract, 'user edit')
    preparePiHostWorkspace(paths())
    expect(readFileSync(contract, 'utf8')).toEqual('user edit')
    expect(() => resolvePiHostScope({ ...paths(), customDir: paths().stateDir })).toThrow()
    expect(() => preparePiHostWorkspace({ ...paths(), ticketId: '..' })).toThrow()
    symlinkSync(paths().stateDir, join(scope.workspace, 'project'), 'junction')
    expect(() => resolvePiHostScope({ ...paths(), project: { id: 'p_demo', mode: 'copy' } })).toThrow()
  })

  it('keeps selected Pi MCP targets only and blocks control planes, including IPv6 loopback, without leaking URLs', () => {
    const scope = resolvePiHostScope(paths())
    const server = { name: 'test', tools: ['pi'], url: 'https://example.invalid/test' }
    const mcp = McpSchema.parse({ enabled: true, servers: [
      { ...server, id: 'project' }, { ...server, id: 'other', tools: ['codex'] },
      { ...server, id: 'disabled', enabled: false }, { ...server, id: 'superagent' },
      { ...server, id: 'admin', url: 'http://127.0.0.1:5555/?private=test' },
      { ...server, id: 'control', url: 'http://[::1]:5556/' },
      { ...server, id: 'stdio', transport: 'stdio', command: join(root, 'local-tool') },
    ] })
    const built = buildPiMcpConfig({
      mcp, inContainer: false, superagentUrl: 'http://127.0.0.1:7777/mcp', superagentTimeoutSec: 3600,
      toolsRoot: dev().SA_TOOLS_ROOT, cacheRoot: dev().SA_CACHE_ROOT, workspaceDir: scope.workspace, piConfigDir: scope.configDir,
    })
    guardPiHostMcp(built, [5555, 5556])
    expect(Object.keys(built.config.mcpServers).sort()).toEqual(['project', 'stdio', 'superagent'])
    expect(built.config.mcpServers.stdio?.command).toBe(join(root, 'local-tool'))
    expect(built.config.mcpServers.superagent?.url).toBe('http://127.0.0.1:7777/mcp')
    expect(built.forwardLoopbackPorts).toEqual([])
    expect(built.warnings.join(' ')).not.toContain('private')
  })

  it('inherits host compiler and SDK environment variables in native piHostBaseEnv', () => {
    const scope = resolvePiHostScope(paths())
    const env = piHostBaseEnv(scope, dev(), {
      PATH: process.env.PATH ?? '',
      CC: '/usr/bin/clang',
      CXX: '/usr/bin/clang++',
      RUSTUP_HOME: join(root, '.rustup'),
      JAVA_HOME: join(root, 'java'),
      PKG_CONFIG_PATH: '/usr/local/lib/pkgconfig',
      CMAKE_PREFIX_PATH: '/opt/local',
    })
    expect(env.CC).toBe('/usr/bin/clang')
    expect(env.CXX).toBe('/usr/bin/clang++')
    expect(env.RUSTUP_HOME).toBe(join(root, '.rustup'))
    expect(env.JAVA_HOME).toBe(join(root, 'java'))
    expect(env.PKG_CONFIG_PATH).toBe('/usr/local/lib/pkgconfig')
    expect(env.CMAKE_PREFIX_PATH).toBe('/opt/local')
    expect(env.CCACHE_DIR).toBe(join(dev().SA_CACHE_ROOT, 'ccache'))
  })
})
