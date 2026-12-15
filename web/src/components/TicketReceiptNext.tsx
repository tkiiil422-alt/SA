import type { DeliveryReceipt } from '../../../src/shared/api-types.ts'

type Detail = {
  id: string
  status: string
  outcome?: string
  updatedAt?: string
  needsPerson?: boolean
  attention?: unknown
  receipt?: DeliveryReceipt
  goal?: { last?: { at?: string; kind?: string; commands?: { code: number }[] } }
}

// Execution outcome and acceptance are independent. Only describe the server's
// receipt, never promote historical records or a zero exit code to fresh proof.
export function receiptGap(id: string, ticket?: Detail) {
  const r = ticket?.receipt
  if (!ticket || !id || ticket.id !== id || ticket.status !== 'ended'
      || (ticket.outcome !== 'completed' && ticket.outcome !== 'merged')
      || !r || r.ticketId !== id || !['pending', 'partial', 'failed'].includes(r.status)
      || !Array.isArray(r.criteria) || !Array.isArray(r.evidences) || !Array.isArray(r.pendingItems)) return
  const required = r.criteria.filter(c => c.required)
  const pending = required.filter(c => c.status === 'pending')
  const failed = required.filter(c => c.status === 'failed')
  const historical = pending.filter(c => r.evidences.some(e => e.criterionId === c.id)).length
  const last = ticket.goal?.last
  const zero = last?.kind === 'check' && !!last.commands?.length && last.commands.every(c => c.code === 0)
  const label = r.status === 'failed' ? '验收未通过' : r.status === 'partial' ? '部分通过' : '待验收'
  const decision = r.needsDecision || ticket.needsPerson || !!ticket.attention
  // Only generated numeric IDs or ordinals. Do not paste commands, criterion
  // text, reports, evidence details or a custom identifier into the next turn.
  const list = (items: typeof required) => items.slice(0, 8).map(c =>
    /^c[1-9]\d{0,5}$/.test(c.id) ? c.id : '第 ' + (r.criteria.indexOf(c) + 1) + ' 项',
  ).join('、') + (items.length > 8 ? '等 ' + items.length + ' 项' : '')
  const version = Number.isSafeInteger(r.contractVersion) ? ' v' + r.contractVersion : ''
  const gaps = [pending.length ? '缺证据：' + list(pending) : '', failed.length ? '未通过：' + list(failed) : ''].filter(Boolean)
  const draft = !decision && ticket.outcome === 'completed' && gaps.length
    ? '请按任务约定' + version + '，核对当前产物的必选条件（' + gaps.join('；') + '）。'
      + '先检查最新回执，只补仍缺的独立验证，逐项关联对应编号。不要改动产物或重复提交。无法核验时说明原因，不要标记通过。'
    : ''
  // Ignore generatedAt (changes on every GET). Keep the comparison local to
  // this component and refresh before explicitly reopening a finished ticket.
  const stamp = JSON.stringify([id, ticket.updatedAt, ticket.outcome, r.status, r.contractVersion, last?.at,
    required.map(c => [c.id, c.status, c.evidences.map(e => e.id)]), r.evidences.map(e => e.id), draft])
  return { label, pending: pending.length, failed: failed.length, historical, zero, draft, stamp, decision }
}

export function TicketReceiptNext({ gap, onDraft, occupied, busy, onAcceptAi, onAcceptManual, acceptBusy }: {
  gap: NonNullable<ReturnType<typeof receiptGap>>
  onDraft: () => void
  occupied: boolean
  busy: boolean
  onAcceptAi?: () => void
  onAcceptManual?: () => void
  acceptBusy?: boolean
}) {
  if (gap.decision) return null // The existing decision prompt takes precedence.
  const reasons = [gap.pending ? '缺证据 ' + gap.pending + ' 项' : '', gap.failed ? '未通过 ' + gap.failed + ' 项' : ''].filter(Boolean)
  return <section className="ask" aria-label="验收下一步">
    <b>{reasons.length ? '必选条件：' + reasons.join('，') : '执行已结束，请核对目标和验收记录'}</b>
    {gap.zero && <p>最近一次目标命令的退出码为 0，只代表该次命令成功，不等于整份约定通过。</p>}
    {gap.historical > 0 && <p>{gap.historical} 项有同编号的记录，但未计入本轮验收。请核对证据来源、执行轮次和产物版本。</p>}
    {(onAcceptAi || onAcceptManual) && (
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 8 }}>
        {onAcceptAi && (
          <button type="button" className="small" disabled={busy || acceptBusy} onClick={onAcceptAi}>
            AI 自动验收
          </button>
        )}
        {onAcceptManual && (
          <button type="button" className="primary small" disabled={busy || acceptBusy} onClick={onAcceptManual}>
            验收成功
          </button>
        )}
      </div>
    )}
    {gap.draft && <>
      <p className="meta">{occupied ? '已保留输入框中的内容，清空后可重新起草。' : '请对照下方条件补验。只填入草稿，发送才会重新打开任务。'}</p>
      <button type="button" className="small" style={{ marginTop: 8 }} disabled={busy || occupied}
        onClick={onDraft}>起草补验请求</button>
    </>}
  </section>
}
