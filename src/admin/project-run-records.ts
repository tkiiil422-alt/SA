/** Read-only projection of the existing ticket lifecycle. No second journal or dependence on event retention. */
import { latestAssignment, type TicketOutcome } from '../core/model.ts'
import { ticketStage, type TicketStage } from '../core/stage.ts'
import type { GoalService } from '../goal/service.ts'
import { plainTitle } from '../infra/text.ts'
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
export function readProjectRuns(repo: SqliteRepositories, query: ProjectRunQuery): ProjectRunPage {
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
    return [{
      ticketId: ticket.id, title: ticket.title, dispatchedAt: assignment.createdAt,
      deliveredAt: assignment.deliveredAt, stage: ticketStage(ticket),
      endedAt: ticket.ended?.at ?? null, outcome: ticket.ended?.outcome,
    }]
  })
  return { rows, hasMore: keys.length > query.limit }
}

const labels: Record<ProjectRunStatus, string> = {
  dispatched: '已派发', running: '执行中', waiting: '等待中', completed: '执行完成',
  partial: '部分完成', stopped: '已停止', failed: '失败', unverified: '未验收',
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

type RunResult = [ProjectRunStatus, string]

function describeRun(row: ProjectRunRow, goals?: Pick<GoalService, 'view'>): RunResult {
  const { stage, outcome } = row
  if (outcome === 'stopped') return ['stopped', '任务已停止，未完成验收']
  if (outcome === 'dropped') return ['stopped', '任务已撤下，未验收']
  if (outcome === 'closed') return ['stopped', '已关闭，未合并']
  if (stage.stage === 'working') return stage.action === 'queued'
    ? ['dispatched', '等待执行器启动'] : ['running', '执行器正在处理']
  if (stage.stage === 'person' && stage.action === 'delivery') return ['failed', '消息未能送达执行器，可重试']

  // Historical host-run exit codes only. Never run Git, rescan the workspace, infer success
  // from report prose or count a previous attempt's checks as evidence for this one.
  const goal = goals?.view(row.ticketId)
  const check = goal?.last
  if (check?.kind === 'check' && check.at >= row.dispatchedAt
    && (!row.deliveredAt || check.at >= row.deliveredAt)
    && (!row.endedAt || check.at <= row.endedAt) && check.commands.length) {
    const total = check.commands.length
    const passed = check.commands.filter(c => c.code === 0).length
    if (passed < total) return [
      passed ? 'partial' : 'failed',
      `当次 ${passed}/${total} 项检查通过，${total - passed} 项未通过`,
    ]
    if (row.endedAt && goal?.status === 'met' && check.met) {
      return ['completed', `当次 ${passed} 项命令检查通过`]
    }
    if (!check.met) return ['partial', `当次 ${passed} 项命令检查通过，目标仍有缺项`]
  }

  if (stage.stage === 'person' && stage.action === 'failed') return ['failed', '执行失败，等待重试']
  if (stage.stage === 'person' && stage.action === 'review') return ['waiting', '已提交结果，等待复核']
  if (stage.stage === 'person') return ['waiting', '需要补充信息或确认']
  if (stage.stage === 'idle') return ['waiting', '等待后续指示']
  return ['unverified', outcome === 'merged' ? '已合并，缺少当次命令检查记录' : '执行已结束，缺少当次命令检查记录']
}

export function projectRunRecord(row: ProjectRunRow, goals?: Pick<GoalService, 'view'>, redact?: (text: string) => string): ProjectRunRecord {
  const [status, result] = describeRun(row, goals)
  return {
    id: row.ticketId, ticketId: row.ticketId, title: safeTitle(row.title, redact),
    dispatchedAt: row.dispatchedAt, endedAt: row.endedAt, status, statusLabel: labels[status], result,
  }
}
