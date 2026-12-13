/** Local projection of explicit feedback and selected failure signals. Never stores event payloads. */
import type { DatabaseSync, StatementSync } from 'node:sqlite'
import type { EventInput } from './events.ts'

import type { SystemIssue } from '../shared/system-issues.ts'
export type { SystemIssue } from '../shared/system-issues.ts'

export class SystemIssueInputError extends Error {
  constructor() {
    super('请用 1–240 字的单行描述，不要包含密钥、原始日志或聊天记录。')
  }
}

// Reject likely credentials and pasted transcripts rather than storing a partly masked original.
const credential = /(?:bearer\s+\S|(?:authorization|cookie|password|passwd|secret|token|api[-_ ]?key|密码|口令|令牌|密钥)["']?\s*[:=]|-----BEGIN|(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA)[a-z\d_-]{4,}|[a-z\d_+/=-]{30,}|[a-z]+:\/\/\S+)/i
const transcript = /(?:^|\s)(?:user|assistant|system|developer|用户|助手|系统)\s*[:：]|\[(?:ERROR|INFO|WARN|DEBUG|TRACE)\]|^\s*(?:\{|\[|Traceback|at\s+\S+\s+\(|\d{4}-\d\d-\d\d[T ]\d\d:)|\x60{3}/i

export function validateSystemIssueDescription(description: string): string {
  if (typeof description !== 'string' || description.length > 240 || /[\p{Cc}\p{Zl}\p{Zp}\u200b\u202a-\u202e\u2066-\u2069]/u.test(description)) {
    throw new SystemIssueInputError()
  }
  const text = description.trim().replace(/\s+/gu, ' ')
  const normalized = text.normalize('NFKC')
  if (!text || credential.test(normalized) || transcript.test(normalized)) throw new SystemIssueInputError()
  return text
}

// Only exact, structured failure codes. No inference from text, model output, warning level alone or arbitrary plugin keys.
const failures = new Map([
  ['system.backup', '系统状态备份失败'],
  ['system.launcher', '执行器启动配置异常'],
  ['director.model_failed', '助手模型调用失败'],
  ['director.stale_turn_swept', '助手会话超时，运行锁已回收'],
  ['director.feishu_send_failed', '助手回复未能发送到飞书'],
  ['director.wechat_send_failed', '助手回复未能发送到微信'],
  ['director.qq_send_failed', '助手回复未能发送到 QQ'],
  ['scheduler.failed', '定时任务执行失败'],
  ['project.direct_snapshot_failed', '项目快照创建失败'],
  ['assessor.failed', '受理判断调用失败'],
  ['email.failed', '邮件通道操作失败'],
  ['feishu.send_failed', '飞书消息发送失败'],
  ['wechat.failed', '微信通道操作失败'],
  ['ticket.stalled.queue_stalled', '任务排队长时间无进展'],
  ['ticket.stalled.launch_stalled', '任务启动长时间无进展'],
  ['ticket.stalled.progress_stalled', '任务执行长时间无进展'],
])

function failureKind(event: Pick<EventInput, 'kind' | 'level' | 'data'>): string | undefined {
  if (event.level !== 'warn' && event.level !== 'error') return
  if (event.kind === 'system.launcher' && event.level !== 'error') return // warn means repaired
  if (event.kind === 'ticket.stalled') {
    const data = event.data as { reason?: unknown; diagnosticOnly?: unknown } | undefined
    if (data?.diagnosticOnly !== true || typeof data.reason !== 'string') return
    return 'ticket.stalled.' + data.reason
  }
  if (!event.kind.startsWith('ticket.stalled.')) return event.kind
}

function toIssue(row: Record<string, unknown>): SystemIssue {
  return {
    id: Number(row.id), source: row.source === 'user' ? 'user' : 'system',
    kind: String(row.kind), description: String(row.description), count: Number(row.occurrences),
    firstAt: String(row.first_at), lastAt: String(row.last_at), resolved: row.resolved === 1,
  }
}

export class SystemIssueStore {
  private readonly upsert: StatementSync

  constructor(private readonly db: DatabaseSync, private readonly now: () => Date = () => new Date()) {
    db.exec('CREATE TABLE IF NOT EXISTS system_issues (' +
      'id INTEGER PRIMARY KEY, source TEXT NOT NULL, kind TEXT NOT NULL, description TEXT NOT NULL, ' +
      'fingerprint TEXT NOT NULL UNIQUE, occurrences INTEGER NOT NULL, first_at TEXT NOT NULL, ' +
      'last_at TEXT NOT NULL, resolved INTEGER NOT NULL DEFAULT 0);' +
      'CREATE INDEX IF NOT EXISTS system_issues_order ON system_issues(resolved, last_at DESC, id DESC)')
    this.upsert = db.prepare('INSERT INTO system_issues (source,kind,description,fingerprint,occurrences,first_at,last_at) ' +
      'VALUES (?,?,?,?,1,?,?) ON CONFLICT(fingerprint) DO UPDATE SET occurrences=occurrences+1, ' +
      'last_at=max(last_at,excluded.last_at), resolved=0 RETURNING *')
  }

  report(description: string): SystemIssue {
    const text = validateSystemIssueDescription(description)
    const at = this.now().toISOString()
    const key = 'user:' + text.normalize('NFKC').toLowerCase()
    return toIssue(this.upsert.get('user', 'feedback', text, key, at, at)!)
  }

  observe(event: Pick<EventInput, 'kind' | 'level' | 'data'> & { at: string }): void {
    const kind = failureKind(event)
    if (!kind) return
    const label = failures.get(kind)
    if (label) this.upsert.get('system', kind, label, 'system:' + kind, event.at, event.at)
  }

  list(opts: { limit?: number; offset?: number; resolved?: boolean } = {}): SystemIssue[] {
    const limit = Number.isFinite(opts.limit) ? Math.max(1, Math.min(500, Math.trunc(opts.limit!))) : 100
    const offset = Number.isSafeInteger(opts.offset) && opts.offset! > 0 ? opts.offset! : 0
    const where = opts.resolved === undefined ? '' : ' WHERE resolved = ?'
    const params = opts.resolved === undefined ? [] : [Number(opts.resolved)]
    return this.db.prepare('SELECT * FROM system_issues' + where + ' ORDER BY resolved, last_at DESC, id DESC LIMIT ? OFFSET ?')
      .all(...params, limit, offset).map(toIssue)
  }

  count(resolved?: boolean): number {
    const row = resolved === undefined ? this.db.prepare('SELECT COUNT(*) AS n FROM system_issues').get()
      : this.db.prepare('SELECT COUNT(*) AS n FROM system_issues WHERE resolved = ?').get(Number(resolved))
    return Number(row?.n ?? 0)
  }

  setResolved(id: number, resolved: boolean, expectedCount?: number): SystemIssue | undefined {
    const row = this.db.prepare('UPDATE system_issues SET resolved = ? WHERE id = ? AND (? IS NULL OR occurrences = ?) RETURNING *')
      .get(Number(resolved), id, expectedCount ?? null, expectedCount ?? null)
    return row && toIssue(row)
  }
}
