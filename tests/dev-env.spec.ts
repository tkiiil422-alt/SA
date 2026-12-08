import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { buildSharedHostDevEnv, DEV_REPO, DevEnvError, DevEnvService, inspectHostToolchain, pickRecommendedDev, selfTestScript } from '../src/executor/dev-env.ts'
import { PI_REPO, type Runner } from '../src/executor/pi-versions.ts'

const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

const until = async (cond: () => boolean) => {
  for (let i = 0; i < 100 && !cond(); i += 1) await new Promise(r => setTimeout(r, 5))
}

describe('DevEnvService', () => {
  it('checks ssh, ssh-agent, ssh-keygen, scp, patch, rsync and optional features in selfTestScript', () => {
    const script = selfTestScript(['browser', 'dbserver'])
    expect(script).toContain('ssh')
    expect(script).toContain('ssh-agent')
    expect(script).toContain('ssh-keygen')
    expect(script).toContain('scp')
    expect(script).toContain('patch')
    expect(script).toContain('rsync')
    expect(script).toContain('/opt/playwright')
    expect(script).toContain('redis-server')

    const tc = inspectHostToolchain()
    expect(Array.isArray(tc.tools)).toBe(true)
    expect(tc.tools.some(t => t.name === 'ssh')).toBe(true)
    expect(tc.tools.some(t => t.name === 'git')).toBe(true)
  })

  it('prefers non-probe rich dev image as recommendedDev when active Pi image has no dev base', () => {
    const picked = pickRecommendedDev([
      { image: `${DEV_REPO}:probe`, tag: 'probe', id: 'id0', createdAt: '2026-11-22T02:00:00Z', size: '880 MB', features: [], packages: [] },
      { image: `${DEV_REPO}:20261122-104002`, tag: '20261122-104002', id: 'id1', createdAt: '2026-11-22T02:40:02Z', size: '880 MB', features: [], packages: [] },
      { image: `${DEV_REPO}:20261114-125853`, tag: '20261114-125853', id: 'id2', createdAt: '2026-11-14T05:05:17Z', size: '3.11 GB', features: ['browser', 'dbserver'], packages: [] },
    ])
    expect(picked?.tag).toBe('20261114-125853')
  })

  it('repacks an existing local dev image with the current Pi version without rebuilding Containerfile.dev', async () => {
    const devImg = `${DEV_REPO}:20261114-125853`
    const bareImg = `${PI_REPO}:1.6.0`
    let current = bareImg
    const calls: string[][] = []
    const existing = new Set([devImg, `${DEV_REPO}:20261122-104002`, bareImg])
    const labelsMap: Record<string, Record<string, string>> = {
      [bareImg]: { 'io.superagent.base': 'docker.io/library/node:22-bookworm-slim' },
      [devImg]: { 'io.superagent.dev': '1', 'io.superagent.dev.features': 'browser dbserver', 'io.superagent.dev.packages': 'ffmpeg' },
      [`${DEV_REPO}:20261122-104002`]: { 'io.superagent.dev': '1', 'io.superagent.dev.features': '', 'io.superagent.dev.packages': '' },
    }

    const run: Runner = async (file, args, { onLine }) => {
      calls.push([file, ...args])
      if (args[0] === 'images') {
        const lines = [...existing]
          .filter(img => img.startsWith(`${DEV_REPO}:`))
          .map((img, i) => `${img}\tid_${i}\t2026-11-${img.includes('1114') ? '14' : '22'} 05:00:00 +0000 UTC\t${img.includes('1114') ? '3.11 GB' : '880 MB'}`)
        return { code: 0, out: lines.join('\n') }
      }
      if (args[0] === 'image' && args[1] === 'inspect') {
        const target = args.at(-1)!
        return { code: 0, out: JSON.stringify(labelsMap[target] ?? {}) }
      }
      if (args[0] === 'image' && args[1] === 'exists') {
        return { code: existing.has(args[2]!) ? 0 : 1, out: '' }
      }
      if (args[0] === 'run') {
        if (args.includes('sh')) {
          onLine?.('SELFTEST_PASSED')
          return { code: 0, out: 'SELFTEST_PASSED\n' }
        }
        return { code: 0, out: '1.6.0\n' }
      }
      if (args[0] === 'build') {
        const outTag = args[args.indexOf('-t') + 1]!
        existing.add(outTag)
        labelsMap[outTag] = {
          'io.superagent.base': devImg,
          'io.superagent.dev': '1',
          'io.superagent.dev.features': 'browser dbserver',
          'io.superagent.dev.packages': 'ffmpeg',
        }
        return { code: 0, out: 'COMMIT' }
      }
      if (args[0] === 'rmi') {
        existing.delete(args[1]!)
        return { code: 0, out: '' }
      }
      return { code: 0, out: '' }
    }

    const svc = new DevEnvService({
      getImage: () => current,
      setImage: next => { current = next },
      devContainerfile: '/x/Containerfile.dev',
      piContainerfile: '/x/Containerfile.pi',
      context: '/x',
      extensions: ['/x/collab.ts', '/x/web.ts'],
      run,
    })

    const before = await svc.status()
    expect(before.base).toBeUndefined()
    expect(before.recommendedDev?.image).toBe(devImg)
    expect(before.recommendedDev?.features).toEqual(['browser', 'dbserver'])
    expect(before.recommendedDev?.packages).toEqual(['ffmpeg'])

    // 极速复用已有开发镜像封装当前 Pi 1.6.0
    const job = await svc.startRepack(devImg, { mirrors: true })
    expect(job.mode).toBe('repack')
    await until(() => (svc as any).job.state !== 'running')

    const after = await svc.status()
    expect(after.job?.state).toBe('done')
    expect(after.job?.piImage).toBe(`${PI_REPO}:1.6.0-dev20261114-125853`)
    // 只构建了 Containerfile.pi，完全跳过了 Containerfile.dev
    const buildCalls = calls.filter(c => c[1] === 'build')
    expect(buildCalls).toHaveLength(1)
    expect(buildCalls[0]).toContain('/x/Containerfile.pi')
    expect(buildCalls[0]).toContain(`BASE_IMAGE=${devImg}`)
    expect(buildCalls[0]).toContain('PI_VERSION=1.6.0')

    // 切换生效后，保护正在使用的 devImg 不可删除，但允许删除闲置旧镜像
    await svc.apply(`${PI_REPO}:1.6.0-dev20261114-125853`)
    expect(current).toBe(`${PI_REPO}:1.6.0-dev20261114-125853`)
    await expect(svc.removeDevImage(devImg)).rejects.toThrow(DevEnvError)
    await svc.removeDevImage(`${DEV_REPO}:20261122-104002`)
    expect(existing.has(`${DEV_REPO}:20261122-104002`)).toBe(false)
  })

  it('buildSharedHostDevEnv aligns host AI runners with 11 cache buckets, shared tools, mirrors, and optional flags', () => {
    const home = join('/home', 'tester')
    const cacheRoot = join(home, 'superagent-cache')
    const toolsRoot = join(home, 'superagent-tools')

    // 1. 默认开启共享环境与国内镜像，~/.local/bin 优先级高于共享目录与检测到存在的宿主机工具链
    const existingSet = new Set([
      join(home, '.bun', 'bin'),
      join(home, '.deno', 'bin'),
    ])
    const res = buildSharedHostDevEnv({
      homeDir: home,
      baseEnv: {},
      pathExists: p => existingSet.has(p),
    })
    expect(res.enabled).toBe(true)
    expect(res.mirrorsEnabled).toBe(true)
    expect(res.pathDirs[0]).toBe(join(home, '.local', 'bin'))
    expect(res.pathDirs).toEqual(expect.arrayContaining([
      join(home, '.local', 'bin'),
      join(toolsRoot, 'bin'),
      join(toolsRoot, 'npm', 'bin'),
      join(toolsRoot, 'pnpm'),
      join(toolsRoot, 'go', 'bin'),
      join(cacheRoot, 'cargo', 'bin'),
      join(home, '.bun', 'bin'),
      join(home, '.deno', 'bin'),
    ]))
    expect(res.pathDirs).not.toContain(join(home, '.npm-global', 'bin'))

    // 11 类缓存 + 共享路径元变量 + 全局安装重定向 + 国内镜像
    expect(res.env).toMatchObject({
      PIP_CACHE_DIR: join(cacheRoot, 'pip'),
      UV_CACHE_DIR: join(cacheRoot, 'uv'),
      npm_config_cache: join(cacheRoot, 'npm'),
      npm_config_store_dir: join(cacheRoot, 'pnpm-store'),
      YARN_CACHE_FOLDER: join(cacheRoot, 'yarn'),
      BUN_INSTALL_CACHE_DIR: join(cacheRoot, 'bun'),
      GOMODCACHE: join(cacheRoot, 'go-mod'),
      GOCACHE: join(cacheRoot, 'go-build'),
      CARGO_HOME: join(cacheRoot, 'cargo'),
      HF_HOME: join(cacheRoot, 'huggingface'),
      PLAYWRIGHT_BROWSERS_PATH: join(cacheRoot, 'playwright'),
      SA_SHARED_CACHE_DIR: cacheRoot,
      SA_SHARED_TOOLS_DIR: toolsRoot,
      UV_PYTHON_INSTALL_DIR: join(toolsRoot, 'python'),
      UV_TOOL_DIR: join(toolsRoot, 'uv-tools'),
      UV_TOOL_BIN_DIR: join(toolsRoot, 'bin'),
      npm_config_prefix: join(toolsRoot, 'npm'),
      PNPM_HOME: join(toolsRoot, 'pnpm'),
      GOPATH: join(toolsRoot, 'go'),
      PIP_INDEX_URL: 'https://mirrors.aliyun.com/pypi/simple/',
      UV_DEFAULT_INDEX: 'https://mirrors.aliyun.com/pypi/simple/',
      npm_config_registry: 'https://registry.npmmirror.com',
      GOPROXY: 'https://goproxy.cn,direct',
    })

    // 2. ~/.cargo/bin 已存在时，保留用户自有 CARGO_HOME
    const cargoRes = buildSharedHostDevEnv({
      homeDir: home,
      baseEnv: {},
      pathExists: p => p === join(home, '.cargo', 'bin'),
    })
    expect(cargoRes.env.CARGO_HOME).toBe(join(home, '.cargo'))
    expect(cargoRes.pathDirs).toContain(join(home, '.cargo', 'bin'))

    // 3. includeGlobalInstallPrefixes: false 保留缓存与镜像，但不覆盖 npm_config_prefix 等全局安装目录
    const noPrefix = buildSharedHostDevEnv({
      homeDir: home,
      baseEnv: {},
      includeGlobalInstallPrefixes: false,
      pathExists: () => false,
    })
    expect(noPrefix.env.PIP_CACHE_DIR).toBe(join(cacheRoot, 'pip'))
    expect(noPrefix.env.npm_config_registry).toBe('https://registry.npmmirror.com')
    expect(noPrefix.env.npm_config_prefix).toBeUndefined()
    expect(noPrefix.env.PNPM_HOME).toBeUndefined()
    expect(noPrefix.env.GOPATH).toBeUndefined()

    // 4. SA_DEV_SHARED=0 与 SA_DEV_MIRRORS=0 各自精准关闭
    const disabled = buildSharedHostDevEnv({
      homeDir: home,
      baseEnv: { SA_DEV_SHARED: '0', SA_DEV_MIRRORS: '0' },
      pathExists: () => false,
    })
    expect(disabled.enabled).toBe(false)
    expect(disabled.mirrorsEnabled).toBe(false)
    expect(disabled.pathDirs).toEqual([join(home, '.local', 'bin')])
    expect(disabled.env).toEqual({})

    // 5. ensureDirs: true 自动补齐 11 类缓存及共享工具子目录
    const realRoot = mkdtempSync(join(tmpdir(), 'sa-shared-dirs-'))
    tempDirs.push(realRoot)
    const realCache = join(realRoot, 'cache')
    const realTools = join(realRoot, 'tools')
    buildSharedHostDevEnv({
      homeDir: realRoot,
      cacheDir: realCache,
      toolsDir: realTools,
      baseEnv: {},
      ensureDirs: true,
    })
    for (const bucket of ['npm', 'pnpm-store', 'yarn', 'bun', 'pip', 'uv', 'go-mod', 'go-build', 'cargo', 'huggingface', 'playwright']) {
      expect(existsSync(join(realCache, bucket))).toBe(true)
    }
    for (const sub of ['bin', join('npm', 'bin'), 'pnpm', join('go', 'bin'), 'python', 'uv-tools']) {
      expect(existsSync(join(realTools, sub))).toBe(true)
    }
  })
})
