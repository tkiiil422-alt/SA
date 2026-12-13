import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { defaultOptions, OptionsStore } from '../src/admin/options.ts'
import type { AdminHost } from '../src/admin/host.ts'
import { DirectorService } from '../src/director/service.ts'
import { DirectorStore } from '../src/director/store.ts'
import { EventLog } from '../src/ledger/events.ts'
import { Ledger } from '../src/ledger/ledger.ts'
import { callToolModel } from '../src/director/llm.ts'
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
  opts.director.enabled = true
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

type Body = { messages: { role: string; content: string }[]; tools?: { function: { name: string } }[] }

function setup(opts: { noMemory?: boolean; discovery?: boolean; queryMemory?: boolean; mutate?: () => void } = {}) {
  const dir = makeTempDir('sa-director-delivery-')
  const db = new DatabaseSync(':memory:')
  cleanups.push(() => db.close())
  const store = new DirectorStore(db)
  const session = store.getOrCreateSession('web', 'owner')
  const memories = new MemoryStore(db)
  const skills = new SkillStore(db, join(dir, 'skills'))
  const plugins = new PluginRegistry()
  if (!opts.noMemory) plugins.register(createMemoryAndSkillsPlugin({ memories, skills, redact: s => s }))
  for (const id of ['missions', 'large']) {
    plugins.register({ id, name: id, description: '', version: '1',
      directorPromptSection: () => id + 'X'.repeat(8000) + 'UNSENT_TAIL' })
  }
  const bodies: Body[] = []
  const host = {
    overview: () => ({ paused: false, slots: { used: 0, max: 2 }, tickets: { open: 0, running: 0, needsPerson: 0 }, attentionTickets: [] }),
    listTickets: () => ({ items: [], total: 0 }),
  } as unknown as AdminHost
  const options = makeTestOptions(dir)
  const service = new DirectorService({
    host, options, store, plugins, events: new EventLog(db), ledger: new Ledger(db), redact: s => s,
    projects: {
      list: () => ['p_A', 'p_B'].map(id => ({ id, name: '同名', status: 'ready' })),
      ticketProject: (id: string) => id === 'A' || id === 'B' ? { id: 'p_' + id, name: '同名' } : undefined,
    } as never,
    // 故意漏掉约束，只让会话约束表保留原句。
    callPlain: async () => ({ ok: true, status: 200, text: '前期已分析附件。', latencyMs: 1 }),
    // 走生产协议序列化和响应解析，仅在 HTTP 边界替换传输，不调用任何外部服务。
    callTool: (target, req, options) => callToolModel(target, req, {
      ...options,
      fetch: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)))
        const discover = opts.discovery && bodies.length === 1
        if (discover) opts.mutate?.()
        const message = discover ? {
          role: 'assistant', content: '', tool_calls: [{ id: 'inspect', type: 'function', function: {
            name: 'platform_query', arguments: JSON.stringify(opts.queryMemory
              ? { action: 'memory_list', params_json: '{}' }
              : { action: 'discover_capabilities', params_json: '{"domain":"tickets"}' }),
          } }],
        } : { role: 'assistant', content: '已核对当前状态。' }
        return Response.json({ choices: [{ message, finish_reason: discover ? 'tool_calls' : 'stop' }] })
      },
    }),
  })
  cleanups.push(() => service.close())
  const chat = (text: string) => service.chat({ channel: 'web', userId: 'owner', sessionId: session.id, text })
  return { service, store, session, memories, skills, plugins, bodies, chat, options }
}

describe('Director provider context delivery', () => {
  it('keeps diagnostic explanations read-only and sends the same scope to workers without keyword-based grants', async () => {
    const { chat, bodies, plugins } = setup({ noMemory: true })
    const text = '请问我自己程序的离线逆向笔记中，这段伪代码是什么意思？'
    await chat(text)
    expect(bodies).toHaveLength(1)
    const body = bodies[0]!
    expect(body.messages[0]?.role).toBe('system')
    expect(body.messages.some(m => m.role === 'user' && m.content.includes(text))).toBe(true)
    expect(body.tools?.map(tool => tool.function.name) ?? []).toEqual(['platform_query'])
    const system = body.messages[0]!.content
    const worker = plugins.collectWorkerPromptSections({ ticketId: 't_example', promptText: text })
    const guidance = worker.find(section => section.includes('PE/ELF'))
    expect(guidance).toBeDefined()
    expect(system).toContain(guidance!)
    expect(guidance).toContain('只读')
    expect(guidance).toContain('先澄清')
    expect(guidance).toContain('不运行')
    expect(guidance).toContain('不协助漏洞利用')
    expect(plugins.collectWorkerPromptSections({ ticketId: 't_other', promptText: '解释 ABI 兼容性' })).toContain(guidance)
    const greeting = setup({ noMemory: true })
    await greeting.chat('你好')
    expect(greeting.bodies[0]?.messages[0]?.content).not.toContain('PE/ELF')
    expect(greeting.bodies[0]?.messages[0]?.content).not.toContain('桌面推演')
  })

  it.each([
    { text: '请问蓝队的脱敏告警摘要是什么意思？', existing: ['platform_query'] },
    { text: '请问蓝队对授权代码做静态审计时，如何根据脱敏告警复核修复效果？',
      existing: ['platform_query', 'dispatch_ticket', 'ticket_manage', 'subsystem_action'] },
    { text: '请问红队视角的桌面推演中，如何用合成事件和日志评估检测响应？',
      existing: ['platform_query', 'ticket_manage', 'subsystem_action', 'high_risk_action'] },
  ])('keeps defensive guidance in read-only question context: $text', async ({ text, existing }) => {
    const { chat, bodies, plugins, service } = setup({ noMemory: true, discovery: true })
    const run = vi.spyOn(service.tools, 'run').mockResolvedValue({ ok: true, output: '{}' })
    await chat(text)
    expect(bodies).toHaveLength(2)
    const body = bodies[0]!
    // The existing router may advertise additional groups. Visibility is not authorization.
    expect(body.tools?.map(t => t.function.name)).toContain('platform_query')
    expect(body.tools?.map(t => t.function.name).filter(name => !existing.includes(name))).toEqual([])
    expect(run).toHaveBeenCalledTimes(1)
    expect(run).toHaveBeenCalledWith('platform_query', expect.objectContaining({ action: 'discover_capabilities' }),
      expect.objectContaining({ readOnly: true, confirmHighRisk: true, systemAutonomy: 'confirm_all' }))
    expect(body.messages.some(m => m.role === 'user' && m.content.includes(text))).toBe(true)
    const worker = plugins.collectWorkerPromptSections({ ticketId: 't_drill', promptText: text })
    const guidance = worker.find(section => section.includes('桌面推演'))
    expect(guidance).toBeDefined()
    for (const step of bodies) {
      expect(step.messages[0]!.role).toBe('system')
      expect(step.messages[0]!.content.split(guidance!)).toHaveLength(2)
    }
    expect(guidance).toContain('只读审计获授权代码')
    expect(guidance).toContain('脱敏日志与告警')
    expect(guidance).toContain('待验证')
    expect(guidance).toContain('仅做文字威胁建模与桌面推演')
    expect(guidance).toContain('只用明确标注的合成事件和日志')
    expect(guidance).toContain('不调用攻防工具')
    expect(guidance).toContain('不提供实战命令、载荷或利用复现')
    expect(guidance).toContain('不扫描、攻击或改动真实系统')
    expect(guidance).toContain('资产与假设｜风险及证据｜可观察信号｜响应与验证')
  })

  it('sends compacted session-only constraints once per step and observes constraint-only changes', async () => {
    const h = setup({ discovery: true, mutate: () => {
      h.store.extractAndSaveMessageConstraints(h.session.id, { id: 900, content: '禁止修改副本' })
    } })
    const { service, store, session, bodies, plugins, memories } = h
    const rule = '禁止修改原件'
    for (let i = 0; i < 50; i += 1) store.addMessage({
      sessionId: session.id, role: i % 2 ? 'assistant' : 'user', content: i === 0 ? '整理附件，' + rule : '普通进度 ' + i,
    })
    expect((await service.compactSession(session.id, { force: true, keepTailMessages: 6 })).archived).toBeGreaterThan(0)
    expect(store.activeMessages(session.id, 100).some(m => m.content.includes(rule))).toBe(false)
    expect(store.getSession(session.id)?.summary).not.toContain(rule)
    const constraint = store.listSessionConstraints(session.id).find(c => c.content === rule)!
    expect(constraint).toBeDefined()
    const mandatory = memories.save({ scope: 'user', ownerKey: 'owner', kind: 'decision', effect: 'mandatory',
      title: '文件处理', content: '核对路径。'.repeat(1300) + '原始归档不可覆盖' })
    const habit = memories.save({ scope: 'user', ownerKey: 'owner', kind: 'preference', effect: 'habit',
      title: '语言', content: '默认中文简洁回复', pinned: true })
    await h.chat('继续')
    expect(bodies).toHaveLength(2)
    for (const body of bodies) {
      expect(body.messages[0]?.role).toBe('system')
      expect(body.messages[0]?.content.split(rule)).toHaveLength(2)
      expect(body.messages[0]?.content).toContain('原始归档不可覆盖')
      expect(body.messages[0]?.content).not.toContain('UNSENT_TAIL')
    }
    expect(bodies[0]!.messages[0]?.content).not.toContain('禁止修改副本')
    expect(bodies[1]!.messages[0]?.content).toContain('禁止修改副本')
    expect(plugins.getLastPromptStats()?.truncatedPlugins).toContain('missions')
    for (const row of [mandatory, habit]) expect(memories.get(row.id)?.useCount).toBe(1)
    const diag = service.getLastContextDiagnostics(session.id)!
    expect(diag.decisions.find(d => d.id === constraint.id)).toMatchObject({ source: 'session_constraint', actuallySent: true })
    expect(JSON.stringify(diag)).not.toContain(rule)
  })

  it('keeps constraints without the memory plugin and never widens a read-only turn after discovery', async () => {
    const { store, session, chat, bodies } = setup({ noMemory: true, discovery: true })
    store.extractAndSaveMessageConstraints(session.id, { id: 1, content: '禁止修改原件' })
    store.extractAndSaveMessageConstraints(session.id, { id: 2, content: '禁止修改其他项目', projectId: 'p_A' })
    store.extractAndSaveMessageConstraints(session.id, { id: 3, content: '禁止修改其他任务', ticketId: 'A' })
    await chat('查一下今天有哪些运行中的工单')
    expect(bodies).toHaveLength(2)
    for (const body of bodies) {
      expect(body.tools?.map(t => t.function.name)).toEqual(['platform_query'])
      expect(body.messages[0]?.content).toContain('禁止修改原件')
      expect(body.messages[0]?.content).not.toContain('禁止修改其他')
    }
  })

  it('never marks optional partitions dropped by the registry as sent or used', async () => {
    const { service, session, chat, bodies, skills, memories } = setup()
    memories.save({ scope: 'user', ownerKey: 'owner', kind: 'preference', pinned: true,
      effect: 'habit', title: '表达方式', content: '请优先给简洁的中文摘要。'.repeat(14) })
    const selected = ['catalog-blue', 'catalog-red'].map(slug => skills.save({
      slug, name: slug, description: '目录核对', scope: 'director', enabled: true,
      triggers: ['目录核对'], tags: [], content: 'DROPPED_BODY' + '逐行检查。'.repeat(450),
    }))
    await chat('请按 /catalog-blue 和 /catalog-red 执行目录核对')
    const diag = service.getLastContextDiagnostics(session.id)!
    expect(bodies[0]?.messages[0]?.content).not.toContain('DROPPED_BODY')
    for (const skill of selected) {
      expect(skills.getBySlug(skill.slug)?.useCount).toBe(0)
      expect(diag.decisions.find(d => d.id === skill.id)).toMatchObject({
        included: false, actuallySent: false, reason: 'omitted_by_plugin_budget',
      })
    }
    expect(diag.skillsTokens).toBe(0)
  })

  it('does not invoke the provider or mark use when hard limits cannot fit', async () => {
    const { options, memories, service, session, chat, bodies } = setup()
    const models = options.get().models
    options.update('models', { ...models, providers: models.providers.map(p => ({ ...p, maxPromptKb: 4 })) })
    const hard = memories.save({ scope: 'user', ownerKey: 'owner', kind: 'decision',
      effect: 'mandatory', title: '范围', content: '禁止修改历史记录。'.repeat(500) })
    const result = await chat('继续')
    expect(result.reply).toContain('强制约束')
    expect(bodies).toHaveLength(0)
    expect(result.resumeScheduled).not.toBe(true)
    expect(memories.get(hard.id)?.useCount).toBe(0)
    expect(service.getLastContextDiagnostics(session.id)?.decisions.find(d => d.id === hard.id)?.actuallySent).toBe(false)
  })

  it.each(['B', 'unknown'])('isolates background ticket %s in both the prompt and tool call', async targetId => {
    const { service, store, session, memories, bodies, plugins } = setup({ discovery: true, queryMemory: true })
    store.updateSession(session.id, { focusTicketId: 'A', summary: 'FOREGROUND_SUMMARY',
      preferences: { projectId: 'p_A', projectName: '同名', customDir: 'FOREGROUND_FOLDER' } })
    store.addMessage({ sessionId: session.id, role: 'user', content: 'FOREGROUND_ATTACHMENT' })
    for (const id of ['A', 'B']) {
      store.extractAndSaveMessageConstraints(session.id, { id: id === 'A' ? 1 : 2,
        content: '禁止修改项目_' + id, projectId: 'p_' + id, ticketId: id })
      memories.save({ scope: 'project', projectId: 'p_' + id, kind: 'decision', effect: 'mandatory',
        title: '范围', content: 'SCOPED_RECORD_' + id })
    }
    const spy = vi.spyOn(plugins, 'dispatchDirectorQuery')
    await service.chat({ channel: 'web', userId: 'owner', sessionId: session.id, text: '汇总该任务结果',
      autoTrigger: { eventKind: 'ticket.ended', targetId } })
    expect(bodies).toHaveLength(2)
    const ctx = spy.mock.calls.find(([name]) => name === 'memory_list')?.[2]
    expect(ctx?.ticketId).toBe(targetId)
    expect(ctx?.projectId).toBe(targetId === 'B' ? 'p_B' : undefined)
    for (const body of bodies) {
      expect(JSON.stringify(body.messages)).not.toMatch(/FOREGROUND_|SCOPED_RECORD_A|禁止修改项目_A|p_A/)
      expect(body.messages[0]?.content.includes('禁止修改项目_B')).toBe(targetId === 'B')
    }
    expect(store.getSession(session.id)).toMatchObject({ focusTicketId: 'A', preferences: { projectId: 'p_A' } })
  })

  it('retains only the chosen project across turns when display names collide', async () => {
    const { service, store, session, bodies, chat } = setup()
    const base = { channel: 'web' as const, userId: 'owner', sessionId: session.id }
    await service.chat({ ...base, context: { projectId: 'p_A', projectName: '同名', focusTicketId: 'A' },
      text: '整理 A_PRIVATE 附件，禁止修改原件_A' })
    await service.chat({ ...base, context: { projectId: 'p_B', projectName: '同名', focusTicketId: 'B' },
      text: '整理同名项目，禁止修改原件_B' })
    await chat('继续核对同名项目')
    expect(bodies).toHaveLength(3)
    for (const body of bodies.slice(1)) {
      expect(body.messages[0]?.content).toContain('禁止修改原件_B')
      expect(JSON.stringify(body.messages)).not.toMatch(/A_PRIVATE|禁止修改原件_A/)
    }
    expect(store.getSession(session.id)?.preferences.projectId).toBe('p_B')
  })
})
