/**
 * 会议录音/纪要转写与自动拆待办/工单引擎（Meeting Minutes -> Action Items & Tickets）：
 * - 接收会议录音音频（调用 LocalSttService 本地离线转写）或会议文字记录
 * - 自动提炼会议主题、核心结论摘要、已达成决策、结构化行动项（责任人 / 截止时间 / 优先级 / 可直接派单的工单指令）
 * - 持久化至 SQLite `meeting_minutes`，支持勾选行动项一键批量派发执行工单
 */
import { randomBytes } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'

export interface MeetingActionItem {
  id: string
  title: string
  assignee: string
  dueDate: string
  priority: 'high' | 'medium' | 'low'
  ticketPrompt: string
  dispatchedTicketId?: string | null
}

export interface MeetingMinutesRecord {
  id: string
  title: string
  transcript: string
  summary: string
  decisions: string[]
  actionItems: MeetingActionItem[]
  sourceFormat: string
  createdAt: string
}

const DECISION_RE = /(?:决定|敲定|确认采用|达成一致|定下来|结论是|同意|批准|最终方案|decided|agreed|approved)/i
const ACTION_RE = /(?:需要|负责|跟进|完成|提交|上线|修复|排查|整理|输出|安排|同步|准备|下周|明天|今天|周五|周一|TODO|action|follow\s*up)/i
const ASSIGNEE_RE = /(?:由|让|交给|指派|需要|@)([\u4e00-\u9fa5]{2,4}?|[A-Za-z][A-Za-z0-9_-]{1,15})(?=\s*(?:负责|来|去|跟进|处理|完成|整理|写|查|排查|对接|输出|同步|准备|今天|明天|后天|本周|下周|周[一二三四五六日天]|，|,|$|\s))/
const DUE_RE = /(今天|明天|后天|本周[一二三四五六日天]|下周[一二三四五六日天]|周[一二三四五六日天]前?|\d{1,2}月\d{1,2}[日号]|\d{4}-\d{2}-\d{2}|EOD|COB)/i
const HIGH_PRI_RE = /(?:紧急|立刻|马上|今天必须|高优|P0|P1|urgent|asap|blocker)/i

/** 确定性结构化会议纪要与行动项拆解器（无需消耗额外模型 Token 即可毫秒级出结构化待办）。 */
export function extractStructuredMeetingMinutes(title: string, transcript: string): {
  title: string
  summary: string
  decisions: string[]
  actionItems: MeetingActionItem[]
} {
  const cleanTranscript = transcript.replace(/\r\n/g, '\n').trim()
  const sentences = cleanTranscript
    .split(/(?:[\n。！？!?；;])+/)
    .map(s => s.replace(/^[\s\-•*\d.、]+/, '').trim())
    .filter(s => s.length >= 4)

  const decisions: string[] = []
  const actionItems: MeetingActionItem[] = []
  const seenAction = new Set<string>()

  for (const s of sentences) {
    const isDecision = DECISION_RE.test(s)
    if (isDecision && decisions.length < 12) {
      decisions.push(s.slice(0, 220))
    }
    const assigneeMatch = ASSIGNEE_RE.exec(s)?.[1]
    const dueMatch = DUE_RE.exec(s)?.[1]
    const explicitAction = /(?:需要|负责|跟进|排查|修复|安排|提交|整理|TODO|action|follow\s*up)/i.test(s) || Boolean(assigneeMatch || dueMatch)
    if (ACTION_RE.test(s) && (!isDecision || explicitAction) && actionItems.length < 20) {
      const key = s.slice(0, 36).toLowerCase()
      if (seenAction.has(key)) continue
      seenAction.add(key)
      const assignee = assigneeMatch ?? '待认领'
      const dueDate = dueMatch ?? '待定'
      const priority: MeetingActionItem['priority'] = HIGH_PRI_RE.test(s) ? 'high' : dueDate !== '待定' ? 'medium' : 'low'
      actionItems.push({
        id: `act_${randomBytes(4).toString('hex')}`,
        title: s.slice(0, 80),
        assignee,
        dueDate,
        priority,
        ticketPrompt: `【会议待办转工单】会议：${title || '团队会议'}\n任务：${s}\n负责人：${assignee}\n期望截止：${dueDate}\n请完成执行并汇报交付结果与验收依据。`,
        dispatchedTicketId: null,
      })
    }
  }

  // 若整段文本未匹配出行动项，但有内容，至少提炼一条待跟进项
  if (actionItems.length === 0 && sentences.length > 0) {
    const first = sentences[0]!.slice(0, 100)
    actionItems.push({
      id: `act_${randomBytes(4).toString('hex')}`,
      title: `跟进落实：${first.slice(0, 60)}`,
      assignee: '待认领',
      dueDate: '待定',
      priority: 'medium',
      ticketPrompt: `【会议待办转工单】请根据以下会议纪要跟进落实：\n${cleanTranscript.slice(0, 1200)}`,
      dispatchedTicketId: null,
    })
  }

  const effectiveTitle = title.trim() || (sentences[0] ? `会议纪要：${sentences[0].slice(0, 28)}` : '会议纪要')
  const summaryParts = [
    `共转写 ${cleanTranscript.length} 字，提炼出 ${decisions.length} 项决策与 ${actionItems.length} 项行动待办。`,
    ...(decisions.length > 0 ? [`核心结论：${decisions.slice(0, 2).join('；')}`] : sentences.slice(0, 2)),
  ]
  return {
    title: effectiveTitle,
    summary: summaryParts.join(' '),
    decisions,
    actionItems,
  }
}

export class MeetingMinutesStore {
  constructor(private readonly db: DatabaseSync) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meeting_minutes (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        transcript TEXT NOT NULL,
        summary TEXT NOT NULL,
        decisions_json TEXT NOT NULL DEFAULT '[]',
        action_items_json TEXT NOT NULL DEFAULT '[]',
        source_format TEXT NOT NULL DEFAULT 'text',
        created_at TEXT NOT NULL
      );
    `)
  }

  create(input: { title: string; transcript: string; sourceFormat?: string }): MeetingMinutesRecord {
    const extracted = extractStructuredMeetingMinutes(input.title, input.transcript)
    const id = `mtg_${randomBytes(5).toString('hex')}`
    const createdAt = new Date().toISOString()
    this.db.prepare(`
      INSERT INTO meeting_minutes (id, title, transcript, summary, decisions_json, action_items_json, source_format, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      extracted.title,
      input.transcript,
      extracted.summary,
      JSON.stringify(extracted.decisions),
      JSON.stringify(extracted.actionItems),
      input.sourceFormat ?? 'text',
      createdAt,
    )
    return this.get(id)!
  }

  get(id: string): MeetingMinutesRecord | undefined {
    const row = this.db.prepare('SELECT * FROM meeting_minutes WHERE id = ?').get(id.trim()) as Record<string, unknown> | undefined
    return row ? this.rowToRecord(row) : undefined
  }

  list(limit = 30): MeetingMinutesRecord[] {
    const rows = this.db.prepare('SELECT * FROM meeting_minutes ORDER BY created_at DESC LIMIT ?').all(Math.max(1, Math.min(100, limit))) as Record<string, unknown>[]
    return rows.map(r => this.rowToRecord(r))
  }

  markActionDispatched(meetingId: string, actionId: string, ticketId: string): MeetingMinutesRecord | undefined {
    const rec = this.get(meetingId)
    if (!rec) return undefined
    const updated = rec.actionItems.map(item => item.id === actionId ? { ...item, dispatchedTicketId: ticketId } : item)
    this.db.prepare('UPDATE meeting_minutes SET action_items_json = ? WHERE id = ?').run(JSON.stringify(updated), meetingId)
    return this.get(meetingId)
  }

  delete(id: string): boolean {
    const info = this.db.prepare('DELETE FROM meeting_minutes WHERE id = ?').run(id.trim())
    return (info.changes ?? 0) > 0
  }

  private rowToRecord(row: Record<string, unknown>): MeetingMinutesRecord {
    let decisions: string[] = []
    let actionItems: MeetingActionItem[] = []
    try { decisions = JSON.parse(String(row.decisions_json ?? '[]')) as string[] } catch { decisions = [] }
    try { actionItems = JSON.parse(String(row.action_items_json ?? '[]')) as MeetingActionItem[] } catch { actionItems = [] }
    return {
      id: String(row.id),
      title: String(row.title),
      transcript: String(row.transcript ?? ''),
      summary: String(row.summary ?? ''),
      decisions,
      actionItems,
      sourceFormat: String(row.source_format ?? 'text'),
      createdAt: String(row.created_at),
    }
  }
}
