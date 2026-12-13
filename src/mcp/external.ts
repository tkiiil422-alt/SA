/**
 * 外部 MCP Server 统一管理器（支持 Streamable HTTP/SSE 与 stdio 协议）。
 *
 * 零额外运行时依赖，直接基于 MCP JSON-RPC 2.0 协议实现：
 * - `initialize` + `notifications/initialized` 握手
 * - `tools/list` 工具发现与探活测试
 * - `tools/call` 工具调用与超时/脱敏保护
 */
import { spawn } from 'node:child_process'
import type { McpCheck, McpProbeIssue } from '../shared/mcp-connections.ts'
import { McpConnectionHistory } from './connections.ts'
import { buildSafeCliEnv } from '../executor/adapters.ts'
import type { ExternalMcpServer } from '../admin/options.ts'

export interface ExternalMcpTool {
  serverId: string
  serverName: string
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

export interface ExternalMcpTestResult {
  ok: boolean
  issue?: McpProbeIssue
  latencyMs: number
  serverInfo?: { name?: string; version?: string }
  tools: ExternalMcpTool[]
  message: string
}

export interface ExternalMcpCallResult {
  ok: boolean
  latencyMs: number
  text: string
  isError?: boolean
  error?: string
}

interface JsonRpcResponse {
  jsonrpc?: string
  id?: number | string | null
  result?: Record<string, unknown>
  error?: { code?: number; message?: string; data?: unknown }
}

const PROTOCOL_VERSION = '2024-11-05'
const CLIENT_INFO = { name: 'superagent', version: '2.0.0' }
const MAX_OUTPUT_CHARS = 32_000

class ProbeError extends Error {
  constructor(readonly issue: McpProbeIssue, message: string) { super(message) }
}

function requireProbeResult(response: JsonRpcResponse | undefined, id: number, list = false) {
  const result = response?.result
  if (response?.jsonrpc !== '2.0' || response.id !== id || !result || typeof result !== 'object' || Array.isArray(result)
    || (list && (!Array.isArray(result.tools) || result.tools.some(t => typeof t?.name !== 'string' || !t.name.trim())))) {
    throw new ProbeError('invalid', 'MCP 响应格式不正确')
  }
  return result
}

const probeMessages: Record<McpProbeIssue, string> = {
  auth: '未通过身份验证，请检查已保存的凭证。',
  forbidden: '服务拒绝访问，请核对账号权限。',
  timeout: '连接超时，请检查服务和网络。',
  invalid: '服务返回的 MCP 数据不完整，请检查协议和地址。',
  failed: '无法读取工具列表，请检查配置或服务状态。',
}

function parseSseJsonRpc(body: string): JsonRpcResponse | undefined {
  const lines = body.split(/\r?\n/)
  let last: JsonRpcResponse | undefined
  for (const line of lines) {
    if (!line.startsWith('data:')) continue
    const raw = line.slice(5).trim()
    if (!raw || raw === '[DONE]') continue
    try {
      const parsed = JSON.parse(raw) as JsonRpcResponse
      if (parsed && typeof parsed === 'object' && ('result' in parsed || 'error' in parsed)) {
        last = parsed
      }
    } catch {
      // ignore non-json comments
    }
  }
  return last
}

function formatToolContent(result: Record<string, unknown> | undefined): { text: string; isError: boolean } {
  const isError = result?.isError === true
  const content = Array.isArray(result?.content) ? result.content : []
  const parts: string[] = []
  for (const item of content) {
    if (!item || typeof item !== 'object') continue
    const block = item as Record<string, unknown>
    if (block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
    } else if (block.type === 'resource' && block.resource && typeof block.resource === 'object') {
      const res = block.resource as Record<string, unknown>
      parts.push(typeof res.text === 'string' ? res.text : JSON.stringify(res))
    } else {
      parts.push(JSON.stringify(block))
    }
  }
  const text = parts.length > 0 ? parts.join('\n') : JSON.stringify(result ?? {})
  return {
    text: text.length > MAX_OUTPUT_CHARS ? `${text.slice(0, MAX_OUTPUT_CHARS)}\n…（输出过长已截断）` : text,
    isError,
  }
}

async function httpJsonRpc(
  server: ExternalMcpServer,
  method: string,
  params: Record<string, unknown>,
  id: number | null,
  sessionId: string | undefined,
  fetchFn: typeof fetch,
  timeoutMs: number,
): Promise<{ response?: JsonRpcResponse; sessionId?: string }> {
  if (!server.url) throw new Error('未配置 MCP 服务器地址（url）')
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    ...(server.headers ?? {}),
  }
  if (sessionId) headers['mcp-session-id'] = sessionId

  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), timeoutMs)
  try {
    const payload = id === null
      ? { jsonrpc: '2.0', method, params }
      : { jsonrpc: '2.0', id, method, params }
    const res = await fetchFn(server.url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: ctl.signal,
    })
    const nextSession = res.headers.get('mcp-session-id') ?? sessionId
    if (res.status === 401 || res.status === 403) {
      void res.body?.cancel().catch(() => {})
      const issue = res.status === 401 ? 'auth' : 'forbidden'
      throw new ProbeError(issue, probeMessages[issue])
    }
    if (id === null) {
      void res.body?.cancel().catch(() => {})
      if (!res.ok) throw new ProbeError('failed', probeMessages.failed)
      return { ...(nextSession ? { sessionId: nextSession } : {}) }
    }
    const raw = await res.text()
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}: ${raw.slice(0, 240)}`)
    }
    const ct = (res.headers.get('content-type') ?? '').toLowerCase()
    const parsed = ct.includes('text/event-stream')
      ? parseSseJsonRpc(raw)
      : (() => {
          try { return JSON.parse(raw) as JsonRpcResponse } catch { return parseSseJsonRpc(raw) }
        })()
    if (!parsed) throw new ProbeError('invalid', probeMessages.invalid)
    return { response: parsed, ...(nextSession ? { sessionId: nextSession } : {}) }
  } finally {
    clearTimeout(timer)
  }
}

async function runStdioSession<T>(
  server: ExternalMcpServer,
  timeoutMs: number,
  action: (rpc: (method: string, params: Record<string, unknown>) => Promise<JsonRpcResponse>) => Promise<T>,
): Promise<T> {
  if (!server.command) throw new Error('未配置 stdio 启动命令（command）')
  const child = spawn(server.command, server.args ?? [], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: buildSafeCliEnv(server.env),
    windowsHide: true,
  })
  let nextId = 1
  const pending = new Map<number, { resolve: (r: JsonRpcResponse) => void; reject: (e: Error) => void }>()
  let buf = ''
  let stderrTail = ''
  let exited = false

  const failAll = (err: Error): void => {
    for (const p of pending.values()) p.reject(err)
    pending.clear()
  }

  child.stderr.on('data', (chunk: Buffer) => {
    stderrTail = (stderrTail + chunk.toString('utf8')).slice(-600)
  })
  child.stdout.on('data', (chunk: Buffer) => {
    buf += chunk.toString('utf8')
    let idx = buf.indexOf('\n')
    while (idx !== -1) {
      const line = buf.slice(0, idx).trim()
      buf = buf.slice(idx + 1)
      idx = buf.indexOf('\n')
      if (!line) continue
      try {
        const msg = JSON.parse(line) as JsonRpcResponse
        if (typeof msg.id === 'number') {
          const slot = pending.get(msg.id)
          if (slot) {
            pending.delete(msg.id)
            slot.resolve(msg)
          }
        }
      } catch {
        // ignore non-json stdout log lines from server
      }
    }
  })
  child.on('error', err => {
    exited = true
    failAll(err)
  })
  child.on('close', code => {
    exited = true
    if (pending.size > 0) {
      failAll(new Error(`stdio MCP 进程提前退出（exit=${code ?? 'unknown'}）${stderrTail ? `：${stderrTail.trim()}` : ''}`))
    }
  })

  const timer = setTimeout(() => {
    failAll(new ProbeError('timeout', `stdio MCP 请求超时（${Math.round(timeoutMs / 1000)} 秒）`))
    try { child.kill('SIGKILL') } catch { /* ignore */ }
  }, timeoutMs)

  const rpc = (method: string, params: Record<string, unknown>): Promise<JsonRpcResponse> => {
    if (exited) return Promise.reject(new Error('stdio MCP 进程已退出'))
    const id = nextId++
    return new Promise<JsonRpcResponse>((resolve, reject) => {
      pending.set(id, { resolve, reject })
      const line = `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`
      child.stdin.write(line, err => {
        if (err) {
          pending.delete(id)
          reject(err)
        }
      })
    })
  }

  try {
    const init = await rpc('initialize', { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: CLIENT_INFO })
    if (init.error) throw new Error(init.error.message || 'MCP initialize 失败')
    requireProbeResult(init, 1)
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })}\n`)
    return await action(rpc)
  } finally {
    clearTimeout(timer)
    try { child.stdin.end() } catch { /* ignore */ }
    try { child.kill('SIGTERM') } catch { /* ignore */ }
  }
}

export class ExternalMcpManager {
  private readonly fetchFn: typeof fetch
  private readonly redact: (text: string) => string

  constructor(options: { fetch?: typeof fetch; redact?: (text: string) => string } = {}) {
    this.fetchFn = options.fetch ?? fetch
    this.redact = options.redact ?? (t => t)
  }

  readonly connections = new McpConnectionHistory()

  /** 只有明确来自已保存配置的检查才进入连接记录。 */
  async testServer(server: ExternalMcpServer, source?: McpCheck['source']): Promise<ExternalMcpTestResult> {
    if (!source) return this.probe(server)
    return this.connections.observe(server, source, () => this.probe(server))
  }

  private async probe(server: ExternalMcpServer): Promise<ExternalMcpTestResult> {
    const request: typeof fetch = (url, init) => this.fetchFn(url, { ...init, redirect: 'error' })
    const started = Date.now()
    const timeoutMs = Math.max(2_000, Math.min(60_000, server.timeoutMs ?? 15_000))
    try {
      if (server.transport === 'stdio') {
        const out = await runStdioSession(server, timeoutMs, async rpc => {
          const listRes = await rpc('tools/list', {})
          if (listRes.error) throw new Error(listRes.error.message || 'tools/list 失败')
          return this.parseTools(server, requireProbeResult(listRes, 2, true))
        })
        return {
          ok: true,
          latencyMs: Date.now() - started,
          tools: out,
          message: `连接成功，发现 ${out.length} 个工具`,
        }
      }

      const init = await httpJsonRpc(
        server,
        'initialize',
        { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: CLIENT_INFO },
        1,
        undefined,
        request,
        timeoutMs,
      )
      if (init.response?.error) {
        throw new Error(init.response.error.message || 'MCP initialize 失败')
      }
      const serverInfo = requireProbeResult(init.response, 1).serverInfo as { name?: string; version?: string } | undefined
      await httpJsonRpc(server, 'notifications/initialized', {}, null, init.sessionId, request, timeoutMs)
      const list = await httpJsonRpc(server, 'tools/list', {}, 2, init.sessionId, request, timeoutMs)
      if (list.response?.error) {
        throw new Error(list.response.error.message || 'tools/list 失败')
      }
      const tools = this.parseTools(server, requireProbeResult(list.response, 2, true))
      return {
        ok: true,
        latencyMs: Date.now() - started,
        ...(serverInfo ? { serverInfo } : {}),
        tools,
        message: `连接成功，发现 ${tools.length} 个工具`,
      }
    } catch (error) {
      const issue = error instanceof ProbeError ? error.issue
        : error instanceof Error && error.name === 'AbortError' ? 'timeout' : 'failed'
      return {
        ok: false,
        issue,
        latencyMs: Date.now() - started,
        tools: [],
        message: probeMessages[issue],
      }
    }
  }

  /** 批量发现所有已启用 MCP Server 的工具（按目标角色过滤）。 */
  async discoverAll(
    servers: readonly ExternalMcpServer[],
    scope: 'director' | 'worker' | 'all' = 'all',
  ): Promise<{ tools: ExternalMcpTool[]; errors: Array<{ serverId: string; name: string; error: string }> }> {
    const active = servers.filter(s => {
      if (!s.enabled) return false
      if (scope === 'director') return s.exposeToDirector !== false
      if (scope === 'worker') return s.exposeToWorkers !== false
      return true
    })
    const results = await Promise.all(active.map(async s => ({ server: s, res: await this.testServer(s, 'discovery') })))
    const tools: ExternalMcpTool[] = []
    const errors: Array<{ serverId: string; name: string; error: string }> = []
    for (const { server, res } of results) {
      if (res.ok) tools.push(...res.tools)
      else errors.push({ serverId: server.id, name: server.name, error: res.message })
    }
    return { tools, errors }
  }

  /** 调用指定外部 MCP Server 上的一个工具。 */
  async callTool(
    server: ExternalMcpServer,
    toolName: string,
    args: Record<string, unknown> = {},
  ): Promise<ExternalMcpCallResult> {
    const started = Date.now()
    const timeoutMs = Math.max(3_000, Math.min(120_000, server.timeoutMs ?? 25_000))
    try {
      if (server.transport === 'stdio') {
        const res = await runStdioSession(server, timeoutMs, async rpc => {
          const callRes = await rpc('tools/call', { name: toolName, arguments: args })
          if (callRes.error) throw new Error(callRes.error.message || 'tools/call 失败')
          return formatToolContent(callRes.result)
        })
        return {
          ok: !res.isError,
          latencyMs: Date.now() - started,
          text: this.redact(res.text),
          ...(res.isError ? { isError: true, error: this.redact(res.text).slice(0, 300) } : {}),
        }
      }

      const init = await httpJsonRpc(
        server,
        'initialize',
        { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: CLIENT_INFO },
        1,
        undefined,
        this.fetchFn,
        timeoutMs,
      )
      if (init.response?.error) throw new Error(init.response.error.message || 'MCP initialize 失败')
      await httpJsonRpc(server, 'notifications/initialized', {}, null, init.sessionId, this.fetchFn, timeoutMs).catch(() => undefined)
      const call = await httpJsonRpc(server, 'tools/call', { name: toolName, arguments: args }, 2, init.sessionId, this.fetchFn, timeoutMs)
      if (call.response?.error) throw new Error(call.response.error.message || 'tools/call 失败')
      const formatted = formatToolContent(call.response?.result)
      return {
        ok: !formatted.isError,
        latencyMs: Date.now() - started,
        text: this.redact(formatted.text),
        ...(formatted.isError ? { isError: true, error: this.redact(formatted.text).slice(0, 300) } : {}),
      }
    } catch (error) {
      const msg = this.redact(error instanceof Error ? error.message : String(error))
      return {
        ok: false,
        latencyMs: Date.now() - started,
        text: '',
        error: msg.slice(0, 400),
      }
    }
  }

  private parseTools(server: ExternalMcpServer, result: Record<string, unknown> | undefined): ExternalMcpTool[] {
    const raw = Array.isArray(result?.tools) ? result.tools : []
    const out: ExternalMcpTool[] = []
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue
      const obj = item as Record<string, unknown>
      if (typeof obj.name !== 'string' || !obj.name.trim()) continue
      out.push({
        serverId: server.id,
        serverName: server.name,
        name: obj.name.trim(),
        description: typeof obj.description === 'string' ? obj.description : '',
        inputSchema: (obj.inputSchema && typeof obj.inputSchema === 'object' && !Array.isArray(obj.inputSchema))
          ? obj.inputSchema as Record<string, unknown>
          : { type: 'object', properties: {} },
      })
    }
    return out
  }
}
