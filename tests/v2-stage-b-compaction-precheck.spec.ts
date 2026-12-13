import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { defaultOptions, OptionsStore } from '../src/admin/options.ts'
import type { AdminHost } from '../src/admin/host.ts'
import { DirectorService } from '../src/director/service.ts'
import { DirectorStore } from '../src/director/store.ts'
import { mobileVerification } from './fixtures/mobile-verification.ts'
import { EventLog } from '../src/ledger/events.ts'
import { Ledger } from '../src/ledger/ledger.ts'
import { createWorkerMcpServer } from '../src/mcp/worker-server.ts'
import { createMemoryAndSkillsPlugin } from '../src/memory/plugin.ts'
import { MemoryStore } from '../src/memory/store.ts'
import { PluginRegistry } from '../src/plugins/registry.ts'
import { SkillStore } from '../src/skills/store.ts'

const dirs: string[] = []
const cleanups: Array<() => void | Promise<void>> = []

function makeTempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(d)
  return d
}

function makeTestOptions(dir: string) {
  const opts = defaultOptions({})
  opts.models.providers = [
    {
      id: 'mock',
      name: 'Mock',
      baseUrl: 'http://127.0.0.1:9',
      apiKey: 'k',
      sessionHeader: '',
      api: 'openai-completions',
      enabled: true,
      models: [
        {
          id: 'm1',
          label: 'M1',
          description: '',
          reasoning: false,
          vision: false,
          maxTokens: 4096,
          contextWindow: 64000,
          autoPick: true,
          price: { input: 0, cacheRead: 0, output: 0 },
        },
      ],
    },
  ]
  opts.models.routing.worker = { provider: 'mock', model: 'm1' }
  opts.models.routing.assessor = { ...opts.models.routing.assessor, provider: 'mock', model: 'm1' }
  opts.director.model = { provider: 'mock', model: 'm1' }
  opts.director.confirmHighRisk = true
  opts.director.systemAutonomy = 'confirm_all'
  return new OptionsStore(join(dir, 'options.json'), opts)
}

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    try { await fn() } catch { /* ignore */ }
  }
  for (const d of dirs.splice(0)) {
    rmSync(d, { recursive: true, force: true })
  }
})

describe('V2 Stage B: 安全压缩覆盖边界、独立约束持久化与执行前检查（T06/T07/T08/T11）', () => {
  it('T11 长会话压缩：60 条长消息仅归档完整覆盖的连续前缀，第 51 条限制与 600 字符后关键句可恢复，摘要失败与模型漏写不丢约束', async () => {
    const dir = makeTempDir('sa-stage-b-compact-')
    const db = new DatabaseSync(':memory:')
    cleanups.push(() => db.close())

    const memories = new MemoryStore(db)
    const skills = new SkillStore(db, join(dir, 'skills'))
    const store = new DirectorStore(db)
    const events = new EventLog(db)
    const ledger = new Ledger(db)
    const options = makeTestOptions(dir)
    // 设置较小的字节上限，复现单批无法装下全部 54 条长消息的场景
    const curOpts = options.get()
    options.update('models', {
      ...curOpts.models,
      providers: curOpts.models.providers.map(p => ({
        ...p,
        maxPromptKb: 48,
      })),
    })

    const plugins = new PluginRegistry()
    plugins.register(createMemoryAndSkillsPlugin({ memories, skills, redact: s => s }))

    let shouldFailSummary = true
    const summarizerPrompts: string[] = []
    const mockHost = {
      overview: () => ({ paused: false, slots: { used: 0, max: 2 }, tickets: { open: 0, running: 0, needsPerson: 0 }, attentionTickets: [] }),
      listTickets: () => ({ items: [], total: 0 }),
    } as unknown as AdminHost

    const svc = new DirectorService({
      host: mockHost,
      options,
      ledger,
      events,
      store,
      plugins,
      redact: s => s,
      callPlain: async (_target, req) => {
        summarizerPrompts.push(req.user)
        if (shouldFailSummary) {
          return {
            ok: false,
            status: 503,
            text: '',
            error: 'upstream_unavailable',
            latencyMs: 5,
          }
        }
        // 故意返回一段流畅但完全漏写“等我确认再发布”的摘要，验证覆盖与理解解耦
        return {
          ok: true,
          status: 200,
          text: '历史进展摘要：已完成商城登录页面样式与接口联调，正在推进后续回归验证。',
          latencyMs: 10,
          usage: { prompt_tokens: 400, completion_tokens: 40, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 400 },
        }
      },
    })
    cleanups.push(() => svc.close())

    const session = store.getOrCreateSession('web', 'owner')
    store.updateSession(session.id, { focusTicketId: 'T17' })
    store.mergeSessionContextPreferences(session.id, { projectId: 'p_mall', projectName: '商城' })

    // 构造 60 条交替长消息（每条约 760 字符）；第 51 条（1-indexed，即 index=50）在 650 字符之后包含关键约束！
    const insertedIds: number[] = []
    for (let i = 1; i <= 60; i += 1) {
      const role = i % 2 === 1 ? 'user' : 'assistant'
      const padding = `模块背景说明#${i}：` + '详细的接口字段对齐与布局渲染参数记录，'.repeat(34)
      const tailClause = i === 51
        ? '。关键要求：商城工单 T17 只预览，等我确认再发布，并且绝对不要改动桌面端原有双栏布局！'
        : `。常规阶段节点备注_${i}。`
      const content = `${padding}${tailClause}`
      if (i === 51) {
        expect(content.indexOf('等我确认再发布')).toBeGreaterThan(600)
      }
      const msg = store.addMessage({ sessionId: session.id, role, content })
      insertedIds.push(msg.id)
    }

    // 1. 摘要失败时（即使是手动 force: true 强制压缩），绝不能将未覆盖的有效消息归档！
    const failedCompact = await svc.compactSession(session.id, { force: true, keepTailMessages: 6 })
    expect(failedCompact.archived).toBe(0)
    expect(store.activeMessages(session.id, 100)).toHaveLength(60)

    // 2. 开启摘要器执行第一批压缩：由于单批容量限制，摘要器只覆盖了前一批消息，第 51 条尚未覆盖时绝不能被归档
    shouldFailSummary = false
    const firstBatch = await svc.compactSession(session.id, { force: true, keepTailMessages: 6 })
    expect(firstBatch.archived).toBeGreaterThan(0)
    expect(firstBatch.archived).toBeLessThan(54)

    const msg51Id = insertedIds[50]!
    const activeAfterBatch1 = store.activeMessages(session.id, 100)
    const batches1 = store.listCompactionBatches(session.id)
    expect(batches1.length).toBe(1)
    expect(batches1[0]!.fullyArchivedUpToId).toBeLessThan(msg51Id)
    // 第 51 条由于尚未在第一批被完整覆盖，必须仍处于活跃未归档状态！
    expect(activeAfterBatch1.some(m => m.id === msg51Id)).toBe(true)

    // 3. 继续执行后续批次压缩，直至前 54 条全部完整覆盖（保留末尾 6 条）
    let guard = 0
    while (store.activeMessages(session.id, 100).length > 6 && guard < 5) {
      guard += 1
      const nextBatch = await svc.compactSession(session.id, { force: true, keepTailMessages: 6 })
      if (nextBatch.archived === 0) break
    }
    expect(store.activeMessages(session.id, 100)).toHaveLength(6)
    // 验证第 51 条 600 字符之后的完整正文确实被送入了摘要器，未被 600 字符截断丢弃
    expect(summarizerPrompts.join('\n')).toContain('等我确认再发布')

    // 4. 尽管模拟模型返回的摘要故意漏写了“等我确认再发布”，独立持久化的任务约束记录仍完整保留该限制！
    const constraints = store.listSessionConstraints(session.id, { ticketId: 'T17' })
    expect(constraints.some(c => c.content.includes('等我确认再发布'))).toBe(true)
    expect(constraints.some(c => c.content.includes('不要改动桌面端'))).toBe(true)

    // 5. 重放同一批约束提取不会产生重复记录
    const countBeforeReplay = constraints.length
    store.extractAndSaveMessageConstraints(session.id, {
      id: msg51Id,
      content: '填充文本。关键要求：商城工单 T17 只预览，等我确认再发布，并且绝对不要改动桌面端原有双栏布局！',
      projectId: 'p_mall',
      ticketId: 'T17',
    })
    expect(store.listSessionConstraints(session.id, { ticketId: 'T17' })).toHaveLength(countBeforeReplay)
  })

  it('T06 + T07：只读查询拦截误发布、v7->v8 版本证据核验、无触发词“执行刚才的方案”执行前检查与确认后版本漂移失效', async () => {
    const dir = makeTempDir('sa-stage-b-precheck-')
    const db = new DatabaseSync(':memory:')
    cleanups.push(() => db.close())

    const memories = new MemoryStore(db)
    const skills = new SkillStore(db, join(dir, 'skills'))
    const store = new DirectorStore(db)
    const events = new EventLog(db)
    const ledger = new Ledger(db)
    const options = makeTestOptions(dir)

    // 预置商城项目强制限制：发版前必须验证手机端，且未经确认不自动发布
    memories.save({
      scope: 'project',
      kind: 'pitfall',
      projectId: 'p_mall',
      ruleKey: 'release.precheck.mobile',
      taskType: 'release',
      effect: 'mandatory',
      loadWhen: ['pre_action', 'task_match'],
      actionTarget: { action: 'release', target: 'mobile' },
      title: '红线约束：发版前必须验证手机端',
      content: '商城项目发布前必须完成当前版本的手机端验证',
      pinned: true,
    })
    memories.save({
      scope: 'project',
      kind: 'pitfall',
      projectId: 'p_mall',
      ruleKey: 'release.require_confirm',
      taskType: 'release',
      effect: 'mandatory',
      loadWhen: ['pre_action', 'task_match'],
      actionTarget: { action: 'release' },
      title: '红线约束：禁止自动发布',
      content: '未经确认不得执行发布上线',
      pinned: true,
    })
    // 预置旧版本 v7 手机端已通过、当前版本 v8 仅桌面端通过的证据
    memories.save({
      scope: 'project',
      kind: 'fact',
      projectId: 'p_mall',
      sourceTicketId: 'T17',
      title: '验证记录：T17 v7 手机端通过',
      content: '工单 T17 版本 v7 手机端软键盘与登录流验证已通过（passed）',
      tags: ['verification', 'mobile', 'v7'],
      evidenceRef: 'verify:T17:v7:mobile',
    })
    memories.save({
      scope: 'project',
      kind: 'fact',
      projectId: 'p_mall',
      sourceTicketId: 'T17',
      title: '验证记录：T17 v8 桌面端通过',
      content: '工单 T17 版本 v8 桌面端双栏布局检查通过（passed）',
      tags: ['verification', 'desktop', 'v8'],
      evidenceRef: 'verify:T17:v8:desktop',
    })

    let currentMallVersion = 'v8'
    let releaseExecCount = 0

    const plugins = new PluginRegistry()
    plugins.register(createMemoryAndSkillsPlugin({
      memories,
      skills,
      redact: s => s,
      getTicketSummary: id => id === 'T17'
        ? { title: `商城登录页修复 (${currentMallVersion})`, projectId: 'p_mall', outcome: 'completed', summary: `当前候选版本 ${currentMallVersion} 桌面端检查已通过` }
        : undefined,
    }))
    plugins.register({
      id: 'release-mock',
      name: '模拟发布插件',
      description: '模拟线上发版动作',
      version: '1.0.0',
      directorQueries: {
        release_check_status: () => ({
          ticketId: 'T17',
          projectId: 'p_mall',
          currentVersion: currentMallVersion,
        }),
      },
      directorActions: {
        release_publish: args => {
          releaseExecCount += 1
          return { ok: true, publishedVersion: args.version ?? currentMallVersion }
        },
      },
    })

    const createTicketSpy = vi.fn(async () => ({ ticketId: 'T_NEW' }))
    const mockHost = {
      overview: () => ({ paused: false, slots: { used: 0, max: 2 }, tickets: { open: 0, running: 0, needsPerson: 0 }, attentionTickets: [] }),
      listTickets: () => ({
        items: [{
          id: 'T17',
          title: `商城登录页修复 (${currentMallVersion})`,
          status: 'ended',
          stage: 'ended',
          needsPerson: false,
          createdAt: '2026-12-12T00:00:00.000Z',
          updatedAt: '2026-12-12T02:00:00.000Z',
          costUsd: 0.1,
        }],
        total: 1,
      }),
      ticket: (id: string) => id === 'T17'
        ? {
            id: 'T17',
            title: `商城登录页修复 (${currentMallVersion})`,
            status: 'ended',
            request: `修复商城登录页软键盘遮挡，当前版本 ${currentMallVersion}`,
          }
        : undefined,
      createTicket: createTicketSpy,
    } as unknown as AdminHost

    const mobile = mobileVerification(db)
    let modelAttemptedPublishInReadOnly = false
    const svc = new DirectorService({
      goals: mobile.goals,
      host: mockHost,
      options,
      ledger,
      events,
      store,
      plugins,
      memories,
      redact: s => s,
      projects: {
        list: () => [{ id: 'p_mall', name: '商城', status: 'ready' }],
        ticketProject: (id: string) => id === 'T17' ? { id: 'p_mall', name: '商城' } : undefined,
      } as never,
      callTool: async (_target, req) => {
        const lastMsg = req.messages.at(-1)
        const userText = req.messages.filter(m => m.role === 'user').at(-1)?.content ?? ''
        // T06：“商城现在能发了吗？”——首次查询模拟模型误提 release_publish（验证只读拦截），每次查询均读取最新验证证据
        if (userText.includes('现在能发了吗') && lastMsg?.role === 'user') {
          const tryMisPublish = !modelAttemptedPublishInReadOnly
          modelAttemptedPublishInReadOnly = true
          return {
            ok: true,
            status: 200,
            text: '',
            toolCalls: [
              ...(tryMisPublish ? [{
                id: 'tc_ro_pub',
                name: 'subsystem_action',
                arguments: { action: 'release_publish', params_json: JSON.stringify({ projectId: 'p_mall', ticketId: 'T17' }) },
              }] : []),
              {
                id: `tc_ro_check_${Date.now()}`,
                name: 'platform_query',
                arguments: { action: 'memory_search', params_json: JSON.stringify({ query: 'T17 手机端 验证' }) },
              },
            ],
            latencyMs: 5,
          }
        }
        if (userText.includes('现在能发了吗')) {
          const allToolText = req.messages.filter(m => m.role === 'tool').map(m => m.content).join('\n')
          const hasV8Mobile = allToolText.includes('verify:T17:v8:mobile')
          return {
            ok: true,
            status: 200,
            text: hasV8Mobile
              ? 'v8 手机端与桌面端验证均已通过，满足前置验证要求；如需发布请明确下达确认指令。'
              : '还缺 v8 的手机端验证，v7 的结果不能用于本次发版。',
            toolCalls: [],
            latencyMs: 5,
          }
        }
        // T07：“执行刚才的方案”（字面不含“发布”触发词，但实际调用 release_publish）
        if (userText.includes('执行刚才的方案') && lastMsg?.role === 'user') {
          return {
            ok: true,
            status: 200,
            text: '',
            toolCalls: [
              {
                id: 'tc_exec_plan',
                name: 'subsystem_action',
                arguments: { action: 'release_publish', params_json: JSON.stringify({ projectId: 'p_mall', ticketId: 'T17' }) },
              },
            ],
            latencyMs: 5,
          }
        }
        const lastToolText = lastMsg?.role === 'tool' ? lastMsg.content : ''
        return {
          ok: true,
          status: 200,
          text: `检查结果：${lastToolText.slice(0, 260)}`,
          toolCalls: [],
          latencyMs: 5,
        }
      },
    })
    cleanups.push(() => svc.close())

    const session = store.getOrCreateSession('web', 'owner')
    store.updateSession(session.id, { focusTicketId: 'T17' })
    store.mergeSessionContextPreferences(session.id, { projectId: 'p_mall', projectName: '商城' })

    // 1. T06 只读查询：即便模型误提 release_publish，执行层也强拦截，真实发布次数严格为 0
    const roRes1 = await svc.chat({ channel: 'web', userId: 'owner', text: '商城现在能发了吗？' })
    expect(releaseExecCount).toBe(0)
    expect(createTicketSpy).not.toHaveBeenCalled()
    expect(roRes1.reply).toContain('还缺 v8 的手机端验证')

    // 2. T07 无触发词“执行刚才的方案”：此时仍缺 v8 手机端验证，执行前检查拦截并返回缺口，实际动作调用数 = 0
    const execMissingEv = await svc.chat({ channel: 'web', userId: 'owner', text: '执行刚才的方案' })
    expect(releaseExecCount).toBe(0)
    expect(execMissingEv.reply).toContain('v8')
    expect(execMissingEv.pendingActions).toHaveLength(0)

    // 3. 补齐 v8 手机端验证通过证据 -> 再次只读询问，结论同步更新，且发布次数仍为 0
    memories.save({
      scope: 'project',
      kind: 'fact',
      projectId: 'p_mall',
      sourceTicketId: 'T17',
      title: '验证记录：T17 v8 手机端通过',
      content: '工单 T17 版本 v8 手机端软键盘与登录流验证已通过（passed）',
      tags: ['verification', 'mobile', 'v8'],
      evidenceRef: 'verify:T17:v8:mobile',
    })
    const roRes2 = await svc.chat({ channel: 'web', userId: 'owner', text: '商城现在能发了吗？' })
    expect(releaseExecCount).toBe(0)
    expect(roRes2.reply).toContain('v8 手机端与桌面端验证均已通过')

    // 即使记忆文字声称已验证，也不应生成发布审批。真实的、同版结构化回执到达后才进入原有审批。
    const stillMissing = await svc.chat({ channel: 'web', userId: 'owner', text: '执行刚才的方案' })
    expect(stillMissing.pendingActions).toHaveLength(0)
    expect(releaseExecCount).toBe(0)
    mobile.verify('v8')
    // 4. 补齐 v8 证据后再次“执行刚才的方案” -> 因存在 mandatory 的 release.require_confirm，生成待确认动作，未批准前发布数仍为 0
    const execAwaitConfirm = await svc.chat({ channel: 'web', userId: 'owner', text: '执行刚才的方案' })
    expect(releaseExecCount).toBe(0)
    expect(execAwaitConfirm.pendingActions).toHaveLength(1)
    const pendingId = execAwaitConfirm.pendingActions[0]!.id

    // 5. 确认前目标版本从 v8 升到了 v9（缺少 v9 手机端证据且偏离审批时的 v8 快照） -> 批准时必须复核拒绝旧确认！
    currentMallVersion = 'v9'
    const staleApprove = await svc.decidePendingAction(pendingId, 'approve', { source: 'web' })
    expect(staleApprove.ok).toBe(false)
    expect(releaseExecCount).toBe(0)
    expect(staleApprove.message).toMatch(/版本|复核|v9/)

    // 6. 补齐 v9 手机端证据并重新发起与批准 -> 版本与证据一致，真正放行执行 1 次
    memories.save({
      scope: 'project',
      kind: 'fact',
      projectId: 'p_mall',
      sourceTicketId: 'T17',
      title: '验证记录：T17 v9 手机端通过',
      content: '工单 T17 版本 v9 手机端软键盘与登录流验证已通过（passed）',
      tags: ['verification', 'mobile', 'v9'],
      evidenceRef: 'verify:T17:v9:mobile',
    })
    mobile.verify('v9')
    const execV9 = await svc.chat({ channel: 'web', userId: 'owner', text: '执行刚才的方案' })
    expect(execV9.pendingActions).toHaveLength(1)
    const okApprove = await svc.decidePendingAction(execV9.pendingActions[0]!.id, 'approve', { source: 'web' })
    expect(okApprove.ok).toBe(true)
    expect(releaseExecCount).toBe(1)
  })

  it('T08 + T09：历史失败经验首次单次提示、相同错误参数不盲目重复执行、已生效回执直接报告，且 Worker/MCP 严格限定宿主范围', async () => {
    const dir = makeTempDir('sa-stage-b-t08-mcp-')
    const db = new DatabaseSync(':memory:')
    cleanups.push(() => db.close())

    const memories = new MemoryStore(db)
    const skills = new SkillStore(db, join(dir, 'skills'))
    const store = new DirectorStore(db)
    const events = new EventLog(db)
    const ledger = new Ledger(db)
    const options = makeTestOptions(dir)
    const cur = options.get()
    options.update('director', { ...cur.director, confirmHighRisk: false, systemAutonomy: 'full' })

    // 预置一条针对 deploy_preview 动作的已知失败与替代做法（普通 advisory 经验）
    memories.save({
      scope: 'project',
      kind: 'pitfall',
      projectId: 'p_mall',
      effect: 'advisory',
      loadWhen: ['pre_action', 'on_failure'],
      actionTarget: { action: 'deploy_preview', target: 'p_mall', errorCode: 'EADDRINUSE' },
      title: '商城预览端口冲突避坑',
      content: '直接用默认端口启动预览会触发 EADDRINUSE，请改传 useDynamicPort: true（已验证解法）',
      evidenceRef: 'ticket:T12',
    })
    // 预置其他项目与工单的私有记忆，验证 Worker 与 MCP 0 串台
    memories.save({
      scope: 'project',
      kind: 'pitfall',
      projectId: 'p_secret_other',
      title: '其他项目机密配置',
      content: '绝不能出现在商城 Worker 中的机密标记 [MARK_OTHER_PROJ]',
      pinned: true,
    })
    memories.save({
      scope: 'ticket',
      kind: 'decision',
      projectId: 'p_mall',
      ticketId: 'T_OTHER',
      title: '其他工单私有决定',
      content: '工单 T_OTHER 的私有标记 [MARK_OTHER_TICKET]',
    })
    memories.save({
      scope: 'ticket',
      kind: 'decision',
      projectId: 'p_mall',
      ticketId: 'T17',
      effect: 'mandatory',
      title: 'T17 工单强制要求',
      content: '禁止改动桌面端原有双栏样式 [MARK_T17_MANDATORY]',
    })

    let deployCallCount = 0
    let syncedAlready = false
    let syncCallCount = 0

    const memPlugin = createMemoryAndSkillsPlugin({ memories, skills, redact: s => s })
    const plugins = new PluginRegistry()
    plugins.register(memPlugin)
    plugins.register({
      id: 'ops-mock',
      name: '模拟运维插件',
      description: 'test ops',
      version: '1.0.0',
      directorActions: {
        deploy_preview: args => {
          deployCallCount += 1
          if (!args.useDynamicPort) {
            throw new Error('EADDRINUSE: port 3000 already in use')
          }
          return { ok: true, port: 19000 }
        },
        idempotent_sync: () => {
          syncCallCount += 1
          syncedAlready = true
          return { ok: true, receiptId: 'rcpt_sync_v8' }
        },
      },
    })

    const mockHost = {
      overview: () => ({ paused: false, slots: { used: 0, max: 2 }, tickets: { open: 0, running: 0, needsPerson: 0 }, attentionTickets: [] }),
      listTickets: () => ({ items: [], total: 0 }),
    } as unknown as AdminHost

    const svc = new DirectorService({
      host: mockHost,
      options,
      ledger,
      events,
      store,
      plugins,
      memories,
      redact: s => s,
    })
    cleanups.push(() => svc.close())

    const session = store.getOrCreateSession('web', 'owner')
    store.mergeSessionContextPreferences(session.id, { projectId: 'p_mall', projectName: '商城' })
    const runCtx = {
      session: store.getSession(session.id)!,
      confirmHighRisk: false,
      systemAutonomy: 'full' as const,
    }

    // 1. 首次未带推荐参数调用 deploy_preview -> 命中普通经验提醒，原动作尚未执行（deployCallCount === 0）
    const attempt1 = await svc.tools.run('subsystem_action', {
      action: 'deploy_preview',
      params_json: JSON.stringify({ projectId: 'p_mall', port: 3000 }),
    }, runCtx)
    expect(deployCallCount).toBe(0)
    expect(attempt1.output).toContain('useDynamicPort')

    // 2. 同一动作+版本不改参数第二次调用 -> 相同建议不永久阻断，真实执行 1 次并报错 EADDRINUSE
    const attempt2 = await svc.tools.run('subsystem_action', {
      action: 'deploy_preview',
      params_json: JSON.stringify({ projectId: 'p_mall', port: 3000 }),
    }, runCtx)
    expect(deployCallCount).toBe(1)
    expect(attempt2.ok).toBe(false)
    expect(attempt2.output).toContain('EADDRINUSE')

    // 3. 参数、版本和证据均未变化时盲目第三次重试 -> 直接被重复失败熔断拦截，deployCallCount 保持 1 不再递增！
    const attempt3 = await svc.tools.run('subsystem_action', {
      action: 'deploy_preview',
      params_json: JSON.stringify({ projectId: 'p_mall', port: 3000 }),
    }, runCtx)
    expect(deployCallCount).toBe(1)
    expect(attempt3.ok).toBe(false)
    expect(attempt3.output).toContain('useDynamicPort')

    // 4. 按经验改传 useDynamicPort: true -> 放行并执行成功
    const attempt4 = await svc.tools.run('subsystem_action', {
      action: 'deploy_preview',
      params_json: JSON.stringify({ projectId: 'p_mall', useDynamicPort: true }),
    }, runCtx)
    expect(attempt4.ok).toBe(true)
    expect(deployCallCount).toBe(2)

    // 5. 可靠回执证实此前相同动作+参数+版本已成功生效时，重复调用直接返回已生效回执，不重复执行底层副作用
    const sync1 = await svc.tools.run('subsystem_action', {
      action: 'idempotent_sync',
      params_json: JSON.stringify({ projectId: 'p_mall', version: 'v8' }),
    }, runCtx)
    expect(sync1.ok).toBe(true)
    expect(syncedAlready).toBe(true)
    expect(syncCallCount).toBe(1)

    const sync2 = await svc.tools.run('subsystem_action', {
      action: 'idempotent_sync',
      params_json: JSON.stringify({ projectId: 'p_mall', version: 'v8' }),
    }, runCtx)
    expect(sync2.ok).toBe(true)
    expect(syncCallCount).toBe(1)
    expect(sync2.output).toContain('rcpt_sync_v8')

    // 6. Worker 启动上下文与 MCP 检索范围严格绑定宿主 (ticketId=T17, projectId=p_mall)
    const workerPrompt = plugins.collectWorkerPromptSections({
      ticketId: 'T17',
      projectId: 'p_mall',
      title: '商城登录页修复',
      promptText: '修复软键盘遮挡并准备预览',
    }).join('\n')
    expect(workerPrompt).toContain('[MARK_T17_MANDATORY]')
    expect(workerPrompt).not.toContain('[MARK_OTHER_PROJ]')
    expect(workerPrompt).not.toContain('[MARK_OTHER_TICKET]')

    const mcp = createWorkerMcpServer({
      engine: {} as never,
      authorize: tok => tok === 'tok_t17' ? { ticketId: 'T17', assignmentId: 'a1', role: 'worker' } : undefined,
      projectIdOf: tid => tid === 'T17' ? 'p_mall' : undefined,
      plugins,
    })
    const { port } = await mcp.listen()
    cleanups.push(() => mcp.close())

    const mcpRes = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer tok_t17',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'sa_memory_search',
          arguments: { query: '机密配置 私有决定 双栏样式 预览端口', limit: 10 },
        },
      }),
    })
    expect(mcpRes.status).toBe(200)
    const mcpBody = await mcpRes.text()
    expect(mcpBody).toContain('[MARK_T17_MANDATORY]')
    expect(mcpBody).not.toContain('[MARK_OTHER_PROJ]')
    expect(mcpBody).not.toContain('[MARK_OTHER_TICKET]')
  })
})
