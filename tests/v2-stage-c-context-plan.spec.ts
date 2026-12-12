import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { defaultOptions, OptionsStore } from '../src/admin/options.ts'
import type { AdminHost } from '../src/admin/host.ts'
import { planDirectorContext } from '../src/director/context-plan.ts'
import { DirectorService, estimateTextTokens } from '../src/director/service.ts'
import { DirectorStore } from '../src/director/store.ts'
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

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0
  let count = 0
  let idx = 0
  while ((idx = haystack.indexOf(needle, idx)) !== -1) {
    count += 1
    idx += needle.length
  }
  return count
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

describe('V2 Stage C: 按需加载、分区 Token 预算、跨来源统一去重与技能按需发现（T01/T02/T03/T10）', () => {
  it('T01 + T02 + T03：问候零无关注入且不扫技能库、“手机端验证”跨来源唯一去重、“照老规矩写本周总结”别名命中且排除高频无关技能', async () => {
    const dir = makeTempDir('sa-stage-c-t01-03-')
    const db = new DatabaseSync(':memory:')
    cleanups.push(() => db.close())

    const memories = new MemoryStore(db)
    const skills = new SkillStore(db, join(dir, 'skills'))
    const store = new DirectorStore(db)
    const events = new EventLog(db)
    const ledger = new Ledger(db)
    const options = makeTestOptions(dir)

    // 按方案第二章预置测试数据（每条附带唯一标记，且不出现在用户原文中）
    memories.save({
      scope: 'user',
      kind: 'preference',
      ownerKey: 'owner',
      ruleKey: 'global.reply_language',
      effect: 'habit',
      loadWhen: ['always'],
      title: '语言习惯',
      content: '默认用中文简洁回答 [MARK_LANG_ZH]',
      pinned: true,
    })
    memories.save({
      scope: 'project',
      kind: 'pitfall',
      projectId: 'p_mall',
      effect: 'advisory',
      loadWhen: ['pre_action', 'task_match'],
      taskType: 'verification',
      title: '商城发版前手机验证',
      content: '商城发版前先测手机端软键盘与按钮遮挡 [MARK_MALL_MOBILE]',
      pinned: true,
    })
    memories.save({
      scope: 'user',
      kind: 'decision',
      ownerKey: 'owner',
      ruleKey: 'weekly_report.item_count',
      taskType: 'weekly_report',
      effect: 'preference',
      loadWhen: ['task_match'],
      title: '周报条数要求',
      content: '周报只写三条核心结论 [MARK_WEEKLY_3]',
      pinned: true, // 即使置顶，也只能在周报场景出现！
    })
    memories.save({
      scope: 'user',
      kind: 'preference',
      ownerKey: 'owner',
      ruleKey: 'weekly_report.first_item',
      taskType: 'weekly_report',
      effect: 'preference',
      loadWhen: ['task_match'],
      title: '周报风险排序',
      content: '周报风险放第一条 [MARK_WEEKLY_RISK_FIRST]',
    })
    const invoiceSkill = skills.save({
      slug: 'invoice-audit',
      name: '发票复核',
      description: '财务增值税发票抬头与税号核验 [MARK_SKILL_INVOICE]',
      scope: 'director',
      triggers: ['发票', '报销核验'],
      tags: ['finance'],
      content: '步骤 1：核对发票代码与税号 [MARK_SKILL_INVOICE_BODY]',
      enabled: true,
    })
    // 故意把无关发票技能刷成高频使用（useCount=50），验证仅有高使用次数绝不视为匹配
    for (let i = 0; i < 50; i += 1) skills.markUsed([invoiceSkill.id])

    const plugins = new PluginRegistry()
    plugins.register(createMemoryAndSkillsPlugin({ memories, skills, redact: s => s }))

    const capturedRequests: Array<{ system: string; messages: unknown[]; tools: unknown[] }> = []
    const mockHost = {
      overview: () => ({ paused: false, slots: { used: 0, max: 2 }, tickets: { open: 1, running: 1, needsPerson: 0 }, attentionTickets: [] }),
      listTickets: () => ({
        items: [{ id: 'tk_snap_1', title: '全局快照工单 [MARK_LIVE_SNAP]', status: 'open', stage: 'working', needsPerson: false, createdAt: '', updatedAt: '', costUsd: 0 }],
        total: 1,
      }),
    } as unknown as AdminHost

    const svc = new DirectorService({
      host: mockHost,
      options,
      ledger,
      events,
      store,
      plugins,
      memories,
      skills,
      redact: s => s,
      callTool: async (_target, req) => {
        capturedRequests.push({
          system: req.system,
          messages: [...req.messages],
          tools: [...req.tools],
        })
        return { ok: true, status: 200, text: '收到。', toolCalls: [], latencyMs: 5 }
      },
    })
    cleanups.push(() => svc.close())

    const sess = store.getOrCreateSession('web', 'owner')
    store.updateSession(sess.id, { summary: '早期旧任务摘要内容 [MARK_OLD_SUMMARY]' })

    // 1. T01：“你好”走模型路径 -> 常驻语言习惯恰好出现 1 次；周报、发布经验、发票技能、旧任务摘要、全局快照均为 0；不扫描完整技能库
    const skillListSpy = vi.spyOn(skills, 'list')
    await svc.chat({ channel: 'web', userId: 'owner', text: '你好' })
    expect(skillListSpy).not.toHaveBeenCalled()
    skillListSpy.mockRestore()

    const req1 = capturedRequests.at(-1)!
    expect(countOccurrences(req1.system, '[MARK_LANG_ZH]')).toBe(1)
    expect(req1.system).not.toContain('[MARK_WEEKLY_3]')
    expect(req1.system).not.toContain('[MARK_WEEKLY_RISK_FIRST]')
    expect(req1.system).not.toContain('[MARK_MALL_MOBILE]')
    expect(req1.system).not.toContain('发票复核')
    expect(req1.system).not.toContain('[MARK_SKILL_INVOICE]')
    expect(req1.system).not.toContain('[MARK_OLD_SUMMARY]')
    expect(req1.system).not.toContain('[MARK_LIVE_SNAP]')

    // 2. T02：绑定商城项目后输入“手机端验证”，且历史消息与旧摘要也含有该条提醒 -> 最终发送请求中该有效提醒仅保留 1 份，且无周报规则
    store.mergeSessionContextPreferences(sess.id, { projectId: 'p_mall', projectName: '商城' })
    store.updateSession(sess.id, {
      summary: '摘要记录：商城发版前先测手机端软键盘与按钮遮挡 [MARK_MALL_MOBILE]',
    })
    store.addMessage({
      sessionId: sess.id,
      role: 'tool',
      toolCallId: 'old_tc',
      toolName: 'platform_query',
      content: '商城发版前先测手机端软键盘与按钮遮挡 [MARK_MALL_MOBILE]',
    })
    await svc.chat({ channel: 'web', userId: 'owner', text: '帮我准备商城项目的手机端验证工作' })
    const req2 = capturedRequests.at(-1)!
    const fullPayload2 = `${req2.system}\n${JSON.stringify(req2.messages)}`
    expect(countOccurrences(req2.system, '[MARK_MALL_MOBILE]')).toBe(1)
    expect(countOccurrences(fullPayload2, '[MARK_MALL_MOBILE]')).toBe(1)
    expect(req2.system).not.toContain('[MARK_WEEKLY_3]')
    expect(req2.system).not.toContain('发票复核')

    // 3. T03：切换到普通写作“照老规矩写本周总结”（未提“周报”二字，通过任务别名命中） -> 自动带入条数与风险排序，不出现发票技能与商城发版经验
    store.mergeSessionContextPreferences(sess.id, { projectId: '', projectName: '' })
    await svc.chat({ channel: 'web', userId: 'owner', text: '照老规矩写本周总结' })
    const req3 = capturedRequests.at(-1)!
    expect(countOccurrences(req3.system, '[MARK_WEEKLY_3]')).toBe(1)
    expect(countOccurrences(req3.system, '[MARK_WEEKLY_RISK_FIRST]')).toBe(1)
    expect(req3.system).not.toContain('[MARK_MALL_MOBILE]')
    expect(req3.system).not.toContain('发票复核')
    expect(req3.system).not.toContain('[MARK_SKILL_INVOICE]')
  })

  it('T10：150 条个人习惯 + 25 项技能 + 6 条适用强制限制下：常驻习惯 <= 400 token、强制限制不因可选额度丢失、点名某技能仅加载该技能片段且不重复列目录、裁剪项不记使用', () => {
    const dir = makeTempDir('sa-stage-c-t10-')
    const db = new DatabaseSync(':memory:')
    cleanups.push(() => db.close())

    const memories = new MemoryStore(db)
    const skills = new SkillStore(db, join(dir, 'skills'))
    const store = new DirectorStore(db)
    const session = store.getOrCreateSession('web', 'owner')
    store.mergeSessionContextPreferences(session.id, { projectId: 'p_core', projectName: '核心网关' })

    // 1. 写入 150 条跨任务个人习惯（若不裁剪远超 400 token）
    const habitIds: string[] = []
    for (let i = 0; i < 150; i += 1) {
      const m = memories.save({
        scope: 'user',
        kind: 'preference',
        ownerKey: 'owner',
        effect: 'habit',
        loadWhen: ['always'],
        title: `通用表达习惯_${i}`,
        content: `通用回答习惯规则编号 HABIT_ITEM_${i}：输出技术结论时保持段落短促清晰，编号标记 H_${i}。`,
        pinned: i < 10,
      })
      habitIds.push(m.id)
    }

    // 2. 写入 6 条当前项目适用的强制限制（超过常规可选记忆 4 条上限，但必须全部保底保留！）
    const mandatoryMarkers: string[] = []
    for (let i = 1; i <= 6; i += 1) {
      const marker = `[MANDATORY_CORE_RULE_${i}]`
      mandatoryMarkers.push(marker)
      memories.save({
        scope: 'project',
        kind: 'pitfall',
        projectId: 'p_core',
        ruleKey: `core.mandatory.rule_${i}`,
        effect: 'mandatory',
        loadWhen: ['pre_action', 'task_match'],
        title: `核心网关强制红线 #${i}`,
        content: `执行核心网关变更有强制前置规则 ${i} ${marker}`,
        pinned: true,
      })
    }

    // 3. 写入 10 条同任务可选记忆（测试可选记忆 <= 4 条、<= 600 token 且被裁掉的不增加 useCount）
    const optionalIds: string[] = []
    for (let i = 0; i < 10; i += 1) {
      const m = memories.save({
        scope: 'project',
        kind: 'decision',
        projectId: 'p_core',
        taskType: 'coding',
        effect: 'preference',
        title: `网关路由历史约定_${i}`,
        content: `处理网关路由代理转发优化时的可选参考经验片段 OPT_MEM_${i}，附带参数调优背景说明与观测指标细节描述。`,
      })
      optionalIds.push(m.id)
    }

    // 4. 写入 25 项技能
    for (let i = 1; i <= 25; i += 1) {
      const slug = `ops-skill-${String(i).padStart(2, '0')}`
      skills.save({
        slug,
        name: `网关运维技能_${i}`,
        description: `处理第 ${i} 类网关路由配置与排查的 SOP`,
        scope: 'director',
        triggers: [`网关触发词_${i}`],
        tags: [`gw_tag_${i}`],
        content: `## ${slug} 执行步骤\n1. 校验网关路由配置项 #${i}\n2. 运行连通性自检 #${i}\n` + '附加步骤说明文字。'.repeat(40),
        enabled: true,
      })
    }

    // 先做一次 preview 规划（recordUse: false）：所有记忆和技能的 useCount 必须保持 0
    const previewPlan = planDirectorContext({
      userMessage: '请按 /ops-skill-08 处理网关路由代理转发优化',
      channel: 'web',
      userId: 'owner',
      session: store.getSession(session.id)!,
      memories,
      skills,
      store,
      recordUse: false,
    })
    expect(habitIds.every(id => memories.get(id)!.useCount === 0)).toBe(true)
    expect(optionalIds.every(id => memories.get(id)!.useCount === 0)).toBe(true)
    expect(skills.getBySlug('ops-skill-08')!.useCount).toBe(0)

    // 正式规划（recordUse: true）
    const plan = planDirectorContext({
      userMessage: '请按 /ops-skill-08 处理网关路由代理转发优化',
      channel: 'web',
      userId: 'owner',
      session: store.getSession(session.id)!,
      memories,
      skills,
      store,
      recordUse: true,
    })

    // 断言 1：常驻个人习惯完整分区文本严格 <= 400 token
    expect(plan.report.habitsTokens).toBeLessThanOrEqual(400)
    if (plan.sections.habitsSection) {
      expect(estimateTextTokens(plan.sections.habitsSection)).toBeLessThanOrEqual(400)
    }

    // 断言 2：本轮可选记忆完整分区文本严格 <= 600 token 且最多 4 条
    expect(plan.report.optionalMemoryTokens).toBeLessThanOrEqual(600)
    expect(plan.selectedOptionalIds.length).toBeLessThanOrEqual(4)
    if (plan.sections.optionalMemoriesSection) {
      expect(estimateTextTokens(plan.sections.optionalMemoriesSection)).toBeLessThanOrEqual(600)
    }

    // 断言 3：全部 6 条适用强制限制完整保留，绝不因 150 条习惯或可选 4 条上限丢失
    for (const marker of mandatoryMarkers) {
      expect(plan.sections.mandatorySection).toContain(marker)
    }

    // 断言 4：明确点名 /ops-skill-08 时，仅加载该 1 项技能必要片段，且不重复出现在 L1 目录索引中
    expect(plan.selectedSkillSlugs).toEqual(['ops-skill-08'])
    expect(plan.sections.skillsBodySection).toContain('ops-skill-08')
    expect(plan.sections.skillsBodySection).not.toContain('ops-skill-01')
    expect(plan.sections.skillsIndexSection).toBe('')

    // 断言 5：只有最终进入上下文的条目 useCount === 1，被预算裁掉的习惯与可选记忆 useCount 仍为 0！
    const usedHabits = habitIds.filter(id => memories.get(id)!.useCount > 0)
    const droppedHabits = habitIds.filter(id => !plan.selectedHabitIds.includes(id))
    expect(usedHabits.length).toBe(plan.selectedHabitIds.length)
    expect(droppedHabits.length).toBeGreaterThan(130)
    expect(droppedHabits.every(id => memories.get(id)!.useCount === 0)).toBe(true)

    const droppedOptionals = optionalIds.filter(id => !plan.selectedOptionalIds.includes(id))
    expect(droppedOptionals.length).toBeGreaterThanOrEqual(6)
    expect(droppedOptionals.every(id => memories.get(id)!.useCount === 0)).toBe(true)
    expect(skills.getBySlug('ops-skill-08')!.useCount).toBe(1)
    expect(skills.getBySlug('ops-skill-01')!.useCount).toBe(0)
  })
})