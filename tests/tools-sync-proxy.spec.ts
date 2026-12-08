/**
 * M1 综合测试套件：
 * - 5 大 AI 工具（pi / claude-code / codex / opencode / agy，含 pi-cli 归一化）MCP 与 SKILL 无损同步及取消勾选清理；
 * - JSONC/TOML 原有注释保留、语法损坏文件保护与 `.ghosyn.bak` 备份；
 * - 模型服务商双模式（official vs third_party）持久化与协议兼容性校验；
 * - 本地受控 TLS MITM 代理（含纯 Node 私有根 CA、modelOverride 映射、上游代理链复用、非拦截域名透传）；
 * - ProxyProbe 两阶段实测矩阵（CA 信任成功 vs Cert Pinning/未信任 CA 失败自动回退 env_baseurl_gateway）；
 * - MultiRunnerExecutor 短效网关令牌签发回收与环境变量隔离；
 * - `handleToolsSyncRoutes` 全部独立路由契约验证。
 */
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { Agent as HttpAgent, createServer as createHttpServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { connect as netConnect, createServer as createNetServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Duplex } from 'node:stream'
import { connect as tlsConnect } from 'node:tls'
import { afterEach, describe, expect, it } from 'vitest'
import { EventLog } from '../src/ledger/events.ts'
import { Ledger } from '../src/ledger/ledger.ts'
import { createGateway } from '../src/gateway/gateway.ts'
import { OptionsStore, defaultOptions } from '../src/admin/options.ts'
import { handleToolsSyncRoutes } from '../src/admin/routes/tools-sync.ts'
import type { AdminRouteDeps } from '../src/admin/routes/types.ts'
import type { EngineForExecutor, Ticket } from '../src/core/index.ts'
import { buildSafeCliEnv } from '../src/executor/adapters.ts'
import { RunnerRegistry, type RunnerAdapter } from '../src/executor/runner.ts'
import { MultiRunnerExecutor } from '../src/executor/runner-executor.ts'
import { SkillStore } from '../src/skills/store.ts'
import { LocalProviderProxy, ensureLocalProxyCa } from '../src/tools/local-proxy.ts'
import { ProxyProbeService, buildBaseUrlGatewayEnv } from '../src/tools/proxy-probe.ts'
import {
  ToolSyncError,
  ToolSyncService,
  editCodexTomlMcpSections,
  validateBasicTomlSyntax,
} from '../src/tools/sync-service.ts'

const tempDirs: string[] = []
const openDbs: DatabaseSync[] = []

function makeTempDir(prefix = 'ghosyn-m1-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (openDbs.length > 0) {
    const db = openDbs.pop()!
    try { db.close() } catch { /* ignore */ }
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!
    rmSync(d, { recursive: true, force: true })
  }
})

function createTestEnv(root: string) {
  const stateDir = join(root, 'state')
  const homeDir = join(root, 'home')
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(homeDir, { recursive: true })

  const options = new OptionsStore(join(stateDir, 'options.json'), defaultOptions({}))
  const db = new DatabaseSync(join(stateDir, 'sa.db'))
  openDbs.push(db)
  const skills = new SkillStore(db, join(stateDir, 'skills'))
  const events = new EventLog(db)
  const ledger = new Ledger(db)

  // 显式置空隔离进程环境变量，保证测试只走临时 homeDir
  const env: Record<string, string | undefined> = {
    HOME: homeDir,
    XDG_CONFIG_HOME: join(homeDir, '.config'),
  }
  const sync = new ToolSyncService({
    stateDir,
    optionsStore: options,
    skillsStore: skills,
    homeDir,
    env,
  })
  return { stateDir, homeDir, env, options, db, skills, events, ledger, sync }
}

/** 启动本地 HTTP 模拟网关/三方上游服务器。 */
async function startMockUpstream() {
  const received: Array<{ path: string; headers: IncomingMessage['headers']; body: Record<string, unknown> }> = []
  const server = createHttpServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      let body: Record<string, unknown> = {}
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
      } catch { /* ignore */ }
      received.push({ path: req.url ?? '/', headers: req.headers, body })
      const payload = JSON.stringify({
        id: 'mock_resp_1',
        model: body.model ?? 'unknown',
        content: [{ type: 'text', text: 'PONG' }],
      })
      res.writeHead(200, {
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(payload)),
      })
      res.end(payload)
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address() as { port: number }
  return {
    port: addr.port,
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    received,
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  }
}

/** 启动一个本地测试用上游 HTTP CONNECT 代理（用于验证 options.proxy 上游代理链复用）。 */
async function startMockUpstreamProxy(hostMap: Record<string, number> = {}) {
  const connectHosts: string[] = []
  const httpPaths: string[] = []
  const server = createHttpServer((req: IncomingMessage, res: ServerResponse) => {
    httpPaths.push(req.url ?? '')
    const u = new URL(req.url!)
    const mappedPort = hostMap[u.hostname]
    const targetHost = mappedPort ? '127.0.0.1' : u.hostname
    const targetPort = mappedPort ?? (Number(u.port) || 80)
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const fwd = httpRequest({
        hostname: targetHost,
        port: targetPort,
        method: req.method,
        path: `${u.pathname}${u.search}`,
        headers: req.headers,
      }, upRes => {
        res.writeHead(upRes.statusCode ?? 502, upRes.headers)
        upRes.pipe(res)
      })
      const buf = Buffer.concat(chunks)
      if (buf.length > 0) fwd.write(buf)
      fwd.end()
    })
  })
  server.on('connect', (req, clientSocket: Socket, head) => {
    connectHosts.push(req.url ?? '')
    const [rawHost, portStr] = (req.url ?? '').split(':')
    const mappedPort = rawHost ? hostMap[rawHost] : undefined
    const targetHost = mappedPort ? '127.0.0.1' : rawHost!
    const targetPort = mappedPort ?? (Number(portStr) || 443)
    const sock = netConnect(targetPort, targetHost, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length > 0) sock.write(head)
      clientSocket.pipe(sock)
      sock.pipe(clientSocket)
    })
    sock.on('error', () => clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address() as { port: number }
  return {
    url: `http://127.0.0.1:${addr.port}`,
    connectHosts,
    httpPaths,
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  }
}

/** 通过本地 MITM 代理向目标 HTTPS URL 发送一次请求（可指定是否信任代理 CA）。 */
function httpsRequestViaProxy(opts: {
  proxyUrl: string
  targetUrl: string
  method?: string
  headers?: Record<string, string>
  body?: string
  caPem?: string
  rejectUnauthorized?: boolean
}): Promise<{ status: number; body: string }> {
  const proxy = new URL(opts.proxyUrl)
  const target = new URL(opts.targetUrl)
  const port = target.port ? Number(target.port) : 443
  const authority = `${target.hostname}:${port}`
  const proxyAuth = (proxy.username || proxy.password)
    ? `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString('base64')}`
    : undefined

  return new Promise((resolve, reject) => {
    const connectReq = httpRequest({
      hostname: proxy.hostname,
      port: Number(proxy.port),
      method: 'CONNECT',
      path: authority,
      headers: {
        host: authority,
        ...(proxyAuth ? { 'proxy-authorization': proxyAuth } : {}),
      },
      agent: false,
    })
    connectReq.once('error', reject)
    connectReq.once('connect', (connectRes, socket, head) => {
      if (connectRes.statusCode !== 200) {
        socket.destroy()
        reject(new Error(`CONNECT failed: ${connectRes.statusCode}`))
        return
      }
      if (head.length > 0) socket.unshift(head)
      const tlsSock = tlsConnect({
        socket,
        servername: target.hostname,
        ...(opts.caPem ? { ca: opts.caPem } : {}),
        rejectUnauthorized: opts.rejectUnauthorized ?? true,
        ALPNProtocols: ['http/1.1'],
      })
      tlsSock.once('error', reject)

      class TunnelAgent extends HttpAgent {
        override createConnection() {
          return tlsSock
        }
      }
      const agent = new TunnelAgent({ keepAlive: false, maxSockets: 1 })
      const req = httpRequest({
        hostname: target.hostname,
        port,
        method: opts.method ?? 'POST',
        path: `${target.pathname}${target.search}`,
        headers: {
          host: target.host,
          ...(opts.headers ?? {}),
          ...(opts.body ? { 'content-length': String(Buffer.byteLength(opts.body)) } : {}),
        },
        agent,
      }, res => {
        const chunks: Buffer[] = []
        let ended = false
        const cleanup = (): void => {
          agent.destroy()
          tlsSock.destroy()
        }
        res.on('data', (c: Buffer) => chunks.push(c))
        res.once('error', err => {
          cleanup()
          reject(err)
        })
        res.once('close', () => {
          if (!ended) {
            cleanup()
            reject(new Error('upstream response closed prematurely'))
          }
        })
        res.on('end', () => {
          ended = true
          cleanup()
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') })
        })
      })
      req.once('error', err => {
        agent.destroy()
        tlsSock.destroy()
        reject(err)
      })
      if (opts.body) req.write(opts.body)
      req.end()
    })
    connectReq.end()
  })
}

describe('M1: MCP & SKILL 跨工具统一同步引擎（Magpie 模式）', () => {
  it('支持 Schema/SkillStore 将 pi-cli 归一化为 pi 并完成旧 SQLite 列安全迁移', () => {
    const root = makeTempDir()
    const db = new DatabaseSync(':memory:')
    // 模拟未包含 enabled_tools 的旧版表结构
    db.exec(`
      CREATE TABLE skills (
        id TEXT PRIMARY KEY,
        slug TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        scope TEXT NOT NULL DEFAULT 'both',
        triggers_json TEXT NOT NULL DEFAULT '[]',
        tags_json TEXT NOT NULL DEFAULT '[]',
        content TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        preferred_runner_id TEXT,
        active_version INTEGER NOT NULL DEFAULT 1,
        previous_version INTEGER,
        use_count INTEGER NOT NULL DEFAULT 0,
        last_used_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `)
    const skills = new SkillStore(db, join(root, 'skills'))
    const created = skills.save({
      name: '跨工具规范技能',
      description: '测试 enabledTools 归一化',
      content: '请遵循测试驱动开发。',
      enabledTools: ['pi-cli', 'codex', 'pi', 'agy'],
    })
    expect(created.enabledTools).toEqual(['pi', 'codex', 'agy'])

    const options = new OptionsStore(join(root, 'options.json'), defaultOptions({}))
    options.updateMcp({
      enabled: true,
      servers: [{
        id: 'context7',
        name: 'Context7',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@upstash/context7-mcp'],
        tools: ['pi-cli', 'claude-code', 'pi'],
      }],
    })
    expect(options.get().mcp.servers[0]!.tools).toEqual(['pi', 'claude-code'])
  })

  it('向 5 个工具无损同步 MCP 与 SKILL、保留 JSONC/TOML 注释与用户手工条目，取消勾选仅删除受管项', () => {
    const root = makeTempDir()
    const { homeDir, options, skills, sync } = createTestEnv(root)

    // 预置 5 个工具已有原生配置（含注释、用户手写 MCP 与 pi 内置 superagent）
    const claudePath = join(homeDir, '.claude.json')
    writeFileSync(claudePath, `{
  // Claude 用户注释必须保留
  "theme": "dark",
  "mcpServers": {
    "manual_claude": { "command": "echo", "args": ["keep-me"] }
  }
}\n`)

    const codexDir = join(homeDir, '.codex')
    mkdirSync(codexDir, { recursive: true })
    const codexPath = join(codexDir, 'config.toml')
    writeFileSync(codexPath, `# Codex 全局头部注释
model = "gpt-5.4"

# 用户手工配置的 MCP
[mcp_servers.manual_codex]
command = "npx"
args = ["manual-codex"]

# 保留其他配置节
[profiles.fast]
model = "o4-mini"
`)

    const piDir = join(homeDir, '.pi', 'agent')
    mkdirSync(piDir, { recursive: true })
    const piPath = join(piDir, 'mcp.json')
    writeFileSync(piPath, JSON.stringify({
      mcpServers: {
        superagent: { url: 'http://127.0.0.1:9999/mcp', exposure: 'direct' },
        manual_pi: { command: 'node', args: ['manual.js'] },
      },
    }, null, 2))

    const ocDir = join(homeDir, '.config', 'opencode')
    mkdirSync(ocDir, { recursive: true })
    const ocPath = join(ocDir, 'opencode.jsonc')
    writeFileSync(ocPath, `{
  // OpenCode 注释保留测试
  "model": "anthropic/claude-sonnet-4-6",
  "mcp": {
    /* 用户手写远程 MCP */
    "manual_oc": { "type": "remote", "url": "https://manual.example.com/mcp" }
  }
}\n`)

    const agyDir = join(homeDir, '.gemini', 'antigravity')
    mkdirSync(agyDir, { recursive: true })
    const agyPath = join(agyDir, 'mcp_config.json')
    writeFileSync(agyPath, JSON.stringify({
      mcpServers: {
        manual_agy: { command: 'python3', args: ['-m', 'manual_agy'] },
      },
    }, null, 2))

    // 预置用户手写 SKILL（绝不能被删除）
    for (const d of [
      join(homeDir, '.claude', 'skills', 'user-handwritten'),
      join(codexDir, 'skills', 'user-handwritten'),
      join(piDir, 'skills', 'user-handwritten'),
      join(ocDir, 'skills', 'user-handwritten'),
      join(agyDir, 'skills', 'user-handwritten'),
    ]) {
      mkdirSync(d, { recursive: true })
      writeFileSync(join(d, 'SKILL.md'), '# 用户手写技能\n保持不变。\n')
    }

    // 写入 Ghosyn MCP 与 SKILL 并勾选全部 5 个工具
    options.updateMcp({
      enabled: true,
      servers: [
        {
          id: 'ghosyn-stdio',
          name: 'Ghosyn Stdio',
          transport: 'stdio',
          command: 'npx',
          args: ['-y', '@example/mcp'],
          env: { MCP_TOKEN: 'secret-token' },
          enabled: true,
          tools: ['pi-cli', 'claude-code', 'codex', 'opencode', 'agy'],
        },
        {
          id: 'ghosyn-http',
          name: 'Ghosyn HTTP',
          transport: 'http',
          url: 'https://mcp.example.com/rpc',
          headers: { 'x-custom': 'val' },
          enabled: true,
          tools: ['claude-code', 'codex', 'opencode'],
        },
      ],
    })

    const sk1 = skills.save({
      slug: 'ghosyn-sop',
      name: 'Ghosyn 标准流程',
      description: '测试跨工具技能分发',
      content: '先查日志再改代码。',
      enabledTools: ['pi', 'claude-code', 'codex', 'opencode', 'agy'],
    })

    // 1. 预览 Diff（此时磁盘尚未改动）
    const preview = sync.previewSync()
    expect(preview.ok).toBe(true)
    expect(preview.items.some(i => i.toolId === 'codex' && i.kind === 'mcp' && i.diff.includes('[mcp_servers.ghosyn-stdio]'))).toBe(true)
    expect(readFileSync(codexPath, 'utf8')).not.toContain('ghosyn-stdio')

    // 2. 执行同步
    const execRes = sync.applySync()
    expect(execRes.ok).toBe(true)
    expect(existsSync(`${claudePath}.ghosyn.bak`)).toBe(true)
    expect(existsSync(`${codexPath}.ghosyn.bak`)).toBe(true)

    // 检验注释、原有配置、用户手写 MCP 及内置 superagent 均完整保留
    const claudeAfter = readFileSync(claudePath, 'utf8')
    expect(claudeAfter).toContain('// Claude 用户注释必须保留')
    expect(claudeAfter).toContain('"manual_claude"')
    expect(claudeAfter).toContain('"ghosyn-stdio"')
    expect(claudeAfter).toContain('"ghosyn-http"')

    const codexAfter = readFileSync(codexPath, 'utf8')
    expect(codexAfter).toContain('# Codex 全局头部注释')
    expect(codexAfter).toContain('# 用户手工配置的 MCP')
    expect(codexAfter).toContain('[mcp_servers.manual_codex]')
    expect(codexAfter).toContain('# 保留其他配置节')
    expect(codexAfter).toContain('[profiles.fast]')
    expect(codexAfter).toContain('[mcp_servers.ghosyn-stdio]')
    expect(codexAfter).toContain('[mcp_servers.ghosyn-stdio.env]')
    expect(codexAfter).toContain('[mcp_servers.ghosyn-http]')
    expect(codexAfter).toContain('[mcp_servers.ghosyn-http.http_headers]')

    const piAfter = JSON.parse(readFileSync(piPath, 'utf8')) as { mcpServers: Record<string, unknown> }
    expect(piAfter.mcpServers.superagent).toBeDefined()
    expect(piAfter.mcpServers.manual_pi).toBeDefined()
    expect(piAfter.mcpServers['ghosyn-stdio']).toBeDefined()

    const ocAfter = readFileSync(ocPath, 'utf8')
    expect(ocAfter).toContain('// OpenCode 注释保留测试')
    expect(ocAfter).toContain('/* 用户手写远程 MCP */')
    expect(ocAfter).toContain('"manual_oc"')
    expect(ocAfter).toContain('"type": "local"')
    expect(ocAfter).toContain('"type": "remote"')

    const agyAfter = JSON.parse(readFileSync(agyPath, 'utf8')) as { mcpServers: Record<string, unknown> }
    expect(agyAfter.mcpServers.manual_agy).toBeDefined()
    expect(agyAfter.mcpServers['ghosyn-stdio']).toBeDefined()

    // 检验 5 工具 SKILL.md 写入与用户手写技能保留
    for (const skillFile of [
      join(homeDir, '.claude', 'skills', 'ghosyn-sop', 'SKILL.md'),
      join(codexDir, 'skills', 'ghosyn-sop', 'SKILL.md'),
      join(piDir, 'skills', 'ghosyn-sop', 'SKILL.md'),
      join(ocDir, 'skills', 'ghosyn-sop', 'SKILL.md'),
      join(agyDir, 'skills', 'ghosyn-sop', 'SKILL.md'),
    ]) {
      expect(existsSync(skillFile)).toBe(true)
      expect(readFileSync(skillFile, 'utf8')).toContain('先查日志再改代码。')
    }

    // 3. 取消勾选部分工具：从 codex / opencode / pi 移除 ghosyn-stdio，从 claude-code / codex 移除 ghosyn-sop
    sync.updateAssignments({
      mcps: [{ id: 'ghosyn-stdio', tools: ['claude-code', 'agy'] }],
      skills: [{ id: sk1.id, enabledTools: ['pi', 'opencode', 'agy'] }],
    })
    const res2 = sync.applySync()
    expect(res2.ok).toBe(true)

    // 验证取消勾选后仅受管条目被移除，用户手工配置与 pi superagent 毫发无伤
    const codexUnchecked = readFileSync(codexPath, 'utf8')
    expect(codexUnchecked).not.toContain('[mcp_servers.ghosyn-stdio]')
    expect(codexUnchecked).toContain('[mcp_servers.ghosyn-http]')
    expect(codexUnchecked).toContain('[mcp_servers.manual_codex]')
    expect(codexUnchecked).toContain('# Codex 全局头部注释')
    expect(codexUnchecked).toContain('[profiles.fast]')

    const piUnchecked = JSON.parse(readFileSync(piPath, 'utf8')) as { mcpServers: Record<string, unknown> }
    expect(piUnchecked.mcpServers['ghosyn-stdio']).toBeUndefined()
    expect(piUnchecked.mcpServers.superagent).toBeDefined()
    expect(piUnchecked.mcpServers.manual_pi).toBeDefined()

    const ocUnchecked = readFileSync(ocPath, 'utf8')
    expect(ocUnchecked).not.toContain('"ghosyn-stdio"')
    expect(ocUnchecked).toContain('"manual_oc"')
    expect(ocUnchecked).toContain('"ghosyn-http"')

    expect(existsSync(join(homeDir, '.claude', 'skills', 'ghosyn-sop', 'SKILL.md'))).toBe(false)
    expect(existsSync(join(codexDir, 'skills', 'ghosyn-sop', 'SKILL.md'))).toBe(false)
    expect(existsSync(join(homeDir, '.claude', 'skills', 'user-handwritten', 'SKILL.md'))).toBe(true)
    expect(existsSync(join(codexDir, 'skills', 'user-handwritten', 'SKILL.md'))).toBe(true)
  })

  it('原配置文件存在语法损坏时中止写入并保留原文件不破坏', () => {
    const root = makeTempDir()
    const { homeDir, options, sync } = createTestEnv(root)

    const ocDir = join(homeDir, '.config', 'opencode')
    mkdirSync(ocDir, { recursive: true })
    const brokenJsonc = '{ "mcp": { "broken": [1, 2 }\n'
    const ocPath = join(ocDir, 'opencode.jsonc')
    writeFileSync(ocPath, brokenJsonc)

    const codexDir = join(homeDir, '.codex')
    mkdirSync(codexDir, { recursive: true })
    const brokenToml = '[mcp_servers.broken\ncommand = "echo"\n'
    const codexPath = join(codexDir, 'config.toml')
    writeFileSync(codexPath, brokenToml)

    options.updateMcp({
      enabled: true,
      servers: [{
        id: 's1',
        name: 'S1',
        transport: 'stdio',
        command: 'echo',
        tools: ['opencode', 'codex', 'claude-code'],
      }],
    })

    const preview = sync.previewSync(['opencode', 'codex', 'claude-code'])
    expect(preview.ok).toBe(false)
    expect(preview.warnings.length).toBeGreaterThanOrEqual(2)

    const execRes = sync.applySync(['opencode', 'codex', 'claude-code'])
    expect(execRes.ok).toBe(false)
    // 损坏的原文件一字未改
    expect(readFileSync(ocPath, 'utf8')).toBe(brokenJsonc)
    expect(readFileSync(codexPath, 'utf8')).toBe(brokenToml)
    // 未损坏的工具仍成功同步
    expect(execRes.results.find(r => r.toolId === 'claude-code')?.ok).toBe(true)
  })
})

describe('M1: 模型服务商双模式策略与协议校验', () => {
  it('持久化 tool-provider-policy.json 并严格校验服务商存在性与协议兼容性', () => {
    const root = makeTempDir()
    const { stateDir, options, sync } = createTestEnv(root)

    const curModels = options.get().models
    options.updateModels({
      providers: [
        ...curModels.providers,
        {
          id: 'ant-relay',
          name: 'Anthropic 中转',
          api: 'anthropic-messages',
          baseUrl: 'https://ant.example.com',
          apiKey: 'sk-ant-real-key',
          sessionHeader: '',
          enabled: true,
          models: [{
            id: 'claude-sonnet-4-6',
            label: 'Sonnet 4.6',
            description: '',
            reasoning: true,
            vision: true,
            contextWindow: 200_000,
            maxTokens: 64_000,
            autoPick: true,
            price: { input: 3, cacheRead: 0.3, output: 15 },
          }],
        },
        {
          id: 'disabled-oai',
          name: '已停用 OpenAI',
          api: 'openai-responses',
          baseUrl: 'https://oai.example.com/v1',
          apiKey: 'sk-oai-real',
          sessionHeader: '',
          enabled: false,
          models: [{
            id: 'gpt-5.4',
            label: 'GPT-5.4',
            description: '',
            reasoning: true,
            vision: true,
            contextWindow: 200_000,
            maxTokens: 64_000,
            autoPick: true,
            price: { input: 2, cacheRead: 0.2, output: 10 },
          }],
        },
      ],
      routing: curModels.routing,
    })

    // 1. claude-code 绑定 openai-completions 协议服务商 -> 拒绝
    expect(() => sync.updateProviderPolicy({
      defaultMode: 'official',
      tools: {
        'claude-code': { mode: 'third_party', providerId: 'default' },
      },
    })).toThrow(ToolSyncError)

    // 2. codex 绑定 anthropic-messages 协议服务商 -> 拒绝
    expect(() => sync.updateProviderPolicy({
      defaultMode: 'official',
      tools: {
        codex: { mode: 'third_party', providerId: 'ant-relay' },
      },
    })).toThrow(ToolSyncError)

    // 3. 绑定已停用或不存在的服务商 -> 拒绝
    expect(() => sync.updateProviderPolicy({
      defaultMode: 'official',
      tools: {
        codex: { mode: 'third_party', providerId: 'disabled-oai' },
      },
    })).toThrow(/未启用/)

    // 4. 合法双模式配置持久化
    const saved = sync.updateProviderPolicy({
      defaultMode: 'official',
      tools: {
        'claude-code': {
          mode: 'third_party',
          providerId: 'ant-relay',
          model: 'claude-sonnet-4-6',
          modelOverride: { 'claude-opus-4-6': 'claude-sonnet-4-6' },
        },
        codex: { mode: 'official' },
      },
    })
    expect(saved.tools['claude-code']?.providerId).toBe('ant-relay')
    expect(saved.tools['claude-code']?.modelOverride).toEqual({ 'claude-opus-4-6': 'claude-sonnet-4-6' })
    const policyPath = join(stateDir, 'tool-provider-policy.json')
    expect(existsSync(policyPath)).toBe(true)
    if (process.platform !== 'win32') {
      expect(statSync(policyPath).mode & 0o777).toBe(0o600)
    }
  })
})

describe('M1: LocalProviderProxy 与 ProxyProbe 两阶段实测矩阵', () => {
  it('本地受控 MITM 代理可拦截官方域名、完成 modelOverride 映射与认证头替换，并支持上游代理链与非拦截域名透传', async () => {
    const root = makeTempDir()
    const { stateDir } = createTestEnv(root)
    const upstream = await startMockUpstream()

    // 再起一个非拦截官方域名测试 HTTPS 服务器，验证“非拦截域名不截断/直连透传”
    const ca = ensureLocalProxyCa(stateDir)
    const passthroughHttps = createHttpsServer({
      key: readFileSync(ca.keyPath, 'utf8'),
      cert: readFileSync(ca.certPath, 'utf8'),
    }, (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ direct: true }))
    })
    await new Promise<void>(resolve => passthroughHttps.listen(0, '127.0.0.1', () => resolve()))
    const passthroughPort = (passthroughHttps.address() as { port: number }).port

    const upstreamProxy = await startMockUpstreamProxy({
      'relay.example.test': upstream.port,
      'passthrough.example.test': passthroughPort,
    })

    const intercepted: string[] = []
    const proxy = new LocalProviderProxy({
      stateDir,
      interceptDomains: ['api.anthropic.com'],
      resolveTarget: ({ host }) => {
        if (host !== 'api.anthropic.com') return undefined
        return {
          toolId: 'claude-code',
          provider: {
            id: 'glm-ant',
            name: 'GLM Anthropic Relay',
            api: 'anthropic-messages',
            baseUrl: 'http://relay.example.test/v1',
            apiKey: 'sk-real-secret-upstream',
            sessionHeader: 'x-session-id',
            enabled: true,
            models: [{
              id: 'glm-5-turbo',
              label: 'GLM 5 Turbo',
              description: '',
              reasoning: false,
              vision: false,
              contextWindow: 128_000,
              maxTokens: 8192,
              autoPick: true,
              price: { input: 0, cacheRead: 0, output: 0 },
            }],
          },
          modelOverride: { 'claude-sonnet-4-6': 'glm-5-turbo' },
          sessionId: 'ticket-abc',
        }
      },
      // 显式测试当启用 options.proxy 且目标不在 noProxy 时，复用上游代理链
      getUpstreamProxy: () => ({
        enabled: true,
        url: upstreamProxy.url,
        noProxy: '127.0.0.1,localhost',
      }),
      onIntercepted: ev => intercepted.push(`${ev.host}:${ev.originalModel}->${ev.mappedModel}:viaProxy=${ev.viaUpstreamProxy}`),
    })

    try {
      await proxy.listen(0)

      // 1. 通过真实子进程 Node + NODE_EXTRA_CA_CERTS + HTTPS_PROXY 发起向 https://api.anthropic.com/v1/messages 的请求
      const childScript = `
        const http = require('node:http');
        const tls = require('node:tls');
        const p = new URL(process.env.HTTPS_PROXY);
        const req = http.request({ hostname: p.hostname, port: Number(p.port), method: 'CONNECT', path: 'api.anthropic.com:443', headers: { host: 'api.anthropic.com:443' } });
        req.on('connect', (r, sock) => {
          const ts = tls.connect({ socket: sock, servername: 'api.anthropic.com', ALPNProtocols: ['http/1.1'] });
          ts.once('error', e => { console.error(e.message); process.exit(2); });
          class A extends http.Agent { createConnection() { return ts; } }
          const agent = new A({ keepAlive: false });
          const inner = http.request({
            hostname: 'api.anthropic.com',
            port: 443,
            method: 'POST',
            path: '/v1/messages',
            headers: { host: 'api.anthropic.com', 'content-type': 'application/json', 'x-api-key': 'sk-client-placeholder' },
            agent
          }, res => {
            let d = '';
            res.on('data', c => d += c);
            res.on('end', () => { process.stdout.write(JSON.stringify({ status: res.statusCode, body: JSON.parse(d) })); process.exit(0); });
          });
          inner.on('error', e => { console.error(e.message); process.exit(2); });
          inner.end(JSON.stringify({ model: 'claude-sonnet-4-6', messages: [{ role: 'user', content: 'hi' }] }));
        });
        req.on('error', e => { console.error(e.message); process.exit(3); });
        req.end();
      `
      const childOut = await new Promise<{ code: number; stdout: string; stderr: string }>(resolve => {
        const c = spawn(process.execPath, ['-e', childScript], {
          env: buildSafeCliEnv(proxy.buildChildEnv('claude-code')),
          stdio: ['ignore', 'pipe', 'pipe'],
        })
        let stdout = ''
        let stderr = ''
        c.stdout.on('data', d => { stdout += d.toString() })
        c.stderr.on('data', d => { stderr += d.toString() })
        c.on('close', code => resolve({ code: code ?? 1, stdout, stderr }))
      })
      expect(childOut.code, childOut.stderr).toBe(0)
      const parsedOut = JSON.parse(childOut.stdout) as { status: number; body: { model: string } }
      expect(parsedOut.status).toBe(200)
      expect(parsedOut.body.model).toBe('glm-5-turbo')

      // 验证上游收到的是替换后的真实 API Key、Session 头与映射后模型名，且经过了上游代理
      expect(upstream.received).toHaveLength(1)
      expect(upstream.received[0]!.headers['x-api-key']).toBe('sk-real-secret-upstream')
      expect(upstream.received[0]!.headers['x-session-id']).toBe('ticket-abc')
      expect(upstream.received[0]!.body.model).toBe('glm-5-turbo')
      expect(upstreamProxy.httpPaths.length).toBe(1)
      expect(intercepted[0]).toBe('api.anthropic.com:claude-sonnet-4-6->glm-5-turbo:viaProxy=true')

      // 2. 非拦截域名走透明隧道（经由上游代理 CONNECT）且不被 MITM 拦截
      const directRes = await httpsRequestViaProxy({
        proxyUrl: proxy.proxyUrl,
        targetUrl: `https://passthrough.example.test:${passthroughPort}/ping`,
        method: 'GET',
        rejectUnauthorized: false,
      })
      expect(directRes.status).toBe(200)
      expect(JSON.parse(directRes.body)).toEqual({ direct: true })
      expect(upstreamProxy.connectHosts).toContain(`passthrough.example.test:${passthroughPort}`)
    } finally {
      await proxy.close()
      await new Promise<void>(resolve => passthroughHttps.close(() => resolve()))
      await upstreamProxy.close()
      await upstream.close()
    }
  })

  it('ProxyProbe 实测：CA 信任成功采用 local_mitm_proxy，Cert Pinning/未信任 CA 失败自动回退 env_baseurl_gateway', async () => {
    const root = makeTempDir()
    const { stateDir, options, sync } = createTestEnv(root)
    const gatewayUpstream = await startMockUpstream()
    let probeTokensIssued = 0
    let probeTokensCleaned = 0

    // 模拟 5 个工具二进制均存在，其中 claude-code 与 opencode 信任注入 CA；
    // codex 与 agy 模拟 Go/Rust 静态二进制拒绝自签 CA（触发 Cert Pinning / UNABLE_TO_VERIFY_LEAF_SIGNATURE）；
    // pi 走 native_config_override
    const probe = new ProxyProbeService({
      stateDir,
      optionsStore: options,
      toolSync: sync,
      resolveBin: bin => `/usr/local/bin/${bin}`,
      gatewayUrl: () => gatewayUpstream.baseUrl.replace(/\/v1$/, ''),
      prepareProbeToken: () => {
        probeTokensIssued += 1
        return {
          token: `tok_${probeTokensIssued}`,
          cleanup: () => { probeTokensCleaned += 1 },
        }
      },
      runMitmProbe: async ctx => {
        if (ctx.toolId === 'codex' || ctx.toolId === 'agy' || ctx.toolId === 'pi') {
          // 不传 caPem（模拟忽略 NODE_EXTRA_CA_CERTS / Cert Pinning 或容器隔离环境下不走宿主 MITM）
          try {
            await httpsRequestViaProxy({
              proxyUrl: ctx.proxyUrl,
              targetUrl: `https://${ctx.officialDomain}/v1/chat/completions`,
              body: JSON.stringify({ model: 'gpt-5.4' }),
              rejectUnauthorized: true,
            })
            return { ok: true, status: 200 }
          } catch (err) {
            return { ok: false, error: err instanceof Error ? err.message : String(err) }
          }
        }
        const apiPath = ctx.toolId === 'claude-code' ? '/v1/messages' : '/v1/chat/completions'
        const r = await httpsRequestViaProxy({
          proxyUrl: ctx.proxyUrl,
          targetUrl: `https://${ctx.officialDomain}${apiPath}`,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'claude-sonnet-4-6' }),
          caPem: ctx.caCertPem,
        })
        return { ok: r.status === 200, status: r.status }
      },
      runBaseUrlProbe: async ctx => {
        if (ctx.toolId === 'pi') return { ok: true, status: 200 }
        // 直接请求注入的网关 BaseURL 验证通道 B 畅通
        const target = ctx.env.ANTHROPIC_BASE_URL ?? ctx.env.OPENAI_BASE_URL ?? ctx.env.GEMINI_API_BASE_URL ?? ctx.gatewayBaseUrl
        const res = await fetch(`${target}/messages`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${ctx.gatewayToken}` },
          body: JSON.stringify({ model: 'probe-target-model' }),
        })
        return { ok: res.ok, status: res.status }
      },
    })

    try {
      const report = await probe.probe()
      expect(report.results).toHaveLength(5)
      expect(report.capabilities['claude-code']?.preferredStrategy).toBe('local_mitm_proxy')
      expect(report.capabilities['claude-code']?.mitmSupported).toBe(true)
      expect(report.capabilities.opencode?.preferredStrategy).toBe('local_mitm_proxy')

      expect(report.capabilities.codex?.mitmSupported).toBe(false)
      expect(report.capabilities.codex?.preferredStrategy).toBe('env_baseurl_gateway')
      expect(report.capabilities.agy?.mitmSupported).toBe(false)
      expect(report.capabilities.agy?.preferredStrategy).toBe('env_baseurl_gateway')
      expect(report.capabilities.pi?.preferredStrategy).toBe('native_config_override')

      // 探测结束后所有短生命周期 probe token 均已回收
      expect(probeTokensIssued).toBe(5)
      expect(probeTokensCleaned).toBe(5)

      // 能力结论已持久落盘至 tool-provider-policy.json
      const persisted = sync.getProviderPolicy()
      expect(persisted.proxyCapabilities.codex?.preferredStrategy).toBe('env_baseurl_gateway')
      expect(persisted.proxyCapabilities['claude-code']?.preferredStrategy).toBe('local_mitm_proxy')
    } finally {
      await gatewayUpstream.close()
    }
  })
})

describe('M1: MultiRunnerExecutor 环境变量隔离、回退注入与令牌回收', () => {
  it('official 模式剥离网关覆盖变量；third_party 按策略注入 MITM 或 BaseURL 网关令牌并在 finally 回收', async () => {
    const root = makeTempDir()
    const { db, events, ledger } = createTestEnv(root)
    const wsRoot = join(root, 'ws')
    mkdirSync(wsRoot, { recursive: true })

    // 验证 buildSafeCliEnv 白名单包含 REQUESTS_CA_BUNDLE/CURL_CA_BUNDLE，并在 official 模式下剥离网关变量
    const safeOfficial = buildSafeCliEnv(
      {
        REQUESTS_CA_BUNDLE: '/tmp/ca.crt',
        CURL_CA_BUNDLE: '/tmp/ca.crt',
        ANTHROPIC_BASE_URL: 'http://127.0.0.1:9999',
        OPENAI_BASE_URL: 'http://127.0.0.1:9999/v1',
        ANTHROPIC_API_KEY: 'leak-key',
      },
      { PATH: process.env.PATH ?? '' },
      { providerMode: 'official' },
    )
    expect(safeOfficial.REQUESTS_CA_BUNDLE).toBe('/tmp/ca.crt')
    expect(safeOfficial.CURL_CA_BUNDLE).toBe('/tmp/ca.crt')
    expect(safeOfficial.ANTHROPIC_BASE_URL).toBeUndefined()
    expect(safeOfficial.OPENAI_BASE_URL).toBeUndefined()
    expect(safeOfficial.ANTHROPIC_API_KEY).toBeUndefined()

    const capturedEnvs: Array<{ env?: Record<string, string>; proxyEnv?: Record<string, string> }> = []
    let tokenCleaned = 0
    let currentRuntimeMode: 'official' | 'third_party' = 'third_party'
    let currentStrategy: 'local_mitm_proxy' | 'env_baseurl_gateway' = 'env_baseurl_gateway'

    const fakeAdapter: RunnerAdapter = {
      id: 'claude-code',
      name: 'Fake Claude',
      kind: 'agent',
      available: () => true,
      runOnce: async input => {
        capturedEnvs.push({
          ...(input.env ? { env: { ...input.env } } : {}),
          ...(input.proxyEnv ? { proxyEnv: { ...input.proxyEnv } } : {}),
        })
        return {
          ok: true,
          runnerId: 'claude-code',
          exitCode: 0,
          stdout: 'done',
          stderr: '',
          durationMs: 5,
          costUsd: 0,
          artifacts: [],
        }
      },
    }
    const registry = new RunnerRegistry().register(fakeAdapter)

    const ticketMap = new Map<string, Ticket>()
    const fakeEngine = {
      assignmentStarted: () => {},
      inputsDelivered: () => {},
      inputsRead: () => {},
      assignmentInterrupted: () => {},
      report: () => { throw new Error('done') },
    } as unknown as EngineForExecutor

    const executor = new MultiRunnerExecutor({
      db,
      engine: () => fakeEngine,
      runners: registry,
      ledger,
      events,
      workspaceRoot: wsRoot,
      getTicket: id => ticketMap.get(id),
      proxyEnv: () => ({ ANTHROPIC_BASE_URL: 'http://stale-gateway', HTTPS_PROXY: 'http://127.0.0.1:7890' }),
      prepareGatewayToken: (tid, aid) => ({
        token: `tk_${tid}_${aid}`,
        cleanup: () => { tokenCleaned += 1 },
      }),
      resolveToolProviderRuntime: () => {
        if (currentRuntimeMode === 'official') {
          return { mode: 'official' }
        }
        if (currentStrategy === 'local_mitm_proxy') {
          return {
            mode: 'third_party',
            providerId: 'ant-relay',
            preferredStrategy: 'local_mitm_proxy',
            proxyEnv: {
              HTTPS_PROXY: 'http://127.0.0.1:43210',
              NODE_EXTRA_CA_CERTS: '/tmp/proxy-ca/ca.crt',
              REQUESTS_CA_BUNDLE: '/tmp/proxy-ca/ca.crt',
            },
          }
        }
        return {
          mode: 'third_party',
          providerId: 'ant-relay',
          preferredStrategy: 'env_baseurl_gateway',
          gatewayBaseUrl: 'http://127.0.0.1:18082',
        }
      },
    })

    const runOne = async (suffix: string) => {
      const trigId = `trig_${suffix}`
      const ticketId = `t_${suffix}`
      const assignId = `a_${suffix}`
      executor.setSelection(trigId, { runnerId: 'claude-code' })
      const ticket: Ticket = {
        id: ticketId,
        title: `Test ${suffix}`,
        origin: { triggerId: trigId, actor: 'op' },
        status: 'open',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        channels: [],
        inputs: [],
        undelivered: [],
        assignments: [{ id: assignId, state: 'pending', startedAt: new Date().toISOString() }],
      } as unknown as Ticket
      ticketMap.set(ticketId, ticket)
      executor.start(ticket, ticket.assignments[0]!)
      // 等待后台异步 runTicket 完成
      for (let i = 0; i < 60; i += 1) {
        if (!executor.isRunning(ticketId) && capturedEnvs.length > 0) {
          await new Promise(r => setTimeout(r, 15))
          if (!executor.isRunning(ticketId)) break
        }
        await new Promise(r => setTimeout(r, 15))
      }
    }

    // Case 1: env_baseurl_gateway 回退 -> 注入 BaseURL + 短效令牌，结束后回收
    currentRuntimeMode = 'third_party'
    currentStrategy = 'env_baseurl_gateway'
    await runOne('gw')
    expect(capturedEnvs[0]?.env?.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:18082/p/ant-relay')
    expect(capturedEnvs[0]?.env?.ANTHROPIC_AUTH_TOKEN).toBe('tk_t_gw_a_gw')
    expect(tokenCleaned).toBe(1)

    // Case 2: local_mitm_proxy -> 注入局部 CA 与 MITM 代理
    currentStrategy = 'local_mitm_proxy'
    await runOne('mitm')
    expect(capturedEnvs[1]?.proxyEnv?.HTTPS_PROXY).toBe('http://127.0.0.1:43210')
    expect(capturedEnvs[1]?.proxyEnv?.NODE_EXTRA_CA_CERTS).toBe('/tmp/proxy-ca/ca.crt')
    expect(capturedEnvs[1]?.env?.ANTHROPIC_BASE_URL).toBeUndefined()

    // Case 3: official -> 显式剥离网关变量
    currentRuntimeMode = 'official'
    await runOne('official')
    expect(capturedEnvs[2]?.proxyEnv?.ANTHROPIC_BASE_URL).toBeUndefined()
    expect(capturedEnvs[2]?.proxyEnv?.HTTPS_PROXY).toBe('http://127.0.0.1:7890')
    expect(capturedEnvs[2]?.env?.ANTHROPIC_BASE_URL).toBeUndefined()
  })
})

describe('M1: Admin tools-sync 独立路由契约验证', () => {
  function createMockRes() {
    let statusCode = 0
    let bodyText = ''
    const res = new EventEmitter() as unknown as ServerResponse & { status: number; json: () => unknown }
    const rawRes = res as unknown as Record<string, unknown>
    rawRes.writeHead = (code: number) => {
      statusCode = code
      return res
    }
    rawRes.end = (chunk?: string | Buffer) => {
      bodyText = chunk ? chunk.toString() : ''
      res.emit('finish')
      return res
    }
    Object.defineProperty(res, 'status', { get: () => statusCode })
    res.json = () => JSON.parse(bodyText)
    return res
  }

  function createMockReq(method: string, routeUrl: string, body?: unknown): IncomingMessage {
    const req = new EventEmitter() as unknown as IncomingMessage
    req.method = method
    req.url = routeUrl
    req.headers = { 'content-type': 'application/json' }
    queueMicrotask(() => {
      if (body !== undefined) req.emit('data', Buffer.from(JSON.stringify(body), 'utf8'))
      req.emit('end')
    })
    return req
  }

  it('完整处理 /tools/sync/*、/tools/assignments、/tools/provider-policy 与 /tools/proxy-probe', async () => {
    const root = makeTempDir()
    const { stateDir, options, events, sync } = createTestEnv(root)
    options.updateMcp({
      enabled: true,
      servers: [{ id: 'm1', name: 'M1', transport: 'stdio', command: 'echo', tools: [] }],
    })
    const probe = new ProxyProbeService({
      stateDir,
      optionsStore: options,
      toolSync: sync,
      resolveBin: () => undefined,
    })

    const deps = {
      events,
      toolSync: sync,
      proxyProbe: probe,
    } as unknown as AdminRouteDeps

    const call = async (method: string, route: string, body?: unknown) => {
      const req = createMockReq(method, `/api${route}`, body)
      const res = createMockRes()
      const handled = await handleToolsSyncRoutes(deps, {
        req,
        res,
        url: new URL(`http://localhost/api${route}`),
        method,
        route,
      })
      return { handled, status: res.status, body: handled ? res.json() : undefined }
    }

    // 非所属路由交回 false，不干扰既有 /tools/status
    expect((await call('GET', '/tools/status')).handled).toBe(false)

    // 1. GET state
    const st = await call('GET', '/tools/sync/state')
    expect(st.handled).toBe(true)
    expect(st.status).toBe(200)
    expect((st.body as { tools: unknown[] }).tools).toHaveLength(5)

    // 2. PUT assignments
    const putAssign = await call('PUT', '/tools/assignments', {
      mcps: [{ id: 'm1', tools: ['pi-cli', 'codex'] }],
    })
    expect(putAssign.status).toBe(200)
    expect((putAssign.body as { mcps: Array<{ tools: string[] }> }).mcps[0]!.tools).toEqual(['pi', 'codex'])

    // 3. POST preview & POST sync
    const prev = await call('POST', '/tools/sync/preview', { tools: ['codex'] })
    expect(prev.status).toBe(200)
    const exec = await call('POST', '/tools/sync', { tools: ['codex'] })
    expect(exec.status).toBe(200)

    // 4. PUT provider-policy 协议校验拒绝与合法保存
    await expect(call('PUT', '/tools/provider-policy', {
      defaultMode: 'official',
      tools: { 'claude-code': { mode: 'third_party', providerId: 'default' } },
    })).rejects.toThrow()

    const putPolicy = await call('PUT', '/tools/provider-policy', {
      defaultMode: 'official',
      tools: { codex: { mode: 'third_party', providerId: 'default' } },
    })
    expect(putPolicy.status).toBe(200)

    const getPolicy = await call('GET', '/tools/provider-policy')
    expect((getPolicy.body as { policy: { tools: { codex: { mode: string } } } }).policy.tools.codex.mode).toBe('third_party')

    // 5. POST proxy-probe
    const probed = await call('POST', '/tools/proxy-probe', { toolIds: ['codex'] })
    expect(probed.status).toBe(200)
    expect((probed.body as { results: unknown[] }).results).toHaveLength(1)
  })
})

describe('Gate 2 回归测试：LocalProviderProxy、TOML/MCP 一致性与 ProxyProbe', () => {
  it('CONNECT 与 TLS ClientHello 连发（head.length > 0）时正常完成 TLS MITM 握手与转发', async () => {
    const root = makeTempDir()
    const { stateDir } = createTestEnv(root)
    const upstream = await startMockUpstream()
    const ca = ensureLocalProxyCa(stateDir)
    const proxy = new LocalProviderProxy({
      stateDir,
      interceptDomains: ['api.anthropic.com'],
      resolveTarget: () => ({
        toolId: 'claude-code',
        provider: {
          id: 'ant',
          name: 'Anthropic Relay',
          api: 'anthropic-messages',
          baseUrl: upstream.baseUrl,
          apiKey: 'sk-ant-real',
          sessionHeader: '',
          enabled: true,
          models: [{
            id: 'claude-sonnet-4-6',
            label: 'Sonnet',
            description: '',
            reasoning: false,
            vision: false,
            contextWindow: 200_000,
            maxTokens: 8192,
            autoPick: true,
            price: { input: 0, cacheRead: 0, output: 0 },
          }],
        },
      }),
    })

    try {
      await proxy.listen(0)

      // 先从客户端 tlsConnect 捕获真实 ClientHello 字节，将其与 CONNECT 请求合并在同一次 TCP write 中连发
      const result = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const tcp = netConnect(proxy.port, '127.0.0.1')
        tcp.once('error', reject)

        let connectDone = false
        let handshakeBuffer = Buffer.alloc(0)

        // 构造桥接 Duplex 流：捕获 ClientHello 并在 CONNECT 200 之后双向透传加密帧
        let tlsClient: ReturnType<typeof tlsConnect> | undefined
        const bridge = new Duplex({
          read() {},
          write(chunk: Buffer, _enc, cb) {
            if (!connectDone) {
              // 第一次写入必为 TLS ClientHello：与 CONNECT 头合并在同一个 TCP chunk 中发送，确保服务端 head.length > 0
              const connectReq = Buffer.from('CONNECT api.anthropic.com:443 HTTP/1.1\r\nHost: api.anthropic.com:443\r\n\r\n', 'ascii')
              tcp.write(Buffer.concat([connectReq, chunk]), cb)
            } else {
              tcp.write(chunk, cb)
            }
          },
        })

        tcp.on('data', (chunk: Buffer) => {
          if (connectDone) {
            bridge.push(chunk)
            return
          }
          handshakeBuffer = Buffer.concat([handshakeBuffer, chunk])
          const marker = handshakeBuffer.indexOf('\r\n\r\n')
          if (marker >= 0) {
            const headerStr = handshakeBuffer.slice(0, marker).toString('ascii')
            const rest = handshakeBuffer.slice(marker + 4)
            if (!headerStr.includes('200')) {
              reject(new Error(`CONNECT unexpected response: ${headerStr}`))
              return
            }
            connectDone = true
            if (rest.length > 0) bridge.push(rest)
          }
        })
        tcp.on('end', () => bridge.push(null))
        tcp.on('close', () => bridge.destroy())

        tlsClient = tlsConnect({
          socket: bridge,
          servername: 'api.anthropic.com',
          ca: ca.certPem,
          ALPNProtocols: ['http/1.1'],
        })
        tlsClient.once('error', reject)

        class PipelinedAgent extends HttpAgent {
          override createConnection() {
            return tlsClient!
          }
        }
        const agent = new PipelinedAgent({ keepAlive: false })
        const req = httpRequest({
          hostname: 'api.anthropic.com',
          port: 443,
          method: 'POST',
          path: '/v1/messages',
          headers: { host: 'api.anthropic.com', 'content-type': 'application/json' },
          agent,
        }, res => {
          const chunks: Buffer[] = []
          res.on('data', (c: Buffer) => chunks.push(c))
          res.on('end', () => {
            agent.destroy()
            tcp.destroy()
            resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') })
          })
        })
        req.once('error', err => {
          agent.destroy()
          tcp.destroy()
          reject(err)
        })
        req.end(JSON.stringify({ model: 'claude-sonnet-4-6', messages: [{ role: 'user', content: 'hi' }] }))
      })

      expect(result.status).toBe(200)
      expect(JSON.parse(result.body).model).toBe('claude-sonnet-4-6')
      expect(upstream.received).toHaveLength(1)
    } finally {
      await proxy.close()
      await upstream.close()
    }
  })

  it('存在活跃 keep-alive 连接与挂起黑洞连接时 proxy.close() 立即完成不挂起，且上游半途断流客户端不挂死', async () => {
    const root = makeTempDir()
    const { stateDir } = createTestEnv(root)

    // 1. 构造会在发送响应头和半截响应体后直接断流（destroy）的上游服务器
    const abortingUpstream = createHttpServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: {"partial":true}\n\n')
      setTimeout(() => {
        res.socket?.destroy()
      }, 25)
    })
    await new Promise<void>(resolve => abortingUpstream.listen(0, '127.0.0.1', () => resolve()))
    const abortPort = (abortingUpstream.address() as { port: number }).port

    // 2. 构造一个黑洞 TCP 服务（接受连接但不返回数据也不主动断开）
    const blackholeSockets: Socket[] = []
    const blackholeServer = createNetServer(sock => {
      blackholeSockets.push(sock)
    })
    await new Promise<void>(resolve => blackholeServer.listen(0, '127.0.0.1', () => resolve()))
    const blackholePort = (blackholeServer.address() as { port: number }).port

    const proxy = new LocalProviderProxy({
      stateDir,
      interceptDomains: ['api.anthropic.com'],
      resolveTarget: () => ({
        toolId: 'claude-code',
        provider: {
          id: 'ant',
          name: 'Aborting Upstream',
          api: 'anthropic-messages',
          baseUrl: `http://127.0.0.1:${abortPort}/v1`,
          apiKey: 'sk-real',
          sessionHeader: '',
          enabled: true,
          models: [{
            id: 'claude-sonnet-4-6',
            label: 'Sonnet',
            description: '',
            reasoning: false,
            vision: false,
            contextWindow: 200_000,
            maxTokens: 8192,
            autoPick: true,
            price: { input: 0, cacheRead: 0, output: 0 },
          }],
        },
      }),
    })

    try {
      await proxy.listen(0)

      // 验证上游半途断流时，下游客户端在合理时间内收到关闭/错误而不会永久挂死
      const streamErrOrEnd = await new Promise<string>((resolve) => {
        const timer = setTimeout(() => resolve('hung'), 2000)
        httpsRequestViaProxy({
          proxyUrl: proxy.proxyUrl,
          targetUrl: 'https://api.anthropic.com/v1/messages',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'claude-sonnet-4-6' }),
          caPem: proxy.caCertPem,
        }).then(
          res => { clearTimeout(timer); resolve(`resolved:${res.status}:${res.body}`) },
          err => { clearTimeout(timer); resolve(`rejected:${err instanceof Error ? err.message : String(err)}`) },
        )
      })
      expect(streamErrOrEnd).not.toBe('hung')

      // 建立一个指向黑洞的非拦截 CONNECT 隧道并保持不关闭，验证 proxy.close() 仍能快速返回
      const rawClient = netConnect(proxy.port, '127.0.0.1')
      await new Promise<void>((resolve, reject) => {
        rawClient.once('error', reject)
        rawClient.write(`CONNECT 127.0.0.1:${blackholePort} HTTP/1.1\r\nHost: 127.0.0.1:${blackholePort}\r\n\r\n`)
        rawClient.once('data', () => resolve())
      })

      const closeStarted = Date.now()
      await Promise.race([
        proxy.close(),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('proxy.close() 挂起超时')), 1500)),
      ])
      expect(Date.now() - closeStarted).toBeLessThan(1500)
      rawClient.destroy()
    } finally {
      for (const s of blackholeSockets) s.destroy()
      await new Promise<void>(resolve => blackholeServer.close(() => resolve()))
      await new Promise<void>(resolve => abortingUpstream.close(() => resolve()))
    }
  })

  it('多协议工具绑定特定服务商但请求路径协议不匹配时返回 400 protocol_incompatible', async () => {
    const root = makeTempDir()
    const { stateDir } = createTestEnv(root)
    const upstream = await startMockUpstream()
    const proxy = new LocalProviderProxy({
      stateDir,
      interceptDomains: ['api.openai.com'],
      resolveTarget: () => ({
        toolId: 'opencode',
        provider: {
          id: 'ant-only',
          name: 'Anthropic Only',
          api: 'anthropic-messages',
          baseUrl: upstream.baseUrl,
          apiKey: 'sk-ant',
          sessionHeader: '',
          enabled: true,
          models: [{
            id: 'claude-sonnet-4-6',
            label: 'Sonnet',
            description: '',
            reasoning: false,
            vision: false,
            contextWindow: 200_000,
            maxTokens: 8192,
            autoPick: true,
            price: { input: 0, cacheRead: 0, output: 0 },
          }],
        },
      }),
    })

    try {
      await proxy.listen(0)
      const res = await httpsRequestViaProxy({
        proxyUrl: proxy.proxyUrl,
        targetUrl: 'https://api.openai.com/v1/chat/completions',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'gpt-5.4' }),
        caPem: proxy.caCertPem,
      })
      expect(res.status).toBe(400)
      expect(JSON.parse(res.body).error).toBe('protocol_incompatible')
      expect(upstream.received).toHaveLength(0)
    } finally {
      await proxy.close()
      await upstream.close()
    }
  })

  it('TOML 编辑器完整保留 [[projects]]、多行 args = [...] 与 """ 多行字符串；updateMcp 保留 tools 且尊重 mcp.enabled', () => {
    const sampleToml = `# Codex 配置
model = "gpt-5.4"

# 多行字符串内含假节头不应被误认
description = """
[mcp_servers.fake_inside_string]
command = "nope"
"""

[mcp_servers.old_ghosyn]
command = "node"
args = [
  "old.js",
  "--flag",
]

[[projects]]
path = "/repo/alpha"
trust_level = "trusted"

[[skills]]
name = "keep-me"
`
    expect(validateBasicTomlSyntax(sampleToml)).toEqual({ ok: true })
    const edited = editCodexTomlMcpSections(
      sampleToml,
      [{
        id: 'new_ghosyn',
        name: 'New Ghosyn',
        transport: 'stdio',
        url: '',
        command: 'npx',
        args: ['-y', '@example/srv'],
        env: {},
        headers: {},
        enabled: true,
        exposeToDirector: true,
        exposeToWorkers: false,
        timeoutMs: 20_000,
        tools: ['codex'],
      }],
      new Set(['old_ghosyn']),
    )
    expect(edited.ok).toBe(true)
    if (edited.ok) {
      expect(edited.text).not.toContain('[mcp_servers.old_ghosyn]')
      expect(edited.text).toContain('[mcp_servers.fake_inside_string]')
      expect(edited.text).toContain('[[projects]]')
      expect(edited.text).toContain('path = "/repo/alpha"')
      expect(edited.text).toContain('[[skills]]')
      expect(edited.text).toContain('[mcp_servers.new_ghosyn]')
    }

    // updateMcp 省略 tools 时保留已有勾选；mcp.enabled=false 时 sync 清理受管 MCP 且保留用户手工条目
    const root = makeTempDir()
    const { homeDir, options, sync } = createTestEnv(root)
    const claudePath = join(homeDir, '.claude.json')
    writeFileSync(claudePath, JSON.stringify({
      mcpServers: { manual_keep: { command: 'echo', args: ['manual'] } },
    }, null, 2))

    options.updateMcp({
      enabled: true,
      servers: [{ id: 's1', name: 'S1', transport: 'stdio', command: 'echo', tools: ['claude-code', 'pi'] }],
    })
    // 模拟设置页提交修改 name 但未携带 tools 字段
    options.updateMcp({
      enabled: true,
      servers: [{ id: 's1', name: 'S1 Renamed', transport: 'stdio', command: 'echo' }],
    })
    expect(options.get().mcp.servers[0]!.tools).toEqual(['claude-code', 'pi'])

    sync.applySync(['claude-code'])
    expect(JSON.parse(readFileSync(claudePath, 'utf8')).mcpServers.s1).toBeDefined()

    // 关闭全局 mcp.enabled，再次同步应清理受管 s1 并保留 manual_keep
    options.updateMcp({ enabled: false })
    sync.applySync(['claude-code'])
    const afterDisabled = JSON.parse(readFileSync(claudePath, 'utf8')).mcpServers as Record<string, unknown>
    expect(afterDisabled.s1).toBeUndefined()
    expect(afterDisabled.manual_keep).toBeDefined()
  })

  it('ProxyProbe 双通道均失败时如实返回 baseUrlEnvSupported=false 并写明双通道失败原因', async () => {
    const root = makeTempDir()
    const { stateDir, options, sync } = createTestEnv(root)
    const probe = new ProxyProbeService({
      stateDir,
      optionsStore: options,
      toolSync: sync,
      resolveBin: bin => `/usr/local/bin/${bin}`,
      runMitmProbe: async () => ({ ok: false, error: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' }),
      runBaseUrlProbe: async () => ({ ok: false, status: 401, error: 'gateway unreachable' }),
    })

    const res = await probe.probe({ toolIds: ['codex', 'pi'] })
    expect(res.ok).toBe(false)
    expect(res.capabilities.codex?.mitmSupported).toBe(false)
    expect(res.capabilities.codex?.baseUrlEnvSupported).toBe(false)
    expect(res.capabilities.codex?.reason).toContain('通道 A')
    expect(res.capabilities.codex?.reason).toContain('通道 B')
    expect(res.capabilities.pi?.baseUrlEnvSupported).toBe(false)
    expect(res.capabilities.pi?.reason).toContain('均未通过')
  })

  it('env_baseurl_gateway 回退路径经真实 createGateway 正确执行 modelOverride 映射与白名单转发', async () => {
    const root = makeTempDir()
    const { options, sync } = createTestEnv(root)
    const upstream = await startMockUpstream()

    const curModels = options.get().models
    options.updateModels({
      ...curModels,
      providers: [
        ...curModels.providers,
        {
          id: 'ant-relay',
          name: 'Anthropic Relay',
          api: 'anthropic-messages',
          baseUrl: upstream.baseUrl,
          apiKey: 'sk-ant-real-secret',
          sessionHeader: '',
          enabled: true,
          models: [{
            id: 'glm-4.7-sonnet',
            label: 'GLM Sonnet',
            description: '',
            reasoning: false,
            vision: false,
            contextWindow: 128_000,
            maxTokens: 4096,
            autoPick: true,
            price: { input: 0, cacheRead: 0, output: 0 },
          }],
        },
      ],
    })

    sync.updateProviderPolicy({
      defaultMode: 'official',
      tools: {
        'claude-code': {
          mode: 'third_party',
          providerId: 'ant-relay',
          model: 'glm-4.7-sonnet',
          modelOverride: {
            'claude-sonnet-4-6': 'glm-4.7-sonnet',
            '*': 'glm-4.7-sonnet',
          },
        },
      },
    })

    const records: Array<{ model: string; status: number }> = []
    const gateway = createGateway({
      resolveProvider: id => {
        const p = options.get().models.providers.find(x => x.id === id && x.enabled)
        return p ? { api: p.api, baseUrl: p.baseUrl, apiKey: p.apiKey, models: p.models.map(m => m.id) } : undefined
      },
      authorize: token => token === 'tk-claude-fallback'
        ? { ticketId: 'TK-9', role: 'host-runner', toolId: 'claude-code' }
        : { denied: 'unknown' },
      resolveModelOverride: (providerId, requestedModel, auth) => {
        if (!auth.toolId) return undefined
        const binding = sync.resolveToolProviderBinding(auth.toolId)
        if (binding?.mode !== 'third_party' || binding.provider?.id !== providerId) return undefined
        return binding.modelOverride?.[requestedModel] ?? binding.modelOverride?.['*']
      },
      record: entry => {
        records.push({ model: entry.model, status: entry.status })
      },
    })

    const { port } = await gateway.listen()
    try {
      const env = buildBaseUrlGatewayEnv('claude-code', `http://127.0.0.1:${port}`, 'ant-relay', 'tk-claude-fallback')
      const sendReq = (modelName: string) => new Promise<{ status: number; body: string }>((resolve, reject) => {
        const payload = JSON.stringify({ model: modelName, messages: [{ role: 'user', content: 'hi' }] })
        const u = new URL(`${env.ANTHROPIC_BASE_URL}/v1/messages`)
        const req = httpRequest({
          hostname: u.hostname,
          port: Number(u.port),
          path: u.pathname,
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'content-length': String(Buffer.byteLength(payload)),
            'x-api-key': env.ANTHROPIC_AUTH_TOKEN!,
          },
        }, res => {
          const chunks: Buffer[] = []
          res.on('data', (c: Buffer) => chunks.push(c))
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }))
        })
        req.on('error', reject)
        req.end(payload)
      })

      // 官方主模型名与 CLI 内部次级 haiku 请求均应被改写为 glm-4.7-sonnet 后通过白名单
      const r1 = await sendReq('claude-sonnet-4-6')
      const r2 = await sendReq('claude-3-5-haiku-20241022')
      expect(r1.status).toBe(200)
      expect(r2.status).toBe(200)
      expect(upstream.received).toHaveLength(2)
      expect(upstream.received[0]!.body.model).toBe('glm-4.7-sonnet')
      expect(upstream.received[1]!.body.model).toBe('glm-4.7-sonnet')
      expect(upstream.received[0]!.headers['x-api-key']).toBe('sk-ant-real-secret')
      expect(records).toEqual([
        { model: 'glm-4.7-sonnet', status: 200 },
        { model: 'glm-4.7-sonnet', status: 200 },
      ])
    } finally {
      await gateway.close()
      await upstream.close()
    }
  })
})

