/**
 * Composition root of superagentd.
 *
 * Startup order: state-directory lock, SQLite, effect queue, Engine (with the CLI Source, direct assessor, outbox and
 * the executor proxy), model gateway and worker MCP endpoint on ephemeral loopback ports, PiExecutor, interrupted
 * assignment recovery, the two-second pass, and finally the effect queue. `stop()` walks that order backwards.
 *
 * Each launch gets a random ticket token. The launcher writes a per-ticket Pi configuration directory whose models.json
 * points the built-in `deepseek` provider at the gateway and whose mcp.json points at the worker MCP endpoint; both
 * authenticate with the token. The gateway and MCP endpoint resolve tokens through the same table, so a token dies with
 * its assignment.
 */
import { execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { applyPendingRestoreIfAny, createBackup, listBackups } from './admin/backup.ts'
import { ApiKeyStore } from './admin/api-keys.ts'
import { WebhookService } from './admin/webhooks.ts'
import { ModelHealthTracker } from './gateway/health.ts'
import { ExternalMcpManager } from './mcp/external.ts'
import { buildPiMcpConfig, resolveHostCacheRoot, resolveHostToolsRoot } from './mcp/pi-mcp-config.ts'
import { fileURLToPath } from 'node:url'
import { Engine, canRetry, key, latestAssignment, latestReport, threadKey, ticketStage, waitsForPerson } from './core/index.ts'
import { Ledger } from './ledger/ledger.ts'
import { EventLog, describeDomainEvent } from './ledger/events.ts'
import { AdminAuth, createCliToken } from './admin/auth.ts'
import { AdminError } from './admin/host.ts'
import { OptionsStore, defaultOptions, findModel, formatRef, parseRef, type ModelRef } from './admin/options.ts'
import { Vault, VaultError } from './admin/vault.ts'
import { GithubClient } from './admin/github.ts'
import { buildProxyEnv, createProxyFetch, parseLocalProxyPort } from './net/proxy-fetch.ts'
import { TicketLinks } from './admin/links.ts'
import { PreviewStore, discoverWebPreview, type PreviewRegistration } from './admin/preview.ts'
import { ProjectService, type ProjectMode } from './projects/service.ts'
import { CouncilService } from './council/service.ts'
import { readProjectProfile } from './council/profile.ts'
import { createAdminApi } from './admin/api.ts'
import { createRuntimeAdminHost } from './admin/runtime-host.ts'
import { createConsoleServer, registerBuiltinDescriptors } from './runtime/console-server.ts'
import { materializeStagedAttachments } from './admin/workbench-attachments.ts'
import { wireCorePlugins } from './runtime/plugin-wiring.ts'
import { PluginRegistry } from './plugins/registry.ts'
import type { MemoryStore } from './memory/store.ts'
import type { SkillStore } from './skills/store.ts'
import type { ContractStore } from './contracts/store.ts'
import type { SchedulerService } from './scheduler/service.ts'
import type { RunnerRegistry } from './executor/runner.ts'
import type { MissionService } from './missions/service.ts'
import type { RemoteNodeService } from './remote/service.ts'
import type { DomainEvent, Executor } from './core/index.ts'
import type { Trigger } from './core/model.ts'
import { allowedSender, assessmentOutcome, settingsPolicy } from './policy.ts'
import { SqliteRepositories } from './store/sqlite.ts'
import { Effects } from './effects/effects.ts'
import { PiExecutor } from './executor/pi-executor.ts'
import {
  buildPiHostLaunch, guardPiHostMcp, piHostBaseEnv, piHostGrants, preparePiHostWorkspace,
  resolvePiHostScope, resolvePiLauncherMode, sharedCliEnvironment,
} from './executor/pi-host.ts'
import { copyLatestSessionForFork } from './executor/pi-sessions.ts'
import { MultiRunnerExecutor, type TicketRunnerSelection, type ToolProviderRuntimeConfig } from './executor/runner-executor.ts'
import { ALL_SYNC_TOOLS, ToolSyncService, normalizeSyncToolId } from './tools/sync-service.ts'
import { DOMAIN_DEFAULT_TOOL, LocalProviderProxy } from './tools/local-proxy.ts'
import { ProxyProbeService } from './tools/proxy-probe.ts'
import { ActivityLog } from './executor/activity.ts'
import { PiVersionService } from './executor/pi-versions.ts'
import { AiToolVersionService } from './executor/ai-tool-versions.ts'
import { DevEnvService } from './executor/dev-env.ts'
import { CollabChoices, collabFile, collabSystemPrompt, splitAgentToken } from './executor/collab.ts'
import { GoalService, resolveGoal, type GoalSpec, type JudgeInput, type JudgeResult } from './goal/service.ts'
import { WebSearchService, formatHits } from './web/search.ts'
import { keySecretName, writeSshFiles } from './ssh/connections.ts'
import { JUDGE_SYSTEM, judgeUser, parseVerdict } from './goal/judge.ts'
import { localContext, localFiles, localRunner } from './goal/runner.ts'
import { createGateway, type Gateway } from './gateway/gateway.ts'
import { rewriteHarnessPhrase } from './gateway/rewrite.ts'
import { createWorkerMcpServer, type WorkerMcpServer } from './mcp/worker-server.ts'
import { CliSource } from './sources/cli.ts'
import { FEISHU_SOURCE, FeishuSource } from './sources/feishu.ts'
import { EmailSource, type EmailConfig, type EmailEvent } from './sources/email.ts'
import { WECHAT_SOURCE, WechatSource, type WechatEvent } from './sources/wechat.ts'
import { SqliteVaultIlinkStore } from './sources/wechat-ilink.ts'
import { LocalSttService } from './audio/local-stt.ts'
import { QqSource, type QqEvent } from './sources/qq.ts'
import { PentestService } from './pentest/service.ts'
import { DirectorStore } from './director/store.ts'
import { DirectorService } from './director/service.ts'
import { DirectorBridge } from './director/bridge.ts'
import { DirectorWatchdog } from './director/watchdog.ts'
import { HostOpsService } from './director/host-ops.ts'
import { continuationIntent, pickContinuation, FEISHU_CONTINUE_WINDOW_MS, type ContinuationCandidate } from './sources/feishu-continue.ts'
import { FeishuWs } from './sources/feishu-ws.ts'
import { CompositeScope } from './sources/composite.ts'
import { ModelAssessor, type AssessorConfig } from './assessor/model.ts'
import { callModel, type ModelTarget } from './assessor/model-call.ts'
import { discoverModels as discoverProviderModels } from './admin/model-discovery.ts'
import type { DiscoverInput, DiscoverResult } from './admin/host.ts'
import { ModelChoices } from './ledger/choices.ts'
import { costOf } from './gateway/pricing.ts'
import { buildPiModels, launchArgs, resolvePiThinkingLevel, InvalidModelError } from './executor/pi-models.ts'
import { TicketLaunchPrefsStore } from './executor/launch-prefs.ts'
import { validateCustomDir } from './shared/path-guard.ts'
import type { RunnerPermissionMode, SyncToolId, ThinkingLevel } from './shared/api-types.ts'
import { Outbox } from './outbox/outbox.ts'
import { createControlServer, type AskResult, type ControlServer, type Overview, type TicketSummary, type TicketView } from './control/server.ts'
import { loadSettings, saveSettings, type Config } from './config.ts'

interface TokenEntry {
  ticketId: string
  assignmentId: string
  role: string
  toolId?: SyncToolId
}

/** Pi extension behind multi-model collaboration; copied into each ticket's Pi config directory at launch. */
const COLLAB_EXTENSION = join(dirname(fileURLToPath(import.meta.url)), '..', 'deploy', 'pi-ext', 'collab.ts')
/** Pi extension with `web_search` and `web_fetch`; copied next to the collaboration extension, and loaded by sub-agents with `-e`. */
const WEB_EXTENSION = join(dirname(fileURLToPath(import.meta.url)), '..', 'deploy', 'pi-ext', 'web.ts')

/** Version reported to the console and written into the start event. */
export const VERSION = '0.1.0'

/**
 * Make a launcher script executable again.
 *
 * Copying a file (scp, unzip, an editor's "save as") rewrites it with the umask's mode, so the executable bit a deploy
 * script depends on silently disappears and the next spawn fails with EACCES. Repairing the mode is safe: the file is
 * the operator's own launcher. A bare command name (`pi`) is resolved through PATH and left alone.
 */
function ensureLauncherExecutable(command: string): 'ok' | 'fixed' | 'missing' | 'skipped' {
  if (!command.includes('/') && !command.includes('\\')) return 'skipped'
  try {
    const mode = statSync(command).mode
    if ((mode & 0o111) !== 0) return 'ok'
    chmodSync(command, mode | 0o755)
    return 'fixed'
  } catch {
    return 'missing'
  }
}

export interface Runtime {
  readonly config: Config
  readonly stateDir: string
  readonly engine: Engine
  readonly repo: SqliteRepositories
  readonly effects: Effects
  readonly executor: PiExecutor
  readonly outbox: Outbox
  readonly source: CliSource
  readonly gateway: Gateway
  readonly mcp: WorkerMcpServer
  readonly control: ControlServer
  readonly gatewayUrl: string
  readonly mcpUrl: string
  readonly controlUrl: string
  readonly adminUrl: string
  readonly director: DirectorService
  readonly plugins: PluginRegistry
  readonly memories: MemoryStore
  readonly skills: SkillStore
  readonly contracts: ContractStore
  readonly scheduler: SchedulerService
  readonly goals: GoalService
  readonly runners: RunnerRegistry
  readonly missions: MissionService
  readonly remoteNodes: RemoteNodeService
  ask(text: string, opts?: { model?: string }): Promise<AskResult>
  /** The intake both Feishu transports use, exposed so tests exercise the same continuation path. */
  feishuIntake(trigger: Trigger): void
  ticket(id: string): TicketView | undefined
  tickets(): TicketSummary[]
  /** Stop in reverse startup order; `reason` (a signal name) is recorded in the event log. */
  stop(reason?: string): Promise<void>
}

const LOCK_FILE = 'superagentd.lock'
const CONTROL_FILE = 'control.json'
/** How stale the newest state backup may become before the hourly check writes another one. */
const BACKUP_INTERVAL_MS = 24 * 60 * 60 * 1000
const BACKUP_CHECK_MS = 60 * 60 * 1000

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM means the process exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** Take the state-directory lock, clearing a lock whose process is gone. */
function acquireStateLock(stateDir: string): () => void {
  const file = join(stateDir, LOCK_FILE)
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(file, 'wx')
      try {
        writeSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }))
      } finally {
        closeSync(fd)
      }
      return () => { try { rmSync(file, { force: true }) } catch { /* already gone */ } }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      let pid: number | undefined
      try {
        const value = JSON.parse(readFileSync(file, 'utf8')) as { pid?: unknown }
        if (typeof value.pid === 'number' && Number.isInteger(value.pid)) pid = value.pid
      } catch { /* unreadable lock: treat as stale */ }
      if (pid !== undefined && pid !== process.pid && alive(pid)) {
        throw new Error(`Another superagentd is already running for ${stateDir} (pid ${pid})`)
      }
      // Same pid means this process already holds the lock; two runtimes in one process still must not share a state dir.
      if (pid === process.pid) throw new Error(`Another superagentd is already running for ${stateDir} (pid ${pid})`)
      rmSync(file, { force: true })
    }
  }
  throw new Error(`Could not acquire the state directory lock: ${file}`)
}

export async function createRuntime(config: Config): Promise<Runtime> {
  const stateDir = resolve(config.stateDir)
  /** Where each ticket's workspace lives; the launcher mounts `<workspaceRoot>/<ticketId>` as `/workspace`. */
  const workspaceRoot = process.env.SA_WORKSPACE_ROOT ?? join(process.env.HOME ?? stateDir, 'superagent-workspaces')
  /**
   * The project library deliberately lives outside `state/`: daily state backups must never include multi-gigabyte
   * project trees.
   */
  const projectsRoot = process.env.SA_PROJECTS_ROOT ?? join(process.env.HOME ?? stateDir, 'superagent-projects')
  /** Email attachments are staged here by trigger id, then copied into the ticket's `inbox/` at launch. */
  const emailInbox = join(stateDir, 'inbox')
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const releaseLock = acquireStateLock(stateDir)
  const cleanup: (() => unknown)[] = []

  try {
    applyPendingRestoreIfAny(stateDir)
    const repo = new SqliteRepositories(join(stateDir, 'state.sqlite'))
    cleanup.push(() => { if (repo.db.isOpen) repo.close() })
    // Pull-request links are durable beside the tickets; deleting a ticket removes its rows in the repository.
    const links = new TicketLinks({ db: repo.db })
    /**
     * Copy staged email attachments for every trigger of this ticket into `<workspace>/inbox/`.
     * Staging is per message (`state/inbox/<triggerId>`), so follow-up mail lands in the same ticket directory.
     */
    const copyEmailAttachments = (ticketId: string, triggerIds: readonly string[]): void => {
      const inbox = join(workspaceRoot, ticketId, 'inbox')
      for (const triggerId of new Set(triggerIds)) {
        let entries
        try {
          entries = readdirSync(join(emailInbox, triggerId), { withFileTypes: true })
        } catch {
          continue
        }
        try {
          mkdirSync(inbox, { recursive: true, mode: 0o700 })
        } catch {
          continue
        }
        for (const entry of entries) {
          if (!entry.isFile()) continue
          const target = join(inbox, entry.name)
          if (existsSync(target)) continue
          try {
            copyFileSync(join(emailInbox, triggerId, entry.name), target)
          } catch {
            // A single file that cannot be copied must not stop the launch.
          }
        }
      }
    }

    const effects = new Effects(repo.db, {
      pollMs: 50,
      onError: error => console.error(`superagentd: effect failed: ${error instanceof Error ? error.message : String(error)}`),
    })
    cleanup.push(() => effects.drain())

    // Policy settings are persisted canonically; a later start reads the same bytes back.
    const settingsPath = join(stateDir, 'settings.json')
    // `let`: the admin console replaces the policy at run time; `policy()` below reads the current value on every call.
    let settings = existsSync(settingsPath) ? loadSettings(settingsPath) : config.policy
    if (!existsSync(settingsPath)) saveSettings(settingsPath, settings)

    const ledger = new Ledger(repo.db)
    const events = new EventLog(repo.db)
    const modelHealth = new ModelHealthTracker()
    const configuredLauncherMode = resolvePiLauncherMode(config.launcher.command)
    // 统一只保留宿主机原生 Pi（custom 保留给测试桩；旧配置若指向 pi-container.sh 则平滑回退为宿主机 `pi`）
    const piLauncherMode = configuredLauncherMode === 'custom' ? 'custom' : 'host'
    const piCommand = configuredLauncherMode === 'container' ? 'pi' : config.launcher.command
    const nativePi = piLauncherMode === 'host'
    const protectedPorts: number[] = []
    if (configuredLauncherMode === 'container') {
      console.info('superagentd: 检测到旧版容器启动器 pi-container.sh，已自动统一切换为宿主机原生 Pi 模式以共享全局开发与编译环境。')
      try {
        events.add({ kind: 'system.launcher', level: 'info', text: '已统一为宿主机原生 Pi 模式（与全部 AI 工具共享开发和编译环境）。' })
      } catch { /* best effort */ }
    } else if (piLauncherMode === 'custom') {
      events.add({ kind: 'system.launcher', level: 'info', text: 'Pi 使用自定义启动器，沿用原有环境，不自动切换为宿主机模式。' })
    }
    modelHealth.seedFromSqlite(repo.db)
    const apiKeys = new ApiKeyStore(stateDir)
    // The vault owns encrypted values, per-ticket grants and AI requests; events carry names only.
    const vault = new Vault(join(stateDir, 'vault.json'), {
      env: process.env,
      onEvent: event => {
        try {
          events.add(event)
        } catch {
          // A log failure must not undo a vault operation that already happened.
        }
      },
    })
    const externalMcp = new ExternalMcpManager({ redact: text => vault.redactSecrets(text) })
    // options.json is the single source of run-time configuration; config.maxSlots and the environment only seed it.
    const defaults = defaultOptions(process.env)
    defaults.executor.maxWorkers = Math.min(8, Math.max(1, config.maxSlots))
    const seededKey = process.env[config.deepseekApiKeyEnv]
    if (seededKey) defaults.models.providers[0]!.apiKey = seededKey
    // Per-ticket model choices, keyed by trigger id; they share the runtime database.
    const choices = new ModelChoices(repo.db)
    const launchPrefs = new TicketLaunchPrefsStore(repo.db)
    const collabChoices = new CollabChoices(repo.db)
    /** Secrets requested with a new ticket, keyed by its trigger id until the first launch grants them. */
    const pendingSecrets = new Map<string, string[]>()
    /** 分叉承接的来源工单，按新工单的 trigger id 登记，直到它的会话真正开始（续接）为止。 */
    const pendingForks = new Map<string, string>()
    /** 工作台新对话预上传的暂存附件，按 trigger id 登记，首次启动前物化进 `<workspace>/uploads/`。 */
    const pendingWorkbenchAttachments = new Map<string, string[]>()
    const materializePendingWorkbenchAttachments = (ticketId: string, triggerIds: readonly string[]): void => {
      const stageIds: string[] = []
      for (const tid of new Set(triggerIds)) {
        const list = pendingWorkbenchAttachments.get(tid)
        if (list && list.length > 0) stageIds.push(...list)
      }
      if (stageIds.length === 0) return
      try {
        materializeStagedAttachments(stateDir, stageIds, join(workspaceRoot, ticketId))
      } catch { /* best effort */ }
    }
    const optionsStore = new OptionsStore(join(stateDir, 'options.json'), defaults)
    // Projects live on the runtime database; construction also recovers an interrupted extraction and stale uploads.
    const projects = new ProjectService({
      db: repo.db,
      root: projectsRoot,
      workspaceRoot,
      limits: () => optionsStore.get().projects,
      proxyEnv: () => {
        const proxy = optionsStore.get().proxy
        return proxy.enabled && proxy.applyToGithub ? buildProxyEnv(proxy) : {}
      },
    })
    cleanup.push(() => projects.close())
    const auth = new AdminAuth({ stateDir })
    const cliToken = createCliToken(stateDir)
    const cliTokenFile = join(stateDir, 'cli-token')
    cleanup.push(() => rmSync(cliTokenFile, { force: true }))
    const adminInit = auth.init()
    if (adminInit.generated) {
      console.log(`superagentd: admin console password (shown once, change it in the console): ${adminInit.plaintext}`)
    }
    // The log must never look empty after a restart: the first row is always this start, with what it started with.
    try {
      events.add({
        kind: 'system.start', level: 'info', text: '服务已启动',
        data: { version: VERSION, stateDir, adminPort: config.adminPort, maxSlots: config.maxSlots },
      })
    } catch (error) {
      console.error(`superagentd: event log failed: ${error instanceof Error ? error.message : String(error)}`)
    }

    // State backups: one at startup and then daily, checked hourly. The archive holds a consistent SQLite snapshot and
    // the small configuration files; a failure is logged and never stops the daemon from starting.
    const backupDir = process.env.SA_BACKUP_DIR ?? join(homedir(), 'superagent-backups')
    const runBackup = async (why: string): Promise<void> => {
      try {
        const item = await createBackup({ stateDir, backupDir, db: repo.db })
        try {
          events.add({
            kind: 'system.backup', level: 'info', text: `已备份状态：${item.name}`,
            data: { name: item.name, bytes: item.bytes, why },
          })
        } catch { /* the archive exists; the log line is best effort */ }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        try {
          events.add({ kind: 'system.backup', level: 'warn', text: `状态备份失败：${message}`, data: { why } })
        } catch { /* best effort */ }
        console.error(`superagentd: state backup failed: ${message}`)
      }
    }
    await runBackup('startup')

    // A launcher that lost its executable bit (any plain file copy does that) only fails once a ticket starts, as an
    // opaque EACCES from spawn. Repair it at startup and report what happened, so a redeploy never leaves it broken.
    const launcherRepair = ensureLauncherExecutable(config.launcher.command)
    if (launcherRepair === 'fixed' || launcherRepair === 'missing') {
      const text = launcherRepair === 'fixed'
        ? '启动脚本缺少可执行权限，已自动修复'
        : '启动脚本不存在，任务会无法启动'
      try {
        events.add({ kind: 'system.launcher', level: launcherRepair === 'fixed' ? 'warn' : 'error', text, data: { command: config.launcher.command } })
      } catch { /* the log is best effort */ }
      console.error(`superagentd: ${text}: ${config.launcher.command}`)
    }

    const source = new CliSource({ operatorId: config.operatorId })
    // Every outbound line is redacted on the way in, so a secret value never reaches a channel or the console.
    const outbox = new Outbox({ db: repo.db, effects, redact: text => vault.redactSecrets(text) })
    /** Feishu events go to the log best effort; the callback has already answered, so a log failure changes nothing. */
    const recordFeishu = (event: { kind: string; level: 'info' | 'warn' | 'error'; text: string; data?: Record<string, unknown> }): void => {
      try {
        events.add({ kind: event.kind, level: event.level, text: event.text, ...(event.data === undefined ? {} : { data: event.data }) })
      } catch { /* best effort */ }
    }
    /**
     * A private-chat message joins the newest ticket of the same chat within the window, unless it starts with a command
     * that asks for a new task. Only listed senders continue: an unlisted sender keeps its fresh thread and the Policy
     * decides it as before. Mutates the Trigger's thread and returns what it joined.
     */
    const continueFeishu = (trigger: Trigger): { ticketId: string; title: string } | undefined => {
      if (trigger.source !== FEISHU_SOURCE || trigger.meta.chatType !== 'p2p') return undefined
      const intent = continuationIntent(trigger.text)
      trigger.text = intent.text
      if (intent.kind === 'new' || !allowedSender(settings, trigger.actor)) return undefined
      const chatId = typeof trigger.meta.chatId === 'string' ? trigger.meta.chatId : trigger.channel?.address.chatId ?? ''
      if (chatId === '') return undefined
      const prefix = `${chatId}:`
      const candidates: ContinuationCandidate[] = []
      const titles = new Map<string, string>()
      for (const ticket of repo.tickets.list()) {
        const threads = new Set<string>()
        for (const channel of ticket.channels) {
          if (channel.source === FEISHU_SOURCE && channel.thread.startsWith(prefix)) threads.add(channel.thread)
        }
        for (const ref of repo.triggers.get(ticket.origin.triggerId)?.threads ?? []) {
          if (ref.source === FEISHU_SOURCE && ref.id.startsWith(prefix)) threads.add(ref.id)
        }
        for (const input of ticket.inputs) {
          if (input.kind !== 'trigger') continue
          for (const ref of repo.triggers.get(input.triggerId)?.threads ?? []) {
            if (ref.source === FEISHU_SOURCE && ref.id.startsWith(prefix)) threads.add(ref.id)
          }
        }
        let threadId: string | undefined
        let threadAt = ''
        for (const id of threads) {
          const thread = repo.threads.get(threadKey({ source: FEISHU_SOURCE, id }))
          // Only a thread the ticket is still subscribed to can hand it the message.
          if (!thread?.subscriptions.includes(ticket.id)) continue
          const at = thread.lastAt ?? ''
          if (threadId === undefined || at > threadAt) {
            threadId = id
            threadAt = at
          }
        }
        if (threadId === undefined) continue
        candidates.push({
          ticketId: ticket.id,
          threadId,
          lastActivityAt: ticket.updatedAt > threadAt ? ticket.updatedAt : threadAt,
          endedByHuman: ticket.ended?.by === 'human',
        })
        titles.set(ticket.id, ticket.title)
      }
      const picked = pickContinuation({
        chatId, chatType: 'p2p', now: new Date(), windowMs: FEISHU_CONTINUE_WINDOW_MS, candidates,
      })
      if (!picked) return undefined
      trigger.threads = [{ source: FEISHU_SOURCE, id: picked.threadId }]
      // Replies still go under the new message, which is what the person sees; only the thread (and so the ticket) changes.
      if (trigger.channel) trigger.channel.thread = picked.threadId
      return { ticketId: picked.ticketId, title: titles.get(picked.ticketId) ?? '' }
    }
    /** The intake both Feishu transports share: store the Trigger, then let the engine and the effect queue run. */
    const feishuIntake = (trigger: Trigger): void => {
      // 私聊 + 已允许的发送者 + 飞书开启「SA助手」处理方式：交给SA助手对话，不直接建单
      const fsOpts = optionsStore.get()
      if (
        director && fsOpts.director.enabled && fsOpts.feishu.routingMode === 'director'
        && trigger.meta.chatType === 'p2p' && allowedSender(settings, trigger.actor)
      ) {
        const chatId = typeof trigger.meta.chatId === 'string' ? trigger.meta.chatId : trigger.channel?.address.chatId ?? ''
        const messageId = trigger.channel?.address.messageId ?? ''
        recordFeishu({
          kind: 'feishu.received',
          level: 'info',
          text: '收到飞书消息（已交由SA助手）',
          data: { chatType: 'p2p', route: 'director' },
        })
        director.handleFeishuInbound({ from: trigger.actor.id, chatId, messageId, text: trigger.text })
        return
      }
      let continued: { ticketId: string; title: string } | undefined
      try {
        continued = continueFeishu(trigger)
        const receive = engine.receive(trigger)
        if (receive === 'stored') {
          engine.evaluateDue()
          effects.kick()
        } else {
          continued = undefined
        }
      } catch (error) {
        console.error(`superagentd: feishu intake failed: ${error instanceof Error ? error.message : String(error)}`)
        return
      }
      recordFeishu({
        kind: 'feishu.received',
        level: 'info',
        text: '收到飞书消息',
        data: { chatType: trigger.meta.chatType, threadId: trigger.threads[0]?.id, triggerId: trigger.id },
      })
      if (!continued) return
      const title = Array.from(continued.title).slice(0, 20).join('')
      recordFeishu({
        kind: 'feishu.continued',
        level: 'info',
        text: `并入任务「${title}」`,
        data: { ticketId: continued.ticketId },
      })
      // A stopped or non-resumable ticket kept its state; do not tell the person the message merged then.
      const ticket = repo.tickets.get(continued.ticketId)
      if (!ticket || ticket.ended || !trigger.channel) return
      outbox.send({
        id: key('feishu-continued', trigger.id),
        channel: trigger.channel,
        text: `已并入任务「${title}」。要另开新任务，请以「新任务：」开头。`,
        kind: 'notice',
      })
    }
    const feishuCardAction = async (event: import('./sources/feishu-cards.ts').FeishuCardActionEvent) => {
      if (!director) return { toast: { type: 'warning' as const, content: 'SA助手尚未就绪，请稍后再试' } }
      return director.handleFeishuCardAction(event)
    }
    const feishu = new FeishuSource({
      config: () => optionsStore.get().feishu,
      onTrigger: feishuIntake,
      onCardAction: feishuCardAction,
      onEvent: event => recordFeishu(event),
    })
    // The long connection is the alternative transport for apps whose event subscription is not an HTTP callback.
    const feishuWs = new FeishuWs({
      config: () => {
        const cfg = optionsStore.get().feishu
        return {
          appId: cfg.appId,
          appSecret: cfg.appSecret,
          verificationToken: cfg.verificationToken,
          encryptKey: cfg.encryptKey,
          groupMode: cfg.groupMode,
        }
      },
      botOpenId: () => feishu.botOpenId(),
      onTrigger: feishuIntake,
      onCardAction: feishuCardAction,
      onEvent: event => recordFeishu(event),
      onError: error => console.error(`superagentd: feishu ws: ${error.message}`),
    })
    /** Email events go to the log best effort; text and data never carry a body or the app password. */
    const recordEmail = (event: EmailEvent): void => {
      try {
        events.add({ kind: event.kind, level: event.level, text: event.text, ...(event.data === undefined ? {} : { data: event.data }) })
      } catch { /* best effort */ }
    }
    /** Gmail's intake mirrors Feishu's: store the Trigger, then let the engine and the effect queue run. */
    const emailIntake = (trigger: Trigger): void => {
      try {
        const receive = engine.receive(trigger)
        if (receive === 'stored') {
          engine.evaluateDue()
          effects.kick()
        }
      } catch (error) {
        console.error(`superagentd: email intake failed: ${error instanceof Error ? error.message : String(error)}`)
        return
      }
      recordEmail({
        kind: 'email.received',
        level: 'info',
        text: '收到邮件',
        data: { triggerId: trigger.id, threadId: trigger.threads[0]?.id },
      })
    }
    /** The email options plus the vault password; read on every poll and delivery. */
    const emailConfig = (): EmailConfig => {
      const cfg = optionsStore.get().email
      let password = ''
      try {
        if (vault.has('GMAIL_APP_PASSWORD')) password = vault.reveal('GMAIL_APP_PASSWORD')
      } catch {
        // An undecryptable password is treated as missing; the connection test reports the failure.
      }
      return { ...cfg, password }
    }
    const email = new EmailSource({
      config: emailConfig,
      onTrigger: emailIntake,
      onEvent: recordEmail,
      attachmentRoot: emailInbox,
    })
    /** WeChat events go to the log best effort; never carries credentials. */
    const recordWechat = (event: WechatEvent): void => {
      try {
        events.add({ kind: event.kind, level: event.level, text: event.text, ...(event.data === undefined ? {} : { data: event.data }) })
      } catch { /* best effort */ }
    }
    let director: DirectorService | undefined
    let directorBridge: DirectorBridge | undefined
    const wechatDirectIntake = (trigger: Trigger): void => {
      try {
        const receive = engine.receive(trigger)
        if (receive === 'stored') {
          engine.evaluateDue()
          effects.kick()
        }
      } catch (error) {
        console.error(`superagentd: wechat intake failed: ${error instanceof Error ? error.message : String(error)}`)
        return
      }
      recordWechat({
        kind: 'wechat.received',
        level: 'info',
        text: '收到微信消息',
        data: { triggerId: trigger.id, threadId: trigger.threads[0]?.id },
      })
    }
    const wechatIntake = (trigger: Trigger): void => {
      const opts = optionsStore.get()
      if (director && opts.director.enabled && opts.wechat.routingMode === 'director') {
        const from = trigger.channel?.address.from ?? trigger.actor.id
        const chatId = trigger.channel?.address.chatId ?? from
        const messageId = trigger.channel?.address.messageId ?? trigger.id
        recordWechat({
          kind: 'wechat.received',
          level: 'info',
          text: '收到微信消息（已交由SA助手）',
          data: { from, route: 'director' },
        })
        director.handleWechatInbound({ from, chatId, messageId, text: trigger.text })
        return
      }
      wechatDirectIntake(trigger)
    }
    const localStt = new LocalSttService()
    const wechat = new WechatSource({
      config: () => optionsStore.get().wechat,
      onTrigger: wechatIntake,
      onEvent: recordWechat,
      ilinkStore: new SqliteVaultIlinkStore({ db: repo.db, vault }),
      transcribeVoice: (audio, opts) => localStt.transcribeBuffer(audio, opts),
      onIlinkConnected: ({ userId }) => {
        try {
          const cur = optionsStore.get().wechat
          const nextAllowed = userId && !cur.allowedUsers.includes(userId)
            ? [...cur.allowedUsers, userId]
            : cur.allowedUsers
          optionsStore.updateWechat({ enabled: true, mode: 'ilink', allowedUsers: nextAllowed })
          adminHost?.setWechatAllowedUsers?.(optionsStore.get().wechat.allowedUsers)
          wechat.start()
        } catch (error) {
          console.error(`superagentd: wechat auto-enable failed: ${error instanceof Error ? error.message : String(error)}`)
        }
      },
    })
    const composite = new CompositeScope([source, feishu, email, wechat])
    const recordQq = (event: QqEvent): void => {
      try {
        events.add({ kind: event.kind, level: event.level, text: event.text, ...(event.data === undefined ? {} : { data: event.data }) })
      } catch { /* best effort */ }
    }
    const qq = new QqSource({
      config: () => optionsStore.get().qq,
      onMessage: msg => {
        const opts = optionsStore.get()
        if (director && opts.director.enabled && opts.qq.routingMode === 'director') {
          recordQq({
            kind: 'qq.ws',
            level: 'info',
            text: `收到 QQ ${msg.chatType === 'group' ? '群聊' : '单聊'}消息（已交由SA助手）`,
            data: { chatType: msg.chatType, route: 'director' },
          })
          director.handleQqInbound({
            from: msg.from,
            chatId: msg.chatId,
            messageId: msg.messageId,
            text: msg.text,
            chatType: msg.chatType,
          })
          return
        }
        recordQq({
          kind: 'qq.ws',
          level: 'info',
          text: '收到 QQ 消息（直通建单模式）',
          data: { chatType: msg.chatType, route: 'direct' },
        })
        void ask(msg.text).then(async result => {
          const target = msg.chatType === 'group' ? msg.chatId : msg.from
          const tip = result.ticketId
            ? `已为你创建工单 ${result.ticketId}，完成后可通过SA助手或控制台查看交付。`
            : '消息已受理。'
          await qq.send({ to: target, chatType: msg.chatType, replyTo: msg.messageId, text: tip })
        }).catch(err => {
          console.error(`superagentd: qq direct ask failed: ${err instanceof Error ? err.message : String(err)}`)
        })
      },
      onInteraction: async ev => {
        if (!director) return { code: 1, replyText: 'SA助手尚未就绪，请稍后再试。' }
        return director.handleQqInteraction(ev)
      },
      onEvent: recordQq,
      onError: error => console.error(`superagentd: qq: ${error.message}`),
    })
    outbox.registerChannel('feishu', message => feishu.deliver(message))
    outbox.registerChannel('email', message => email.deliver(message))
    outbox.registerChannel(WECHAT_SOURCE, message => wechat.deliver(message))
    const tokens = new Map<string, TokenEntry>()
    const invalidateTicket = (ticketId: string): void => {
      for (const [token, entry] of tokens) if (entry.ticketId === ticketId) tokens.delete(token)
    }
    const invalidateAssignment = (assignmentId: string): void => {
      for (const [token, entry] of tokens) if (entry.assignmentId === assignmentId) tokens.delete(token)
    }
    const pruneTokens = (): void => {
      for (const [token, entry] of tokens) {
        const ticket = repo.tickets.get(entry.ticketId)
        const assignment = ticket?.assignments.find(item => item.id === entry.assignmentId)
        if (!ticket || ticket.ended || !assignment || assignment.state === 'ended') tokens.delete(token)
      }
    }

    let engine!: Engine
    let executor!: PiExecutor
    let multiRunner!: MultiRunnerExecutor
    const usesNativePi = (id: string): boolean => nativePi && !multiRunner?.handlesTicketId(id)
    const piScope = (ticketId: string) => {
      const row = repo.tickets.get(ticketId)
      if (!row) throw new Error('找不到当前工单')
      return resolvePiHostScope({
        stateDir, projectsRoot, workspaceRoot, ticketId,
        customDir: launchPrefs.getByTicketId(ticketId, row.origin.triggerId)?.customDir,
        project: projects.ticketProject(ticketId, row.origin.triggerId),
      })
    }
    const piCwd = (id: string): string | undefined => {
      if (!usesNativePi(id)) return undefined
      try { return piScope(id).cwd } catch { return undefined } // not prepared or already removed
    }
    const ticketGitRoot = (id: string) => usesNativePi(id) ? piCwd(id) : join(workspaceRoot, id, 'project')
    // Preview links and their host ports live beside the tickets; `isRunning` reads both Pi and MultiRunner executors.
    const previews = new PreviewStore({
      db: repo.db,
      options: () => optionsStore.get().preview,
      isRunning: ticketId => (executor?.isRunning(ticketId) ?? false) || (multiRunner?.isRunning(ticketId) ?? false),
    })

    const isInsideSafeRoot = (root: string, target: string): boolean => {
      const b = process.platform === 'win32' ? root.toLowerCase() : root
      const p = process.platform === 'win32' ? target.toLowerCase() : target
      return p === b || p.startsWith(b.endsWith(sep) ? b : `${b}${sep}`)
    }

    const resolveTicketAllowedRoots = (ticketId: string): {
      ws: string
      roots: string[]
      defaultCwd: string
    } => {
      const ws = join(workspaceRoot, ticketId)
      const roots: string[] = []
      try { roots.push(realpathSync(ws)) } catch { roots.push(resolve(ws)) }

      const ticketRow = repo.tickets.get(ticketId)
      const eff = launchPrefs.getEffective(ticketId, ticketRow?.origin.triggerId)
      let validCustomDir: string | undefined
      if (eff.customDir) {
        const checked = validateCustomDir(eff.customDir, { stateDir, workspaceRoot })
        if (checked.ok) {
          validCustomDir = checked.realPath
          roots.push(checked.realPath)
        }
      }

      const proj = projects.ticketProject(ticketId, ticketRow?.origin.triggerId)
      let directTreeDir: string | undefined
      if (proj?.mode === 'direct') {
        const treeDir = join(projectsRoot, proj.id, 'tree')
        try { directTreeDir = realpathSync(treeDir) } catch { /* ignore */ }
        if (directTreeDir) roots.push(directTreeDir)
      }

      const metaCwd = multiRunner?.getRunnerMeta(ticketId)?.cwd
      let defaultCwd = ws
      if (metaCwd && existsSync(metaCwd)) {
        defaultCwd = metaCwd
      } else if (validCustomDir && existsSync(validCustomDir)) {
        defaultCwd = validCustomDir
      } else if (directTreeDir && existsSync(directTreeDir)) {
        defaultCwd = directTreeDir
      } else {
        const wsProj = join(ws, 'project')
        if (existsSync(wsProj)) defaultCwd = wsProj
      }
      return { ws, roots, defaultCwd }
    }

    const resolveSafePreviewStaticDir = (ticketId: string, candidateDir: string): string | undefined => {
      const trimmed = candidateDir.trim()
      if (!trimmed || trimmed.includes('\0')) return undefined
      const { ws, roots, defaultCwd } = resolveTicketAllowedRoots(ticketId)
      const proj = projects.ticketProject(ticketId)
      const candidates: string[] = []

      if (trimmed === '/workspace') {
        candidates.push(ws)
      } else if (trimmed.startsWith('/workspace/')) {
        const sub = trimmed.slice('/workspace/'.length)
        if ((sub === 'project' || sub.startsWith('project/')) && proj?.mode === 'direct') {
          const inner = sub === 'project' ? '' : sub.slice('project/'.length)
          candidates.push(join(projectsRoot, proj.id, 'tree', inner))
        }
        candidates.push(join(ws, sub))
      } else if (isAbsolute(trimmed)) {
        candidates.push(trimmed)
      } else {
        const cleanRel = trimmed.replace(/^\.\//, '')
        if (cleanRel === 'output' || cleanRel.startsWith('output/')) {
          candidates.push(join(ws, cleanRel))
        }
        candidates.push(resolve(defaultCwd, trimmed))
        candidates.push(resolve(ws, trimmed))
      }

      for (const rawTarget of candidates) {
        try {
          if (!existsSync(rawTarget)) continue
          const st = statSync(rawTarget)
          if (!st.isDirectory()) continue
          const real = realpathSync(rawTarget)
          if (roots.some(root => isInsideSafeRoot(root, real))) {
            return real
          }
        } catch { /* try next candidate */ }
      }
      return undefined
    }

    const notifyPreviewRegistered = (ticketId: string, regKey: string, portForEvent: number, title: string, url: string): void => {
      try {
        events.add({
          kind: 'preview.registered',
          level: 'info',
          ticketId,
          text: `发布预览「${title}」`,
          data: { ticketId, port: portForEvent },
        })
      } catch { /* the registration exists; the log line is best effort */ }
      const ticketRow = repo.tickets.get(ticketId)
      if (!ticketRow) return
      const origin = repo.triggers.get(ticketRow.origin.triggerId)
      const channel = origin?.channel ?? ticketRow.channels[0]
      if (channel) {
        try {
          outbox.send({
            id: key('preview', ticketId, regKey),
            channel,
            text: `预览链接：${url}`,
            kind: 'notice',
            ticketId,
          })
        } catch { /* best effort */ }
      }
    }

    const publishLivePreview = (ticketId: string, port: number, customTitle?: string) => {
      const ticketRow = repo.tickets.get(ticketId)
      if (!ticketRow) return { ok: false as const, message: '找不到这张任务票。' }
      const title = customTitle ?? ticketRow.title
      const result = previews.register(ticketId, port, title)
      if (!result.ok) return result
      notifyPreviewRegistered(ticketId, String(port), port, title, result.url)
      return { ok: true as const, url: result.url, path: result.path }
    }

    const publishStaticPreview = (
      ticketId: string,
      opts: { staticDir: string; entryFile?: string; title?: string },
    ) => {
      const ticketRow = repo.tickets.get(ticketId)
      if (!ticketRow) return { ok: false as const, message: '找不到这张任务票。' }
      const safeDir = resolveSafePreviewStaticDir(ticketId, opts.staticDir)
      if (!safeDir) {
        return { ok: false as const, message: '静态预览目录不存在或超出允许的任务工作目录范围。' }
      }
      const title = opts.title ?? ticketRow.title
      const result = previews.registerStatic(ticketId, {
        staticDir: safeDir,
        ...(opts.entryFile ? { entryFile: opts.entryFile } : {}),
        title,
      })
      if (!result.ok) return result
      notifyPreviewRegistered(ticketId, 'static', 0, title, result.url)
      return { ok: true as const, url: result.url, path: result.path }
    }
    // The Engine needs an Executor at construction; the real PiExecutor is built after the gateway and MCP ports exist.
    // Nothing calls these methods before `effects.start()`, which is the last startup step.
    // Non-Pi runner selections go to MultiRunnerExecutor; others go to Pi.
    const executorFor = (ticket: { id: string; origin: { triggerId: string } }): Executor =>
      multiRunner?.handles(ticket) ? multiRunner : executor
    const executorPort: Executor = {
      start: (ticket, assignment) => executorFor(ticket).start(ticket, assignment),
      deliver: (ticket, assignment) => executorFor(ticket).deliver(ticket, assignment),
      stop: (ticket, assignment, reason) => {
        executor.stop(ticket, assignment, reason)
        multiRunner?.stop(ticket, assignment, reason)
      },
    }
    /** The price of a model at a provider, read live from the console's options. */
    const priceOf = (providerId: string, modelId: string) =>
      findModel(optionsStore.get().models, { provider: providerId, model: modelId })?.model.price

    /** The analysis configuration, read on every decision so a console change applies at once. */
    const assessorConfig = (): AssessorConfig => {
      const models = optionsStore.get().models
      const { assessor: routed, autoSelect } = models.routing
      const provider = models.providers.find(p => p.id === routed.provider)
      return {
        enabled: routed.enabled,
        autoSelect,
        timeoutSec: routed.timeoutSec,
        ...(provider && provider.enabled
          ? {
            target: {
              api: provider.api,
              baseUrl: provider.baseUrl,
              apiKey: provider.apiKey,
              ...(provider.sessionHeader ? { sessionHeader: provider.sessionHeader } : {}),
            },
          }
          : {}),
        model: routed.model,
        provider: routed.provider,
        candidates: models.providers.filter(p => p.enabled).flatMap(p => p.models.filter(m => m.autoPick).map(m => ({
          ref: formatRef({ provider: p.id, model: m.id }),
          label: m.label || m.id,
          description: m.description,
        }))),
      }
    }

    const CLI_NATIVE_MODEL_RE = /^[A-Za-z0-9._:/() -]{1,120}$/
    /** 按目标执行器校验模型参数：`pi` 要求已启用网关模型；外置 CLI 允许网关模型 ref 或合法原生模型标识。 */
    const validateAndNormalizeModel = (
      runnerId: string,
      modelText: string | undefined,
    ): { personRef?: ModelRef; storedModel?: string } => {
      if (modelText === undefined) return {}
      const raw = modelText.trim()
      if (!raw) return {}
      if (runnerId === 'pi') {
        const parsedRef = parseRef(raw)
        if (!parsedRef || !findModel(optionsStore.get().models, parsedRef, { enabledOnly: true })) {
          throw new InvalidModelError()
        }
        return { personRef: parsedRef, storedModel: formatRef(parsedRef) }
      }
      if (runnerId === 'claude-code' || runnerId === 'codex' || runnerId === 'opencode' || runnerId === 'agy') {
        const parsedRef = parseRef(raw)
        if (parsedRef && findModel(optionsStore.get().models, parsedRef, { enabledOnly: true })) {
          return { personRef: parsedRef, storedModel: formatRef(parsedRef) }
        }
        if (CLI_NATIVE_MODEL_RE.test(raw) && !raw.includes('..') && !/[\r\n]/.test(raw)) {
          return { storedModel: raw }
        }
        throw new InvalidModelError('外部 CLI 模型标识不合法（仅允许字母、数字、空格及 . _ : / ( ) -，长度不超过 120）。')
      }
      return {}
    }

    /** 将网关 model ref 映射为外部 CLI 可直接识别的参数（claude-code / codex / agy 剥离已配置服务商前缀，并应用三方策略 modelOverride）。 */
    const resolveRunnerModelForCli = (runnerId: string, modelText: string | undefined): string | undefined => {
      const raw = modelText?.trim()
      const syncId = normalizeSyncToolId(runnerId)
      const binding = syncId ? toolSync.resolveToolProviderBinding(syncId) : undefined
      if (!raw) {
        if (binding?.mode === 'third_party' && binding.model) {
          return binding.modelOverride?.[binding.model] ?? binding.modelOverride?.['*'] ?? binding.model
        }
        return undefined
      }
      let candidate = raw
      if (runnerId === 'claude-code' || runnerId === 'codex' || runnerId === 'agy') {
        const parsed = parseRef(raw)
        if (parsed && findModel(optionsStore.get().models, parsed, { enabledOnly: true })) {
          candidate = parsed.model
        }
      }
      if (runnerId === 'opencode' && candidate.startsWith('opencode/')) {
        return candidate
      }
      if (binding?.mode === 'third_party' && binding.modelOverride) {
        const mapped = binding.modelOverride[candidate] ?? binding.modelOverride['*']
        if (mapped && mapped.trim()) return mapped.trim()
      }
      return candidate
    }

    /** The model a ticket runs on: the person's or auto choice while it is still valid, else the default worker model. */
    const resolveTicketModel = (ticket: { id?: string; origin: { triggerId: string } }): {
      ref: ModelRef
      rawRef?: string
      label: string
      providerName: string
      source: 'person' | 'auto' | 'default'
      reason?: string
    } => {
      const models = optionsStore.get().models
      const prefs = ticket.id
        ? launchPrefs.getByTicketId(ticket.id, ticket.origin.triggerId)
        : launchPrefs.getByTriggerId(ticket.origin.triggerId)
      const runnerMeta = ticket.id ? multiRunner?.getRunnerMeta(ticket.id) : undefined
      const activeRunner = runnerMeta?.runnerId ?? prefs?.runnerId ?? 'pi'
      if (activeRunner !== 'pi') {
        const rawModel = runnerMeta?.model ?? prefs?.model
        if (rawModel) {
          const parsed = parseRef(rawModel)
          const found = parsed ? findModel(models, parsed, { enabledOnly: true }) : undefined
          if (parsed && found) {
            return {
              ref: parsed,
              rawRef: formatRef(parsed),
              label: found.model.label || found.model.id,
              providerName: found.provider.name,
              source: 'person',
            }
          }
          return {
            ref: { provider: activeRunner, model: rawModel },
            rawRef: rawModel,
            label: rawModel,
            providerName: activeRunner,
            source: 'person',
          }
        }
        // 外置 CLI 未显式指定模型时，不回退展示旧的 Pi 模型，避免跨引擎状态混淆
        return {
          ref: { provider: activeRunner, model: '' },
          rawRef: '',
          label: `${activeRunner} 默认模型`,
          providerName: activeRunner,
          source: 'default',
        }
      }
      const choice = choices.get(ticket.origin.triggerId)
      if (choice) {
        const ref = { provider: choice.provider, model: choice.model }
        const found = findModel(models, ref, { enabledOnly: true })
        if (found) {
          return {
            ref,
            label: found.model.label || found.model.id,
            providerName: found.provider.name,
            source: choice.source,
            ...(choice.reason ? { reason: choice.reason } : {}),
          }
        }
      }
      const ref = { ...models.routing.worker }
      const found = findModel(models, ref, { enabledOnly: true })
      return {
        ref,
        label: found ? (found.model.label || found.model.id) : ref.model,
        providerName: found?.provider.name ?? ref.provider,
        source: 'default',
      }
    }

    const assessor = new ModelAssessor({
      engine: () => engine,
      config: assessorConfig,
      choices,
      // Non-explicit messages (e.g. unaddressed Feishu group chat) are judged against the enabled admission rules; the
      // policy's own `assessmentOutcome` enforces rule coverage, settled direction and observe mode.
      rules: () => ({
        rules: settings.policy.rules.filter(rule => rule.enabled).map(({ id, name, instruction }) => ({ id, name, instruction })),
        mode: settings.eval.mode,
      }),
      assess: (assessment, strength) => assessmentOutcome(assessment, settings, strength),
      record: entry => {
        try {
          const price = priceOf(entry.provider, entry.model)
          ledger.record({
            at: new Date().toISOString(),
            ticketId: '',
            provider: entry.provider,
            model: entry.model,
            status: entry.status,
            promptHit: entry.usage?.prompt_cache_hit_tokens ?? 0,
            promptMiss: entry.usage?.prompt_cache_miss_tokens ?? 0,
            completion: entry.usage?.completion_tokens ?? 0,
            costUsd: entry.usage && price ? costOf(price, entry.usage) : 0,
            latencyMs: entry.latencyMs,
          })
        } catch (error) {
          console.error(`superagentd: ledger write failed: ${error instanceof Error ? error.message : String(error)}`)
        }
      },
      event: input => {
        try {
          events.add({ kind: input.kind, level: input.level, text: input.text, ...(input.data === undefined ? {} : { data: input.data }) })
        } catch { /* the decision itself already happened; the log line is best effort */ }
      },
      onError: error => console.error(`superagentd: assessment failed: ${error instanceof Error ? error.message : String(error)}`),
    })
    let adminHostRef: ReturnType<typeof createRuntimeAdminHost> | undefined
    let goalsRef: GoalService | undefined
    let councilsRef: CouncilService | undefined
    let gatewayUrlRef = ''
    const ticketCommitSha = (ticketId: string): string | undefined => {
      const wsProj = ticketGitRoot(ticketId)
      if (!wsProj || !existsSync(join(wsProj, '.git'))) return undefined
      try {
        const sha = execFileSync('git', ['-C', wsProj, 'rev-parse', 'HEAD'], { encoding: 'utf8', timeout: 3000, windowsHide: true }).trim()
        return sha || undefined
      } catch {
        return undefined
      }
    }
    const ticketHandoff = (ticketId: string) => {
      const t = repo.tickets.get(ticketId)
      if (!t) return undefined
      const summary = latestReport(t)?.summary ?? t.ended?.reason ?? ''
      const deliverables = adminHostRef?.deliverables(ticketId).map(d => d.path) ?? []
      const commitSha = ticketCommitSha(ticketId)
      return {
        ticketId: t.id,
        ended: t.ended !== undefined,
        ...(t.ended ? { outcome: t.ended.outcome } : {}),
        summary,
        ...(deliverables.length > 0 ? { artifacts: deliverables } : {}),
        ...(commitSha ? { commitSha } : {}),
      }
    }
    const createTicketPr = async (
      ticketId: string,
      input: { repo: string; head: string; base?: string; title: string; body: string },
    ): Promise<{ ok: true; url: string; number: number } | { ok: false; message: string }> => {
      const ticket = repo.tickets.get(ticketId)
      if (!ticket) return { ok: false, message: '找不到这张任务票。' }
      const cfg = optionsStore.get().github
      if (!cfg.enabled) return { ok: false, message: 'GitHub 未启用，请先在后台打开。' }
      if (!vault.has('GITHUB_TOKEN')) return { ok: false, message: '还没有配置 GitHub 令牌。' }
      let token = ''
      try {
        token = vault.reveal('GITHUB_TOKEN')
      } catch {
        return { ok: false, message: '无法读取 GitHub 令牌，请重新填写。' }
      }
      // worktree 隔离分支模式：若项目已配置 Git 远程仓库，创建 PR 前先自动推送分支至远端
      const projBinding = projects.ticketProject(ticketId, ticket.origin.triggerId)
      if (projBinding?.mode === 'worktree') {
        const pushed = await projects.pushTicketBranch(ticketId, { token })
        if (!pushed.ok && !pushed.message.includes('未配置 Git 远程仓库')) {
          return { ok: false, message: pushed.message }
        }
      }
      const githubFetch = createProxyFetch(() => {
        const proxy = optionsStore.get().proxy
        return proxy.enabled && proxy.applyToGithub ? proxy : undefined
      })
      const client = new GithubClient({ apiBase: cfg.apiBase, token, repos: cfg.repos, fetch: githubFetch })
      const result = await client.createPullRequest({
        repo: input.repo,
        head: input.head,
        base: input.base ?? cfg.defaultBase,
        title: input.title,
        body: input.body,
      })
      if (!result.ok) return result
      links.add(ticketId, { kind: 'pr', url: result.url, title: input.title })
      try {
        events.add({
          kind: 'github.pr', level: 'info', ticketId,
          text: `已创建 PR：${result.url}`, data: { ticketId, number: result.number },
        })
      } catch { /* best effort */ }
      const origin = repo.triggers.get(ticket.origin.triggerId)
      const channel = origin?.channel ?? ticket.channels[0]
      if (channel) {
        try {
          outbox.send({
            id: key('github-pr', ticketId, result.url), channel,
            text: `PR：${result.url}`, kind: 'notice', ticketId,
          })
        } catch { /* best effort */ }
      }
      return result
    }
    const plugins = new PluginRegistry({ db: repo.db })
    registerBuiltinDescriptors(plugins, optionsStore)
    const { memories, skills, contracts, scheduler, runners, missions, remoteNodes, customPlugins, presets, policyRules, sentinel } = wireCorePlugins({
      db: repo.db,
      stateDir,
      workspaceRoot,
      plugins,
      ledger,
      events,
      vault,
      stt: localStt,
      redact: text => vault.redactSecrets(text),
      isPaused: () => Boolean(settings.paused),
      getAdminHost: () => adminHostRef,
      getDirector: () => director,
      getProjects: () => projects,
      getCouncils: () => councilsRef,
      getGoals: () => goalsRef,
      getGoalDefaults: () => optionsStore.get().goal,
      resolveGoalInput: raw => {
        try {
          if (typeof raw.text !== 'string' || !raw.text.trim()) return undefined
          return resolveGoal(raw as unknown as Parameters<typeof resolveGoal>[0], optionsStore.get().goal)
        } catch {
          return undefined
        }
      },
      getGatewayUrl: () => gatewayUrlRef,
      getBrowserUpstreamProxy: () => {
        // 显式环境变量优先（支持设为 off/direct 强制直连）；否则自动联动主机代理配置（如 mihomo 127.0.0.1:7890）
        if (process.env.SA_BROWSER_PROXY !== undefined) return process.env.SA_BROWSER_PROXY
        const p = optionsStore.get().proxy
        return p.enabled && p.applyToHostExec && p.url ? p.url : undefined
      },
      notifyTicket: (ticketId, text) => {
        try { engine.note(ticketId, text) } catch { /* ignore */ }
      },
      createTicketPr,
      reconcileTicketByExecutionId: executionId => {
        const marker = `[SA-EXEC-ID:${executionId}]`
        for (const t of repo.tickets.list()) {
          const orig = repo.triggers.get(t.origin.triggerId)
          if (orig?.text.includes(marker)) return ticketHandoff(t.id)
        }
        return undefined
      },
      getTicketHandoff: ticketId => ticketHandoff(ticketId),
      getTicketSummary: ticketId => {
        const t = repo.tickets.get(ticketId)
        if (!t?.ended) return undefined
        const summary = latestReport(t)?.summary ?? t.ended.reason ?? ''
        const proj = projects.ticketProject(ticketId)
        const goalView = goalsRef?.view(ticketId)
        const acceptanceStatus: 'met' | 'unmet' | 'not_checked' =
          goalView?.status === 'met' ? 'met'
            : goalView ? 'unmet'
              : 'not_checked'
        const deliverables = adminHostRef?.deliverables(ticketId).map(d => d.path) ?? []
        const commitSha = ticketCommitSha(ticketId)
        return {
          title: t.title,
          outcome: t.ended.outcome,
          acceptanceStatus,
          summary,
          ...(proj ? { projectId: proj.id } : {}),
          ...(deliverables.length > 0 ? { artifacts: deliverables } : {}),
          ...(commitSha ? { commitSha } : {}),
        }
      },
      afterCommit: fn => repo.afterCommit(fn),
      notifyAlert: async input => {
        const opts = optionsStore.get()
        if (opts.wechat.enabled) {
          try { await wechat.sendNew({ title: input.title, text: input.text }) } catch { /* best effort */ }
        }
      },
      sendWechatVoice: async input => {
        const opts = optionsStore.get()
        if (!opts.wechat.enabled) throw new Error('微信通道未开启')
        return wechat.sendVoice({
          to: input.userId,
          text: input.text,
          ...(input.audioBase64 ? { audioBase64: input.audioBase64 } : {}),
          ...(input.mimeType ? { mimeType: input.mimeType } : {}),
        })
      },
    })
    // 跨工具统一 MCP/SKILL 同步与模型服务商双模式策略引擎
    const toolSync = new ToolSyncService({
      stateDir,
      optionsStore,
      skillsStore: skills,
    })
    const policy = () => settingsPolicy(settings, composite)
    // Track budget-blocked notifications per ticket; reset on ticket end, budget settings change, or new day.
    const budgetNotified = new Set<string>()
    let budgetDay = new Date().toISOString().slice(0, 10)
    const emit = (event: DomainEvent): void => {
      const described = describeDomainEvent(event)
      if (described) {
        try { events.add(described) } catch (error) {
          console.error(`superagentd: event log failed: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      plugins.emitDomainEvent(event)
      if (event.type === 'ticket.ended') {
        invalidateTicket(event.data.ticketId)
        budgetNotified.delete(event.data.ticketId)
        // The container is gone; its links answer 503 until a relaunch reuses the same ports.
        previews.release(event.data.ticketId)
        // M1 has no main Session to relay results: when a ticket ends, queue its last report to the ticket's channel.
        repo.afterCommit(() => {
          const ticket = repo.tickets.get(event.data.ticketId)
          if (!ticket?.ended) return
          const summary = latestReport(ticket)?.summary ?? ticket.ended.reason ?? ticket.ended.outcome
          try {
            engine.reply({ purpose: 'result', ticketId: ticket.id, text: summary })
          } catch { /* a stopped ticket has no deliverable result */ }
          // Optionally notify WeChat when a non-WeChat ticket completes or fails.
          const opts = optionsStore.get()
          const wc = opts.wechat
          const fromWechat = ticket.channels.some(c => c.source === WECHAT_SOURCE)
          const fromFeishu = ticket.channels.some(c => c.source === FEISHU_SOURCE)
          const wcDirector = wc.enabled && wc.routingMode === 'director'
          const fsDirector = opts.feishu.enabled && opts.feishu.routingMode === 'director'
          const directorActive = Boolean(directorBridge && opts.director.enabled)
          const notifyEnded = (changeNote?: string): void => {
            const fullSummary = changeNote ? `${summary}\n\n${changeNote}` : summary
            if (directorActive) {
              void directorBridge!.notify({
                kind: 'ticket.ended',
                ticketId: ticket.id,
                title: ticket.title,
                outcome: ticket.ended!.outcome,
                summary: fullSummary,
                costUsd: ledger.ticketTotals(ticket.id).usd,
                previews: previews.list(ticket.id).map(p => ({ title: p.title, url: p.url })),
                links: links.list(ticket.id).map(l => ({ kind: l.kind, url: l.url })),
                // 来自微信/飞书直接建单的工单已由原通道回复结果，不再重复推送
                fromDirectWechat: fromWechat || fromFeishu,
              }).catch(() => undefined)
            }
            if (!wcDirector && !fsDirector && wc.enabled && wc.notifyOnComplete && !fromWechat && ticket.ended!.outcome !== 'stopped') {
              const label = ticket.ended!.outcome === 'completed' || ticket.ended!.outcome === 'merged' ? '完成' : '结束'
              void wechat.sendNew({
                title: `任务${label}：${ticket.title}`,
                text: fullSummary.slice(0, 1500),
                ticketId: ticket.id,
              }).catch(() => undefined)
            }
          }
          // A ticket that edited a project's original files: snapshot the result and report what changed.
          void projects.finishDirect(ticket.id).then(change => {
            if (!change) {
              notifyEnded()
              return
            }
            const listed = change.files.slice(0, 15).map(file => `  ${file}`)
            const more = change.total > listed.length ? [`  …共 ${change.total} 个文件`] : []
            const note = [
              `📁 已直接修改项目「${change.projectName}」：${change.stat}`,
              ...listed,
              ...more,
              `（快照 ${change.before.slice(0, 8)} → ${change.after.slice(0, 8)}，可在项目页查看差异或回滚）`,
            ].join('\n')
            try {
              events.add({
                kind: 'project.direct_edit', level: 'info', ticketId: ticket.id,
                text: `任务直接修改了项目「${change.projectName}」：${change.stat}`,
                data: { projectId: change.projectId, before: change.before, after: change.after, files: change.total },
              })
            } catch { /* best effort */ }
            notifyEnded(note)
          }, error => {
            try {
              events.add({
                kind: 'project.direct_snapshot_failed', level: 'warn', ticketId: ticket.id,
                text: `任务结束后的项目快照失败：${error instanceof Error ? error.message.slice(0, 200) : String(error)}`,
              })
            } catch { /* best effort */ }
            notifyEnded()
          })
        })
      } else if (event.type === 'assignment.ended') {
        invalidateAssignment(event.data.assignmentId)
      }
    }
    engine = new Engine({ repo, scope: composite, policy, assessor, executor: executorPort, outbox, emit })
    // 监听工人报告中的阻塞、失败与人工提问，统一回流给SA助手形成闭环汇报；并在 Pi 任务完成时兜底检查静态网页产出
    const origEngineReport = engine.report.bind(engine)
    engine.report = (ticketId, report) => {
      const updated = origEngineReport(ticketId, report)
      const needsHuman = report.state === 'blocked' || report.state === 'failed'
        || (typeof report.question === 'string' && report.question.trim() !== '')
      if (needsHuman && !updated.ended && !report.summary.startsWith('已达到预算上限：')) {
        void directorBridge?.notify({
          kind: 'ticket.attention',
          ticketId: updated.id,
          title: updated.title,
          state: report.state === 'failed' ? 'failed' : report.state === 'blocked' ? 'blocked' : 'waiting',
          summary: report.summary,
          ...(typeof report.question === 'string' && report.question.trim() ? { question: report.question.trim() } : {}),
        }).catch(() => undefined)
      }
      if (report.state === 'ready' && optionsStore.get().preview.enabled && previews.list(ticketId).length === 0) {
        const ws = join(workspaceRoot, ticketId)
        const latestAssign = latestAssignment(updated)
        const sinceMs = latestAssign?.startedAt ? Date.parse(latestAssign.startedAt) : undefined
        const { defaultCwd } = resolveTicketAllowedRoots(ticketId)
        void discoverWebPreview({
          workspaceDir: ws,
          cwd: defaultCwd,
          ...(sinceMs && Number.isFinite(sinceMs) ? { sinceMs } : {}),
        }).then(found => {
          if (found?.kind === 'static' && previews.list(ticketId).length === 0) {
            publishStaticPreview(ticketId, {
              staticDir: found.staticDir,
              entryFile: found.entryFile,
              title: found.title,
            })
          }
        }).catch(() => undefined)
      }
      return updated
    }

    // OpenCode Go routes a request to a backend by this header and rejects calls without it. The ticket id is stable for
    // one conversation, so every turn of a ticket lands on the same backend and keeps its prompt cache.
    // Upstream address, key, model and session header all come from options.json, so the console changes them live.
    const budgetSoftWarned = new Set<string>()
    const checkBudget = (ticketId: string): boolean => {
      const todayKey = new Date().toISOString().slice(0, 10)
      if (todayKey !== budgetDay) {
        budgetDay = todayKey
        budgetNotified.clear()
        budgetSoftWarned.clear()
      }
      const budget = optionsStore.get().budget
      if (!budget.enabled) return true
      const spent = ledger.ticketTotals(ticketId).usd
      const today = ledger.dayUsd()
      const mission = missions.findMissionByTicket(ticketId)
      const missionTicketIds = mission
        ? mission.nodes.map(n => n.ticketId).filter((id): id is string => Boolean(id))
        : undefined
      const missionSpent = mission ? ledger.missionTotals(mission.id, missionTicketIds).usd : 0
      const perMissionLimit = typeof budget.perMissionUsd === 'number' ? budget.perMissionUsd : 0
      const warnRatio = typeof budget.softWarnRatio === 'number' ? budget.softWarnRatio : 0.8
      const ticketOver = budget.perTicketUsd > 0 && spent >= budget.perTicketUsd
      const missionOver = Boolean(mission && perMissionLimit > 0 && missionSpent >= perMissionLimit)
      const dayOver = budget.dailyUsd > 0 && today >= budget.dailyUsd

      // 80%（softWarnRatio）三级软预警：每级仅提醒一次，不中断执行
      if (!ticketOver && !missionOver && !dayOver) {
        if (budget.perTicketUsd > 0 && spent >= budget.perTicketUsd * warnRatio && !budgetSoftWarned.has(`t:${ticketId}`)) {
          budgetSoftWarned.add(`t:${ticketId}`)
          const warnMsg = `单票预算预警：已花 $${spent.toFixed(4)} / $${budget.perTicketUsd}（超过 ${Math.round(warnRatio * 100)}%）`
          try { events.add({ kind: 'budget.warning', level: 'warn', ticketId, text: warnMsg }) } catch { /* best effort */ }
        }
        if (mission && perMissionLimit > 0 && missionSpent >= perMissionLimit * warnRatio && !budgetSoftWarned.has(`m:${mission.id}`)) {
          budgetSoftWarned.add(`m:${mission.id}`)
          const warnMsg = `单计划预算预警：计划「${mission.title}」已花 $${missionSpent.toFixed(4)} / $${perMissionLimit}（超过 ${Math.round(warnRatio * 100)}%）`
          try { events.add({ kind: 'budget.warning', level: 'warn', ticketId, text: warnMsg }) } catch { /* best effort */ }
        }
        if (budget.dailyUsd > 0 && today >= budget.dailyUsd * warnRatio && !budgetSoftWarned.has(`d:${todayKey}`)) {
          budgetSoftWarned.add(`d:${todayKey}`)
          const warnMsg = `每日预算预警：今日已花 $${today.toFixed(4)} / $${budget.dailyUsd}（超过 ${Math.round(warnRatio * 100)}%）`
          try { events.add({ kind: 'budget.warning', level: 'warn', ticketId, text: warnMsg }) } catch { /* best effort */ }
        }
        return true
      }
      if (!budgetNotified.has(ticketId)) {
        budgetNotified.add(ticketId)
        const why = ticketOver
          ? `这张票已花 $${spent.toFixed(4)}，达到单票上限 $${budget.perTicketUsd}`
          : missionOver && mission
            ? `所属计划「${mission.title}」已花 $${missionSpent.toFixed(4)}，达到单计划上限 $${perMissionLimit}`
            : `今天已花 $${today.toFixed(4)}，达到每日上限 $${budget.dailyUsd}`
        try { events.add({ kind: 'budget.blocked', level: 'warn', ticketId, text: why }) } catch { /* best effort */ }
        // Tell the person through the ticket itself; a ticket that cannot take a report just stays blocked at the gateway.
        try {
          engine.report(ticketId, { state: 'blocked', summary: `已达到预算上限：${why}`, question: `${why}。要提高上限后重试吗？在后台“预算”页调高后点“重试”即可。` })
        } catch { /* the ticket may have ended */ }
        const blockedTicket = repo.tickets.get(ticketId)
        if (blockedTicket) {
          void directorBridge?.notify({ kind: 'budget.blocked', ticketId, title: blockedTicket.title, reason: why }).catch(() => undefined)
        }
      }
      return false
    }
    const exaProxyFetch = createProxyFetch(() => {
      const proxy = optionsStore.get().proxy
      return proxy.enabled && proxy.applyToWebSearch ? proxy : undefined
    })
    // Web search for workers: Exa, Gemini built-in search, and Claude server-side search; booked on the ticket's ledger.
    const webSearch = new WebSearchService({
      db: repo.db,
      settings: () => optionsStore.get().web,
      exaFetch: exaProxyFetch,
      claude: () => {
        const models = optionsStore.get().models
        const configured = optionsStore.get().web.claudeModel
        const found = configured
          ? findModel(models, configured, { enabledOnly: true })
          : models.providers.filter(p => p.enabled && p.api === 'anthropic-messages')
            .flatMap(p => p.models.filter(m => /haiku|claude/i.test(m.id)).map(m => findModel(models, { provider: p.id, model: m.id }, { enabledOnly: true })))
            .find(item => item !== undefined)
        if (!found || found.provider.api !== 'anthropic-messages') return undefined
        return {
          baseUrl: found.provider.baseUrl, apiKey: found.provider.apiKey, model: found.model.id, provider: found.provider.id,
          ...(found.provider.sessionHeader ? { sessionHeader: found.provider.sessionHeader } : {}),
        }
      },
      gemini: () => {
        const models = optionsStore.get().models
        const configured = optionsStore.get().web.geminiModel
        const candidates = models.providers
          .filter(p => p.enabled)
          .flatMap(p => p.models.filter(m => /gemini/i.test(m.id)).map(m => ({ provider: p, model: m })))
        const autoPick = candidates.find(c => /flash|neon|lite/i.test(c.model.id)) ?? candidates[0]
        const found = configured ? findModel(models, configured, { enabledOnly: true }) : autoPick
        if (!found) return undefined
        return {
          api: found.provider.api,
          baseUrl: found.provider.baseUrl,
          apiKey: found.provider.apiKey,
          model: found.model.id,
          provider: found.provider.id,
          ...(found.provider.sessionHeader ? { sessionHeader: found.provider.sessionHeader } : {}),
        }
      },
      price: (provider, model) => priceOf(provider, model),
      book: entry => {
        ledger.record({
          at: new Date().toISOString(), ticketId: entry.ticketId, agent: entry.agent, provider: entry.provider, model: entry.model,
          status: entry.status, promptHit: entry.promptHit ?? 0, promptMiss: entry.promptMiss ?? 0, completion: entry.completion ?? 0,
          costUsd: entry.costUsd, latencyMs: entry.latencyMs,
        })
      },
    })
    const gateway = createGateway({
      web: async (auth, action, body) => {
        const agent = auth.agent ?? ''
        if (action === 'fetch') {
          const taken = webSearch.takeFetch(auth.ticketId)
          return taken.ok
            ? { status: 200, body: { ok: true, used: taken.used, max: taken.max } }
            : { status: 429, body: { ok: false, error: `这张任务的读网页额度（${taken.max} 次）用完了，用已有资料继续` } }
        }
        const query = typeof body.query === 'string' ? body.query : ''
        const count = typeof body.count === 'number' ? body.count : 8
        const outcome = await webSearch.search(auth.ticketId, agent, query, count)
        if (!outcome.ok) return { status: outcome.quota ? 429 : 502, body: { error: outcome.error ?? '搜索失败' } }
        return { status: 200, body: { text: formatHits(query, outcome), backend: outcome.backend, urls: outcome.hits.map(h => h.url) } }
      },
      resolveProvider: id => {
        const provider = optionsStore.get().models.providers.find(p => p.id === id)
        if (!provider || !provider.enabled) return undefined
        return { api: provider.api, baseUrl: provider.baseUrl, apiKey: provider.apiKey, models: provider.models.map(m => m.id) }
      },
      upstreamHeaders: (auth: { ticketId: string; agent?: string }, providerId: string) => {
        const provider = optionsStore.get().models.providers.find(p => p.id === providerId)
        // Each sub-agent role gets its own upstream session, so roles never evict each other's prompt cache.
        const session = auth.agent ? `${auth.ticketId}-${auth.agent}` : auth.ticketId
        return provider?.sessionHeader ? { [provider.sessionHeader]: session } : {}
      },
      price: (providerId, model) => priceOf(providerId, model),
      // Some relays fail any request carrying Pi's "coding agent harness" line (see src/gateway/rewrite.ts).
      rewriteBody: (_providerId, _model, body) => rewriteHarnessPhrase(body),
      resolveModelOverride: (providerId, requestedModel, auth) => {
        const provider = optionsStore.get().models.providers.find(p => p.id === providerId && p.enabled)
        const inAllowlist = provider?.models.some(m => m.id === requestedModel) ?? false
        const pickOverride = (override: Record<string, string> | undefined): string | undefined => {
          if (!override) return undefined
          const exact = override[requestedModel]?.trim()
          if (exact) return exact
          if (!inAllowlist) {
            const wildcard = override['*']?.trim()
            if (wildcard) return wildcard
          }
          return undefined
        }

        const authToolId = auth.toolId ? normalizeSyncToolId(auth.toolId) : undefined
        if (authToolId) {
          const binding = toolSync.resolveToolProviderBinding(authToolId)
          if (binding?.mode === 'third_party' && binding.provider?.id === providerId) {
            return pickOverride(binding.modelOverride)
          }
          return undefined
        }

        const ticketToolRaw = multiRunner?.getRunnerMeta(auth.ticketId)?.runnerId
          ?? launchPrefs.getByTicketId(auth.ticketId, repo.tickets.get(auth.ticketId)?.origin.triggerId)?.runnerId
        const ticketToolId = ticketToolRaw ? normalizeSyncToolId(ticketToolRaw) : undefined
        if (ticketToolId) {
          const binding = toolSync.resolveToolProviderBinding(ticketToolId)
          if (binding?.mode === 'third_party' && binding.provider?.id === providerId) {
            return pickOverride(binding.modelOverride)
          }
        }

        const { policy } = toolSync.getProviderPolicy()
        for (const tid of ALL_SYNC_TOOLS) {
          const b = policy.tools[tid]
          const effectiveMode = b?.mode ?? policy.defaultMode
          const effectivePid = b?.providerId ?? policy.defaultProviderId
          if (effectiveMode === 'third_party' && effectivePid === providerId) {
            const hit = pickOverride(b?.modelOverride)
            if (hit) return hit
          }
        }
        return undefined
      },
      authorize: token => {
        // A sub-agent's token is the ticket token plus `.<role>` (tokens are base64url, so never contain a dot): same
        // ticket, same budget, booked under that role. The worker MCP endpoint never accepts the suffixed form.
        const split = splitAgentToken(token)
        const entry = split ? tokens.get(split.token) : undefined
        if (!split || !entry) return { denied: 'unknown' }
        if (!checkBudget(entry.ticketId)) return { denied: 'budget' }
        return {
          ticketId: entry.ticketId,
          role: entry.role,
          ...(split.agent ? { agent: split.agent } : {}),
          ...(entry.toolId ? { toolId: entry.toolId } : {}),
        }
      },
      record: entry => {
        const usage = entry.usage
        const missionId = entry.ticketId ? missions.findMissionByTicket(entry.ticketId)?.id : undefined
        try {
          ledger.record({
            at: entry.at, ticketId: entry.ticketId, provider: entry.provider, model: entry.model || '(none)', status: entry.status,
            agent: entry.agent ?? '',
            promptHit: usage?.prompt_cache_hit_tokens ?? 0, promptMiss: usage?.prompt_cache_miss_tokens ?? 0,
            completion: usage?.completion_tokens ?? 0, costUsd: entry.costUsd, latencyMs: entry.latencyMs,
            ...(missionId ? { missionId } : {}),
            billingMode: 'gateway',
          })
          // 每次网关落账后同步检查三级软预警（硬上限由下一次请求前 authorize 拦截）
          if (entry.ticketId) {
            try { checkBudget(entry.ticketId) } catch { /* best effort */ }
          }
          if (entry.provider && entry.model) {
            modelHealth.record(entry.provider, entry.model, {
              ok: entry.status >= 200 && entry.status < 400,
              status: entry.status,
              latencyMs: entry.latencyMs,
            })
          }
        } catch (error) {
          console.error(`superagentd: ledger write failed: ${error instanceof Error ? error.message : String(error)}`)
        }
        const detail = usage
          ? `hit=${usage.prompt_cache_hit_tokens} miss=${usage.prompt_cache_miss_tokens} out=${usage.completion_tokens}`
          : 'usage=unknown'
        console.log(`superagentd: upstream ${entry.status} ${entry.model || '(no model)'} ${detail} $${entry.costUsd.toFixed(6)} ${entry.latencyMs}ms ticket=${entry.ticketId}${entry.agent ? ` agent=${entry.agent}` : ''}`)
      },
    })
    cleanup.push(() => gateway.close())
    const gatewayPort = (await gateway.listen()).port
    const gatewayUrl = `http://127.0.0.1:${gatewayPort}`
    gatewayUrlRef = gatewayUrl

    // 按需本地受控 TLS MITM 代理（仅在存在 third_party + local_mitm_proxy 策略需求时启动监听，否则保持零端口占用）
    const localProxy = new LocalProviderProxy({
      stateDir,
      resolveTarget: ({ host, toolHint }) => {
        const candidateTool = toolHint ?? DOMAIN_DEFAULT_TOOL[host.toLowerCase()]
        if (!candidateTool) return undefined
        const binding = toolSync.resolveToolProviderBinding(candidateTool)
        if (!binding || binding.mode !== 'third_party' || !binding.provider) return undefined
        return {
          toolId: binding.toolId,
          provider: binding.provider,
          ...(binding.model ? { defaultModel: binding.model } : {}),
          ...(binding.modelOverride ? { modelOverride: binding.modelOverride } : {}),
        }
      },
      getUpstreamProxy: () => {
        const p = optionsStore.get().proxy
        return p.enabled ? p : undefined
      },
      onError: err => {
        if (!process.env.VITEST) {
          console.warn(`superagentd: local provider proxy error: ${err instanceof Error ? err.message : String(err)}`)
        }
      },
    })
    let proxySyncChain: Promise<void> = Promise.resolve()
    const hasLocalMitmNeed = (): boolean => {
      for (const tid of ALL_SYNC_TOOLS) {
        const binding = toolSync.resolveToolProviderBinding(tid)
        if (
          binding?.mode === 'third_party'
          && binding.provider
          && binding.capability?.preferredStrategy === 'local_mitm_proxy'
        ) {
          return true
        }
      }
      return false
    }
    const syncLocalProxyState = (): Promise<void> => {
      proxySyncChain = proxySyncChain.then(async () => {
        const need = hasLocalMitmNeed()
        if (need && localProxy.port === 0) {
          await localProxy.listen(0)
        } else if (!need && localProxy.port > 0) {
          await localProxy.close()
        }
      }).catch(err => {
        if (!process.env.VITEST) {
          console.warn(`superagentd: sync local proxy state failed: ${err instanceof Error ? err.message : String(err)}`)
        }
      })
      return proxySyncChain
    }
    cleanup.push(async () => {
      await proxySyncChain.catch(() => undefined)
      if (localProxy.port > 0) await localProxy.close()
    })
    await syncLocalProxyState()
    const offProxyPolicyEvents = events.onAdd(ev => {
      if (ev.kind === 'tools.provider_policy_updated' || ev.kind === 'tools.proxy_probed') {
        void syncLocalProxyState()
      }
    })
    cleanup.push(() => offProxyPolicyEvents())
    const offProxyModelOptions = optionsStore.onChange(section => {
      if (section === 'models') void syncLocalProxyState()
    })
    cleanup.push(offProxyModelOptions)

    const proxyProbe = new ProxyProbeService({
      stateDir,
      optionsStore,
      toolSync,
      gatewayUrl: () => gatewayUrl,
      prepareProbeToken: () => {
        const probeToken = randomBytes(32).toString('base64url')
        tokens.set(probeToken, { ticketId: '__proxy_probe__', assignmentId: '__probe__', role: 'host-runner' })
        return {
          token: probeToken,
          cleanup: () => {
            tokens.delete(probeToken)
          },
        }
      },
    })

    // Ticket goals run acceptance checks on the unified host workspace with shared dev/compiler tools.
    const judgeGoal = async (input: JudgeInput): Promise<JudgeResult> => {
      const models = optionsStore.get().models
      const configured = optionsStore.get().goal.judge
      const ticketRow = repo.tickets.get(input.ticketId)
      const ref: ModelRef = configured !== null && findModel(models, configured, { enabledOnly: true }) !== undefined
        ? configured
        : ticketRow ? resolveTicketModel(ticketRow).ref : models.routing.worker
      const found = findModel(models, ref, { enabledOnly: true })
      if (!found) return { ok: false, error: '没有可用的判定模型' }
      const { provider, model } = found
      const target: ModelTarget = {
        api: provider.api,
        baseUrl: provider.baseUrl,
        apiKey: provider.apiKey,
        ...(provider.sessionHeader ? { sessionHeader: provider.sessionHeader } : {}),
      }
      const result = await callModel(target, {
        model: model.id, system: JUDGE_SYSTEM, user: judgeUser(input), maxTokens: Math.min(12_000, model.maxTokens),
      }, { timeoutMs: 600_000, stream: true, sessionId: `${input.ticketId}-goal` })
      try {
        const price = priceOf(provider.id, model.id)
        ledger.record({
          at: new Date().toISOString(), ticketId: input.ticketId, agent: 'goal', provider: provider.id, model: model.id,
          status: result.status ?? 0,
          promptHit: result.usage?.prompt_cache_hit_tokens ?? 0,
          promptMiss: result.usage?.prompt_cache_miss_tokens ?? 0,
          completion: result.usage?.completion_tokens ?? 0,
          costUsd: result.usage && price ? costOf(price, result.usage) : 0,
          latencyMs: result.latencyMs,
        })
      } catch (error) {
        console.error(`superagentd: goal judge ledger write failed: ${error instanceof Error ? error.message : String(error)}`)
      }
      if (!result.ok) return { ok: false, error: result.error ?? `上游返回 ${result.status ?? '错误'}` }
      const verdict = parseVerdict(result.text)
      return verdict ? { ok: true, verdict } : { ok: false, error: `判定模型的回答不是合法的 JSON：${result.text.slice(0, 120)}` }
    }
    const goalWorkspace = (ticketId: string) => usesNativePi(ticketId)
      ? piScope(ticketId)
      : multiRunner?.getRunnerMeta(ticketId)?.cwd || join(workspaceRoot, ticketId)
    const goalHostRun = localRunner(ticketId => {
      const target = goalWorkspace(ticketId)
      return typeof target === 'string'
        ? { cwd: target, env: { ...process.env, ...sharedCliEnvironment(config.launcher.env).env } as Record<string, string> }
        : { cwd: target.cwd, env: piHostBaseEnv(target, config.launcher.env) }
    })
    const goalHostFiles = localFiles(goalWorkspace)
    const goalHostCtx = localContext(goalWorkspace)

    const goals = new GoalService({
      db: repo.db,
      ticket: id => {
        const value = repo.tickets.get(id)
        if (!value) return undefined
        const report = latestAssignment(value)?.report
        return {
          triggerId: value.origin.triggerId,
          ended: value.ended !== undefined,
          waitsForPerson: waitsForPerson(value),
          ...(value.attention ? { question: value.attention.question } : {}),
          undelivered: value.undelivered.length,
          ...(report ? { report: { state: report.state, at: report.at } } : {}),
        }
      },
      spend: id => ledger.ticketTotals(id).usd,
      settings: () => optionsStore.get().goal,
      run: goalHostRun,
      context: goalHostCtx,
      files: goalHostFiles,
      judge: judgeGoal,
      report: (id, report) => { engine.report(id, report) },
      step: (id, summary, detail, status) => {
        try { activity.goal(id, summary, detail, status) } catch { /* the step log is a view */ }
      },
      event: (id, level, text) => {
        try { events.add({ kind: 'goal', ticketId: id, level, text }) } catch { /* best effort */ }
      },
      notify: (id, text) => {
        try { engine.note(id, text) } catch { /* the ticket moved on */ }
      },
      artifactVersion: ticketId => {
        const rootDir = ticketGitRoot(ticketId) || join(workspaceRoot, ticketId)
        if (rootDir && existsSync(join(rootDir, '.git'))) {
          try {
            const head = execFileSync('git', ['-C', rootDir, 'rev-parse', '--short=12', 'HEAD'], { encoding: 'utf8', timeout: 3000 }).trim()
            const dirty = execFileSync('git', ['-C', rootDir, 'status', '--porcelain'], { encoding: 'utf8', timeout: 3000 }).trim()
            if (head && !dirty) return `git:${head}`
            if (head) {
              const h = createHash('sha256').update(head).update('\n').update(dirty)
              for (const line of dirty.split(/\r?\n/).slice(0, 100)) {
                const rel = line.slice(3).trim()
                if (!rel) continue
                try {
                  const st = statSync(join(rootDir, rel))
                  h.update(`\n${rel}:${st.size}:${Math.trunc(st.mtimeMs)}`)
                } catch { /* deleted or renamed */ }
              }
              return `ws:${ticketId}:${h.digest('hex').slice(0, 12)}`
            }
          } catch { /* fallback below */ }
        }
        const h = createHash('sha256').update(ticketId)
        if (rootDir && existsSync(rootDir)) {
          const walk = (dir: string, relBase: string, left: number): number => {
            if (left <= 0) return 0
            let entries: string[]
            try { entries = readdirSync(dir).sort() } catch { return left }
            let rem = left
            for (const name of entries) {
              if (rem <= 0) break
              if (name === 'node_modules' || name === '.git' || name.startsWith('.playwright')) continue
              const abs = join(dir, name)
              const rel = relBase ? `${relBase}/${name}` : name
              try {
                const st = statSync(abs)
                if (st.isFile()) {
                  h.update(`\n${rel}:${st.size}:${Math.trunc(st.mtimeMs)}`)
                  rem -= 1
                } else if (st.isDirectory() && (relBase === '' || rel === 'output')) {
                  rem = walk(abs, rel, rem)
                }
              } catch { /* ignore unreadable */ }
            }
            return rem
          }
          walk(rootDir, '', 200)
        }
        return `ws:${ticketId}:${h.digest('hex').slice(0, 12)}`
      },
      escalateModel: (ticketId, ctx) => {
        const ticket = repo.tickets.get(ticketId)
        if (!ticket) return undefined
        const current = resolveTicketModel(ticket)
        const currentRef = formatRef(current.ref)
        const modelsCfg = optionsStore.get().models
        // 优先选择强推理/高阶模型，其次选择价格更高或不同的已启用模型
        const candidates = modelsCfg.providers
          .filter(p => p.enabled)
          .flatMap(p => p.models.map(m => ({
            ref: { provider: p.id, model: m.id },
            refText: formatRef({ provider: p.id, model: m.id }),
            idLower: `${p.id}/${m.id}`.toLowerCase(),
            outputPrice: m.price?.output ?? 0,
          })))
          .filter(c => c.refText !== currentRef)
        if (candidates.length === 0) return undefined
        const tierScore = (c: { idLower: string; outputPrice: number }): number => {
          let score = c.outputPrice
          if (/reasoner|r1|opus|o1|o3|gpt-5|pro|sonnet|max/i.test(c.idLower)) score += 100
          return score
        }
        candidates.sort((a, b) => tierScore(b) - tierScore(a))
        const picked = candidates[0]!
        choices.set(ticket.origin.triggerId, {
          ...picked.ref,
          source: 'auto',
          reason: `第 ${ctx.round} 轮推理受阻，预算内(${ctx.remainingUsd.toFixed(2)} USD)自动升级模型：${ctx.reason.slice(0, 120)}`,
        })
        return { from: currentRef, to: picked.refText }
      },
    })
    goalsRef = goals
    /** The goal goes to the worker as an addition to its system prompt, on every launch while it is pursued. */
    const goalArgs = (ticketId: string): string[] => {
      const text = goals.systemPrompt(ticketId)
      return text ? ['--append-system-prompt', text] : []
    }
    const resolveTicketOwnerIdentity = (ticketId: string): { ownerKey?: string; trustedOwner: boolean } => {
      const links = directorStore.linksForTicket(ticketId)
      const privateLink = links.find(l => !l.userId.startsWith('group:') && l.userId !== 'anonymous')
      if (privateLink) {
        return { ownerKey: privateLink.userId, trustedOwner: true }
      }
      if (links.length > 0) {
        return { ownerKey: links[0]!.userId, trustedOwner: false }
      }
      const tk = repo.tickets.get(ticketId)
      const trig = tk ? repo.triggers.get(tk.origin.triggerId) : undefined
      const actorId = trig?.actor?.id?.trim()
      if (actorId && !actorId.startsWith('group:') && actorId !== 'anonymous') {
        return { ownerKey: actorId, trustedOwner: true }
      }
      return { trustedOwner: false }
    }

    const mcp = createWorkerMcpServer({
      engine,
      authorize: token => {
        const entry = tokens.get(token)
        return entry ? { ticketId: entry.ticketId, assignmentId: entry.assignmentId, role: entry.role } : undefined
      },
      plugins,
      projectIdOf: ticketId => projects.ticketProject(ticketId)?.id,
      ownerOf: ticketId => resolveTicketOwnerIdentity(ticketId),
      // A report is redacted before the Engine stores it, so the value never reaches the ticket detail or a channel.
      redact: text => vault.redactSecrets(text),
      gate: (ticketId, report) => goals.gate(ticketId, report),
      secretStore: (ticketId, input) => {
        try {
          vault.create(input.name, input.value, input.description ?? '', 'ai')
          vault.grant(ticketId, input.name)
          return { ok: true, name: input.name }
        } catch (error) {
          if (error instanceof VaultError) return { ok: false, message: error.message }
          throw error
        }
      },
      secretRequest: (ticketId, input) => {
        try {
          const reqItem = vault.addRequest({ ticketId, name: input.name, why: input.why })
          const reqTicket = repo.tickets.get(ticketId)
          void directorBridge?.notify({
            kind: 'vault.request',
            ticketId,
            ticketTitle: reqTicket?.title ?? ticketId,
            requestId: reqItem?.id,
            name: input.name,
            why: input.why,
          }).catch(() => undefined)
          return { ok: true }
        } catch (error) {
          if (error instanceof VaultError) return { ok: false, message: error.message }
          throw error
        }
      },
      preview: (ticketId, input) => {
        if (input.dir !== undefined) {
          return publishStaticPreview(ticketId, {
            staticDir: input.dir,
            ...(input.entry ? { entryFile: input.entry } : {}),
            ...(input.title ? { title: input.title } : {}),
          })
        }
        if (input.port !== undefined) {
          return publishLivePreview(ticketId, input.port, input.title)
        }
        return { ok: false, message: '请至少提供 port 或 dir 之一。' }
      },
      githubPr: (ticketId, input) => createTicketPr(ticketId, input),
      emailSend: async (ticketId, input) => {
        if (!repo.tickets.get(ticketId)) return { ok: false, message: '找不到这张任务票。' }
        try {
          await email.sendNew({ ...input, ticketId })
          try {
            events.add({
              kind: 'email.sent', level: 'info', ticketId,
              text: `已发邮件给 ${input.to.join('、')}：${input.subject.slice(0, 60)}`, data: { ticketId, to: input.to },
            })
          } catch { /* the mail is sent; the log line is best effort */ }
          return { ok: true }
        } catch (error) {
          return { ok: false, message: error instanceof Error ? error.message : String(error) }
        }
      },
      wechatSend: async (ticketId, input) => {
        if (!repo.tickets.get(ticketId)) return { ok: false, message: '找不到这张任务票。' }
        try {
          await wechat.sendNew({ ...input, ticketId })
          return { ok: true }
        } catch (error) {
          return { ok: false, message: error instanceof Error ? error.message : String(error) }
        }
      },
      pentestFinding: (ticketId, input) => {
        if (!repo.tickets.get(ticketId)) return { ok: false, message: '找不到这张任务票。' }
        const engagementId = input.engagementId || pentest.findEngagementByTicket(ticketId)
        if (!engagementId) return { ok: false, message: '找不到关联的渗透项目，请传入 engagement_id。' }
        const redact = (value: string | undefined): string | undefined => value === undefined ? undefined : vault.redactSecrets(value)
        try {
          const item = pentest.addFinding(engagementId, {
            ...input,
            title: vault.redactSecrets(input.title),
            ...(input.description !== undefined ? { description: redact(input.description) } : {}),
            ...(input.poc !== undefined ? { poc: redact(input.poc) } : {}),
            ...(input.evidence !== undefined ? { evidence: redact(input.evidence) } : {}),
            ...(input.remediation !== undefined ? { remediation: redact(input.remediation) } : {}),
            source: 'ai',
            ticketId,
          })
          return { ok: true, id: item.id, engagementId }
        } catch (error) {
          return { ok: false, message: error instanceof Error ? error.message : String(error) }
        }
      },
      onError: error => console.error(`superagentd: MCP tool failed: ${error instanceof Error ? error.message : String(error)}`),
    })
    cleanup.push(() => mcp.close())
    const mcpPort = (await mcp.listen()).port
    const mcpUrl = `http://127.0.0.1:${mcpPort}/mcp`

    // Each worker's recent steps (tool calls, output tails, what it says), kept in memory for the task detail page.
    const activity = new ActivityLog(undefined, repo.db)
    executor = new PiExecutor({
      effects,
      engine: () => engine,
      launcher: async (ticket, assignment, context) => {
        // A redeploy between launches can drop the mode again; fixing it here costs one stat per launch.
        if (configuredLauncherMode !== 'container') ensureLauncherExecutable(piCommand)
        if (nativePi) preparePiHostWorkspace({ stateDir, workspaceRoot, ticketId: ticket.id })
        invalidateAssignment(assignment.id)
        const token = randomBytes(32).toString('base64url')
        tokens.set(token, { ticketId: ticket.id, assignmentId: assignment.id, role: 'worker' })
        const directory = join(stateDir, 'pi-config', ticket.id)
        mkdirSync(directory, { recursive: true })
        // One Pi provider per enabled superagent provider, keyed `sa-<id>`; the apiKey is the ticket token, never a real key.
        const models = {
          $schema: 'https://pi.dev/schemas/models.schema.json',
          providers: buildPiModels(optionsStore.get().models.providers, gatewayUrl),
        }
        const goalCmdTimeoutSec = optionsStore.get().goal.commandTimeoutSec ?? 180
        const mcpTimeoutSec = Math.max(3600, goalCmdTimeoutSec * 2)
        const hostHomeDir = process.env.HOME || homedir()
        const launcherEnv = config.launcher.env
        const proxyCtrlPort = parseLocalProxyPort(optionsStore.get().proxy.controllerUrl)
        const blockedLoopbackPorts = [
          ...(config.adminPort ? [config.adminPort] : []),
          ...(proxyCtrlPort !== undefined ? [proxyCtrlPort] : []),
        ]
        const piMcpBuilt = buildPiMcpConfig({
          mcp: optionsStore.get().mcp,
          superagentUrl: mcpUrl,
          superagentTimeoutSec: mcpTimeoutSec,
          inContainer: false,
          toolsRoot: resolveHostToolsRoot(launcherEnv, hostHomeDir),
          cacheRoot: resolveHostCacheRoot(launcherEnv, hostHomeDir),
          workspaceDir: join(workspaceRoot, ticket.id),
          piConfigDir: directory,
          homeDir: hostHomeDir,
          devShared: (launcherEnv?.SA_DEV_SHARED ?? process.env.SA_DEV_SHARED ?? '1') !== '0',
          blockedLoopbackPorts,
        })
        if (nativePi) guardPiHostMcp(piMcpBuilt, [...blockedLoopbackPorts, ...protectedPorts])
        for (const warn of piMcpBuilt.warnings) {
          console.warn(`superagentd: pi mcp (${ticket.id}): ${warn}`)
        }
        writeFileSync(join(directory, 'models.json'), `${JSON.stringify(models, null, 2)}\n`)
        writeFileSync(join(directory, 'mcp.json'), `${JSON.stringify(piMcpBuilt.config, null, 2)}\n`)
        // Pi writes its session under PI_CODING_AGENT_DIR (mounted per ticket), so `--continue` picks the same
        // conversation up again after the worker exited when idle.
        const picked = resolveTicketModel(ticket)
        // Secrets requested when the ticket was created are granted here, before the environment is built.
        const pending = pendingSecrets.get(ticket.origin.triggerId)
        if (pending) {
          pendingSecrets.delete(ticket.origin.triggerId)
          try {
            vault.setGrants(ticket.id, [...new Set([...vault.grants(ticket.id), ...pending.filter(name => vault.has(name))])])
          } catch (error) {
            console.error(`superagentd: secret grant failed: ${error instanceof Error ? error.message : String(error)}`)
          }
        }
        // Enabling GitHub grants its token to every new launch;宿主机 Pi 通过 GIT_CONFIG credential helper 读取环境变量 GITHUB_TOKEN。
        if (optionsStore.get().github.enabled && vault.has('GITHUB_TOKEN')) {
          try {
            vault.grant(ticket.id, 'GITHUB_TOKEN')
          } catch (error) {
            console.error(`superagentd: github grant failed: ${error instanceof Error ? error.message : String(error)}`)
          }
        }
        // Email attachments staged under state/inbox/<triggerId> reach the worker as <workspace>/inbox/.
        const allTriggerIds = [ticket.origin.triggerId, ...ticket.inputs.flatMap(item => item.kind === 'trigger' ? [item.triggerId] : [])]
        copyEmailAttachments(ticket.id, allTriggerIds)
        materializePendingWorkbenchAttachments(ticket.id, allTriggerIds)
        // A project ticket gets `AGENTS.md` and (once) a copy of `tree/` as `<workspace>/project/` before the container
        // starts. The copy can take a minute on a 2 GB tree; the ticket view shows `project.preparing` meanwhile.
        // In `direct` mode nothing is copied: the library tree itself is mounted, after a snapshot of its current state.
        const preparedProject = await projects.prepareWorkspace(ticket.id, [
          ticket.origin.triggerId,
          ...ticket.inputs.flatMap(item => item.kind === 'trigger' ? [item.triggerId] : []),
        ])
        if (preparedProject.warning) {
          try {
            events.add({ kind: 'project.direct_snapshot_failed', level: 'warn', ticketId: ticket.id, text: preparedProject.warning })
          } catch { /* best effort */ }
        }
        // Granted secrets ride in the launch environment only: not in the workspace, Pi config, logs or events.
        const grantedSecrets = vault.launchEnv(ticket.id)
        const secretEnv = nativePi ? piHostGrants(grantedSecrets) : grantedSecrets
        const usedAt = new Date().toISOString()
        for (const name of secretEnv.names) vault.markUsed(name, usedAt, ticket.id)
        const hostExtraEnv: Record<string, string> = {}
        if (nativePi && optionsStore.get().github.enabled && typeof grantedSecrets.env.GITHUB_TOKEN === 'string' && grantedSecrets.env.GITHUB_TOKEN) {
          hostExtraEnv.GITHUB_TOKEN = grantedSecrets.env.GITHUB_TOKEN
          hostExtraEnv.GIT_CONFIG_COUNT = '1'
          hostExtraEnv.GIT_CONFIG_KEY_0 = 'credential.https://github.com.helper'
          hostExtraEnv.GIT_CONFIG_VALUE_0 = '!f() { test "$1" = get && echo username=x-access-token && echo "password=$GITHUB_TOKEN"; }; f'
        }
        // Collaboration: Pi discovers the extension in its config directory; `collab.json` carries the role table and
        // the names (never values) of the granted secrets, which roles that cannot write do not get. Off means neither.
        const collabDir = join(directory, 'extensions', 'sa-collab')
        const collabOptions = optionsStore.get().collab
        let collabPromptArgs: string[] = []
        try {
          if (collabOptions.enabled && !collabChoices.isOff(ticket.origin.triggerId)) {
            mkdirSync(collabDir, { recursive: true })
            copyFileSync(COLLAB_EXTENSION, join(collabDir, 'index.ts'))
            const usable = (ref: ModelRef): boolean => findModel(optionsStore.get().models, ref, { enabledOnly: true }) !== undefined
            const table = collabFile(collabOptions, usable, picked.ref, secretEnv.names)
            writeFileSync(join(directory, 'collab.json'), `${JSON.stringify(table, null, 2)}\n`)
            const collabPrompt = collabSystemPrompt(table)
            if (collabPrompt) collabPromptArgs = ['--append-system-prompt', collabPrompt]
          } else {
            rmSync(collabDir, { recursive: true, force: true })
            rmSync(join(directory, 'collab.json'), { force: true })
          }
        } catch (error) {
          // Without its role table the extension registers nothing, so the ticket simply runs without helpers.
          collabPromptArgs = []
          rmSync(join(directory, 'collab.json'), { force: true })
          console.error(`superagentd: collaboration setup failed: ${error instanceof Error ? error.message : String(error)}`)
        }
        // Web tools: Pi discovers `sa-web` next to the collaboration extension; sub-agents load the same file with `-e`.
        // With search switched off the directory is removed, so neither the worker nor its sub-agents get the tools.
        const webDir = join(directory, 'extensions', 'sa-web')
        try {
          if (optionsStore.get().web.enabled) {
            mkdirSync(webDir, { recursive: true })
            copyFileSync(WEB_EXTENSION, join(webDir, 'index.ts'))
          } else {
            rmSync(webDir, { recursive: true, force: true })
          }
        } catch (error) {
          console.error(`superagentd: web tools setup failed: ${error instanceof Error ? error.message : String(error)}`)
        }
        // SSH: 仅向已授权工单写入票据隔离的 ssh config/known_hosts/keys；宿主机模式下同步提供受控 GIT_SSH_COMMAND，不覆盖全局 ~/.ssh
        try {
          const sshOptions = optionsStore.get().ssh
          const granted = new Set(vault.grants(ticket.id))
          const allowed = sshOptions.connections.filter(c => sshOptions.allTickets || granted.has(keySecretName(c.name)))
          const loaded = writeSshFiles(directory, allowed, name => {
            const secret = keySecretName(name)
            try { return vault.has(secret) ? vault.reveal(secret) : undefined } catch { return undefined }
          })
          const usedAtSsh = new Date().toISOString()
          for (const name of loaded) vault.markUsed(keySecretName(name), usedAtSsh, ticket.id)
          if (nativePi && loaded.length > 0) {
            const sshDir = join(directory, 'ssh')
            hostExtraEnv.SA_SSH_DIR = sshDir
            hostExtraEnv.GIT_SSH_COMMAND = `ssh -F "${join(sshDir, 'config')}" -o UserKnownHostsFile="${join(sshDir, 'known_hosts')}"`
          }
        } catch (error) {
          rmSync(join(directory, 'ssh'), { recursive: true, force: true })
          console.error(`superagentd: ssh setup failed: ${error instanceof Error ? error.message : String(error)}`)
        }
        // Preview ports are allocated before the container starts; pasta forwards them from the host's loopback.
        const previewOptions = optionsStore.get().preview
        const previewPorts = previewOptions.enabled ? await previews.allocate(ticket.id) : []
        const ticketProj = projects.ticketProject(ticket.id)
        const originTrigger = repo.triggers.get(ticket.origin.triggerId)
        const ownerIdentity = resolveTicketOwnerIdentity(ticket.id)
        const pluginPrompts = plugins.collectWorkerPromptSections({
          ticketId: ticket.id,
          title: ticket.title,
          ...(originTrigger?.text ? { promptText: originTrigger.text } : {}),
          ...(ticketProj ? { projectId: ticketProj.id, projectName: ticketProj.name } : {}),
          ...(ownerIdentity.ownerKey ? { ownerKey: ownerIdentity.ownerKey } : {}),
          trustedOwner: ownerIdentity.trustedOwner,
        })
        const pluginPromptArgs = pluginPrompts.length > 0
          ? ['--append-system-prompt', pluginPrompts.join('\n\n')]
          : []
        // 分叉承接：新工单首次启动前，把来源工单最新的 Pi 会话复制进自己的配置目录，再用 `--fork <sessionId>` 继承；
        // 会话一旦开始（resume 为真）就改回普通 `--continue`，不再需要登记。
        let forkArgs: string[] = []
        const forkFrom = pendingForks.get(ticket.origin.triggerId)
        if (forkFrom) {
          if (context.resume) {
            pendingForks.delete(ticket.origin.triggerId)
          } else {
            try {
              const forked = copyLatestSessionForFork(join(stateDir, 'pi-config', forkFrom), directory)
              if (forked) {
                forkArgs = ['--fork', forked.sessionId]
                try { events.add({ kind: 'ticket.forked', level: 'info', ticketId: ticket.id, text: `承接工单 ${forkFrom} 的 Pi 会话历史（${forked.sessionId}）`, data: { fromTicketId: forkFrom, sessionId: forked.sessionId } }) } catch { /* best effort */ }
              } else {
                try { events.add({ kind: 'ticket.fork_failed', level: 'warn', ticketId: ticket.id, text: `工单 ${forkFrom} 没有可继承的 Pi 会话，新工单将从头开始` }) } catch { /* best effort */ }
              }
            } catch (error) {
              console.error(`superagentd: session fork failed: ${error instanceof Error ? error.message : String(error)}`)
            }
          }
        }
        const proxyCfg = optionsStore.get().proxy
        const proxyPort = proxyCfg.enabled && proxyCfg.applyToContainers ? parseLocalProxyPort(proxyCfg.url) : undefined
        const containerProxyUrl = proxyPort !== undefined ? `http://127.0.0.1:${proxyPort}` : ''
        const ticketLaunchPrefs = launchPrefs.getByTicketId(ticket.id, ticket.origin.triggerId)
        const pickedModelEntry = findModel(optionsStore.get().models, picked.ref, { enabledOnly: true })?.model
        const piThinking = resolvePiThinkingLevel(ticketLaunchPrefs?.thinkingLevel, pickedModelEntry?.thinkingLevelMap)
        const piPermissionMode = ticketLaunchPrefs?.permissionMode ?? optionsStore.get().executor.defaultPermissionMode
        const args = [
          ...launchArgs(config.launcher.args, picked.ref, context.resume, piThinking, piPermissionMode),
          ...forkArgs, ...goalArgs(ticket.id), ...collabPromptArgs, ...pluginPromptArgs,
        ]
        if (nativePi) {
          const built = buildPiHostLaunch({
            scope: piScope(ticket.id), command: piCommand, args, launcherEnv,
            grants: secretEnv, ticketToken: token, mcpUrl, gatewayUrl, previewPorts,
            idleTimeoutMs: Math.max(0, optionsStore.get().executor.idleTimeoutMin ?? 120) * 60_000,
            proxyEnv: proxyCfg.enabled && proxyCfg.applyToHostExec ? buildProxyEnv(proxyCfg) : undefined,
          })
          return {
            ...built,
            env: {
              ...built.env,
              ...hostExtraEnv,
            },
          }
        }
        let customWorkdir: string | undefined
        let customDirPromptArgs: string[] = []
        if (ticketLaunchPrefs?.customDir && !preparedProject.directTree) {
          const checkedDir = validateCustomDir(ticketLaunchPrefs.customDir, { stateDir, workspaceRoot })
          if (checkedDir.ok) {
            customWorkdir = checkedDir.realPath
            customDirPromptArgs = [
              '--append-system-prompt',
              `工作目录说明：当前任务关联的宿主机项目目录为 ${customWorkdir}（输出目录为工作区 output/）。`,
            ]
          }
        }
        return {
          command: config.launcher.command,
          ...(customWorkdir ? { cwd: customWorkdir } : {}),
          args: [...args, ...customDirPromptArgs],
          env: {
            ...config.launcher.env,
            // The console's Pi version page switches this; it wins over the config file so the switch takes effect.
            SA_PI_IMAGE: optionsStore.get().executor.image,
            SA_STATE_DIR: stateDir,
            ...secretEnv.env,
            SA_TICKET_TOKEN: token,
            SA_MCP_URL: mcpUrl,
            SA_GATEWAY_URL: gatewayUrl,
            SA_COLLAB_IDLE_TIMEOUT_MS: String(Math.max(0, optionsStore.get().executor.idleTimeoutMin ?? 120) * 60_000),
            PI_CODING_AGENT_DIR: directory,
            ...(previewOptions.enabled ? { SA_PREVIEW_PORTS: previewPorts.join(',') } : {}),
            ...(piMcpBuilt.forwardLoopbackPorts.length > 0 ? { SA_EXTRA_MCP_PORTS: piMcpBuilt.forwardLoopbackPorts.join(',') } : {}),
            ...(proxyPort !== undefined ? { SA_PROXY_PORT: String(proxyPort), SA_PROXY_URL: containerProxyUrl, SA_NO_PROXY: proxyCfg.noProxy } : {}),
            ...(preparedProject.directTree ? { SA_PROJECT_DIR: preparedProject.directTree, SA_PROJECTS_ROOT: projectsRoot } : {}),
            ...(preparedProject.worktreeGitDir ? { SA_WORKTREE_GIT_DIR: preparedProject.worktreeGitDir, SA_PROJECTS_ROOT: projectsRoot } : {}),
            ...(customWorkdir ? { SA_CUSTOM_WORKDIR: customWorkdir } : {}),
          },
        }
      },
      maxSlots: optionsStore.get().executor.maxWorkers,
      turnTimeoutMs: (optionsStore.get().executor.idleTimeoutMin ?? 120) * 60_000,
      graceMs: 500,
      atomic: work => repo.atomic(work),
      afterCommit: fn => repo.afterCommit(fn),
      tickets: repo.tickets,
      triggers: repo.triggers,
      activity,
      afterTurn: (ticketId, turnAt) => goals.afterTurn(ticketId, turnAt),
      keepAlive: ticketId => goals.isChecking(ticketId),
      thinkingLevelFor: ticket => {
        const ticketLaunchPrefs = launchPrefs.getByTicketId(ticket.id, ticket.origin.triggerId)
        if (!ticketLaunchPrefs?.thinkingLevel) return undefined
        const picked = resolveTicketModel(ticket)
        const modelEntry = findModel(optionsStore.get().models, picked.ref, { enabledOnly: true })?.model
        return resolvePiThinkingLevel(ticketLaunchPrefs.thinkingLevel, modelEntry?.thinkingLevelMap)
      },
    })
    cleanup.push(() => executor.close())

    multiRunner = new MultiRunnerExecutor({
      db: repo.db,
      engine: () => engine,
      runners,
      ledger,
      events,
      activity,
      goals: () => goals,
      afterCommit: fn => repo.afterCommit(fn),
      stateDir,
      workspaceRoot,
      sharedDevEnv: () => sharedCliEnvironment(config.launcher.env).env,
      prepareProject: async (ticketId, triggerIds) => {
        materializePendingWorkbenchAttachments(ticketId, triggerIds)
        return projects.prepareWorkspace(ticketId, triggerIds)
      },
      getTrigger: id => repo.triggers.get(id),
      getTicket: id => repo.tickets.get(id),
      listOpenTickets: () => repo.tickets.open(),
      checkBudget,
      resolveMissionId: id => missions.findMissionByTicket(id)?.id,
      proxyEnv: (): Record<string, string> => {
        const p = optionsStore.get().proxy
        return p.enabled && p.applyToHostExec ? buildProxyEnv(p) : {}
      },
      resolveRunnerModel: resolveRunnerModelForCli,
      getExecutionTimeouts: () => {
        const ex = optionsStore.get().executor
        return {
          timeoutMs: Math.max(0, ex.runnerTimeoutSec ?? 0) * 1000,
          idleTimeoutMs: Math.max(0, ex.idleTimeoutMin ?? 120) * 60_000,
        }
      },
      getDefaultPermissionMode: () => optionsStore.get().executor.defaultPermissionMode,
      isPreviewEnabled: () => optionsStore.get().preview.enabled,
      allocatePreviewPorts: ticketId => previews.allocate(ticketId),
      releasePreviewPorts: ticketId => previews.release(ticketId),
      registerLivePreview: (ticketId, port, title) => publishLivePreview(ticketId, port, title),
      registerStaticPreview: (ticketId, opts) => publishStaticPreview(ticketId, opts),
      prepareHostMcpConfig: (ticketId, assignmentId) => {
        const runnerMcpDir = join(stateDir, 'runner-mcp')
        mkdirSync(runnerMcpDir, { recursive: true, mode: 0o700 })
        const hostToken = randomBytes(32).toString('base64url')
        tokens.set(hostToken, { ticketId, assignmentId, role: 'host-runner' })
        const configPath = join(runnerMcpDir, `${ticketId}.json`)
        const cfg = {
          mcpServers: {
            superagent: {
              type: 'http',
              url: mcpUrl,
              headers: {
                Authorization: `Bearer ${hostToken}`,
              },
            },
          },
        }
        writeFileSync(configPath, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 })
        return {
          configPath,
          cleanup: () => {
            tokens.delete(hostToken)
            try { rmSync(configPath, { force: true }) } catch { /* ignore */ }
          },
        }
      },
      prepareGatewayToken: (ticketId, assignmentId) => {
        const rawRunner = multiRunner?.getRunnerMeta(ticketId)?.runnerId
          ?? launchPrefs.getByTicketId(ticketId, repo.tickets.get(ticketId)?.origin.triggerId)?.runnerId
        const toolId = rawRunner ? normalizeSyncToolId(rawRunner) : undefined
        const gwToken = randomBytes(32).toString('base64url')
        tokens.set(gwToken, {
          ticketId,
          assignmentId,
          role: 'host-runner',
          ...(toolId ? { toolId } : {}),
        })
        return {
          token: gwToken,
          cleanup: () => {
            tokens.delete(gwToken)
          },
        }
      },
      resolveToolProviderRuntime: (toolId: SyncToolId): ToolProviderRuntimeConfig | undefined => {
        const binding = toolSync.resolveToolProviderBinding(toolId)
        if (!binding) return undefined
        if (binding.mode === 'official' || !binding.provider) {
          return { mode: 'official' }
        }
        const preferred = binding.capability?.preferredStrategy ?? 'env_baseurl_gateway'
        const canUseMitm = preferred === 'local_mitm_proxy' && localProxy.port > 0
        if (preferred === 'local_mitm_proxy' && localProxy.port === 0) {
          void syncLocalProxyState()
        }
        const mappedModel = binding.model
          ? (binding.modelOverride?.[binding.model] ?? binding.modelOverride?.['*'] ?? binding.model)
          : undefined
        return {
          mode: 'third_party',
          providerId: binding.provider.id,
          ...(mappedModel ? { model: mappedModel } : {}),
          preferredStrategy: canUseMitm
            ? 'local_mitm_proxy'
            : (preferred === 'native_config_override' ? 'native_config_override' : 'env_baseurl_gateway'),
          ...(canUseMitm ? { proxyEnv: localProxy.buildChildEnv(toolId) } : {}),
          gatewayBaseUrl: gatewayUrl,
        }
      },
      getProjectMeta: ticketId => {
        const proj = projects.ticketProject(ticketId)
        return proj ? { withProject: true, mode: proj.mode ?? 'copy', name: proj.name } : undefined
      },
      getCustomDir: ticketId => {
        const ticketRow = repo.tickets.get(ticketId)
        return launchPrefs.getByTicketId(ticketId, ticketRow?.origin.triggerId)?.customDir
      },
      onHandoff: (ticketId, toRunnerId, opts) => {
        const ticketRow = repo.tickets.get(ticketId)
        const triggerId = ticketRow?.origin.triggerId
        if (toRunnerId === 'pi') {
          let nextPiModel: string | null = null
          if (opts?.model) {
            const parsed = parseRef(opts.model)
            if (parsed && findModel(optionsStore.get().models, parsed, { enabledOnly: true })) {
              nextPiModel = formatRef(parsed)
              if (triggerId) choices.set(triggerId, { ...parsed, source: 'person', reason: '引擎交接切换回 Pi' })
            }
          }
          if (!nextPiModel && triggerId) {
            try { repo.db.prepare('DELETE FROM model_choices WHERE trigger_id = ?').run(triggerId) } catch { /* ignore */ }
          }
          launchPrefs.updateByTicketId(ticketId, {
            runnerId: 'pi',
            model: nextPiModel,
            ...(opts?.thinkingLevel ? { thinkingLevel: opts.thinkingLevel } : {}),
            ...(opts?.permissionMode ? { permissionMode: opts.permissionMode } : {}),
            ...(opts?.customDir ? { customDir: opts.customDir } : {}),
          }, triggerId)
          return
        }
        // 从 Pi 切至外置 CLI 且未传新模型时，清除旧 Pi 模型选择，防止继续回显 Pi 模型
        if (!opts?.model && triggerId) {
          try { repo.db.prepare('DELETE FROM model_choices WHERE trigger_id = ?').run(triggerId) } catch { /* ignore */ }
        }
        launchPrefs.updateByTicketId(ticketId, {
          runnerId: toRunnerId,
          model: opts?.model?.trim() || null,
          ...(opts?.thinkingLevel ? { thinkingLevel: opts.thinkingLevel } : {}),
          ...(toRunnerId === 'script'
            ? { permissionMode: null }
            : opts?.permissionMode
              ? { permissionMode: opts.permissionMode }
              : {}),
          ...(opts?.customDir ? { customDir: opts.customDir } : {}),
        }, triggerId)
      },
      onConfigUpdated: (ticketId, patch) => {
        const ticketRow = repo.tickets.get(ticketId)
        launchPrefs.updateByTicketId(ticketId, patch, ticketRow?.origin.triggerId)
      },
      collectPromptSections: ticket => {
        const ticketProj = projects.ticketProject(ticket.id)
        const originTrigger = repo.triggers.get(ticket.origin.triggerId)
        const ownerIdentity = resolveTicketOwnerIdentity(ticket.id)
        return plugins.collectWorkerPromptSections({
          ticketId: ticket.id,
          title: ticket.title,
          ...(originTrigger?.text ? { promptText: originTrigger.text } : {}),
          ...(ticketProj ? { projectId: ticketProj.id, projectName: ticketProj.name } : {}),
          ...(ownerIdentity.ownerKey ? { ownerKey: ownerIdentity.ownerKey } : {}),
          trustedOwner: ownerIdentity.trustedOwner,
        })
      },
      onError: error => console.error(`superagentd: multi-runner failed: ${error instanceof Error ? error.message : String(error)}`),
    })
    cleanup.push(() => multiRunner.close())

    const deployDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'deploy')
    // 全 AI 工具统一的宿主机共享开发与编译环境（单一真源）
    const sharedHost = sharedCliEnvironment(config.launcher.env, process.env, true)
    const devEnv = new DevEnvService({
      cacheDir: sharedHost.cacheDir,
      toolsDir: sharedHost.toolsDir,
      sharedEnabled: sharedHost.enabled,
      mirrorsEnabled: sharedHost.mirrorsEnabled,
      getImage: () => optionsStore.get().executor.image,
      setImage: image => { optionsStore.update('executor', { ...optionsStore.get().executor, image }) },
      devContainerfile: join(deployDir, 'Containerfile.dev'),
      piContainerfile: join(deployDir, 'Containerfile.pi'),
      context: deployDir,
      extensions: [COLLAB_EXTENSION, WEB_EXTENSION],
      note: (level, text, data) => { try { events.add({ kind: 'system.devenv', level, text, ...(data ? { data } : {}) }) } catch { /* best effort */ } },
    })
    // Pi version page: detect the version in the worker image, build a new one inheriting the active dev base, switch new tickets over.
    const piVersions = new PiVersionService({
      getImage: () => optionsStore.get().executor.image,
      setImage: image => { optionsStore.update('executor', { ...optionsStore.get().executor, image }) },
      containerfile: join(deployDir, 'Containerfile.pi'),
      context: deployDir,
      extensions: [COLLAB_EXTENSION, WEB_EXTENSION],
      resolveBase: () => devEnv.currentBase(),
      listDevImages: async () => (await devEnv.listDevImages()).items,
      note: (level, text, data) => { try { events.add({ kind: 'system.pi', level, text, ...(data ? { data } : {}) }) } catch { /* best effort */ } },
    })
    // 多 AI CLI 工具版本管理中心（Claude Code / Codex / Pi CLI / OpenCode）
    const aiTools = new AiToolVersionService({
      getExtraEnv: () => {
        const proxy = optionsStore.get().proxy
        return proxy.enabled && proxy.applyToHostExec ? buildProxyEnv(proxy) : {}
      },
      note: (level, text, data) => { try { events.add({ kind: 'system.ai_tools', level, text, ...(data ? { data } : {}) }) } catch { /* best effort */ } },
    })
    // The worker limit follows the console at once; budget changes clear blocked notifications immediately.
    const offOptions = optionsStore.onChange((section, next) => {
      if (section === 'executor') {
        executor.setMaxSlots(next.executor.maxWorkers)
        executor.setTurnTimeoutMs((next.executor.idleTimeoutMin ?? 120) * 60_000)
      }
      if (section === 'budget') budgetNotified.clear()
    })
    cleanup.push(offOptions)

    executor.resume()
    multiRunner.resume()
    engine.evaluateDue()

    const passTimer = setInterval(() => {
      try {
        effects.kick()
        engine.evaluateDue()
        pruneTokens()
      } catch (error) {
        console.error(`superagentd: pass failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }, 2_000)
    passTimer.unref()
    cleanup.push(() => clearInterval(passTimer))

    const backupTimer = setInterval(() => {
      const newest = listBackups(backupDir)[0]
      if (newest === undefined || Date.now() - Date.parse(newest.at) >= BACKUP_INTERVAL_MS) void runBackup('daily')
    }, BACKUP_CHECK_MS)
    backupTimer.unref()
    cleanup.push(() => clearInterval(backupTimer))

    effects.start()

    // The Feishu long connection follows the console live; the HTTP callback route stays served regardless of mode.
    // A settings save restarts a running connection so changed credentials apply; a first start is not a restart.
    const syncFeishuWs = (restart = false): void => {
      const cfg = optionsStore.get().feishu
      if (!cfg.enabled || cfg.mode !== 'ws') {
        feishuWs.stop()
        return
      }
      if (restart) void feishuWs.restart()
      else void feishuWs.start()
    }
    const offFeishu = optionsStore.onChange(section => {
      if (section === 'feishu') syncFeishuWs(true)
    })
    cleanup.push(offFeishu)
    cleanup.push(() => feishuWs.stop())
    syncFeishuWs()

    // The Gmail poll loop follows the console live: a save restarts it so changed credentials, interval or whitelist apply.
    const syncEmail = (restart = false): void => {
      if (!optionsStore.get().email.enabled) {
        email.stop()
        return
      }
      if (restart) void email.restart()
      else email.start()
    }
    const offEmail = optionsStore.onChange(section => {
      if (section === 'email') syncEmail(true)
    })
    cleanup.push(offEmail)
    cleanup.push(() => email.stop())
    syncEmail()

    // Personal WeChat plugin (iLink) long-poll loop: initialized after Director is ready below.
    const syncWechat = (restart = false): void => {
      const wc = optionsStore.get().wechat
      if (!wc.enabled || wc.mode !== 'ilink') {
        wechat.stop()
        return
      }
      if (restart) void wechat.restart()
      else wechat.start()
    }
    const offWechat = optionsStore.onChange(section => {
      if (section === 'wechat') syncWechat(true)
    })
    cleanup.push(offWechat)
    cleanup.push(() => wechat.stop())

    const syncQq = (restart = false): void => {
      const cfg = optionsStore.get().qq
      if (!cfg.enabled) {
        qq.stop()
        return
      }
      if (restart) void qq.restart()
      else void qq.start()
    }
    const offQq = optionsStore.onChange(section => {
      if (section === 'qq') syncQq(true)
    })
    cleanup.push(offQq)
    cleanup.push(() => qq.stop())

    const sleep = (ms: number): Promise<void> => new Promise(resolveSleep => setTimeout(resolveSleep, ms))
    const ask = async (text: string, opts: { model?: string; secrets?: string[]; projectId?: string; projectMode?: ProjectMode; collab?: boolean; goal?: GoalSpec; runner?: TicketRunnerSelection; forkFrom?: string; thinkingLevel?: ThinkingLevel; permissionMode?: RunnerPermissionMode; customDir?: string } = {}): Promise<AskResult> => {
      // 单机多执行器路由：优先采用工单显式选择的 runnerId；未指定时如命中带 preferredRunnerId 的启用技能则自动分流。
      let resolvedRunner = opts.runner
      let matchedSkillForRunner: ReturnType<typeof skills.match>[number] | undefined
      if (!resolvedRunner || !resolvedRunner.runnerId) {
        const topSkill = skills.match(text, 'worker', 1, false)[0]
        if (topSkill?.preferredRunnerId && topSkill.preferredRunnerId !== 'pi' && runners.get(topSkill.preferredRunnerId)) {
          resolvedRunner = { ...(resolvedRunner ?? {}), runnerId: topSkill.preferredRunnerId }
          matchedSkillForRunner = topSkill
        }
      }
      const effectiveRunnerId = resolvedRunner?.runnerId?.trim() || 'pi'
      const effectiveThinkingLevel = opts.thinkingLevel ?? resolvedRunner?.thinkingLevel
      const effectivePermissionMode = effectiveRunnerId === 'script'
        ? undefined
        : (opts.permissionMode ?? resolvedRunner?.permissionMode)
      const rawCustomDir = opts.customDir ?? resolvedRunner?.customDir
      if (rawCustomDir !== undefined && opts.projectId !== undefined) {
        throw new AdminError('invalid', '自定义宿主机目录与项目库模式不能同时使用。', 400, {
          issues: [{ path: 'customDir', message: '自定义宿主机目录与项目库模式不能同时使用' }],
        })
      }
      let validatedCustomDir: string | undefined
      if (rawCustomDir !== undefined) {
        const checkedDir = validateCustomDir(rawCustomDir, { stateDir, workspaceRoot })
        if (!checkedDir.ok) {
          throw new AdminError('invalid', checkedDir.message, 400, {
            issues: [{ path: 'customDir', message: checkedDir.message }],
          })
        }
        validatedCustomDir = checkedDir.realPath
      }

      const validatedModel = validateAndNormalizeModel(effectiveRunnerId, opts.model ?? resolvedRunner?.model)
      const trigger = source.ask(text)
      // A person's choice is written before the message is received, so the assessor never overrides it.
      if (effectiveRunnerId === 'pi' && validatedModel.personRef) {
        choices.set(trigger.id, { ...validatedModel.personRef, source: 'person' })
      }
      launchPrefs.setByTrigger({
        triggerId: trigger.id,
        runnerId: effectiveRunnerId,
        model: validatedModel.storedModel ?? null,
        thinkingLevel: effectiveThinkingLevel ?? null,
        permissionMode: effectivePermissionMode ?? null,
        customDir: validatedCustomDir ?? null,
      })
      // Secrets chosen at creation must be in place before the first launch, which can run before `ask` returns.
      if (opts.secrets && opts.secrets.length > 0) pendingSecrets.set(trigger.id, [...new Set(opts.secrets)])
      // 分叉承接旧工单的会话：同样按 trigger id 登记，首次启动时把旧会话复制过来并用 `--fork` 继承。
      if (opts.forkFrom) pendingForks.set(trigger.id, opts.forkFrom)
      // 工作台新对话预上传暂存附件：先按 trigger id 登记，首次启动前物化进 `<workspace>/uploads/`。
      if (opts.runner?.attachmentStageIds && opts.runner.attachmentStageIds.length > 0) {
        pendingWorkbenchAttachments.set(trigger.id, [...new Set(opts.runner.attachmentStageIds)])
      }
      // The project is keyed by trigger id for the same reason: the launch can happen before the ticket id is known.
      if (opts.projectId !== undefined) projects.setPending(trigger.id, opts.projectId, opts.projectMode ?? 'copy')
      // Collaboration is on unless switched off for this ticket; the launch reads the choice by trigger id.
      if (opts.collab === false) collabChoices.setOff(trigger.id)
      // A goal is keyed by trigger id too, so the first launch already tells the worker about it.
      if (opts.goal !== undefined) goals.setPending(trigger.id, opts.goal)
      if (effectiveRunnerId !== 'pi') {
        multiRunner.setSelection(trigger.id, {
          ...(resolvedRunner ?? { runnerId: effectiveRunnerId }),
          runnerId: effectiveRunnerId,
          ...(validatedModel.storedModel ? { model: validatedModel.storedModel } : {}),
          ...(effectiveThinkingLevel ? { thinkingLevel: effectiveThinkingLevel } : {}),
          ...(effectivePermissionMode ? { permissionMode: effectivePermissionMode } : {}),
          ...(validatedCustomDir ? { customDir: validatedCustomDir } : {}),
        })
      }
      const receive = engine.receive(trigger)
      if (receive === 'stored') {
        engine.evaluateDue()
        effects.kick()
      }
      // Wait for the decision (an analysis call may take up to its timeout), then answer with whatever exists by then.
      const deadline = Date.now() + (optionsStore.get().models.routing.assessor.timeoutSec + 5) * 1000
      let decisionId = repo.triggers.disposition(trigger.id)?.decisionId
      while (decisionId === undefined && Date.now() < deadline) {
        await sleep(100)
        engine.evaluateDue()
        decisionId = repo.triggers.disposition(trigger.id)?.decisionId
      }
      const decision = decisionId ? repo.decisions.get(decisionId) : undefined
      const ref = trigger.threads[0]!
      const result: AskResult = {
        triggerId: trigger.id,
        threadId: ref.id,
        threadKey: threadKey(ref),
        ...(decision?.ticketId ? { ticketId: decision.ticketId } : {}),
        ...(decision ? { decision: decision.kind } : {}),
      }
      if (result.ticketId === undefined) {
        pendingSecrets.delete(trigger.id)
        pendingForks.delete(trigger.id)
        pendingWorkbenchAttachments.delete(trigger.id)
      } else {
        materializePendingWorkbenchAttachments(result.ticketId, [trigger.id])
      }
      if (opts.projectId !== undefined) {
        if (result.ticketId !== undefined) projects.bindTicket(result.ticketId, opts.projectId, opts.projectMode)
        else projects.clearPendingTrigger(trigger.id)
      }
      if (result.ticketId !== undefined) {
        launchPrefs.bindTicket(trigger.id, result.ticketId)
        if (matchedSkillForRunner) {
          try { skills.recordTicketUse(result.ticketId, matchedSkillForRunner) } catch { /* best effort */ }
        }
        try {
          contracts.ensureDefault('ticket', result.ticketId, text, {
            ...(opts.projectId !== undefined ? { projectId: opts.projectId } : {}),
            ...(opts.goal?.criteria ? { criteria: opts.goal.criteria } : {}),
            ...(opts.goal?.maxUsd !== undefined ? { budgetUsd: opts.goal.maxUsd } : {}),
          })
        } catch { /* best effort */ }
      }
      return result
    }
    /** A person's message directed at a ticket (works across CLI, Feishu, Email, and WeChat origins). */
    const replyOnTicket = (ticketId: string, text: string): void => {
      engine.instruct(ticketId, text)
      goals.personReplied(ticketId)
      engine.evaluateDue()
      effects.kick()
    }
    const ticket = (id: string): TicketView | undefined => {
      const value = repo.tickets.get(id)
      if (!value) return undefined
      const report = latestReport(value)
      return {
        id: value.id,
        title: value.title,
        status: value.ended ? 'ended' : 'open',
        ...(value.ended ? { ended: value.ended } : {}),
        stage: ticketStage(value),
        ...(report ? { latestReport: report } : {}),
        ...(value.attention ? { attention: { question: value.attention.question } } : {}),
        canRetry: canRetry(value),
        ...(value.delivery ? { delivery: value.delivery } : {}),
        messages: outbox.messagesForTicket(value.id),
      }
    }
    const tickets = (): TicketSummary[] => repo.tickets.list().map(value => ({
      id: value.id,
      title: value.title,
      status: value.ended ? 'ended' : 'open',
      stage: ticketStage(value),
      updatedAt: value.updatedAt,
    }))

    const overview = (): Overview => {
      const open = repo.tickets.open()
      const needsPerson = open
        .filter(value => waitsForPerson(value) || !!value.attention || !!value.delivery)
        .map(value => ({
          id: value.id,
          title: value.title,
          stage: ticketStage(value),
          ...(value.attention ? { question: value.attention.question } : {}),
        }))
      return { needsPerson, open: open.length }
    }

    // --- Admin console ---------------------------------------------------------------------------------------------
    const startedAt = new Date()
    /** One tiny request to a provider's model. Never returns the key; errors are redacted by `callModel`. */
    const modelTest = async (providerId: string, modelId: string): Promise<{ ok: boolean; status?: number; latencyMs: number; message: string }> => {
      const found = findModel(optionsStore.get().models, { provider: providerId, model: modelId })
      if (!found) return { ok: false, latencyMs: 0, message: '找不到这个服务商或模型。' }
      const { provider, model } = found
      const target: ModelTarget = {
        api: provider.api,
        baseUrl: provider.baseUrl,
        apiKey: provider.apiKey,
        ...(provider.sessionHeader ? { sessionHeader: provider.sessionHeader } : {}),
      }
      const result = await callModel(target, { model: model.id, system: 'Reply with ok.', user: 'ok', maxTokens: 8 }, {
        timeoutMs: 15_000,
        sessionId: 'admin-probe',
      })
      if (result.ok) return { ok: true, status: result.status, latencyMs: result.latencyMs, message: '连接正常，模型可以调用。' }
      if (result.status !== undefined) {
        return { ok: false, status: result.status, latencyMs: result.latencyMs, message: `上游返回了 ${result.status}，请检查地址、密钥和模型名。` }
      }
      return { ok: false, latencyMs: result.latencyMs, message: `连不上上游或请求超时：${result.error ?? '未知错误'}` }
    }
    /** Lists a provider's models. A typed key wins; otherwise the saved provider's key (when `provider` names one). */
    const discoverModels = async (input: DiscoverInput): Promise<DiscoverResult> => {
      const saved = input.provider ? optionsStore.get().models.providers.find(p => p.id === input.provider) : undefined
      // The stored key goes only to the address and protocol it was saved for. An edited address needs the key typed
      // again, so a changed URL can never carry the saved key to another host.
      const sameTarget = (url: string): string => url.trim().replace(/\/+$/, '').toLowerCase()
      const savedKeyApplies = !!saved && saved.api === input.api && sameTarget(saved.baseUrl) === sameTarget(input.baseUrl)
      if (!input.apiKey && saved && !savedKeyApplies && saved.apiKey) {
        return { ok: false, message: '服务地址或协议改过了，请在密钥栏重新填写密钥后再获取。', models: [] }
      }
      const apiKey = input.apiKey ? input.apiKey : (savedKeyApplies ? saved!.apiKey : '')
      return discoverProviderModels({
        api: input.api,
        baseUrl: input.baseUrl,
        apiKey,
        ...(input.sessionHeader ? { sessionHeader: input.sessionHeader } : {}),
      }, { timeoutMs: 15_000 })
    }
    // Councils live on the same database as the tickets and the ledger. They call models directly (never through the
    // gateway) and their cost rows use an empty ticket id, exactly like the assessor's analysis calls.
    const councils = new CouncilService({
      db: repo.db,
      options: () => optionsStore.get(),
      dayUsd: () => ledger.dayTotals().usd,
      record: entry => {
        try {
          const price = priceOf(entry.provider, entry.model)
          const cost = entry.usage && price ? costOf(price, entry.usage) : 0
          ledger.record({
            at: new Date().toISOString(),
            ticketId: '',
            provider: entry.provider,
            model: entry.model,
            status: entry.status,
            promptHit: entry.usage?.prompt_cache_hit_tokens ?? 0,
            promptMiss: entry.usage?.prompt_cache_miss_tokens ?? 0,
            completion: entry.usage?.completion_tokens ?? 0,
            costUsd: cost,
            latencyMs: entry.latencyMs,
          })
          return cost
        } catch (error) {
          console.error(`superagentd: council ledger write failed: ${error instanceof Error ? error.message : String(error)}`)
          return 0
        }
      },
      event: input => {
        try {
          events.add(input)
        } catch { /* the speech is already stored; the log line is best effort */ }
        if (input.kind === 'council.done' || input.kind === 'council.failed') {
          const cid = typeof (input.data as { councilId?: unknown } | undefined)?.councilId === 'string'
            ? (input.data as { councilId: string }).councilId
            : ''
          const rec = cid ? councils.get(cid) : undefined
          if (rec) {
            void directorBridge?.notify({
              kind: 'council.ended',
              councilId: rec.id,
              topic: rec.topic,
              status: rec.status,
              ...(rec.brief ? { conclusion: rec.brief } : rec.error ? { conclusion: rec.error } : {}),
              ...(rec.ticketId ? { ticketId: rec.ticketId } : {}),
            }).catch(() => undefined)
          }
        }
      },
      requireProject: id => { projects.requireReady(id) },
      projectProfile: id => readProjectProfile(projectsRoot, id),
      // The decision topic always comes from the ticket itself: original task, latest report, current question.
      decisionTopic: ticketId => {
        const ticket = repo.tickets.get(ticketId)
        if (!ticket) return undefined
        const trigger = repo.triggers.get(ticket.origin.triggerId)
        const summary = latestReport(ticket)?.summary
        const question = ticket.attention?.question
        return [
          `工单：${ticket.title}`,
          trigger?.text ? `原始任务：${trigger.text}` : '',
          summary ? `最新报告摘要：${summary}` : '',
          question ? `当前问题：${question}` : '',
        ].filter(line => line !== '').join('\n\n')
      },
      // `adminHost` is declared below; this only runs after a council finishes, long after startup.
      startTicket: ({ brief, projectId }) => adminHost.createTicket(brief, undefined, undefined, projectId),
      onError: error => console.error(`superagentd: council failed: ${error instanceof Error ? error.message : String(error)}`),
    })
    cleanup.push(() => councils.close())
    councilsRef = councils

    // Security & Defense workbench: engagements, structured findings, built-in safe scans, and AI playbooks.
    const pentest = new PentestService({
      db: repo.db,
      projectsRoot,
      requireProject: id => { projects.requireReady(id) },
      startTicket: ({ text, model, projectId, secrets, projectMode }) =>
        adminHost.createTicket(text, model, secrets, projectId, undefined, undefined, projectMode),
      event: (kind, level, text, data) => {
        try { events.add({ kind, level, text, ...(data ? { data } : {}) }) } catch { /* best effort */ }
      },
    })

    const settingsHolder = {
      get: () => settings,
      set: (next: typeof settings) => { saveSettings(settingsPath, next); settings = next },
    }
    const adminHost = createRuntimeAdminHost({
      repo, engine, outbox, ledger, events, options: optionsStore, vault, previews, links, projects, activity,
      settings: settingsHolder,
      source: composite,
      testFeishu: () => feishu.test(),
      feishuStatus: () => feishuWs.status(),
      testEmail: () => email.test(),
      emailStatus: () => email.status(),
      restartEmail: () => { if (optionsStore.get().email.enabled) void email.restart(); else email.stop() },
      sendEmail: input => email.sendNew(input),
      testWechat: () => wechat.test(),
      wechatStatus: () => wechat.status(),
      sendWechat: input => wechat.sendNew(input),
      startWechatQr: input => wechat.startQrLogin(input),
      wechatQrStatus: () => wechat.qrStatus(),
      verifyWechatQr: code => wechat.submitQrVerifyCode(code),
      logoutWechatIlink: () => wechat.logoutIlink(),
      testQq: () => qq.test(),
      qqStatus: () => qq.status(),
      reconnectQq: () => qq.restart(),
      reconnectFeishu: async () => {
        const cfg = optionsStore.get().feishu
        if (cfg.enabled && cfg.mode === 'ws') await feishuWs.restart()
        else feishuWs.stop()
      },
      ask: (text, model, secrets, projectId, collab, goal, projectMode, runner, forkFrom) => ask(text, {
        ...(goal === undefined ? {} : { goal }),
        ...(model === undefined ? {} : { model }),
        ...(secrets === undefined ? {} : { secrets }),
        ...(projectId === undefined ? {} : { projectId }),
        ...(projectMode === undefined ? {} : { projectMode }),
        ...(collab === undefined ? {} : { collab }),
        ...(runner === undefined ? {} : {
          runner: {
            runnerId: runner.runnerId ?? 'pi',
            ...(runner.scriptId ? { scriptId: runner.scriptId } : {}),
            ...(runner.scriptParams ? { scriptParams: runner.scriptParams } : {}),
            ...(runner.model ? { model: runner.model } : {}),
            ...(runner.thinkingLevel ? { thinkingLevel: runner.thinkingLevel } : {}),
            ...(runner.permissionMode ? { permissionMode: runner.permissionMode } : {}),
            ...(runner.customDir ? { customDir: runner.customDir } : {}),
          },
        }),
        ...(runner?.thinkingLevel ? { thinkingLevel: runner.thinkingLevel } : {}),
        ...(runner?.permissionMode ? { permissionMode: runner.permissionMode } : {}),
        ...(runner?.customDir ? { customDir: runner.customDir } : {}),
        ...(forkFrom === undefined ? {} : { forkFrom }),
      }),
      reply: replyOnTicket,
      goalReplied: ticketId => { goals.personReplied(ticketId) },
      slots: () => {
        const base = executor.slots()
        return { used: base.used + (multiRunner?.runningCount() ?? 0), max: base.max }
      },
      startedAt,
      version: VERSION,
      stateDir,
      workspaceRoot,
      piConfigRoot: join(stateDir, 'pi-config'),
      backupDir,
      configPath: process.env.SA_CONFIG_PATH ?? '',
      gatewayUrl,
      mcpUrl,
      modelTest,
      discoverModels,
      ticketModel: ticket => {
        const info = resolveTicketModel(ticket)
        return { ...info, ref: info.rawRef ?? formatRef(info.ref) }
      },
      getTicketPrefs: ticket => {
        const eff = launchPrefs.getEffective(ticket.id, ticket.origin.triggerId)
        const meta = multiRunner?.getRunnerMeta(ticket.id)
        const runnerId = meta?.runnerId ?? eff.runnerId
        const thinkingLevel = meta?.thinkingLevel ?? eff.thinkingLevel
        const permissionMode = meta?.permissionMode ?? eff.permissionMode
        const customDir = meta?.customDir ?? eff.customDir
        const cwd = meta?.cwd ?? piCwd(ticket.id) ?? customDir
        const model = meta?.model ?? eff.model
        return {
          runnerId,
          ...(model ? { model } : {}),
          ...(thinkingLevel ? { thinkingLevel } : {}),
          ...(permissionMode ? { permissionMode } : {}),
          ...(customDir ? { customDir } : {}),
          ...(cwd ? { cwd } : {}),
          ...(meta?.externalSessionId ? { externalSessionId: meta.externalSessionId } : {}),
        }
      },
      // A person's model switch is stored on the ticket's origin trigger, which every later launch reads.
      chooseModel: (ticket, refText) => {
        const meta = multiRunner?.getRunnerMeta(ticket.id)
        const eff = launchPrefs.getEffective(ticket.id, ticket.origin.triggerId)
        const activeRunnerId = meta?.runnerId ?? eff.runnerId
        const validated = validateAndNormalizeModel(activeRunnerId, refText)
        if (activeRunnerId === 'pi') {
          if (!validated.personRef) throw new InvalidModelError()
          choices.set(ticket.origin.triggerId, { ...validated.personRef, source: 'person', reason: '在任务里换了模型' })
          launchPrefs.updateByTicketId(ticket.id, { runnerId: 'pi', model: validated.storedModel ?? refText }, ticket.origin.triggerId)
          return
        }
        const nextModel = validated.storedModel ?? refText.trim()
        multiRunner.updateSelectionConfig(ticket.id, { model: nextModel })
        launchPrefs.updateByTicketId(ticket.id, { runnerId: activeRunnerId, model: nextModel }, ticket.origin.triggerId)
      },
      chooseThinkingLevel: (ticket, level) => {
        const meta = multiRunner?.getRunnerMeta(ticket.id)
        const eff = launchPrefs.getEffective(ticket.id, ticket.origin.triggerId)
        const activeRunnerId = meta?.runnerId ?? eff.runnerId
        launchPrefs.updateByTicketId(ticket.id, { runnerId: activeRunnerId, thinkingLevel: level }, ticket.origin.triggerId)
        if (activeRunnerId !== 'pi') {
          multiRunner.updateSelectionConfig(ticket.id, { thinkingLevel: level })
        }
      },
      choosePermissionMode: (ticket, mode) => {
        const meta = multiRunner?.getRunnerMeta(ticket.id)
        const eff = launchPrefs.getEffective(ticket.id, ticket.origin.triggerId)
        const activeRunnerId = meta?.runnerId ?? eff.runnerId
        launchPrefs.updateByTicketId(ticket.id, { runnerId: activeRunnerId, permissionMode: mode }, ticket.origin.triggerId)
        if (activeRunnerId !== 'pi') {
          multiRunner.updateSelectionConfig(ticket.id, { permissionMode: mode })
        }
      },
      onTicketDeleted: (ticketId, triggerId) => {
        launchPrefs.deleteByTicketId(ticketId, triggerId)
        try {
          repo.db.prepare('DELETE FROM ticket_runners WHERE ticket_id = ? OR trigger_id = ?').run(ticketId, triggerId)
        } catch { /* best effort */ }
      },
      scanTicketPreview: async (ticketId, opts) => {
        const ticketRow = repo.tickets.get(ticketId)
        if (!ticketRow) throw new AdminError('not_found', '找不到这张任务票。', 404)
        let registered = false
        if (opts?.port !== undefined) {
          let ports = previews.allocated(ticketId)
          if (!ports.includes(opts.port)) {
            ports = await previews.allocate(ticketId)
          }
          if (ports.includes(opts.port)) {
            const res = publishLivePreview(ticketId, opts.port, opts.title ?? 'Web 应用预览')
            registered = res.ok
          }
        } else if (opts?.dir !== undefined) {
          const safeDir = resolveSafePreviewStaticDir(ticketId, opts.dir)
          if (!safeDir) {
            throw new AdminError('invalid', '指定的静态预览目录不存在或超出允许的任务工作目录。', 400)
          }
          const found = await discoverWebPreview({ workspaceDir: join(workspaceRoot, ticketId), cwd: safeDir })
          const res = publishStaticPreview(ticketId, {
            staticDir: found?.kind === 'static' ? found.staticDir : safeDir,
            ...(found?.kind === 'static' ? { entryFile: found.entryFile } : {}),
            title: opts.title ?? (found?.kind === 'static' ? found.title : '网页预览'),
          })
          registered = res.ok
        } else {
          const { ws, defaultCwd } = resolveTicketAllowedRoots(ticketId)
          const ports = previews.allocated(ticketId)
          const found = await discoverWebPreview({
            workspaceDir: ws,
            cwd: defaultCwd,
            allocatedPorts: ports,
          })
          if (found?.kind === 'port') {
            const res = publishLivePreview(ticketId, found.port, opts?.title ?? found.title)
            registered = res.ok
          } else if (found?.kind === 'static') {
            const res = publishStaticPreview(ticketId, {
              staticDir: found.staticDir,
              entryFile: found.entryFile,
              title: opts?.title ?? found.title,
            })
            registered = res.ok
          }
        }
        return { ok: true as const, registered, previews: previews.list(ticketId) }
      },
    })
    adminHostRef = adminHost
    {
      const initialAllowed = [...optionsStore.get().wechat.allowedUsers]
      const boundUser = wechat.status().ilink?.userId
      if (boundUser && !initialAllowed.includes(boundUser)) initialAllowed.push(boundUser)
      if (initialAllowed.length > 0) adminHost.setWechatAllowedUsers?.(initialAllowed)
    }
    // SA助手（Director）：接管微信/飞书/控制台多轮对话，掌管宿主机运维与控制台全部能力
    const directorStore = new DirectorStore(repo.db)
    const hostOps = new HostOpsService({
      stateDir,
      workspaceRoot,
      projectsRoot,
      getProxy: () => optionsStore.get().proxy,
      ...(sentinel ? { sentinel } : {}),
    })
    const readGithubToken = (): string | undefined => {
      if (!vault.has('GITHUB_TOKEN')) return undefined
      try { return vault.reveal('GITHUB_TOKEN') } catch { return undefined }
    }
    const readSshKey = (connectionName: string): string | undefined => {
      const secret = keySecretName(connectionName)
      if (!vault.has(secret)) return undefined
      try { return vault.reveal(secret) } catch { return undefined }
    }
    director = new DirectorService({
      host: adminHost,
      options: optionsStore,
      ledger,
      events,
      store: directorStore,
      redact: text => vault.redactSecrets(text),
      activity,
      projects,
      githubToken: readGithubToken,
      readSshKey,
      councils,
      goals,
      contracts,
      pentest,
      piVersions,
      aiTools,
      devEnv,
      hostOps,
      webSearch,
      plugins,
      memories,
      ...(policyRules ? { policyRules } : {}),
      runners,
      multiRunner,
      health: modelHealth,
      externalMcp,
      // executor/budget/feishu/email/wechat 的热重载均已由 optionsStore.onChange 监听器自动联动，
      // 仅当未触发 options 变更（例如只改了外置策略）时避免重复重启通道连接。
      onSettingsChanged: async (section, changed) => {
        if (changed && changed.length > 0) return
        if (section === 'wechat') syncWechat()
        if (section === 'qq') syncQq()
      },
      sendWechat: input => wechat.sendNew(input),
      sendWechatTyping: (to, status) => wechat.sendTyping(to, status),
      sendFeishu: input => feishu.sendMarkdown({ openId: input.to, text: input.text, ...(input.replyTo ? { replyTo: input.replyTo } : {}) }),
      sendFeishuCard: input => feishu.sendCard({ openId: input.to, ...(input.replyTo ? { replyTo: input.replyTo } : {}), card: input.card, ...(input.fallbackText ? { fallbackText: input.fallbackText } : {}) }),
      updateFeishuCard: (messageId, card) => feishu.updateCard(messageId, card),
      feishuAllowCheck: openId => Boolean(allowedSender(settings, { source: FEISHU_SOURCE, id: openId })),
      sendQq: input => qq.send(input),
      qqAllowCheck: openId => {
        const list = optionsStore.get().qq.allowedUsers
        return list.length === 0 || list.includes(openId)
      },
      decideSecretRequest: async (requestId, decision) => {
        try {
          adminHost.decideSecretRequest(requestId, decision === 'approve' ? 'grant' : 'deny')
          return { ok: true, message: decision === 'approve' ? '已批准该工单使用密钥，任务会自动继续推进。' : '已拒绝该密钥申请。' }
        } catch (err) {
          return { ok: false, message: vault.redactSecrets(err instanceof Error ? err.message : String(err)) }
        }
      },
      approveMissionNode: async (missionId, nodeKey, opts) => {
        try {
          await missions.approveNode(missionId, nodeKey, opts)
          return { ok: true, message: `已批准 DAG 节点「${nodeKey}」（v${opts.planVersion}），后续节点已自动启动。` }
        } catch (err) {
          return { ok: false, message: vault.redactSecrets(err instanceof Error ? err.message : String(err)) }
        }
      },
      cancelMission: async missionId => {
        try {
          missions.cancelMission(missionId)
          return { ok: true, message: `已取消 DAG 任务计划 ${missionId}。` }
        } catch (err) {
          return { ok: false, message: vault.redactSecrets(err instanceof Error ? err.message : String(err)) }
        }
      },
      directWechatFallback: ({ from, chatId, messageId, text }) => {
        const cfg = optionsStore.get().wechat
        const threadId = `${cfg.mode}:${chatId}`
        wechatDirectIntake({
          id: key('trigger', WECHAT_SOURCE, messageId),
          source: WECHAT_SOURCE,
          threads: [{ source: WECHAT_SOURCE, id: threadId }],
          actor: { source: WECHAT_SOURCE, id: from },
          human: true,
          addressed: 'direct',
          at: new Date().toISOString(),
          text,
          channel: {
            source: WECHAT_SOURCE,
            thread: threadId,
            address: { from, chatId, messageId },
          },
          meta: { direct: true, mode: cfg.mode, shortcut: 'direct' },
        })
      },
      onError: error => console.error(`superagentd: director failed: ${error instanceof Error ? error.message : String(error)}`),
    })
    cleanup.push(() => director?.close())
    directorBridge = new DirectorBridge({
      director,
      options: optionsStore,
      host: adminHost,
      events,
      sendWechat: input => wechat.sendNew(input),
      sendFeishu: input => feishu.sendMarkdown({ openId: input.to, text: input.text }),
      sendFeishuCard: input => feishu.sendCard({ openId: input.to, card: input.card, ...(input.fallbackText ? { fallbackText: input.fallbackText } : {}) }),
      feishuRecipients: () => (settings.policy.sources[FEISHU_SOURCE]?.allowed ?? []).map(entry => entry.id),
      sendQq: input => qq.send(input),
      qqRecipients: () => optionsStore.get().qq.allowedUsers,
      onError: error => console.error(`superagentd: director bridge failed: ${error instanceof Error ? error.message : String(error)}`),
    })
    const directorWatchdog = new DirectorWatchdog({
      bridge: directorBridge,
      host: adminHost,
      effects,
      options: optionsStore,
      events,
      activity,
      plugins,
      hostOps,
      sweepDirector: () => director?.sweepStaleTurns() ?? 0,
      onError: error => console.error(`superagentd: director watchdog failed: ${error instanceof Error ? error.message : String(error)}`),
    })
    directorWatchdog.start()
    cleanup.push(() => directorWatchdog.stop())
    syncWechat()
    syncQq()
    const webhooks = new WebhookService({
      options: optionsStore,
      events,
      getAdminHost: () => adminHost,
      getProjects: () => projects,
      getDirector: () => director,
      githubToken: readGithubToken,
      redact: text => vault.redactSecrets(text),
    })
    const offWebhookEvents = events.onAdd(ev => {
      if (ev.kind.startsWith('webhook.')) return
      if (optionsStore.get().webhooks.outbound.length === 0) return
      const payloadData: Record<string, unknown> = {
        at: ev.at,
        ...(ev.level ? { level: ev.level } : {}),
        ...(ev.ticketId ? { ticketId: ev.ticketId } : {}),
        ...(ev.data && typeof ev.data === 'object' && !Array.isArray(ev.data) ? (ev.data as Record<string, unknown>) : ev.data !== undefined ? { value: ev.data } : {}),
      }
      webhooks.dispatchEvent(ev.kind, `[SuperAgent] ${ev.kind}`, ev.text, payloadData)
    })
    cleanup.push(() => offWebhookEvents())
    const adminApi = createAdminApi({
      host: adminHost,
      auth,
      options: optionsStore,
      ledger,
      events,
      cliToken,
      projects,
      councils,
      activity,
      runners,
      multiRunner,
      piLauncherMode,
      piVersions,
      aiTools,
      goals,
      contracts,
      createTicketPr,
      githubToken: readGithubToken,
      devEnv,
      pentest,
      director,
      plugins,
      customPlugins,
      presets,
      skills,
      apiKeys,
      modelHealth,
      externalMcp,
      webhooks,
      toolSync,
      proxyProbe,
      redact: text => vault.redactSecrets(text),
      defaultTerminalCwd: process.cwd(),
    })
    const adminServer = createConsoleServer({
      api: adminApi,
      auth,
      plugins,
      previews,
      optionsStore,
      workspaceRoot,
      resolvePreviewStaticRoot: (ticketId: string, reg?: PreviewRegistration) => {
        if (reg?.staticDir) {
          const safeDir = resolveSafePreviewStaticDir(ticketId, reg.staticDir)
          if (safeDir) {
            return { dir: safeDir, ...(reg.entryFile ? { entryFile: reg.entryFile } : {}) }
          }
        }
        return join(workspaceRoot, ticketId, 'output')
      },
      feishu,
      wechat,
      qq,
      webhooks,
      host: config.adminHost,
      port: config.adminPort,
    })
    cleanup.push(() => adminServer.close())
    const adminPort = (await adminServer.listen()).port
    protectedPorts.push(adminPort)
    const adminUrl = `http://127.0.0.1:${adminPort}`
    await plugins.startAll()
    cleanup.push(() => plugins.stopAll())

    // Workers share the host network namespace, so the control port requires the CLI token, which they never see.
    const control = createControlServer({
      ask,
      ticket,
      tickets,
      stop: (id, reason) => { engine.stopTicket(id, reason) },
      retry: id => { engine.retryTicket(id) },
      reply: replyOnTicket,
      delete: (id, options) => ({ freedBytes: adminHost.deleteTicket(id, options).freedBytes }),
      overview,
    }, { token: cliToken })
    cleanup.push(() => control.close())
    const controlPort = (await control.listen()).port
    protectedPorts.push(controlPort)
    const controlUrl = `http://127.0.0.1:${controlPort}`
    const controlFile = join(stateDir, CONTROL_FILE)
    writeFileSync(controlFile, `${JSON.stringify({
      pid: process.pid, port: controlPort, url: controlUrl, adminUrl, stateDir, startedAt: startedAt.toISOString(),
    }, null, 2)}\n`)
    cleanup.push(() => rmSync(controlFile, { force: true }))

    let stopping: Promise<void> | undefined
    const stop = (reason = ''): Promise<void> => stopping ??= (async () => {
      // The log has to explain a gap after the fact, so the last row says why the process went away.
      try {
        events.add({ kind: 'system.stop', level: 'info', text: reason ? `服务已停止（${reason}）` : '服务已停止' })
      } catch (error) {
        console.error(`superagentd: event log failed: ${error instanceof Error ? error.message : String(error)}`)
      }
      // Reverse startup order: stop accepting asks and stop the loops first, then the workers, the durable queue, the
      // database, and finally the lock.
      for (const close of [...cleanup].reverse()) {
        try {
          await close()
        } catch (error) {
          console.error(`superagentd: shutdown step failed: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      tokens.clear()
      releaseLock()
    })()

    return {
      config,
      stateDir,
      engine,
      repo,
      effects,
      executor,
      outbox,
      source,
      gateway,
      mcp,
      control,
      gatewayUrl,
      mcpUrl,
      controlUrl,
      adminUrl,
      director,
      plugins,
      memories,
      skills,
      contracts,
      scheduler,
      goals,
      runners,
      missions,
      remoteNodes,
      ask,
      feishuIntake,
      ticket,
      tickets,
      stop,
    }
  } catch (error) {
    for (const close of [...cleanup].reverse()) {
      try { await close() } catch { /* best effort */ }
    }
    releaseLock()
    throw error
  }
}
