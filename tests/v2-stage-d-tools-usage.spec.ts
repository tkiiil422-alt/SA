import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { defaultOptions, OptionsStore } from '../src/admin/options.ts'
import type { AdminHost } from '../src/admin/host.ts'
import { measureToolModelPayload } from '../src/director/llm.ts'
import { DirectorService, estimateTextTokens } from '../src/director/service.ts'
import { DirectorStore } from '../src/director/store.ts'
import { buildDirectorToolDefinitions } from '../src/director/tool-schemas.ts'
import { EventLog } from '../src/ledger/events.ts'
import { Ledger } from '../src/ledger/ledger.ts'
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

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    try { await fn() } catch { /* ignore */ }
  }
  for (const d of dirs.splice(0)) {
    rmSync(d, { recursive: true, force: true })
  }
})

describe('V2 Stage D: 按任务裁剪工具、未知能力按需发现与真实请求级计量校准（T12）', () => {
  it('按任务裁剪工具分组与 action 枚举（问候/纯改写 0 工具，写周报/只读查询省略 dispatch_ticket），并支持 discover_capabilities 按需展开', async () => {
    const greetTools = buildDirectorToolDefinitions(undefined, {
      compact: true,
      userMessage: '你好',
    })
    expect(greetTools).toHaveLength(0)

    const rewriteTools = buildDirectorToolDefinitions(undefined, {
      compact: true,
      userMessage: '帮我把这段话润色得更简练：今天完成了接口重构和单元测试，整体效果不错。',
    })
    expect(rewriteTools).toHaveLength(0)

    const weeklyTools = buildDirectorToolDefinitions(undefined, {
      compact: true,
      userMessage: '照老规矩写本周总结',
    })
    expect(weeklyTools.some(t => t.name === 'dispatch_ticket')).toBe(false)
    expect(weeklyTools.some(t => t.name === 'high_risk_action')).toBe(false)
    expect(weeklyTools.some(t => t.name === 'host_ops')).toBe(false)
    expect(estimateTextTokens(JSON.stringify(weeklyTools))).toBeLessThan(900)

    const statusQueryTools = buildDirectorToolDefinitions(undefined, {
      compact: true,
      userMessage: '查一下今天有哪些运行中的工单',
      readOnly: true,
    })
    expect(statusQueryTools.map(t => t.name)).toEqual(['platform_query'])
    const queryEnum = (statusQueryTools[0]!.parameters as { properties: { action: { enum: string[] } } }).properties.action.enum
    expect(queryEnum).toContain('tickets_list')
    expect(queryEnum).toContain('discover_capabilities')
    expect(queryEnum).not.toContain('pentest_list')
    expect(estimateTextTokens(JSON.stringify(statusQueryTools))).toBeLessThan(650)

    // 验证模型可通过 platform_query(discover_capabilities) 按需发现首轮未展开的能力并在下一轮解锁
    const dir = makeTempDir('sa-stage-d-discover-')
    const db = new DatabaseSync(':memory:')
    cleanups.push(() => db.close())
    const store = new DirectorStore(db)
    const events = new EventLog(db)
    const ledger = new Ledger(db)
    const opts = defaultOptions({})
    opts.models.providers = [{
      id: 'mock',
      name: 'Mock',
      api: 'openai-completions',
      baseUrl: 'http://127.0.0.1:9',
      apiKey: 'k',
      sessionHeader: '',
      enabled: true,
      models: [{ id: 'm1', label: 'M1', description: '', reasoning: false, vision: false, contextWindow: 64000, maxTokens: 4096, autoPick: true, price: { input: 1, cacheRead: 0.1, output: 2 } }],
    }]
    opts.models.routing.worker = { provider: 'mock', model: 'm1' }
    opts.models.routing.assessor = { ...opts.models.routing.assessor, provider: 'mock', model: 'm1' }
    opts.director.model = { provider: 'mock', model: 'm1' }
    const options = new OptionsStore(join(dir, 'options.json'), opts)

    const stepToolNames: string[][] = []
    let stepIdx = 0
    const svc = new DirectorService({
      host: {
        overview: () => ({ paused: false, slots: { used: 0, max: 2 }, tickets: { open: 0, running: 0, needsPerson: 0 }, attentionTickets: [] }),
        listTickets: () => ({ items: [], total: 0 }),
      } as unknown as AdminHost,
      options,
      ledger,
      events,
      store,
      redact: s => s,
      callTool: async (_target, req) => {
        stepIdx += 1
        stepToolNames.push(req.tools.map(t => t.name))
        if (stepIdx === 1) {
          return {
            ok: true,
            status: 200,
            text: '',
            toolCalls: [{
              id: 'tc_disc',
              name: 'platform_query',
              arguments: { action: 'discover_capabilities', params_json: JSON.stringify({ domain: 'host_ops', keyword: 'podman' }) },
            }],
            latencyMs: 5,
          }
        }
        return {
          ok: true,
          status: 200,
          text: '已按需发现宿主机容器巡检工具能力。',
          toolCalls: [],
          latencyMs: 5,
        }
      },
    })
    cleanups.push(() => svc.close())

    await svc.chat({ channel: 'web', userId: 'owner', text: '帮我看看这个奇怪问题该怎么排查' })
    expect(stepToolNames[0]).not.toContain('host_ops')
    expect(stepToolNames[1]).toContain('host_ops')
  })

  it('T12 预览、裁剪、模型切换降级与重复尝试：预览/检索不增热度，同轮只记 1 次使用，每次真实模型调用均计费，降级不丢强制限制且诊断报告不含私密正文', async () => {
    const dir = makeTempDir('sa-stage-d-t12-')
    const db = new DatabaseSync(':memory:')
    cleanups.push(() => db.close())

    const memories = new MemoryStore(db)
    const skills = new SkillStore(db, join(dir, 'skills'))
    const store = new DirectorStore(db)
    const events = new EventLog(db)
    const ledger = new Ledger(db)

    const habit = memories.save({
      scope: 'user',
      kind: 'preference',
      ownerKey: 'owner',
      effect: 'habit',
      loadWhen: ['always'],
      title: '简洁结论习惯',
      content: '回答保持结论先行 SECRET_PRIVATE_HABIT_TEXT_991',
      pinned: true,
    })
    const mandatory = memories.save({
      scope: 'project',
      kind: 'pitfall',
      projectId: 'p_mall',
      ruleKey: 'release.precheck.mobile',
      effect: 'mandatory',
      loadWhen: ['pre_action', 'task_match'],
      title: '手机端必测红线',
      content: '商城上线前必须测手机端 SECRET_PRIVATE_MANDATORY_882',
      pinned: true,
    })

    const opts = defaultOptions({})
    opts.models.providers = [
      {
        id: 'p-primary',
        name: 'Primary',
        api: 'openai-completions',
        baseUrl: 'http://127.0.0.1:9',
        apiKey: 'k1',
        sessionHeader: '',
        enabled: true,
        models: [{ id: 'm_fail', label: 'MFail', description: '', reasoning: false, vision: false, contextWindow: 64000, maxTokens: 4096, autoPick: true, price: { input: 2, cacheRead: 0.2, output: 4 } }],
      },
      {
        id: 'p-backup',
        name: 'Backup',
        api: 'anthropic-messages',
        baseUrl: 'http://127.0.0.1:9',
        apiKey: 'k2',
        sessionHeader: '',
        enabled: true,
        models: [{ id: 'm_ok', label: 'MOk', description: '', reasoning: false, vision: false, contextWindow: 64000, maxTokens: 4096, autoPick: true, price: { input: 1, cacheRead: 0.1, output: 2 } }],
      },
    ]
    opts.models.routing.worker = { provider: 'p-backup', model: 'm_ok' }
    opts.models.routing.assessor = { ...opts.models.routing.assessor, provider: 'p-backup', model: 'm_ok' }
    opts.director.model = { provider: 'p-primary', model: 'm_fail' }
    const options = new OptionsStore(join(dir, 'options.json'), opts)

    const plugins = new PluginRegistry()
    plugins.register(createMemoryAndSkillsPlugin({ memories, skills, redact: s => s }))

    let modelCallCount = 0
    const fallbackSystems: string[] = []
    const svc = new DirectorService({
      host: {
        overview: () => ({ paused: false, slots: { used: 0, max: 2 }, tickets: { open: 0, running: 0, needsPerson: 0 }, attentionTickets: [] }),
        listTickets: () => ({ items: [], total: 0 }),
      } as unknown as AdminHost,
      options,
      ledger,
      events,
      store,
      plugins,
      memories,
      skills,
      redact: s => s,
      callTool: async (target, req) => {
        modelCallCount += 1
        fallbackSystems.push(req.system)
        // 第 1 次主模型调用失败（但真实到达了上游并产生了输入消耗），触发自动降级至 p_backup/m_ok
        if (req.model === 'm_fail') {
          return {
            ok: false,
            status: 502,
            text: '',
            toolCalls: [],
            error: 'bad_gateway',
            latencyMs: 15,
            usage: { prompt_tokens: 500, completion_tokens: 0, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 500 },
          }
        }
        // 降级模型走 2 步工具循环（验证同一逻辑轮次多步 + 模型切换不重复累加记忆 useCount）
        const hasToolRes = req.messages.some(m => m.role === 'tool')
        if (!hasToolRes) {
          return {
            ok: true,
            status: 200,
            text: '',
            toolCalls: [{
              id: 'tc_mem_q',
              name: 'platform_query',
              arguments: { action: 'memory_search', params_json: JSON.stringify({ query: '手机端', projectId: 'p_mall' }) },
            }],
            latencyMs: 12,
            usage: { prompt_tokens: 600, completion_tokens: 30, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 600 },
          }
        }
        // 第 3 次真实调用故意省略 usage，验证未知用量标记与估算记录
        const measured = measureToolModelPayload(target, req)
        expect(measured.utf8Bytes).toBeGreaterThan(100)
        return {
          ok: true,
          status: 200,
          text: '已完成商城发版前检查。',
          toolCalls: [],
          latencyMs: 10,
        }
      },
    })
    cleanups.push(() => svc.close())

    const session = store.getOrCreateSession('web', 'owner')
    store.mergeSessionContextPreferences(session.id, { projectId: 'p_mall', projectName: '商城' })

    // 1. 状态读取与上下文用量预览绝不增加 useCount
    svc.status()
    svc.getSessionContextUsage(session.id)
    expect(memories.get(habit.id)!.useCount).toBe(0)
    expect(memories.get(mandatory.id)!.useCount).toBe(0)

    // 2. 发起一轮真实对话（内部经历：主模型 502 失败 -> 切换备用模型 -> 工具检索 -> 收口回复，共 3 次真实模型请求）
    const res = await svc.chat({ channel: 'web', userId: 'owner', text: '检查商城发版准备情况' })
    expect(res.reply).toContain('已完成商城发版前检查')
    expect(modelCallCount).toBe(3)

    // 3. 同一逻辑轮次即使发生模型降级切换、多步循环与 memory_search 工具检索，每条入选记忆的 useCount 仅 +1！
    expect(memories.get(habit.id)!.useCount).toBe(1)
    expect(memories.get(mandatory.id)!.useCount).toBe(1)

    // 4. 每次真实模型请求都计入了 Ledger（3 次调用，第 1 次 502 带 usage 也计成本，第 3 次未返回 usage 标记 usageKnown === false 并保存估算输入）
    const recordedCalls = ledger.calls({ limit: 10 })
    expect(recordedCalls).toHaveLength(3)
    expect(recordedCalls.some(c => c.model === 'm_fail' && c.costUsd > 0)).toBe(true)
    const unknownUsageCall = recordedCalls.find(c => c.promptHit === 0 && c.promptMiss === 0)
    expect(unknownUsageCall?.usageKnown).toBe(false)
    expect(unknownUsageCall?.estimatedInputTokens).toBeGreaterThan(0)

    // 5. 模型降级后的请求仍然完整保留了强制约束
    expect(fallbackSystems.every(sys => sys.includes('SECRET_PRIVATE_MANDATORY_882'))).toBe(true)

    // 6. 诊断报告按分区暴露用量与选择原因，但不包含私密记忆正文
    const diag = svc.getLastContextDiagnostics(session.id)!
    expect(diag).toBeDefined()
    expect(diag.tokenMethod).toBe('estimated')
    expect(diag.habitsTokens).toBeGreaterThan(0)
    expect(diag.mandatoryTokens).toBeGreaterThan(0)
    const diagJson = JSON.stringify(diag)
    expect(diagJson).toContain(habit.id)
    expect(diagJson).toContain(mandatory.id)
    expect(diagJson).not.toContain('SECRET_PRIVATE_HABIT_TEXT_991')
    expect(diagJson).not.toContain('SECRET_PRIVATE_MANDATORY_882')
  })
})