import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { createAdminApi } from '../src/admin/api.ts'
import { AdminAuth } from '../src/admin/auth.ts'
import type { AdminHost, TicketDetailView, TicketSummaryView } from '../src/admin/host.ts'
import { OptionsStore, defaultOptions } from '../src/admin/options.ts'
import { DirectorBridge } from '../src/director/bridge.ts'
import { HostOpsService, isSensitiveHostPath } from '../src/director/host-ops.ts'
import { isRetryableNetworkError, retryBackoffMs } from '../src/assessor/model-call.ts'
import { callToolModel, flattenToolHistory, type ToolModelRequest, type ToolModelResult } from '../src/director/llm.ts'
import {
  DirectorService,
  buildConversationWindow,
  computeDirectorContextBudget,
  estimateTextTokens,
  findSafeCompactCutIndex,
  isContextCollapseReply,
  isNonChatModelId,
  isSilentScheduleReply,
  trimConversationToBudget,
  utf8Bytes,
} from '../src/director/service.ts'
import { DirectorStore, stripMissedNoticePrefix } from '../src/director/store.ts'
import { EventLog } from '../src/ledger/events.ts'
import { Ledger } from '../src/ledger/ledger.ts'
import { createSchedulerPlugin } from '../src/scheduler/plugin.ts'
import { SchedulerService } from '../src/scheduler/service.ts'
import { SchedulerStore } from '../src/scheduler/store.ts'

const dirs: string[] = []
const dbs: DatabaseSync[] = []
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  while (dbs.length > 0) {
    try { dbs.pop()!.close() } catch { /* ignore */ }
  }
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true })
  }
})

function makeFakeHost(workspaceRoot: string) {
  let paused = false
  const created: { text: string; model?: string; secrets?: string[]; projectId?: string }[] = []
  const deleted: string[] = []
  const replies: { id: string; text: string }[] = []
  const decidedSecrets: { id: string; decision: 'grant' | 'deny' }[] = []
  let policyState = {
    paused: false,
    acceptMode: 'auto' as 'off' | 'observe' | 'auto',
    evalTimeoutSeconds: 30,
    rules: [] as { id: string; name: string; enabled: boolean; instruction: string }[],
    allowedOperators: [] as { id: string; name: string }[],
    feishuOperators: [] as { id: string; name: string }[],
  }
  let githubToken = 'ghp_initial'
  let emailPassword = ''
  let emailAllowedSenders: string[] = []
  let emailRestarts = 0
  let wechatAllowedUsers: string[] = []
  let wechatLoggedOut = false
  const discoverCalls: unknown[] = []

  const tickets: TicketSummaryView[] = [
    {
      id: 't_alpha',
      title: '构建数据看板',
      status: 'open',
      stage: { stage: 'working' },
      needsPerson: false,
      createdAt: '2026-11-21T01:00:00.000Z',
      updatedAt: '2026-11-21T02:00:00.000Z',
      costUsd: 0.1234,
    },
  ]

  const host = {
    info: () => ({
      version: '0.1.0', uptimeSec: 3600, startedAt: '2026-11-21T00:00:00.000Z',
      node: 'v22.23.4', platform: 'linux', stateDir: '/tmp/state', configPath: '', gatewayUrl: '', mcpUrl: '',
    }),
    overview: () => ({
      paused,
      acceptMode: 'auto' as const,
      slots: { used: 1, max: 2, reservedForPerson: 1 },
      tickets: { open: 1, running: 1, needsPerson: 0, endedToday: 2 },
      attentionTickets: [],
      runningSteps: [{ id: 't_alpha', summary: 'npm test', kind: 'tool', tool: 'bash', status: 'running', at: '2026-11-21T02:00:00.000Z' }],
      host: { load1: 0.42, cpuCount: 4, memUsedPct: 35, diskFreeGb: 256.5 },
      upstream: { ok: true, model: 'deepseek-v4.1-flash', provider: '默认服务' },
    }),
    listTickets: () => ({ total: tickets.length, items: tickets }),
    ticket: (id: string): TicketDetailView | undefined => {
      const t = tickets.find(x => x.id === id)
      if (!t) return undefined
      return {
        ...t,
        model: { ref: 'default/deepseek-v4.1-flash', label: 'DeepSeek', providerName: '默认服务', source: 'default' },
        mandate: { strength: 'explicit', actor: { source: 'cli', id: 'op' }, scope: 'test', policyVersion: '1' },
        secrets: ['API_TOKEN'],
        assignments: [],
        reports: [],
        canRetry: false,
        inputs: [],
        messages: [],
        workspace: { path: join(workspaceRoot, id), exists: true, fileCount: 2 },
      }
    },
    ticketPreviews: () => [{ port: 19000, title: '前端预览', path: 'p/tok/', url: 'http://127.0.0.1:8787/p/tok/', active: true }],
    ticketLinks: () => [{ kind: 'pr', url: 'https://github.com/org/repo/pull/7', title: 'PR #7' }],
    deliverables: () => [{ path: 'output/report.md', size: 120, mtime: '2026-11-21T02:00:00.000Z', kind: 'md' }],
    workspaceRoot: (id: string) => join(workspaceRoot, id),
    ticketTitles: (ids: readonly string[]) => Object.fromEntries(ids.map(id => [id, tickets.find(t => t.id === id)?.title ?? ''])),
    createTicket: async (text: string, model?: string, secrets?: string[], projectId?: string) => {
      const ticketId = `t_new_${created.length + 1}`
      created.push({ text, ...(model ? { model } : {}), ...(secrets ? { secrets } : {}), ...(projectId ? { projectId } : {}) })
      tickets.push({
        id: ticketId, title: text.slice(0, 30), status: 'open', stage: { stage: 'working', action: 'queued' }, needsPerson: false,
        createdAt: '2026-11-21T02:10:00.000Z', updatedAt: '2026-11-21T02:10:00.000Z', costUsd: 0,
      })
      return { ticketId, triggerId: `tr_${ticketId}`, threadId: `th_${ticketId}`, threadKey: `cli:th_${ticketId}`, decision: 'accept' }
    },
    listSecrets: () => [{ name: 'API_TOKEN', description: '外部接口令牌', origin: 'operator' as const, createdAt: '2026-11-21T00:00:00.000Z', grantedTickets: 1 }],
    secretRequests: () => [{ id: 'req_1', ticketId: 't_alpha', ticketTitle: '构建数据看板', name: 'PROD_KEY', why: '需要查询指标', at: '2026-11-21T02:00:00.000Z', status: 'pending' as const }],
    decideSecretRequest: (id: string, decision: 'grant' | 'deny') => {
      decidedSecrets.push({ id, decision })
      return { ok: true as const }
    },
    replyTicket: (id: string, text: string) => { replies.push({ id, text }) },
    noteTicket: () => undefined,
    retryTicket: () => undefined,
    stopTicket: () => undefined,
    deleteTicket: (id: string) => {
      deleted.push(id)
      return { ok: true as const, freedBytes: 4096 }
    },
    setPaused: (p: boolean) => {
      const changed = paused !== p
      paused = p
      return { paused, changed }
    },
    decisions: () => [],
    getPolicy: () => ({ ...policyState, paused }),
    updatePolicy: (next: typeof policyState) => {
      paused = next.paused
      policyState = { ...next }
      return { changed: ['policy'] }
    },
    system: async () => ({ containers: [], disk: { workspacesMb: 12, piConfigMb: 2, dbMb: 1, freeGb: 256 }, limits: { maxWorkers: 2 } }),
    backups: () => ({ dir: '/tmp/backups', items: [] }),
    createBackup: async () => ({ ok: true as const, item: { name: 'state-test.tgz', at: '2026-11-21T02:00:00.000Z', bytes: 1024 } }),
    cleanup: async ({ olderThanDays, dryRun }: { olderThanDays: number; dryRun: boolean }) => ({
      dryRun, olderThanDays, entries: [], deleted: [], freedBytes: 0,
    }),
    feishuStatus: () => ({ mode: 'ws' as const, state: 'off' as const }),
    emailStatus: () => ({ state: 'off' as const, processed: 0 }),
    emailPasswordSet: () => emailPassword.length > 0,
    setEmailPassword: (pwd: string) => { emailPassword = pwd },
    setEmailAllowedSenders: (senders: readonly string[]) => { emailAllowedSenders = [...senders]; return { changed: true } },
    restartEmail: () => { emailRestarts += 1 },
    wechatStatus: () => ({
      state: 'connected' as const, mode: 'ilink' as const, received: 1, sent: 1,
      ilink: { bound: !wechatLoggedOut, accountId: 'bot1', userId: 'wx_owner_1' },
    }),
    setWechatAllowedUsers: (users: readonly string[]) => { wechatAllowedUsers = [...users]; return { changed: true } },
    wechatQrStatus: () => ({ active: false, status: 'idle' as const, message: '未发起', updatedAt: '2026-11-21T02:00:00.000Z' }),
    logoutWechatIlink: async () => { wechatLoggedOut = true },
    githubTokenSet: () => githubToken.length > 0,
    setGithubToken: (tok: string) => { githubToken = tok },
    discoverModels: async (input: unknown) => {
      discoverCalls.push(input)
      return { ok: true, status: 200, message: '发现 2 个模型', models: [{ id: 'claude-sonnet-4' }, { id: 'gemini-3-pro' }] }
    },
  } as unknown as AdminHost

  return {
    host, created, deleted, replies, decidedSecrets,
    getPaused: () => paused,
    getGithubToken: () => githubToken,
    getEmailPassword: () => emailPassword,
    getEmailAllowedSenders: () => emailAllowedSenders,
    getEmailRestarts: () => emailRestarts,
    getWechatAllowedUsers: () => wechatAllowedUsers,
    isWechatLoggedOut: () => wechatLoggedOut,
    discoverCalls,
  }
}

describe('director llm tool-calling adapters', () => {
  it('parses OpenAI SSE streamed tool_calls and usage', async () => {
    const sse = [
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"platform_","arguments":"{\\"ran"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"overview","arguments":"ge\\":\\"today\\"}"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":100,"completion_tokens":20,"prompt_tokens_details":{"cached_tokens":60}}}\n\n',
      'data: [DONE]\n\n',
    ].join('')
    const fakeFetch: typeof fetch = async () => new Response(sse, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    })
    const res = await callToolModel(
      { api: 'openai-completions', baseUrl: 'https://api.example.com/v1', apiKey: 'sk-secret-xyz' },
      { model: 'm1', system: 'sys', messages: [{ role: 'user', content: '查状态' }], tools: [{ name: 'platform_overview', description: 'ov', parameters: { type: 'object', properties: {} } }], maxTokens: 512 },
      { timeoutMs: 5000, stream: true, fetch: fakeFetch },
    )
    expect(res.ok).toBe(true)
    expect(res.toolCalls).toEqual([{ id: 'call_1', name: 'platform_overview', arguments: { range: 'today' } }])
    expect(res.usage?.prompt_cache_hit_tokens).toBe(60)
    expect(res.usage?.completion_tokens).toBe(20)
  })

  it('formats Anthropic tool_result blocks cleanly with cache_control and parses tool_use', async () => {
    let capturedBody: any
    const fakeFetch: typeof fetch = async (_url, init) => {
      capturedBody = JSON.parse(String(init?.body))
      return new Response(JSON.stringify({
        content: [
          { type: 'text', text: '我来查一下' },
          { type: 'tool_use', id: 'tu_1', name: 'tickets_list', input: { status: 'open' } },
        ],
        stop_reason: 'tool_use',
        usage: { input_tokens: 80, cache_read_input_tokens: 40, output_tokens: 30 },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    const res = await callToolModel(
      { api: 'anthropic-messages', baseUrl: 'https://api.anthropic.com', apiKey: 'sk-ant-secret' },
      {
        model: 'claude-sonnet',
        system: 'sys',
        messages: [
          { role: 'user', content: 'hi' },
          { role: 'assistant', content: '', toolCalls: [{ id: 't0', name: 'platform_overview', arguments: {} }] },
          { role: 'tool', toolCallId: 't0', name: 'platform_overview', content: '{"ok":true}' },
          { role: 'user', content: '再看任务' },
        ],
        tools: [{ name: 'tickets_list', description: 'list', parameters: { type: 'object', properties: {} } }],
        maxTokens: 512,
      },
      { timeoutMs: 5000, fetch: fakeFetch },
    )
    expect(res.ok).toBe(true)
    expect(res.text).toBe('我来查一下')
    expect(res.toolCalls).toEqual([{ id: 'tu_1', name: 'tickets_list', arguments: { status: 'open' } }])
    expect(capturedBody.system[0].cache_control).toEqual({ type: 'ephemeral' })
    expect(capturedBody.tools[0].cache_control).toEqual({ type: 'ephemeral' })
    // 连续 tool_result + user 合并进同一条 user 消息，不触发 Anthropic 连续同 role 报错
    expect(capturedBody.messages.map((m: any) => m.role)).toEqual(['user', 'assistant', 'user'])
  })

  it('flags toolsUnsupported and redacts apiKey on upstream error', async () => {
    const fakeFetch: typeof fetch = async () => new Response('model does not support tools for sk-leak-9999', { status: 400 })
    const res = await callToolModel(
      { api: 'openai-completions', baseUrl: 'https://api.example.com/v1', apiKey: 'sk-leak-9999' },
      { model: 'm1', system: 'sys', messages: [{ role: 'user', content: 'hi' }], tools: [], maxTokens: 128 },
      { timeoutMs: 5000, fetch: fakeFetch },
    )
    expect(res.ok).toBe(false)
    expect(res.toolsUnsupported).toBe(true)
    expect(res.error).not.toContain('sk-leak-9999')
    expect(res.error).toContain('***')
  })

  it('retries transient ECONNRESET and 502 errors with fresh connection headers and succeeds', async () => {
    const seenConnections: (string | undefined)[] = []
    let calls = 0
    const fakeFetch: typeof fetch = async (_url, init) => {
      calls += 1
      const h = (init?.headers ?? {}) as Record<string, string>
      seenConnections.push(h.connection)
      if (calls === 1) {
        const cause = Object.assign(new Error('socket reset'), { code: 'ECONNRESET' })
        throw new TypeError('fetch failed', { cause })
      }
      if (calls === 2) {
        return new Response('bad gateway', { status: 502 })
      }
      return new Response(JSON.stringify({ content: [{ type: 'text', text: '重试成功' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    const res = await callToolModel(
      { api: 'anthropic-messages', baseUrl: 'https://gw.example.com', apiKey: 'k' },
      { model: 'gemini-4-hydrogen', system: 'sys', messages: [{ role: 'user', content: 'hi' }], tools: [], maxTokens: 128 },
      { timeoutMs: 10_000, fetch: fakeFetch, maxRetries: 3, retryDelayMs: 5 },
    )
    expect(res.ok).toBe(true)
    expect(res.text).toBe('重试成功')
    expect(calls).toBe(3)
    expect(seenConnections).toEqual([undefined, 'close', 'close'])
  })

  it('reports retry count after exhausting ECONNRESET retries and never retries 401', async () => {
    let resetCalls = 0
    const alwaysReset: typeof fetch = async () => {
      resetCalls += 1
      const cause = Object.assign(new Error('socket reset'), { code: 'ECONNRESET' })
      throw new TypeError('fetch failed', { cause })
    }
    const failed = await callToolModel(
      { api: 'anthropic-messages', baseUrl: 'https://gw.example.com', apiKey: 'k' },
      { model: 'm', system: 'sys', messages: [{ role: 'user', content: 'hi' }], tools: [], maxTokens: 64 },
      { timeoutMs: 10_000, fetch: alwaysReset, maxRetries: 2, retryDelayMs: 5 },
    )
    expect(failed.ok).toBe(false)
    expect(resetCalls).toBe(3)
    expect(failed.error).toContain('ECONNRESET')
    expect(failed.error).toContain('已自动重试 2 次')

    let authCalls = 0
    const unauth: typeof fetch = async () => {
      authCalls += 1
      return new Response('unauthorized', { status: 401 })
    }
    const denied = await callToolModel(
      { api: 'anthropic-messages', baseUrl: 'https://gw.example.com', apiKey: 'k' },
      { model: 'm', system: 'sys', messages: [{ role: 'user', content: 'hi' }], tools: [], maxTokens: 64 },
      { timeoutMs: 10_000, fetch: unauth, maxRetries: 3, retryDelayMs: 5 },
    )
    expect(denied.ok).toBe(false)
    expect(authCalls).toBe(1)
  })
})

describe('director service, tools, high-risk confirmation & wechat bridge', () => {
  function setup() {
    const dir = tempDir('sa-director-')
    const db = new DatabaseSync(join(dir, 'state.sqlite'))
    dbs.push(db)
    const options = new OptionsStore(join(dir, 'options.json'), defaultOptions({}))
    options.updateWechat({ enabled: true, mode: 'ilink', routingMode: 'director', allowedUsers: ['wx_owner_1'] })
    options.update('director', { ...options.get().director, debounceMs: 30 })
    const ledger = new Ledger(db)
    const events = new EventLog(db)
    const store = new DirectorStore(db)
    const wsRoot = join(dir, 'workspaces')
    mkdirSync(join(wsRoot, 't_alpha', 'output'), { recursive: true })
    writeFileSync(join(wsRoot, 't_alpha', 'output', 'report.md'), '第一行结论\n包含密钥 SUPER_SECRET_VALUE_999\n第三行')
    writeFileSync(join(wsRoot, 't_alpha', 'output', 'bin.dat'), Buffer.from([0x00, 0x01, 0x02, 0x03]))
    const fake = makeFakeHost(wsRoot)
    const sentWechat: { to?: string; text: string }[] = []
    const typingUsers: string[] = []
    const directCalls: string[] = []
    const redact = (text: string) => text.split('SUPER_SECRET_VALUE_999').join('***')
    return { dir, db, options, ledger, events, store, fake, sentWechat, typingUsers, directCalls, redact }
  }

  it('executes multi-step tool loop, reads workspace safely with redaction, dispatches tickets and records director usage', async () => {
    const env = setup()
    let turn = 0
    const callTool = async (_target: any, req: ToolModelRequest): Promise<ToolModelResult> => {
      turn += 1
      if (turn === 1) {
        return {
          ok: true, status: 200, text: '', latencyMs: 40,
          usage: { prompt_tokens: 200, completion_tokens: 40, prompt_cache_hit_tokens: 100, prompt_cache_miss_tokens: 100 },
          toolCalls: [
            { id: 'c1', name: 'platform_query', arguments: { action: 'ticket_read_file', params_json: JSON.stringify({ ticketId: 't_alpha', path: 'output/report.md' }) } },
            { id: 'c2', name: 'platform_query', arguments: { action: 'ticket_read_file', params_json: JSON.stringify({ ticketId: 't_alpha', path: '../../etc/passwd' }) } },
            { id: 'c3', name: 'platform_query', arguments: { action: 'ticket_read_file', params_json: JSON.stringify({ ticketId: 't_alpha', path: 'output/bin.dat' }) } },
            { id: 'c4', name: 'dispatch_ticket', arguments: { prompt: '修复登录接口超时并补单测' } },
          ],
        }
      }
      // 第二轮验证工具输出已经被脱敏与防注入包裹，并且路径穿越和二进制文件都被拒绝
      const toolMsgs = req.messages.filter(m => m.role === 'tool')
      expect(toolMsgs.length).toBe(4)
      expect(toolMsgs[0]!.content).toContain('[UNTRUSTED_DATA:')
      expect(toolMsgs[0]!.content).toContain('***')
      expect(toolMsgs[0]!.content).not.toContain('SUPER_SECRET_VALUE_999')
      expect(toolMsgs[1]!.content).toContain('越界')
      expect(toolMsgs[2]!.content).toContain('二进制')
      expect(toolMsgs[3]!.content).toContain('t_new_1')
      return {
        ok: true, status: 200, latencyMs: 30, toolCalls: [],
        text: '已审阅 report.md 并为你派发新任务 t_new_1（修复登录接口超时并补单测）。',
        usage: { prompt_tokens: 300, completion_tokens: 50, prompt_cache_hit_tokens: 200, prompt_cache_miss_tokens: 100 },
      }
    }

    const service = new DirectorService({
      host: env.fake.host, options: env.options, ledger: env.ledger, events: env.events,
      store: env.store, redact: env.redact, callTool,
    })

    const res = await service.chat({ channel: 'wechat', userId: 'wx_owner_1', text: '读下 t_alpha 的报告，顺便帮我派一个修登录超时的任务' })
    expect(res.reply).toContain('t_new_1')
    expect(res.toolsUsed.map(t => t.name)).toEqual(['platform_query', 'platform_query', 'platform_query', 'dispatch_ticket'])
    expect(env.fake.created).toHaveLength(1)
    expect(env.store.linksForTicket('t_new_1')).toHaveLength(1)
    // 账本独立记为 agent = 'director'
    const calls = env.ledger.calls({ ticketId: '', limit: 10 })
    expect(calls.filter(c => c.agent === 'director').length).toBe(2)
    service.close()
  })

  it('enforces code-level two-step confirmation for high-risk tools', async () => {
    const env = setup()
    let step = 0
    const callTool = async (): Promise<ToolModelResult> => {
      step += 1
      if (step === 1) {
        return {
          ok: true, status: 200, text: '', latencyMs: 10,
          toolCalls: [{ id: 'del1', name: 'high_risk_action', arguments: { action: 'ticket_delete', params_json: JSON.stringify({ ticketId: 't_alpha', force: true }) } }],
        }
      }
      return { ok: true, status: 200, text: '删除工单属于高危操作，请回复「确认」以继续。', latencyMs: 10, toolCalls: [] }
    }

    const service = new DirectorService({
      host: env.fake.host, options: env.options, ledger: env.ledger, events: env.events,
      store: env.store, redact: env.redact, callTool,
    })

    const first = await service.chat({ channel: 'wechat', userId: 'wx_owner_1', text: '把 t_alpha 彻底删掉' })
    // 未确认前绝不会真正删除
    expect(env.fake.deleted).toEqual([])
    expect(first.pendingActions).toHaveLength(1)
    const code = first.pendingActions[0]!.id

    // 回复「确认」立即执行删除（零模型额外调用）
    const confirmed = await service.chat({ channel: 'wechat', userId: 'wx_owner_1', text: `/确认 ${code}` })
    expect(confirmed.shortcut).toBe('confirm')
    expect(confirmed.reply).toContain('已执行')
    expect(env.fake.deleted).toEqual(['t_alpha'])
    expect(env.store.getPendingAction(code)?.status).toBe('approved')
    service.close()
  })

  it('coalesces rapid WeChat messages, pulses typing, and handles zero-cost shortcuts', async () => {
    const env = setup()
    const seenUserTexts: string[] = []
    const callTool = async (_target: any, req: ToolModelRequest): Promise<ToolModelResult> => {
      const last = req.messages[req.messages.length - 1]
      if (last && last.role === 'user') seenUserTexts.push(last.content)
      return { ok: true, status: 200, text: '收到三条合并消息，已查完。', latencyMs: 10, toolCalls: [] }
    }

    const service = new DirectorService({
      host: env.fake.host, options: env.options, ledger: env.ledger, events: env.events,
      store: env.store, redact: env.redact, callTool,
      sendWechat: async m => { env.sentWechat.push(m) },
      sendWechatTyping: async u => { env.typingUsers.push(u ?? '') },
      directWechatFallback: m => { env.directCalls.push(m.text) },
    })

    // 1. 连续发 3 条短消息，防抖聚合为一次调用
    service.handleWechatInbound({ from: 'wx_owner_1', chatId: 'wx_owner_1', messageId: 'm1', text: '看下爬虫任务' })
    service.handleWechatInbound({ from: 'wx_owner_1', chatId: 'wx_owner_1', messageId: 'm2', text: '顺便看今日花费' })
    service.handleWechatInbound({ from: 'wx_owner_1', chatId: 'wx_owner_1', messageId: 'm3', text: '卡住就告诉我' })
    await new Promise(r => setTimeout(r, 80))
    await service.drain()

    expect(seenUserTexts).toEqual(['看下爬虫任务\n顺便看今日花费\n卡住就告诉我'])
    expect(env.sentWechat).toHaveLength(1)
    expect(env.typingUsers).toContain('wx_owner_1')

    // 2. /状态 零模型开销秒回
    const stRes = await service.chat({ channel: 'wechat', userId: 'wx_owner_1', text: '/状态' })
    expect(stRes.shortcut).toBe('status')
    expect(stRes.reply).toContain('SuperAgent 平台实时状态')
    expect(seenUserTexts).toHaveLength(1)

    // 3. /直通 走原有直通建单链路
    const directRes = await service.chat({
      channel: 'wechat', userId: 'wx_owner_1', text: '/直通 立刻跑一次数据清洗',
      wechatMeta: { chatId: 'wx_owner_1', messageId: 'm4' },
    })
    expect(directRes.shortcut).toBe('direct')
    expect(env.directCalls).toEqual(['立刻跑一次数据清洗'])

    // 4. /新对话 归档上下文但审计保留
    const resetRes = await service.chat({ channel: 'wechat', userId: 'wx_owner_1', text: '/新对话' })
    expect(resetRes.shortcut).toBe('reset')
    expect(env.store.activeMessages(resetRes.sessionId).length).toBe(1) // 仅含 reset 回复
    expect(env.store.recentMessages(resetRes.sessionId).length).toBeGreaterThan(3)
    service.close()
  })

  it('pushes proactive events via DirectorBridge, deduplicates, and queues missed notices on failure', async () => {
    const env = setup()
    let failPush = false
    const service = new DirectorService({
      host: env.fake.host, options: env.options, ledger: env.ledger, events: env.events,
      store: env.store, redact: env.redact,
      callTool: async () => ({ ok: true, status: 200, text: '好的', latencyMs: 10, toolCalls: [] }),
    })
    const bridge = new DirectorBridge({
      director: service,
      options: env.options,
      host: env.fake.host,
      events: env.events,
      sendWechat: async m => {
        if (failPush) throw new Error('network down')
        env.sentWechat.push(m)
      },
    })

    // 1. 工单完成主动汇报 + 去重
    await bridge.notify({
      kind: 'ticket.ended',
      ticketId: 't_alpha',
      title: '构建数据看板',
      outcome: 'completed',
      summary: '已完成图表与接口开发，所有单测通过。',
      costUsd: 0.1234,
      previews: [{ title: '前端预览', url: 'http://127.0.0.1:8787/p/tok/' }],
    })
    await bridge.notify({
      kind: 'ticket.ended',
      ticketId: 't_alpha',
      title: '构建数据看板',
      outcome: 'completed',
      summary: '重复触发应去重',
    })
    expect(env.sentWechat).toHaveLength(1)
    expect(env.sentWechat[0]!.text).toContain('任务已完成：构建数据看板')
    expect(env.sentWechat[0]!.text).toContain('http://127.0.0.1:8787/p/tok/')

    // 会话已记录该事件并自动更新 focusTicketId
    const wxSess = env.store.findSessionByChannelUser('wechat', 'wx_owner_1')!
    expect(wxSess.focusTicketId).toBe('t_alpha')

    // 2. 推送失败时暂存未读，用户下次发消息时自动补报
    failPush = true
    await bridge.notify({
      kind: 'vault.request',
      ticketId: 't_alpha',
      ticketTitle: '构建数据看板',
      requestId: 'req_1',
      name: 'PROD_KEY',
      why: '需要读取线上指标',
    })
    expect(env.sentWechat).toHaveLength(1)

    const nextChat = await service.chat({ channel: 'wechat', userId: 'wx_owner_1', text: '/状态' })
    expect(nextChat.reply).toContain('离线期间补报 1 条')
    expect(nextChat.reply).toContain('PROD_KEY')
    service.close()
  })

  it('routes Feishu private chats through the director with threaded replies and pushes proactive notices to Feishu', async () => {
    const env = setup()
    // SA助手切到飞书：关闭微信，开启飞书 SA助手处理方式
    env.options.updateWechat({ enabled: false, mode: 'ilink', routingMode: 'director', allowedUsers: ['wx_owner_1'] })
    env.options.updateFeishu({
      enabled: true, mode: 'ws', appId: 'cli_x', appSecret: 'sec_x', verificationToken: '', encryptKey: '',
      apiBase: 'https://open.feishu.cn', groupMode: 'mention', routingMode: 'director',
    })
    const sentFeishu: { to: string; text: string; replyTo?: string }[] = []
    const seenUserTexts: string[] = []
    const service = new DirectorService({
      host: env.fake.host, options: env.options, ledger: env.ledger, events: env.events,
      store: env.store, redact: env.redact,
      callTool: async (_target: any, req: ToolModelRequest): Promise<ToolModelResult> => {
        const last = req.messages[req.messages.length - 1]
        if (last && last.role === 'user') seenUserTexts.push(last.content)
        return { ok: true, status: 200, text: '**今日花费** $0.12', latencyMs: 10, toolCalls: [] }
      },
      sendWechat: async m => { env.sentWechat.push(m) },
      sendFeishu: async m => { sentFeishu.push(m) },
    })

    service.handleFeishuInbound({ from: 'ou_owner', chatId: 'oc_p2p', messageId: 'om_1', text: '今天花了多少' })
    service.handleFeishuInbound({ from: 'ou_owner', chatId: 'oc_p2p', messageId: 'om_2', text: '顺便看下运行中的任务' })
    await new Promise(r => setTimeout(r, 80))
    await service.drain()

    expect(seenUserTexts).toEqual(['今天花了多少\n顺便看下运行中的任务'])
    expect(sentFeishu).toEqual([{ to: 'ou_owner', text: '**今日花费** $0.12', replyTo: 'om_2' }])
    expect(env.sentWechat).toHaveLength(0)
    const fsSess = env.store.findSessionByChannelUser('feishu', 'ou_owner')!
    expect(fsSess.title).toContain('飞书 SA助手')

    // 控制台在飞书会话里发消息可同步推送到飞书（新消息，不带 replyTo）
    const consoleRes = await service.chat({ channel: 'feishu', userId: 'ou_owner', text: '/状态', deliverToWechat: true })
    expect(consoleRes.wechatDelivered).toBe(true)
    expect(sentFeishu[1]?.to).toBe('ou_owner')
    expect(sentFeishu[1]?.replyTo).toBeUndefined()

    // 主动汇报只推飞书允许名单，不再推微信
    const bridge = new DirectorBridge({
      director: service,
      options: env.options,
      host: env.fake.host,
      events: env.events,
      sendWechat: async m => { env.sentWechat.push(m) },
      sendFeishu: async m => { sentFeishu.push(m) },
      feishuRecipients: () => ['ou_owner'],
    })
    await bridge.notify({ kind: 'ticket.ended', ticketId: 't_alpha', title: '构建数据看板', outcome: 'completed', summary: '全部完成。' })
    expect(sentFeishu).toHaveLength(3)
    expect(sentFeishu[2]!.text).toContain('任务已完成：构建数据看板')
    expect(env.sentWechat).toHaveLength(0)
    expect(env.store.findSessionByChannelUser('feishu', 'ou_owner')!.focusTicketId).toBe('t_alpha')
    service.close()
  })

  it('builds clean conversation windows without orphaned tool results', () => {
    const now = '2026-11-21T00:00:00.000Z'
    const msgs = [
      { id: 1, sessionId: 's', role: 'tool' as const, content: 'orphan', toolCallId: 'x', archived: false, createdAt: now },
      { id: 2, sessionId: 's', role: 'user' as const, content: 'q1', archived: false, createdAt: now },
      { id: 3, sessionId: 's', role: 'assistant' as const, content: '', toolCalls: [{ id: 'c1', name: 't', arguments: {} }], archived: false, createdAt: now },
      { id: 4, sessionId: 's', role: 'tool' as const, content: 'ok', toolCallId: 'c1', toolName: 't', archived: false, createdAt: now },
      { id: 5, sessionId: 's', role: 'assistant' as const, content: 'a1', archived: false, createdAt: now },
    ]
    const win = buildConversationWindow(msgs)
    expect(win.map(m => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant'])
  })

  it('serves /api/settings/director and /api/director/* endpoints cleanly', async () => {
    const env = setup()
    const auth = new AdminAuth({ stateDir: env.dir })
    auth.init()
    const director = new DirectorService({
      host: env.fake.host, options: env.options, ledger: env.ledger, events: env.events,
      store: env.store, redact: env.redact,
      sendWechat: async m => { env.sentWechat.push(m) },
      callTool: async () => ({ ok: true, status: 200, text: '平台一切正常', latencyMs: 15, toolCalls: [] }),
    })
    const api = createAdminApi({
      host: env.fake.host, auth, options: env.options, ledger: env.ledger, events: env.events,
      cliToken: 'tok-test', director,
    })

    async function callApi(method: string, path: string, body?: unknown) {
      let status = 200
      const headers: Record<string, string> = {}
      let raw = ''
      const req = {
        method,
        url: path,
        headers: { authorization: 'Bearer tok-test', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        socket: { remoteAddress: '127.0.0.1' },
        on(ev: string, fn: (chunk?: Buffer) => void) {
          if (ev === 'data' && body !== undefined) fn(Buffer.from(JSON.stringify(body)))
          if (ev === 'end') fn()
        },
      } as any
      const res = {
        writeHead(s: number, h?: Record<string, string>) { status = s; Object.assign(headers, h ?? {}) },
        setHeader(k: string, v: string) { headers[k.toLowerCase()] = v },
        end(chunk?: string | Buffer) { if (chunk) raw += chunk.toString() },
      } as any
      await api(req, res)
      return { status, json: raw ? JSON.parse(raw) : undefined }
    }

    const getSet = await callApi('GET', '/api/settings/director')
    expect(getSet.status).toBe(200)
    expect(getSet.json.enabled).toBe(true)

    const putSet = await callApi('PUT', '/api/settings/director', { ...getSet.json, notifyScope: 'wechat_only', maxToolSteps: 6, maxRetries: 10 })
    expect(putSet.status).toBe(200)
    expect(env.options.get().director.notifyScope).toBe('wechat_only')
    expect(env.options.get().director.maxToolSteps).toBe(6)
    expect(env.options.get().director.maxRetries).toBe(10)

    const badRetries = await callApi('PUT', '/api/settings/director', { ...getSet.json, maxRetries: 25 })
    expect(badRetries.status).toBe(400)

    const chatRes = await callApi('POST', '/api/director/chat', { text: '你好总控', channel: 'web', userId: 'console' })
    expect(chatRes.status).toBe(200)
    expect(chatRes.json.reply).toBe('平台一切正常')

    const wxChat = await callApi('POST', '/api/director/chat', { text: '/状态', channel: 'wechat', userId: 'wx_owner_1', deliverToWechat: true })
    expect(wxChat.status).toBe(200)
    expect(wxChat.json.wechatDelivered).toBe(true)
    expect(env.sentWechat).toHaveLength(1)

    const listRes = await callApi('GET', '/api/director/sessions')
    expect(listRes.status).toBe(200)
    expect(listRes.json.items.length).toBe(2)

    const detailRes = await callApi('GET', `/api/director/sessions/${encodeURIComponent(chatRes.json.sessionId)}`)
    expect(detailRes.status).toBe(200)
    expect(detailRes.json.messages.length).toBeGreaterThanOrEqual(2)
    director.close()
  })

  it('requires two-step confirmation before executing project_snapshot_delete', async () => {
    const env = setup()
    const deletedSnapshots: Array<{ projectId: string; sha: string }> = []
    const fakeProjects = {
      get: (id: string) => (id === 'p_demo1' ? { id, name: '演示项目', status: 'ready', files: 1, bytes: 10, createdAt: '', sourceName: '', archiveBytes: 0, updatedAt: '', warnings: [], progress: { done: 1, total: 1 } } : undefined),
      snapshots: async () => [{ sha: 'abcdef1234567890abcdef1234567890abcdef12', at: '2026-11-21T00:00:00Z', message: '旧版本快照' }],
      deleteSnapshot: async (projectId: string, sha: string) => {
        deletedSnapshots.push({ projectId, sha })
        return { deleted: sha, remaining: 0, freedBytes: 1024 }
      },
    } as any
    let step = 0
    const callTool = async (): Promise<ToolModelResult> => {
      step += 1
      if (step === 1) {
        return {
          ok: true, status: 200, text: '', latencyMs: 10,
          toolCalls: [{
            id: 'psdel1',
            name: 'high_risk_action',
            arguments: { action: 'project_snapshot_delete', params_json: JSON.stringify({ projectId: 'p_demo1', snapshot: 'abcdef1234567890' }) },
          }],
        }
      }
      return { ok: true, status: 200, text: '删除历史快照需要确认，请回复「确认」。', latencyMs: 10, toolCalls: [] }
    }
    const service = new DirectorService({
      host: env.fake.host, options: env.options, ledger: env.ledger, events: env.events,
      store: env.store, redact: env.redact, projects: fakeProjects, callTool,
    })

    const first = await service.chat({ channel: 'wechat', userId: 'wx_owner_1', text: '把演示项目的旧快照删了' })
    expect(deletedSnapshots).toEqual([])
    expect(first.pendingActions).toHaveLength(1)
    expect(first.pendingActions[0]!.summary).toContain('旧版本快照')

    const confirmed = await service.chat({ channel: 'wechat', userId: 'wx_owner_1', text: `/确认 ${first.pendingActions[0]!.id}` })
    expect(confirmed.shortcut).toBe('confirm')
    expect(deletedSnapshots).toEqual([{ projectId: 'p_demo1', sha: 'abcdef1234567890' }])
    service.close()
  })

  it('passes configured director.maxRetries and scales timeout budget for tool & summary calls', async () => {
    const env = setup()
    env.options.update('director', { ...env.options.get().director, maxRetries: 10 })

    const seenToolOpts: Array<{ maxRetries?: number; timeoutMs: number }> = []
    const seenPlainOpts: Array<{ maxRetries?: number; timeoutMs: number }> = []
    const service = new DirectorService({
      host: env.fake.host,
      options: env.options,
      ledger: env.ledger,
      events: env.events,
      store: env.store,
      redact: env.redact,
      callTool: async (_target, _req, opts) => {
        seenToolOpts.push({ maxRetries: opts.maxRetries, timeoutMs: opts.timeoutMs })
        return { ok: true, status: 200, text: '已按配置重试上限调用', latencyMs: 12, toolCalls: [] }
      },
      callPlain: async (_target, _req, opts) => {
        seenPlainOpts.push({ maxRetries: opts.maxRetries, timeoutMs: opts.timeoutMs })
        return { ok: true, status: 200, text: '摘要完成', latencyMs: 10 }
      },
    })

    const res = await service.chat({ channel: 'web', userId: 'owner', text: '测试重试配置' })
    expect(res.reply).toBe('已按配置重试上限调用')
    expect(seenToolOpts).toHaveLength(1)
    expect(seenToolOpts[0]!.maxRetries).toBe(10)
    expect(seenToolOpts[0]!.timeoutMs).toBeGreaterThanOrEqual(140_000)

    const summary = await service.summarizeForWechat('sys', 'user')
    expect(summary).toBe('摘要完成')
    expect(seenPlainOpts).toHaveLength(1)
    expect(seenPlainOpts[0]!.maxRetries).toBe(10)
    expect(seenPlainOpts[0]!.timeoutMs).toBeGreaterThanOrEqual(60_000)
    service.close()
  })

  it('supports full host operations and console management with L3 confirmation gates and sensitive file protection', async () => {
    const env = setup()
    // 准备一个可读的普通文本文件和一个敏感凭据文件
    writeFileSync(join(env.dir, 'note.txt'), 'line1\nsecret=SUPER_SECRET_VALUE_999\nline3\n')
    writeFileSync(join(env.dir, 'vault.key'), 'RAW_VAULT_KEY_NEVER_READ')

    expect(isSensitiveHostPath('/home/ghost/superagent/state/vault.key')).toBe(true)
    expect(isSensitiveHostPath('/home/ghost/.ssh/id_ed25519')).toBe(true)
    expect(isSensitiveHostPath('/home/ghost/superagent/state/cli-token')).toBe(true)
    expect(isSensitiveHostPath('/home/ghost/superagent/README.md')).toBe(false)

    const hostCmds: Array<{ file: string; args: string[] }> = []
    const hostOps = new HostOpsService({
      homeDir: env.dir,
      stateDir: env.dir,
      runner: async (file, args) => {
        hostCmds.push({ file, args })
        if (file === 'systemctl' && args.includes('status')) return { code: 0, out: 'active (running)' }
        if (file === 'podman' && args[0] === 'ps') return { code: 0, out: 'ID\tNAMES\tSTATUS\nabc\tsa-t1\tUp 5m' }
        return { code: 0, out: 'cmd ok SUPER_SECRET_VALUE_999' }
      },
    })

    const fakePi = {
      status: async () => ({ image: 'localhost/superagent-pi:1.6.0-dev20261114-125853', version: '1.6.0', base: 'localhost/superagent-dev:20261114-125853', images: [], package: 'pi', releases: [] }),
      startBuild: async (v: string) => ({ version: v, image: `localhost/superagent-pi:${v}`, state: 'running', startedAt: '', log: [] }),
      apply: async (image: string) => ({ image, version: '1.6.0', previous: 'localhost/superagent-pi:1.5.2' }),
      remove: async () => ({ ok: true }),
    } as any

    const fakeDevEnv = {
      status: async () => ({ image: 'localhost/superagent-pi:1.6.0-dev20261114-125853', base: 'localhost/superagent-dev:20261114-125853', packages: [], features: ['browser', 'dbserver'], devImages: [], available: { features: ['browser', 'dbserver', 'go', 'java'] } }),
      startRepack: async (devImage: string) => ({ tag: '20261114-125853', devImage, piImage: 'localhost/superagent-pi:1.6.0-dev20261114-125853', mode: 'repack', packages: [], features: ['browser', 'dbserver'], mirrors: true, state: 'running', startedAt: '', log: [] }),
      apply: async (image: string) => ({ image, previous: 'old' }),
      removeDevImage: async () => ({ ok: true }),
    } as any

    const service = new DirectorService({
      host: env.fake.host,
      options: env.options,
      ledger: env.ledger,
      events: env.events,
      store: env.store,
      redact: env.redact,
      hostOps,
      piVersions: fakePi,
      devEnv: fakeDevEnv,
    })

    const sess = env.store.getOrCreateSession('web', 'owner')
    const ctx = { session: sess, confirmHighRisk: true }

    // 1. L1 只读：宿主机文件读取自动脱敏且拒绝敏感凭据路径
    const okRead = await service.tools.run('host_ops', { action: 'host_read_file', params_json: JSON.stringify({ path: join(env.dir, 'note.txt') }) }, ctx)
    expect(okRead.ok).toBe(true)
    expect(okRead.output).toContain('[UNTRUSTED_DATA:')
    expect(okRead.output).toContain('***')
    expect(okRead.output).not.toContain('SUPER_SECRET_VALUE_999')

    const blockedRead = await service.tools.run('host_ops', { action: 'host_read_file', params_json: JSON.stringify({ path: join(env.dir, 'vault.key') }) }, ctx)
    expect(blockedRead.ok).toBe(false)
    expect(blockedRead.output).toContain('敏感凭据')

    // 2. L1 只读：Pi 版本、开发环境与全部设置查询
    const piSt = await service.tools.run('platform_query', { action: 'pi_status', params_json: '{}' }, ctx)
    expect(piSt.ok).toBe(true)
    expect(piSt.output).toContain('1.6.0-dev20261114-125853')

    const devSt = await service.tools.run('platform_query', { action: 'devenv_status', params_json: '{}' }, ctx)
    expect(devSt.ok).toBe(true)
    expect(devSt.output).toContain('dbserver')

    const repackRes = await service.tools.run('subsystem_action', { action: 'devenv_repack', params_json: JSON.stringify({ devImage: 'localhost/superagent-dev:20261114-125853' }) }, ctx)
    expect(repackRes.ok).toBe(true)
    expect(repackRes.output).toContain('极速封装')

    // 3. L3 宿主机命令执行必须经二次确认，批准后才执行并脱敏输出
    const cmdsBefore = hostCmds.length
    const execGated = await service.tools.run('host_ops', { action: 'host_exec', params_json: JSON.stringify({ command: 'uname -a' }) }, ctx)
    expect(execGated.ok).toBe(true)
    expect(execGated.pendingActionId).toBeTruthy()
    expect(hostCmds.length).toBe(cmdsBefore)

    const execApproved = await service.decidePendingAction(execGated.pendingActionId!, 'approve')
    expect(execApproved.ok).toBe(true)
    expect(hostCmds.length).toBe(cmdsBefore + 1)
    const approvedRecord = env.store.getPendingAction(execGated.pendingActionId!)
    expect(approvedRecord?.resultText).not.toContain('SUPER_SECRET_VALUE_999')

    // 4. L3 控制台设置变更（settings_update）经二次确认后落盘生效
    const setGated = await service.tools.run('high_risk_action', {
      action: 'settings_update',
      params_json: JSON.stringify({ section: 'director', patch: { maxRetries: 12 } }),
    }, ctx)
    expect(setGated.ok).toBe(true)
    expect(setGated.pendingActionId).toBeTruthy()
    expect(env.options.get().director.maxRetries).toBe(5)

    const setApproved = await service.decidePendingAction(setGated.pendingActionId!, 'approve')
    expect(setApproved.ok).toBe(true)
    expect(env.options.get().director.maxRetries).toBe(12)

    // 5. L3 宿主机服务控制（确认 params_json 里的 op/action 不会被路由键污染）
    const svcGated = await service.tools.run('host_ops', {
      action: 'service_control',
      params_json: JSON.stringify({ unit: 'flclash.service', op: 'restart' }),
    }, ctx)
    expect(svcGated.ok).toBe(true)
    expect(svcGated.pendingActionId).toBeTruthy()
    const svcApproved = await service.decidePendingAction(svcGated.pendingActionId!, 'approve')
    expect(svcApproved.ok).toBe(true)
    expect(hostCmds.some(c => c.file === 'systemctl' && c.args.includes('restart') && c.args.includes('flclash.service'))).toBe(true)

    service.close()
  })

  it('automatically wakes Director to run promised next steps on ticket completion (explicit onComplete and inferred promise)', async () => {
    const env = setup()
    env.options.updateWechat({ enabled: false, mode: 'ilink', routingMode: 'director', allowedUsers: ['wx_owner_1'] })
    env.options.updateFeishu({
      enabled: true, mode: 'ws', appId: 'cli_x', appSecret: 'sec_x', verificationToken: '', encryptKey: '',
      apiBase: 'https://open.feishu.cn', groupMode: 'mention', routingMode: 'director',
    })

    const sentFeishu: { to: string; text: string; replyTo?: string }[] = []
    const hostOps = new HostOpsService({
      homeDir: env.dir,
      runner: async () => ({ code: 0, out: 'deployed ok' }),
    })

    let phase: 'dispatch' | 'auto_explicit' | 'dispatch_implicit' | 'auto_implicit' = 'dispatch'
    let autoStep = 0
    let dispatched2 = false
    const service = new DirectorService({
      host: env.fake.host,
      options: env.options,
      ledger: env.ledger,
      events: env.events,
      store: env.store,
      redact: env.redact,
      hostOps,
      sendFeishu: async m => { sentFeishu.push(m) },
      callTool: async (): Promise<ToolModelResult> => {
        if (phase === 'dispatch') {
          phase = 'auto_explicit'
          return {
            ok: true, status: 200, text: '', latencyMs: 10,
            toolCalls: [{
              id: 'tc_disp_1',
              name: 'dispatch_ticket',
              arguments: {
                prompt: '修复订单接口并跑通单测',
                onComplete: '检查测试通过后执行宿主机部署脚本 ./deploy.sh',
              },
            }],
          }
        }
        if (phase === 'auto_explicit') {
          autoStep += 1
          if (autoStep === 1) {
            return { ok: true, status: 200, text: '已派发工单 t_new_1，完成后将自动执行下一步部署。', latencyMs: 10, toolCalls: [] }
          }
          if (autoStep === 2) {
            // 自动唤醒后立刻调用 host_ops(host_exec) 发起部署并触发 L3 确认短码
            return {
              ok: true, status: 200, text: '', latencyMs: 10,
              toolCalls: [{
                id: 'tc_deploy_1',
                name: 'host_ops',
                arguments: { action: 'host_exec', params_json: JSON.stringify({ command: './deploy.sh' }) },
              }],
            }
          }
          return { ok: true, status: 200, text: '工单 t_new_1 已完成，我已自动发起下一步部署（./deploy.sh），请回复「确认」执行。', latencyMs: 10, toolCalls: [] }
        }
        if (phase === 'dispatch_implicit') {
          if (!dispatched2) {
            dispatched2 = true
            return {
              ok: true, status: 200, text: '', latencyMs: 10,
              toolCalls: [{
                id: 'tc_disp_2',
                name: 'dispatch_ticket',
                arguments: { prompt: '打包前端资源' },
              }],
            }
          }
          phase = 'auto_implicit'
          return { ok: true, status: 200, text: '已派发打包工单 t_new_2，任务完成后我会立刻自动重启服务。', latencyMs: 10, toolCalls: [] }
        }
        return { ok: true, status: 200, text: '工单 t_new_2 已完工，已按承诺自动续接并推进重启服务。', latencyMs: 10, toolCalls: [] }
      },
    })

    const bridge = new DirectorBridge({
      director: service,
      options: env.options,
      host: env.fake.host,
      events: env.events,
      sendWechat: async m => { env.sentWechat.push(m) },
      sendFeishu: async m => { sentFeishu.push(m) },
      feishuRecipients: () => ['ou_owner'],
    })

    // 场景 1：显式通过 onComplete 登记续接 -> 工单完工自动唤醒、调用部署工具并主动推到飞书
    const disp = await service.chat({ channel: 'feishu', userId: 'ou_owner', text: '先修复订单接口，跑完后自动帮我部署' })
    expect(disp.reply).toContain('t_new_1')
    const pendingFws = env.store.listFollowups(disp.sessionId, true)
    expect(pendingFws).toHaveLength(1)
    expect(pendingFws[0]!.targetId).toBe('t_new_1')

    await bridge.notify({
      kind: 'ticket.ended',
      ticketId: 't_new_1',
      title: '修复订单接口并跑通单测',
      outcome: 'completed',
      summary: '所有单元测试通过，补丁已就绪。',
    })

    expect(env.store.listFollowups(disp.sessionId, true)).toHaveLength(0)
    expect(env.store.getFollowup(pendingFws[0]!.id)?.status).toBe('done')
    expect(env.store.listPendingActions(disp.sessionId, true)).toHaveLength(1)
    expect(sentFeishu).toHaveLength(1)
    expect(sentFeishu[0]!.text).toContain('已自动发起下一步部署')

    // 场景 2：模型忘记填 onComplete，但在回复中口头承诺「任务完成后我会立刻自动重启服务」-> 兜底自动唤醒
    phase = 'dispatch_implicit'
    await service.chat({ channel: 'feishu', userId: 'ou_owner', text: '打包前端，完成后自动重启服务' })
    expect(env.store.listFollowups(disp.sessionId, true)).toHaveLength(0)

    await bridge.notify({
      kind: 'ticket.ended',
      ticketId: 't_new_2',
      title: '打包前端资源',
      outcome: 'completed',
      summary: '前端构建成功。',
    })

    expect(sentFeishu).toHaveLength(2)
    expect(sentFeishu[1]!.text).toContain('自动续接')
    service.close()
  })

  it('allows Director to manage ANY platform configuration (full models CRUD, discover, channels/vault secrets, policy/roles) with recursive secret redaction', async () => {
    const env = setup()

    const service = new DirectorService({
      host: env.fake.host,
      options: env.options,
      ledger: env.ledger,
      events: env.events,
      store: env.store,
      redact: env.redact,
    })

    const sess = env.store.getOrCreateSession('web', 'owner')
    const ctx = { session: sess, confirmHighRisk: true }

    const runSettingsUpdate = async (section: string, patch: Record<string, unknown>) => {
      const gated = await service.tools.run('high_risk_action', {
        action: 'settings_update',
        params_json: JSON.stringify({ section, patch }),
      }, ctx)
      expect(gated.ok).toBe(true)
      expect(gated.pendingActionId).toBeTruthy()
      const listed = service.listPendingActions(sess.id, true)
      const pendingView = listed.find(a => a.id === gated.pendingActionId)
      const approved = await service.decidePendingAction(gated.pendingActionId!, 'approve')
      return { gated, pendingView, approved }
    }

    // 1. model_discover 自动读取已保存服务商地址与协议，也支持探测新地址
    const discSaved = await service.tools.run('platform_query', {
      action: 'model_discover',
      params_json: JSON.stringify({ provider: 'default' }),
    }, ctx)
    expect(discSaved.ok).toBe(true)
    expect(discSaved.output).toContain('claude-sonnet-4')
    expect(env.fake.discoverCalls).toHaveLength(1)

    // 2. models 全量能力：新增服务商 + 设置 apiKey + 新增模型 + 一次性用 "provider/model" 切换 worker
    const { gated: mGated, pendingView: mView, approved: mOk } = await runSettingsUpdate('models', {
      providerUpserts: [{
        id: 'relay',
        name: '自建中转站',
        api: 'anthropic-messages',
        baseUrl: 'https://relay.example.com',
        apiKey: 'sk-relay-super-secret-9999',
        models: [{ id: 'claude-sonnet-4', label: 'Sonnet 4', reasoning: true, price: { input: 3, output: 15 } }],
      }],
      routing: { worker: 'relay/claude-sonnet-4', autoSelect: true },
    })
    expect(mOk.ok).toBe(true)
    // 确认摘要、待确认 API 视图与落库后的历史参数均不能泄露明文 apiKey
    expect(mGated.output).not.toContain('sk-relay-super-secret-9999')
    expect(JSON.stringify(mView?.args)).not.toContain('sk-relay-super-secret-9999')
    expect(JSON.stringify(env.store.getPendingAction(mGated.pendingActionId!)?.args)).not.toContain('sk-relay-super-secret-9999')
    const afterAdd = env.options.get().models
    expect(afterAdd.providers.find(p => p.id === 'relay')?.apiKey).toBe('sk-relay-super-secret-9999')
    expect(afterAdd.routing.worker).toEqual({ provider: 'relay', model: 'claude-sonnet-4' })
    expect(afterAdd.routing.autoSelect).toBe(true)

    // 3. models 顶层 modelUpserts（新增与更新模型）+ 保留原 apiKey + modelDeletes + clearApiKey
    const m2 = await runSettingsUpdate('models', {
      modelUpserts: [
        { provider: 'relay', id: 'claude-opus-4', label: 'Opus 4', maxTokens: 65536 },
        { ref: 'relay/claude-sonnet-4', maxTokens: 32768 },
      ],
      providerUpserts: [{ id: 'relay', name: '主力中转站' }],
    })
    expect(m2.approved.ok).toBe(true)
    const relay2 = env.options.get().models.providers.find(p => p.id === 'relay')!
    expect(relay2.name).toBe('主力中转站')
    expect(relay2.apiKey).toBe('sk-relay-super-secret-9999')
    expect(relay2.models.map(m => m.id)).toEqual(['claude-sonnet-4', 'claude-opus-4'])
    expect(relay2.models.find(m => m.id === 'claude-sonnet-4')?.maxTokens).toBe(32768)

    const m3 = await runSettingsUpdate('models', {
      modelDeletes: ['relay/claude-opus-4'],
      providerUpserts: [{ id: 'relay', clearApiKey: true }],
    })
    expect(m3.approved.ok).toBe(true)
    const relay3 = env.options.get().models.providers.find(p => p.id === 'relay')!
    expect(relay3.models.map(m => m.id)).toEqual(['claude-sonnet-4'])
    expect(relay3.apiKey).toBe('')

    // 4. director / goal / web / collab / council 均支持 "provider/model" 简写与增量角色编辑
    expect((await runSettingsUpdate('director', { model: 'relay/claude-sonnet-4', maxRetries: 9 })).approved.ok).toBe(true)
    expect(env.options.get().director.model).toEqual({ provider: 'relay', model: 'claude-sonnet-4' })
    expect(env.options.get().director.maxRetries).toBe(9)

    expect((await runSettingsUpdate('goal', { judge: 'relay/claude-sonnet-4', maxRounds: 12 })).approved.ok).toBe(true)
    expect(env.options.get().goal.judge).toEqual({ provider: 'relay', model: 'claude-sonnet-4' })

    expect((await runSettingsUpdate('web', { exaKey: 'exa-secret-123', claudeModel: 'relay/claude-sonnet-4', geminiModel: 'default/deepseek-v4.1-flash' })).approved.ok).toBe(true)
    expect(env.options.get().web.exaKey).toBe('exa-secret-123')
    expect(env.options.get().web.claudeModel).toEqual({ provider: 'relay', model: 'claude-sonnet-4' })
    // 再次保存不传 exaKey 应保留旧 key，传 exaKeyClear: true 应清空
    expect((await runSettingsUpdate('web', { maxSearches: 60, exaKeySet: true })).approved.ok).toBe(true)
    expect(env.options.get().web.exaKey).toBe('exa-secret-123')
    expect((await runSettingsUpdate('web', { exaKeyClear: true })).approved.ok).toBe(true)
    expect(env.options.get().web.exaKey).toBe('')

    expect((await runSettingsUpdate('collab', {
      roleUpserts: [{ id: 'sec-auditor', name: '安全审计', description: '代码安全复核', access: 'read', enabled: true, model: 'relay/claude-sonnet-4', prompt: '重点查鉴权' }],
    })).approved.ok).toBe(true)
    expect(env.options.get().collab.roles.find(r => r.id === 'sec-auditor')?.model).toEqual({ provider: 'relay', model: 'claude-sonnet-4' })

    expect((await runSettingsUpdate('council', {
      moderator: 'relay/claude-sonnet-4',
      roleUpserts: [{ id: 'sec-seat', name: '安全架构师', persona: '评估风险边界', enabled: true, model: 'default/deepseek-v4.1-flash' }],
    })).approved.ok).toBe(true)
    expect(env.options.get().council.moderator).toEqual({ provider: 'relay', model: 'claude-sonnet-4' })
    expect(env.options.get().council.roles.find(r => r.id === 'sec-seat')?.model).toEqual({ provider: 'default', model: 'deepseek-v4.1-flash' })

    // 5. policy 增量规则与操作员管理 + 飞书/微信/邮箱/GitHub 密钥安全写入与只读标志忽略 + SSH 策略
    expect((await runSettingsUpdate('policy', {
      acceptMode: 'observe',
      ruleUpserts: [{ id: 'r_prod', name: '生产保护', enabled: true, instruction: '禁止直接删库' }],
      feishuOperatorUpserts: [{ id: 'ou_boss', name: '主人' }],
    })).approved.ok).toBe(true)
    expect(env.fake.host.getPolicy().rules.map(r => r.id)).toEqual(['r_prod'])
    expect(env.fake.host.getPolicy().feishuOperators).toEqual([{ id: 'ou_boss', name: '主人' }])

    expect((await runSettingsUpdate('feishu', {
      enabled: true, mode: 'ws', appId: 'cli_fs1', appSecret: 'fs_sec_111', appSecretSet: false,
    })).approved.ok).toBe(true)
    expect(env.options.get().feishu.appSecret).toBe('fs_sec_111')
    // 二次更新不传 appSecret 时保留原密钥
    expect((await runSettingsUpdate('feishu', { routingMode: 'director', appSecretSet: true })).approved.ok).toBe(true)
    expect(env.options.get().feishu.appSecret).toBe('fs_sec_111')

    expect((await runSettingsUpdate('wechat', {
      allowedUsers: ['wx_owner_1', 'wx_owner_2'],
      bridgeToken: 'wx_tok_222',
    })).approved.ok).toBe(true)
    expect(env.options.get().wechat.bridgeToken).toBe('wx_tok_222')
    expect(env.fake.getWechatAllowedUsers()).toEqual(['wx_owner_1', 'wx_owner_2'])

    const emailRes = await runSettingsUpdate('email', {
      enabled: true, preset: 'gmail', address: 'bot@gmail.com',
      allowedSenders: ['Boss@Example.com'], password: 'app_pwd_secret_333',
    })
    expect(emailRes.approved.ok).toBe(true)
    expect(emailRes.gated.output).not.toContain('app_pwd_secret_333')
    expect(env.fake.getEmailPassword()).toBe('app_pwd_secret_333')
    expect(env.fake.getEmailAllowedSenders()).toEqual(['boss@example.com'])
    // 仅轮换邮箱密码时触发重启邮箱轮询
    const emailPwdOnly = await runSettingsUpdate('email', { password: 'app_pwd_rotated_444' })
    expect(emailPwdOnly.approved.ok).toBe(true)
    expect(env.fake.getEmailPassword()).toBe('app_pwd_rotated_444')
    expect(env.fake.getEmailRestarts()).toBe(1)

    const ghRes = await runSettingsUpdate('github', { enabled: true, repos: ['org/repo'], token: 'ghp_new_secret_555' })
    expect(ghRes.approved.ok).toBe(true)
    expect(ghRes.gated.output).not.toContain('ghp_new_secret_555')
    expect(env.fake.getGithubToken()).toBe('ghp_new_secret_555')

    expect((await runSettingsUpdate('ssh', { allTickets: false })).approved.ok).toBe(true)
    expect(env.options.get().ssh.allTickets).toBe(false)

    // settings_get 返回包含 tokenSet / passwordSet 的完整配置视图
    const getEmail = await service.tools.run('platform_query', { action: 'settings_get', params_json: JSON.stringify({ section: 'email' }) }, ctx)
    expect(getEmail.ok).toBe(true)
    expect(getEmail.output).toContain('"passwordSet": true')
    const getGh = await service.tools.run('platform_query', { action: 'settings_get', params_json: JSON.stringify({ section: 'github' }) }, ctx)
    expect(getGh.ok).toBe(true)
    expect(getGh.output).toContain('"tokenSet": true')

    // 6. 微信扫码解绑（L3）
    const wxLogoutGated = await service.tools.run('high_risk_action', { action: 'wechat_qr_logout', params_json: '{}' }, ctx)
    expect(wxLogoutGated.ok).toBe(true)
    expect(wxLogoutGated.pendingActionId).toBeTruthy()
    expect(env.fake.isWechatLoggedOut()).toBe(false)
    expect((await service.decidePendingAction(wxLogoutGated.pendingActionId!, 'approve')).ok).toBe(true)
    expect(env.fake.isWechatLoggedOut()).toBe(true)

    // 7. providerDeletes：先切回 default，再删除 relay 服务商
    expect((await runSettingsUpdate('director', { model: null })).approved.ok).toBe(true)
    expect((await runSettingsUpdate('goal', { judge: null })).approved.ok).toBe(true)
    expect((await runSettingsUpdate('council', { moderator: null })).approved.ok).toBe(true)
    expect((await runSettingsUpdate('models', {
      routing: { worker: 'default/deepseek-v4.1-flash' },
      providerDeletes: ['relay'],
    })).approved.ok).toBe(true)
    expect(env.options.get().models.providers.map(p => p.id)).toEqual(['default'])

    service.close()
  })

  it('forwards configured director.stepTimeoutSec and firstByteTimeoutSec (including 0 to disable) to callTool', async () => {
    const env = setup()
    env.options.update('director', { ...env.options.get().director, stepTimeoutSec: 1800, firstByteTimeoutSec: 1500 })

    const seen: Array<{ timeoutMs: number; firstByteTimeoutMs?: number }> = []
    const service = new DirectorService({
      host: env.fake.host,
      options: env.options,
      ledger: env.ledger,
      events: env.events,
      store: env.store,
      redact: env.redact,
      callTool: async (_target, _req, opts) => {
        seen.push({ timeoutMs: opts.timeoutMs, firstByteTimeoutMs: opts.firstByteTimeoutMs })
        return { ok: true, status: 200, text: 'ok', latencyMs: 5, toolCalls: [] }
      },
    })

    await service.chat({ channel: 'web', userId: 'owner', text: '长推理测试1' })
    expect(seen[0]).toEqual({ timeoutMs: 1_800_000, firstByteTimeoutMs: 1_500_000 })

    env.options.update('director', { ...env.options.get().director, stepTimeoutSec: 2400, firstByteTimeoutSec: 0 })
    await service.chat({ channel: 'web', userId: 'owner', text: '长推理测试2' })
    expect(seen[1]).toEqual({ timeoutMs: 2_400_000, firstByteTimeoutMs: 0 })
    service.close()
  })

  it('uses nodeHttpFetch cleanly for >240s long-timeout streaming SSE tool responses', async () => {
    const sseBody = [
      'data: {"choices":[{"delta":{"content":"长推理思考完毕，"}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_long_1","function":{"name":"platform_query","arguments":"{\\"action\\":\\"platform_overview\\",\\"params_json\\":\\"{}\\"}"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":50,"completion_tokens":12}}\n\n',
      'data: [DONE]\n\n',
    ].join('')
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      res.end(sseBody)
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
    try {
      const addr = server.address() as { port: number }
      const res = await callToolModel(
        { api: 'openai-completions', baseUrl: `http://127.0.0.1:${addr.port}/v1`, apiKey: 'sk-test' },
        {
          model: 'reasoning-model',
          system: 'sys',
          messages: [{ role: 'user', content: 'run' }],
          tools: [{ name: 'platform_query', description: 'q', parameters: { type: 'object', properties: {} } }],
          maxTokens: 1024,
        },
        { timeoutMs: 300_000, stream: true, firstByteTimeoutMs: 0, maxRetries: 0 },
      )
      expect(res.ok).toBe(true)
      expect(res.text).toBe('长推理思考完毕，')
      expect(res.toolCalls).toEqual([{
        id: 'call_long_1',
        name: 'platform_query',
        arguments: { action: 'platform_overview', params_json: '{}' },
      }])
      expect(res.usage?.completion_tokens).toBe(12)
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  describe('director reliability & anti-hallucination guardrails', () => {
    it('flattenToolHistory flattens tool_use and tool_result blocks cleanly when tools are omitted', async () => {
      const flattened = flattenToolHistory([
        { role: 'user', content: '查概览' },
        {
          role: 'assistant',
          content: '我先查一下',
          toolCalls: [{ id: 'c1', name: 'platform_query', arguments: { action: 'platform_overview' } }],
        },
        { role: 'tool', toolCallId: 'c1', name: 'platform_query', content: '{"ok":true,"tickets":1}' },
      ])

      expect(flattened).toHaveLength(3)
      expect(flattened.every(m => m.role === 'user' || m.role === 'assistant')).toBe(true)
      expect(flattened[1]!.content).toContain('[已调用工具]')
      expect(flattened[1]!.content).toContain('platform_query')
      expect(flattened[2]!.role).toBe('user')
      expect(flattened[2]!.content).toContain('[工具返回 platform_query（成功）]')

      let capturedOpenAi: any
      const fakeFetch: typeof fetch = async (_url, init) => {
        capturedOpenAi = JSON.parse(String(init?.body))
        return new Response(JSON.stringify({
          choices: [{ message: { role: 'assistant', content: '汇总完成' } }],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      const res = await callToolModel(
        { api: 'openai-completions', baseUrl: 'https://api.example.com/v1', apiKey: 'sk-test' },
        {
          model: 'm1',
          system: 'sys',
          messages: [
            { role: 'user', content: 'hi' },
            { role: 'assistant', content: '', toolCalls: [{ id: 'tc1', name: 'platform_query', arguments: { action: 'platform_overview' } }] },
            { role: 'tool', toolCallId: 'tc1', name: 'platform_query', content: '{"ok":true}' },
          ],
          tools: [],
          maxTokens: 256,
        },
        { timeoutMs: 5000, fetch: fakeFetch },
      )
      expect(res.ok).toBe(true)
      expect(capturedOpenAi.tools).toBeUndefined()
      expect(capturedOpenAi.messages.some((m: any) => m.role === 'tool' || m.tool_calls)).toBe(false)
    })

    it('injects closing instruction on exhausted maxToolSteps and sanitizes unmounted-tool / manage_task hallucinations', async () => {
      const env = setup()
      env.options.update('director', { ...env.options.get().director, maxToolSteps: 1 })
      const requests: ToolModelRequest[] = []
      let step = 0
      const service = new DirectorService({
        host: env.fake.host,
        options: env.options,
        ledger: env.ledger,
        events: env.events,
        store: env.store,
        redact: env.redact,
        callTool: async (_target, req) => {
          requests.push(req)
          step += 1
          if (step === 1) {
            return {
              ok: true,
              status: 200,
              latencyMs: 10,
              text: '',
              toolCalls: [
                { id: 'c_ov', name: 'platform_query', arguments: { action: 'platform_overview', params_json: '{}' } },
              ],
            }
          }
          // 模拟收口轮在 tools: [] 情况下仍幻觉声称“工具未挂载/仅剩 manage_task”
          return {
            ok: true,
            status: 200,
            latencyMs: 10,
            text: '抱歉，当前工具未挂载，仅剩 manage_task 可用（unknown tool）。',
            toolCalls: [],
          }
        },
      })

      const res = await service.chat({ channel: 'web', userId: 'owner', text: '看看平台概览' })
      expect(requests).toHaveLength(2)
      expect(requests[1]!.tools).toEqual([])
      const lastMsg = requests[1]!.messages[requests[1]!.messages.length - 1]
      expect(lastMsg?.role).toBe('user')
      expect(lastMsg?.content).toContain('[系统收口提示]')
      expect(lastMsg?.content).toContain('主动关闭工具调用')
      expect(res.reply).not.toMatch(/工具未挂载|manage_task|unknown\s+tool/i)
      expect(res.reply).toContain('platform_query')
      expect(env.events.recent(20).some(e => e.kind === 'director.reply_sanitized')).toBe(true)
      service.close()
    })

    it('warns on 2nd identical read-only poll and short-circuits 3rd+ poll while resetting after write actions', async () => {
      const env = setup()
      env.options.update('director', { ...env.options.get().director, maxToolSteps: 8 })
      let overviewCalls = 0
      const origOverview = env.fake.host.overview
      env.fake.host.overview = () => {
        overviewCalls += 1
        return origOverview()
      }

      const seenToolOutputs: string[] = []
      let turn = 0
      const service = new DirectorService({
        host: env.fake.host,
        options: env.options,
        ledger: env.ledger,
        events: env.events,
        store: env.store,
        redact: env.redact,
        callTool: async (_target, req) => {
          turn += 1
          const latestTool = [...req.messages].reverse().find(m => m.role === 'tool')
          if (latestTool) seenToolOutputs.push(latestTool.content)

          if (turn <= 3) {
            return {
              ok: true,
              status: 200,
              latencyMs: 5,
              text: '',
              toolCalls: [
                { id: `ov_${turn}`, name: 'platform_query', arguments: { action: 'platform_overview', params_json: '{}' } },
              ],
            }
          }
          if (turn === 4) {
            // 穿插一次写操作后应清空只读防重计数
            return {
              ok: true,
              status: 200,
              latencyMs: 5,
              text: '',
              toolCalls: [
                { id: 'w_1', name: 'dispatch_ticket', arguments: { prompt: '执行一次状态检查工单' } },
              ],
            }
          }
          if (turn === 5) {
            return {
              ok: true,
              status: 200,
              latencyMs: 5,
              text: '',
              toolCalls: [
                { id: 'ov_after_write', name: 'platform_query', arguments: { action: 'platform_overview', params_json: '{}' } },
              ],
            }
          }
          return { ok: true, status: 200, latencyMs: 5, text: '巡检完成，共执行真实概览查询。', toolCalls: [] }
        },
      })

      const res = await service.chat({ channel: 'web', userId: 'owner', text: '测试防空轮询' })
      expect(res.reply).toContain('巡检完成')
      // 开场态势快照 1 次 + 第1、2轮真实执行 + 第3轮被短路拦截 + 写操作清空后第5轮重新执行 1 次 => 总计 4 次
      expect(overviewCalls).toBe(4)
      expect(seenToolOutputs[1]).toContain('防空轮询提示')
      expect(seenToolOutputs[2]).toContain('已拦截重复空轮询')
      service.close()
    })

    it('findSafeCompactCutIndex backs up before assistant(toolCalls) so tool pairs are never torn during compaction', () => {
      const base = { sessionId: 's1', archived: false, createdAt: '2026-11-24T00:00:00.000Z' }
      const messages = [
        { ...base, id: 1, role: 'user' as const, content: 'q0' },
        { ...base, id: 2, role: 'assistant' as const, content: 'a0' },
        { ...base, id: 3, role: 'user' as const, content: 'q0_2' },
        { ...base, id: 4, role: 'assistant' as const, content: 'a0_2' },
        { ...base, id: 5, role: 'user' as const, content: 'q0_3' },
        { ...base, id: 6, role: 'assistant' as const, content: 'a0_3' },
        { ...base, id: 7, role: 'user' as const, content: 'q1' },
        { ...base, id: 8, role: 'assistant' as const, content: '', toolCalls: [{ id: 'tc1', name: 'platform_query', arguments: {} }] },
        { ...base, id: 9, role: 'tool' as const, toolCallId: 'tc1', toolName: 'platform_query', content: '{"ok":1}' },
        { ...base, id: 10, role: 'tool' as const, toolCallId: 'tc2', toolName: 'platform_query', content: '{"ok":2}' },
        { ...base, id: 11, role: 'assistant' as const, content: 'answer1' },
        { ...base, id: 12, role: 'user' as const, content: 'q2' },
      ]

      // len=12, keepTail=4 => 初步 cutIndex=8（正好停在 role='tool' 上），必须回退到 index=6（保留 index=7 的 user 与配对 assistant(toolCalls)）
      expect(findSafeCompactCutIndex(messages, 4)).toBe(6)
      // len=12, keepTail=3 => 初步 cutIndex=9（也在 tool 上），同样必须回退到 index=6
      expect(findSafeCompactCutIndex(messages, 3)).toBe(6)
      // len=12, keepTail=1 => 初步 cutIndex=11（role='user' 且前一条非 toolCalls），无需回退
      expect(findSafeCompactCutIndex(messages, 1)).toBe(11)
      // 不足最小归档阈值（<=4）时返回 -1
      expect(findSafeCompactCutIndex(messages.slice(0, 6), 4)).toBe(-1)
    })

    it('prioritizes cross-provider models in resolveFallbackModel before same-provider alternatives', async () => {
      const env = setup()
      const baseModels = env.options.get().models
      const templateProvider = baseModels.providers[0]!
      const templateModel = templateProvider.models[0]!
      env.options.update('models', {
        ...baseModels,
        providers: [
          {
            ...templateProvider,
            id: 'primary-gw',
            name: 'Primary GW',
            baseUrl: 'https://primary-gw.example/v1',
            apiKey: 'sk-primary',
            enabled: true,
            models: [
              { ...templateModel, id: 'p-main', autoPick: true },
              { ...templateModel, id: 'p-same-backup', autoPick: true },
            ],
          },
          {
            ...templateProvider,
            id: 'secondary-direct',
            name: 'Secondary Direct',
            baseUrl: 'https://secondary-direct.example/v1',
            apiKey: 'sk-secondary',
            enabled: true,
            models: [
              { ...templateModel, id: 's-cross-backup', autoPick: true },
            ],
          },
        ],
        routing: {
          ...baseModels.routing,
          worker: { provider: 'primary-gw', model: 'p-main' },
          assessor: { ...baseModels.routing.assessor, provider: 'primary-gw', model: 'p-main' },
        },
      })
      env.options.update('director', {
        ...env.options.get().director,
        model: { provider: 'primary-gw', model: 'p-main' },
        maxRetries: 0,
      })

      const triedTargets: Array<{ baseUrl: string; model: string }> = []
      const service = new DirectorService({
        host: env.fake.host,
        options: env.options,
        ledger: env.ledger,
        events: env.events,
        store: env.store,
        redact: env.redact,
        callTool: async (target, req) => {
          triedTargets.push({ baseUrl: target.baseUrl, model: req.model })
          if (req.model === 'p-main') {
            return { ok: false, status: 503, text: '', error: 'Upstream gateway TLS disconnected', latencyMs: 5, toolCalls: [] }
          }
          return { ok: true, status: 200, text: '已自动切换至跨服务商备援模型完成回复。', latencyMs: 5, toolCalls: [] }
        },
      })

      const res = await service.chat({ channel: 'web', userId: 'owner', text: '测试跨服务商优先备援' })
      expect(res.reply).toContain('跨服务商备援模型')
      expect(triedTargets).toEqual([
        { baseUrl: 'https://primary-gw.example/v1', model: 'p-main' },
        { baseUrl: 'https://secondary-direct.example/v1', model: 's-cross-backup' },
      ])
      service.close()
    })

    it('continues work on an earlier ticket: reopens ended tickets via ticket_reply, guards cleaned workspaces, reads Pi session history and forks with fromTicketId', async () => {
      const env = setup()
      const doneDir = join(env.dir, 'ws-done')
      mkdirSync(doneDir, { recursive: true })
      const cfgDir = join(env.dir, 'pi-cfg-done')
      const sessionGroup = join(cfgDir, 'sessions', '--workspace--')
      mkdirSync(sessionGroup, { recursive: true })
      writeFileSync(join(sessionGroup, '2026-11-14T21-56-18-888Z_sess-done-1.jsonl'), [
        { type: 'session', version: 3, id: 'sess-done-1', timestamp: '2026-11-14T21:56:18.888Z', cwd: '/workspace' },
        { type: 'message', id: 'u1', timestamp: '2026-11-14T21:56:20.000Z', message: { role: 'user', content: [{ type: 'text', text: '把报表导出成 CSV' }] } },
        { type: 'message', id: 'a1', timestamp: '2026-11-14T21:56:50.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'CSV 导出已完成' }] } },
      ].map(line => JSON.stringify(line)).join('\n'))

      const baseTicket = env.fake.host.ticket('t_alpha')!
      const replies: Array<{ id: string; text: string }> = []
      const forkCreates: unknown[][] = []
      const host = {
        ...env.fake.host,
        ticket: (id: string) => (id === 't_done' || id === 't_gone') ? { ...baseTicket, id, status: 'ended' as const } : env.fake.host.ticket(id),
        workspaceRoot: (id: string) => id === 't_done' ? doneDir : id === 't_gone' ? join(env.dir, 'missing-ws') : env.fake.host.workspaceRoot(id),
        piConfigDir: (id: string) => id === 't_done' ? cfgDir : undefined,
        replyTicket: (id: string, text: string) => { replies.push({ id, text }) },
        createTicket: async (...args: unknown[]) => {
          forkCreates.push(args)
          return { ticketId: 't_forked', triggerId: 'tr_forked', threadId: 'th', threadKey: 'cli:th', decision: 'accept' }
        },
      } as unknown as AdminHost

      let turn = 0
      const toolOutputs: string[] = []
      const service = new DirectorService({
        host,
        options: env.options,
        ledger: env.ledger,
        events: env.events,
        store: env.store,
        redact: env.redact,
        callTool: async (_target, req) => {
          turn += 1
          for (const m of req.messages) if (m.role === 'tool') toolOutputs.push(m.content)
          if (turn === 1) {
            return {
              ok: true, status: 200, latencyMs: 5, text: '',
              toolCalls: [
                { id: 'c1', name: 'ticket_manage', arguments: { action: 'ticket_reply', ticketId: 't_done', params_json: JSON.stringify({ text: '在原来基础上再加一个导出功能', onComplete: '验收通过后部署' }) } },
                { id: 'c2', name: 'ticket_manage', arguments: { action: 'ticket_reply', ticketId: 't_gone', params_json: JSON.stringify({ text: '继续做' }) } },
                { id: 'c3', name: 'platform_query', arguments: { action: 'ticket_session_history', params_json: JSON.stringify({ ticketId: 't_done' }) } },
                { id: 'c4', name: 'dispatch_ticket', arguments: { prompt: '基于旧结论做 PDF 版', fromTicketId: 't_done' } },
              ],
            }
          }
          return { ok: true, status: 200, latencyMs: 5, text: '已在原工单续做并分叉了新单。', toolCalls: [] }
        },
      })

      const res = await service.chat({ channel: 'web', userId: 'owner', text: '在之前那个导出任务上继续' })
      expect(res.reply).toContain('已在原工单续做')
      // 已结束但工作区仍在：原地重新打开，新要求原样交给原工单。
      expect(replies).toEqual([{ id: 't_done', text: '在原来基础上再加一个导出功能' }])
      expect(toolOutputs.join('\n')).toMatch(/"reopened":\s*true[\s\S]*onCompleteRegistered|onCompleteRegistered[\s\S]*"reopened":\s*true/)
      // 工作区已清理的已结束工单不会被原地重开，而是提示改用 fromTicketId 分叉。
      expect(toolOutputs.some(t => t.includes('工作区已被清理') && t.includes('fromTicketId'))).toBe(true)
      // 历史会话可读，且不含系统/思考内容。
      expect(toolOutputs.some(t => t.includes('把报表导出成 CSV') && t.includes('sess-done-1'))).toBe(true)
      // 分叉派单：来源工单 id 作为第 9 个参数传给 createTicket，并带上承接说明。
      expect(forkCreates).toHaveLength(1)
      expect(String(forkCreates[0]![0])).toContain('【承接工单 t_done】')
      expect(String(forkCreates[0]![0])).toContain('基于旧结论做 PDF 版')
      expect(forkCreates[0]![8]).toBe('t_done')
      service.close()
    })

    it('injects a code-level task routing advice into the system prompt and exposes platform_query(task_route)', async () => {
      const env = setup()
      const baseTicket = env.fake.host.ticket('t_alpha')!
      const doneDir = join(env.dir, 'ws-export')
      mkdirSync(doneDir, { recursive: true })
      const exportSummary = { ...env.fake.host.listTickets({ status: 'all', limit: 5, offset: 0 }).items[0]!, id: 't_export', title: '导出销售报表为 CSV', status: 'ended' as const, updatedAt: new Date().toISOString() }
      const host = {
        ...env.fake.host,
        listTickets: () => ({ total: 1, items: [exportSummary] }),
        ticket: (id: string) => id === 't_export'
          ? { ...baseTicket, ...exportSummary, prompt: { text: '把销售报表按月份导出成 CSV 文件', at: 't' }, workspace: { path: doneDir, exists: true, fileCount: 3 } }
          : env.fake.host.ticket(id),
      } as unknown as AdminHost

      const systems: string[] = []
      const toolOutputs: string[] = []
      let turn = 0
      const service = new DirectorService({
        host,
        options: env.options,
        ledger: env.ledger,
        events: env.events,
        store: env.store,
        redact: env.redact,
        callTool: async (_target, req) => {
          turn += 1
          systems.push(req.system)
          for (const m of req.messages) if (m.role === 'tool') toolOutputs.push(m.content)
          if (turn === 1) {
            return {
              ok: true, status: 200, latencyMs: 5, text: '',
              toolCalls: [{ id: 'r1', name: 'platform_query', arguments: { action: 'task_route', params_json: JSON.stringify({ text: '在导出销售报表的基础上再加一个 PDF 版本' }) } }],
            }
          }
          return { ok: true, status: 200, latencyMs: 5, text: '好的。', toolCalls: [] }
        },
      })

      await service.chat({ channel: 'web', userId: 'owner', text: '在之前导出销售报表的任务基础上再加一个 PDF 版本' })
      // 系统提示词里带着本轮的路由预分析：点名相关旧工单并建议原地续做。
      expect(systems[0]).toContain('任务路由预分析')
      expect(systems[0]).toContain('t_export')
      expect(systems[0]).toContain('原地续做')
      // 显式查询工具返回同样的结构化建议。
      expect(toolOutputs.join('\n')).toMatch(/action\\*"\s*:\s*\\*"continue[\s\S]*t_export|t_export[\s\S]*action\\*"\s*:\s*\\*"continue/)
      service.close()
    })

    it('treats Upstream response aborted as retryable and caps exponential backoff at 15s base', () => {
      expect(isRetryableNetworkError(new Error('Upstream response aborted'))).toBe(true)
      expect(isRetryableNetworkError(new Error('Client network socket disconnected before secure TLS connection was established'))).toBe(true)
      const ms = retryBackoffMs(10, 1000)
      expect(ms).toBeGreaterThanOrEqual(Math.round(15_000 * 0.85))
      expect(ms).toBeLessThanOrEqual(Math.round(15_000 * 1.15))
    })

    it('computeDirectorContextBudget auto-caps 1M models to 200k safe window by default and honors explicit manual caps up to 95% ceiling', () => {
      const budget1M = computeDirectorContextBudget(
        { contextWindow: 1_000_000, maxTokens: 131_072 },
        { contextWindowPercent: 80, maxContextTokens: 0, maxOutputTokens: 0 },
      )
      expect(budget1M.modelContextWindow).toBe(1_000_000)
      expect(budget1M.contextWindowPercent).toBe(80)
      // 自动模式在 1M 声明窗口下默认软封顶至 200K，防止长对话撞击中转网关截断线并保持高注意力
      expect(budget1M.effectiveContextTokens).toBe(200_000)
      expect(budget1M.effectiveOutputTokens).toBe(104_857)
      expect(budget1M.maxHistoryMessages).toBe(120)
      expect(budget1M.toolOutputLiveChars).toBe(40_000)
      expect(budget1M.toolOutputHistoryChars).toBe(4_000)
      expect(budget1M.compactTriggerTokens).toBe(130_000)
      expect(budget1M.compactKeepTokens).toBe(50_000)
      expect(budget1M.summaryMaxChars).toBe(4_000)
      expect(budget1M.summaryMaxTokens).toBe(2_000)

      const budget64k = computeDirectorContextBudget(
        { contextWindow: 64_000, maxTokens: 4_096 },
        { contextWindowPercent: 80, maxContextTokens: 0, maxOutputTokens: 0 },
      )
      expect(budget64k.effectiveContextTokens).toBe(51_200)
      expect(budget64k.effectiveOutputTokens).toBe(3_276)

      // 手动超配会被限制到模型窗口的 95%，且输出受剩余余量（headroom = 50_000）保护
      const capped = computeDirectorContextBudget(
        { contextWindow: 1_000_000, maxTokens: 131_072 },
        { contextWindowPercent: 80, maxContextTokens: 999_999, maxOutputTokens: 100_000 },
      )
      expect(capped.effectiveContextTokens).toBe(950_000)
      expect(capped.effectiveOutputTokens).toBe(50_000)
      expect(estimateTextTokens('你好ab')).toBe(3)
    })

    it('buildConversationWindow trims by token budget without splitting assistant(toolCalls) and tool pairs, and ages old tool outputs', () => {
      const base = { sessionId: 's_tok', archived: false, createdAt: '2026-11-24T00:00:00.000Z' }
      const messages = [
        { ...base, id: 1, role: 'user' as const, content: `早期问题_${'早'.repeat(3_500)}` },
        { ...base, id: 2, role: 'assistant' as const, content: '', toolCalls: [{ id: 'old_tc', name: 'platform_query', arguments: {} }] },
        { ...base, id: 3, role: 'tool' as const, toolCallId: 'old_tc', toolName: 'platform_query', content: '甲'.repeat(15_000) },
        { ...base, id: 4, role: 'user' as const, content: '最近问题1' },
        { ...base, id: 5, role: 'assistant' as const, content: '', toolCalls: [{ id: 'new_tc', name: 'platform_query', arguments: {} }] },
        { ...base, id: 6, role: 'tool' as const, toolCallId: 'new_tc', toolName: 'platform_query', content: '乙'.repeat(6_000) },
        { ...base, id: 7, role: 'user' as const, content: '最新追问' },
      ]

      // 预算足够容纳 最近问题1 + new_tc/tool(不超 10_000 截断) + 最新追问，但放不下早期组（且不会把 old_tc 拆散成孤儿）
      const win = buildConversationWindow(messages, { maxItems: 50, maxTokens: 8_000, maxToolOutputChars: 10_000 })
      expect(win[0]?.role).toBe('user')
      expect(win[0]?.content).toBe('最近问题1')
      expect(win.map(m => m.role)).toEqual(['user', 'assistant', 'tool', 'user'])
      const toolMsg = win[2]!
      expect(toolMsg.role === 'tool' ? toolMsg.content.length : 0).toBe(6_000)

      // 预算充足时：早期轮次（超过最近 2 轮）的超大工具输出会被按近因衰减至 <= 1600 字，而最近轮次保持完整
      const wideWin = buildConversationWindow(messages, { maxItems: 50, maxTokens: 50_000, maxToolOutputChars: 10_000 })
      const oldTool = wideWin.find(m => m.role === 'tool' && m.toolCallId === 'old_tc')
      const newTool = wideWin.find(m => m.role === 'tool' && m.toolCallId === 'new_tc')
      expect(oldTool?.content.length).toBeLessThanOrEqual(1_600)
      expect(oldTool?.content).toContain('历史工具输出已省略')
      expect(newTool?.content.length).toBe(6_000)
    })

    it('forwards dynamic effectiveOutputTokens and expanded tool output cap to callTool and /api/director/status', async () => {
      const env = setup()
      const wsBigDir = join(env.dir, 'workspaces', 't_alpha', 'output')
      const bigText = `${`${'大数据块0123456789'.repeat(24)}\n`.repeat(100)}` // ~33,700 字（100 行，超过旧 12,000 字截断但未触及行上限）
      writeFileSync(join(wsBigDir, 'big.log'), bigText)

      const baseModels = env.options.get().models
      const p0 = baseModels.providers[0]!
      const m0 = p0.models[0]!
      env.options.update('models', {
        ...baseModels,
        providers: [{
          ...p0,
          id: 'gw1m',
          enabled: true,
          models: [{ ...m0, id: 'm1m', contextWindow: 1_000_000, maxTokens: 131_072, autoPick: true }],
        }],
        routing: {
          ...baseModels.routing,
          worker: { provider: 'gw1m', model: 'm1m' },
          assessor: { ...baseModels.routing.assessor, provider: 'gw1m', model: 'm1m' },
        },
      })
      env.options.update('director', {
        ...env.options.get().director,
        model: { provider: 'gw1m', model: 'm1m' },
        contextWindowPercent: 80,
        maxContextTokens: 0,
        maxOutputTokens: 0,
      })

      const seenMaxTokens: number[] = []
      const seenToolOutputs: string[] = []
      let turn = 0
      const service = new DirectorService({
        host: env.fake.host,
        options: env.options,
        ledger: env.ledger,
        events: env.events,
        store: env.store,
        redact: env.redact,
        callTool: async (_target, req) => {
          turn += 1
          seenMaxTokens.push(req.maxTokens)
          for (const m of req.messages) {
            if (m.role === 'tool') seenToolOutputs.push(m.content)
          }
          if (turn === 1) {
            return {
              ok: true,
              status: 200,
              latencyMs: 5,
              text: '',
              toolCalls: [
                {
                  id: 'read_big',
                  name: 'platform_query',
                  arguments: { action: 'ticket_read_file', params_json: JSON.stringify({ ticketId: 't_alpha', path: 'output/big.log', maxLines: 2000 }) },
                },
              ],
            }
          }
          return { ok: true, status: 200, latencyMs: 5, text: '已完整读取大日志。', toolCalls: [] }
        },
      })

      const res = await service.chat({ channel: 'web', userId: 'owner', text: '读取 t_alpha/output/big.log 全文' })
      expect(res.reply).toContain('已完整读取大日志')
      expect(seenMaxTokens).toEqual([104_857, 104_857])
      expect(seenToolOutputs[0]?.length).toBeGreaterThan(30_000)
      expect(seenToolOutputs[0]).not.toContain('内容超过 12000 字上限已截断')

      const st = service.status()
      expect(st.modelContextWindow).toBe(1_000_000)
      expect(st.contextWindowPercent).toBe(80)
      expect(st.effectiveContextTokens).toBe(200_000)
      expect(st.effectiveOutputTokens).toBe(104_857)
      service.close()
    })

    it('retries HTTP 200 disguised upstream errors in callToolModel SSE stream and returns 502 once retries exhaust', async () => {
      const sseReply = (text: string) => [
        `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } })}\n\n`,
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":24}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ].join('')

      let calls = 0
      const recoverFetch: typeof fetch = async () => {
        calls += 1
        const body = calls === 1
          ? sseReply('⚠ failed to construct executor: plan model not specified; you must specify a valid model')
          : sseReply('正常回复')
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      const recovered = await callToolModel(
        { api: 'anthropic-messages', baseUrl: 'https://api.example.com', apiKey: 'sk-test' },
        { model: 'gemini-4-neon', system: 'sys', messages: [{ role: 'user', content: 'hi' }], tools: [], maxTokens: 512 },
        { timeoutMs: 5000, stream: true, maxRetries: 1, retryDelayMs: 5, fetch: recoverFetch },
      )
      expect(calls).toBe(2)
      expect(recovered.ok).toBe(true)
      expect(recovered.text).toBe('正常回复')

      const failFetch: typeof fetch = async () => new Response(
        sseReply('⚠ failed to construct executor: plan model not specified; you must specify a valid model'),
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      )
      const exhausted = await callToolModel(
        { api: 'anthropic-messages', baseUrl: 'https://api.example.com', apiKey: 'sk-test' },
        { model: 'gemini-4-neon', system: 'sys', messages: [{ role: 'user', content: 'hi' }], tools: [], maxTokens: 512 },
        { timeoutMs: 5000, stream: true, maxRetries: 0, retryDelayMs: 5, fetch: failFetch },
      )
      expect(exhausted.ok).toBe(false)
      expect(exhausted.status).toBe(502)
      expect(exhausted.text).toBe('')
      expect(exhausted.error).toContain('伪装报错')
      expect(exhausted.error).toContain('failed to construct executor')
    })

    it('computeDirectorContextBudget respects maxPromptKb ceiling and applies safe auto caps when unlimited', () => {
      const unlimited = computeDirectorContextBudget(
        { contextWindow: 1_048_576, maxTokens: 65_536 },
        { contextWindowPercent: 80, maxContextTokens: 0, maxOutputTokens: 0 },
      )
      expect(unlimited.maxPromptBytes).toBe(0)
      expect(unlimited.toolOutputLiveChars).toBe(40_000)
      expect(unlimited.toolOutputHistoryChars).toBe(4_000)

      const limited = computeDirectorContextBudget(
        { contextWindow: 1_048_576, maxTokens: 65_536, maxPromptKb: 160 },
        { contextWindowPercent: 80, maxContextTokens: 0, maxOutputTokens: 0 },
      )
      expect(limited.maxPromptBytes).toBe(163_840)
      expect(limited.toolOutputLiveChars).toBe(40_000)
      expect(limited.toolOutputHistoryChars).toBe(4_000)

      const tight = computeDirectorContextBudget(
        { contextWindow: 1_048_576, maxTokens: 65_536, maxPromptKb: 80 },
        { contextWindowPercent: 80, maxContextTokens: 0, maxOutputTokens: 0 },
      )
      expect(tight.maxPromptBytes).toBe(81_920)
      expect(tight.toolOutputLiveChars).toBe(20_480)
      expect(tight.toolOutputHistoryChars).toBe(3_276)
    })

    it('buildConversationWindow trims oldest groups by UTF-8 maxBytes and strips disguised upstream error replies', () => {
      const base = { sessionId: 's_bytes', archived: false, createdAt: '2026-11-24T00:00:00.000Z' }
      const messages = [
        { ...base, id: 1, role: 'user' as const, content: `最早中文问题_${'甲'.repeat(3000)}` }, // > 9KB UTF-8
        { ...base, id: 2, role: 'assistant' as const, content: '最早回答' },
        { ...base, id: 3, role: 'user' as const, content: '你再次联网确认一下' },
        { ...base, id: 4, role: 'assistant' as const, content: '', toolCalls: [{ id: 'tc_web', name: 'platform_query', arguments: {} }] },
        { ...base, id: 5, role: 'tool' as const, toolCallId: 'tc_web', toolName: 'platform_query', content: '搜索结果' },
        { ...base, id: 6, role: 'assistant' as const, content: '⚠ failed to construct executor: plan model not specified; you must specify a valid model' },
        { ...base, id: 7, role: 'user' as const, content: '小说任务进行得如何了？' },
      ]

      const win = buildConversationWindow(messages, { maxItems: 50, maxBytes: 4_000 })
      expect(win[0]?.role).toBe('user')
      expect(win[0]?.content).toBe('你再次联网确认一下')
      expect(win[win.length - 1]?.content).toBe('小说任务进行得如何了？')
      // 配对工具未被拆散，历史伪装报错助手回复被自动过滤
      expect(win.some(m => m.role === 'tool' && m.toolCallId === 'tc_web')).toBe(true)
      expect(win.some(m => m.content.includes('failed to construct executor'))).toBe(false)
    })

    it('trimConversationToBudget drops oldest turns cleanly and shrinks earlier tool outputs when a single turn still exceeds budget', () => {
      const multiTurn = [
        { role: 'user' as const, content: `旧提问_${'一'.repeat(2000)}` },
        { role: 'assistant' as const, content: '旧回答' },
        { role: 'user' as const, content: '最新提问：小说第4弧进度如何？' },
        { role: 'assistant' as const, content: '', toolCalls: [{ id: 'tc1', name: 'platform_query', arguments: {} }] },
        { role: 'tool' as const, toolCallId: 'tc1', name: 'platform_query', content: '第一份正常工具结果' },
      ]
      const trimmedTurns = trimConversationToBudget(multiTurn, 2_000)
      expect(trimmedTurns[0]).toEqual({ role: 'user', content: '最新提问：小说第4弧进度如何？' })
      expect(trimmedTurns).toHaveLength(3)

      const singleTurnHeavyTools = [
        { role: 'user' as const, content: '查看两份超大报告' },
        { role: 'assistant' as const, content: '', toolCalls: [{ id: 'tc_old', name: 'platform_query', arguments: {} }] },
        { role: 'tool' as const, toolCallId: 'tc_old', name: 'platform_query', content: '旧数据_'.repeat(3000) },
        { role: 'assistant' as const, content: '', toolCalls: [{ id: 'tc_new', name: 'platform_query', arguments: {} }] },
        { role: 'tool' as const, toolCallId: 'tc_new', name: 'platform_query', content: '最新关键结果_KEEP' },
      ]
      const trimmedSingle = trimConversationToBudget(singleTurnHeavyTools, 4_000)
      expect(trimmedSingle[0]?.content).toBe('查看两份超大报告')
      const oldTool = trimmedSingle.find(m => m.role === 'tool' && m.toolCallId === 'tc_old')
      const newTool = trimmedSingle.find(m => m.role === 'tool' && m.toolCallId === 'tc_new')
      expect(oldTool?.role === 'tool' ? oldTool.content : '').toContain('已按请求体字节上限压缩旧工具输出')
      expect(newTool?.role === 'tool' ? newTool.content : '').toBe('最新关键结果_KEEP')
    })

    it('enforces provider maxPromptKb across multi-step calls and auto-shrinks window when upstream reports tail truncation', async () => {
      const env = setup()
      const baseModels = env.options.get().models
      const p0 = baseModels.providers[0]!
      const m0 = p0.models[0]!
      env.options.update('models', {
        ...baseModels,
        providers: [{
          ...p0,
          id: 'gwcap',
          enabled: true,
          maxPromptKb: 80,
          models: [{ ...m0, id: 'm1m', contextWindow: 1_048_576, maxTokens: 65_536, autoPick: true }],
        }],
        routing: {
          ...baseModels.routing,
          worker: { provider: 'gwcap', model: 'm1m' },
          assessor: { ...baseModels.routing.assessor, provider: 'gwcap', model: 'm1m' },
        },
      })
      env.options.update('director', {
        ...env.options.get().director,
        model: { provider: 'gwcap', model: 'm1m' },
      })

      // 预先写入超过 80KB 的旧历史消息（模拟网关未触发 token 压缩但已超字节上限的场景）
      const sess = env.store.getOrCreateSession('web', 'owner_cap')
      for (let i = 0; i < 6; i += 1) {
        env.store.addMessage({ sessionId: sess.id, role: 'user', content: `历史提问${i}_${'旧'.repeat(7_000)}` }) // ~21KB/条
        env.store.addMessage({ sessionId: sess.id, role: 'assistant', content: `历史回答${i}` })
      }

      const seenRequests: { msgs: ToolModelRequest['messages']; bytes: number }[] = []
      let stepCall = 0
      const service = new DirectorService({
        host: env.fake.host,
        options: env.options,
        ledger: env.ledger,
        events: env.events,
        store: env.store,
        redact: env.redact,
        callTool: async (_target, req) => {
          stepCall += 1
          const bytes = req.messages.reduce((s, m) => s + utf8Bytes(m.content), 0)
          seenRequests.push({ msgs: req.messages, bytes })
          if (stepCall === 1) {
            return {
              ok: true,
              status: 200,
              latencyMs: 5,
              text: '',
              toolCalls: [{ id: 'tc_big_step', name: 'platform_query', arguments: { action: 'overview' } }],
            }
          }
          return { ok: true, status: 200, latencyMs: 5, text: '小说第4弧正在正常运行。', toolCalls: [] }
        },
      })

      const st = service.status()
      expect(st.maxPromptKb).toBe(80)

      const res = await service.chat({ channel: 'web', userId: 'owner_cap', text: '小说进行得怎么样了？' })
      expect(res.reply).toBe('小说第4弧正在正常运行。')
      expect(seenRequests).toHaveLength(2)
      for (const req of seenRequests) {
        // 80KB 上限扣除系统提示词 (~15KB) 后，消息总字节应严格受控且保留最新用户提问
        expect(req.bytes).toBeLessThan(80 * 1024)
        expect(req.msgs.some(m => m.content === '小说进行得怎么样了？')).toBe(true)
      }
      service.close()

      // 验证未配置 maxPromptKb 时，上游若返回「末尾被截断」提示能自动缩窗重发并成功恢复
      const env2 = setup()
      const m2Base = env2.options.get().models
      env2.options.update('director', { ...env2.options.get().director, model: null })
      const sess2 = env2.store.getOrCreateSession('web', 'owner_heal')
      for (let i = 0; i < 6; i += 1) {
        env2.store.addMessage({ sessionId: sess2.id, role: 'user', content: `旧消息${i}_${'文'.repeat(6_000)}` }) // ~18KB/条，总计 >108KB
        env2.store.addMessage({ sessionId: sess2.id, role: 'assistant', content: `旧回复${i}` })
      }
      const attemptBytes: number[] = []
      let attempts = 0
      const healService = new DirectorService({
        host: env2.fake.host,
        options: env2.options,
        ledger: env2.ledger,
        events: env2.events,
        store: env2.store,
        redact: env2.redact,
        callTool: async (_target, req) => {
          attempts += 1
          const bytes = req.messages.reduce((s, m) => s + utf8Bytes(m.content), 0)
          attemptBytes.push(bytes)
          if (attempts === 1) {
            return {
              ok: true,
              status: 200,
              latencyMs: 5,
              text: '上下文末尾被截断了 20,583 字节，未能看到你最后提出的具体问题。',
              toolCalls: [],
            }
          }
          return { ok: true, status: 200, latencyMs: 5, text: '已缩窗恢复并回答你的最新问题。', toolCalls: [] }
        },
      })
      const healed = await healService.chat({ channel: 'web', userId: 'owner_heal', text: '现在小说进行得怎么样了？' })
      expect(attempts).toBe(2)
      expect(attemptBytes[1]!).toBeLessThan(attemptBytes[0]!)
      expect(healed.reply).toBe('已缩窗恢复并回答你的最新问题。')
      const truncEvents = env2.events.list({ limit: 50 }).filter(e => e.kind === 'director.upstream_truncation_detected')
      expect(truncEvents.length).toBeGreaterThanOrEqual(1)
      expect(m2Base.providers.length).toBeGreaterThan(0)
      healService.close()
    })
  })

  it('computes live context usage in getSessionDetail and /状态 and handles QQ inbound & interaction buttons', async () => {
    const env = setup()
    const baseModels = env.options.get().models
    const p0 = baseModels.providers[0]!
    const m0 = p0.models[0]!
    env.options.update('models', {
      ...baseModels,
      providers: [{ ...p0, id: 'gw1m', enabled: true, models: [{ ...m0, id: 'm1m', contextWindow: 1_000_000, maxTokens: 65_536, autoPick: true }] }],
      routing: { ...baseModels.routing, worker: { provider: 'gw1m', model: 'm1m' }, assessor: { ...baseModels.routing.assessor, provider: 'gw1m', model: 'm1m' } },
    })
    env.options.update('director', { ...env.options.get().director, model: { provider: 'gw1m', model: 'm1m' }, debounceMs: 0, notifyScope: 'all' })
    env.options.updateQq({ enabled: true, mode: 'ws', appId: '1020', appSecret: 'sec_qq_1', allowedUsers: ['qq_u1'], interactiveButtons: true })

    const qqSent: { to: string; chatType?: 'c2c' | 'group'; text: string; replyTo?: string; keyboard?: unknown }[] = []
    const director = new DirectorService({
      host: env.fake.host,
      options: env.options,
      ledger: env.ledger,
      events: env.events,
      store: env.store,
      redact: env.redact,
      sendQq: async input => { qqSent.push(input) },
      qqAllowCheck: id => id === 'qq_u1',
      callTool: async () => ({
        ok: true,
        status: 200,
        latencyMs: 5,
        text: '## 调度建议\n**当前完成**两项检查。\n请回复「继续执行」或「先暂停」。',
        usage: { prompt_tokens: 12345, completion_tokens: 88, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 12345 },
        toolCalls: [],
      }),
    })
    const bridge = new DirectorBridge({
      director,
      options: env.options,
      host: env.fake.host,
      events: env.events,
      sendWechat: async () => {},
      sendQq: async input => { qqSent.push(input) },
      qqRecipients: () => ['qq_u1'],
    })

    // 1. QQ 入站触发，校验排版清洗 + 多选一可点击按钮提取
    director.handleQqInbound({ from: 'qq_u1', chatId: 'qq_u1', messageId: 'm_qq_1', text: '帮我看下调度' })
    await director.drain()
    expect(qqSent.length).toBeGreaterThanOrEqual(1)
    expect(qqSent[0]?.text).toContain('【调度建议】')
    expect(qqSent[0]?.text).not.toContain('**')
    expect(qqSent[0]?.replyTo).toBe('m_qq_1')
    expect(qqSent[0]?.keyboard).toBeDefined()

    // 2. 验证 getSessionDetail().contextUsage 与 /状态 输出包含当前上下文消耗与实测 lastPromptTokens
    const sessions = director.listSessions('qq')
    expect(sessions).toHaveLength(1)
    const detail = director.getSessionDetail(sessions[0]!.id)!
    expect(detail.contextUsage).toBeDefined()
    expect(detail.contextUsage!.effectiveContextTokens).toBe(200_000)
    expect(detail.contextUsage!.lastPromptTokens).toBe(12345)
    expect(detail.contextUsage!.usedTokens).toBeGreaterThan(0)
    expect(detail.contextUsage!.activeMessageCount).toBeGreaterThanOrEqual(2)

    const statusRes = await director.chat({ channel: 'qq', userId: 'qq_u1', text: '/状态' })
    expect(statusRes.reply).toContain('当前上下文')
    expect(statusRes.reply).toContain('200k')

    // 3. 点击 QQ 按钮交互（choice 按钮）直接触发下一轮对话；非白名单拒绝
    const denied = await director.handleQqInteraction({
      interactionId: 'int_bad',
      operatorId: 'stranger',
      chatId: 'qq_u1',
      chatType: 'c2c',
      rawTag: 'ch:继续执行',
      action: { kind: 'choice', text: '继续执行' },
    })
    expect(denied.code).toBe(4)

    const countBeforeClick = qqSent.length
    const accepted = await director.handleQqInteraction({
      interactionId: 'int_ok',
      operatorId: 'qq_u1',
      chatId: 'qq_u1',
      chatType: 'c2c',
      messageId: 'm_btn_1',
      rawTag: 'ch:继续执行',
      action: { kind: 'choice', text: '继续执行' },
    })
    expect(accepted.code).toBe(0)
    await director.drain()
    expect(qqSent.length).toBe(countBeforeClick + 1)
    expect(qqSent[countBeforeClick]?.replyTo).toBeUndefined()
    expect(qqSent[countBeforeClick]?.chatType).toBe('c2c')
    expect(director.listSessions('qq')).toHaveLength(1)
    expect(director.listSessions('qq')[0]!.messageCount).toBeGreaterThanOrEqual(4)

    // 发送连续失败后再恢复：验证【离线期间补报】不会递归嵌套
    let failSend = true
    const nestedSessDirector = new DirectorService({
      host: env.fake.host,
      options: env.options,
      ledger: env.ledger,
      events: env.events,
      store: env.store,
      redact: env.redact,
      sendQq: async input => {
        if (failSend) throw new Error('simulated qq error')
        qqSent.push(input)
      },
      callTool: async () => ({ ok: true, status: 200, latencyMs: 5, text: '已收到。', toolCalls: [] }),
    })
    nestedSessDirector.handleQqInbound({ from: 'qq_retry', chatId: 'qq_retry', messageId: 'mr_1', text: '第一次' })
    await nestedSessDirector.drain()
    nestedSessDirector.handleQqInbound({ from: 'qq_retry', chatId: 'qq_retry', messageId: 'mr_2', text: '第二次' })
    await nestedSessDirector.drain()
    failSend = false
    const idxAfterFail = qqSent.length
    nestedSessDirector.handleQqInbound({ from: 'qq_retry', chatId: 'qq_retry', messageId: 'mr_3', text: '第三次' })
    await nestedSessDirector.drain()
    const recoveredReply = qqSent[idxAfterFail]?.text ?? ''
    expect((recoveredReply.match(/离线期间补报/g) ?? []).length).toBe(1)
    nestedSessDirector.close()

    director.close()
  })

  it('preserves qq channel in scheduler, deduplicates recurring schedules, and compacts schedules_list', async () => {
    const db = new DatabaseSync(':memory:')
    dbs.push(db)
    const events = new EventLog(db)
    const ranChannels: string[] = []
    const scheduler = new SchedulerService({
      store: new SchedulerStore(db),
      events,
      isPaused: () => false,
      runDirectorPrompt: async input => {
        ranChannels.push(input.channel)
        return { reply: '巡检完成', sessionId: 'ds_qq_test' }
      },
      dispatchTicket: async () => ({ triggerId: 'tr_dummy', ticketId: 't_dummy' }),
    })
    const plugin = createSchedulerPlugin(scheduler)
    const longPrompt = '逐项巡检小说设定与正文质量：'.repeat(30)
    const ctx = { channel: 'qq' as const, userId: 'OPENID_1', sessionId: 'ds_qq_test' }

    const c1 = plugin.directorActions!.schedule_create!({
      name: '每小时小说巡检',
      triggerKind: 'interval',
      intervalSec: 3600,
      actionKind: 'director_prompt',
      prompt: longPrompt,
    }, ctx) as { ok: boolean; item: { id: string; actionConfig: { channel?: string } }; deduplicated?: boolean }
    expect(c1.ok).toBe(true)
    expect(c1.item.actionConfig.channel).toBe('qq')
    expect(c1.deduplicated).toBeUndefined()

    // 再次以同名周期任务创建应就地去重复用，不产生双份定时任务
    const c2 = plugin.directorActions!.schedule_create!({
      name: '每小时小说巡检',
      triggerKind: 'interval',
      intervalSec: 1800,
      actionKind: 'director_prompt',
      prompt: `${longPrompt}（更新版）`,
    }, ctx) as { ok: boolean; item: { id: string; intervalSec: number | null }; deduplicated?: boolean }
    expect(c2.deduplicated).toBe(true)
    expect(c2.item.id).toBe(c1.item.id)
    expect(c2.item.intervalSec).toBe(1800)

    const listed = plugin.directorQueries!.schedules_list!({}, ctx) as {
      items: Array<{ actionConfig: { prompt?: string; promptLength?: number } }>
      total: number
    }
    expect(listed.total).toBe(1)
    expect(listed.items[0]?.actionConfig.prompt?.length).toBeLessThan(260)
    expect(listed.items[0]?.actionConfig.promptLength).toBeGreaterThan(300)

    const run = await scheduler.runNow(c1.item.id)
    expect(run.status).toBe('ok')
    expect(ranChannels).toEqual(['qq'])
  })

  it('paginates and slims getSessionDetail tool payloads, and emits text_delta streaming events', async () => {
    // 1. 验证 callToolModel 在 OpenAI / Anthropic SSE 流式模式下触发 onTextDelta
    const openaiDeltas: string[] = []
    const openaiSse = [
      'data: {"choices":[{"delta":{"content":"你好，"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"世界！"}}]}\n\n',
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
      'data: [DONE]\n\n',
    ].join('')
    const oaiRes = await callToolModel(
      { api: 'openai-completions', baseUrl: 'https://api.example.com/v1', apiKey: 'sk-oai' },
      { model: 'm1', system: 'sys', messages: [{ role: 'user', content: 'hi' }], tools: [], maxTokens: 256 },
      {
        timeoutMs: 5000,
        stream: true,
        fetch: async () => new Response(openaiSse, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
        onTextDelta: d => openaiDeltas.push(d),
      },
    )
    expect(oaiRes.ok).toBe(true)
    expect(oaiRes.text).toBe('你好，世界！')
    expect(openaiDeltas).toEqual(['你好，', '世界！'])

    const antDeltas: string[] = []
    const antSse = [
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"第一段"}} \n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"第二段"}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join('')
    const antRes = await callToolModel(
      { api: 'anthropic-messages', baseUrl: 'https://api.anthropic.com', apiKey: 'sk-ant' },
      { model: 'claude', system: 'sys', messages: [{ role: 'user', content: 'hi' }], tools: [], maxTokens: 256 },
      {
        timeoutMs: 5000,
        stream: true,
        fetch: async () => new Response(antSse, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
        onTextDelta: d => antDeltas.push(d),
      },
    )
    expect(antRes.ok).toBe(true)
    expect(antRes.text).toBe('第一段第二段')
    expect(antDeltas).toEqual(['第一段', '第二段'])

    // 2. 验证 getSessionDetail(limit) 分页与默认 tool 正文裁剪
    const env = setup()
    const sess = env.store.getOrCreateSession('web', 'perf_user')
    const hugeTool = 'A'.repeat(4500)
    for (let i = 0; i < 8; i += 1) {
      env.store.addMessage({ sessionId: sess.id, role: 'user', content: `用户消息 ${i}` })
      env.store.addMessage({
        sessionId: sess.id,
        role: 'assistant',
        content: '',
        toolCalls: [{ id: `tc_${i}`, name: 'platform_query', arguments: { action: 'host' } }],
      })
      env.store.addMessage({ sessionId: sess.id, role: 'tool', toolCallId: `tc_${i}`, toolName: 'platform_query', content: hugeTool })
      env.store.addMessage({ sessionId: sess.id, role: 'assistant', content: `助手回复 ${i}` })
    }

    const events: { type: string; step?: number; delta?: string }[] = []
    const director = new DirectorService({
      host: env.fake.host,
      options: env.options,
      ledger: env.ledger,
      events: env.events,
      store: env.store,
      redact: env.redact,
      callTool: async (_target, _req, opts) => {
        opts.onTextDelta?.('正在')
        opts.onTextDelta?.('流式')
        opts.onTextDelta?.('输出')
        return { ok: true, status: 200, latencyMs: 5, text: '正在流式输出', toolCalls: [] }
      },
    })

    const slim = director.getSessionDetail(sess.id, { limit: 10 })
    expect(slim).toBeDefined()
    expect(slim!.messages).toHaveLength(10)
    expect(slim!.hasMore).toBe(true)
    const slimTools = slim!.messages.filter(m => m.role === 'tool')
    expect(slimTools.length).toBeGreaterThan(0)
    for (const tm of slimTools) {
      expect(tm.content.length).toBeLessThan(1800)
      expect(tm.content).toContain('已省略')
    }

    const full = director.getSessionDetail(sess.id, { limit: 10, fullTools: true })
    const fullTools = full!.messages.filter(m => m.role === 'tool')
    expect(fullTools[0]!.content.length).toBe(4500)

    const chatOut = await director.chat({
      channel: 'web',
      userId: 'stream_user',
      text: '验证实时流式输出',
      onProgress: ev => {
        if (ev.type === 'text_delta') events.push({ type: ev.type, step: ev.step, delta: ev.delta })
        else events.push({ type: ev.type })
      },
    })
    expect(chatOut.reply).toBe('正在流式输出')
    expect(events.filter(e => e.type === 'text_delta')).toEqual([
      { type: 'text_delta', step: 1, delta: '正在' },
      { type: 'text_delta', step: 1, delta: '流式' },
      { type: 'text_delta', step: 1, delta: '输出' },
    ])
    director.close()
  })

  it('reports accurate execution output/failure for approved high-risk commands, prevents duplicate execution, syncs web approval to QQ, attaches referenced pending buttons, and sends QQ working ack on slow turns', async () => {
    const env = setup()
    env.options.update('director', { ...env.options.get().director, debounceMs: 0, autoHeal: false })
    env.options.update('qq', {
      enabled: true,
      mode: 'ws',
      appId: '1020001',
      appSecret: 'QQ_SEC',
      sandbox: false,
      allowedUsers: ['qq_u2'],
      interactiveButtons: true,
      markdownTemplateId: '',
      keyboardTemplateId: '',
    })

    const qqSent: { to: string; text: string; replyTo?: string; keyboard?: unknown }[] = []
    let execCount = 0
    let nextExecResult = { code: 1, out: 'patch: hunk #1 FAILED at 42\nerror: file mismatch', timedOut: false }
    let callIdx = 0

    const hostOps = {
      exec: async (_cmd: string) => {
        execCount += 1
        await new Promise(r => setTimeout(r, 25))
        return nextExecResult
      },
      serviceControl: async () => ({ ok: true, out: 'restarted' }),
      serviceStatus: async () => ({ code: 0, out: 'active (running)' }),
      podmanAction: async () => ({ code: 0, out: '' }),
      inspect: async () => ({}),
      logs: async () => ({ code: 0, out: '' }),
      files: async () => [],
      readFile: async () => ({ ok: true, text: '', totalLines: 0, truncated: false }),
      podmanPs: async () => ({ code: 0, out: '' }),
      podmanImages: async () => ({ code: 0, out: '' }),
      podmanLogs: async () => ({ code: 0, out: '' }),
    } as any

    const director = new DirectorService({
      host: env.fake.host,
      options: env.options,
      ledger: env.ledger,
      events: env.events,
      store: env.store,
      redact: env.redact,
      hostOps,
      qqWorkingAckMs: 40,
      sendQq: async input => { qqSent.push(input) },
      callTool: async () => {
        callIdx += 1
        if (callIdx === 1) {
          // 模拟长耗时思考，触发 QQ 兜底回执
          await new Promise(r => setTimeout(r, 90))
          return { ok: true, status: 200, latencyMs: 90, text: '排查完成，未见异常。', toolCalls: [] }
        }
        return { ok: true, status: 200, latencyMs: 5, text: '提醒：待确认高危命令仍在排队，请批准 #ACTREF1。', toolCalls: [] }
      },
    })

    // 1. 长耗时 QQ 对话自动发送受理回执，随后发送正式回复
    director.handleQqInbound({ from: 'qq_u2', chatId: 'qq_u2', messageId: 'm_slow_1', text: '帮我查下日志' })
    await director.drain()
    expect(qqSent.some(m => m.text.includes('正在查询与整理回复'))).toBe(true)
    expect(qqSent.some(m => m.text.includes('排查完成'))).toBe(true)

    const qqSession = env.store.getOrCreateSession('qq', 'qq_u2')

    // 2. 高危 host_exec 退出码非 0 时，decidePendingAction 必须返回 ok:false 并附带真实退出码与错误输出
    const failAct = env.store.createPendingAction({
      sessionId: qqSession.id,
      toolName: 'host_exec',
      args: { command: 'patch -p1 < fix.diff' },
      summary: '在宿主机执行补丁命令',
    })
    const [r1, r2] = await Promise.all([
      director.decidePendingAction(failAct.id, 'approve', { source: 'web', notifyChannel: true }),
      director.decidePendingAction(failAct.id, 'approve', { source: 'web', notifyChannel: true }),
    ])
    // 并发双击仅执行一次
    expect(execCount).toBe(1)
    expect(r1.ok).toBe(false)
    expect(r1.message).toContain('执行失败')
    expect(r1.message).toContain('退出码：1')
    expect(r1.message).toContain('hunk #1 FAILED')
    expect(r2.ok).toBe(false)
    expect(r2.message).toMatch(/正在执行中|已批准执行过/)

    // 3. 控制台批准成功时返回准确输出、写入会话历史并异步回传 QQ
    nextExecResult = { code: 0, out: 'Removed /etc/systemd/user/timers.target.wants/projects-auto-sync.timer.\nunit disabled ok', timedOut: false }
    const okAct = env.store.createPendingAction({
      sessionId: qqSession.id,
      toolName: 'host_exec',
      args: { command: 'systemctl --user disable --now projects-auto-sync.timer' },
      summary: '停用自动同步定时器',
    })
    const beforeQq = qqSent.length
    const rOk = await director.decidePendingAction(okAct.id, 'approve', { source: 'web', notifyChannel: true })
    await new Promise(r => setTimeout(r, 40))
    expect(rOk.ok).toBe(true)
    expect(rOk.message).toContain('已执行')
    expect(rOk.message).toContain('退出码：0')
    expect(rOk.message).toContain('unit disabled ok')
    const sessDetail = director.getSessionDetail(qqSession.id)!
    expect(sessDetail.messages.some(m => m.role === 'event' && m.content.includes(`控制台批准执行 #${okAct.id}`) && m.content.includes('unit disabled ok'))).toBe(true)
    expect(qqSent.slice(beforeQq).some(m => m.text.includes('unit disabled ok'))).toBe(true)

    // 4. 回复中点名引用未决旧短码 #ID 时，QQ 仍自动附带一键批准/拒绝按钮
    const refAct = env.store.createPendingAction({
      sessionId: qqSession.id,
      toolName: 'host_exec',
      args: { command: 'echo ok' },
      summary: '测试旧短码按钮附带',
    })
    const refDirector = new DirectorService({
      host: env.fake.host,
      options: env.options,
      ledger: env.ledger,
      events: env.events,
      store: env.store,
      redact: env.redact,
      qqWorkingAckMs: 0,
      sendQq: async input => { qqSent.push(input) },
      callTool: async () => ({
        ok: true,
        status: 200,
        latencyMs: 5,
        text: `此前发起的操作 #${refAct.id} 尚未确认，可直接点按钮批准。`,
        toolCalls: [],
      }),
    })
    const beforeRef = qqSent.length
    refDirector.handleQqInbound({ from: 'qq_u2', chatId: 'qq_u2', messageId: 'm_ref_1', text: '刚刚那个确认呢' })
    await refDirector.drain()
    const refMsg = qqSent.slice(beforeRef).find(m => m.keyboard !== undefined)
    expect(refMsg).toBeDefined()
    expect(refMsg?.text).toContain(`#${refAct.id}`)

    refDirector.close()
    director.close()
  })

  it('recovers from mid-stream SSE socket stalls via streamIdleTimeoutMs and retries on a fresh connection', async () => {
    let attempts = 0
    const seenConnHeaders: Array<string | undefined> = []
    const hungResponses: Array<import('node:http').ServerResponse> = []
    const server = createServer((req, res) => {
      attempts += 1
      seenConnHeaders.push(req.headers.connection)
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      if (attempts === 1) {
        res.write('data: {"choices":[{"delta":{"content":"前半段卡住"}}]}\n\n')
        hungResponses.push(res)
        return
      }
      res.end('data: {"choices":[{"delta":{"content":"重连成功"}}]}\n\ndata: [DONE]\n\n')
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
    try {
      const addr = server.address() as { port: number }
      const target = {
        api: 'openai-completions' as const,
        baseUrl: `http://127.0.0.1:${addr.port}/v1`,
        apiKey: 'sk-test-stream-idle',
      }
      const req = {
        model: 'gpt-test',
        system: 'sys',
        messages: [{ role: 'user' as const, content: 'hi' }],
        tools: [],
        maxTokens: 128,
      }
      const res = await callToolModel(target, req, {
        timeoutMs: 300_000,
        stream: true,
        firstByteTimeoutMs: 60_000,
        streamIdleTimeoutMs: 120,
        maxRetries: 2,
        retryDelayMs: 20,
      })
      expect(res.ok).toBe(true)
      expect(res.text).toBe('重连成功')
      expect(attempts).toBe(2)
      expect(seenConnHeaders[1]).toBe('close')

      // 当 maxRetries=0 时，中途断流应返回清晰的分片中断文案
      attempts = 0
      const failRes = await callToolModel(target, req, {
        timeoutMs: 300_000,
        stream: true,
        firstByteTimeoutMs: 60_000,
        streamIdleTimeoutMs: 100,
        maxRetries: 0,
      })
      expect(failRes.ok).toBe(false)
      expect(failRes.error).toContain('上游流式响应中断')
    } finally {
      for (const r of hungResponses) { try { r.destroy() } catch { /* ignore */ } }
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it('serves /状态 out-of-band while busy and lets /停止 abort an in-flight turn immediately without auto-resume', async () => {
    const env = setup()
    env.options.update('director', { ...env.options.get().director, debounceMs: 0 })
    const qqSent: Array<{ to: string; text: string }> = []
    let startedResolve: (() => void) | undefined
    const turnStarted = new Promise<void>(resolve => { startedResolve = resolve })
    let seenSignal: AbortSignal | undefined
    let callCount = 0

    const director = new DirectorService({
      host: env.fake.host,
      options: env.options,
      ledger: env.ledger,
      events: env.events,
      store: env.store,
      redact: env.redact,
      qqWorkingAckMs: 0,
      sendQq: async input => { qqSent.push({ to: input.to, text: input.text }) },
      callTool: async (_target, _req, opts) => {
        callCount += 1
        if (callCount === 1) {
          seenSignal = opts.signal
          startedResolve?.()
          return await new Promise(resolve => {
            if (opts.signal?.aborted) {
              resolve({ ok: false, status: 0, text: '', toolCalls: [], latencyMs: 5, error: '模型调用已中止' })
              return
            }
            opts.signal?.addEventListener('abort', () => {
              resolve({ ok: false, status: 0, text: '', toolCalls: [], latencyMs: 10, error: '模型调用已中止' })
            }, { once: true })
          })
        }
        return { ok: true, status: 200, text: '恢复正常响应', toolCalls: [], latencyMs: 5 }
      },
    })

    // 1. 发起一轮会挂起等待模型响应的任务
    director.handleQqInbound({ from: 'qq_stuck_u', chatId: 'qq_stuck_u', messageId: 'm_1', text: '同步三个仓库' })
    await turnStarted

    // 2. 在旧任务仍阻塞时发送 /状态，必须带外即时返回而不排队等待
    director.handleQqInbound({ from: 'qq_stuck_u', chatId: 'qq_stuck_u', messageId: 'm_2', text: '/状态' })
    await new Promise(r => setTimeout(r, 40))
    expect(qqSent.some(m => m.text.includes('正在处理中') && m.text.includes('/停止'))).toBe(true)

    // 3. 发送 /停止，立即触发 signal 中止并释放队列
    director.handleQqInbound({ from: 'qq_stuck_u', chatId: 'qq_stuck_u', messageId: 'm_3', text: '/停止' })
    await director.drain()
    expect(seenSignal?.aborted).toBe(true)
    expect(qqSent.some(m => m.text.includes('已发送中止信号'))).toBe(true)
    expect(qqSent.some(m => m.text.includes('已按你的操作中止本轮推理'))).toBe(true)
    expect(qqSent.some(m => m.text.includes('自动重试'))).toBe(false)

    // 4. 队列解除后新消息可正常完成
    director.handleQqInbound({ from: 'qq_stuck_u', chatId: 'qq_stuck_u', messageId: 'm_4', text: '现在正常了吗' })
    await director.drain()
    expect(qqSent.some(m => m.text.includes('恢复正常响应'))).toBe(true)

    director.close()
  })

  it('tracks session busy state, aborts hung tools cleanly, and aborts SSE turns on client res close', async () => {
    const env = setup()
    let toolStartedResolve: (() => void) | undefined
    const toolStarted = new Promise<void>(resolve => { toolStartedResolve = resolve })
    const neverEndingToolHost = {
      exec: async () => await new Promise<never>(() => {}),
      serviceControl: async () => ({ ok: true, out: '' }),
      serviceStatus: async () => ({ code: 0, out: '' }),
      podmanAction: async () => ({ code: 0, out: '' }),
      inspect: async () => ({}),
      logs: async () => ({ code: 0, out: '' }),
      files: async () => [],
      readFile: async () => ({ ok: true, text: '', totalLines: 0, truncated: false }),
      podmanPs: async () => ({ code: 0, out: '' }),
      podmanImages: async () => ({ code: 0, out: '' }),
      podmanLogs: async () => ({ code: 0, out: '' }),
    } as any

    // 验证当 host_exec 工具内部调用进入 hang 前的确认流或直接耗时操作挂起时，abortSession 可立刻中断并保住工具配对
    let phase: 'tool' | 'hung_model' | 'normal' = 'tool'
    let sseSignal: AbortSignal | undefined
    let sseStartedResolve: (() => void) | undefined
    const sseStarted = new Promise<void>(resolve => { sseStartedResolve = resolve })

    const director = new DirectorService({
      host: env.fake.host,
      options: env.options,
      ledger: env.ledger,
      events: env.events,
      store: env.store,
      redact: env.redact,
      hostOps: neverEndingToolHost,
      callTool: async (_target, req, opts) => {
        if (phase === 'tool') {
          if (req.messages.some(m => m.role === 'tool')) {
            return { ok: true, status: 200, text: '工具异常收口', toolCalls: [], latencyMs: 5 }
          }
          // 先触发一个 read 工具或阻塞型慢调用：直接调用 platform_query 只读不会阻塞，测试中我们改测 host_read_file 挂起
          setTimeout(() => toolStartedResolve?.(), 10)
          return {
            ok: true,
            status: 200,
            latencyMs: 5,
            text: '',
            toolCalls: [{ id: 'tc_hang_1', name: 'host_ops', arguments: { action: 'service_status', params_json: '{"unit":"superagent.service"}' } }],
          }
        }
        if (phase === 'hung_model') {
          sseSignal = opts.signal
          sseStartedResolve?.()
          return await new Promise(resolve => {
            if (opts.signal?.aborted) {
              resolve({ ok: false, status: 0, text: '', toolCalls: [], latencyMs: 5, error: '模型调用已中止' })
              return
            }
            opts.signal?.addEventListener('abort', () => {
              resolve({ ok: false, status: 0, text: '', toolCalls: [], latencyMs: 5, error: '模型调用已中止' })
            }, { once: true })
          })
        }
        return { ok: true, status: 200, text: '恢复可用', toolCalls: [], latencyMs: 5 }
      },
    })

    // 挂起 serviceStatus 模拟慢工具
    neverEndingToolHost.serviceStatus = async () => await new Promise<never>(() => {})
    const sess = env.store.getOrCreateSession('web', 'web_u1')
    const turnPromise = director.chat({ channel: 'web', userId: 'web_u1', text: '查一下宿主机服务' })
    await toolStarted
    await new Promise(r => setTimeout(r, 30))

    // 执行中 busy 必须为 true，且同会话并发发起新消息应被保护而非双写 LLM 历史
    expect(director.getSessionDetail(sess.id)?.busy).toBe(true)
    const concurrentRes = await director.chat({ channel: 'web', userId: 'web_u1', text: '重复点一次' })
    expect(concurrentRes.reply).toContain('仍在执行中')

    // 主动中止：必须立即从挂起工具退出、busy 恢复 false、且保证 tool_use 与 tool_result 成对落库
    expect(director.abortSession(sess.id)).toBe(true)
    const turnRes = await turnPromise
    expect(turnRes.reply).toContain('中止')
    expect(director.getSessionDetail(sess.id)?.busy).toBe(false)
    const msgs = env.store.recentMessages(sess.id, 20)
    expect(msgs.some(m => m.role === 'tool' && m.toolCallId === 'tc_hang_1')).toBe(true)

    // 验证真实 HTTP /api/director/chat/stream：首包输出 : ok；
    // 客户端切页/刷新断开连接时不得误中止后台推理，切回后仍保持 busy 且可继续；仅显式调用 POST /sessions/:id/abort 才中止后端推理
    phase = 'hung_model'
    const auth = new AdminAuth({ stateDir: env.dir })
    auth.init()
    const api = createAdminApi({
      host: env.fake.host,
      auth,
      options: env.options,
      ledger: env.ledger,
      events: env.events,
      cliToken: 'tok-sse',
      director,
    })
    const srv = createServer((req, res) => { void api(req, res) })
    await new Promise<void>(resolve => srv.listen(0, '127.0.0.1', () => resolve()))
    try {
      const port = (srv.address() as { port: number }).port
      const ctl = new AbortController()
      const resp = await fetch(`http://127.0.0.1:${port}/api/director/chat/stream`, {
        method: 'POST',
        headers: { authorization: 'Bearer tok-sse', 'content-type': 'application/json' },
        body: JSON.stringify({ text: '测试切页断开不误中止', channel: 'web', userId: 'web_u1' }),
        signal: ctl.signal,
      })
      expect(resp.status).toBe(200)
      const reader = resp.body!.getReader()
      const firstChunk = new TextDecoder().decode((await reader.read()).value)
      expect(firstChunk).toContain(': ok')
      await sseStarted
      // 模拟用户切换其它页面导致浏览器中断 SSE 连接：后端不得误杀，必须继续在后台保持 busy
      ctl.abort()
      await new Promise(r => setTimeout(r, 80))
      expect(sseSignal?.aborted).toBe(false)
      expect(director.getSessionDetail(sess.id)?.busy).toBe(true)

      // 只有用户显式点击「停止」调用 POST /api/director/sessions/:id/abort 时才中止后台推理
      const abortResp = await fetch(`http://127.0.0.1:${port}/api/director/sessions/${encodeURIComponent(sess.id)}/abort`, {
        method: 'POST',
        headers: { authorization: 'Bearer tok-sse', 'content-type': 'application/json' },
        body: '{}',
      })
      expect(abortResp.status).toBe(200)
      await new Promise(r => setTimeout(r, 80))
      expect(sseSignal?.aborted).toBe(true)
      expect(director.getSessionDetail(sess.id)?.busy).toBe(false)

      // 显式中止清理完毕后下一轮恢复正常
      phase = 'normal'
      const nextTurn = await director.chat({ channel: 'web', userId: 'web_u1', text: '再试一次' })
      expect(nextTurn.reply).toBe('恢复可用')
    } finally {
      await new Promise<void>(resolve => srv.close(() => resolve()))
      director.close()
    }
  })

  it('recovers from context-collapse greeting loops, skips non-chat fallback models, filters noisy events & interleaved tools, serializes autoTrigger/deferred events, prevents missed-notice snowballing, supports /压缩 and scopes mission approvals', async () => {
    // 1. 识别非对话/媒体生成模型与退化复读/静默巡检
    expect(isNonChatModelId('gemini-music')).toBe(true)
    expect(isNonChatModelId('veo-3-video')).toBe(true)
    expect(isNonChatModelId('text-embedding-3-large')).toBe(true)
    expect(isNonChatModelId('gemini-4-neon-task')).toBe(false)
    expect(isContextCollapseReply({
      reply: 'Hi! How can I help you today?',
      userText: '帮我查一下生产服务为什么 502',
      step: 0,
      toolsUsedCount: 0,
      sentBytes: 40_000,
      messageCount: 12,
    })).toBe(true)
    expect(isContextCollapseReply({
      reply: 'Hi! How can I help you today?',
      userText: '你好',
      step: 0,
      toolsUsedCount: 0,
      sentBytes: 40_000,
      messageCount: 12,
    })).toBe(false)
    expect(isSilentScheduleReply('巡检结论：一切正常，未触发告警，保持静默不打扰主人。')).toBe(true)
    expect(isSilentScheduleReply('【异常告警】生产数据库磁盘已达 96%，请立即处理。')).toBe(false)
    expect(stripMissedNoticePrefix('【离线期间补报】\n1. 旧告警\n\n---\n\n真正回复内容')).toBe('真正回复内容')

    // 2. buildConversationWindow 过滤 milestone/退化回复、去重告警、合并连续事件、并容忍历史夹塞在 tool_use 与 tool_result 之间的 event
    const base = { sessionId: 's_clean', archived: false, createdAt: '2026-12-09T08:00:00.000Z' }
    const dirtyMsgs = [
      { ...base, id: 1, role: 'user' as const, content: '开始巡检' },
      { ...base, id: 2, role: 'assistant' as const, content: '', toolCalls: [{ id: 'tc_interleaved', name: 'platform_query', arguments: {} }] },
      { ...base, id: 3, role: 'event' as const, content: '代理节点异常（旧）', meta: { eventKind: 'host.alert', alertKey: 'proxy_unhealthy' } },
      { ...base, id: 4, role: 'tool' as const, toolCallId: 'tc_interleaved', toolName: 'platform_query', content: '{"ok":true}' },
      { ...base, id: 5, role: 'event' as const, content: '里程碑中间态：完成 1/3', meta: { eventKind: 'milestone.progress' } },
      { ...base, id: 6, role: 'event' as const, content: '工单卡住提醒', meta: { eventKind: 'ticket.stalled', ticketId: 't_done_1' } },
      { ...base, id: 7, role: 'event' as const, content: '工单 t_done_1 已完成', meta: { eventKind: 'ticket.ended', ticketId: 't_done_1' } },
      { ...base, id: 8, role: 'event' as const, content: '代理节点异常（最新）', meta: { eventKind: 'host.alert', alertKey: 'proxy_unhealthy' } },
      { ...base, id: 9, role: 'assistant' as const, content: 'Hi! How can I help you today?' },
      { ...base, id: 10, role: 'assistant' as const, content: '【离线期间补报】\n1. 旧通知\n\n---\n\n真正的正常回答' },
      { ...base, id: 11, role: 'user' as const, content: '继续下一步' },
    ]
    const cleanWin = buildConversationWindow(dirtyMsgs, { maxItems: 50, maxTokens: 50_000 })
    // 夹塞的 event 不应把 tool_use/tool_result 拆散丢弃
    expect(cleanWin.some(m => m.role === 'tool' && m.toolCallId === 'tc_interleaved')).toBe(true)
    // milestone.progress、旧 proxy_unhealthy、已结束工单的 ticket.stalled、英文问候退化回复均应被剔除
    const joined = cleanWin.map(m => m.content).join('\n')
    expect(joined).not.toContain('里程碑中间态')
    expect(joined).not.toContain('代理节点异常（旧）')
    expect(joined).not.toContain('工单卡住提醒')
    expect(joined).not.toContain('Hi! How can I help you today?')
    expect(joined).not.toContain('【离线期间补报】')
    expect(joined).toContain('代理节点异常（最新）')
    expect(joined).toContain('工单 t_done_1 已完成')
    expect(joined).toContain('真正的正常回答')

    // 3. 退化回复自动缩窗自救 + 触发压缩 + 非对话模型(gemini-music)降级过滤 + 补报防雪球 + 并发/事件延迟落库 + /压缩
    const env = setup()
    const baseModels = env.options.get().models
    const p0 = baseModels.providers[0]!
    const m0 = p0.models[0]!
    env.options.update('models', {
      ...baseModels,
      providers: [{
        ...p0,
        id: 'gw',
        enabled: true,
        models: [
          { ...m0, id: 'primary-chat', contextWindow: 1_000_000, maxTokens: 32_768, autoPick: true },
          { ...m0, id: 'gemini-music', contextWindow: 128_000, maxTokens: 8_192, autoPick: true },
          { ...m0, id: 'backup-chat', contextWindow: 200_000, maxTokens: 16_384, autoPick: true },
        ],
      }],
      routing: {
        ...baseModels.routing,
        worker: { provider: 'gw', model: 'primary-chat' },
        assessor: { ...baseModels.routing.assessor, provider: 'gw', model: 'primary-chat' },
      },
    })
    env.options.update('director', {
      ...env.options.get().director,
      model: { provider: 'gw', model: 'primary-chat' },
    })

    let collapseAttempt = 0
    const seenFallbackModels: string[] = []
    let simulateTimeoutFallback = false
    let holdFirstTurn = false
    const turnGate: { release?: () => void; entered?: () => void } = {}
    const firstTurnEnteredP = new Promise<void>(r => { turnGate.entered = r })
    const callOrder: string[] = []

    const director = new DirectorService({
      host: env.fake.host,
      options: env.options,
      ledger: env.ledger,
      events: env.events,
      store: env.store,
      redact: env.redact,
      callPlain: async () => ({ ok: true, status: 200, latencyMs: 5, text: '已压缩的早期关键进展摘要。' }),
      callTool: async (_target, req) => {
        if (simulateTimeoutFallback) {
          seenFallbackModels.push(req.model)
          if (req.model === 'primary-chat') {
            return { ok: false, status: 504, latencyMs: 5, text: '', toolCalls: [], error: '504 Gateway Timeout' }
          }
          return { ok: true, status: 200, latencyMs: 5, text: `由 ${req.model} 接管成功`, toolCalls: [] }
        }
        if (holdFirstTurn) {
          holdFirstTurn = false
          callOrder.push('turn1:start')
          turnGate.entered?.()
          await new Promise<void>(r => { turnGate.release = r })
          callOrder.push('turn1:end')
          return { ok: true, status: 200, latencyMs: 5, text: '第一轮正常收口', toolCalls: [] }
        }
        if (req.messages[req.messages.length - 1]?.content?.includes('auto_followup_check')) {
          callOrder.push('turn2:auto')
          return { ok: true, status: 200, latencyMs: 5, text: '自动续接已串行完成', toolCalls: [] }
        }
        collapseAttempt += 1
        // 首两次在重上下文下模拟网关静默截断导致的英文问候复读，缩窗后恢复正常
        if (collapseAttempt === 1 && req.messages.length > 6) {
          return { ok: true, status: 200, latencyMs: 5, text: 'Hi! How can I help you today?', toolCalls: [] }
        }
        return { ok: true, status: 200, latencyMs: 5, text: `缩窗自救成功(messages=${req.messages.length})`, toolCalls: [] }
      },
    })

    // 预填充重上下文（超过 8 条消息与 24KB）
    const sess = env.store.getOrCreateSession('web', 'collapse_u')
    for (let i = 0; i < 10; i += 1) {
      env.store.addMessage({ sessionId: sess.id, role: 'user', content: `历史问题 #${i}：${'内容'.repeat(1_200)}` })
      env.store.addMessage({ sessionId: sess.id, role: 'assistant', content: `历史回复 #${i}：已处理完毕。` })
    }
    // 写入含嵌套【离线期间补报】的未送达通知，校验去重与防雪球
    env.store.addUndelivered(sess, '【离线期间补报】\n1. 旧通知\n\n---\n\n真正告警A')
    env.store.addUndelivered(sess, '真正告警A') // 重复项应被去重

    const collapseRes = await director.chat({ channel: 'web', userId: 'collapse_u', text: '帮我分析当前故障根因' })
    expect(collapseAttempt).toBeGreaterThanOrEqual(2)
    expect(collapseRes.reply).toContain('缩窗自救成功')
    expect(collapseRes.reply).toContain('【离线期间补报')
    // 落库到 director_messages 的助手回复必须是干净正文，不得夹带【离线期间补报】前缀
    const storedAfter = env.store.recentMessages(sess.id, 10)
    const lastAssistant = [...storedAfter].reverse().find(m => m.role === 'assistant')
    expect(lastAssistant?.content).toContain('缩窗自救成功')
    expect(lastAssistant?.content).not.toContain('【离线期间补报')

    // /压缩 快捷口令与 compactSession 接口
    const compactCmd = await director.chat({ channel: 'web', userId: 'collapse_u', text: '/压缩' })
    expect(compactCmd.reply).toMatch(/压缩|较少/)
    const compactRes = await director.compactSession(sess.id, { force: true })
    expect(compactRes.ok).toBe(true)

    // 故障降级必须跳过 gemini-music，选择 backup-chat
    simulateTimeoutFallback = true
    const fbRes = await director.chat({ channel: 'web', userId: 'fallback_u', text: '测试降级' })
    expect(fbRes.reply).toContain('backup-chat')
    expect(seenFallbackModels).not.toContain('gemini-music')
    simulateTimeoutFallback = false

    // 同会话活跃轮次期间：recordEventInSession 应延迟落库、autoTrigger 应串行等待而非并发踩踏
    const serialSess = env.store.getOrCreateSession('web', 'serial_u')
    holdFirstTurn = true
    const p1 = director.chat({ channel: 'web', userId: 'serial_u', text: '长耗时对话' })
    await firstTurnEnteredP
    // 轮次进行中注入后台事件（应暂存，不打断当前消息序列）
    director.recordEventInSession(serialSess.id, '后台告警：磁盘 85%', { eventKind: 'host.alert', alertKey: 'disk_85' })
    expect(env.store.recentMessages(serialSess.id, 20).some(m => m.role === 'event')).toBe(false)
    // 同会话发起 autoTrigger（应排队等待 p1 结束）
    const p2 = director.chat({
      channel: 'web',
      userId: 'serial_u',
      text: 'auto_followup_check',
      autoTrigger: { eventKind: 'schedule', targetId: 'sch_1' },
    })
    await new Promise(r => setTimeout(r, 30))
    expect(callOrder).toEqual(['turn1:start'])
    turnGate.release?.()
    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1.reply).toBe('第一轮正常收口')
    expect(r2.reply).toBe('自动续接已串行完成')
    expect(callOrder).toEqual(['turn1:start', 'turn1:end', 'turn2:auto'])
    // 轮次结束后延迟事件已落库，且位于第一轮回复之后
    const serialMsgs = env.store.recentMessages(serialSess.id, 20)
    const idxReply1 = serialMsgs.findIndex(m => m.role === 'assistant' && m.content === '第一轮正常收口')
    const idxDeferredEvent = serialMsgs.findIndex(m => m.role === 'event' && m.content.includes('磁盘 85%'))
    expect(idxReply1).toBeGreaterThanOrEqual(0)
    expect(idxDeferredEvent).toBeGreaterThan(idxReply1)

    // 4. DirectorBridge：mission.waiting_approval 仅投递给归属 sessionId，且 milestone.progress 不写入任何会话历史
    const wechatSess = env.store.getOrCreateSession('wechat', 'wx_owner_1')
    const qqSess = env.store.getOrCreateSession('qq', 'qq_owner_1')
    const sentWx: string[] = []
    const sentQq: string[] = []
    const bridge = new DirectorBridge({
      director,
      options: env.options,
      host: env.fake.host,
      events: env.events,
      sendWechat: async input => { sentWx.push(input.text) },
      sendQq: async input => { sentQq.push(input.text) },
      qqRecipients: () => ['qq_owner_1'],
    })
    // 推送 milestone.progress（仅 IM 推送，不落盘 director_messages 也不进 undelivered）
    await bridge.notify({
      kind: 'milestone.progress',
      ticketId: 't_alpha',
      title: '演示工单',
      elapsedMinutes: 5,
      stage: '开发中',
      lastStep: '中间里程碑进展 50%',
    })
    // 推送归属微信会话的 mission.waiting_approval（只能进微信会话，绝不串台进 QQ 会话）
    await bridge.notify({
      kind: 'mission.waiting_approval',
      missionId: 'ms_wx_1',
      missionTitle: '微信专属 DAG',
      nodeKey: 'deploy',
      nodeTitle: '部署审批',
      sessionId: wechatSess.id,
      planVersion: 1,
    })
    const wxMsgs = env.store.recentMessages(wechatSess.id, 20)
    const qqMsgs = env.store.recentMessages(qqSess.id, 20)
    expect(wxMsgs.some(m => m.content.includes('中间里程碑进展 50%'))).toBe(false)
    expect(qqMsgs.some(m => m.content.includes('中间里程碑进展 50%'))).toBe(false)
    expect(wxMsgs.some(m => m.content.includes('微信专属 DAG'))).toBe(true)
    expect(qqMsgs.some(m => m.content.includes('微信专属 DAG'))).toBe(false)
    expect(sentQq.some(t => t.includes('微信专属 DAG'))).toBe(false)

    director.close()
  })
})
