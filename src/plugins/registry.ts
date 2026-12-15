/**
 * 子系统插件注册中心（PluginRegistry）。
 *
 * 负责统一管理所有子系统插件的注册、路由分发、Director/Worker 能力聚合、
 * 领域事件隔离派发与有序启停生命周期。
 */
import type { DatabaseSync } from 'node:sqlite'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { DomainEvent } from '../core/index.ts'
import { PROGRAM_DIAGNOSTICS } from '../shared/program-diagnostics.ts'
import type {
  DirectorHighRiskPluginAction,
  DirectorPluginContext,
  DirectorPromptInjectionContext,
  PluginDescriptor,
  PluginRouteContext,
  PluginUpgradeContext,
  SubsystemPlugin,
  WorkerPluginContext,
  WorkerPromptInjectionContext,
} from './types.ts'

export const TOTAL_PLUGIN_SECTIONS_MAX_CHARS = 5_500

const TIER1_CONTROL_PLUGINS = new Set(['missions', 'contracts', 'scheduler', 'remote-nodes'])
const TIER1_MEMORY_PLUGIN = 'memory-skills'

export interface DirectorPromptSectionStats {
  totalPluginChars: number
  budgetChars: number
  perPluginChars: Record<string, number>
  truncatedPlugins: string[]
  omittedPlugins: string[]
}

function truncateToBudget(text: string, maxChars: number, note: string): string {
  if (maxChars <= 0) return ''
  if (text.length <= maxChars) return text
  const marker = note ? `\n${note}` : '…'
  if (maxChars <= marker.length + 12) {
    return text.slice(0, maxChars)
  }
  const limit = maxChars - marker.length
  const slice = text.slice(0, limit)
  const lastNewline = slice.lastIndexOf('\n')
  const cleanCut = lastNewline >= Math.floor(limit * 0.5) ? slice.slice(0, lastNewline) : slice
  return `${cleanCut.trimEnd()}${marker}`.slice(0, maxChars)
}

export interface PluginRegistryOptions {
  /** 可选 SQLite 数据库，用于持久化各插件的启用/停用覆盖状态。 */
  db?: DatabaseSync
  /** 插件钩子异常回调；默认输出到 stderr，绝不向上抛出拖垮核心流程。 */
  onError?: (pluginId: string, phase: string, error: unknown) => void
}

export class PluginRegistry {
  private readonly plugins: SubsystemPlugin[] = []
  private readonly byId = new Map<string, SubsystemPlugin>()
  private readonly overrides = new Map<string, boolean>()
  private readonly db: DatabaseSync | undefined
  private readonly onError: (pluginId: string, phase: string, error: unknown) => void
  private started = false
  private lastPromptStats: DirectorPromptSectionStats | undefined
  private boardCache: { at: number; data: Record<string, Record<string, unknown>> } | undefined

  constructor(options: PluginRegistryOptions = {}) {
    this.db = options.db
    this.onError = options.onError ?? ((id, phase, error) => {
      console.error(`superagentd: plugin "${id}" ${phase} failed: ${error instanceof Error ? error.message : String(error)}`)
    })
    if (this.db) {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS plugin_states (
          plugin_id TEXT PRIMARY KEY,
          enabled INTEGER NOT NULL,
          updated_at TEXT NOT NULL
        );
      `)
      const rows = this.db.prepare('SELECT plugin_id, enabled FROM plugin_states').all() as unknown as { plugin_id: string; enabled: number }[]
      for (const r of rows) this.overrides.set(r.plugin_id, r.enabled === 1)
    }
  }

  /** 注册插件；重复 ID 会抛出明确错误，避免静默覆盖。 */
  register(plugin: SubsystemPlugin): this {
    if (this.byId.has(plugin.id)) {
      throw new Error(`插件 "${plugin.id}" 已注册，禁止重复注册`)
    }
    this.plugins.push(plugin)
    this.byId.set(plugin.id, plugin)
    return this
  }

  /** 按 ID 查找插件。 */
  get(id: string): SubsystemPlugin | undefined {
    return this.byId.get(id)
  }

  /** 检查某个插件当前是否处于启用状态（运行态显式停用覆盖优先）。 */
  isEnabled(plugin: SubsystemPlugin): boolean {
    const ov = this.overrides.get(plugin.id)
    if (ov === false) return false
    try {
      const base = plugin.enabled ? plugin.enabled() : true
      return ov === true ? true : base
    } catch (error) {
      this.onError(plugin.id, 'enabled()', error)
      return false
    }
  }

  /**
   * 动态启用或停用插件：
   * - 停用时立即停止其后台任务（`stop()`），并且其 HTTP 路由、Director/Worker 工具、导航摘要与领域事件同步退出；
   * - 重新启用且注册表处于运行中时，自动恢复启动其后台任务（`start()`）。
   */
  async setEnabled(id: string, enabled: boolean): Promise<PluginDescriptor | undefined> {
    const plugin = this.byId.get(id)
    if (!plugin) return undefined
    const prev = this.isEnabled(plugin)
    this.overrides.set(id, enabled)
    this.boardCache = undefined
    if (this.db) {
      this.db.prepare(`
        INSERT INTO plugin_states (plugin_id, enabled, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(plugin_id) DO UPDATE SET enabled = excluded.enabled, updated_at = excluded.updated_at
      `).run(id, enabled ? 1 : 0, new Date().toISOString())
    }
    if (prev && !enabled && plugin.stop) {
      try { await plugin.stop() } catch (error) { this.onError(id, 'stop', error) }
    } else if (!prev && enabled && this.started && plugin.start) {
      try { await plugin.start() } catch (error) { this.onError(id, 'start', error) }
    }
    return this.list().find(p => p.id === id)
  }

  /** 热卸载插件（用于用户自定义插件更新或删除，停用其后台生命周期钩子）。 */
  async unregister(id: string): Promise<boolean> {
    const plugin = this.byId.get(id)
    if (!plugin) return false
    if (this.started && plugin.stop) {
      try { await plugin.stop() } catch (error) { this.onError(id, 'stop', error) }
    }
    this.byId.delete(id)
    const idx = this.plugins.indexOf(plugin)
    if (idx !== -1) this.plugins.splice(idx, 1)
    this.boardCache = undefined
    return true
  }

  /** 清除插件态势快照缓存（收到领域/审计事件时调用以确保 150ms 内同步）。 */
  invalidateBoardSnapshots(): void {
    this.boardCache = undefined
  }

  /** 按插件 ID 同步收集已启用插件的轻量看板态势摘要（带异常隔离与短 TTL 缓存）。 */
  collectBoardSnapshots(ttlMs = 1_500): Record<string, Record<string, unknown>> {
    const nowMs = Date.now()
    if (this.boardCache && nowMs - this.boardCache.at < ttlMs) {
      return this.boardCache.data
    }
    const out: Record<string, Record<string, unknown>> = {}
    for (const plugin of this.plugins) {
      if (!plugin.boardSnapshot || !this.isEnabled(plugin)) continue
      try {
        const snap = plugin.boardSnapshot()
        if (snap && typeof snap === 'object' && !Array.isArray(snap)) {
          out[plugin.id] = snap
        }
      } catch (error) {
        this.onError(plugin.id, 'boardSnapshot', error)
      }
    }
    this.boardCache = { at: nowMs, data: out }
    return out
  }

  /** 返回所有已注册插件的运行态摘要清单（供 `/api/plugins` 与 Director 自省使用）。 */
  list(): PluginDescriptor[] {
    return this.plugins.map(plugin => ({
      id: plugin.id,
      name: plugin.name,
      description: plugin.description,
      version: plugin.version,
      enabled: this.isEnabled(plugin),
      ...(plugin.category ? { category: plugin.category } : {}),
      ...(plugin.source ? { source: plugin.source } : {}),
      ...(plugin.routesPrefix ? { routesPrefix: plugin.routesPrefix } : {}),
      directorActions: [
        ...Object.keys(plugin.directorQueries ?? {}),
        ...Object.keys(plugin.directorActions ?? {}),
        ...Object.keys(plugin.directorHighRiskActions ?? {}),
      ],
      workerTools: plugin.registerWorkerMcpTools ? ['mcp'] : [],
    }))
  }

  /** 遍历已启用插件处理 HTTP `/api/*` 请求；命中即止。 */
  async handleRoute(ctx: PluginRouteContext): Promise<boolean> {
    for (const plugin of this.plugins) {
      if (!plugin.handleRoute || !this.isEnabled(plugin)) continue
      const handled = await plugin.handleRoute(ctx)
      if (handled) return true
    }
    return false
  }

  /** 遍历已启用插件处理 `/api/*` WebSocket 升级请求；命中即止。 */
  async handleUpgrade(ctx: PluginUpgradeContext): Promise<boolean> {
    for (const plugin of this.plugins) {
      if (!plugin.handleUpgrade || !this.isEnabled(plugin)) continue
      if (plugin.routesPrefix && !ctx.route.startsWith(plugin.routesPrefix)) continue
      const handled = await plugin.handleUpgrade(ctx)
      if (handled) return true
    }
    return false
  }

  /** 查找并执行 Director 只读查询扩展动作；未命中返回 `{ matched: false }`。 */
  async dispatchDirectorQuery(
    action: string,
    args: Record<string, unknown>,
    ctx: DirectorPluginContext,
  ): Promise<{ matched: true; result: unknown } | { matched: false }> {
    for (const plugin of this.plugins) {
      if (!this.isEnabled(plugin)) continue
      const handler = plugin.directorQueries?.[action]
      if (handler) {
        return { matched: true, result: await handler(args, ctx) }
      }
    }
    return { matched: false }
  }

  /** 查找并执行 Director 普通子系统扩展动作；未命中返回 `{ matched: false }`。 */
  async dispatchDirectorAction(
    action: string,
    args: Record<string, unknown>,
    ctx: DirectorPluginContext,
  ): Promise<{ matched: true; result: unknown } | { matched: false }> {
    for (const plugin of this.plugins) {
      if (!this.isEnabled(plugin)) continue
      const handler = plugin.directorActions?.[action]
      if (handler) {
        return { matched: true, result: await handler(args, ctx) }
      }
    }
    return { matched: false }
  }

  /** 查找 Director 高危确认扩展动作。 */
  findDirectorHighRisk(action: string): { pluginId: string; handler: DirectorHighRiskPluginAction } | undefined {
    for (const plugin of this.plugins) {
      if (!this.isEnabled(plugin)) continue
      const handler = plugin.directorHighRiskActions?.[action]
      if (handler) return { pluginId: plugin.id, handler }
    }
    return undefined
  }

  /** 读取最近一次 `collectDirectorPromptSections*` 的字符预算与裁剪统计。 */
  getLastPromptStats(): DirectorPromptSectionStats | undefined {
    return this.lastPromptStats
      ? {
          ...this.lastPromptStats,
          perPluginChars: { ...this.lastPromptStats.perPluginChars },
          truncatedPlugins: [...this.lastPromptStats.truncatedPlugins],
          omittedPlugins: [...this.lastPromptStats.omittedPlugins],
        }
      : undefined
  }

  /**
   * 按优先级分层配额收集 Director 插件提示词片段，严格约束总字符 <= `TOTAL_PLUGIN_SECTIONS_MAX_CHARS` (5_500)：
   * - 第一梯队核心控制面（`missions`、`contracts`、`scheduler`、`remote-nodes`）与 `memory-skills` 优先保底配额；
   * - 第二梯队（`suites`、`evolution`、`engineering-factory`、`customPlugins` 等）仅分配剩余配额，超额裁剪并记录统计。
   */
  collectDirectorPromptSectionsWithStats(
    ctx: DirectorPromptInjectionContext,
    maxTotalChars = TOTAL_PLUGIN_SECTIONS_MAX_CHARS,
    plannedMemory?: readonly string[],
  ): { sections: string[]; stats: DirectorPromptSectionStats; acceptedMemory?: string[] } {
    const budget = Math.max(400, Math.floor(maxTotalChars))
    const rawEntries: { index: number; id: string; text: string }[] = []

    this.plugins.forEach((plugin, index) => {
      if (!plugin.directorPromptSection || !this.isEnabled(plugin)) return
      // Director has already resolved memory against its session and scope. Never run it twice.
      if (plannedMemory && plugin.id === TIER1_MEMORY_PLUGIN) return
      // 独立问候轮次仅放行 memory-skills（及显式激活常驻 Bot 时的 chief-team 人设），跳过无关业务与编排插件
      const keepBotPersonaOnGreeting = plugin.id === 'chief-team'
        && (Boolean(ctx.botHandle) || Boolean(ctx.userMessage && ctx.userMessage.includes('@')))
      if (ctx.intentKind === 'greeting' && plugin.id !== TIER1_MEMORY_PLUGIN && !keepBotPersonaOnGreeting) return
      try {
        const text = plugin.directorPromptSection(ctx)?.trim()
        if (text) rawEntries.push({ index, id: plugin.id, text })
      } catch (error) {
        this.onError(plugin.id, 'directorPromptSection', error)
      }
    })

    const controlEntries = rawEntries.filter(e => TIER1_CONTROL_PLUGINS.has(e.id))
    const memoryEntry = rawEntries.find(e => e.id === TIER1_MEMORY_PLUGIN)
    const tier2Entries = rawEntries.filter(e => !TIER1_CONTROL_PLUGINS.has(e.id) && e.id !== TIER1_MEMORY_PLUGIN)

    const selected: { index: number; id: string; text: string }[] = []
    const perPluginChars: Record<string, number> = {}
    const truncatedPlugins: string[] = []
    const omittedPlugins: string[] = []
    let usedChars = 0

    const pushSelected = (entry: { index: number; id: string; text: string }, text: string): void => {
      if (!text) return
      const sep = selected.length > 0 ? 2 : 0
      selected.push({ index: entry.index, id: entry.id, text })
      perPluginChars[entry.id] = text.length
      usedChars += sep + text.length
    }

    // 1. 第一梯队核心控制面保底配额（missions / contracts / scheduler / remote-nodes）
    const controlPoolCap = Math.min(2_600, Math.floor(budget * 0.52))
    const controlSepReserve = Math.max(0, controlEntries.length - 1) * 2
    const totalControlRaw = controlEntries.reduce((sum, e) => sum + e.text.length, 0) + controlSepReserve
    if (totalControlRaw <= controlPoolCap) {
      for (const entry of controlEntries) {
        pushSelected(entry, entry.text)
      }
    } else if (controlEntries.length > 0) {
      // 优先保障 missions，其次按均分基线保底避免互相挤出
      const prioritySort = [...controlEntries].sort((a, b) => (a.id === 'missions' ? -1 : b.id === 'missions' ? 1 : a.index - b.index))
      let poolRemain = controlPoolCap
      for (let i = 0; i < prioritySort.length; i += 1) {
        const entry = prioritySort[i]!
        const sep = selected.length > 0 ? 2 : 0
        const leftCount = prioritySort.length - i
        const fairShare = Math.floor((poolRemain - sep * leftCount) / leftCount)
        const allow = Math.max(120, entry.id === 'missions' ? Math.min(entry.text.length, Math.max(fairShare, 900)) : fairShare)
        const capped = Math.min(entry.text.length, Math.max(0, poolRemain - sep))
        const target = Math.min(capped, allow)
        if (target < entry.text.length) {
          const trimmed = truncateToBudget(entry.text, target, `…（${entry.id} 已按控制面配额精简）`)
          truncatedPlugins.push(entry.id)
          pushSelected(entry, trimmed)
          poolRemain -= sep + trimmed.length
        } else {
          pushSelected(entry, entry.text)
          poolRemain -= sep + entry.text.length
        }
      }
    }

    // 2. 第一梯队 memory-skills 保底配额（确保不被排在其后的 suites 等第二梯队插件挤出）
    const acceptedMemory: string[] = []
    if (plannedMemory) {
      // Keep exact, whole partitions. A string clipped in the middle cannot prove delivery of its records.
      for (const text of plannedMemory) {
        if (usedChars + (selected.length > 0 ? 2 : 0) + text.length > budget) continue
        acceptedMemory.push(text)
        pushSelected({ id: TIER1_MEMORY_PLUGIN, index: -1, text }, text)
      }
      if (acceptedMemory.length < plannedMemory.length) {
        (acceptedMemory.length ? truncatedPlugins : omittedPlugins).push(TIER1_MEMORY_PLUGIN)
      }
      if (acceptedMemory.length) perPluginChars[TIER1_MEMORY_PLUGIN] = acceptedMemory.join('\n\n').length
    } else if (memoryEntry) {
      const sep = selected.length > 0 ? 2 : 0
      const avail = Math.max(0, budget - usedChars - sep)
      if (avail >= memoryEntry.text.length) {
        pushSelected(memoryEntry, memoryEntry.text)
      } else if (avail >= 200) {
        const trimmed = truncateToBudget(memoryEntry.text, avail, '…（记忆与技能已按插件总预算裁剪）')
        truncatedPlugins.push(memoryEntry.id)
        pushSelected(memoryEntry, trimmed)
      } else {
        omittedPlugins.push(memoryEntry.id)
      }
    }

    // 3. 第二梯队（suites / evolution / engineering-factory / customPlugins 等）仅分配剩余配额
    for (const entry of tier2Entries) {
      const sep = selected.length > 0 ? 2 : 0
      const avail = budget - usedChars - sep
      if (avail >= entry.text.length) {
        pushSelected(entry, entry.text)
      } else if (avail >= 140) {
        const trimmed = truncateToBudget(entry.text, avail, `…（${entry.id} 已按总预算裁剪）`)
        truncatedPlugins.push(entry.id)
        pushSelected(entry, trimmed)
      } else {
        omittedPlugins.push(entry.id)
      }
    }

    // 按插件原始注册顺序输出
    selected.sort((a, b) => a.index - b.index)
    const sections = selected.map(s => s.text)
    const totalPluginChars = sections.reduce((sum, s) => sum + s.length, 0)
    const stats: DirectorPromptSectionStats = {
      totalPluginChars,
      budgetChars: budget,
      perPluginChars,
      truncatedPlugins,
      omittedPlugins,
    }
    this.lastPromptStats = stats
    return { sections, stats, ...(plannedMemory ? { acceptedMemory } : {}) }
  }

  /** 收集所有已启用插件向 Director 系统提示注入的片段（受分层预算与总上限约束）。 */
  collectDirectorPromptSections(ctx: DirectorPromptInjectionContext): string[] {
    return this.collectDirectorPromptSectionsWithStats(ctx).sections
  }

  /** 收集所有已启用插件向 Worker 启动上下文（AGENTS.md）注入的片段。 */
  collectWorkerPromptSections(ctx: WorkerPromptInjectionContext): string[] {
    const sections: string[] = []
    for (const plugin of this.plugins) {
      if (!plugin.workerPromptSection || !this.isEnabled(plugin)) continue
      try {
        const text = plugin.workerPromptSection(ctx)?.trim()
        if (text) sections.push(text)
      } catch (error) {
        this.onError(plugin.id, 'workerPromptSection', error)
      }
    }
    // Append only for concrete assignments, after existing plugin constraints.
    if (ctx.promptText?.trim() || ctx.title?.trim()) sections.push(PROGRAM_DIAGNOSTICS)
    return sections
  }

  /** 向 Worker MCP Server 注册所有已启用插件的工具。 */
  registerWorkerMcpTools(server: McpServer, ctx: WorkerPluginContext): void {
    for (const plugin of this.plugins) {
      if (!plugin.registerWorkerMcpTools || !this.isEnabled(plugin)) continue
      try {
        plugin.registerWorkerMcpTools(server, ctx)
      } catch (error) {
        this.onError(plugin.id, 'registerWorkerMcpTools', error)
      }
    }
  }

  /** 将核心引擎领域事件安全广播给所有插件（单插件异常隔离）。 */
  emitDomainEvent(event: DomainEvent): void {
    for (const plugin of this.plugins) {
      if (!plugin.onDomainEvent || !this.isEnabled(plugin)) continue
      try {
        plugin.onDomainEvent(event)
      } catch (error) {
        this.onError(plugin.id, `onDomainEvent(${event.type})`, error)
      }
    }
  }

  /** 按注册顺序启动所有已启用插件。 */
  async startAll(): Promise<void> {
    if (this.started) return
    this.started = true
    for (const plugin of this.plugins) {
      if (!plugin.start || !this.isEnabled(plugin)) continue
      try {
        await plugin.start()
      } catch (error) {
        this.onError(plugin.id, 'start', error)
      }
    }
  }

  /** 按注册逆序优雅停机所有插件。 */
  async stopAll(): Promise<void> {
    if (!this.started) return
    this.started = false
    for (let i = this.plugins.length - 1; i >= 0; i -= 1) {
      const plugin = this.plugins[i]!
      if (!plugin.stop) continue
      try {
        await plugin.stop()
      } catch (error) {
        this.onError(plugin.id, 'stop', error)
      }
    }
  }
}
