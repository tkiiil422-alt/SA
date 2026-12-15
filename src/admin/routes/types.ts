/**
 * Admin 模块化路由处理器共享上下文契约。
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AdminAuth } from '../auth.ts'
import type { AdminHost, AdminSettingsChange, SettingsSection } from '../host.ts'
import type { OptionsStore } from '../options.ts'
import type { EventLog } from '../../ledger/events.ts'
import type { Ledger } from '../../ledger/ledger.ts'
import type { ProjectService } from '../../projects/service.ts'
import type { CouncilService } from '../../council/service.ts'
import type { ActivityLog } from '../../executor/activity.ts'
import type { PiVersionService } from '../../executor/pi-versions.ts'
import type { PiLauncherMode } from '../../shared/api-types.ts'
import type { AiToolVersionService } from '../../executor/ai-tool-versions.ts'
import type { DevEnvService } from '../../executor/dev-env.ts'
import type { GoalService } from '../../goal/service.ts'
import type { ContractStore } from '../../contracts/store.ts'
import type { PentestService } from '../../pentest/service.ts'
import type { DirectorService } from '../../director/service.ts'
import type { PluginRegistry } from '../../plugins/registry.ts'
import type { CustomPluginManager } from '../../plugins/custom-loader.ts'
import type { AgentPresetStore } from '../../plugins/presets.ts'
import type { SkillStore } from '../../skills/store.ts'
import type { ApiKeyStore } from '../api-keys.ts'
import type { WebhookService } from '../webhooks.ts'
import type { ModelHealthTracker } from '../../gateway/health.ts'
import type { ExternalMcpManager } from '../../mcp/external.ts'
import type { RunnerRegistry } from '../../executor/runner.ts'
import type { MultiRunnerExecutor } from '../../executor/runner-executor.ts'
import type { ToolSyncService } from '../../tools/sync-service.ts'
import type { ProxyProbeService } from '../../tools/proxy-probe.ts'

export interface AdminRouteDeps {
  host: AdminHost
  auth: AdminAuth
  store: OptionsStore
  ledger: Ledger
  events: EventLog
  projects?: ProjectService
  councils?: CouncilService
  activity?: Pick<ActivityLog, 'list'> & Partial<Pick<ActivityLog, 'subscribe' | 'getTerminal' | 'note'>>
  runners?: RunnerRegistry
  multiRunner?: MultiRunnerExecutor
  piLauncherMode?: PiLauncherMode
  piVersions?: PiVersionService
  aiTools?: AiToolVersionService
  devEnv?: DevEnvService
  goals?: Pick<GoalService, 'view' | 'set' | 'cancel' | 'brief' | 'buildReceipt' | 'recordEvidence' | 'listEvidences'>
    & Partial<Pick<GoalService, 'currentEvidence' | 'evidenceAttempt' | 'acceptManually' | 'verifyByAi'>>
  contracts?: ContractStore
  createTicketPr?: (ticketId: string, input: { repo: string; head: string; base?: string; title: string; body: string }) => Promise<{ ok: true; url: string; number: number } | { ok: false; message: string }>
  githubToken?: () => string | undefined
  pentest?: PentestService
  director?: DirectorService
  plugins?: PluginRegistry
  customPlugins?: CustomPluginManager
  presets?: AgentPresetStore
  skills?: SkillStore
  apiKeys?: ApiKeyStore
  modelHealth?: ModelHealthTracker
  externalMcp?: ExternalMcpManager
  webhooks?: WebhookService
  toolSync?: ToolSyncService
  proxyProbe?: ProxyProbeService
  redact?: (text: string) => string
  defaultTerminalCwd?: string
  recordSettings: (section: SettingsSection, changed: string[], text: string) => void
  notify: (change: AdminSettingsChange) => void
  finishSettings: (res: ServerResponse, section: SettingsSection, changed: string[], extra?: Record<string, unknown>) => void
  noteFor: (section: SettingsSection, changed: string[], paused?: boolean) => string
  handleFiles: (res: ServerResponse, id: string, requested: string, raw?: boolean, download?: boolean) => void
}

export interface AdminRouteRequest {
  req: IncomingMessage
  res: ServerResponse
  url: URL
  method: string
  route: string
}

export type AdminRouteHandler = (deps: AdminRouteDeps, r: AdminRouteRequest) => Promise<boolean>
