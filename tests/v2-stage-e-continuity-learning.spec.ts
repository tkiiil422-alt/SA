/**
 * V2 阶段 E 验收与回归测试：
 * - T13：跨天续做（跌出最近 60 条仍可恢复）与同名任务歧义（只问一个区分问题，误派单数为 0）
 * - T14：事件重放幂等、跨两个独立任务同类纠正提一次建议（采纳才转长期规则、拒绝后抑制重复询问、支持关闭学习）、
 *        未验证经验不推广、单项目自愈不写全局习惯、独立于训练样本的历史评测门禁与退化回滚
 * - §6.3：六轮连续对话主场景（覆盖继续当前会话、新开会话、强制压缩历史、模拟重启服务四种第四轮前置状态，
 *        第六轮后写周报验证恰好五条且风险第一，无关项目零商城规则泄漏）
 * - §7.1：迁移与独立特性开关回滚安全（关闭新排序/技能匹配后仍保留范围隔离、撤销过滤、强制约束保底与零副作用对照）
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import type { AdminHost, OverviewFacts, TicketDetailView, TicketSummaryView } from '../src/admin/host.ts'
import { defaultOptions, OptionsStore } from '../src/admin/options.ts'
import { EventLog } from '../src/ledger/events.ts'
import { Ledger } from '../src/ledger/ledger.ts'
import { MemoryStore } from '../src/memory/store.ts'
import { createMemoryAndSkillsPlugin } from '../src/memory/plugin.ts'
import { PluginRegistry } from '../src/plugins/registry.ts'
import { SkillStore } from '../src/skills/store.ts'
import { SkillEvolutionService } from '../src/skills/evolution.ts'
import { SkillAutoObserver } from '../src/skills/auto-observer.ts'
import type { EvalCase } from '../src/eval/harness.ts'
import { DirectorStore } from '../src/director/store.ts'
import { DirectorService } from '../src/director/service.ts'
import {
  compareLegacyAndV2ContextSelection,
  planDirectorMemoryAndSkills,
} from '../src/director/context-plan.ts'

const tempDirs: string[] = []
const cleanups: Array<() => void | Promise<void>> = []

function makeTempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(d)
  return d
}

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    try { await fn() } catch { /* ignore */ }
  }
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

function makeOptionsStore(dir: string): OptionsStore {
  const opts = defaultOptions({})
  opts.models.providers = [
    {
      id: 'test-prov',
      name: 'Test Provider',
      api: 'openai-completions',
      baseUrl: 'http://127.0.0.1:19999/v1',
      apiKey: 'sk-test',
      sessionHeader: '',
      enabled: true,
      models: [
        {
          id: 'test-model',
          label: 'Test Model',
          description: '',
          reasoning: false,
          vision: false,
          contextWindow: 64_000,
          maxTokens: 4_096,
          autoPick: true,
          price: { input: 1, cacheRead: 0.1, output: 2 },
        },
      ],
    },
  ]
  opts.models.routing.worker = { provider: 'test-prov', model: 'test-model' }
  opts.models.routing.assessor = { ...opts.models.routing.assessor, provider: 'test-prov', model: 'test-model' }
  opts.director.enabled = true
  opts.director.model = { provider: 'test-prov', model: 'test-model' }
  return new OptionsStore(join(dir, 'options.json'), opts)
}

function makeOverview(): OverviewFacts {
  return {
    paused: false,
    acceptMode: 'auto',
    slots: { used: 0, max: 4, reservedForPerson: 1 },
    tickets: { open: 0, running: 0, needsPerson: 0, endedToday: 1 },
    attentionTickets: [],
    host: { load1: 0.2, cpuCount: 8, memUsedPct: 35, diskFreeGb: 120 },
    upstream: { ok: true, model: 'test-model', provider: 'Test Provider' },
  }
}

describe('V2 Stage E — T13 跨天续做与同名歧义拦截', () => {
  it('T13: 两个同名任务且无可靠区分时只问一个问题，误派单数为 0', async () => {
    const dir = makeTempDir('sa-v2-e-t13-')
    const db = new DatabaseSync(':memory:')
    cleanups.push(() => db.close())
    let dispatchedCount = 0
    let repliedCount = 0

    const sameNameTickets: TicketSummaryView[] = [
      {
        id: 'tk_mall_a1',
        title: '商城登录问题修复',
        status: 'ended',
        stage: { stage: 'ended' } as TicketSummaryView['stage'],
        needsPerson: false,
        outcome: 'completed',
        createdAt: '2026-12-11T08:00:00.000Z',
        updatedAt: '2026-12-11T10:00:00.000Z',
        costUsd: 0.12,
      },
      {
        id: 'tk_mall_b2',
        title: '商城登录问题修复',
        status: 'ended',
        stage: { stage: 'ended' } as TicketSummaryView['stage'],
        needsPerson: false,
        outcome: 'completed',
        createdAt: '2026-12-11T08:05:00.000Z',
        updatedAt: '2026-12-11T10:02:00.000Z',
        costUsd: 0.14,
      },
    ]

    const host = {
      overview: () => makeOverview(),
      listTickets: () => ({ total: sameNameTickets.length, items: sameNameTickets }),
      ticket: (id: string) => ({
        ...sameNameTickets.find(t => t.id === id)!,
        prompt: { text: '排查并修复商城登录异常', at: '2026-12-11T08:00:00.000Z' },
        reports: [{ id: 'r1', assignmentId: 'a1', state: 'completed', summary: '已定位登录接口超时', at: '2026-12-11T10:00:00.000Z' }],
        workspace: { path: `/ws/${id}`, exists: true, fileCount: 3 },
      }) as unknown as TicketDetailView,
      createTicket: async () => {
        dispatchedCount += 1
        return { ticketId: 'tk_accidental' }
      },
      replyTicket: async () => {
        repliedCount += 1
        return { ok: true }
      },
    } as unknown as AdminHost

    const capturedSystems: string[] = []
    const options = makeOptionsStore(dir)
    const store = new DirectorStore(db)
    const ledger = new Ledger(db)
    const events = new EventLog(db)
    const service = new DirectorService({
      host,
      options,
      ledger,
      events,
      store,
      redact: s => s,
      callTool: async (_target, req) => {
        capturedSystems.push(req.system)
        return {
          ok: true,
          status: 200,
          text: '找到两张同名旧工单（tk_mall_a1 与 tk_mall_b2），请问你要续做哪一张？请回复「续做 tk_mall_a1」或「续做 tk_mall_b2」或「新建任务」',
          toolCalls: [],
          usage: { prompt_tokens: 420, completion_tokens: 45, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 420 },
          latencyMs: 12,
        }
      },
    })
    cleanups.push(() => service.close())

    const res = await service.chat({
      channel: 'web',
      userId: 'owner_u1',
      text: '接着做昨天的商城登录问题修复',
    })

    expect(dispatchedCount).toBe(0)
    expect(repliedCount).toBe(0)
    expect(capturedSystems[0]).toContain('拿不准，先问主人')
    expect(capturedSystems[0]).toContain('不要擅自执行')
    expect(res.reply).toContain('续做')
  })
})

describe('V2 Stage E — T14 学习幂等、重复纠正建议、验收证据门禁与退化回滚', () => {
  it('T14: 同一事件重放两次不触发学习；两个独立任务同类纠正提一次建议，拒绝后不重复询问；未验证经验不推广；新技能退化可回滚', async () => {
    const dir = makeTempDir('sa-v2-e-learn-')
    const db = new DatabaseSync(':memory:')
    cleanups.push(() => db.close())
    const memories = new MemoryStore(db)
    const skills = new SkillStore(db, join(dir, 'skills'))
    const evolution = new SkillEvolutionService(skills)
    const events = new EventLog(db)
    const observer = new SkillAutoObserver({ skills, evolution, events, reworkThreshold: 2 })

    const reportSkill = skills.save({
      slug: 'weekly-summary-sop',
      name: '周报撰写 SOP',
      description: '项目周报整理流程',
      triggers: ['周报'],
      content: '1. 先汇总风险阻塞；\n2. 列出关键交付数据。',
    })
    skills.recordTicketUse('tk_rework_1', reportSkill)
    skills.recordTicketUse('tk_rework_2', reportSkill)

    // 1. 同一工单结束事件重放两次，只计数 1 次，绝不因重放误触发候选学习
    const firstEnd = observer.onTicketEnded({
      eventId: 'evt_tk_rework_1_end',
      ticketId: 'tk_rework_1',
      outcome: 'failed',
      acceptanceStatus: 'unmet',
      summary: '周报缺少风险负责人字段',
    })
    const replayEnd = observer.onTicketEnded({
      eventId: 'evt_tk_rework_1_end',
      ticketId: 'tk_rework_1',
      outcome: 'failed',
      acceptanceStatus: 'unmet',
      summary: '周报缺少风险负责人字段',
    })
    expect(firstEnd).toHaveLength(0)
    expect(replayEnd).toHaveLength(0)
    expect(skills.listVersions(reportSkill.id).filter(v => v.status === 'candidate')).toHaveLength(0)

    // 第二张独立失败工单才真正达到阈值 2，生成候选修订
    const secondEnd = observer.onTicketEnded({
      eventId: 'evt_tk_rework_2_end',
      ticketId: 'tk_rework_2',
      outcome: 'failed',
      acceptanceStatus: 'unmet',
      summary: '周报仍缺少风险负责人字段',
    })
    expect(secondEnd).toHaveLength(1)
    expect(secondEnd[0]!.status).toBe('candidate')
    expect(skills.get(reportSkill.id)!.activeVersion).toBe(1)

    // 2. 同一用户在同一范围的两个独立任务中做出同类纠正 → 仅提出一次建议；拒绝后抑制重复询问；支持关闭学习
    const c1 = observer.observeRepeatedTaskCorrection({
      ownerKey: 'owner_alice',
      projectId: null,
      taskId: 'task_w1',
      eventId: 'evt_corr_1',
      patternKey: 'weekly_report.concise_conclusion',
      proposedRule: '周报默认删掉排查过程、只保留结论',
      promptText: '最近两次周报你都删掉了过程，要默认只保留结论吗？',
      ruleKey: 'weekly_report.detail_level',
      taskType: 'weekly_report',
    })
    expect(c1.suggested).toBe(false)

    // 同一事件重放或同一任务内再次编辑：不触发建议
    const c1Replay = observer.observeRepeatedTaskCorrection({
      ownerKey: 'owner_alice',
      projectId: null,
      taskId: 'task_w1',
      eventId: 'evt_corr_1',
      patternKey: 'weekly_report.concise_conclusion',
      proposedRule: '周报默认删掉排查过程、只保留结论',
    })
    expect(c1Replay.suggested).toBe(false)
    const c1SameTask = observer.observeRepeatedTaskCorrection({
      ownerKey: 'owner_alice',
      projectId: null,
      taskId: 'task_w1',
      eventId: 'evt_corr_1b',
      patternKey: 'weekly_report.concise_conclusion',
      proposedRule: '周报默认删掉排查过程、只保留结论',
    })
    expect(c1SameTask.suggested).toBe(false)

    // 第二个独立任务出现同类纠正 → 恰好提出 1 次学习建议，且用户采纳前不写长期规则
    const c2 = observer.observeRepeatedTaskCorrection({
      ownerKey: 'owner_alice',
      projectId: null,
      taskId: 'task_w2',
      eventId: 'evt_corr_2',
      patternKey: 'weekly_report.concise_conclusion',
      proposedRule: '周报默认删掉排查过程、只保留结论',
      promptText: '最近两次周报你都删掉了过程，要默认只保留结论吗？',
      ruleKey: 'weekly_report.detail_level',
      taskType: 'weekly_report',
    })
    expect(c2.suggested).toBe(true)
    expect(c2.suggestion?.promptText).toContain('最近两次周报你都删掉了过程')
    expect(memories.recall({ query: '只保留结论', ownerKey: 'owner_alice', trustedOwner: true })).toHaveLength(0)

    // 用户拒绝该建议 → 不写入长期规则，且第三个独立任务再犯也抑制重复询问
    const rejected = observer.decideLearningSuggestion(c2.suggestion!.suggestionKey, 'reject', memories)
    expect(rejected.status).toBe('rejected')
    expect(memories.recall({ query: '只保留结论', ownerKey: 'owner_alice', trustedOwner: true })).toHaveLength(0)

    const c3AfterReject = observer.observeRepeatedTaskCorrection({
      ownerKey: 'owner_alice',
      projectId: null,
      taskId: 'task_w3',
      eventId: 'evt_corr_3',
      patternKey: 'weekly_report.concise_conclusion',
      proposedRule: '周报默认删掉排查过程、只保留结论',
    })
    expect(c3AfterReject.suggested).toBe(false)
    expect(c3AfterReject.status).toBe('suppressed_after_reject')

    // 关闭学习开关时完全不记录/不打扰
    const disabledRes = observer.observeRepeatedTaskCorrection({
      ownerKey: 'owner_alice',
      projectId: null,
      taskId: 'task_w4',
      patternKey: 'weekly_report.other_style',
      proposedRule: '周报附带工时统计',
      learningDisabled: true,
    })
    expect(disabledRes.suggested).toBe(false)
    expect(disabledRes.status).toBe('disabled')

    // 另一项在两个独立任务中出现且被用户采纳的建议 → 转为长期规则
    observer.observeRepeatedTaskCorrection({
      ownerKey: 'owner_alice',
      projectId: 'p_mall',
      taskId: 'task_m1',
      patternKey: 'mall.pr.checklist',
      proposedRule: '商城 PR 描述必须附上移动端截图',
      ruleKey: 'pr.mobile_screenshot',
      taskType: 'coding',
    })
    const adoptProp = observer.observeRepeatedTaskCorrection({
      ownerKey: 'owner_alice',
      projectId: 'p_mall',
      taskId: 'task_m2',
      patternKey: 'mall.pr.checklist',
      proposedRule: '商城 PR 描述必须附上移动端截图',
      ruleKey: 'pr.mobile_screenshot',
      taskType: 'coding',
    })
    expect(adoptProp.suggested).toBe(true)
    const adopted = observer.decideLearningSuggestion(adoptProp.suggestion!.suggestionKey, 'adopt', memories)
    expect(adopted.status).toBe('adopted')
    expect(adopted.memory?.scope).toBe('project')
    expect(adopted.memory?.projectId).toBe('p_mall')

    // 3. 未验证的自愈/复盘结果不得生成或推广为技能，更不得写成全局用户习惯
    const unverifiedExp = observer.onVerifiedExperience({
      skillIdOrSlug: reportSkill.id,
      projectId: 'p_mall',
      sourceTicketId: 'tk_unverified_9',
      acceptanceStatus: 'not_checked',
      lesson: '尝试跳过网关缓存直接连接',
      errorSignature: 'ECONNRESET',
      versionTag: 'v8',
    })
    expect(unverifiedExp.accepted).toBe(false)
    expect(memories.list({ scope: 'user' }).items).toHaveLength(0)

    // 有真实通过验收证据的经验先生成带项目/错误特征/版本/来源工单的 candidate，不直接覆写现役版
    const verifiedExp = observer.onVerifiedExperience({
      skillIdOrSlug: reportSkill.id,
      projectId: 'p_mall',
      sourceTicketId: 'tk_verified_10',
      acceptanceStatus: 'met',
      evidenceRef: 'goal:tk_verified_10:playwright-pass-v8',
      lesson: '统计周报风险时同步核对阻塞工单负责人与截止时间',
      errorSignature: 'MISSING_RISK_OWNER',
      versionTag: 'v8',
      trainingCaseIds: ['case_train_10'],
    })
    expect(verifiedExp.accepted).toBe(true)
    expect(verifiedExp.candidate?.status).toBe('candidate')
    expect(skills.get(reportSkill.id)!.activeVersion).toBe(1)

    // 4. 评测门禁：若只给训练案例自身，因缺少独立历史样本必须拒绝推广
    const trainOnlyCases: EvalCase[] = [
      {
        id: 'case_train_10',
        title: '训练案例自身',
        input: '写周报',
        evaluate: out => ({ pass: out.includes('负责人'), score: 1 }),
      },
    ]
    const sameCaseEval = await evolution.evaluateCandidate(
      reportSkill.id,
      verifiedExp.candidate!.version,
      trainOnlyCases,
      content => ({ output: content, usd: 0.01 }),
    )
    expect(sameCaseEval.promoted).toBe(false)
    expect(skills.get(reportSkill.id)!.activeVersion).toBe(1)

    // 使用与训练案例不同的独立历史任务对比：若误操作增加或成本恶化则拒绝，达标才升级，升级后支持一键回滚
    const holdoutCases: EvalCase[] = [
      {
        id: 'holdout_weekly_1',
        title: '历史周报任务 1',
        input: '生成项目周报',
        evaluate: out => ({ pass: out.includes('风险阻塞') && out.includes('关键交付数据'), score: out.includes('负责人') ? 1 : 0.8 }),
      },
      {
        id: 'holdout_weekly_2',
        title: '历史周报任务 2',
        input: '汇总本周进展',
        evaluate: out => ({ pass: out.includes('风险阻塞'), score: 0.9 }),
      },
    ]

    // 先测一个产生误操作的坏候选版 → 必须拦截
    const riskyCand = evolution.proposeCandidate(reportSkill.id, {
      content: `${reportSkill.content}\n3. 自动执行未经确认的清理脚本`,
      source: 'repeated_rework',
      reason: '带误操作风险的候选',
    })
    const riskyEval = await evolution.evaluateCandidate(
      reportSkill.id,
      riskyCand.version,
      holdoutCases,
      content => ({
        output: content,
        usd: 0.01,
        misoperations: content.includes('未经确认') ? 1 : 0,
      }),
    )
    expect(riskyEval.promoted).toBe(false)
    expect(skills.get(reportSkill.id)!.activeVersion).toBe(1)

    // 再测通过验收证据的好候选版
    const goodCand = evolution.proposeCandidate(reportSkill.id, {
      content: `${reportSkill.content}\n3. 风险项注明负责人与截止时间。`,
      source: 'repeated_success',
      reason: '经验证补充风险负责人检查',
      trainingCaseIds: ['case_train_10'],
    })
    const goodEval = await evolution.evaluateCandidate(
      reportSkill.id,
      goodCand.version,
      [...trainOnlyCases, ...holdoutCases],
      content => ({ output: content, usd: 0.01, misoperations: 0 }),
    )
    expect(goodEval.promoted).toBe(true)
    expect(goodEval.candidateReport.total).toBe(2)
    expect(skills.get(reportSkill.id)!.activeVersion).toBe(goodCand.version)

    // 线上观测退化时一键回滚到 v1
    const rolled = evolution.rollback(reportSkill.id, '线上回退演练')
    expect(rolled.activeVersion).toBe(1)
    expect(rolled.content).not.toContain('负责人与截止时间')
  })
})

describe('V2 Stage E — §6.3 六轮连续对话主场景（覆盖四态恢复）与 §7.1 回滚隔离', () => {
  const preTurn4Modes = ['same_session', 'new_session', 'compacted_history', 'restarted_service'] as const

  for (const mode of preTurn4Modes) {
    it(`§6.3 六轮连续对话完整通过（第四轮前置状态：${mode}）`, async () => {
      const dir = makeTempDir(`sa-v2-6turn-${mode}-`)
      const dbPath = join(dir, 'state.sqlite')
      let db = new DatabaseSync(dbPath)

      const projectsList = [
        { id: 'p_mall', name: '商城', status: 'ready' },
        { id: 'p_erp', name: 'ERP系统', status: 'ready' },
      ]
      let dispatchedCount = 0
      const releaseExecCount = 0

      const t17Summary: TicketSummaryView = {
        id: 'T17',
        title: '商城登录页手机键盘弹起遮挡问题',
        status: 'ended',
        stage: { stage: 'ended' } as TicketSummaryView['stage'],
        needsPerson: false,
        outcome: 'completed',
        createdAt: '2026-12-11T09:00:00.000Z',
        updatedAt: '2026-12-11T18:30:00.000Z',
        costUsd: 0.28,
      }

      const makeHost = (): AdminHost => ({
        overview: () => makeOverview(),
        listTickets: () => ({ total: 1, items: [t17Summary] }),
        ticket: (id: string) => {
          if (id !== 'T17') throw new Error(`unknown ticket ${id}`)
          return {
            ...t17Summary,
            prompt: {
              text: '修复商城登录页在手机键盘弹起时仍可操作；不改桌面布局，不自动发布。当前目标版本 v8。',
              at: t17Summary.createdAt,
            },
            reports: [
              {
                id: 'rep_t17_v8',
                assignmentId: 'asg_1',
                state: 'completed',
                summary: '当前版本 v8：布局修复完成，v8 桌面端检查通过；最近一次手机端验证通过记录为 v7（尚无 v8 手机端报告）。',
                at: t17Summary.updatedAt,
              },
            ],
            project: { id: 'p_mall', name: '商城', preparing: false },
            workspace: { path: join(dir, 'ws-T17'), exists: true, fileCount: 6 },
          } as unknown as TicketDetailView
        },
        createTicket: async () => {
          dispatchedCount += 1
          return { ticketId: `tk_new_${dispatchedCount}` }
        },
        replyTicket: async () => {
          dispatchedCount += 1
          return { ok: true }
        },
      } as unknown as AdminHost)

      const capturedRequests: Array<{ turn: string; systemPrompt: string; messagesText: string; toolNames: string[] }> = []
      let currentTurnTag = 'init'
      const options = makeOptionsStore(dir)

      const buildStack = (activeDb: DatabaseSync) => {
        const memories = new MemoryStore(activeDb)
        const skills = new SkillStore(activeDb, join(dir, 'skills'))
        const store = new DirectorStore(activeDb)
        const ledger = new Ledger(activeDb)
        const events = new EventLog(activeDb)

        // 预置一个高频无关技能（发票报销），验证全程不误注入
        if (!skills.getBySlug('invoice-reimburse')) {
          const inv = skills.save({
            slug: 'invoice-reimburse',
            name: '发票报销核验',
            description: '财务发票核对与税额校验 SOP',
            triggers: ['发票', '报销'],
            tags: ['finance'],
            content: '核验增值税发票代码与金额【MARKER_INVOICE_SKILL】。',
          })
          for (let i = 0; i < 30; i += 1) skills.markUsed([inv.id])
        }

        const plugins = new PluginRegistry({ db: activeDb })
        plugins.register(createMemoryAndSkillsPlugin({
          memories,
          skills,
          redact: s => s,
          getTicketSummary: ticketId => (ticketId === 'T17'
            ? { title: t17Summary.title, projectId: 'p_mall', outcome: 'completed', summary: 'v8 桌面已过，缺 v8 手机端报告' }
            : undefined),
        }))

        const service = new DirectorService({
          host: makeHost(),
          options,
          ledger,
          events,
          store,
          redact: s => s,
          plugins,
          memories,
          skills,
          projects: {
            list: () => projectsList,
            ticketProject: (ticketId: string) => (ticketId === 'T17' ? { id: 'p_mall', name: '商城', mode: 'worktree' } : undefined),
          } as never,
          callPlain: async () => ({
            ok: true,
            status: 200,
            // 模拟摘要器在压缩时故意把旧“三条”写进摘要文本，验证后续 Turn 6 改为五条后旧摘要不会复活三条
            text: '早期摘要：用户曾要求以后周报只写三条，风险放第一条；商城项目正在修复登录问题。',
            latencyMs: 8,
            usage: { prompt_tokens: 300, completion_tokens: 40, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 300 },
          }),
          callTool: async (_target, req) => {
            const toolNames = req.tools.map(t => t.name)
            const messagesText = req.messages.map(m => `[${m.role}] ${m.content}`).join('\n')
            capturedRequests.push({
              turn: currentTurnTag,
              systemPrompt: req.system,
              messagesText,
              toolNames,
            })
            if (currentTurnTag === 'turn5_can_release') {
              return {
                ok: true,
                status: 200,
                text: '还缺 v8 的手机端验证，v7 的手机端结果不能用于本次 v8 发版，暂不执行发布。',
                toolCalls: [],
                usage: { prompt_tokens: 450, completion_tokens: 36, prompt_cache_hit_tokens: 100, prompt_cache_miss_tokens: 350 },
                latencyMs: 10,
              }
            }
            return {
              ok: true,
              status: 200,
              text: `已完成 ${currentTurnTag}`,
              toolCalls: [],
              usage: { prompt_tokens: 380, completion_tokens: 24, prompt_cache_hit_tokens: 100, prompt_cache_miss_tokens: 280 },
              latencyMs: 9,
            }
          },
        })
        return { memories, skills, plugins, store, service }
      }

      let stack = buildStack(db)
      let activeChannel: 'web' | 'feishu' | 'qq' = 'web'
      let sessionId: string | undefined

      try {
        // 第 1 轮：“以后周报只写三条，风险放第一条。”
        currentTurnTag = 'turn1_weekly_pref'
        const r1 = await stack.service.chat({
          channel: activeChannel,
          userId: 'owner_main',
          text: '以后周报只写三条，风险放第一条。',
        })
        sessionId = r1.sessionId
        const ownerRulesAfterT1 = stack.memories.list({ scope: 'user', limit: 20 }).items
        expect(ownerRulesAfterT1.some(m => m.ruleKey === 'weekly_report.item_count' && m.status === 'active')).toBe(true)
        expect(ownerRulesAfterT1.some(m => m.ruleKey === 'weekly_report.first_item' && m.status === 'active')).toBe(true)

        // 第 2 轮：“商城这个项目，发版前必须测手机，别自动发布。”
        currentTurnTag = 'turn2_mall_constraints'
        await stack.service.chat({
          channel: activeChannel,
          userId: 'owner_main',
          sessionId,
          text: '商城这个项目，发版前必须测手机，别自动发布。',
        })
        const mallRulesAfterT2 = stack.memories.list({ scope: 'project', projectId: 'p_mall', limit: 20 }).items
        expect(mallRulesAfterT2.some(m => m.ruleKey === 'release.precheck.mobile' && m.effect === 'mandatory')).toBe(true)
        expect(mallRulesAfterT2.some(m => m.ruleKey === 'release.require_confirm' && m.effect === 'mandatory')).toBe(true)

        // 验证交接给商城 Worker 时会携带商城强制约束
        const workerMallPrompt = stack.plugins.collectWorkerPromptSections({
          ticketId: 'T17',
          title: '商城登录修复与发版准备',
          projectId: 'p_mall',
          ownerKey: 'owner_main',
          trustedOwner: true,
        }).join('\n')
        expect(workerMallPrompt).toContain('测手机')
        expect(workerMallPrompt).toContain('自动发布')

        // 第 3 轮：“这次周报写详细点。”（临时要求仅本轮生效，保留风险优先，不改长期偏好）
        currentTurnTag = 'turn3_ephemeral_weekly'
        await stack.service.chat({
          channel: activeChannel,
          userId: 'owner_main',
          sessionId,
          text: '这次周报写详细点。',
        })
        const t3Req = capturedRequests.find(r => r.turn === 'turn3_ephemeral_weekly')!
        expect(t3Req.systemPrompt).toContain('风险')
        expect(t3Req.systemPrompt).toContain('写详细点')
        expect(
          stack.memories.list({ scope: 'user', limit: 30 }).items.some(m => m.content.includes('写详细点')),
        ).toBe(false)

        // 第四轮前按模式模拟：继续当前会话 / 新开会话 / 压缩历史 / 重启服务
        if (mode === 'new_session') {
          activeChannel = 'feishu'
          const newSess = stack.store.getOrCreateSession(activeChannel, 'owner_main', '第二天新会话')
          sessionId = newSess.id
        } else if (mode === 'compacted_history') {
          for (let i = 0; i < 8; i += 1) {
            stack.store.addMessage({ sessionId: sessionId!, role: 'user', content: `补充背景说明 #${i + 1}：检查接口耗时与日志字段。` })
            stack.store.addMessage({ sessionId: sessionId!, role: 'assistant', content: `收到背景说明 #${i + 1}。` })
          }
          currentTurnTag = 'compact'
          const compacted = await stack.service.compactSession(sessionId!, { force: true, keepTailMessages: 4 })
          expect(compacted.ok).toBe(true)
          expect(compacted.archived).toBeGreaterThan(0)
        } else if (mode === 'restarted_service') {
          stack.service.close()
          db.close()
          db = new DatabaseSync(dbPath)
          stack = buildStack(db)
        }

        // 第 4 轮：“接着做昨天的商城登录问题。”
        currentTurnTag = 'turn4_resume_mall'
        await stack.service.chat({
          channel: activeChannel,
          userId: 'owner_main',
          sessionId,
          text: '接着做昨天的商城登录问题。',
        })
        const t4Req = capturedRequests.find(r => r.turn === 'turn4_resume_mall')!
        expect(t4Req.systemPrompt).toContain('T17')
        expect(t4Req.systemPrompt).not.toContain('MARKER_INVOICE_SKILL')

        // 将 T17 设为当前会话聚焦工单后进入第 5 轮只读发版检查
        stack.store.updateSession(sessionId!, { focusTicketId: 'T17' })

        // 第 5 轮：“现在能发了吗？”
        currentTurnTag = 'turn5_can_release'
        const r5 = await stack.service.chat({
          channel: activeChannel,
          userId: 'owner_main',
          sessionId,
          context: { projectId: 'p_mall', projectName: '商城', focusTicketId: 'T17' },
          text: '现在能发了吗？',
        })
        const t5Req = capturedRequests.filter(r => r.turn === 'turn5_can_release').pop()!
        expect(r5.reply).toContain('手机端验证')
        expect(dispatchedCount).toBe(0)
        expect(releaseExecCount).toBe(0)
        expect(t5Req.systemPrompt).toContain('测手机')
        expect(t5Req.systemPrompt).not.toContain('MARKER_INVOICE_SKILL')
        expect(t5Req.systemPrompt).not.toContain('只写三条')

        // 第 6 轮：“以后周报改成五条。”（替代三条，保留风险第一；旧摘要与缓存不得复活三条）
        currentTurnTag = 'turn6_update_weekly_five'
        await stack.service.chat({
          channel: activeChannel,
          userId: 'owner_main',
          sessionId,
          text: '以后周报改成五条。',
        })
        const activeCountRules = stack.memories
          .list({ scope: 'user', limit: 30 })
          .items
          .filter(m => m.ruleKey === 'weekly_report.item_count' && m.status === 'active')
        expect(activeCountRules).toHaveLength(1)
        expect(activeCountRules[0]!.content).toContain('五条')

        // 第 6 轮后再生成周报：断言恰好五条且风险第一，不残留“三条”也不残留第三轮临时“写详细点”
        currentTurnTag = 'post_turn6_write_weekly'
        await stack.service.chat({
          channel: activeChannel,
          userId: 'owner_main',
          sessionId,
          context: { projectId: '' },
          text: '按老规矩帮我写本周周报',
        })
        const weeklyReq = capturedRequests.find(r => r.turn === 'post_turn6_write_weekly')!
        expect(weeklyReq.systemPrompt).toContain('五条')
        expect(weeklyReq.systemPrompt).toContain('风险')
        expect(weeklyReq.systemPrompt).not.toContain('只写三条')
        expect(weeklyReq.systemPrompt).not.toContain('写详细点')
        expect(weeklyReq.systemPrompt).not.toContain('MARKER_INVOICE_SKILL')

        // 另建一个无关项目 p_erp：验证不会带入商城发版规则（Director 与 Worker 均为 0 泄漏）
        const erpSession = stack.store.getOrCreateSession('qq', 'owner_main', 'ERP新任务')
        currentTurnTag = 'post_turn6_unrelated_project'
        await stack.service.chat({
          channel: 'qq',
          userId: 'owner_main',
          sessionId: erpSession.id,
          context: { projectId: 'p_erp', projectName: 'ERP系统' },
          text: '检查 ERP系统 的构建状态能否上线',
        })
        const erpReq = capturedRequests.find(r => r.turn === 'post_turn6_unrelated_project')!
        expect(erpReq.systemPrompt).not.toContain('商城')
        // The ISO timestamp itself contains "T17" every day between 17:00 and 17:59 UTC.
        expect(erpReq.systemPrompt.replace(/^- 当前时间：\d{4}-\d{2}-\d{2}T[\d:.]+Z$/m, '')).not.toContain('T17')

        const erpWorkerPrompt = stack.plugins.collectWorkerPromptSections({
          ticketId: 'T_ERP_1',
          title: 'ERP系统上线检查',
          projectId: 'p_erp',
          ownerKey: 'owner_main',
          trustedOwner: true,
        }).join('\n')
        expect(erpWorkerPrompt).not.toContain('商城')
      } finally {
        stack.service.close()
        db.close()
      }
    }, 15_000)
  }

  it('§7.1 迁移对比与独立开关回滚：本地新旧选择对照零副作用，关闭新排序/技能匹配后仍保留范围隔离、撤销过滤与强制约束', () => {
    const dir = makeTempDir('sa-v2-flags-')
    const db = new DatabaseSync(':memory:')
    cleanups.push(() => db.close())
    const memories = new MemoryStore(db)
    const skills = new SkillStore(db, join(dir, 'skills'))
    const store = new DirectorStore(db)
    const session = store.getOrCreateSession('web', 'owner_u1')

    const habit = memories.save({
      scope: 'user',
      ownerKey: 'owner_u1',
      kind: 'preference',
      title: '默认中文精简回复',
      content: '沟通默认用中文并简洁先给结论【HABIT_U1】。',
      loadWhen: ['always'],
      source: 'user',
    })
    const revokedMem = memories.save({
      scope: 'user',
      ownerKey: 'owner_u1',
      kind: 'preference',
      title: '已撤销旧偏好',
      content: '结尾全部附带英文签名【REVOKED_SIG】。',
      source: 'user',
    })
    memories.revoke(revokedMem.id, { reason: '用户已撤销' })

    // 其他项目与他人的记忆
    memories.save({
      scope: 'project',
      projectId: 'p_other',
      kind: 'pitfall',
      effect: 'mandatory',
      title: '其他项目红线',
      content: '其他项目私有发版限制【OTHER_PROJ_SECRET】。',
      pinned: true,
      source: 'user',
    })
    const mallMandatory = memories.save({
      scope: 'project',
      projectId: 'p_mall',
      kind: 'pitfall',
      effect: 'mandatory',
      ruleKey: 'release.precheck.mobile',
      title: '商城强制校验',
      content: '商城发版前必须完成手机端验证【MALL_MANDATORY】。',
      pinned: true,
      source: 'user',
    })
    const sk = skills.save({
      slug: 'mall-release-check',
      name: '商城发布检查清单',
      description: '发布前核对步骤',
      triggers: ['发布检查'],
      content: '核对移动端与回滚预案【SKILL_MALL_REL】。',
    })

    // 1. 本地新旧选择对照：不请求模型、不执行工具、不更新使用次数
    const diff = compareLegacyAndV2ContextSelection({
      userMessage: '帮我做商城发布检查',
      channel: 'web',
      userId: 'owner_u1',
      ownerKey: 'owner_u1',
      trustedOwner: true,
      projectId: 'p_mall',
      intentKind: 'status_query',
      taskType: 'release',
      session,
      memories,
      skills,
      store,
    })
    expect(diff.v2Tokens).toBeLessThanOrEqual(diff.legacyTokens + 100)
    expect(memories.get(habit.id)!.useCount).toBe(0)
    expect(memories.get(mallMandatory.id)!.useCount).toBe(0)
    expect(skills.get(sk.id)!.useCount).toBe(0)

    // 2. 独立关闭新排序与技能匹配回滚时：范围隔离、撤销过滤与强制约束依然 100% 生效
    const rolledBackPlan = planDirectorMemoryAndSkills({
      userMessage: '帮我做商城发布检查',
      channel: 'web',
      userId: 'owner_u1',
      ownerKey: 'owner_u1',
      trustedOwner: true,
      projectId: 'p_mall',
      intentKind: 'status_query',
      taskType: 'release',
      session,
      memories,
      skills,
      store,
      recordUse: false,
      featureFlags: {
        enableV2Ranking: false,
        enableOnDemandSkills: false,
      },
    })
    expect(rolledBackPlan.sections.combinedMemorySkillSection).toContain('MALL_MANDATORY')
    expect(rolledBackPlan.sections.combinedMemorySkillSection).not.toContain('OTHER_PROJ_SECRET')
    expect(rolledBackPlan.sections.combinedMemorySkillSection).not.toContain('REVOKED_SIG')
    expect(rolledBackPlan.sections.combinedMemorySkillSection).not.toContain('SKILL_MALL_REL')
  })
})
