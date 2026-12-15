/**
 * What a worker is doing right now, for the task detail page.
 *
 * Pi streams every step on stdout (tool calls, their output, what it says, what it thinks). Only the turn boundaries
 * reached the ticket's events before, so a long run looked frozen. This keeps the most recent steps per ticket in memory:
 * enough to follow progress, never the full transcript, and nothing survives a restart.
 */
import type { DatabaseSync } from 'node:sqlite'
import type { ActivityDeltaEvent } from '../shared/api-types.ts'
import type { PiEvent } from './pi-rpc.ts'

export type ActivityKind = 'user' | 'tool' | 'say' | 'think' | 'turn' | 'goal'
export type ActivityStatus = 'running' | 'done' | 'error'
export type ActivityPhase = 'user' | 'thinking' | 'tool' | 'message' | 'approval' | 'diff' | 'usage' | 'turn'

export interface ActivityBusEvent {
  ticketId: string
  type: 'step' | 'delta'
  entry?: ActivityEntry
  delta?: ActivityDeltaEvent
}

export interface ActivityEntry {
  /** Stable for the life of the entry; `seq` moves forward when a running tool finishes. */
  id: number
  seq: number
  at: string
  kind: ActivityKind
  /** Tool name for `tool` entries. */
  tool?: string
  /** One line: the command, the path, or the start of what it said. */
  summary: string
  /** Tail of the tool's output, or the full short text of a `say`/`think` entry. */
  detail?: string
  status: ActivityStatus
  ms?: number
  /** Model that produced this step, as Pi/Claude/Codex reported it. */
  model?: string
  /** Engine identifier (`pi` / `claude-code` / `codex` / `script`). */
  runnerId?: string
  /** Underlying external engine session/thread ID. */
  sessionId?: string
  phase?: ActivityPhase
  usage?: { inputTokens?: number; cachedTokens?: number; outputTokens?: number; costUsd?: number }
  /** For a delegation (`subagent`): the sub-agents it runs, each with its model and where it is. */
  agents?: ActivityAgent[]
}

/** Where one sub-agent of a delegation is; `stopped` means the turn or the daemon ended while it worked. */
export type AgentState = 'queued' | 'running' | 'done' | 'failed' | 'stopped'
export interface ActivityAgent {
  role: string
  name?: string
  /** Pi model string, e.g. `sa-gw/claude-opus-5-5`. */
  model?: string
  state: AgentState
  ms?: number
}

export interface ActivityView {
  items: ActivityEntry[]
  /** Worker content only; status, usage and host lifecycle notices are not progress. */
  lastWorkerOutputAt?: string
  /** Highest seq in the log, so a poller can ask only for newer entries. */
  last: number
  /** When the newest entry was written, or undefined when nothing was recorded since the daemon started. */
  updatedAt?: string
  /** 是否还有比当前返回窗口更早的历史步进可供按需加载。 */
  hasMore?: boolean
  /** 当前返回窗口中最早一条步进的 seq（供下一次 `before=` 翻页使用）。 */
  oldestSeq?: number
}

const MAX_ENTRIES = 300
const KEEP_ROWS = 2_000
const SUMMARY_CHARS = 240
const DETAIL_CHARS = 4_000
const THINK_DETAIL_CHARS = 6_000
const MESSAGE_DETAIL_CHARS = 12_000

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

function oneLine(text: string, limit = SUMMARY_CHARS): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length <= limit ? flat : `${flat.slice(0, limit)}…`
}

function tail(text: string, limit = DETAIL_CHARS): string {
  const trimmed = text.replace(/\s+$/, '')
  return trimmed.length <= limit ? trimmed : `…${trimmed.slice(-limit)}`
}

function head(text: string, limit = DETAIL_CHARS): string {
  const trimmed = text.trim()
  return trimmed.length <= limit ? trimmed : `${trimmed.slice(0, limit)}…`
}

/** The most telling argument of a tool call: a command, a path, a URL, else readable key=value summary. */
export function argsSummary(args: unknown): string {
  if (!isObject(args)) return typeof args === 'string' ? oneLine(args) : ''
  for (const key of ['command', 'cmd', 'path', 'file_path', 'filePath', 'url', 'query', 'pattern', 'text', 'selector', 'ref', 'action', 'name', 'title']) {
    const value = args[key]
    if (typeof value === 'string' && value.trim() !== '') return oneLine(value)
  }
  const pairs: string[] = []
  for (const [k, v] of Object.entries(args)) {
    if (v === undefined || v === null || v === '') continue
    const val = typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : JSON.stringify(v)
    if (!val) continue
    pairs.push(`${k}=${val.slice(0, 40)}`)
    if (pairs.length >= 3) break
  }
  return pairs.length > 0 ? oneLine(pairs.join(' · '), 120) : ''
}

const ROLE_WORD: Record<string, string> = { scout: '侦察', planner: '规划', reviewer: '审查', advisor: '顾问', helper: '帮手' }
const roleWord = (id: unknown): string => typeof id === 'string' ? (ROLE_WORD[id] ?? id) : '?'

/** One line for a `subagent` call: who was asked and what, e.g. `审查：看 src/gateway 的改动` or `并行 3 个：侦察、侦察、规划；…`. */
export function delegationSummary(args: unknown): string {
  if (!isObject(args)) return argsSummary(args)
  const list = (value: unknown): Record<string, unknown>[] => Array.isArray(value) ? value.filter(isObject) : []
  const chain = list(args.chain)
  if (chain.length > 0) return oneLine(`串联：${chain.map(step => roleWord(step.agent)).join(' → ')}；${String(chain[0]?.task ?? '')}`)
  const tasks = list(args.tasks)
  if (tasks.length > 0) return oneLine(`并行 ${tasks.length} 个：${tasks.map(task => roleWord(task.agent)).join('、')}；${String(tasks[0]?.task ?? '')}`)
  return oneLine(`${roleWord(args.agent)}：${typeof args.task === 'string' ? args.task : ''}`)
}

const AGENT_STATES: readonly AgentState[] = ['queued', 'running', 'done', 'failed', 'stopped']

/** The sub-agents a `subagent` call names, before any of them has started. */
export function agentsFromArgs(args: unknown): ActivityAgent[] | undefined {
  if (!isObject(args)) return undefined
  const list = (value: unknown): Record<string, unknown>[] => Array.isArray(value) ? value.filter(isObject) : []
  const specs = list(args.chain).length > 0 ? list(args.chain) : list(args.tasks).length > 0 ? list(args.tasks) : [args]
  const agents = specs.filter(spec => typeof spec.agent === 'string' && spec.agent !== '').slice(0, 8)
    .map(spec => ({ role: String(spec.agent).slice(0, 40), name: roleWord(spec.agent), state: 'queued' as const }))
  return agents.length > 0 ? agents : undefined
}

/** Sub-agents as the collaboration extension reports them: `details.agents` while it works, `details.results` at the end. */
export function parseAgents(details: unknown): ActivityAgent[] | undefined {
  if (!isObject(details)) return undefined
  const list = Array.isArray(details.agents) ? details.agents : Array.isArray(details.results) ? details.results : undefined
  if (list === undefined) return undefined
  const agents: ActivityAgent[] = []
  for (const item of list.slice(0, 8)) {
    if (!isObject(item) || typeof item.role !== 'string' || item.role === '') continue
    const state: AgentState = AGENT_STATES.includes(item.state as AgentState) ? item.state as AgentState
      : typeof item.ok === 'boolean' ? (item.ok ? 'done' : 'failed') : 'running'
    agents.push({
      role: item.role.slice(0, 40),
      ...(typeof item.name === 'string' && item.name ? { name: item.name.slice(0, 40) } : {}),
      ...(typeof item.model === 'string' && item.model ? { model: item.model.slice(0, 120) } : {}),
      state,
      ...(typeof item.ms === 'number' && Number.isFinite(item.ms) ? { ms: Math.max(0, Math.round(item.ms)) } : {}),
    })
  }
  return agents.length > 0 ? agents : undefined
}

/** The turn or the daemon ended under a delegation: a sub-agent still working never finished. */
const stopAgents = (agents: ActivityAgent[] | undefined): ActivityAgent[] | undefined =>
  agents?.map(agent => agent.state === 'running' ? { ...agent, state: 'stopped' as const } : agent)

/** A delegation that ended without reporting its sub-agents: the ones working finished as the call did. */
const settleAgents = (agents: ActivityAgent[] | undefined, failed: boolean): ActivityAgent[] | undefined =>
  agents?.map(agent => agent.state === 'running' ? { ...agent, state: failed ? 'stopped' as const : 'done' as const } : agent)

/** Sub-agents saved with a step; ones still working when the daemon stopped never finished. */
function storedAgents(json: string, interrupted: boolean): { agents?: ActivityAgent[] } {
  try {
    const agents = parseAgents({ agents: JSON.parse(json) })
    if (agents === undefined) return {}
    return { agents: interrupted ? stopAgents(agents) ?? agents : agents }
  } catch {
    return {}
  }
}

/** Text parts of a tool result; images become a marker, never their bytes. */
export function resultText(result: unknown): string {
  if (typeof result === 'string') return result
  if (!isObject(result)) return ''
  const content = Array.isArray(result.content) ? result.content : []
  const parts: string[] = []
  for (const part of content) {
    if (!isObject(part)) continue
    if (part.type === 'text' && typeof part.text === 'string') parts.push(part.text)
    else if (part.type === 'image') parts.push('[图片]')
  }
  return parts.join('\n')
}

interface TicketLog {
  ticketId: string
  entries: ActivityEntry[]
  open: Map<string, { entry: ActivityEntry; startedAt: number }>
  /** Model of the latest assistant message, so the tool steps it started carry it too. */
  model?: string
  runnerId?: string
  sessionId?: string
  /** 最近一次收到任意活动（步进、流式增量或终端输出）的时间戳，防止长耗时输出期间被看门狗误判卡死。 */
  lastTouchAt?: string
  lastWorkerOutputAt?: string
}

const MAX_TERMINAL_BYTES = 256 * 1024
const DEFAULT_TERMINAL_TAIL_BYTES = 32 * 1024
const MAX_TERMINAL_CHUNK_BYTES = 128 * 1024

export interface TerminalChunkView {
  text: string
  startOffset: number
  endOffset: number
  totalBytes: number
  hasMore: boolean
  updatedAt?: string
}

export interface TerminalQuery {
  tailBytes?: number
  limit?: number
  before?: number
  after?: number
}

function alignUtf8Start(buf: Buffer, pos: number): number {
  let i = Math.max(0, Math.min(buf.length, pos))
  while (i < buf.length && (buf[i]! & 0xc0) === 0x80) i += 1
  return i
}

function alignUtf8End(buf: Buffer, pos: number): number {
  let i = Math.max(0, Math.min(buf.length, pos))
  if (i < buf.length && (buf[i]! & 0xc0) === 0x80) {
    while (i > 0 && (buf[i]! & 0xc0) === 0x80) i -= 1
  }
  return i
}

function snapToNextLine(buf: Buffer, start: number, end: number): number {
  if (start <= 0 || start >= end) return start
  const maxScan = Math.min(end, start + 256)
  for (let i = start; i < maxScan; i += 1) {
    if (buf[i] === 0x0a && i + 1 < end) return i + 1
  }
  return start
}

export class ActivityLog {
  private readonly logs = new Map<string, TicketLog>()
  private readonly listeners = new Map<string, Set<(ev: ActivityBusEvent) => void>>()
  private readonly terminalBuffers = new Map<string, { buf: Buffer; baseOffset: number; updatedAt?: string }>()
  private seq = 0
  private deltaSeq = 0
  private saveCounter = 0
  private readonly db: DatabaseSync | undefined

  /** With a database the steps survive a restart; without one the log is memory only (tests, tools). */
  constructor(private readonly now: () => Date = () => new Date(), db?: DatabaseSync) {
    this.db = db
    if (db) {
      db.exec(`CREATE TABLE IF NOT EXISTS activity_steps (
        id INTEGER PRIMARY KEY, ticket_id TEXT NOT NULL, seq INTEGER NOT NULL, at TEXT NOT NULL, kind TEXT NOT NULL,
        tool TEXT, summary TEXT NOT NULL, detail TEXT, status TEXT NOT NULL, ms INTEGER)`)
      db.exec('CREATE INDEX IF NOT EXISTS activity_steps_ticket ON activity_steps (ticket_id, seq)')
      // Columns added later: who made a step (model), delegation sub-agents (agents), plus v3 runner metadata.
      const columns = db.prepare('PRAGMA table_info(activity_steps)').all() as Array<{ name: string }>
      const colSet = new Set(columns.map(c => c.name))
      if (!colSet.has('model')) db.exec('ALTER TABLE activity_steps ADD COLUMN model TEXT')
      if (!colSet.has('agents')) db.exec('ALTER TABLE activity_steps ADD COLUMN agents TEXT')
      if (!colSet.has('runner_id')) db.exec('ALTER TABLE activity_steps ADD COLUMN runner_id TEXT')
      if (!colSet.has('session_id')) db.exec('ALTER TABLE activity_steps ADD COLUMN session_id TEXT')
      if (!colSet.has('phase')) db.exec('ALTER TABLE activity_steps ADD COLUMN phase TEXT')
      if (!colSet.has('usage_json')) db.exec('ALTER TABLE activity_steps ADD COLUMN usage_json TEXT')
      const row = db.prepare('SELECT MAX(id) AS a, MAX(seq) AS b FROM activity_steps').get() as { a: number | null; b: number | null }
      this.seq = Math.max(row.a ?? 0, row.b ?? 0)
    }
  }

  private emitBus(ev: ActivityBusEvent): void {
    const specific = this.listeners.get(ev.ticketId)
    if (specific) {
      for (const fn of specific) {
        try { fn(ev) } catch { /* listener error isolated */ }
      }
    }
    const wildcard = this.listeners.get('*')
    if (wildcard) {
      for (const fn of wildcard) {
        try { fn(ev) } catch { /* listener error isolated */ }
      }
    }
  }

  /** 订阅指定工单（或 `'*'` 订阅全局看板变化）的实时事件流。 */
  subscribe(ticketId: string, fn: (ev: ActivityBusEvent) => void): () => void {
    let set = this.listeners.get(ticketId)
    if (!set) {
      set = new Set()
      this.listeners.set(ticketId, set)
    }
    set.add(fn)
    return () => {
      set?.delete(fn)
      if (set && set.size === 0) this.listeners.delete(ticketId)
    }
  }

  private touch(ticketId: string, atIso?: string): void {
    const log = this.log(ticketId)
    log.lastTouchAt = atIso ?? this.now().toISOString()
  }

  emitDelta(ticketId: string, delta: Omit<ActivityDeltaEvent, 'ticketId' | 'seq' | 'at'>): void {
    this.deltaSeq += 1
    const at = this.now().toISOString()
    this.touch(ticketId, at)
    if (delta.kind !== 'status' && delta.kind !== 'usage' && delta.text?.trim()) {
      this.log(ticketId).lastWorkerOutputAt = at
    }
    const full: ActivityDeltaEvent = {
      ticketId,
      seq: this.deltaSeq,
      at,
      ...delta,
    }
    this.emitBus({ ticketId, type: 'delta', delta: full })
  }

  appendTerminal(ticketId: string, chunk: string, stream: 'stdout' | 'stderr' | 'system' = 'stdout'): void {
    if (!chunk) return
    const text = stream === 'stderr' && !chunk.endsWith('\n') ? `[stderr] ${chunk}\n` : chunk
    const addBuf = Buffer.from(text, 'utf8')
    const cur = this.terminalBuffers.get(ticketId) ?? { buf: Buffer.alloc(0), baseOffset: 0 }
    let combined = cur.buf.length > 0 ? Buffer.concat([cur.buf, addBuf]) : addBuf
    let baseOffset = cur.baseOffset
    if (combined.length > MAX_TERMINAL_BYTES) {
      const drop = alignUtf8Start(combined, combined.length - MAX_TERMINAL_BYTES)
      combined = combined.subarray(drop)
      baseOffset += drop
    }
    const at = this.now().toISOString()
    this.terminalBuffers.set(ticketId, { buf: combined, baseOffset, updatedAt: at })
    this.touch(ticketId, at)
    // Host banners and repeated CLI diagnostics on stderr are not advancing the job.
    if (stream === 'stdout' && chunk.trim()) this.log(ticketId).lastWorkerOutputAt = at
  }

  getTerminal(ticketId: string, query?: TerminalQuery): TerminalChunkView {
    const cur = this.terminalBuffers.get(ticketId)
    if (!cur || cur.buf.length === 0) {
      return { text: '', startOffset: cur?.baseOffset ?? 0, endOffset: cur?.baseOffset ?? 0, totalBytes: cur?.baseOffset ?? 0, hasMore: false, ...(cur?.updatedAt ? { updatedAt: cur.updatedAt } : {}) }
    }
    const { buf, baseOffset, updatedAt } = cur
    const totalBytes = baseOffset + buf.length
    const clampChunk = (raw: number | undefined, fallback: number) =>
      Math.max(1024, Math.min(MAX_TERMINAL_CHUNK_BYTES, Number.isFinite(raw) ? Math.floor(raw!) : fallback))

    if (query?.after !== undefined && Number.isFinite(query.after)) {
      const maxBytes = clampChunk(query.limit ?? query.tailBytes, 64 * 1024)
      const relStart = alignUtf8Start(buf, Math.max(0, Math.min(buf.length, Math.floor(query.after) - baseOffset)))
      const relEnd = alignUtf8End(buf, Math.min(buf.length, relStart + maxBytes))
      const text = relEnd > relStart ? buf.subarray(relStart, relEnd).toString('utf8') : ''
      return {
        text,
        startOffset: baseOffset + relStart,
        endOffset: baseOffset + relEnd,
        totalBytes,
        hasMore: relStart > 0,
        ...(updatedAt ? { updatedAt } : {}),
      }
    }

    if (query?.before !== undefined && Number.isFinite(query.before)) {
      const chunkBytes = clampChunk(query.limit ?? query.tailBytes, DEFAULT_TERMINAL_TAIL_BYTES)
      const relEnd = alignUtf8End(buf, Math.max(0, Math.min(buf.length, Math.floor(query.before) - baseOffset)))
      let relStart = alignUtf8Start(buf, Math.max(0, relEnd - chunkBytes))
      if (relStart > 0) relStart = snapToNextLine(buf, relStart, relEnd)
      const text = relEnd > relStart ? buf.subarray(relStart, relEnd).toString('utf8') : ''
      return {
        text,
        startOffset: baseOffset + relStart,
        endOffset: baseOffset + relEnd,
        totalBytes,
        hasMore: relStart > 0,
        ...(updatedAt ? { updatedAt } : {}),
      }
    }

    const chunkBytes = clampChunk(query?.tailBytes ?? query?.limit, DEFAULT_TERMINAL_TAIL_BYTES)
    const relEnd = buf.length
    let relStart = alignUtf8Start(buf, Math.max(0, relEnd - chunkBytes))
    if (relStart > 0) relStart = snapToNextLine(buf, relStart, relEnd)
    const text = relEnd > relStart ? buf.subarray(relStart, relEnd).toString('utf8') : ''
    return {
      text,
      startOffset: baseOffset + relStart,
      endOffset: baseOffset + relEnd,
      totalBytes,
      hasMore: relStart > 0,
      ...(updatedAt ? { updatedAt } : {}),
    }
  }

  private save(ticketId: string, e: ActivityEntry): void {
    if (!this.db) return
    try {
      this.db.prepare('INSERT OR REPLACE INTO activity_steps (id, ticket_id, seq, at, kind, tool, summary, detail, status, ms, model, agents, runner_id, session_id, phase, usage_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(
          e.id, ticketId, e.seq, e.at, e.kind, e.tool ?? null, e.summary, e.detail ?? null, e.status, e.ms ?? null,
          e.model ?? null, e.agents ? JSON.stringify(e.agents) : null,
          e.runnerId ?? null, e.sessionId ?? null, e.phase ?? null, e.usage ? JSON.stringify(e.usage) : null,
        )
      // Keep the newest KEEP_ROWS rows per ticket, pruning periodically to minimize write amplification.
      this.saveCounter += 1
      if (this.saveCounter % 50 === 0) {
        this.db.prepare('DELETE FROM activity_steps WHERE ticket_id = ? AND seq <= (SELECT seq FROM activity_steps WHERE ticket_id = ? ORDER BY seq DESC LIMIT 1 OFFSET ?)')
          .run(ticketId, ticketId, KEEP_ROWS)
      }
    } catch { /* history is best effort; the live log still works */ }
  }

  private rowToEntry(r: Record<string, unknown>, markInterrupted = false): ActivityEntry {
    let usage: ActivityEntry['usage'] | undefined
    if (typeof r.usage_json === 'string' && r.usage_json) {
      try { usage = JSON.parse(r.usage_json) as ActivityEntry['usage'] } catch { /* ignore */ }
    }
    return {
      id: Number(r.id),
      seq: Number(r.seq),
      at: String(r.at),
      kind: r.kind as ActivityKind,
      ...(r.tool ? { tool: String(r.tool) } : {}),
      summary: String(r.summary),
      ...(r.detail ? { detail: String(r.detail) } : {}),
      // A step that was still running when the daemon stopped will never finish.
      status: markInterrupted && r.status === 'running' ? 'error' : (r.status as ActivityStatus),
      ...(r.ms != null ? { ms: Number(r.ms) } : {}),
      ...(r.model ? { model: String(r.model) } : {}),
      ...(r.runner_id ? { runnerId: String(r.runner_id) } : {}),
      ...(r.session_id ? { sessionId: String(r.session_id) } : {}),
      ...(r.phase ? { phase: String(r.phase) as ActivityPhase } : {}),
      ...(usage ? { usage } : {}),
      ...(r.agents ? storedAgents(String(r.agents), markInterrupted && r.status === 'running') : {}),
    }
  }

  private load(ticketId: string): ActivityEntry[] {
    if (!this.db) return []
    try {
      const rows = this.db.prepare('SELECT * FROM activity_steps WHERE ticket_id = ? ORDER BY seq DESC LIMIT ?').all(ticketId, MAX_ENTRIES) as Array<Record<string, unknown>>
      return rows.reverse().map(r => this.rowToEntry(r, true))
    } catch { return [] }
  }

  private log(ticketId: string): TicketLog {
    let log = this.logs.get(ticketId)
    if (!log) {
      log = { ticketId, entries: this.load(ticketId), open: new Map() }
      this.logs.set(ticketId, log)
    }
    return log
  }

  private push(log: TicketLog, entry: Omit<ActivityEntry, 'id' | 'seq' | 'at'>): ActivityEntry {
    this.seq += 1
    const at = this.now().toISOString()
    log.lastTouchAt = at
    const full: ActivityEntry = {
      id: this.seq,
      seq: this.seq,
      at,
      ...(log.runnerId ? { runnerId: log.runnerId } : {}),
      ...(log.sessionId ? { sessionId: log.sessionId } : {}),
      ...entry,
    }
    log.entries.push(full)
    this.save(log.ticketId, full)
    if (log.entries.length > MAX_ENTRIES) log.entries.splice(0, log.entries.length - MAX_ENTRIES)
    this.emitBus({ ticketId: log.ticketId, type: 'step', entry: { ...full } })
    return full
  }

  /** Feed one Pi stdout record. Streams deltas over the bus while persisting finalized steps. */
  record(ticketId: string, event: PiEvent): void {
    const log = this.log(ticketId)
    if (!log.runnerId) log.runnerId = 'pi'
    switch (event.type) {
      case 'message_update': {
        const ae = isObject(event.assistantMessageEvent) ? event.assistantMessageEvent : undefined
        if (!ae) return
        if (ae.type === 'thinking_delta' && typeof ae.delta === 'string' && ae.delta) {
          this.emitDelta(ticketId, { kind: 'thought', runnerId: log.runnerId, ...(log.model ? { model: log.model } : {}), text: ae.delta })
        } else if (ae.type === 'text_delta' && typeof ae.delta === 'string' && ae.delta) {
          this.emitDelta(ticketId, { kind: 'message', runnerId: log.runnerId, ...(log.model ? { model: log.model } : {}), text: ae.delta })
        }
        return
      }
      case 'tool_execution_start': {
        const id = typeof event.toolCallId === 'string' ? event.toolCallId : ''
        const tool = typeof event.toolName === 'string' ? event.toolName : 'tool'
        const summary = tool === 'subagent' ? delegationSummary(event.args) : argsSummary(event.args)
        const agents = tool === 'subagent' ? agentsFromArgs(event.args) : undefined
        const entry = this.push(log, { kind: 'tool', phase: 'tool', tool, summary, status: 'running', ...(log.model ? { model: log.model } : {}), ...(agents ? { agents } : {}) })
        if (id) log.open.set(id, { entry, startedAt: this.now().getTime() })
        return
      }
      case 'tool_execution_end': {
        const id = typeof event.toolCallId === 'string' ? event.toolCallId : ''
        const open = id ? log.open.get(id) : undefined
        const output = tail(resultText(event.result))
        const failed = event.isError === true
        if (output) this.appendTerminal(ticketId, output + '\n', failed ? 'stderr' : 'stdout')
        if (open) {
          log.open.delete(id)
          const at = this.now().toISOString()
          log.lastTouchAt = at
          open.entry.at = at
          open.entry.status = failed ? 'error' : 'done'
          open.entry.ms = Math.max(0, this.now().getTime() - open.startedAt)
          if (output) open.entry.detail = output
          if (open.entry.tool === 'subagent') {
            const final = isObject(event.result) ? parseAgents(event.result.details) : undefined
            open.entry.agents = final ?? settleAgents(open.entry.agents, failed)
          }
          // Move the seq forward so a poller that already saw the start also receives the finished step.
          this.seq += 1
          open.entry.seq = this.seq
          log.entries.splice(log.entries.indexOf(open.entry), 1)
          log.entries.push(open.entry)
          this.save(log.ticketId, open.entry)
          this.emitBus({ ticketId: log.ticketId, type: 'step', entry: { ...open.entry } })
        } else {
          const tool = typeof event.toolName === 'string' ? event.toolName : 'tool'
          this.push(log, { kind: 'tool', phase: 'tool', tool, summary: '', ...(output ? { detail: output } : {}), status: failed ? 'error' : 'done' })
        }
        return
      }
      case 'tool_execution_update': {
        const id = typeof event.toolCallId === 'string' ? event.toolCallId : ''
        const tool = typeof event.toolName === 'string' ? event.toolName : undefined
        const open = id ? log.open.get(id) : undefined
        const note = isObject(event.partialResult) ? tail(resultText(event.partialResult).trim()) : ''
        if (note) {
          this.appendTerminal(ticketId, note.endsWith('\n') ? note : `${note}\n`, 'stdout')
          this.emitDelta(ticketId, {
            kind: 'tool_output',
            ...(log.runnerId ? { runnerId: log.runnerId } : {}),
            ...(tool ? { tool } : {}),
            ...(id ? { callId: id } : {}),
            text: note,
          })
        }
        if (event.toolName !== 'subagent') return
        const agents = isObject(event.partialResult) ? parseAgents(event.partialResult.details) : undefined
        if (!open) return
        const newNote = note !== '' && open.entry.detail !== note
        const newAgents = agents !== undefined && JSON.stringify(agents) !== JSON.stringify(open.entry.agents)
        if (!newNote && !newAgents) return
        if (newNote) open.entry.detail = note
        if (agents !== undefined) open.entry.agents = agents
        this.seq += 1
        open.entry.seq = this.seq
        log.entries.splice(log.entries.indexOf(open.entry), 1)
        log.entries.push(open.entry)
        this.save(log.ticketId, open.entry)
        this.emitBus({ ticketId: log.ticketId, type: 'step', entry: { ...open.entry } })
        return
      }
      case 'message_end': {
        const message = isObject(event.message) ? event.message : undefined
        if (!message || message.role !== 'assistant') return
        if (typeof message.model === 'string' && message.model.trim()) log.model = message.model.trim().slice(0, 120)
        const by = log.model ? { model: log.model } : {}
        const content = Array.isArray(message.content) ? message.content : []
        for (const part of content) {
          if (!isObject(part)) continue
          if (part.type === 'thinking' && typeof part.thinking === 'string' && part.thinking.trim()) {
            this.push(log, { kind: 'think', phase: 'thinking', summary: oneLine(part.thinking), detail: head(part.thinking, THINK_DETAIL_CHARS), status: 'done', ...by })
          } else if (part.type === 'text' && typeof part.text === 'string' && part.text.trim()) {
            this.push(log, { kind: 'say', phase: 'message', summary: oneLine(part.text), detail: head(part.text, MESSAGE_DETAIL_CHARS), status: 'done', ...by })
          }
        }
        return
      }
      case 'agent_settled': {
        // Anything still open will never get its end record; do not leave it spinning.
        for (const { entry } of log.open.values()) {
          entry.status = 'error'
          entry.agents = stopAgents(entry.agents)
          this.save(log.ticketId, entry)
          this.emitBus({ ticketId: log.ticketId, type: 'step', entry: { ...entry } })
        }
        log.open.clear()
        this.push(log, { kind: 'turn', phase: 'turn', summary: '这一轮结束', status: 'done' })
        return
      }
      default:
        return
    }
  }

  /** 为工单绑定当前引擎与外部会话元数据。 */
  setRunnerMeta(ticketId: string, meta: { runnerId?: string; sessionId?: string; model?: string }): void {
    const log = this.log(ticketId)
    if (meta.runnerId) log.runnerId = meta.runnerId
    if (meta.sessionId) log.sessionId = meta.sessionId
    if (meta.model) log.model = meta.model
  }

  recordToolStart(ticketId: string, input: { callId?: string; tool: string; summary: string; runnerId?: string; model?: string }): void {
    const log = this.log(ticketId)
    if (input.runnerId) log.runnerId = input.runnerId
    if (input.model) log.model = input.model
    this.appendTerminal(ticketId, `\n$ [${input.tool}] ${input.summary}\n`, 'system')
    const entry = this.push(log, {
      kind: 'tool',
      phase: 'tool',
      tool: input.tool,
      summary: oneLine(input.summary),
      status: 'running',
      ...(log.model ? { model: log.model } : {}),
    })
    if (input.callId) log.open.set(input.callId, { entry, startedAt: this.now().getTime() })
  }

  recordToolUpdate(ticketId: string, input: { callId?: string; tool?: string; output: string; runnerId?: string }): void {
    const log = this.log(ticketId)
    if (input.runnerId) log.runnerId = input.runnerId
    const chunk = input.output
    if (!chunk) return
    this.appendTerminal(ticketId, chunk, 'stdout')
    this.emitDelta(ticketId, {
      kind: 'tool_output',
      ...(log.runnerId ? { runnerId: log.runnerId } : {}),
      ...(input.tool ? { tool: input.tool } : {}),
      ...(input.callId ? { callId: input.callId } : {}),
      text: tail(chunk, 800),
    })
    const open = input.callId ? log.open.get(input.callId) : undefined
    if (open) {
      open.entry.detail = tail(`${open.entry.detail ?? ''}${chunk}`)
      this.seq += 1
      open.entry.seq = this.seq
      this.emitBus({ ticketId: log.ticketId, type: 'step', entry: { ...open.entry } })
    }
  }

  recordToolEnd(ticketId: string, input: { callId?: string; tool: string; output?: string; failed?: boolean; runnerId?: string }): void {
    const log = this.log(ticketId)
    if (input.runnerId) log.runnerId = input.runnerId
    const open = input.callId ? log.open.get(input.callId) : undefined
    const output = input.output ? tail(input.output) : ''
    const failed = input.failed === true
    if (output) this.appendTerminal(ticketId, output.endsWith('\n') ? output : `${output}\n`, failed ? 'stderr' : 'stdout')
    if (open) {
      log.open.delete(input.callId!)
      const at = this.now().toISOString()
      log.lastTouchAt = at
      open.entry.at = at
      open.entry.status = failed ? 'error' : 'done'
      open.entry.ms = Math.max(0, this.now().getTime() - open.startedAt)
      if (output) open.entry.detail = output
      this.seq += 1
      open.entry.seq = this.seq
      log.entries.splice(log.entries.indexOf(open.entry), 1)
      log.entries.push(open.entry)
      this.save(log.ticketId, open.entry)
      this.emitBus({ ticketId: log.ticketId, type: 'step', entry: { ...open.entry } })
    } else {
      this.push(log, {
        kind: 'tool',
        phase: 'tool',
        tool: input.tool,
        summary: oneLine(output || `${input.tool} ${failed ? '失败' : '完成'}`),
        ...(output ? { detail: output } : {}),
        status: failed ? 'error' : 'done',
      })
    }
  }

  recordUser(ticketId: string, text: string, meta?: { mode?: 'initial' | 'follow_up' | 'steer' | 'reply'; runnerId?: string }): ActivityEntry | undefined {
    const cleaned = text.trim()
    if (!cleaned) return undefined
    const log = this.log(ticketId)
    if (meta?.runnerId) log.runnerId = meta.runnerId
    const nowMs = this.now().getTime()
    // 5 秒内相同原文防重（覆盖调度层与多端投递并发写入）
    const recentUser = [...log.entries].reverse().slice(0, 6).find(e => e.kind === 'user')
    if (recentUser) {
      const prevText = (recentUser.detail ?? recentUser.summary).trim()
      const prevMs = Date.parse(recentUser.at)
      if (prevText === cleaned && (!Number.isFinite(prevMs) || Math.abs(nowMs - prevMs) < 5_000)) {
        return recentUser
      }
    }
    this.appendTerminal(ticketId, `\n> [你] ${oneLine(cleaned, 200)}\n`, 'system')
    return this.push(log, {
      kind: 'user',
      phase: 'user',
      tool: meta?.mode ?? 'reply',
      summary: oneLine(cleaned),
      detail: head(cleaned, MESSAGE_DETAIL_CHARS),
      status: 'done',
    })
  }

  recordDiff(ticketId: string, files: string[], summary?: string, meta?: { runnerId?: string }): void {
    const log = this.log(ticketId)
    if (meta?.runnerId) log.runnerId = meta.runnerId
    const cleanFiles = files.map(f => f.trim()).filter(Boolean).slice(0, 40)
    const headline = summary?.trim() || (cleanFiles.length > 0 ? `变更 ${cleanFiles.length} 个文件：${cleanFiles.slice(0, 4).join('、')}` : '工作区文件已更新')
    this.push(log, {
      kind: 'tool',
      phase: 'diff',
      tool: 'file_change',
      summary: oneLine(headline),
      ...(cleanFiles.length > 0 ? { detail: cleanFiles.join('\n') } : {}),
      status: 'done',
    })
  }

  recordThought(ticketId: string, text: string, meta?: { runnerId?: string; model?: string }): void {
    if (!text.trim()) return
    const log = this.log(ticketId)
    if (meta?.runnerId) log.runnerId = meta.runnerId
    if (meta?.model) log.model = meta.model
    this.push(log, {
      kind: 'think',
      phase: 'thinking',
      summary: oneLine(text),
      detail: head(text, THINK_DETAIL_CHARS),
      status: 'done',
      ...(log.model ? { model: log.model } : {}),
    })
  }

  recordSay(ticketId: string, text: string, meta?: { runnerId?: string; model?: string }): void {
    if (!text.trim()) return
    const log = this.log(ticketId)
    if (meta?.runnerId) log.runnerId = meta.runnerId
    if (meta?.model) log.model = meta.model
    this.appendTerminal(ticketId, `\n${text.trim()}\n`, 'stdout')
    this.push(log, {
      kind: 'say',
      phase: 'message',
      summary: oneLine(text),
      detail: head(text, MESSAGE_DETAIL_CHARS),
      status: 'done',
      ...(log.model ? { model: log.model } : {}),
    })
  }

  recordUsage(ticketId: string, usage: { inputTokens?: number; cachedTokens?: number; outputTokens?: number; costUsd?: number }, meta?: { runnerId?: string; model?: string }): void {
    const log = this.log(ticketId)
    if (meta?.runnerId) log.runnerId = meta.runnerId
    if (meta?.model) log.model = meta.model
    this.emitDelta(ticketId, {
      kind: 'usage',
      ...(log.runnerId ? { runnerId: log.runnerId } : {}),
      ...(log.model ? { model: log.model } : {}),
      usage,
    })
  }

  /** Note something the host did to the worker (start, wake, stop), so the log explains gaps. */
  note(ticketId: string, summary: string): void {
    this.push(this.log(ticketId), { kind: 'turn', summary, status: 'done' })
  }

  /** A ticket goal's check or push, as a step of its own. */
  goal(ticketId: string, summary: string, detail: string, status: 'done' | 'error'): void {
    this.push(this.log(ticketId), { kind: 'goal', summary: oneLine(summary), ...(detail.trim() ? { detail: head(detail) } : {}), status })
  }

  list(ticketId: string, after = 0, limit = 120, before = 0): ActivityView {
    const log = this.logs.get(ticketId) ?? (this.db ? this.log(ticketId) : undefined)
    if (!log) return { items: [], last: 0, hasMore: false }
    const clampedLimit = Math.max(1, Math.min(MAX_ENTRIES, limit))
    const lastSeq = log.entries.reduce((max, entry) => Math.max(max, entry.seq), 0)
    const lastEntry = log.entries[log.entries.length - 1]
    const termAt = this.terminalBuffers.get(ticketId)?.updatedAt
    const updatedAt = [lastEntry?.at, log.lastTouchAt, termAt]
      .filter((v): v is string => Boolean(v))
      .sort()
      .at(-1)

    // 按需向前加载更早历史步进（支持跨出内存 300 条窗口直接查 SQLite 历史表）
    if (before > 0) {
      let items: ActivityEntry[] = []
      let hasMore = false
      if (this.db) {
        try {
          const rows = this.db.prepare('SELECT * FROM activity_steps WHERE ticket_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?')
            .all(ticketId, before, clampedLimit + 1) as Array<Record<string, unknown>>
          hasMore = rows.length > clampedLimit
          items = rows.slice(0, clampedLimit).reverse().map(r => this.rowToEntry(r, false))
        } catch {
          const older = log.entries.filter(entry => entry.seq < before)
          hasMore = older.length > clampedLimit
          items = older.slice(-clampedLimit).map(entry => ({ ...entry }))
        }
      } else {
        const older = log.entries.filter(entry => entry.seq < before)
        hasMore = older.length > clampedLimit
        items = older.slice(-clampedLimit).map(entry => ({ ...entry }))
      }
      const oldestSeq = items[0]?.seq
      return {
        items,
        last: lastSeq,
        hasMore,
        ...(oldestSeq !== undefined ? { oldestSeq } : {}),
        ...(updatedAt ? { updatedAt } : {}),
      }
    }

    const newer = log.entries.filter(entry => entry.seq > after)
    const items = newer.slice(-clampedLimit)
    const oldestSeq = items[0]?.seq
    let hasMore = false
    if (after === 0 && oldestSeq !== undefined) {
      hasMore = log.entries.length > items.length
      if (!hasMore && this.db) {
        try {
          const row = this.db.prepare('SELECT 1 FROM activity_steps WHERE ticket_id = ? AND seq < ? LIMIT 1').get(ticketId, oldestSeq)
          hasMore = Boolean(row)
        } catch { /* ignore */ }
      }
    }
    return {
      items: items.map(entry => ({ ...entry })),
      ...(log.lastWorkerOutputAt ? { lastWorkerOutputAt: log.lastWorkerOutputAt } : {}),
      last: lastSeq,
      hasMore,
      ...(oldestSeq !== undefined ? { oldestSeq } : {}),
      ...(updatedAt ? { updatedAt } : {}),
    }
  }

  forget(ticketId: string): void {
    this.logs.delete(ticketId)
    this.terminalBuffers.delete(ticketId)
    try { this.db?.prepare('DELETE FROM activity_steps WHERE ticket_id = ?').run(ticketId) } catch { /* best effort */ }
  }
}
