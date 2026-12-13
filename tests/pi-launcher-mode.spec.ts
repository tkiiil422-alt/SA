import { Readable } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import type { AdminRouteDeps, AdminRouteRequest } from '../src/admin/routes/types.ts'
import { handleCouncilsAndRuntimeRoutes } from '../src/admin/routes/councils-runtime.ts'
import { DevEnvService } from '../src/executor/dev-env.ts'
import type { PiLauncherMode } from '../src/shared/api-types.ts'

// Do not consult a real git config, home directory, CLI, or container engine.
vi.mock('node:child_process', async original => ({
  ...await original<typeof import('node:child_process')>(),
  execFileSync: vi.fn(() => Buffer.alloc(0)),
}))
vi.mock('node:os', async original => ({
  ...await original<typeof import('node:os')>(),
  homedir: () => 'mock-pi-mode-home',
}))

function setup(piLauncherMode?: PiLauncherMode) {
  const piVersions = {
    status: vi.fn(async () => ({ version: '1.2.3' })),
    check: vi.fn(async () => ({ version: '1.2.4' })),
  }
  const aiTools = {
    status: vi.fn(async () => ({ tools: [] })),
    check: vi.fn(async () => ({ tools: [] })),
  }
  const devEnv = {
    sharingEnabled: false,
    status: vi.fn(async () => ({ image: 'demo', shared: { enabled: true } })),
    hostStatus: vi.fn(() => ({ shared: { enabled: false }, hostTools: { tools: [] } })),
    syncHostBrowser: vi.fn(async () => ({ ok: true })),
  }
  async function request(path: string, body?: object) {
    const url = new URL(path, 'http://localhost')
    let payload: any
    const res = { writeHead: vi.fn(), end: (s: string) => { payload = JSON.parse(s) } }
    const req = Readable.from([Buffer.from(JSON.stringify(body ?? {}))])
    const handled = await handleCouncilsAndRuntimeRoutes(
      { piLauncherMode, piVersions, aiTools, devEnv } as unknown as AdminRouteDeps,
      { req, res, url, method: body ? 'POST' : 'GET', route: url.pathname } as unknown as AdminRouteRequest,
    )
    expect(handled).toBe(true)
    expect(res.writeHead).toHaveBeenCalledWith(200, expect.any(Object))
    return payload
  }
  return { request, piVersions, aiTools, devEnv }
}

describe('reported Pi launcher and container discovery', () => {
  it('does not probe a container for routine host polls or old clients checking all updates', async () => {
    const { request, piVersions, aiTools, devEnv } = setup('host')
    expect(await request('/tools/status?force=1')).toEqual({ tools: [], piLauncherMode: 'host', piSharedEnabled: false })
    expect(await request('/tools/check', { includePiContainer: true })).toEqual({ tools: [], piLauncherMode: 'host', piSharedEnabled: false })
    expect(await request('/tools/check', { toolId: 'pi-cli' })).not.toHaveProperty('piContainer')
    expect(aiTools.check).toHaveBeenCalledWith('pi-cli')
    expect(await request('/devenv/status')).toEqual({ piLauncherMode: 'host', piSharedEnabled: false, shared: { enabled: false }, hostTools: { tools: [] } })
    await request('/devenv/browser/sync', { force: true })
    expect(devEnv.syncHostBrowser).toHaveBeenCalledWith({ force: true, hostOnly: true })
    expect(devEnv.status).not.toHaveBeenCalled()
    expect(piVersions.status).not.toHaveBeenCalled()
    expect(piVersions.check).not.toHaveBeenCalled()
  })

  it('retains deliberate backup inspection and the direct image API without changing mode', async () => {
    const { request } = setup('host')
    expect(await request('/tools/status?includePiContainer=1')).toMatchObject({ piLauncherMode: 'host', piContainer: { version: '1.2.3' } })
    expect(await request('/devenv/status?includePiContainer=1')).toMatchObject({ piLauncherMode: 'host', image: 'demo' })
    expect(await request('/pi/status')).toEqual({ version: '1.2.3' })
    expect(await request('/tools/status')).not.toHaveProperty('piContainer')
  })

  it.each(['container', 'custom', undefined] as const)('keeps container management when mode is %s', async mode => {
    const { request, devEnv, piVersions } = setup(mode)
    const status = await request('/tools/status')
    expect(status.piLauncherMode).toBe(mode)
    expect(status.piContainer.version).toBe('1.2.3')
    expect((await request('/tools/check', { includePiContainer: true })).piContainer.version).toBe('1.2.4')
    expect(piVersions.check).toHaveBeenCalledOnce()
    expect((await request('/devenv/status')).image).toBe('demo')
    expect(devEnv.hostStatus).not.toHaveBeenCalled()
  })

  it('host status uses effective cache settings and never resolves an image or invokes a runner', () => {
    const never = vi.fn((): never => { throw new Error('image probe forbidden') })
    const service = new DevEnvService({
      getImage: never, setImage: never, devContainerfile: '', piContainerfile: '', context: '', extensions: [], run: never,
      cacheDir: 'mock-pi-mode-home/cache', toolsDir: 'mock-pi-mode-home/tools', sharedEnabled: false, mirrorsEnabled: false,
    })
    const status = service.hostStatus()
    expect(status.shared).toMatchObject({ enabled: false, mirrorsEnabled: false, cacheDir: 'mock-pi-mode-home/cache' })
    expect(status.hostTools.tools.length).toBeGreaterThan(0)
    expect(status).not.toHaveProperty('image')
    expect(never).not.toHaveBeenCalled()
  })
})
