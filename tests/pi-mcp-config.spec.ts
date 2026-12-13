import { describe, expect, it } from 'vitest'
import type { Options } from '../src/admin/options.ts'
import { buildPiMcpConfig, type PiMcpFsOps } from '../src/mcp/pi-mcp-config.ts'

/** 构造模拟 Linux 宿主文件系统（支持软链接与文件存在判断），便于在任意平台稳定测试容器路径映射。 */
function mockLinuxFs(opts: { existing?: string[]; symlinks?: Record<string, string>; dirs?: Record<string, string[]> }): PiMcpFsOps {
  const existing = new Set(opts.existing ?? [])
  const symlinks = opts.symlinks ?? {}
  const dirs = opts.dirs ?? {}

  const resolveLink = (input: string): string => {
    const norm = input.replace(/\\/g, '/').replace(/\/+$/, '') || '/'
    // 精确匹配或前缀软链替换（例如 `/home/ghost/zword -> /home/ghost/superagent-tools/zword`）
    for (const [from, to] of Object.entries(symlinks)) {
      if (norm === from) return to
      if (norm.startsWith(`${from}/`)) return `${to}${norm.slice(from.length)}`
    }
    if (existing.has(norm)) return norm
    throw Object.assign(new Error(`ENOENT: ${norm}`), { code: 'ENOENT' })
  }

  return {
    existsSync: p => existing.has(p.replace(/\\/g, '/').replace(/\/+$/, '')),
    realpathSync: resolveLink,
    readdirSync: p => dirs[p.replace(/\\/g, '/').replace(/\/+$/, '')] ?? [],
  }
}

const baseSuperagent = {
  superagentUrl: 'http://127.0.0.1:37667/mcp',
  superagentTimeoutSec: 3600,
  toolsRoot: '/home/ghost/superagent-tools',
  cacheRoot: '/home/ghost/superagent-cache',
  workspaceDir: '/home/ghost/superagent-workspaces/t_001',
  piConfigDir: '/home/ghost/superagent/state/pi-config/t_001',
  homeDir: '/home/ghost',
}

describe('buildPiMcpConfig', () => {
  it('将容器内 zword-mcp 的宿主机二进制路径与软链目录自动映射为 /opt/sa，并追加 /workspace import-root 与长耗时超时', () => {
    const fsOps = mockLinuxFs({
      existing: [
        '/home/ghost/superagent-tools',
        '/home/ghost/superagent-tools/bin/zword-mcp',
        '/home/ghost/superagent-tools/zword',
        '/home/ghost/superagent-tools/zword/store',
        '/home/ghost/superagent-tools/zword/samples',
        '/home/ghost/superagent-cache',
        '/home/ghost/superagent-workspaces/t_001',
        '/home/ghost/superagent/state/pi-config/t_001',
      ],
      symlinks: {
        '/home/ghost/zword': '/home/ghost/superagent-tools/zword',
      },
    })

    const mcp: Options['mcp'] = {
      enabled: true,
      servers: [
        {
          id: 'zword',
          name: 'Zword 逆向分析',
          transport: 'stdio',
          url: '',
          command: '/home/ghost/.local/bin/zword-mcp',
          args: [
            '--store',
            '/home/ghost/zword/store',
            '--import-root',
            '/home/ghost/zword/samples',
            '--tools',
            'compact',
          ],
          env: {
            ZWORD_SYMBOL_PATH: '/home/ghost/superagent-cache/symbols',
          },
          headers: {},
          enabled: true,
          exposeToDirector: true,
          exposeToWorkers: true,
          tools: ['claude-code', 'pi', 'codex'],
          timeoutMs: 30_000,
        },
      ],
    }

    const res = buildPiMcpConfig({
      ...baseSuperagent,
      mcp,
      inContainer: true,
      fsOps,
    })

    expect(res.warnings).toEqual([])
    expect(res.forwardLoopbackPorts).toEqual([])
    expect(res.config.mcpServers.zword).toEqual({
      command: '/opt/sa/bin/zword-mcp',
      args: [
        '--store',
        '/opt/sa/zword/store',
        '--import-root',
        '/opt/sa/zword/samples',
        '--tools',
        'compact',
        '--import-root',
        '/workspace',
      ],
      env: {
        ZWORD_SYMBOL_PATH: '/cache/symbols',
      },
      description: 'Zword 逆向分析',
      timeout: 900,
    })
    expect(res.config.mcpServers.superagent).toEqual({
      url: 'http://127.0.0.1:37667/mcp',
      headers: { Authorization: 'Bearer ${SA_TICKET_TOKEN}' },
      exposure: 'direct',
      timeout: 3600,
    })
  })

  it('支持 --flag=/host/path 等号参数、~/ 展开、尚不存在的软链子路径以及不重复追加 /workspace', () => {
    const fsOps = mockLinuxFs({
      existing: [
        '/home/ghost/superagent-tools',
        '/home/ghost/superagent-tools/bin/zword-mcp',
        '/home/ghost/superagent-tools/zword',
      ],
      symlinks: {
        '/home/ghost/zword': '/home/ghost/superagent-tools/zword',
      },
    })

    const mcp: Options['mcp'] = {
      enabled: true,
      servers: [
        {
          id: 'zword',
          name: 'Zword',
          transport: 'stdio',
          url: '',
          command: '~/.local/bin/zword-mcp',
          args: [
            '--store=~/zword/store-new',
            '--import-root=/workspace',
          ],
          env: {},
          headers: {},
          enabled: true,
          exposeToDirector: true,
          exposeToWorkers: true,
          tools: ['pi'],
          timeoutMs: 120_000,
        },
      ],
    }

    const res = buildPiMcpConfig({
      ...baseSuperagent,
      mcp,
      inContainer: true,
      fsOps,
    })

    expect(res.warnings).toEqual([])
    expect(res.config.mcpServers.zword).toEqual({
      command: '/opt/sa/bin/zword-mcp',
      args: [
        '--store=/opt/sa/zword/store-new',
        '--import-root=/workspace',
      ],
      description: 'Zword',
      timeout: 900,
    })
  })

  it('容器模式下无法映射到 /opt/sa 的宿主机私有命令与路径会保留原值并输出明确告警', () => {
    const fsOps = mockLinuxFs({
      existing: ['/home/ghost/superagent-tools'],
    })

    const mcp: Options['mcp'] = {
      enabled: true,
      servers: [
        {
          id: 'private-mcp',
          name: '私有工具',
          transport: 'stdio',
          url: '',
          command: '/home/ghost/.local/bin/only-on-host',
          args: ['--data', '/home/ghost/private-dir'],
          env: {},
          headers: {},
          enabled: true,
          exposeToDirector: true,
          exposeToWorkers: true,
          tools: ['pi'],
          timeoutMs: 20_000,
        },
      ],
    }

    const res = buildPiMcpConfig({
      ...baseSuperagent,
      mcp,
      inContainer: true,
      fsOps,
    })

    expect(res.config.mcpServers['private-mcp']).toMatchObject({
      command: '/home/ghost/.local/bin/only-on-host',
      args: ['--data', '/home/ghost/private-dir'],
      timeout: 60,
    })
    expect(res.warnings.length).toBe(2)
    expect(res.warnings[0]).toContain('only-on-host')
    expect(res.warnings[1]).toContain('/home/ghost/private-dir')
  })

  it('非容器（宿主机直跑 Pi）模式不改写宿主机路径，也不强行追加 /workspace', () => {
    const mcp: Options['mcp'] = {
      enabled: true,
      servers: [
        {
          id: 'zword',
          name: 'Zword 逆向分析',
          transport: 'stdio',
          url: '',
          command: '/home/ghost/.local/bin/zword-mcp',
          args: ['--store', '/home/ghost/zword/store', '--import-root', '/home/ghost/zword/samples'],
          env: {},
          headers: {},
          enabled: true,
          exposeToDirector: true,
          exposeToWorkers: true,
          tools: ['pi'],
          timeoutMs: 30_000,
        },
      ],
    }

    const res = buildPiMcpConfig({
      ...baseSuperagent,
      mcp,
      inContainer: false,
    })

    expect(res.warnings).toEqual([])
    expect(res.config.mcpServers.zword).toEqual({
      command: '/home/ghost/.local/bin/zword-mcp',
      args: ['--store', '/home/ghost/zword/store', '--import-root', '/home/ghost/zword/samples'],
      description: 'Zword 逆向分析',
      timeout: 900,
    })
  })

  it('容器模式下收集允许的外部本机 HTTP MCP 端口并拦截受保护控制端口', () => {
    const mcp: Options['mcp'] = {
      enabled: true,
      servers: [
        {
          id: 'zword-http',
          name: 'Zword HTTP',
          transport: 'http',
          url: 'http://localhost:8765/mcp',
          command: '',
          args: [],
          env: {},
          headers: { Authorization: 'Bearer token123' },
          enabled: true,
          exposeToDirector: true,
          exposeToWorkers: true,
          tools: ['pi'],
          timeoutMs: 45_000,
        },
        {
          id: 'blocked-admin',
          name: '误配控制端口',
          transport: 'http',
          url: 'http://127.0.0.1:8787/mcp',
          command: '',
          args: [],
          env: {},
          headers: {},
          enabled: true,
          exposeToDirector: true,
          exposeToWorkers: true,
          tools: ['pi'],
          timeoutMs: 20_000,
        },
      ],
    }

    const res = buildPiMcpConfig({
      ...baseSuperagent,
      mcp,
      inContainer: true,
      blockedLoopbackPorts: [8787, 9090],
    })

    expect(res.forwardLoopbackPorts).toEqual([8765])
    expect(res.config.mcpServers['zword-http']).toEqual({
      type: 'http',
      url: 'http://127.0.0.1:8765/mcp',
      headers: { Authorization: 'Bearer token123' },
      description: 'Zword HTTP',
      timeout: 60,
    })
    expect(res.warnings.length).toBe(1)
    expect(res.warnings[0]).toContain('8787')
  })

  it('防止相似前缀目录（如 /home/ghost/superagent-tools-extra）被误匹配成 /opt/sa', () => {
    const fsOps = mockLinuxFs({
      existing: [
        '/home/ghost/superagent-tools',
        '/home/ghost/superagent-tools-extra/data',
      ],
    })

    const mcp: Options['mcp'] = {
      enabled: true,
      servers: [
        {
          id: 'custom',
          name: 'Custom',
          transport: 'stdio',
          url: '',
          command: 'npx',
          args: ['--dir', '/home/ghost/superagent-tools-extra/data'],
          env: {},
          headers: {},
          enabled: true,
          exposeToDirector: true,
          exposeToWorkers: true,
          tools: ['pi'],
          timeoutMs: 20_000,
        },
      ],
    }

    const res = buildPiMcpConfig({
      ...baseSuperagent,
      mcp,
      inContainer: true,
      fsOps,
    })

    expect((res.config.mcpServers.custom as { args: string[] }).args).toEqual([
      '--dir',
      '/home/ghost/superagent-tools-extra/data',
    ])
    expect(res.warnings.length).toBe(1)
  })
})
