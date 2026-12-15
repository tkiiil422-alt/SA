/** Read-only projection of the existing ticket lifecycle. No second journal or dependence on event retention. */
import { latestAssignment, type Ticket, type TicketOutcome } from '../core/model.ts'
import { ticketStage, type TicketStage } from '../core/stage.ts'
import type { GoalService } from '../goal/service.ts'
import { plainTitle } from '../infra/text.ts'
import type { Ledger } from '../ledger/ledger.ts'
import { validateSystemIssueDescription } from '../ledger/system-issues.ts'
import type { ProjectRunRecord, ProjectRunStatus } from '../shared/api-types.ts'
import type { SqliteRepositories } from '../store/sqlite.ts'
import { AdminError } from './host.ts'

export interface ProjectRunQuery {
  projectId: string
  limit: number
  after?: { at: string; id: string }
}

interface ProjectRunRow {
  ticketId: string
  title: string
  dispatchedAt: string
  endedAt: string | null
  deliveredAt?: string
  stage: TicketStage
  outcome?: TicketOutcome
  runnerId?: string
  costUsd?: number
}

export interface ProjectRunPage {
  rows: ProjectRunRow[]
  hasMore: boolean
}

/**
 * The last assignment is the dispatch, even while queued. A retry/reopen supersedes the prior
 * attempt on the same ticket. Never manufacture dates from the ticket's created/updated timestamps
 * or reconstruct deleted tickets from the audit log. Fetch only this page's domain aggregates.
 */
export function readProjectRuns(
  repo: SqliteRepositories,
  query: ProjectRunQuery,
  opts?: { ledger?: Pick<Ledger, 'ticketTotals'>; getRunnerId?: (ticket: Ticket) => string | undefined },
): ProjectRunPage {
  if (!repo.db.prepare('SELECT 1 FROM projects WHERE id = ?').get(query.projectId)) {
    throw new AdminError('not_found', '找不到这个项目。', 404)
  }
  const at = query.after?.at ?? null
  const keys = repo.db.prepare(`
    WITH runs AS (
      SELECT t.id, COALESCE(t.value ->> '$.ended.at', t.value ->> '$.assignments[#-1].createdAt') AS activity
      FROM ticket_projects p JOIN tickets t ON t.id = p.ticket_id
      WHERE p.project_id = ? AND (t.value ->> '$.assignments[#-1].createdAt') > ''
    )
    SELECT id FROM runs
    WHERE ? IS NULL OR activity < ? OR (activity = ? AND id > ?)
    ORDER BY activity DESC, id ASC LIMIT ?
  `).all(query.projectId, at, at, at, query.after?.id ?? '', query.limit + 1)
  const rows = keys.slice(0, query.limit).flatMap(({ id }): ProjectRunRow[] => {
    const ticket = repo.tickets.get(String(id))
    const assignment = ticket && latestAssignment(ticket)
    if (!ticket || !assignment) return []
    const costUsd = opts?.ledger ? opts.ledger.ticketTotals(ticket.id).usd : undefined
    const runnerId = opts?.getRunnerId?.(ticket)
    return [{
      ticketId: ticket.id,
      title: ticket.title,
      dispatchedAt: assignment.createdAt,
      deliveredAt: assignment.deliveredAt,
      stage: ticketStage(ticket),
      endedAt: ticket.ended?.at ?? null,
      outcome: ticket.ended?.outcome,
      ...(runnerId ? { runnerId } : {}),
      ...(typeof costUsd === 'number' && costUsd > 0 ? { costUsd } : {}),
    }]
  })
  return { rows, hasMore: keys.length > query.limit }
}

const labels: Record<ProjectRunStatus, string> = {
  dispatched: '已派发',
  running: '执行中',
  waiting: '待确认',
  completed: '已验收',
  partial: '部分通过',
  stopped: '已停止',
  failed: '执行失败',
  unverified: '待验收',
}

const RUNNER_LABEL: Record<string, string> = {
  pi: 'Pi（宿主机）',
  codex: 'Codex',
  claude: 'Claude Code',
  opencode: 'OpenCode',
  agy: 'AGY',
  script: '脚本',
}

function runnerDisplayLabel(runnerId?: string): string | undefined {
  if (!runnerId) return undefined
  return RUNNER_LABEL[runnerId] ?? runnerId
}

function formatDuration(startIso: string, endIso: string | null): { sec?: number; text?: string } {
  const startMs = Date.parse(startIso)
  const endMs = endIso ? Date.parse(endIso) : NaN
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) return {}
  const sec = Math.max(0, Math.round((endMs - startMs) / 1000))
  if (sec < 60) return { sec, text: `${sec}秒` }
  const mins = Math.floor(sec / 60)
  const remSec = sec % 60
  if (mins < 60) return { sec, text: remSec > 0 ? `${mins}分${remSec}秒` : `${mins}分钟` }
  const hrs = Math.floor(mins / 60)
  const remMin = mins % 60
  return { sec, text: remMin > 0 ? `${hrs}小时${remMin}分` : `${hrs}小时` }
}

// Redact before clipping. Reuse the one-line credential/log guard and never recover
// a title from the original instruction when the stored title cannot safely be shown.
function safeTitle(raw: string, redact?: (value: string) => string): string {
  const hidden = '任务标题已隐藏'
  try {
    const line = (redact ? redact(raw) : raw).trim().split(/\r?\n/, 1)[0] ?? ''
    if (/(?:密码|口令|密钥|令牌|凭证|私钥|验证码|authorization|cookie|bearer|api[-_ ]?key|token|password|passwd|secret)\s*(?:是|为|[:=：]|\s+\S)|\b(?:sak_|ghs_|sk-)\S+/i.test(line.normalize('NFKC'))) return hidden
    return plainTitle(validateSystemIssueDescription(line), 40) || hidden
  } catch { return hidden }
}

type AcceptanceMode = 'manual' | 'ai' | 'command' | null
type RunResult = [ProjectRunStatus, string, AcceptanceMode]

function describeRun(row: ProjectRunRow, goals?: Pick<GoalService, 'view'>): RunResult {
  const { stage, outcome } = row
  if (outcome === 'stopped') return ['stopped', '任务已手动停止，未进入验收', null]
  if (outcome === 'dropped') return ['stopped', '任务已取消执行', null]
  if (outcome === 'closed') return ['stopped', '任务已结束，代码改动未合并', null]
  if (stage.stage === 'working') {
    return stage.action === 'queued'
      ? ['dispatched', '任务已派发，正在等待执行引擎启动', null]
      : ['running', '执行引擎正在处理中', null]
  }
  if (stage.stage === 'person' && stage.action === 'delivery') return ['failed', '消息未能送达执行引擎，可点击重试', null]

  // Historical host-run exit codes or explicit AI/manual acceptance records. Never run Git,
  // rescan the workspace, infer success from report prose or leak private prompt/report strings.
  const goal = goals?.view(row.ticketId)
  const check = goal?.last
  if (check?.kind === 'manual' && check.at >= row.dispatchedAt && goal?.status === 'met' && check.met) {
    return ['completed', '人工已确认验收通过', 'manual']
  }
  if (check?.kind === 'ai' && check.at >= row.dispatchedAt) {
    if (goal?.status === 'met' && check.met) return ['completed', 'AI 自动验收已通过', 'ai']
    if (!check.met) return ['partial', 'AI 自动验收未通过，请查看缺项后重试或人工确认', 'ai']
  }
  if (check?.kind === 'check' && check.at >= row.dispatchedAt
    && (!row.deliveredAt || check.at >= row.deliveredAt)
    && (!row.endedAt || check.at <= row.endedAt) && check.commands.length) {
    const total = check.commands.length
    const passed = check.commands.filter(c => c.code === 0).length
    if (passed < total) return [
      passed ? 'partial' : 'failed',
      `当次 ${passed}/${total} 项检查通过，${total - passed} 项未通过`,
      'command',
    ]
    if (row.endedAt && goal?.status === 'met' && check.met) {
      return ['completed', `当次 ${passed} 项命令检查通过`, 'command']
    }
    if (!check.met) return ['partial', `当次 ${passed} 项命令检查通过，目标仍有缺项`, 'command']
  }

  if (stage.stage === 'person' && stage.action === 'failed') return ['failed', '执行遇到异常已停下，请查看详情或重试', null]
  if (stage.stage === 'person' && stage.action === 'review') return ['waiting', '已提交执行结果，等待你复核确认', null]
  if (stage.stage === 'person') return ['waiting', '需要你补充信息或确认后继续', null]
  if (stage.stage === 'idle') return ['waiting', '已就绪，等待后续指令', null]
  return [
    'unverified',
    outcome === 'merged'
      ? '代码已合并，等待验收（可点击 AI 验收或人工通过）'
      : '执行已结束，等待验收（可点击 AI 验收或人工通过）',
    null,
  ]
}

export function projectRunRecord(row: ProjectRunRow, goals?: Pick<GoalService, 'view'>, redact?: (text: string) => string): ProjectRunRecord {
  const [status, result, acceptanceMode] = describeRun(row, goals)
  const dur = formatDuration(row.dispatchedAt, row.endedAt)
  const runnerLabel = runnerDisplayLabel(row.runnerId)
  const canAccept = Boolean(
    row.endedAt
    && (row.outcome === 'completed' || row.outcome === 'merged')
    && status !== 'completed',
  )
  return {
    id: row.ticketId,
    ticketId: row.ticketId,
    title: safeTitle(row.title, redact),
    dispatchedAt: row.dispatchedAt,
    endedAt: row.endedAt,
    status,
    statusLabel: labels[status],
    result,
    ...(row.runnerId ? { runnerId: row.runnerId } : {}),
    ...(runnerLabel ? { runnerLabel } : {}),
    ...(dur.sec !== undefined ? { durationSec: dur.sec } : {}),
    ...(dur.text ? { durationText: dur.text } : {}),
    ...(row.costUsd !== undefined && row.costUsd > 0 ? { costUsd: row.costUsd } : {}),
    ...(canAccept ? { canAccept } : {}),
    ...(acceptanceMode !== null ? { acceptanceMode } : {}),
  }
}
