/** Verified receipts may seed an editable SOP. These drafts never enter the executable SkillStore. */
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { decodeSegment, parseJsonBody, sendJson } from '../http.ts'
import type { AdminRouteDeps, AdminRouteRequest } from './types.ts'

const input = z.object({
  proof: z.string().regex(/^[0-9a-f]{64}$/),
  revision: z.number().int().nonnegative().max(2_147_483_646),
  name: z.string().trim().min(1).max(120).regex(/^[^\r\n\0]+$/),
  content: z.string().trim().min(1).max(10_000),
}).strict()

// Never interpolate task text, command lines, paths, URLs, titles, raw logs or evidence summaries.
const checks = {
  data: ['数据核对', '核对字段、单位、时间范围、记录数和异常项，提供可复查的对照结果。'],
  file: ['文件交付', '检查产物能否打开，核对格式、内容和版本，记录缺失项。'],
  git: ['变更核对', '复查本次差异与允许改动的范围，列明未验证的改动。'],
  browser: ['页面验收', '按授权的页面范围复核关键可见状态；需要登录时交还用户。'],
  command: ['命令验收', '在对应工作区重新执行已审核的验收项，核对退出码及结果，不能只引用上次成功。'],
} as const
const formats = new Set(['md', 'txt', 'csv', 'json', 'html', 'pdf', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'avif'])
function seed(kinds: (keyof typeof checks)[], required: number, outputs: string[]) {
  const name = kinds.map(k => checks[k][0]).join('与')
  const steps = kinds.map((k, i) => (i + 1) + '. ' + checks[k][1])
  const deliver = outputs.length ? '本次发现的产物格式：' + outputs.join('、') + '。请确认本次需要哪些格式。' : '按约定格式交付结果与依据。'
  return {
    name: name + '流程',
    content: [
      '## 输入与范围', '填写本次任务所需的输入、处理范围和交付对象。只使用已授权的数据。',
      '', '## 操作方法', '请补充可复用的实际步骤，并将具体账号、路径和日期改成参数。',
      '', '## 独立验收', ...steps,
      required ? '原任务有 ' + required + ' 项必验条件。按本次约定重新列出条件并逐项核验。' : '按本次目标补充具体通过条件。',
      '', '## 交付与异常', deliver, '证据不足时标明未验证项；发送、发布或覆盖前，先核对对象和内容并取得相应确认。',
    ].join('\n'),
  }
}

const looksSensitive = /(?:\b(?:authorization|cookie|set-cookie|password|passwd|secret|api[-_ ]?key|access[-_ ]?token|refresh[-_ ]?token)\s*[:=]|\bbearer\s+\S+|-----BEGIN [\w ]*PRIVATE KEY-----|\b(?:sk-|ghp_|github_pat_)[\w-]{12,}|(?:密码|口令|验证码|令牌)\s*[:：=]\s*\S+|https?:\/\/[^\s/]+:[^\s/@]+@)/i

export async function handleTicketSkillDraft(deps: AdminRouteDeps, { method, route, req, res }: AdminRouteRequest): Promise<boolean> {
  const match = /^\/tickets\/([^/]+)\/skill-draft$/.exec(route)
  if (!match || (method !== 'GET' && method !== 'PUT')) return false
  const id = decodeSegment(match[1]!)
  const fail = (code: number, message: string) => {
    sendJson(res, code, { error: code === 409 ? 'stale' : code === 404 ? 'not_found' : 'invalid', message })
    return true
  }
  // Complete the async read before checking evidence and writing synchronously.
  const body = method === 'PUT' ? input.safeParse(await parseJsonBody(req)) : undefined
  if (body && !body.success) return fail(400, '请检查名称、步骤和草稿版本。')
  const { host, goals, skills, plugins, contracts, redact } = deps
  const plugin = plugins?.get('memory-skills')
  if (!id || !skills || !plugin || !plugins?.isEnabled(plugin) || !goals?.currentEvidence || !goals.evidenceAttempt)
    return fail(404, '技能草稿服务未启用。')
  const ticket = host.ticket(id)
  if (!ticket) return fail(404, '找不到该任务。')
  if (ticket.status !== 'ended' || !['completed', 'merged'].includes(ticket.outcome ?? '') || ticket.needsPerson || ticket.attention)
    return fail(409, '仅已完成且不需要人工决定的任务可以起草。')

  const contract = contracts?.get('ticket', id)
  const receipt = goals.buildReceipt(id, {
    deliverables: [], ended: true, outcome: ticket.outcome,
    contractVersion: contract?.version, contractCriteria: contract?.criteria,
  })
  if (receipt.status !== 'verified' || receipt.needsDecision || receipt.pendingItems.length)
    return fail(409, '当前产物没有完整、有效的独立验收证据。')
  const current = goals.currentEvidence(id).filter(e => e.passed && e.kind !== 'judge')
  const attempt = goals.evidenceAttempt(id)
  const kinds = (Object.keys(checks) as (keyof typeof checks)[]).filter(k => current.some(e => e.kind === k))
  // In a command-only receipt buildReceipt already checks the command binding against the current attempt + digest.
  const last = !current.length ? goals.view(id)?.last : undefined
  if (!kinds.length && last?.met && last.commands.length && last.commands.every(c => c.code === 0)) kinds.push('command')
  if (!kinds.length || !attempt) return fail(409, '找不到当前版本的有效验收依据。')
  const proof = createHash('sha256').update(JSON.stringify([
    id, ticket.project?.id, ticket.assignments.at(-1)?.id, attempt, receipt.contractVersion,
    current.map(e => [e.id, e.artifactDigest]), last?.at,
  ])).digest('hex')
  const db = skills.db
  if (!body) {
    const row = db.prepare('SELECT name,content,revision FROM ticket_skill_drafts WHERE ticket_id=? AND proof=?').get(id, proof)
    if (row) { sendJson(res, 200, { ...row, proof }); return true }
    const outputs = [...new Set(host.deliverables(id).map(f => f.kind).filter(k => formats.has(k)))].sort()
    const draft = seed(kinds, receipt.criteria.filter(c => c.required).length, outputs)
    sendJson(res, 200, { ...draft, revision: 0, proof })
    return true
  }

  const { name, content, revision } = body.data
  if (body.data.proof !== proof) return fail(409, '验收结果有变化，请重新打开草稿。')
  if ([name, content].some(v => looksSensitive.test(v) || (redact && redact(v) !== v)))
    return fail(400, '检测到可能的凭据，请替换为参数后再保存。')
  const result = revision === 0
    ? db.prepare('INSERT INTO ticket_skill_drafts (ticket_id,proof,revision,name,content) VALUES (?,?,1,?,?) ON CONFLICT(ticket_id,proof) DO NOTHING')
      .run(id, proof, name, content)
    : db.prepare('UPDATE ticket_skill_drafts SET name=?,content=?,revision=revision+1 WHERE ticket_id=? AND proof=? AND revision=?')
      .run(name, content, id, proof, revision)
  if (result.changes !== 1) return fail(409, '其他窗口已修改草稿，请先复制你的修改，再重新打开。')
  sendJson(res, 200, { name, content, revision: revision + 1, proof })
  return true
}
