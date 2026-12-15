/**
 * SuperAgent 2.0 一等能力插件装配模块：
 * - 长期记忆与可进化技能库（`MemoryStore` + `SkillStore` + `memory-skills` 插件）
 * - 统一任务约定与版本修订（`ContractStore` + `contracts` 插件）
 * - 主动定时与巡检调度引擎（`SchedulerStore` + `SchedulerService` + `scheduler` 插件）
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { AdminHost } from '../admin/host.ts'
import { isSilentScheduleReply, type DirectorService } from '../director/service.ts'
import type { EventLog } from '../ledger/events.ts'
import type { Ledger } from '../ledger/ledger.ts'
import type { GoalService, GoalSpec } from '../goal/service.ts'
import type { ProjectService } from '../projects/service.ts'
import type { CouncilService } from '../council/service.ts'
import type { PluginRegistry } from '../plugins/registry.ts'
import { MemoryStore } from '../memory/store.ts'
import { SkillStore } from '../skills/store.ts'
import { createMemoryAndSkillsPlugin } from '../memory/plugin.ts'
import { ContractStore } from '../contracts/store.ts'
import { createContractsPlugin } from '../contracts/plugin.ts'
import { SchedulerStore } from '../scheduler/store.ts'
import { SchedulerService } from '../scheduler/service.ts'
import { createSchedulerPlugin } from '../scheduler/plugin.ts'
import { PiRunnerDescriptor, RegisteredScriptRunner, RunnerRegistry } from '../executor/runner.ts'
import { ClaudeCodeRunner, OpenCodeRunner } from '../executor/adapters.ts'
import { CodexRunner } from '../executor/codex-runner.ts'
import { AgyRunner } from '../executor/agy-runner.ts'
import { createBrowserPlugin, getBrowserPluginInstance } from '../browser/plugin.ts'
import { createEngineeringFactoryPlugin } from '../verify/factory-plugin.ts'
import { createArtifactsPlugin } from '../artifacts/plugin.ts'
import { createConnectorsPlugin } from '../connectors/plugin.ts'
import { createKnowledgePlugin } from '../knowledge/plugin.ts'
import { createBotTeamPlugin } from '../team/plugin.ts'
import { createSecuritySentinelPlugin } from '../security/plugin.ts'
import { createMultimodalPlugin } from '../audio/multimodal-plugin.ts'
import { createDesktopPlugin } from '../desktop/plugin.ts'
import { createWebPushPlugin } from '../push/plugin.ts'
import { createGlobalImPlugin } from '../sources/global-im-plugin.ts'
import type { Vault } from '../admin/vault.ts'
import type { LocalSttService } from '../audio/local-stt.ts'
import type { PolicyRuleStore } from '../security/policy-compiler.ts'
import type { SentinelProxyService } from '../security/sentinel-proxy.ts'
import type { WebPushService } from '../push/service.ts'
import { scheduledBrowserBinding } from '../browser/console.ts'
import { MissionStore } from '../missions/store.ts'
import { MissionService, type TicketHandoffInfo } from '../missions/service.ts'
import { createMissionsPlugin } from '../missions/plugin.ts'
import { RemoteStore } from '../remote/store.ts'
import { RemoteNodeService } from '../remote/service.ts'
import { createRemoteNodesPlugin } from '../remote/plugin.ts'
import { SkillEvolutionService } from '../skills/evolution.ts'
import { SkillAutoObserver } from '../skills/auto-observer.ts'
import { PluginEvolutionService } from '../plugins/evolution.ts'
import { BenchmarkStore } from '../eval/benchmarks.ts'
import { createEvolutionPlugin } from '../eval/plugin.ts'
import { createAllInOneSuitePlugins } from '../plugins/suites.ts'
import { CustomPluginManager } from '../plugins/custom-loader.ts'
import { AgentPresetStore } from '../plugins/presets.ts'

export interface WireCorePluginsOptions {
  db: DatabaseSync
  stateDir: string
  workspaceRoot: string
  plugins: PluginRegistry
  ledger: Ledger
  events: EventLog
  redact: (text: string) => string
  isPaused: () => boolean
  getAdminHost: () => AdminHost | undefined
  getDirector: () => DirectorService | undefined
  getProjects?: () => ProjectService | undefined
  getCouncils?: () => CouncilService | undefined
  getGoals?: () => Pick<GoalService, 'view' | 'set' | 'recordEvidence'> | undefined
  getGoalDefaults?: () => { maxRounds: number; maxUsd: number; maxHours: number }
  resolveGoalInput?: (raw: Record<string, unknown>) => GoalSpec | undefined
  getGatewayUrl?: () => string
  getBrowserUpstreamProxy?: () => string | undefined
  notifyTicket?: (ticketId: string, text: string) => void
  createTicketPr?: (ticketId: string, input: { repo: string; head: string; base?: string; title: string; body: string }) => Promise<{ ok: true; url: string; number: number } | { ok: false; message: string }>
  reconcileTicketByExecutionId?: (executionId: string) => TicketHandoffInfo | undefined
  getTicketHandoff?: (ticketId: string) => TicketHandoffInfo | undefined
  getTicketSummary: (ticketId: string) => {
    title: string
    outcome?: string
    acceptanceStatus?: 'met' | 'unmet' | 'not_checked'
    summary?: string
    projectId?: string
    artifacts?: string[]
    commitSha?: string
  } | undefined
  afterCommit: (fn: () => void) => void
  notifyAlert?: (input: { title: string; text: string }) => Promise<void>
  sendWechatVoice?: (input: { userId: string; text: string; audioBase64?: string; mimeType?: string }) => Promise<{ deliveredAs?: 'voice' | 'text'; mediaId?: string } | void>
  vault?: Vault
  stt?: LocalSttService
}

export interface CorePluginsBundle {
  readonly memories: MemoryStore
  readonly skills: SkillStore
  readonly contracts: ContractStore
  readonly scheduler: SchedulerService
  readonly runners: RunnerRegistry
  readonly scriptRunner: RegisteredScriptRunner
  readonly missions: MissionService
  readonly remoteNodes: RemoteNodeService
  readonly skillEvolution: SkillEvolutionService
  readonly skillAutoObserver: SkillAutoObserver
  readonly pluginEvolution: PluginEvolutionService
  readonly benchmarks: BenchmarkStore
  readonly customPlugins: CustomPluginManager
  readonly presets: AgentPresetStore
  readonly policyRules?: PolicyRuleStore
  readonly sentinel?: SentinelProxyService
  readonly webPush?: WebPushService
}

export function wireCorePlugins(opts: WireCorePluginsOptions): CorePluginsBundle {
  const memories = new MemoryStore(opts.db)
  const skills = new SkillStore(opts.db, join(opts.stateDir, 'skills'))
  const contracts = new ContractStore(opts.db)
  const schedulerStore = new SchedulerStore(opts.db)
  const scriptRunner = new RegisteredScriptRunner()
  const runners = new RunnerRegistry()
    .register(new PiRunnerDescriptor())
    .register(scriptRunner)
    .register(new ClaudeCodeRunner())
    .register(new CodexRunner())
    .register(new OpenCodeRunner())
    .register(new AgyRunner())
  const missionStore = new MissionStore(opts.db)
  const normalizeWiredRunner = (raw: string | undefined): string | undefined => {
    const trimmed = raw?.trim()
    if (!trimmed) return undefined
    return trimmed === 'pi-cli' ? 'pi' : trimmed
  }
  const resolveTicketRuntimeMeta = (ticketId: string): {
    runnerId?: string
    model?: string
    cwd?: string
    ticketStatus?: string
  } => {
    const host = opts.getAdminHost()
    if (!host) return {}
    const prefs = host.ticketPrefs?.(ticketId)
    const detail = host.ticket(ticketId)
    const runnerId = normalizeWiredRunner(prefs?.runnerId ?? detail?.runnerId)
    const model = prefs?.model?.trim() || detail?.model?.ref?.trim() || undefined
    let cwd = prefs?.cwd?.trim() || detail?.cwd?.trim() || prefs?.customDir?.trim() || undefined
    if (!cwd && detail?.workspace?.exists && detail.workspace.path) {
      const projSub = join(detail.workspace.path, 'project')
      cwd = detail.project && existsSync(projSub) ? projSub : detail.workspace.path
    }
    const rawStage = detail
      ? (typeof detail.stage === 'string'
          ? detail.stage
          : 'action' in detail.stage && detail.stage.action
            ? `${detail.stage.stage}:${detail.stage.action}`
            : detail.stage?.stage)
      : undefined
    const ticketStatus = detail
      ? (detail.status === 'ended'
          ? (detail.outcome ?? 'ended')
          : (detail.needsPerson ? 'needs_person' : (rawStage || 'open')))
      : undefined
    return {
      ...(runnerId ? { runnerId } : {}),
      ...(model ? { model } : {}),
      ...(cwd ? { cwd } : {}),
      ...(ticketStatus ? { ticketStatus } : {}),
    }
  }
  const enrichHandoff = (base: TicketHandoffInfo | undefined): TicketHandoffInfo | undefined => {
    if (!base) return undefined
    const meta = resolveTicketRuntimeMeta(base.ticketId)
    return {
      ...base,
      ...(!base.cwd && meta.cwd ? { cwd: meta.cwd } : {}),
      ...(!base.runnerId && meta.runnerId ? { runnerId: meta.runnerId } : {}),
      ...(!base.model && meta.model ? { model: meta.model } : {}),
      ...(!base.ticketStatus && meta.ticketStatus ? { ticketStatus: meta.ticketStatus } : {}),
    }
  }

  const missions = new MissionService({
    store: missionStore,
    events: opts.events,
    pathGuardOptions: {
      stateDir: opts.stateDir,
      workspaceRoot: opts.workspaceRoot,
    },
    dispatchTicket: async input => {
      const host = opts.getAdminHost()
      if (!host) throw new Error('控制台宿主尚未就绪')
      const created = await host.createTicket(
        input.text,
        input.model,
        undefined,
        input.projectId,
        input.collab,
        input.goal,
        input.projectMode,
        input.runner,
      )
      // 将 DAG 子工单自动绑定回发起该计划的 SA助手会话，防止完工与进度通知跨通道广播污染其他会话
      if (created.ticketId && input.sessionId) {
        const director = opts.getDirector()
        const ownerSession = director?.store.getSession(input.sessionId)
        if (director && ownerSession) {
          director.store.linkTicket(created.ticketId, ownerSession)
        }
      }
      return created
    },
    stopTicket: (ticketId, reason) => {
      opts.getAdminHost()?.stopTicket(ticketId, reason)
    },
    ...(opts.reconcileTicketByExecutionId
      ? { reconcileTicketByExecutionId: executionId => enrichHandoff(opts.reconcileTicketByExecutionId!(executionId)) }
      : {}),
    getTicketHandoff: ticketId => {
      const base = opts.getTicketHandoff?.(ticketId)
      if (base) return enrichHandoff(base)
      const meta = resolveTicketRuntimeMeta(ticketId)
      const summary = opts.getTicketSummary(ticketId)
      if (!summary && !meta.runnerId && !meta.cwd && !meta.ticketStatus) return undefined
      return {
        ticketId,
        ended: summary?.outcome !== undefined,
        ...(summary?.outcome ? { outcome: summary.outcome } : {}),
        ...(summary?.summary ? { summary: summary.summary } : {}),
        ...(summary?.artifacts ? { artifacts: summary.artifacts } : {}),
        ...(summary?.commitSha ? { commitSha: summary.commitSha } : {}),
        ...meta,
      }
    },
    startCouncil: async input => {
      const councils = opts.getCouncils?.()
      if (!councils) throw new Error('会商模块未启用')
      const created = councils.create({
        mode: 'brief',
        text: input.text,
        ...(input.projectId ? { projectId: input.projectId } : {}),
        ...(input.rounds ? { rounds: input.rounds } : {}),
      })
      return { id: created.id }
    },
    getCouncilStatus: councilId => {
      const rec = opts.getCouncils?.()?.get(councilId)
      if (!rec) return undefined
      return { status: rec.status, ...(rec.brief ? { brief: rec.brief } : {}) }
    },
    runDirectorNode: async input => {
      const director = opts.getDirector()
      if (!director) throw new Error('SA助手尚未就绪')
      const res = await director.chat({
        text: input.prompt,
        channel: 'web',
        userId: 'mission-orchestrator',
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
        autoTrigger: { eventKind: 'mission_node', targetId: input.executionId },
      })
      return { reply: res.reply }
    },
    ...(opts.resolveGoalInput ? { resolveGoalInput: opts.resolveGoalInput } : {}),
    onError: error => console.error(`superagentd: mission error: ${error instanceof Error ? error.message : String(error)}`),
  })
  const remoteStore = new RemoteStore(opts.db)
  const remoteNodes = new RemoteNodeService({
    store: remoteStore,
    ledger: opts.ledger,
    events: opts.events,
    stateDir: opts.stateDir,
    workspaceRoot: opts.workspaceRoot,
    ...(opts.getGatewayUrl ? { gatewayUrl: opts.getGatewayUrl } : {}),
  })
  const skillEvolution = new SkillEvolutionService(skills)
  const skillAutoObserver = new SkillAutoObserver({
    skills,
    evolution: skillEvolution,
    events: opts.events,
  })
  const pluginEvolution = new PluginEvolutionService({
    db: opts.db,
    missions,
  })
  const benchmarks = new BenchmarkStore(opts.db)

  const webPushPair = createWebPushPlugin({ db: opts.db, stateDir: opts.stateDir })
  let browserPluginRef: ReturnType<typeof createBrowserPlugin> | undefined

  const scheduler = new SchedulerService({
    store: schedulerStore,
    events: opts.events,
    isPaused: opts.isPaused,
    contracts,
    dispatchTicket: async input => {
      const host = opts.getAdminHost()
      if (!host) throw new Error('控制台宿主尚未就绪')
      return host.createTicket(input.text, input.model, undefined, input.projectId, input.collab, input.goal, input.projectMode)
    },
    runBrowserRoutine: async input => {
      const director = opts.getDirector()
      const browserInst = getBrowserPluginInstance(browserPluginRef)
      const isoUserId = scheduledBrowserBinding(input.scheduleId)
      const isoTitle = `定时浏览器巡检：${input.scheduleName.slice(0, 44)}`
      const isoSession = director?.store.getOrCreateSession('web', isoUserId, isoTitle)

      // 优先执行确定性示教录制重放（若配置了 recordingId 或 steps）
      if (browserInst && isoSession && (input.recordingId || (Array.isArray(input.steps) && input.steps.length > 0))) {
        const rec = input.recordingId ? browserInst.recorder.get(input.recordingId) : undefined
        const targetFlow = rec ?? {
          startUrl: input.url,
          profileId: input.profileId || 'default',
          steps: (input.steps ?? []) as import('../browser/recorder.ts').RecordedBrowserStep[],
        }
        const replayed = await browserInst.replayRecording(isoSession.id, targetFlow, {
          binding: isoUserId,
          variables: input.variables,
          scheduled: true,
        }) as Record<string, unknown>
        const needsOwner = replayed?.state === 'human'
        const text = typeof replayed?.text === 'string' ? replayed.text : ''
        const title = typeof replayed?.title === 'string' ? replayed.title : input.scheduleName
        const summary = needsOwner
          ? `定时浏览器巡检「${input.scheduleName}」遇到登录/验证码保护，已暂停等待你在控制台接管。`
          : `已完成浏览器巡检「${title}」：${text.replace(/\s+/g, ' ').slice(0, 220) || '页面已访问确认'}`
        return { summary, needsOwner, sessionId: isoSession.id }
      }

      // 否则通过受控定时浏览器会话唤醒 Director 执行自主浏览器巡检与汇总
      if (!director || !isoSession) {
        throw new Error('当前运行时未启用 GY 智能体，无法执行定时浏览器巡检')
      }
      director.store.archiveMessages(isoSession.id)
      const res = await director.chat({
        text: `[定时浏览器巡检：${input.scheduleName}]\n目标网址：${input.url || '按指令访问'}\n${input.profileId ? `指定档案：${input.profileId}\n` : ''}${input.prompt || '请使用个人浏览器巡检并汇总关键信息。'}`,
        channel: 'web',
        userId: isoUserId,
        sessionId: isoSession.id,
        deliverToWechat: false,
        allowScheduledBrowser: true,
        autoTrigger: { eventKind: 'schedule', targetId: input.scheduleId },
      })
      const needsOwner = /接管|交还助手|验证码|需要你验证/.test(res.reply)
      return {
        summary: res.reply.replace(/\s+/g, ' ').slice(0, 260) || '定时浏览器巡检已完成',
        needsOwner,
        sessionId: res.sessionId,
      }
    },
    runDirectorPrompt: async input => {
      const director = opts.getDirector()
      if (!director) throw new Error('SA助手尚未就绪')
      // 默认在隔离的定时巡检专用会话中执行，避免高频静默巡检反复灌入主人主对话导致上下文爆炸；
      // 若允许后台使用受控浏览器，也强制走隔离 `schedule:<id>` 会话（符合 scheduledBrowserSession 绑定校验），再按需同步到主会话。
      if ((input.shareMainSession !== true || input.allowBrowser === true) && input.scheduleId) {
        const isoUserId = `schedule:${input.scheduleId}`
        const isoTitle = `定时巡检：${(input.scheduleName || input.scheduleId).slice(0, 48)}`
        const isoSession = director.store.getOrCreateSession('web', isoUserId, isoTitle)
        // 每次启动前先归档旧巡检轮次，确保巡检上下文永久轻量可控（不滚动膨胀）
        director.store.archiveMessages(isoSession.id)
        const promptBody = input.botHandle ? `@${input.botHandle} ${input.prompt}` : input.prompt
        const res = await director.chat({
          text: promptBody,
          channel: 'web',
          userId: isoUserId,
          sessionId: isoSession.id,
          deliverToWechat: false,
          ...(input.allowBrowser === true ? { allowScheduledBrowser: true } : {}),
          ...(input.botHandle ? { botHandle: input.botHandle } : {}),
          autoTrigger: { eventKind: 'schedule', targetId: input.scheduleId },
        })
        const actionable = !res.modelFailed && !isSilentScheduleReply(res.reply)
        if (actionable && (input.shareMainSession === true || (input.deliverToWechat && input.channel !== 'web'))) {
          const targetSession = director.store.getOrCreateSession(input.channel, input.userId)
          director.recordEventInSession(
            targetSession.id,
            `[定时巡检${input.allowBrowser ? '（浏览器）' : ''}：${input.scheduleName || input.scheduleId}]\n${res.reply.slice(0, 1_500)}`,
            { eventKind: 'schedule.alert', alertKey: `schedule:${input.scheduleId}` },
          )
          if (input.deliverToWechat && input.channel !== 'web') {
            await director.deliverChannelMessage(input.channel, input.userId, res.reply, {
              queueUndeliveredOnFailure: true,
              session: targetSession,
            })
          }
        }
        return { reply: res.reply, sessionId: res.sessionId }
      }
      const res = await director.chat({
        text: input.botHandle ? `@${input.botHandle} ${input.prompt}` : input.prompt,
        channel: input.channel,
        userId: input.userId,
        deliverToWechat: input.deliverToWechat,
        ...(input.botHandle ? { botHandle: input.botHandle } : {}),
        autoTrigger: { eventKind: 'schedule', targetId: input.scheduleId || 'schedule' },
      })
      return { reply: res.reply, sessionId: res.sessionId }
    },
    notifyAlert: async alertInput => {
      await opts.notifyAlert?.(alertInput)
      await webPushPair.service.broadcast({
        title: alertInput.title,
        body: alertInput.text,
        url: '/#/schedules',
        tag: 'ghosyn-schedule',
      }).catch(() => {})
    },
    onError: error => console.error(`superagentd: scheduler tick failed: ${error instanceof Error ? error.message : String(error)}`),
  })

  opts.plugins.register(createMemoryAndSkillsPlugin({
    memories,
    skills,
    redact: opts.redact,
    getTicketSummary: opts.getTicketSummary,
    afterCommit: opts.afterCommit,
  }))

  opts.plugins.register(createContractsPlugin({
    contracts,
    memories,
    redact: opts.redact,
    ...(opts.getGoals ? { getGoals: opts.getGoals } : {}),
    ...(opts.getGoalDefaults ? { getGoalDefaults: opts.getGoalDefaults } : {}),
    ...(opts.notifyTicket ? { notifyTicket: opts.notifyTicket } : {}),
  }))

  opts.plugins.register(createSchedulerPlugin(scheduler, {
    getTicketSummary: opts.getTicketSummary,
    afterCommit: opts.afterCommit,
  }))

  browserPluginRef = createBrowserPlugin({
    stateDir: opts.stateDir,
    workspaceRoot: opts.workspaceRoot,
    db: opts.db,
    skills,
    scheduler,
    origins: process.env.SA_BROWSER_ORIGINS ?? '',
    ...(opts.getBrowserUpstreamProxy ? { upstreamProxy: opts.getBrowserUpstreamProxy } : {}),
    paused: opts.isPaused,
    redact: opts.redact,
    session: id => opts.getDirector()?.store.getSession(id),
  })
  opts.plugins.register(browserPluginRef)

  opts.plugins.register(createEngineeringFactoryPlugin({
    runners,
    scriptRunner,
    workspaceRoot: opts.workspaceRoot,
    getProjects: () => opts.getProjects?.(),
    getGoals: () => opts.getGoals?.(),
    getAdminHost: opts.getAdminHost,
    ...(opts.createTicketPr ? { createTicketPr: opts.createTicketPr } : {}),
  }))

  opts.plugins.register(createMissionsPlugin({
    missions,
    getTicketResult: ticketId => {
      const info = opts.getTicketSummary(ticketId)
      if (!info) return undefined
      const meta = resolveTicketRuntimeMeta(ticketId)
      return {
        outcome: info.outcome ?? 'closed',
        summary: info.summary ?? '',
        ...(info.artifacts ? { artifacts: info.artifacts } : {}),
        ...(info.commitSha ? { commitSha: info.commitSha } : {}),
        ...(meta.cwd ? { cwd: meta.cwd } : {}),
        ...(meta.runnerId ? { runnerId: meta.runnerId } : {}),
      }
    },
    getTicketInfo: ticketId => {
      const meta = resolveTicketRuntimeMeta(ticketId)
      const summary = opts.getTicketSummary(ticketId)
      const ticketStatus = meta.ticketStatus ?? summary?.outcome
      const costUsd = opts.ledger.ticketTotals(ticketId).usd
      if (!meta.runnerId && !meta.model && !ticketStatus && !(costUsd > 0)) return undefined
      return {
        ...(meta.runnerId ? { runnerId: meta.runnerId } : {}),
        ...(meta.model ? { model: meta.model } : {}),
        ...(ticketStatus ? { ticketStatus } : {}),
        ...(costUsd > 0 ? { costUsd } : {}),
      }
    },
    getMissionCostUsd: (missionId, ticketIds) => opts.ledger.missionTotals(missionId, ticketIds).usd,
    afterCommit: opts.afterCommit,
  }))

  opts.plugins.register(createRemoteNodesPlugin(remoteNodes))
  opts.plugins.register(createEvolutionPlugin({
    memories,
    skills,
    skillEvolution,
    autoObserver: skillAutoObserver,
    pluginEvolution,
    benchmarks,
    getTicketSummary: opts.getTicketSummary,
    afterCommit: opts.afterCommit,
  }))

  for (const suite of createAllInOneSuitePlugins()) {
    opts.plugins.register(suite)
  }

  // ---- Boost 全栈超车能力插件群（沙箱交付物 / SaaS OAuth 连接器 / 个人知识库 RAG / 幕僚长团队 / 策略与代位凭据 / 双向语音多模态 / 桌面 GUI / PWA 推送 / 海外 IM） ----
  const artifactsPair = createArtifactsPlugin({ db: opts.db, stateDir: opts.stateDir, redact: opts.redact })
  opts.plugins.register(artifactsPair.plugin)

  const knowledgePair = createKnowledgePlugin({ db: opts.db, redact: opts.redact })
  opts.plugins.register(knowledgePair.plugin)

  const botTeamPair = createBotTeamPlugin({
    db: opts.db,
    memories,
    scheduler,
    runBotTurn: async input => {
      const director = opts.getDirector()
      if (!director) throw new Error('GY 智能体尚未就绪')
      const res = await director.chat({
        text: `@${input.bot.handle} ${input.task}`,
        channel: 'web',
        userId: `bot-relay:${input.bot.handle}`,
        sessionId: input.sessionId,
        deliverToWechat: false,
        botHandle: input.bot.handle,
      })
      return { reply: res.reply }
    },
  })
  opts.plugins.register(botTeamPair.plugin)

  let policyRulesRef: PolicyRuleStore | undefined
  let sentinelRef: SentinelProxyService | undefined
  if (opts.vault) {
    const connectorsPair = createConnectorsPlugin({ db: opts.db, vault: opts.vault })
    opts.plugins.register(connectorsPair.plugin)

    const securityPair = createSecuritySentinelPlugin({ db: opts.db, vault: opts.vault, events: opts.events })
    policyRulesRef = securityPair.policies
    sentinelRef = securityPair.sentinel
    opts.plugins.register(securityPair.plugin)

    const globalImPair = createGlobalImPlugin({
      db: opts.db,
      vault: opts.vault,
      events: opts.events,
      onInbound: async msg => {
        const director = opts.getDirector()
        if (!director) return undefined
        const res = await director.chat({
          text: msg.text,
          channel: 'web',
          userId: `${msg.provider}:${msg.chatId}`,
          deliverToWechat: false,
        })
        return res.reply
      },
    })
    opts.plugins.register(globalImPair.plugin)
  }

  if (opts.stt) {
    const multimodalPair = createMultimodalPlugin({
      db: opts.db,
      stt: opts.stt,
      artifacts: artifactsPair.store,
      dispatchTicket: async input => {
        const host = opts.getAdminHost()
        if (!host) throw new Error('控制台宿主尚未就绪')
        return host.createTicket(input.text)
      },
      ...(opts.sendWechatVoice ? { sendWechatVoice: opts.sendWechatVoice } : {}),
    })
    opts.plugins.register(multimodalPair.plugin)
  }

  const desktopPair = createDesktopPlugin({ isPaused: opts.isPaused, events: opts.events })
  opts.plugins.register(desktopPair.plugin)

  opts.plugins.register(webPushPair.plugin)

  const presets = new AgentPresetStore(opts.db)
  const customPlugins = new CustomPluginManager({
    stateDir: opts.stateDir,
    registry: opts.plugins,
    redact: opts.redact,
    defaultCwd: opts.workspaceRoot,
    ...(sentinelRef ? { sentinel: sentinelRef } : {}),
  })
  const customScan = customPlugins.loadAll()
  if (customScan.errors.length > 0 && !process.env.VITEST) {
    console.warn(`superagentd: failed loading custom plugins: ${JSON.stringify(customScan.errors)}`)
  }

  return {
    memories,
    skills,
    contracts,
    scheduler,
    runners,
    scriptRunner,
    missions,
    remoteNodes,
    skillEvolution,
    skillAutoObserver,
    pluginEvolution,
    benchmarks,
    customPlugins,
    presets,
    ...(policyRulesRef ? { policyRules: policyRulesRef } : {}),
    ...(sentinelRef ? { sentinel: sentinelRef } : {}),
    webPush: webPushPair.service,
  }
}
