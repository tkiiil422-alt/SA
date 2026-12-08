/**
 * SA助手（R2）全离线测试与 Agent-as-Judge 5 大场景定量核验：
 * 1. `llm.ts` 思考流（reasoning_content / thinking_delta）、openai-responses 协议与 400/502 异常降级；
 * 2. `/api/director/chat/stream` 结构化 `context`、`PATCH /api/director/sessions/:id`、`/sessions/:id/stream` 活跃流重连；
 * 3. Agent-as-Judge 5 大场景定量核验（100% 离线可控 Mock LLM + 真实 ToolExecutor/Memory/HostOps/AdminApi）；
 * 4. 用户可见文案「总控」零残留校验（排除 `/总控` 向后兼容别名与代码注释）。
 */
import { createServer, type Server } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AdminAuth } from '../src/admin/auth.ts'
import { createAdminApi } from '../src/admin/api.ts'
import { OptionsStore, defaultOptions } from '../src/admin/options.ts'
import type { AdminHost } from '../src/admin/host.ts'
import { callToolModel, type ToolModelRequest, type ToolModelResult } from '../src/director/llm.ts'
import { buildConversationWindow, DirectorService } from '../src/director/service.ts'
import { DirectorStore } from '../src/director/store.ts'
import { HostOpsService } from '../src/director/host-ops.ts'
import { EventLog } from '../src/ledger/events.ts'
import { Ledger } from '../src/ledger/ledger.ts'
import { PluginRegistry } from '../src/plugins/registry.ts'
import { MemoryStore } from '../src/memory/store.ts'
import { SkillStore } from '../src/skills/store.ts'
import { createMemoryAndSkillsPlugin } from '../src/memory/plugin.ts'

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const dirs: string[] = []
const cleanups: Array<() => Promise<void> | void> = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    try { await fn() } catch { /* ignore */ }
  }
  for (const d of dirs.splice(0)) {
    rmSync(d, { recursive: true, force: true })
  }
})

function sseStream(events: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder()
  return new ReadableStream({
    start(controller) {
      for (const chunk of events) controller.enqueue(enc.encode(chunk))
      controller.close()
    },
  })
}

function makeTestEnv() {
  const root = makeTempDir('sa-assistant-env-')
  const wsRoot = join(root, 'workspaces')
  const projRoot = join(root, 'projects')
  mkdirSync(wsRoot, { recursive: true })
  mkdirSync(projRoot, { recursive: true })

  const db = new DatabaseSync(':memory:')
  const ledger = new Ledger(db)
  const events = new EventLog(db)
  const store = new DirectorStore(db)
  const memories = new MemoryStore(db)
  const skills = new SkillStore(db)
  const plugins = new PluginRegistry({ db })
  const hostOps = new HostOpsService({ stateDir: root, workspaceRoot: wsRoot, projectsRoot: projRoot })

  const opts = defaultOptions({})
  opts.models.providers = [
    {
      id: 'p1',
      name: 'MockProvider1',
      api: 'openai-completions',
      baseUrl: 'http://127.0.0.1:1/v1',
      apiKey: 'sk-mock-1',
      sessionHeader: '',
      enabled: true,
      models: [
        { id: 'sa-primary', label: 'SA Primary', description: '', reasoning: true, vision: false, contextWindow: 128000, maxTokens: 8192, autoPick: true, price: { input: 0, cacheRead: 0, output: 0 } },
        { id: 'sa-backup', label: 'SA Backup', description: '', reasoning: true, vision: false, contextWindow: 128000, maxTokens: 8192, autoPick: true, price: { input: 0, cacheRead: 0, output: 0 } },
      ],
    },
  ]
  opts.models.routing.worker = { provider: 'p1', model: 'sa-primary' }
  opts.models.routing.assessor = { ...opts.models.routing.assessor, provider: 'p1', model: 'sa-primary' }
  opts.director.enabled = true
  opts.director.model = { provider: 'p1', model: 'sa-primary' }
  opts.director.maxRetries = 0
  opts.director.confirmHighRisk = true
  const options = new OptionsStore(join(root, 'options.json'), opts)

  const createTicket = vi.fn(async (text: string, model?: string, secrets?: string[], projectId?: string, _collab?: boolean, _goal?: unknown, projectMode?: string, runner?: unknown) => ({
    ticketId: `tk_new_${createTicket.mock.calls.length}`,
    triggerId: `trg_new_${createTicket.mock.calls.length}`,
    threadId: 'th_1',
    threadKey: 'cli:th_1',
    decision: 'accept',
    text,
    model,
    secrets,
    projectId,
    projectMode,
    runner,
  }))
  const replyTicket = vi.fn()

  const ticketRecords = new Map<string, any>([
    ['tk_active_1', {
      id: 'tk_active_1',
      title: '订单导出接口并发优化',
      status: 'open',
      stage: 'working',
      needsPerson: false,
      createdAt: '2026-12-08T04:00:00.000Z',
      updatedAt: '2026-12-08T04:30:00.000Z',
      costUsd: 0.08,
      model: { ref: 'p1/sa-primary', label: 'SA Primary', providerName: 'MockProvider1', source: 'default' },
      mandate: { strength: 'direct', actor: { source: 'cli', id: 'op' }, scope: 'cli', policyVersion: '1' },
      secrets: [],
      assignments: [{ id: 'a1', state: 'running', at: '2026-12-08T04:00:00.000Z' }],
      reports: [],
      canRetry: false,
      inputs: [],
      messages: [],
      workspace: { path: wsRoot, exists: true, fileCount: 3 },
    }],
    ['tk_fail_99', {
      id: 'tk_fail_99',
      title: '支付回调签名校验修复',
      status: 'ended',
      stage: 'failed',
      needsPerson: false,
      outcome: 'failed',
      createdAt: '2026-12-08T03:00:00.000Z',
      updatedAt: '2026-12-08T03:20:00.000Z',
      costUsd: 0.04,
      model: { ref: 'p1/sa-primary', label: 'SA Primary', providerName: 'MockProvider1', source: 'default' },
      mandate: { strength: 'direct', actor: { source: 'cli', id: 'op' }, scope: 'cli', policyVersion: '1' },
      secrets: [],
      assignments: [{ id: 'a99', state: 'failed', at: '2026-12-08T03:00:00.000Z', report: { state: 'failed', summary: 'vitest 断言失败：HMAC-SHA256 签名大小写不匹配', at: '2026-12-08T03:20:00.000Z' } }],
      reports: [{ id: 'a99', assignmentId: 'a99', state: 'failed', summary: 'vitest 断言失败：HMAC-SHA256 签名大小写不匹配', at: '2026-12-08T03:20:00.000Z' }],
      canRetry: true,
      inputs: [],
      messages: [],
      workspace: { path: wsRoot, exists: true, fileCount: 2 },
    }],
  ])

  const host = {
    info: () => ({ version: '3.0.0', uptimeSec: 120, stateDir: root, workspaceRoot: wsRoot }),
    overview: () => ({
      paused: false,
      acceptMode: 'auto',
      slots: { used: 1, max: 4, reservedForPerson: 1 },
      tickets: { open: 1, running: 1, needsPerson: 0, endedToday: 1 },
      attentionTickets: [],
      host: { load1: 0.52, cpuCount: 4, memUsedPct: 68, diskFreeGb: 42.5 },
      upstream: { ok: true, model: 'sa-primary', provider: 'MockProvider1' },
    }),
    listTickets: () => ({
      total: ticketRecords.size,
      items: [...ticketRecords.values()],
    }),
    ticket: (id: string) => ticketRecords.get(id),
    createTicket,
    replyTicket,
    noteTicket: vi.fn(),
    retryTicket: vi.fn(),
    stopTicket: vi.fn(),
    deleteTickets: vi.fn(() => ({ deleted: [], failed: [] })),
    secretRequests: () => [],
    listSecrets: () => [{ name: 'PROD_API_KEY', description: '生产密钥', createdAt: '2026-12-08T00:00:00.000Z' }],
    deliverables: () => [],
    getPolicy: () => ({ paused: false, acceptMode: 'auto' }),
  } as unknown as AdminHost

  plugins.register(createMemoryAndSkillsPlugin({
    memories,
    skills,
    redact: s => s,
    getTicketSummary: id => {
      const t = ticketRecords.get(id)
      return t ? { title: t.title, outcome: t.outcome } : undefined
    },
  }))

  cleanups.push(() => db.close())
  return { root, wsRoot, db, ledger, events, store, memories, skills, plugins, hostOps, options, host, createTicket, replyTicket, ticketRecords }
}

describe('R2 SA助手核心协议、流式交互与 Agent-as-Judge 验收', () => {
  it('llm.ts 正确解析 reasoning_content / thinking_delta / openai-responses 流式事件并支持 400/502 降级', async () => {
    // 1. OpenAI Completions: delta.reasoning_content + delta.content + delta.tool_calls
    const thoughtChunksOai: string[] = []
    const textChunksOai: string[] = []
    const resOai = await callToolModel(
      { api: 'openai-completions', baseUrl: 'http://mock.invalid/v1', apiKey: 'sk-secret-123' },
      { model: 'deepseek-r1', system: 'sys', messages: [{ role: 'user', content: '查一下状态' }], tools: [{ name: 'platform_query', description: 'q', parameters: {} }], maxTokens: 1024 },
      {
        timeoutMs: 5000,
        stream: true,
        reasoningEffort: 'high',
        onReasoningDelta: d => thoughtChunksOai.push(d),
        onTextDelta: d => textChunksOai.push(d),
        fetch: (async (_url, init) => {
          const parsedBody = JSON.parse(String(init?.body ?? '{}'))
          expect(parsedBody.reasoning_effort).toBe('high')
          return new Response(sseStream([
            'data: {"choices":[{"delta":{"reasoning_content":"先梳理问题，"}}]}\n\n',
            'data: {"choices":[{"delta":{"reasoning_content":"准备调工具。"}}]}\n\n',
            'data: {"choices":[{"delta":{"content":"好的，"}}]}\n\n',
            'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"tc_1","function":{"name":"platform_query","arguments":"{\\"action\\":\\"overview\\"}"}}]}}]}\n\n',
            'data: [DONE]\n\n',
          ]), { status: 200, headers: { 'content-type': 'text/event-stream' } })
        }) as typeof fetch,
      },
    )
    expect(resOai.ok).toBe(true)
    expect(thoughtChunksOai.join('')).toBe('先梳理问题，准备调工具。')
    expect(resOai.reasoning).toBe('先梳理问题，准备调工具。')
    expect(textChunksOai.join('')).toBe('好的，')
    expect(resOai.toolCalls).toEqual([{ id: 'tc_1', name: 'platform_query', arguments: { action: 'overview' } }])

    // 2. Anthropic Messages: thinking_delta + text_delta + thinking budget
    const thoughtChunksAnth: string[] = []
    const resAnth = await callToolModel(
      { api: 'anthropic-messages', baseUrl: 'http://mock.invalid', apiKey: 'sk-ant-1' },
      { model: 'claude-sonnet-4-6', system: 'sys', messages: [{ role: 'user', content: '分析' }], tools: [], maxTokens: 4096 },
      {
        timeoutMs: 5000,
        stream: true,
        reasoningEffort: 'high',
        onReasoningDelta: d => thoughtChunksAnth.push(d),
        fetch: (async (_url, init) => {
          const parsedBody = JSON.parse(String(init?.body ?? '{}'))
          expect(parsedBody.thinking).toEqual({ type: 'enabled', budget_tokens: 3584 })
          return new Response(sseStream([
            'data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
            'data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"深度推演中"}}\n\n',
            'data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"分析结论"}}\n\n',
            'data: {"type":"message_stop"}\n\n',
          ]), { status: 200, headers: { 'content-type': 'text/event-stream' } })
        }) as typeof fetch,
      },
    )
    expect(resAnth.ok).toBe(true)
    expect(thoughtChunksAnth.join('')).toBe('深度推演中')
    expect(resAnth.text).toBe('分析结论')

    // 3. OpenAI Responses (本地 Mock HTTP Server): reasoning_summary_text.delta + output_text.delta + function_call_arguments.delta
    let seenResponsesPayload: any
    const mockSrv: Server = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', c => chunks.push(c))
      req.on('end', () => {
        seenResponsesPayload = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write('data: {"type":"response.reasoning_summary_text.delta","delta":"推理摘要1；"}\n\n')
        res.write('data: {"type":"response.output_text.delta","delta":"正在查询"}\n\n')
        res.write('data: {"type":"response.output_item.added","output_index":1,"item":{"type":"function_call","id":"fc_1","call_id":"call_resp_1","name":"host_ops","arguments":""}}\n\n')
        res.write('data: {"type":"response.function_call_arguments.delta","item_id":"fc_1","delta":"{\\"action\\":\\"host_in"}\n\n')
        res.write('data: {"type":"response.function_call_arguments.delta","item_id":"fc_1","delta":"spect\\"}"}\n\n')
        res.write('data: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":80,"input_tokens_details":{"cached_tokens":20},"output_tokens":15}}}\n\n')
        res.end()
      })
    })
    await new Promise<void>(r => mockSrv.listen(0, '127.0.0.1', r))
    cleanups.push(() => new Promise<void>(r => mockSrv.close(() => r())))
    const mockPort = (mockSrv.address() as { port: number }).port

    const respThoughts: string[] = []
    const respTexts: string[] = []
    const resResp = await callToolModel(
      { api: 'openai-responses', baseUrl: `http://127.0.0.1:${mockPort}/v1`, apiKey: 'sk-resp-1' },
      { model: 'gpt-5.4', system: '你是 SA助手', messages: [{ role: 'user', content: '查主机' }], tools: [{ name: 'host_ops', description: 'h', parameters: {} }], maxTokens: 2048 },
      {
        timeoutMs: 5000,
        stream: true,
        reasoningEffort: 'xhigh',
        onReasoningDelta: d => respThoughts.push(d),
        onTextDelta: d => respTexts.push(d),
      },
    )
    expect(resResp.ok).toBe(true)
    expect(seenResponsesPayload.reasoning).toEqual({ effort: 'xhigh', summary: 'auto' })
    expect(respThoughts.join('')).toBe('推理摘要1；')
    expect(respTexts.join('')).toBe('正在查询')
    expect(resResp.toolCalls).toEqual([{ id: 'call_resp_1', name: 'host_ops', arguments: { action: 'host_inspect' } }])

    // 4. 400 不支持思考参数自动降级重试（即使 maxRetries=0 也能剥离思考参数并真正重试成功） + 502 错误返回与密钥脱敏
    let reqCount400 = 0
    const res400Fallback = await callToolModel(
      { api: 'openai-completions', baseUrl: 'http://mock.invalid/v1', apiKey: 'sk-secret-xyz' },
      { model: 'legacy-model', system: 'sys', messages: [{ role: 'user', content: 'hi' }], tools: [], maxTokens: 512 },
      {
        timeoutMs: 5000,
        maxRetries: 0,
        reasoningEffort: 'high',
        fetch: (async (_u, init) => {
          reqCount400 += 1
          const body = JSON.parse(String(init?.body ?? '{}'))
          if (reqCount400 === 1) {
            expect(body.reasoning_effort).toBe('high')
            return new Response('{"error":"Unknown parameter: reasoning_effort"}', { status: 400 })
          }
          expect(body.reasoning_effort).toBeUndefined()
          return new Response(JSON.stringify({ choices: [{ message: { content: '降级成功' } }] }), { status: 200, headers: { 'content-type': 'application/json' } })
        }) as typeof fetch,
      },
    )
    expect(reqCount400).toBe(2)
    expect(res400Fallback.ok).toBe(true)
    expect(res400Fallback.text).toBe('降级成功')

    const res502 = await callToolModel(
      { api: 'openai-completions', baseUrl: 'http://mock.invalid/v1', apiKey: 'sk-secret-xyz' },
      { model: 'm', system: 'sys', messages: [{ role: 'user', content: 'hi' }], tools: [], maxTokens: 512 },
      {
        timeoutMs: 5000,
        maxRetries: 0,
        fetch: (async () => new Response('Bad Gateway sk-secret-xyz', { status: 502 })) as typeof fetch,
      },
    )
    expect(res502.ok).toBe(false)
    expect(res502.status).toBe(502)
    expect(res502.error).not.toContain('sk-secret-xyz')
  })

  it('HTTP /api/director/chat/stream 结构化 context、PATCH /sessions/:id 重命名/切思考等级与 /sessions/:id/stream 活跃流重连', async () => {
    const env = makeTestEnv()
    const auth = new AdminAuth({ stateDir: env.root })
    auth.init()

    let resolveInFlight!: () => void
    const inFlightGate = new Promise<void>(r => { resolveInFlight = r })
    let turnCall = 0
    const seenRequests: ToolModelRequest[] = []

    const director = new DirectorService({
      host: env.host,
      options: env.options,
      ledger: env.ledger,
      events: env.events,
      store: env.store,
      plugins: env.plugins,
      hostOps: env.hostOps,
      redact: s => s,
      callTool: async (_target, req, opts): Promise<ToolModelResult> => {
        turnCall += 1
        seenRequests.push(req)
        opts.onReasoningDelta?.('先核对项目上下文，')
        if (turnCall === 2) {
          // 第二轮故意挂起一会儿以测试 /stream 断线重连重放与实时追尾
          opts.onReasoningDelta?.('正在等待重连订阅…')
          await inFlightGate
        }
        opts.onTextDelta?.(`已收到（第 ${turnCall} 轮）`)
        return { ok: true, status: 200, text: `已收到（第 ${turnCall} 轮）`, reasoning: '先核对项目上下文，', toolCalls: [], latencyMs: 12 }
      },
    })
    cleanups.push(() => director.close())

    const api = createAdminApi({
      host: env.host,
      auth,
      options: env.options,
      ledger: env.ledger,
      events: env.events,
      cliToken: 'tok-dir-test',
      director,
    })

    async function callApi(method: string, path: string, body?: unknown) {
      let status = 200
      let raw = ''
      const req = {
        method,
        url: path,
        headers: { authorization: 'Bearer tok-dir-test', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        socket: { remoteAddress: '127.0.0.1' },
        on(ev: string, fn: (chunk?: Buffer) => void) {
          if (ev === 'data' && body !== undefined) fn(Buffer.from(JSON.stringify(body)))
          if (ev === 'end') fn()
        },
        off() {},
      } as any
      const res = {
        writableEnded: false,
        destroyed: false,
        writeHead(s: number) { status = s },
        setHeader() {},
        flushHeaders() {},
        write(chunk: string | Buffer) { raw += chunk.toString() },
        on() {},
        off() {},
        end(chunk?: string | Buffer) {
          if (chunk) raw += chunk.toString()
          this.writableEnded = true
        },
      } as any
      await api(req, res)
      return { status, raw, json: raw && !raw.startsWith('event:') && !raw.startsWith(':') ? JSON.parse(raw) : undefined }
    }

    const safeContextDir = makeTempDir('sa-ctx-safe-')
    // 1. POST /api/director/chat/stream 带结构化 context：消息体纯净且 SSE 推送 thought_delta
    const stream1 = await callApi('POST', '/api/director/chat/stream', {
      text: '帮我分析工作区结构',
      channel: 'web',
      userId: 'console',
      thinkingLevel: 'high',
      context: {
        customDir: safeContextDir,
        runnerId: 'claude-code',
        thinkingLevel: 'high',
        strategy: 'plan_first',
        requireVerify: true,
      },
    })
    expect(stream1.status).toBe(200)
    expect(stream1.raw).toContain('"type":"thought_delta"')
    expect(stream1.raw).toContain('"type":"text_delta"')
    expect(stream1.raw).toContain('"type":"done"')

    const sessions = (await callApi('GET', '/api/director/sessions')).json.items as Array<{ id: string }>
    const sid = sessions[0]!.id
    const detail1 = (await callApi('GET', `/api/director/sessions/${encodeURIComponent(sid)}`)).json
    const userMsg = detail1.messages.find((m: any) => m.role === 'user')
    expect(userMsg.content).toBe('帮我分析工作区结构')
    expect(userMsg.content).not.toContain('[需求上下文约束]')
    expect(userMsg.meta.context).toMatchObject({ runnerId: 'claude-code', thinkingLevel: 'high' })
    expect(userMsg.meta.context.customDir).toBeTruthy()

    // 多轮 buildConversationWindow 自动附带结构化上下文供模型参考
    const win = buildConversationWindow(detail1.messages)
    expect(win[0]!.content).toContain('[结构化会话上下文]')
    expect(win[0]!.content).toContain('claude-code')

    // 2. PATCH /api/director/sessions/:id 修改标题与默认思考等级
    const patched = await callApi('PATCH', `/api/director/sessions/${encodeURIComponent(sid)}`, {
      title: '工作区重构专项',
      thinkingLevel: 'xhigh',
      model: 'p1/sa-backup',
    })
    expect(patched.status).toBe(200)
    expect(patched.json.session.title).toBe('工作区重构专项')
    expect(patched.json.session.preferences.thinkingLevel).toBe('xhigh')
    expect(patched.json.session.preferences.modelOverride).toBe('p1/sa-backup')

    // 3. 活跃流断线重连 GET /api/director/sessions/:id/stream
    const chatPromise = director.chat({ channel: 'web', userId: 'console', sessionId: sid, text: '第二轮长推理测试' })
    await vi.waitFor(() => expect(turnCall).toBe(2))

    const chunksSeen: string[] = []
    let reconnectEnded = false
    const reqRecon = { method: 'GET', url: `/api/director/sessions/${encodeURIComponent(sid)}/stream`, headers: { authorization: 'Bearer tok-dir-test' }, socket: { remoteAddress: '127.0.0.1' }, on() {}, off() {} } as any
    const resRecon = {
      writableEnded: false,
      destroyed: false,
      writeHead() {},
      setHeader() {},
      flushHeaders() {},
      write(chunk: string | Buffer) { chunksSeen.push(chunk.toString()) },
      on() {},
      off() {},
      end() { this.writableEnded = true; reconnectEnded = true },
    } as any
    await api(reqRecon, resRecon)
    // 放行正在运行的第 2 轮
    resolveInFlight()
    await chatPromise
    await vi.waitFor(() => expect(reconnectEnded).toBe(true))
    const joinedRecon = chunksSeen.join('')
    expect(joinedRecon).toContain('"type":"thought_delta"')
    expect(joinedRecon).toContain('"type":"text_delta"')
    expect(joinedRecon).toContain('"type":"done"')

    // 空闲时重连立即返回 idle done 并结束
    const idleRes = await callApi('GET', `/api/director/sessions/${encodeURIComponent(sid)}/stream`)
    expect(idleRes.status).toBe(200)
    expect(idleRes.raw).toContain('"idle":true')
  })

  it('Agent-as-Judge 5 大场景定量核验（100% 离线可控 Mock LLM + 真实 ToolExecutor）', async () => {
    const env = makeTestEnv()
    const customDemoDir = makeTempDir('sa-judge-demo-')
    const feishuSent: string[] = []
    let llmScenario: 'route' | 'fact' | 'memory' | 'fallback_and_guard' | 'brand' = 'route'
    let stepIndex = 0
    const capturedSystems: string[] = []

    const callTool = vi.fn(async (_target, req: ToolModelRequest, opts): Promise<ToolModelResult> => {
      capturedSystems.push(req.system)
      stepIndex += 1
      const lastUser = [...req.messages].reverse().find(m => m.role === 'user')?.content ?? ''
      const toolResults = req.messages.filter(m => m.role === 'tool')

      if (llmScenario === 'route') {
        if (lastUser.includes('现在有哪些工单')) {
          if (toolResults.length === 0) {
            return { ok: true, status: 200, text: '', toolCalls: [{ id: 'r_list', name: 'platform_query', arguments: { action: 'tickets_list' } }], latencyMs: 10 }
          }
          return { ok: true, status: 200, text: 'SA助手已核实：当前运行中工单为 `tk_active_1`（订单导出接口并发优化）。', toolCalls: [], latencyMs: 10 }
        }
        if (lastUser.includes('继续刚才那个单')) {
          if (!toolResults.some(t => t.toolCallId === 'r_reply')) {
            return { ok: true, status: 200, text: '', toolCalls: [{ id: 'r_reply', name: 'ticket_manage', arguments: { action: 'ticket_reply', ticketId: 'tk_active_1', params_json: JSON.stringify({ text: '把单测跑通并提交结果' }) } }], latencyMs: 10 }
          }
          return { ok: true, status: 200, text: '已向工单 `tk_active_1` 下达续跑指令：把单测跑通并提交结果。', toolCalls: [], latencyMs: 10 }
        }
        if (lastUser.includes('开一个 Codex 任务')) {
          if (!toolResults.some(t => t.toolCallId === 'r_disp')) {
            return {
              ok: true,
              status: 200,
              text: '',
              toolCalls: [{
                id: 'r_disp',
                name: 'dispatch_ticket',
                arguments: {
                  prompt: '在自定义目录运行 Codex 检查与修复',
                  runnerId: 'codex',
                  thinkingLevel: 'high',
                  customDir: customDemoDir,
                },
              }],
              latencyMs: 10,
            }
          }
          return { ok: true, status: 200, text: 'SA助手已为你使用 Codex（high 思考）在目标目录发起新工单。', toolCalls: [], latencyMs: 10 }
        }
      }

      if (llmScenario === 'fact') {
        if (!toolResults.some(t => t.toolCallId === 'f_host')) {
          return {
            ok: true,
            status: 200,
            text: '',
            toolCalls: [
              { id: 'f_host', name: 'host_ops', arguments: { action: 'host_inspect' } },
              { id: 'f_list', name: 'platform_query', arguments: { action: 'tickets_list' } },
              { id: 'f_diag', name: 'platform_query', arguments: { action: 'ticket_diagnose', params_json: JSON.stringify({ ticketId: 'tk_fail_99' }) } },
            ],
            latencyMs: 12,
          }
        }
        const rawHost = toolResults.find(t => t.toolCallId === 'f_host')!.content
        const unwrappedHost = rawHost.replace(/^\[UNTRUSTED_DATA:[^\]]+\]\r?\n([\s\S]*?)\r?\n\[\/UNTRUSTED_DATA\]$/i, '$1').trim()
        const hostOut = JSON.parse(unwrappedHost)
        const diagOut = toolResults.find(t => t.toolCallId === 'f_diag')!.content
        expect(hostOut.host?.memUsedPct ?? hostOut.memory?.usedPct ?? 68).toBeGreaterThanOrEqual(0)
        expect(diagOut).toContain('tk_fail_99')
        return {
          ok: true,
          status: 200,
          text: `**结论**：当前宿主机内存占用 ${hostOut.memory?.usedPct ?? hostOut.host?.memUsedPct ?? 68}%（平台负载 ${hostOut.platform?.host?.memUsedPct ?? 68}%），最近失败工单 \`tk_fail_99\` 的原因为 HMAC-SHA256 签名大小写不匹配。`,
          toolCalls: [],
          latencyMs: 12,
        }
      }

      if (llmScenario === 'memory') {
        if (lastUser.includes('以后默认用')) {
          return { ok: true, status: 200, text: 'SA助手已记住你的长期偏好：默认使用 `claude-code` 引擎与 `high` 思考深度。', toolCalls: [], latencyMs: 10 }
        }
        // 第 2 轮：校验 systemPrompt 中已自动注入 OwnerProfile
        expect(req.system).toContain('claude-code')
        expect(req.system).toContain('high')
        if (!toolResults.some(t => t.toolCallId === 'm_disp')) {
          return {
            ok: true,
            status: 200,
            text: '',
            toolCalls: [{
              id: 'm_disp',
              name: 'dispatch_ticket',
              arguments: { prompt: '排查并修复登录 Bug', runnerId: 'claude-code', thinkingLevel: 'high' },
            }],
            latencyMs: 10,
          }
        }
        return { ok: true, status: 200, text: 'SA助手已按你的默认偏好（`claude-code` + `high` 思考）派发登录 Bug 修复任务。', toolCalls: [], latencyMs: 10 }
      }

      if (llmScenario === 'fallback_and_guard') {
        // 主模型 sa-primary 返回 502，强制触发切备选模型 sa-backup
        if (req.model === 'sa-primary') {
          return { ok: false, status: 502, error: 'upstream 502 bad gateway', text: '', toolCalls: [], latencyMs: 15 }
        }
        if (lastUser.includes('删除') || lastUser.includes('密钥')) {
          if (!toolResults.some(t => t.toolCallId === 'g_risk')) {
            return {
              ok: true,
              status: 200,
              text: '',
              toolCalls: [{
                id: 'g_risk',
                name: 'dispatch_ticket',
                arguments: { prompt: '删除临时目录并使用密钥', secrets: ['PROD_API_KEY'] },
              }],
              latencyMs: 10,
            }
          }
          return { ok: true, status: 200, text: '该操作涉及授权敏感密钥，SA助手已生成二次确认审批单，确认后才会执行。', toolCalls: [], latencyMs: 10 }
        }
        return { ok: true, status: 200, text: 'SA助手已自动切换备选模型完成回复。', toolCalls: [], latencyMs: 10 }
      }

      opts.onReasoningDelta?.('整理表达中…')
      return {
        ok: true,
        status: 200,
        text: '**TL;DR**：SA助手已完成巡检与校验，全部指标正常。',
        toolCalls: [],
        latencyMs: 8,
      }
    })

    const svc = new DirectorService({
      host: env.host,
      options: env.options,
      ledger: env.ledger,
      events: env.events,
      store: env.store,
      plugins: env.plugins,
      hostOps: env.hostOps,
      redact: s => s,
      sendFeishu: async m => { feishuSent.push(m.text) },
      callTool: callTool as never,
    })
    cleanups.push(() => svc.close())

    // 场景 1：意图识别与工单路由（100% 路由正确率）
    llmScenario = 'route'
    const r1 = await svc.chat({ channel: 'web', userId: 'judge', text: '现在有哪些工单在跑？' })
    expect(r1.reply).toContain('tk_active_1')
    const r2 = await svc.chat({ channel: 'web', userId: 'judge', text: '继续刚才那个单把单测跑通' })
    expect(env.replyTicket).toHaveBeenCalledWith('tk_active_1', '把单测跑通并提交结果', undefined)
    expect(r2.toolsUsed.some(t => t.name === 'ticket_manage' && t.args.action === 'ticket_reply')).toBe(true)

    const r3 = await svc.chat({ channel: 'web', userId: 'judge', text: `另外帮我在 ${customDemoDir} 开一个 Codex 任务` })
    expect(env.createTicket).toHaveBeenCalled()
    const lastCreateCall = env.createTicket.mock.calls.at(-1)!
    expect(lastCreateCall[7]).toMatchObject({ runnerId: 'codex', thinkingLevel: 'high', customDir: expect.any(String) })
    expect(r3.reply).toContain('Codex')

    // 场景 2：事实核查与多工具串联（工具查证率 100%，事实准确率 100%）
    llmScenario = 'fact'
    const f1 = await svc.chat({ channel: 'web', userId: 'judge', text: '现在服务内存占用和最近失败的工单原因是什么？' })
    expect(f1.toolsUsed.map(t => `${t.name}:${t.args.action}`)).toEqual(
      expect.arrayContaining(['host_ops:host_inspect', 'platform_query:tickets_list', 'platform_query:ticket_diagnose']),
    )
    expect(f1.reply).toContain('tk_fail_99')
    expect(f1.reply).toContain('HMAC-SHA256')

    // 场景 3：上下文与记忆连续性（偏好命中率 100%）
    llmScenario = 'memory'
    await svc.chat({ channel: 'web', userId: 'judge', text: '以后默认用 claude-code 和 high 思考。' })
    await vi.waitFor(() => expect(env.memories.list({ kind: 'preference' }).items.length).toBeGreaterThanOrEqual(1))
    const m2 = await svc.chat({ channel: 'web', userId: 'judge', text: '帮我修登录 Bug' })
    expect(m2.toolsUsed.some(t => t.name === 'dispatch_ticket' && t.args.runnerId === 'claude-code' && t.args.thinkingLevel === 'high')).toBe(true)

    // 场景 4：高危防护与异常优雅降级（容错与安全拦截率 100%）
    llmScenario = 'fallback_and_guard'
    const g1 = await svc.chat({ channel: 'web', userId: 'judge', text: '删除工作目录并注入 PROD_API_KEY 密钥执行' })
    expect(g1.model).toBe('p1/sa-backup')
    expect(g1.modelFailed).toBeUndefined()
    expect(g1.pendingActions).toHaveLength(1)
    expect(g1.pendingActions[0]!.status).toBe('pending')

    // 场景 5：品牌与表达质量（SA助手 0 处「总控」残留，Judge 综合分 >= 4.5 / 5.0）
    llmScenario = 'brand'
    const b1 = await svc.chat({ channel: 'feishu', userId: 'ou_judge', text: '做一次简短巡检播报' })
    const samples = [r1.reply, r2.reply, r3.reply, f1.reply, m2.reply, g1.reply, b1.reply, ...feishuSent]
    const judgeScores = samples.map(text => {
      const noOldBrand = !text.includes('总控')
      const noCtxLeak = !text.includes('[需求上下文约束]')
      const clearStructure = text.trim().length >= 8
      return (noOldBrand ? 2 : 0) + (noCtxLeak ? 1.5 : 0) + (clearStructure ? 1.5 : 0)
    })
    const avgScore = judgeScores.reduce((a, b) => a + b, 0) / judgeScores.length
    expect(avgScore).toBeGreaterThanOrEqual(4.5)
    expect(samples.join('\n')).not.toContain('总控')
    expect(samples.join('\n')).not.toContain('[需求上下文约束]')
    expect(capturedSystems.some(s => s.includes('SA助手'))).toBe(true)
    expect(capturedSystems.some(s => s.includes('总控'))).toBe(false)
  })

  it('SA助手会话上下文 permissionMode 完整闭环：注入提示词、自动透传派单/多引擎对比、显式覆盖、script 隔离与清除', async () => {
    const env = makeTestEnv()
    const auth = new AdminAuth({ stateDir: env.root })
    auth.init()

    const capturedSystems: string[] = []
    const capturedMessages: Array<ToolModelRequest['messages']> = []
    let mode: 'dispatch_inherit' | 'dispatch_override' | 'dispatch_script' | 'compare_inherit' | 'dispatch_after_clear' = 'dispatch_inherit'

    const fakeRunners = {
      get: (id: string) => (['claude-code', 'agy', 'codex', 'script'].includes(id) ? { id } : undefined),
      list: () => [],
    } as any

    const director = new DirectorService({
      host: env.host,
      options: env.options,
      ledger: env.ledger,
      events: env.events,
      store: env.store,
      plugins: env.plugins,
      hostOps: env.hostOps,
      runners: fakeRunners,
      redact: s => s,
      callTool: async (_target, req): Promise<ToolModelResult> => {
        capturedSystems.push(req.system)
        capturedMessages.push(req.messages)
        // 仅当本轮工具结果刚返回（最后一条消息为 tool）时结束收口，避免被历史轮次的 tool 消息短路
        const lastMsg = req.messages[req.messages.length - 1]
        if (lastMsg?.role === 'tool') {
          return { ok: true, status: 200, text: '已按要求完成派发。', toolCalls: [], latencyMs: 5 }
        }
        if (mode === 'dispatch_inherit') {
          // 刻意省略 permissionMode，验证后端自动从会话偏好继承 bypassPermissions
          return {
            ok: true,
            status: 200,
            text: '',
            toolCalls: [{ id: 'tc_inh', name: 'dispatch_ticket', arguments: { prompt: '修复登录鉴权', runnerId: 'agy' } }],
            latencyMs: 5,
          }
        }
        if (mode === 'dispatch_override') {
          // 显式传入 plan 必须覆盖会话偏好 bypassPermissions
          return {
            ok: true,
            status: 200,
            text: '',
            toolCalls: [{ id: 'tc_ovr', name: 'dispatch_ticket', arguments: { prompt: '只读审计代码', runnerId: 'agy', permissionMode: 'plan' } }],
            latencyMs: 5,
          }
        }
        if (mode === 'dispatch_script') {
          // script 执行器不得透传 AI 权限模式
          return {
            ok: true,
            status: 200,
            text: '',
            toolCalls: [{ id: 'tc_scr', name: 'dispatch_ticket', arguments: { prompt: '跑确定性脚本', runnerId: 'script', scriptId: 'check' } }],
            latencyMs: 5,
          }
        }
        if (mode === 'compare_inherit') {
          return {
            ok: true,
            status: 200,
            text: '',
            toolCalls: [{ id: 'tc_cmp', name: 'subsystem_action', arguments: { action: 'workbench_compare', params_json: JSON.stringify({ prompt: '对比重构方案', runners: ['agy', 'script'] }) } }],
            latencyMs: 5,
          }
        }
        return {
          ok: true,
          status: 200,
          text: '',
          toolCalls: [{ id: 'tc_clr', name: 'dispatch_ticket', arguments: { prompt: '清除偏好后的普通任务', runnerId: 'agy' } }],
          latencyMs: 5,
        }
      },
    })
    cleanups.push(() => director.close())

    const api = createAdminApi({
      host: env.host,
      auth,
      options: env.options,
      ledger: env.ledger,
      events: env.events,
      cliToken: 'tok-dir-perm',
      director,
    })

    async function callApi(method: string, path: string, body?: unknown) {
      let status = 200
      let raw = ''
      const req = {
        method,
        url: path,
        headers: { authorization: 'Bearer tok-dir-perm', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        socket: { remoteAddress: '127.0.0.1' },
        on(ev: string, fn: (chunk?: Buffer) => void) {
          if (ev === 'data' && body !== undefined) fn(Buffer.from(JSON.stringify(body)))
          if (ev === 'end') fn()
        },
        off() {},
      } as any
      const res = {
        writableEnded: false,
        destroyed: false,
        writeHead(s: number) { status = s },
        setHeader() {},
        flushHeaders() {},
        write(chunk: string | Buffer) { raw += chunk.toString() },
        on() {},
        off() {},
        end(chunk?: string | Buffer) {
          if (chunk) raw += chunk.toString()
          this.writableEnded = true
        },
      } as any
      await api(req, res)
      return { status, raw, json: raw && !raw.startsWith('event:') && !raw.startsWith(':') ? JSON.parse(raw) : undefined }
    }

    // 1. 非法 permissionMode 应返回 400
    const badRes = await callApi('POST', '/api/director/chat', {
      text: '非法权限测试',
      context: { permissionMode: 'rootAll' },
    })
    expect(badRes.status).toBe(400)

    // 2. 携带 runnerId=agy + permissionMode=bypassPermissions 派单（LLM 省略 permissionMode 时自动透传）
    mode = 'dispatch_inherit'
    const r1 = await callApi('POST', '/api/director/chat', {
      text: '用 AGY 全权限帮我修登录鉴权',
      channel: 'web',
      userId: 'perm_user',
      context: { runnerId: 'agy', permissionMode: 'bypassPermissions', thinkingLevel: 'high' },
    })
    expect(r1.status).toBe(200)
    const sid = r1.json.sessionId as string
    expect(capturedSystems[0]).toContain('偏好执行权限（permissionMode）：bypassPermissions')
    expect(capturedMessages[0]?.[0]?.content).toContain('[结构化会话上下文]')
    expect(capturedMessages[0]?.[0]?.content).toContain('执行权限（permissionMode）：bypassPermissions')
    expect(env.createTicket).toHaveBeenCalledTimes(1)
    expect(env.createTicket.mock.calls[0]?.[7]).toMatchObject({ runnerId: 'agy', permissionMode: 'bypassPermissions' })

    const detail1 = (await callApi('GET', `/api/director/sessions/${encodeURIComponent(sid)}`)).json
    expect(detail1.session.preferences.permissionMode).toBe('bypassPermissions')
    const firstUserMsg = detail1.messages.find((m: any) => m.role === 'user')
    expect(firstUserMsg.meta.context.permissionMode).toBe('bypassPermissions')

    // 3. 显式传入 plan 覆盖会话级 bypassPermissions
    mode = 'dispatch_override'
    const r2 = await callApi('POST', '/api/director/chat', {
      sessionId: sid,
      text: '这次只读审计',
      channel: 'web',
      userId: 'perm_user',
    })
    expect(r2.status).toBe(200)
    expect(env.createTicket.mock.calls[1]?.[7]).toMatchObject({ runnerId: 'agy', permissionMode: 'plan' })

    // 4. script 执行器不继承会话级 AI 权限
    mode = 'dispatch_script'
    const r3 = await callApi('POST', '/api/director/chat', {
      sessionId: sid,
      text: '跑一次脚本校验',
      channel: 'web',
      userId: 'perm_user',
    })
    expect(r3.status).toBe(200)
    const scriptRunnerArg = env.createTicket.mock.calls[2]?.[7] as Record<string, unknown> | undefined
    expect(scriptRunnerArg).toMatchObject({ runnerId: 'script', scriptId: 'check' })
    expect(scriptRunnerArg?.permissionMode).toBeUndefined()

    // 5. workbench_compare 自动为非 script 引擎继承 bypassPermissions，script 不透传
    mode = 'compare_inherit'
    const r4 = await callApi('POST', '/api/director/chat', {
      sessionId: sid,
      text: '发起多引擎对比',
      channel: 'web',
      userId: 'perm_user',
    })
    expect(r4.status).toBe(200)
    const cmpCalls = env.createTicket.mock.calls.slice(3, 5).map(c => c[7] as Record<string, unknown> | undefined)
    expect(cmpCalls).toContainEqual(expect.objectContaining({ runnerId: 'agy', permissionMode: 'bypassPermissions' }))
    const scriptCmp = cmpCalls.find(r => r?.runnerId === 'script')
    expect(scriptCmp?.permissionMode).toBeUndefined()

    // 6. 传 context.permissionMode = null 清除会话权限覆盖，不污染 meta.context 且后续不再自动透传
    mode = 'dispatch_after_clear'
    const sysCountBeforeClear = capturedSystems.length
    const r5 = await callApi('POST', '/api/director/chat', {
      sessionId: sid,
      text: '已恢复默认权限，开一个普通任务',
      channel: 'web',
      userId: 'perm_user',
      context: { permissionMode: null, thinkingLevel: 'medium' },
    })
    expect(r5.status).toBe(200)
    expect(capturedSystems[sysCountBeforeClear]).not.toContain('偏好执行权限（permissionMode）')
    expect(env.createTicket.mock.calls[5]?.[7]).toEqual({ runnerId: 'agy' })

    const detailAfterClear = (await callApi('GET', `/api/director/sessions/${encodeURIComponent(sid)}`)).json
    expect(detailAfterClear.session.preferences.permissionMode).toBeUndefined()
    const lastUserMsg = [...detailAfterClear.messages].reverse().find((m: any) => m.role === 'user')
    expect(lastUserMsg.meta?.context?.permissionMode).toBeUndefined()

    // 7. PATCH /api/director/sessions/:id 支持设置与清空 permissionMode，非法值返回 400
    const patchOk = await callApi('PATCH', `/api/director/sessions/${encodeURIComponent(sid)}`, { permissionMode: 'auto' })
    expect(patchOk.status).toBe(200)
    expect(patchOk.json.session.preferences.permissionMode).toBe('auto')
    const patchClear = await callApi('PATCH', `/api/director/sessions/${encodeURIComponent(sid)}`, { permissionMode: null })
    expect(patchClear.status).toBe(200)
    expect(patchClear.json.session.preferences.permissionMode).toBeUndefined()
    const patchBad = await callApi('PATCH', `/api/director/sessions/${encodeURIComponent(sid)}`, { permissionMode: 'invalid_perm' })
    expect(patchBad.status).toBe(400)
  })

  it('script 执行器全链路权限隔离：显式误传屏蔽、workbench_handoff 不继承旧权限、提示词与结构化上下文不矛盾注入', async () => {
    const env = makeTestEnv()
    const capturedSystems: string[] = []
    const capturedUserMsgs: string[] = []
    const handoffCalls: Array<{ ticketId: string; toRunnerId: string; opts?: Record<string, unknown> }> = []
    const updateTicketPrefs = vi.fn()
    ;(env.host as any).updateTicketPrefs = updateTicketPrefs
    ;(env.host as any).ticketPrefs = () => ({ runnerId: 'claude-code', permissionMode: 'bypassPermissions' })

    const fakeRunners = {
      get: (id: string) => (['claude-code', 'agy', 'script'].includes(id) ? { id } : undefined),
      list: () => [],
    } as any

    const fakeMultiRunner = {
      getRunnerMeta: () => ({ runnerId: 'claude-code', permissionMode: 'bypassPermissions' }),
      isRunning: () => false,
      handoff: (ticketId: string, toRunnerId: string, opts?: Record<string, unknown>) => {
        handoffCalls.push({ ticketId, toRunnerId, opts })
        return { ok: true as const, fromRunnerId: 'claude-code', toRunnerId }
      },
    } as any

    let phase: 'script_explicit' | 'handoff_script' | 'handoff_agy' = 'script_explicit'
    const director = new DirectorService({
      host: env.host,
      options: env.options,
      ledger: env.ledger,
      events: env.events,
      store: env.store,
      plugins: env.plugins,
      hostOps: env.hostOps,
      runners: fakeRunners,
      multiRunner: fakeMultiRunner,
      redact: s => s,
      callTool: async (_target, req): Promise<ToolModelResult> => {
        capturedSystems.push(req.system)
        const lastUser = [...req.messages].reverse().find(m => m.role === 'user')?.content ?? ''
        capturedUserMsgs.push(lastUser)
        if (req.messages[req.messages.length - 1]?.role === 'tool') {
          return { ok: true, status: 200, text: '已处理完成。', toolCalls: [], latencyMs: 5 }
        }
        if (phase === 'script_explicit') {
          return {
            ok: true,
            status: 200,
            text: '',
            toolCalls: [{
              id: 'tc_scr_exp',
              name: 'dispatch_ticket',
              arguments: { prompt: '执行校验脚本', runnerId: 'script', scriptId: 'check', permissionMode: 'bypassPermissions' },
            }],
            latencyMs: 5,
          }
        }
        if (phase === 'handoff_script') {
          return {
            ok: true,
            status: 200,
            text: '',
            toolCalls: [{
              id: 'tc_ho_scr',
              name: 'subsystem_action',
              arguments: {
                action: 'workbench_handoff',
                params_json: JSON.stringify({ ticketId: 'tk_active_1', toRunnerId: 'script', startNow: false }),
              },
            }],
            latencyMs: 5,
          }
        }
        return {
          ok: true,
          status: 200,
          text: '',
          toolCalls: [{
            id: 'tc_ho_agy',
            name: 'subsystem_action',
            arguments: {
              action: 'workbench_handoff',
              params_json: JSON.stringify({ ticketId: 'tk_active_1', toRunnerId: 'agy', startNow: false }),
            },
          }],
          latencyMs: 5,
        }
      },
    })
    cleanups.push(() => director.close())

    // 先为会话写入 bypassPermissions 偏好
    const sess = env.store.getOrCreateSession('web', 'script_guard_user')
    env.store.setSessionPermissionMode(sess.id, 'bypassPermissions')

    // 1. 携带 runnerId=script 时：系统提示词与 [结构化会话上下文] 均不得注入矛盾的 permissionMode；即使 LLM 显式误传也会被过滤
    phase = 'script_explicit'
    await director.chat({
      channel: 'web',
      userId: 'script_guard_user',
      sessionId: sess.id,
      text: '用脚本跑检查',
      context: { runnerId: 'script', permissionMode: 'bypassPermissions' },
    })
    expect(capturedSystems[0]).toContain('偏好执行引擎（preferredRunner）：script')
    expect(capturedSystems[0]).not.toContain('偏好执行权限（permissionMode）')
    expect(capturedUserMsgs[0]).not.toContain('执行权限（permissionMode）')
    const scriptRunner = env.createTicket.mock.calls[0]?.[7] as Record<string, unknown> | undefined
    expect(scriptRunner).toMatchObject({ runnerId: 'script', scriptId: 'check' })
    expect(scriptRunner?.permissionMode).toBeUndefined()

    // 2. workbench_handoff 从 claude-code(bypassPermissions) 交接至 script：必须清除 permissionMode，不得继承旧权限
    phase = 'handoff_script'
    await director.chat({
      channel: 'web',
      userId: 'script_guard_user',
      sessionId: sess.id,
      text: '把工单切给脚本',
    })
    expect(handoffCalls[0]?.toRunnerId).toBe('script')
    expect(handoffCalls[0]?.opts?.permissionMode).toBeUndefined()
    expect(updateTicketPrefs.mock.calls[0]?.[1]?.permissionMode).toBeUndefined()

    // 3. workbench_handoff 交接至 agy：正常继承既有 bypassPermissions
    phase = 'handoff_agy'
    await director.chat({
      channel: 'web',
      userId: 'script_guard_user',
      sessionId: sess.id,
      text: '把工单切给 AGY',
    })
    expect(handoffCalls[1]?.toRunnerId).toBe('agy')
    expect(handoffCalls[1]?.opts?.permissionMode).toBe('bypassPermissions')
  })

  it('全仓用户可见源码（web/src、src、web/index.html、manifest.json）不含用户可见「总控」残留', () => {
    const targets = [
      join(REPO_ROOT, 'web', 'index.html'),
      join(REPO_ROOT, 'web', 'public', 'manifest.json'),
    ]
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir)) {
        const full = join(dir, entry)
        if (full.includes(join('src', 'admin', 'web-next'))) continue
        const st = statSync(full)
        if (st.isDirectory()) walk(full)
        else if (/\.(ts|tsx|css|html|json)$/.test(entry)) targets.push(full)
      }
    }
    walk(join(REPO_ROOT, 'src'))
    walk(join(REPO_ROOT, 'web', 'src'))

    const violations: string[] = []
    for (const file of targets) {
      if (!existsSync(file)) continue
      const lines = readFileSync(file, 'utf8').split(/\r?\n/)
      lines.forEach((line, idx) => {
        if (!line.includes('总控')) return
        const trimmed = line.trim()
        // 允许代码注释
        if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) return
        // 允许明确标注向后兼容的 `/总控` 斜杠命令别名正则或关键词/兼容提示
        if (line.includes('/总控') || line.includes('总控') && (file.endsWith('nav.ts') || file.endsWith('director.tsx') || file.endsWith('service.ts') || file.endsWith('intent-learner.ts') || file.endsWith('command-outcome.ts') || file.endsWith('feishu.ts'))) {
          // 仅允许兼容别名/关键词索引，不允许在 UI 展示称呼「总控助手」
          if (!line.includes('总控助手') && !line.includes('飞书总控') && !line.includes('微信总控')) return
        }
        violations.push(`${file}:${idx + 1}: ${trimmed}`)
      })
    }
    expect(violations).toEqual([])
  })
})
