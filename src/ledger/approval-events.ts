import type { DatabaseSync } from 'node:sqlite'
import type { ApprovalDetails } from '../shared/approval-events.ts'

const kinds = [
  'director.precheck_blocked', 'director.confirm_requested', 'director.confirm_rejected',
  'director.confirm_invalidated', 'director.confirm_approved',
]

// Only canonical operation identifiers go to the client. In particular, never guess a
// plugin's label from its name, a confirmation summary, or arbitrary tool arguments.
const actions = new Map([
  ['dispatch_ticket', '派发任务'], ['workbench_handoff', '移交任务'], ['workbench_steer', '调整任务'],
  ['ticket_reply', '回复任务'], ['ticket_stop', '停止任务'], ['ticket_retry', '重试任务'],
  ['ticket_delete', '删除任务'], ['tickets_batch_delete', '批量删除任务'],
  ['project_delete', '删除项目'], ['project_restore', '恢复项目'], ['project_snapshot_delete', '删除项目快照'],
  ['project_github_sync', '同步 GitHub 项目'], ['settings_update', '更新配置'], ['budget_update', '更新预算'],
  ['host_exec', '执行主机命令'], ['host_write_file', '写入文件'], ['host_edit_file', '编辑文件'],
  ['host_kill_process', '停止进程'], ['ssh_exec', '执行远程命令'], ['service_control', '管理服务'],
  ['mcp_call_tool', '调用 MCP 工具'], ['followup_set', '设置续接'], ['followup_cancel', '取消续接'],
  ['email_send', '发送邮件'], ['wechat_send', '发送微信消息'], ['system_backup', '备份系统'],
  ['secret_request_decide', '处理密钥申请'], ['ticket_secrets_set', '调整任务授权'], ['secret_manage', '管理密钥'],
])
const rules = new Map([
  ['READ_ONLY_TURN', '本轮只读，不执行写入或派发。'],
  ['STALE_APPROVAL_VERSION_CHANGED', '目标或版本已变化，请重新核对。'],
  ['MISSING_PRECONDITION_EVIDENCE', '缺少前置验证结果，请先补齐。'],
  ['DUPLICATE_FAILED_ATTEMPT', '相同操作已失败，请先检查原因。'],
])

function describe(row: Record<string, unknown>): { status: ApprovalDetails['status']; reason: string } {
  switch (row.kind) {
    case 'director.precheck_blocked':
      return { status: 'blocked', reason: rules.get(String(row.code)) ?? '未通过执行前检查。' }
    case 'director.confirm_requested':
      return { status: 'requested', reason: '已发起确认，当时尚未执行。' }
    case 'director.confirm_rejected':
      return { status: 'rejected', reason: '用户取消了这次操作。' }
    case 'director.confirm_invalidated':
      return { status: 'invalidated', reason: '批准后复核未通过，原确认已失效。' }
    case 'director.confirm_approved':
      if (row.partial === 'true') return { status: 'partial', reason: '已批准，部分步骤失败。' }
      if (row.ok === 'true') return { status: 'succeeded', reason: '已批准并执行成功。' }
      if (row.ok === 'false') return { status: 'failed', reason: '已批准，但执行失败。' }
      return { status: 'unknown', reason: '已批准，未记录执行结果。' }
    default:
      throw new Error('Unrecognized approval event')
  }
}

/** Filter BEFORE limiting. Only pull fixed metadata from SQLite, not event text or payloads. */
export function approvalEvents(db: DatabaseSync, limit: number, before?: number) {
  const rows = db.prepare(`
    WITH audit AS (
      SELECT id, at, kind, CASE WHEN json_valid(data) THEN data ELSE '{}' END AS meta
      FROM events WHERE kind IN (${kinds.map(() => '?').join(',')}) ${before === undefined ? '' : 'AND id < ?'}
      ORDER BY id DESC LIMIT ?
    )
    SELECT id, at, kind, json_extract(meta, '$.actionId') AS ref,
      json_extract(meta, '$.toolName') AS tool, json_extract(meta, '$.code') AS code,
      json_type(meta, '$.ok') AS ok, json_type(meta, '$.partialFailure') AS partial
    FROM audit ORDER BY id DESC
  `).all(...kinds, ...(before === undefined ? [] : [before]), limit + 1)
  const items = rows.slice(0, limit).map(row => {
    const { status, reason } = describe(row)
    const approval: ApprovalDetails = { status }
    if (typeof row.tool === 'string' && actions.has(row.tool)) approval.tool = row.tool
    if (status === 'blocked') {
      if (typeof row.code === 'string' && rules.has(row.code)) approval.rule = row.code
    } else if (typeof row.ref === 'string' && /^[A-HJ-NP-Z2-9]{4}$/.test(row.ref)) {
      approval.reference = row.ref
    }
    const label = approval.tool ? actions.get(approval.tool) : '其他操作'
    const level = ['requested', 'rejected', 'succeeded'].includes(status) ? 'info' : 'warn'
    return { id: Number(row.id), at: String(row.at), kind: String(row.kind), level, text: label + '：' + reason, approval }
  })
  return { items, ...(rows.length > limit ? { nextBefore: items.at(-1)?.id } : {}) }
}
