/**
 * 单机多执行器统一工单 `Executor` 适配器（MultiRunnerExecutor · SuperAgent 3.0）。
 *
 * 将 `RegisteredScriptRunner`（0 Token 确定性脚本）、`ClaudeCodeRunner`、`CodexRunner`、`OpenCodeRunner`
 * 完整接入核心 `Engine` 的工单生命周期（`start` / `deliver` / `stop` / `resume`），实现：
 * - 持久化外部引擎会话/线程 ID（`external_session_id`）、模型、工作目录与运行状态；
 * - 实时流式事件桥接至 `ActivityLog`（thinking/text delta、工具输出、终端流、diff、精确用量）并写账 `Ledger`；
 * - 完整处理运行中追加追问（`deliver`）、实时改向（`steer`）、队列排队（`follow_up`）、引擎热交接（`handoff`）
 *   以及目标门禁（`GoalService.gate` 的 `pass` / `replace` / `reply` 多轮续跑回环）。
 */
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { Assignment, EngineForExecutor, Executor, Ticket, Trigger, WorkerReport } from '../core/index.ts'
import type { ThinkingLevel } from '../shared/api-types.ts'
import { validateCustomDir } from '../shared/path-guard.ts'
import { buildSharedHostDevEnv } from './dev-env.ts'
import type { RunnerPermissionMode, RunnerRegistry, RunnerStreamEvent } from './runner.ts'
import type { Ledger } from '../ledger/ledger.ts'
import type { EventLog } from '../ledger/events.ts'
import type { ActivityLog } from './activity.ts'
import type { GoalService } from '../goal/service.ts'

export type TicketRunnerStatus = 'idle' | 'running' | 'completed' | 'failed' | 'cancelled'

const TICKET_WRAPPER_PATTERNS: readonly RegExp[] = [
  /^This ticket ended earlier \([^)]*\)\. A person reopened it[\s\S]*?\n\nInstruction:\s*([\s\S]+)$/,
  /^A person switched the model for this ticket[\s\S]*?\n\nInstruction:\s*([\s\S]+)$/,
  /^Your last turn stopped \([^)]*\)\. A person sent a new instruction[\s\S]*?\n\nInstruction:\s*([\s\S]+)$/,
  /^A person sent a new instruction on this ticket:\s*([\s\S]+)$/,
]

/**
 * 剥离核心引擎在重开、换模、续跑或追问时注入的英文系统前置包装，仅保留用户真实指令文本。
 * 供 `activity.recordUser` 记录纯净对话气泡使用，不影响发往底层 AI 引擎的完整提示词。
 */
export function stripTicketInstructionWrapper(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  for (const re of TICKET_WRAPPER_PATTERNS) {
    const match = re.exec(trimmed)
    if (match?.[1]) return match[1].trim()
  }
  return trimmed
}

export interface TicketRunnerSelection {
  runnerId: string
  scriptId?: string
  scriptParams?: Record<string, unknown>
  model?: string
  thinkingLevel?: ThinkingLevel
  customDir?: string
  permissionMode?: RunnerPermissionMode
  reviewMode?: boolean
  resumeSessionId?: string
  forkSession?: boolean
}

export interface TicketRunnerMeta {
  triggerId: string
  ticketId?: string
  runnerId: string
  scriptId?: string
  scriptParams?: Record<string, unknown>
  externalSessionId?: string
  model?: string
  thinkingLevel?: ThinkingLevel
  status: TicketRunnerStatus
  cwd?: string
  customDir?: string
  updatedAt?: string
}

export interface MultiRunnerExecutorDeps {
  db: DatabaseSync
  engine: () => EngineForExecutor
  runners: RunnerRegistry
  ledger: Ledger
  events: EventLog
  activity?: ActivityLog
  goals?: () => Pick<GoalService, 'gate' | 'recordEvidence'> | undefined
  afterCommit?: (fn: () => void) => void
  stateDir?: string
  workspaceRoot: string
  prepareProject?: (ticketId: string, triggerIds: readonly string[]) => Promise<{ directTree?: string; worktreeGitDir?: string; warning?: string } | unknown>
  getTrigger?: (triggerId: string) => Trigger | undefined
  getTicket?: (ticketId: string) => Ticket | undefined
  listOpenTickets?: () => Ticket[]
  proxyEnv?: () => Record<string, string>
  sharedDevEnv?: () => Record<string, string>
  resolveRunnerModel?: (runnerId: string, model: string | undefined) => string | undefined
  getCustomDir?: (ticketId: string) => string | undefined
  onHandoff?: (ticketId: string, toRunnerId: string, opts?: { model?: string; thinkingLevel?: ThinkingLevel; customDir?: string }) => void
  onConfigUpdated?: (ticketId: string, patch: { model?: string; thinkingLevel?: ThinkingLevel }) => void
  collectPromptSections?: (ticket: Ticket) => string[]
  onError?: (error: unknown) => void
}

interface RunnerRow {
  trigger_id: string
  ticket_id: string | null
  runner_id: string
  script_id: string | null
  script_params_json: string
  external_session_id: string | null
  model: string | null
  thinking_level: string | null
  status: string | null
  cwd: string | null
  custom_dir: string | null
  updated_at: string | null
}

interface ActiveRun {
  abort: AbortController
  steered: boolean
  stoppedByUser: boolean
  assignmentId: string
  overrideModel?: string
  overrideThinkingLevel?: ThinkingLevel
}

const MAX_TURNS = 20
const MAX_AGENTS_MD_CHARS = 6000
const STATUS_VALUES: readonly TicketRunnerStatus[] = ['idle', 'running', 'completed', 'failed', 'cancelled']

export class MultiRunnerExecutor implements Executor {
  private readonly running = new Map<string, ActiveRun>()
  private readonly pendingPrompts = new Map<string, string[]>()
  private readonly selectionExtras = new Map<string, { permissionMode?: RunnerPermissionMode; reviewMode?: boolean; forkSession?: boolean }>()

  constructor(private readonly deps: MultiRunnerExecutorDeps) {
    this.deps.db.exec(`
      CREATE TABLE IF NOT EXISTS ticket_runners (
        trigger_id TEXT PRIMARY KEY,
        runner_id TEXT NOT NULL,
        script_id TEXT,
        script_params_json TEXT NOT NULL DEFAULT '{}'
      );
    `)
    this.ensureSchemaColumns()
  }

  private ensureSchemaColumns(): void {
    const cols = this.deps.db.prepare('PRAGMA table_info(ticket_runners)').all() as Array<{ name?: string }>
    const existing = new Set(cols.map(c => c.name).filter((n): n is string => typeof n === 'string'))
    const additions: Array<[string, string]> = [
      ['ticket_id', 'TEXT'],
      ['external_session_id', 'TEXT'],
      ['model', 'TEXT'],
      ['thinking_level', 'TEXT'],
      ['status', "TEXT NOT NULL DEFAULT 'idle'"],
      ['cwd', 'TEXT'],
      ['custom_dir', 'TEXT'],
      ['updated_at', 'TEXT'],
    ]
    for (const [col, ddl] of additions) {
      if (!existing.has(col)) {
        this.deps.db.exec(`ALTER TABLE ticket_runners ADD COLUMN ${col} ${ddl}`)
      }
    }
    this.deps.db.exec('CREATE INDEX IF NOT EXISTS idx_ticket_runners_ticket ON ticket_runners(ticket_id)')
  }

  private nowIso(): string {
    return new Date().toISOString()
  }

  private rowToMeta(row: RunnerRow): TicketRunnerMeta {
    let scriptParams: Record<string, unknown> = {}
    try { scriptParams = JSON.parse(row.script_params_json) } catch { /* ignore */ }
    const status = STATUS_VALUES.includes(row.status as TicketRunnerStatus) ? (row.status as TicketRunnerStatus) : 'idle'
    const thinkingLevel = row.thinking_level as ThinkingLevel | null
    return {
      triggerId: row.trigger_id,
      ...(row.ticket_id ? { ticketId: row.ticket_id } : {}),
      runnerId: row.runner_id,
      ...(row.script_id ? { scriptId: row.script_id } : {}),
      ...(Object.keys(scriptParams).length > 0 ? { scriptParams } : {}),
      ...(row.external_session_id ? { externalSessionId: row.external_session_id } : {}),
      ...(row.model ? { model: row.model } : {}),
      ...(thinkingLevel ? { thinkingLevel } : {}),
      status,
      ...(row.cwd ? { cwd: row.cwd } : {}),
      ...(row.custom_dir ? { customDir: row.custom_dir } : {}),
      ...(row.updated_at ? { updatedAt: row.updated_at } : {}),
    }
  }

  /** 为新提交的触发器绑定非默认执行器（`script` / `claude-code` / `codex` / `opencode`）。 */
  setSelection(triggerId: string, sel: TicketRunnerSelection): void {
    const runnerId = sel.runnerId.trim()
    if (!runnerId || runnerId === 'pi') return
    this.deps.db.prepare(`
      INSERT OR REPLACE INTO ticket_runners (
        trigger_id, ticket_id, runner_id, script_id, script_params_json, external_session_id, model, thinking_level, status, cwd, custom_dir, updated_at
      )
      VALUES (?, NULL, ?, ?, ?, ?, ?, ?, 'idle', ?, ?, ?)
    `).run(
      triggerId,
      runnerId,
      sel.scriptId?.trim() || null,
      JSON.stringify(sel.scriptParams ?? {}),
      sel.resumeSessionId?.trim() || null,
      sel.model?.trim() || null,
      sel.thinkingLevel || null,
      sel.customDir?.trim() || null,
      sel.customDir?.trim() || null,
      this.nowIso(),
    )
    if (sel.permissionMode || sel.reviewMode || sel.forkSession) {
      this.selectionExtras.set(triggerId, {
        ...(sel.permissionMode ? { permissionMode: sel.permissionMode } : {}),
        ...(sel.reviewMode ? { reviewMode: true } : {}),
        ...(sel.forkSession ? { forkSession: true } : {}),
      })
    } else {
      this.selectionExtras.delete(triggerId)
    }
  }

  getSelection(triggerId: string): TicketRunnerSelection | undefined {
    const row = this.deps.db.prepare('SELECT * FROM ticket_runners WHERE trigger_id = ?')
      .get(triggerId) as RunnerRow | undefined
    if (!row) return undefined
    let scriptParams: Record<string, unknown> = {}
    try { scriptParams = JSON.parse(row.script_params_json) } catch { /* ignore */ }
    const extras = this.selectionExtras.get(triggerId)
    return {
      runnerId: row.runner_id,
      ...(row.script_id ? { scriptId: row.script_id } : {}),
      ...(Object.keys(scriptParams).length > 0 ? { scriptParams } : {}),
      ...(row.model ? { model: row.model } : {}),
      ...(row.thinking_level ? { thinkingLevel: row.thinking_level as ThinkingLevel } : {}),
      ...(row.custom_dir ? { customDir: row.custom_dir } : {}),
      ...(row.external_session_id ? { resumeSessionId: row.external_session_id } : {}),
      ...(extras ?? {}),
    }
  }

  /** 按工单编号查询关联的外部执行器元数据。 */
  getRunnerMeta(ticketId: string): TicketRunnerMeta | undefined {
    const byTicket = this.deps.db.prepare('SELECT * FROM ticket_runners WHERE ticket_id = ? LIMIT 1')
      .get(ticketId) as RunnerRow | undefined
    if (byTicket) return this.rowToMeta(byTicket)
    const ticket = this.deps.getTicket?.(ticketId)
    if (!ticket) return undefined
    const byTrigger = this.deps.db.prepare('SELECT * FROM ticket_runners WHERE trigger_id = ? LIMIT 1')
      .get(ticket.origin.triggerId) as RunnerRow | undefined
    return byTrigger ? this.rowToMeta(byTrigger) : undefined
  }

  listRunnerMeta(): TicketRunnerMeta[] {
    const rows = this.deps.db.prepare('SELECT * FROM ticket_runners ORDER BY updated_at DESC, trigger_id DESC LIMIT 200')
      .all() as unknown as RunnerRow[]
    return rows.map(r => this.rowToMeta(r))
  }

  handles(ticket: { origin: { triggerId: string }; id?: string }): boolean {
    if (ticket.id) {
      const byTicket = this.deps.db.prepare('SELECT runner_id FROM ticket_runners WHERE ticket_id = ? LIMIT 1')
        .get(ticket.id) as { runner_id?: string } | undefined
      if (byTicket?.runner_id) return byTicket.runner_id !== 'pi'
    }
    const sel = this.getSelection(ticket.origin.triggerId)
    return sel !== undefined && sel.runnerId !== 'pi'
  }

  handlesTicketId(ticketId: string): boolean {
    const meta = this.getRunnerMeta(ticketId)
    return meta !== undefined && meta.runnerId !== 'pi'
  }

  isRunning(ticketId: string): boolean {
    return this.running.has(ticketId)
  }

  runningCount(): number {
    return this.running.size
  }

  /** 更新已绑定外部执行器的模型或思考等级（用于追问、steer 与交接）。 */
  updateSelectionConfig(
    ticketId: string,
    patch: { model?: string | null; thinkingLevel?: ThinkingLevel | null },
  ): void {
    const meta = this.getRunnerMeta(ticketId)
    if (!meta) return
    const nextModel = patch.model === undefined ? (meta.model ?? null) : (patch.model?.trim() || null)
    const nextThinking = patch.thinkingLevel === undefined ? (meta.thinkingLevel ?? null) : (patch.thinkingLevel || null)
    this.deps.db.prepare(`
      UPDATE ticket_runners
      SET model = ?, thinking_level = ?, updated_at = ?
      WHERE trigger_id = ?
    `).run(nextModel, nextThinking, this.nowIso(), meta.triggerId)
    const active = this.running.get(ticketId)
    if (active) {
      if (patch.model !== undefined && patch.model) active.overrideModel = patch.model
      if (patch.thinkingLevel !== undefined && patch.thinkingLevel) active.overrideThinkingLevel = patch.thinkingLevel
    }
    this.deps.onConfigUpdated?.(ticketId, {
      ...(patch.model ? { model: patch.model } : {}),
      ...(patch.thinkingLevel ? { thinkingLevel: patch.thinkingLevel } : {}),
    })
  }

  /** 运行中实时改向（`steer`）或排队追加（`follow_up`），支持同步更新模型或思考等级。 */
  steer(
    ticketId: string,
    text: string,
    mode: 'steer' | 'follow_up' = 'steer',
    opts?: { model?: string; thinkingLevel?: ThinkingLevel },
  ): { ok: boolean; mode: 'steer' | 'follow_up' } {
    const trimmed = text.trim()
    const active = this.running.get(ticketId)
    if (!trimmed || !active) return { ok: false, mode }
    if (opts?.model || opts?.thinkingLevel) {
      this.updateSelectionConfig(ticketId, {
        ...(opts.model ? { model: opts.model } : {}),
        ...(opts.thinkingLevel ? { thinkingLevel: opts.thinkingLevel } : {}),
      })
    }
    const meta = this.getRunnerMeta(ticketId)
    const cleanUserText = stripTicketInstructionWrapper(trimmed) || trimmed
    this.deps.activity?.recordUser(ticketId, cleanUserText, { mode, runnerId: meta?.runnerId })
    if (opts?.model || opts?.thinkingLevel) {
      this.deps.activity?.setRunnerMeta(ticketId, {
        runnerId: meta?.runnerId ?? 'multi',
        ...(meta?.externalSessionId ? { sessionId: meta.externalSessionId } : {}),
        ...(opts.model ? { model: opts.model } : meta?.model ? { model: meta.model } : {}),
      })
    }
    const queue = this.pendingPrompts.get(ticketId) ?? []
    if (mode === 'follow_up') {
      queue.push(trimmed)
      this.pendingPrompts.set(ticketId, queue)
      this.deps.activity?.note(ticketId, `已加入后续排队指令：${trimmed.slice(0, 80)}`)
      return { ok: true, mode }
    }
    queue.unshift(trimmed)
    this.pendingPrompts.set(ticketId, queue)
    active.steered = true
    this.deps.activity?.note(ticketId, `收到实时改向指令，正在中断当前回合并按新要求续跑：${trimmed.slice(0, 80)}`)
    active.abort.abort()
    return { ok: true, mode }
  }

  /** 将工单切换至另一执行引擎（如 `pi` ↔ `claude-code` ↔ `codex`）。 */
  handoff(
    ticketId: string,
    toRunnerId: string,
    opts?: { model?: string; thinkingLevel?: ThinkingLevel; customDir?: string; note?: string },
  ): { ok: true; fromRunnerId: string; toRunnerId: string } {
    const target = toRunnerId.trim()
    if (!target || (target !== 'pi' && !this.deps.runners.get(target))) {
      throw new Error(`未知或未注册的执行器：${target || '(空)'}`)
    }
    const ticket = this.deps.getTicket?.(ticketId)
    const existing = this.getRunnerMeta(ticketId)
    const fromRunnerId = existing?.runnerId ?? 'pi'
    const active = this.running.get(ticketId)
    if (active) {
      active.stoppedByUser = true
      active.abort.abort()
      this.running.delete(ticketId)
    }
    this.pendingPrompts.delete(ticketId)

    if (target === 'pi') {
      this.deps.db.prepare('DELETE FROM ticket_runners WHERE ticket_id = ? OR trigger_id = ?')
        .run(ticketId, existing?.triggerId ?? ticket?.origin.triggerId ?? '')
      this.deps.onHandoff?.(ticketId, target, opts)
      this.deps.activity?.note(ticketId, `执行引擎已交接：${fromRunnerId} -> pi${opts?.note ? `（${opts.note.slice(0, 80)}）` : ''}`)
      return { ok: true, fromRunnerId, toRunnerId: target }
    }

    const triggerId = existing?.triggerId ?? ticket?.origin.triggerId
    if (!triggerId) {
      throw new Error(`找不到工单 ${ticketId} 对应的触发记录`)
    }
    const nextThinking = opts?.thinkingLevel ?? existing?.thinkingLevel ?? null
    const inheritedCustomDir = opts?.customDir?.trim() || existing?.customDir || this.deps.getCustomDir?.(ticketId) || null
    const nextCwd = inheritedCustomDir ?? existing?.cwd ?? null
    this.deps.db.prepare(`
      INSERT OR REPLACE INTO ticket_runners (
        trigger_id, ticket_id, runner_id, script_id, script_params_json, external_session_id, model, thinking_level, status, cwd, custom_dir, updated_at
      )
      VALUES (?, ?, ?, NULL, '{}', NULL, ?, ?, 'idle', ?, ?, ?)
    `).run(
      triggerId,
      ticketId,
      target,
      opts?.model?.trim() || null,
      nextThinking,
      nextCwd,
      inheritedCustomDir,
      this.nowIso(),
    )
    this.selectionExtras.delete(triggerId)
    this.deps.onHandoff?.(ticketId, target, {
      ...opts,
      ...(inheritedCustomDir ? { customDir: inheritedCustomDir } : {}),
    })
    this.deps.activity?.note(ticketId, `执行引擎已交接：${fromRunnerId} -> ${target}${opts?.model ? `（${opts.model}）` : ''}`)
    return { ok: true, fromRunnerId, toRunnerId: target }
  }

  /** 进程重启后恢复由本执行器托管的未完结工单。 */
  resume(): void {
    const open = this.deps.listOpenTickets?.() ?? []
    for (const ticket of open) {
      if (!this.handles(ticket) || this.running.has(ticket.id)) continue
      const latest = ticket.assignments[ticket.assignments.length - 1]
      if (!latest) continue
      if (latest.state === 'pending') {
        this.start(ticket, latest)
      } else if (latest.state === 'running') {
        try {
          this.deps.engine().assignmentInterrupted(ticket.id, latest.id)
        } catch {
          // 工单状态已在并发回调中流转，忽略
        }
      }
    }
  }

  start(ticket: Ticket, assignment: Assignment): void {
    const meta = this.getRunnerMeta(ticket.id)
    const triggerId = meta?.triggerId ?? ticket.origin.triggerId
    const sel = meta ?? this.getSelection(triggerId)
    if (!sel || sel.runnerId === 'pi') return
    const launch = (): void => {
      if (this.running.has(ticket.id)) return
      const currentMeta = this.getSelection(triggerId) ?? sel
      const active: ActiveRun = {
        abort: new AbortController(),
        steered: false,
        stoppedByUser: false,
        assignmentId: assignment.id,
      }
      this.running.set(ticket.id, active)
      void this.runTicket(ticket, assignment, currentMeta, triggerId, active).catch(err => {
        if (active.stoppedByUser || this.running.get(ticket.id) !== active) return
        this.deps.onError?.(err)
        this.updateStatus(triggerId, ticket.id, 'failed')
        this.reportSafely(ticket.id, {
          state: 'failed',
          summary: `执行器 ${currentMeta.runnerId} 运行异常：${err instanceof Error ? err.message : String(err)}`,
        })
      }).finally(() => {
        if (this.running.get(ticket.id) === active) {
          this.running.delete(ticket.id)
        }
      })
    }
    if (this.deps.afterCommit) this.deps.afterCommit(launch)
    else setImmediate(launch)
  }

  deliver(ticket: Ticket, assignment: Assignment): void {
    const resume = (): void => {
      const latest = this.deps.getTicket?.(ticket.id) ?? ticket
      const newPrompts = this.extractUndeliveredPrompts(latest)
      if (latest.undelivered.length > 0) {
        try {
          this.deps.engine().inputsDelivered(ticket.id, assignment.id, [...latest.undelivered])
          this.deps.engine().inputsRead(ticket.id, [...latest.undelivered])
        } catch { /* ignore */ }
      }
      if (newPrompts.length > 0) {
        const cleanUserPrompts = newPrompts.map(stripTicketInstructionWrapper).filter(Boolean).join('\n\n')
        if (cleanUserPrompts) {
          this.deps.activity?.recordUser(ticket.id, cleanUserPrompts, { mode: 'follow_up', runnerId: this.getRunnerMeta(ticket.id)?.runnerId })
        }
        const q = this.pendingPrompts.get(ticket.id) ?? []
        q.push(...newPrompts)
        this.pendingPrompts.set(ticket.id, q)
      }
      if (this.running.has(ticket.id)) {
        if (newPrompts.length > 0) {
          this.deps.activity?.note(ticket.id, `已排队追加新消息（当前回合完成后自动续跑 ${newPrompts.length} 条）`)
        }
        return
      }
      this.start(latest, assignment)
    }
    if (this.deps.afterCommit) this.deps.afterCommit(resume)
    else setImmediate(resume)
  }

  stop(ticket: Ticket, _assignment: Assignment, _reason?: string): void {
    const active = this.running.get(ticket.id)
    if (active) {
      active.stoppedByUser = true
      active.abort.abort()
      this.running.delete(ticket.id)
    }
    const meta = this.getRunnerMeta(ticket.id)
    if (meta) this.updateStatus(meta.triggerId, ticket.id, 'cancelled')
  }

  close(): void {
    for (const [, active] of this.running) {
      active.stoppedByUser = true
      active.abort.abort()
    }
    this.running.clear()
    this.pendingPrompts.clear()
  }

  private extractUndeliveredPrompts(ticket: Ticket): string[] {
    if (ticket.undelivered.length === 0) return []
    const waiting = new Set(ticket.undelivered)
    const out: string[] = []
    for (const inp of ticket.inputs) {
      if (!waiting.has(inp.id)) continue
      if (inp.kind === 'trigger' || inp.kind === 'resumed') {
        const text = this.deps.getTrigger?.(inp.triggerId)?.text ?? ('note' in inp ? inp.note : undefined)
        if (text?.trim()) out.push(text.trim())
      } else if (inp.kind === 'text' || inp.kind === 'note') {
        if (inp.text.trim()) out.push(inp.text.trim())
      }
    }
    return out
  }

  private updateStatus(
    triggerId: string,
    ticketId: string,
    status: TicketRunnerStatus,
    extra?: { externalSessionId?: string; model?: string; cwd?: string },
  ): void {
    try {
      this.deps.db.prepare(`
        UPDATE ticket_runners
        SET ticket_id = COALESCE(ticket_id, ?),
            status = ?,
            external_session_id = COALESCE(?, external_session_id),
            model = COALESCE(?, model),
            cwd = COALESCE(?, cwd),
            updated_at = ?
        WHERE trigger_id = ?
      `).run(
        ticketId,
        status,
        extra?.externalSessionId ?? null,
        extra?.model ?? null,
        extra?.cwd ?? null,
        this.nowIso(),
        triggerId,
      )
    } catch { /* best effort */ }
  }

  private readAgentsPrompt(ws: string, cwd: string): string {
    const candidates = cwd !== ws ? [join(cwd, 'AGENTS.md'), join(ws, 'AGENTS.md')] : [join(ws, 'AGENTS.md')]
    for (const p of candidates) {
      if (!existsSync(p)) continue
      try {
        const content = readFileSync(p, 'utf8').trim()
        if (content) return content.slice(0, MAX_AGENTS_MD_CHARS)
      } catch { /* ignore */ }
    }
    return ''
  }

  private bridgeStreamEvent(
    ticketId: string,
    triggerId: string,
    runnerId: string,
    state: { sessionId?: string; model?: string },
    ev: RunnerStreamEvent,
    active?: ActiveRun,
  ): void {
    if (active && (active.stoppedByUser || this.running.get(ticketId) !== active)) return
    const activity = this.deps.activity
    switch (ev.type) {
      case 'session': {
        state.sessionId = ev.sessionId
        if (ev.model) state.model = ev.model
        this.updateStatus(triggerId, ticketId, 'running', {
          externalSessionId: ev.sessionId,
          ...(state.model ? { model: state.model } : {}),
        })
        activity?.setRunnerMeta(ticketId, {
          runnerId,
          sessionId: ev.sessionId,
          ...(state.model ? { model: state.model } : {}),
        })
        activity?.note(ticketId, `引擎 [${runnerId}] 外部会话就绪：${ev.sessionId}`)
        return
      }
      case 'thought_delta':
        activity?.emitDelta(ticketId, {
          kind: 'thought',
          runnerId,
          ...(state.sessionId ? { sessionId: state.sessionId } : {}),
          ...(ev.model || state.model ? { model: ev.model ?? state.model } : {}),
          text: ev.text,
        })
        return
      case 'text_delta':
        activity?.emitDelta(ticketId, {
          kind: 'message',
          runnerId,
          ...(state.sessionId ? { sessionId: state.sessionId } : {}),
          ...(ev.model || state.model ? { model: ev.model ?? state.model } : {}),
          text: ev.text,
        })
        return
      case 'thought':
        activity?.recordThought(ticketId, ev.text, {
          runnerId,
          ...(ev.model || state.model ? { model: ev.model ?? state.model } : {}),
        })
        return
      case 'message':
        activity?.recordSay(ticketId, ev.text, {
          runnerId,
          ...(ev.model || state.model ? { model: ev.model ?? state.model } : {}),
        })
        return
      case 'tool_start':
        activity?.recordToolStart(ticketId, {
          ...(ev.callId ? { callId: ev.callId } : {}),
          tool: ev.tool,
          summary: ev.summary ?? ev.tool,
          runnerId,
          ...(ev.model || state.model ? { model: ev.model ?? state.model } : {}),
        })
        return
      case 'tool_output':
        activity?.recordToolUpdate(ticketId, {
          ...(ev.callId ? { callId: ev.callId } : {}),
          ...(ev.tool ? { tool: ev.tool } : {}),
          output: ev.text,
          runnerId,
        })
        return
      case 'tool_end':
        activity?.recordToolEnd(ticketId, {
          ...(ev.callId ? { callId: ev.callId } : {}),
          tool: ev.tool,
          ...(ev.text ? { output: ev.text } : {}),
          ...(ev.failed !== undefined ? { failed: ev.failed } : {}),
          runnerId,
        })
        return
      case 'diff':
        activity?.recordDiff(ticketId, ev.files, ev.summary, { runnerId })
        return
      case 'usage':
        if (ev.model) state.model = ev.model
        activity?.recordUsage(ticketId, ev.usage, {
          runnerId,
          ...(ev.model || state.model ? { model: ev.model ?? state.model } : {}),
        })
        return
      case 'stderr_line':
        activity?.appendTerminal(ticketId, ev.text.endsWith('\n') ? ev.text : `${ev.text}\n`, 'stderr')
        return
    }
  }

  private async runTicket(
    ticket: Ticket,
    assignment: Assignment,
    sel: TicketRunnerSelection,
    triggerId: string,
    active: ActiveRun,
  ): Promise<void> {
    const latestInitial = this.deps.getTicket?.(ticket.id) ?? ticket
    const undeliveredAtStart = this.extractUndeliveredPrompts(latestInitial)
    const latestAssignment = latestInitial.assignments.find(a => a.id === assignment.id) ?? assignment

    try {
      // 仅当 assignment 处于 pending 时调用 assignmentStarted；若是 deliver() 唤醒 running 工单则跳过
      if (latestAssignment.state === 'pending') {
        this.deps.engine().assignmentStarted(ticket.id, assignment.id)
      }
      if (latestInitial.undelivered.length > 0) {
        this.deps.engine().inputsDelivered(ticket.id, assignment.id, [...latestInitial.undelivered])
        this.deps.engine().inputsRead(ticket.id, [...latestInitial.undelivered])
      }
    } catch {
      // 若工单已被提前停止或已完成则直接退出
      return
    }

    const ws = join(this.deps.workspaceRoot, ticket.id)
    const outDir = join(ws, 'output')
    mkdirSync(outDir, { recursive: true })
    this.updateStatus(triggerId, ticket.id, 'running')

    let prepared: { directTree?: string; worktreeGitDir?: string } | undefined
    if (this.deps.prepareProject) {
      const triggerIds = [
        latestInitial.origin.triggerId,
        ...latestInitial.inputs.flatMap(i => i.kind === 'trigger' ? [i.triggerId] : []),
      ]
      const raw = await this.deps.prepareProject(ticket.id, triggerIds).catch(() => undefined)
      if (raw && typeof raw === 'object') {
        prepared = raw as { directTree?: string; worktreeGitDir?: string }
      }
    }

    const projectSubdir = join(ws, 'project')
    let cwd: string
    if (sel.customDir) {
      const checked = validateCustomDir(sel.customDir, {
        ...(this.deps.stateDir ? { stateDir: this.deps.stateDir } : {}),
        workspaceRoot: this.deps.workspaceRoot,
      })
      if (!checked.ok) {
        this.updateStatus(triggerId, ticket.id, 'failed')
        this.reportSafely(ticket.id, { state: 'failed', summary: `自定义工作目录校验失败：${checked.message}` })
        return
      }
      cwd = checked.realPath
    } else {
      // script 执行器保留工作区根 `ws`（兼容既有 `project/...` 相对路径参数）；Agent CLI 执行器优先切入项目目录
      cwd = sel.runnerId === 'script'
        ? (prepared?.directTree && existsSync(prepared.directTree) ? prepared.directTree : ws)
        : (prepared?.directTree && existsSync(prepared.directTree)
            ? prepared.directTree
            : existsSync(projectSubdir)
              ? projectSubdir
              : ws)
      mkdirSync(cwd, { recursive: true })
    }
    this.updateStatus(triggerId, ticket.id, 'running', { cwd })

    const adapter = this.deps.runners.get(sel.runnerId)
    if (!adapter || !adapter.runOnce) {
      this.updateStatus(triggerId, ticket.id, 'failed')
      this.reportSafely(ticket.id, { state: 'failed', summary: `找不到支持一次性运行的执行器：${sel.runnerId}` })
      return
    }

    const metaState: { sessionId?: string; model?: string } = {
      ...(sel.resumeSessionId ? { sessionId: sel.resumeSessionId } : {}),
      ...(sel.model ? { model: sel.model } : {}),
    }
    this.deps.activity?.setRunnerMeta(ticket.id, {
      runnerId: sel.runnerId,
      ...(metaState.sessionId ? { sessionId: metaState.sessionId } : {}),
      ...(metaState.model ? { model: metaState.model } : {}),
    })

    const agentsMd = this.readAgentsPrompt(ws, cwd)
    const pluginSections = this.deps.collectPromptSections?.(latestInitial) ?? []
    const combinedSystemPrompt = [agentsMd, ...pluginSections].filter(Boolean).join('\n\n')

    const drainedInit = this.pendingPrompts.get(ticket.id)?.splice(0) ?? []
    let nextPrompt = drainedInit.length > 0
      ? drainedInit.join('\n\n')
      : undeliveredAtStart.length > 0
        ? undeliveredAtStart.join('\n\n')
        : (this.deps.getTrigger?.(latestInitial.origin.triggerId)?.text ?? latestInitial.title)

    const rawPromptSources = drainedInit.length > 0
      ? drainedInit
      : undeliveredAtStart.length > 0
        ? undeliveredAtStart
        : [this.deps.getTrigger?.(latestInitial.origin.triggerId)?.text ?? latestInitial.title]
    const cleanInitPrompts = rawPromptSources.map(stripTicketInstructionWrapper).filter(Boolean)
    const hasReopenedWrapper = rawPromptSources.some(src => stripTicketInstructionWrapper(src) !== src.trim())
    const cleanRecordText = cleanInitPrompts.join('\n\n') || nextPrompt

    this.deps.activity?.recordUser(ticket.id, cleanRecordText, {
      mode: hasReopenedWrapper ? 'reply' : 'initial',
      runnerId: sel.runnerId,
    })
    this.deps.activity?.note(ticket.id, `多执行器分流：由 [${sel.runnerId}] 接管执行（目录：${cwd}）`)
    const extras = this.selectionExtras.get(triggerId)
    this.selectionExtras.delete(triggerId)

    for (let turn = 0; turn < MAX_TURNS; turn += 1) {
      if (active.stoppedByUser) return

      const latestDbMeta = this.getRunnerMeta(ticket.id)
      if (active.overrideModel) {
        metaState.model = active.overrideModel
        active.overrideModel = undefined
      } else if (latestDbMeta?.model && turn === 0) {
        metaState.model = latestDbMeta.model
      }
      const effectiveThinking = active.overrideThinkingLevel ?? latestDbMeta?.thinkingLevel ?? sel.thinkingLevel
      active.overrideThinkingLevel = undefined
      const effectiveModel = this.deps.resolveRunnerModel
        ? this.deps.resolveRunnerModel(sel.runnerId, metaState.model)
        : metaState.model

      const resumeId = metaState.sessionId
      // Codex 无独立 --append-system-prompt 参数，仅在首次非 resume 启动时精简前置说明
      const turnPrompt = (
        sel.runnerId === 'codex' &&
        !resumeId &&
        turn === 0 &&
        combinedSystemPrompt &&
        !extras?.reviewMode
      )
        ? `[工作区上下文指令]\n${combinedSystemPrompt}\n\n[当前任务]\n${nextPrompt}`
        : nextPrompt

      const recoveryId = `exec_${ticket.id}_${assignment.id}_t${turn}`
      const proxyEnv = this.deps.proxyEnv?.()
      const sharedEnv = adapter.kind === 'agent'
        ? (this.deps.sharedDevEnv ? this.deps.sharedDevEnv() : buildSharedHostDevEnv({ ensureDirs: true }).env)
        : undefined
      const result = await adapter.runOnce({
        id: `${assignment.id}_t${turn}`,
        cwd,
        prompt: turnPrompt,
        ...(sel.scriptId ? { scriptId: sel.scriptId } : {}),
        ...(sel.scriptParams ? { scriptParams: sel.scriptParams } : {}),
        artifactsDir: outDir,
        ...(sharedEnv && Object.keys(sharedEnv).length > 0 ? { env: sharedEnv } : {}),
        ...(proxyEnv && Object.keys(proxyEnv).length > 0 ? { proxyEnv } : {}),
        signal: active.abort.signal,
        recoveryId,
        ...(effectiveModel ? { model: effectiveModel } : {}),
        ...(effectiveThinking ? { thinkingLevel: effectiveThinking } : {}),
        ...(resumeId ? { resumeSessionId: resumeId } : {}),
        ...(turn === 0 && extras?.forkSession ? { forkSession: true } : {}),
        ...(turn === 0 && extras?.reviewMode ? { reviewMode: true } : {}),
        ...(extras?.permissionMode ? { permissionMode: extras.permissionMode } : {}),
        ...(combinedSystemPrompt && sel.runnerId === 'claude-code' ? { appendSystemPrompt: combinedSystemPrompt } : {}),
        onEvent: ev => this.bridgeStreamEvent(ticket.id, triggerId, sel.runnerId, metaState, ev, active),
      })

      // 若在 runOnce 期间已被 handoff / stop / 新回合抢占中止，严禁覆写新回合写入的模型与状态
      if (active.stoppedByUser || this.running.get(ticket.id) !== active) {
        if (result.costUsd > 0 || result.usage) {
          try {
            this.deps.ledger.record({
              at: this.nowIso(),
              ticketId: ticket.id,
              agent: `runner:${sel.runnerId}`,
              provider: sel.runnerId,
              model: result.model || metaState.model || sel.scriptId || sel.runnerId,
              status: result.ok ? 200 : 500,
              promptHit: result.usage?.cachedTokens ?? 0,
              promptMiss: result.usage?.inputTokens ?? 0,
              completion: result.usage?.outputTokens ?? 0,
              costUsd: result.costUsd,
              latencyMs: result.durationMs,
            })
          } catch { /* best effort */ }
        }
        return
      }

      if (result.sessionId) metaState.sessionId = result.sessionId
      if (result.model) metaState.model = result.model
      this.updateStatus(triggerId, ticket.id, 'running', {
        ...(metaState.sessionId ? { externalSessionId: metaState.sessionId } : {}),
        ...(metaState.model ? { model: metaState.model } : {}),
      })

      if (result.costUsd > 0 || result.usage) {
        try {
          this.deps.ledger.record({
            at: this.nowIso(),
            ticketId: ticket.id,
            agent: `runner:${sel.runnerId}`,
            provider: sel.runnerId,
            model: metaState.model || sel.scriptId || sel.runnerId,
            status: result.ok ? 200 : 500,
            promptHit: result.usage?.cachedTokens ?? 0,
            promptMiss: result.usage?.inputTokens ?? 0,
            completion: result.usage?.outputTokens ?? 0,
            costUsd: result.costUsd,
            latencyMs: result.durationMs,
          })
        } catch { /* best effort */ }
      }

      this.deps.goals?.()?.recordEvidence(ticket.id, {
        kind: adapter.kind === 'script' ? 'data' : 'command',
        runId: recoveryId,
        artifactVersion: result.artifacts[0] || `runner:${sel.runnerId}`,
        passed: result.ok,
        summary: `[${sel.runnerId}${sel.scriptId ? `:${sel.scriptId}` : ''}] ${(result.stdout || result.stderr || (result.ok ? '执行通过' : '执行失败')).slice(0, 320)}`,
      })

      if (active.stoppedByUser) return

      // 被 steer() 实时中断改向：重置 AbortController，立即消费队首改向指令续跑
      if (active.steered) {
        active.steered = false
        active.abort = new AbortController()
        const steeredPrompts = this.pendingPrompts.get(ticket.id)?.splice(0) ?? []
        if (steeredPrompts.length > 0) {
          nextPrompt = steeredPrompts.join('\n\n')
          continue
        }
      }

      if (result.cancelled) {
        this.updateStatus(triggerId, ticket.id, 'cancelled')
        this.reportSafely(ticket.id, { state: 'dropped', summary: `执行器 ${sel.runnerId} 已被中止取消。` })
        return
      }

      // 若执行期间收到追问/follow_up 队列消息，先消费再交由目标门禁评估
      const queuedFollowUps = this.pendingPrompts.get(ticket.id)?.splice(0) ?? []
      if (queuedFollowUps.length > 0) {
        nextPrompt = queuedFollowUps.join('\n\n')
        continue
      }

      const summaryText = [
        `[${sel.runnerId}${sel.scriptId ? `:${sel.scriptId}` : ''}] ${result.ok ? '执行完成' : '执行失败'}（耗时 ${result.durationMs}ms，费用 $${result.costUsd.toFixed(4)}）`,
        result.stdout ? result.stdout.slice(0, 1200) : '',
        !result.ok && result.stderr ? `错误输出：${result.stderr.slice(0, 600)}` : '',
        result.artifacts.length > 0 ? `生成产物：${result.artifacts.join('、')}` : '',
      ].filter(Boolean).join('\n')

      const report: WorkerReport = {
        state: result.ok ? 'ready' : 'failed',
        summary: summaryText,
      }

      const goals = this.deps.goals?.()
      if (!goals) {
        this.updateStatus(triggerId, ticket.id, result.ok ? 'completed' : 'failed')
        this.reportSafely(ticket.id, report)
        return
      }

      const decision = await goals.gate(ticket.id, report)
      if (decision.action === 'pass') {
        this.updateStatus(triggerId, ticket.id, 'completed')
        this.reportSafely(ticket.id, report)
        return
      }
      if (decision.action === 'replace') {
        this.reportSafely(ticket.id, decision.report)
        if (decision.report.state === 'progress' && decision.reply.trim()) {
          nextPrompt = decision.reply.trim()
          this.deps.activity?.note(ticket.id, `目标门禁未达标，自动带反馈续跑第 ${turn + 2} 轮`)
          continue
        }
        this.updateStatus(triggerId, ticket.id, decision.report.state === 'ready' ? 'completed' : 'failed')
        return
      }
      // decision.action === 'reply'：按门禁反馈自动续跑下一轮
      nextPrompt = decision.reply.trim() || '请按目标门禁反馈继续完善并验证。'
      this.deps.activity?.note(ticket.id, `目标门禁要求补充修复，自动开启第 ${turn + 2} 轮`)
    }

    this.updateStatus(triggerId, ticket.id, 'failed')
    this.reportSafely(ticket.id, {
      state: 'blocked',
      summary: `执行器 ${sel.runnerId} 已连续运行 ${MAX_TURNS} 轮仍未收敛，请人工确认后续指令。`,
      question: '是否继续执行或调整约束条件？',
    })
  }

  private reportSafely(ticketId: string, report: WorkerReport): void {
    try {
      this.deps.engine().report(ticketId, report)
    } catch {
      // 工单可能已结束或被人工停止
    }
  }
}
