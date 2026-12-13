/**
 * 入站与出站 Webhook 联动引擎（含 GitHub Webhook 与通用告警/通知推送）。
 *
 * - 只收件（POST /webhooks/:id/review）：独立验签，不走通用联动或事件总线。
 * - 入站（`POST /github/events`、`POST /webhooks/:id`）：
 *   1) 校验 HMAC-SHA256 签名（`x-hub-signature-256` / `x-sa-signature`）或 `Authorization: Bearer <secret>`；
 *   2) GitHub `push` 自动同步已绑定的系统项目；
 *   3) GitHub `issues` / `issue_comment` / `pull_request` 命中触发词或标签自动建单或唤醒 SA助手；
 *   4) 通用告警（Grafana / Sentry / Uptime Kuma / Prometheus / 自定义 JSON）自动转成 SA助手排查或建单；
 * - 出站：监听系统关键事件（`ticket.ended` / `ticket.needs_person` / `director.confirm_requested` / `budget.warning` / `project.github_synced` / `*`），
 *   按目标格式（`generic` / `dingtalk` / `wecom` / `feishu` / `slack`）异步签名推送并记录最近投递状态。
 */
import { createHmac, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { InboundWebhookRule, OptionsStore, OutboundWebhookTarget } from './options.ts'
import type { EventLog } from '../ledger/events.ts'
import type { ProjectService } from '../projects/service.ts'
import type { DirectorService } from '../director/service.ts'
import type { AdminHost } from './host.ts'
import { sendJson } from './http.ts'

export interface OutboundDeliveryStatus {
  targetId: string
  lastAt: string
  ok: boolean
  status?: number
  latencyMs: number
  error?: string
}

export interface WebhookServiceDeps {
  options: OptionsStore
  events: EventLog
  getAdminHost: () => AdminHost | undefined
  getProjects: () => ProjectService | undefined
  getDirector: () => DirectorService | undefined
  githubToken?: () => string | undefined
  redact?: (text: string) => string
  fetch?: typeof fetch
}

const MAX_BODY_BYTES = 512 * 1024

function equalText(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8')
  const right = Buffer.from(b, 'utf8')
  if (left.length !== right.length) return false
  return timingSafeEqual(left, right)
}

function hmacHex(secret: string, body: Buffer): string {
  return createHmac('sha256', secret).update(body).digest('hex')
}

async function readRawBody(req: IncomingMessage, limit = MAX_BODY_BYTES): Promise<Buffer> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)
    total += buf.byteLength
    if (total > limit) throw new Error('请求体过大（超过 512 KB）')
    chunks.push(buf)
  }
  return Buffer.concat(chunks)
}

function verifyInboundSecret(req: IncomingMessage, rawBody: Buffer, secret: string): boolean {
  if (!secret) return true
  const hubSig = String(req.headers['x-hub-signature-256'] ?? '').trim()
  const saSig = String(req.headers['x-sa-signature'] ?? '').trim()
  const expected = `sha256=${hmacHex(secret, rawBody)}`
  if (hubSig && equalText(hubSig.toLowerCase(), expected.toLowerCase())) return true
  if (saSig) {
    const normalized = saSig.startsWith('sha256=') ? saSig : `sha256=${saSig}`
    if (equalText(normalized.toLowerCase(), expected.toLowerCase())) return true
  }
  const auth = String(req.headers.authorization ?? '').trim()
  const bearer = /^Bearer\s+(\S+)$/i.exec(auth)?.[1]
  if (bearer && equalText(bearer, secret)) return true
  const tokenHeader = String(req.headers['x-webhook-secret'] ?? req.headers['x-token'] ?? '').trim()
  if (tokenHeader && equalText(tokenHeader, secret)) return true
  return false
}

function isReview(rule: InboundWebhookRule): boolean {
  return rule.action === 'review_issue' || rule.action === 'review_pr'
}

function formatOutboundPayload(
  target: OutboundWebhookTarget,
  eventKind: string,
  title: string,
  text: string,
  data?: Record<string, unknown>,
): Record<string, unknown> {
  const nowIso = new Date().toISOString()
  switch (target.format) {
    case 'dingtalk':
      return { msgtype: 'markdown', markdown: { title, text: `### ${title}\n\n${text}` } }
    case 'wecom':
      return { msgtype: 'markdown', markdown: { content: `**${title}**\n${text}` } }
    case 'feishu':
      return { msg_type: 'text', content: { text: `${title}\n${text}` } }
    case 'slack':
      return { text: `*${title}*\n${text}` }
    default:
      return {
        source: 'superagent',
        event: eventKind,
        title,
        text,
        at: nowIso,
        ...(data ? { data } : {}),
      }
  }
}

function summarizeGenericAlert(payload: Record<string, unknown>, ruleName: string): string {
  // 兼容 Prometheus/Alertmanager、Grafana、Sentry、Uptime Kuma 与通用 JSON
  if (Array.isArray(payload.alerts) && payload.alerts.length > 0) {
    const lines = (payload.alerts as Array<Record<string, unknown>>).slice(0, 6).map(a => {
      const status = String(a.status ?? payload.status ?? 'firing')
      const labels = (a.labels && typeof a.labels === 'object') ? a.labels as Record<string, unknown> : {}
      const ann = (a.annotations && typeof a.annotations === 'object') ? a.annotations as Record<string, unknown> : {}
      const name = String(labels.alertname ?? labels.service ?? '未命名告警')
      const desc = String(ann.summary ?? ann.description ?? '')
      return `- [${status}] ${name}${desc ? `：${desc}` : ''}`
    })
    return `[入站告警 · ${ruleName}]\n${lines.join('\n')}`
  }
  const title = String(payload.title ?? payload.subject ?? payload.event ?? payload.monitor?.toString() ?? '')
  const msg = String(payload.message ?? payload.msg ?? payload.text ?? payload.description ?? '')
  if (title || msg) {
    return `[入站触发 · ${ruleName}] ${title}${title && msg ? '\n' : ''}${msg}`.trim()
  }
  return `[入站触发 · ${ruleName}]\n${JSON.stringify(payload).slice(0, 1500)}`
}

export class WebhookService {
  private readonly deliveries = new Map<string, OutboundDeliveryStatus>()
  private readonly fetchFn: typeof fetch
  private readonly redact: (text: string) => string

  constructor(private readonly deps: WebhookServiceDeps) {
    this.fetchFn = deps.fetch ?? fetch
    this.redact = deps.redact ?? (t => t)
  }

  /** 返回各出站 Webhook 最近一次投递状态。 */
  deliveryStatuses(): Record<string, OutboundDeliveryStatus> {
    return Object.fromEntries(this.deliveries.entries())
  }

  /** 处理 HTTP 入站 Webhook（`/github/events` 或 `/webhooks/:id`）。返回 true 表示已接管响应。 */
  async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const url = new URL(req.url ?? '/', 'http://webhook.invalid')
    const pathname = url.pathname
    const isGithubDirect = pathname === '/github/events'
    const ruleMatch = /^\/webhooks\/([A-Za-z0-9_-]{1,64})$/.exec(pathname)
    const reviewMatch = /^\/webhooks\/([A-Za-z0-9_-]{1,64})\/review$/.exec(pathname)
    if (!isGithubDirect && !ruleMatch && !reviewMatch) return false

    if ((req.method ?? 'GET').toUpperCase() !== 'POST') {
      sendJson(res, 405, { error: 'method_not_allowed', message: 'Webhook 仅接受 POST 请求。' })
      return true
    }

    const cfg = this.deps.options.get().webhooks
    const rule: InboundWebhookRule | undefined = isGithubDirect
      ? cfg.inbound.find(r => r.enabled && r.kind === 'github' && !isReview(r))
      : cfg.inbound.find(r => r.enabled && r.id === (reviewMatch ?? ruleMatch)?.[1])

    // A review endpoint can never fall through to the old ticket, sync or Director actions,
    // including after an operator changes a rule's action without changing its ID.
    if (!rule || Boolean(reviewMatch) !== isReview(rule)) {
      sendJson(res, 404, { error: 'not_found', message: '未找到已启用的入站 Webhook 规则。' })
      return true
    }

    let rawBody: Buffer
    try {
      rawBody = await readRawBody(req)
    } catch (err) {
      sendJson(res, 413, { error: 'payload_too_large', message: err instanceof Error ? err.message : '请求体过大' })
      return true
    }

    if (reviewMatch) {
      const current = this.deps.options.get().webhooks.inbound.find(r => r.enabled && r.id === rule.id)
      if (!current || current.kind !== 'github' || !isReview(current)) {
        sendJson(res, 404, { error: 'not_found' })
        return true
      }
      return this.reviewGithub(current, req, res, rawBody)
    }

    if (!verifyInboundSecret(req, rawBody, rule.secret)) {
      this.recordEvent('webhook.auth_failed', 'warn', `入站 Webhook「${rule.name}」签名/密钥校验失败`, { ruleId: rule.id })
      sendJson(res, 401, { error: 'invalid_signature', message: 'Webhook 签名或密钥校验失败。' })
      return true
    }

    let payload: Record<string, unknown> = {}
    if (rawBody.byteLength > 0) {
      try {
        const parsed = JSON.parse(rawBody.toString('utf8')) as unknown
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          payload = parsed as Record<string, unknown>
        }
      } catch {
        payload = { text: rawBody.toString('utf8').slice(0, 2000) }
      }
    }

    if (rule.kind === 'github') {
      const ghEvent = String(req.headers['x-github-event'] ?? payload.event ?? '').toLowerCase()
      return this.handleGithubPayload(rule, ghEvent, payload, res)
    }

    // 通用告警 / 外部触发
    const text = summarizeGenericAlert(payload, rule.name)
    const prompt = rule.promptPrefix ? `${rule.promptPrefix}\n\n${text}` : text
    const outcome = await this.dispatchAction(rule, prompt, { ruleId: rule.id, kind: rule.kind })
    sendJson(res, 200, { ok: true, ruleId: rule.id, ...outcome })
    return true
  }

  /** The only write is to the bounded private inbox; never retain titles, bodies or external URLs. */
  private reviewGithub(rule: InboundWebhookRule, req: IncomingMessage, res: ServerResponse, raw: Buffer): true {
    const signature = String(req.headers['x-hub-signature-256'] ?? '').toLowerCase()
    if (rule.secret.trim().length < 16 || !equalText(signature, 'sha256=' + hmacHex(rule.secret, raw))) {
      sendJson(res, 401, { error: 'invalid_signature' })
      return true
    }
    const delivery = String(req.headers['x-github-delivery'] ?? '')
    if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(delivery)) {
      sendJson(res, 400, { error: 'invalid_delivery' })
      return true
    }
    const skip = (reason: string): true => {
      sendJson(res, 200, { ok: true, status: 'skipped', reason })
      return true
    }
    const kind = rule.action === 'review_issue' ? 'issues' : 'pull_request'
    if (req.headers['x-github-event'] !== kind) return skip('event_filtered')
    let parsed: unknown
    try { parsed = JSON.parse(raw.toString('utf8')) } catch { return skip('invalid_payload') }
    const record = (value: unknown): Record<string, unknown> =>
      value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
    const payload = record(parsed)
    if (payload.action !== 'opened') return skip('action_filtered')
    const repo = record(payload.repository).full_name
    if (typeof repo !== 'string' || !repo || repo.toLowerCase() !== rule.repoFilter.toLowerCase()) {
      return skip('repo_filtered')
    }
    const item = record(kind === 'issues' ? payload.issue : payload.pull_request)
    const number = item.number
    if (typeof number !== 'number' || !Number.isSafeInteger(number) || number < 1
      || (kind === 'issues' && item.pull_request !== undefined)) return skip('invalid_object')
    const status = this.deps.events.reviewInbox.receive({
      ruleId: rule.id, repo: rule.repoFilter.toLowerCase(), kind, number,
    }, delivery)
    sendJson(res, 200, { ok: true, status })
    return true
  }

  private async handleGithubPayload(
    rule: InboundWebhookRule,
    ghEvent: string,
    payload: Record<string, unknown>,
    res: ServerResponse,
  ): Promise<boolean> {
    if (ghEvent === 'ping') {
      sendJson(res, 200, { ok: true, pong: true, ruleId: rule.id })
      return true
    }
    const repoObj = (payload.repository && typeof payload.repository === 'object')
      ? payload.repository as Record<string, unknown>
      : {}
    const repoFullName = String(repoObj.full_name ?? '').trim()
    if (rule.repoFilter && repoFullName && repoFullName.toLowerCase() !== rule.repoFilter.toLowerCase()) {
      sendJson(res, 200, { ok: true, ignored: true, reason: 'repo_filtered' })
      return true
    }

    // 1) Push 事件：自动同步项目库中已绑定的 GitHub 项目
    if (ghEvent === 'push' && repoFullName) {
      const refStr = String(payload.ref ?? '')
      const branch = refStr.startsWith('refs/heads/') ? refStr.slice('refs/heads/'.length) : undefined
      const projects = this.deps.getProjects()
      const matched = projects?.list().filter(p => (p.githubRepo ?? '').toLowerCase() === repoFullName.toLowerCase()) ?? []
      if (projects && matched.length > 0) {
        const token = this.deps.githubToken?.()
        const synced: string[] = []
        for (const p of matched) {
          if (branch && p.githubBranch && p.githubBranch !== branch) continue
          try {
            await projects.syncFromGithub({
              projectId: p.id,
              repo: repoFullName,
              ...(branch ? { branch } : {}),
              ...(token ? { token } : {}),
            })
            synced.push(p.id)
          } catch (err) {
            this.recordEvent('webhook.github_sync_failed', 'warn', `GitHub Push 自动同步项目 ${p.name} 失败：${this.redact(err instanceof Error ? err.message : String(err)).slice(0, 120)}`, { projectId: p.id, repo: repoFullName })
          }
        }
        if (synced.length > 0) {
          this.recordEvent('project.github_synced', 'info', `收到 GitHub Push（${repoFullName}${branch ? `@${branch}` : ''}），已自动同步 ${synced.length} 个项目`, { repo: repoFullName, branch, synced })
        }
        sendJson(res, 200, { ok: true, event: 'push', synced })
        return true
      }
      sendJson(res, 200, { ok: true, event: 'push', synced: [], note: 'no_matching_project' })
      return true
    }

    // 2) Issues / Issue Comment / PR 评论：命中关键词或标签触发派单 / SA助手
    const keyword = (rule.triggerKeyword || '@superagent').toLowerCase()
    let summary = ''
    let shouldTrigger = false

    if (ghEvent === 'issues' && (payload.action === 'opened' || payload.action === 'labeled')) {
      const issue = (payload.issue ?? {}) as Record<string, unknown>
      const labels = Array.isArray(issue.labels) ? (issue.labels as Array<{ name?: string }>).map(l => String(l.name ?? '').toLowerCase()) : []
      const body = String(issue.body ?? '')
      const title = String(issue.title ?? '')
      shouldTrigger = labels.includes(keyword.replace(/^@/, '')) || labels.includes('ai-fix') || title.toLowerCase().includes(keyword) || body.toLowerCase().includes(keyword)
      summary = `[GitHub Issue #${issue.number ?? ''} · ${repoFullName}] ${title}\n${body.slice(0, 1500)}\n链接：${String(issue.html_url ?? '')}`
    } else if (ghEvent === 'issue_comment' && payload.action === 'created') {
      const issue = (payload.issue ?? {}) as Record<string, unknown>
      const comment = (payload.comment ?? {}) as Record<string, unknown>
      const body = String(comment.body ?? '')
      shouldTrigger = body.toLowerCase().includes(keyword)
      summary = `[GitHub 评论 #${issue.number ?? ''} · ${repoFullName}] ${String(issue.title ?? '')}\n评论内容：${body.slice(0, 1500)}\n链接：${String(comment.html_url ?? issue.html_url ?? '')}`
    } else if (ghEvent === 'pull_request' && (payload.action === 'opened' || payload.action === 'synchronize')) {
      const pr = (payload.pull_request ?? {}) as Record<string, unknown>
      const body = String(pr.body ?? '')
      const title = String(pr.title ?? '')
      shouldTrigger = title.toLowerCase().includes(keyword) || body.toLowerCase().includes(keyword)
      summary = `[GitHub PR #${pr.number ?? ''} · ${repoFullName}] ${title}\n${body.slice(0, 1500)}\n链接：${String(pr.html_url ?? '')}`
    }

    if (!shouldTrigger) {
      sendJson(res, 200, { ok: true, ignored: true, event: ghEvent })
      return true
    }

    const matchedProject = this.deps.getProjects()?.list().find(p => (p.githubRepo ?? '').toLowerCase() === repoFullName.toLowerCase())
    const prompt = rule.promptPrefix ? `${rule.promptPrefix}\n\n${summary}` : summary
    const outcome = await this.dispatchAction(rule, prompt, { repo: repoFullName, ghEvent }, matchedProject?.id)
    sendJson(res, 200, { ok: true, event: ghEvent, ...outcome })
    return true
  }

  private async dispatchAction(
    rule: InboundWebhookRule,
    prompt: string,
    meta: Record<string, unknown>,
    matchedProjectId?: string,
  ): Promise<{ action: string; ticketId?: string; sessionId?: string }> {
    const projectId = rule.projectId || matchedProjectId
    if (rule.action === 'director') {
      const director = this.deps.getDirector()
      if (director) {
        const res = await director.chat({
          channel: 'web',
          userId: `webhook-${rule.id}`,
          text: prompt,
          deliverToWechat: false,
        })
        this.recordEvent('webhook.inbound', 'info', `入站 Webhook「${rule.name}」已交由 SA助手处理`, { ...meta, sessionId: res.sessionId })
        return { action: 'director', sessionId: res.sessionId }
      }
    }
    const host = this.deps.getAdminHost()
    if (host) {
      const created = await host.createTicket(prompt, undefined, undefined, projectId, undefined, undefined, projectId ? 'worktree' : undefined)
      this.recordEvent('webhook.inbound', 'info', `入站 Webhook「${rule.name}」已建单 ${created.ticketId ?? ''}`, { ...meta, ticketId: created.ticketId })
      return { action: 'ticket', ...(created.ticketId ? { ticketId: created.ticketId } : {}) }
    }
    return { action: 'noop' }
  }

  /** 按订阅规则异步推送出站 Webhook 事件（绝不抛异常阻断主流程）。 */
  dispatchEvent(eventKind: string, title: string, text: string, data?: Record<string, unknown>): void {
    const targets = this.deps.options.get().webhooks.outbound.filter(t => (
      t.enabled
      && t.url
      && (t.events.includes('*') || t.events.includes(eventKind))
    ))
    for (const target of targets) {
      void this.sendOne(target, eventKind, title, text, data)
    }
  }

  /** 向指定出站目标发送一条测试消息。 */
  async testOutbound(target: OutboundWebhookTarget): Promise<OutboundDeliveryStatus> {
    return this.sendOne(
      target,
      'webhook.test',
      'SuperAgent Webhook 连通性测试',
      `这是一条来自 SuperAgent 控制台的测试消息（目标：${target.name || target.id}）。`,
      { test: true },
    )
  }

  private async sendOne(
    target: OutboundWebhookTarget,
    eventKind: string,
    title: string,
    text: string,
    data?: Record<string, unknown>,
  ): Promise<OutboundDeliveryStatus> {
    const started = Date.now()
    const payload = formatOutboundPayload(target, eventKind, title, text, data)
    const bodyStr = JSON.stringify(payload)
    const headers: Record<string, string> = { 'content-type': 'application/json; charset=utf-8' }
    if (target.secret) {
      headers['x-superagent-signature-256'] = `sha256=${hmacHex(target.secret, Buffer.from(bodyStr, 'utf8'))}`
    }
    const ctl = new AbortController()
    const timer = setTimeout(() => ctl.abort(), 10_000)
    try {
      const res = await this.fetchFn(target.url, { method: 'POST', headers, body: bodyStr, signal: ctl.signal })
      const status: OutboundDeliveryStatus = {
        targetId: target.id,
        lastAt: new Date().toISOString(),
        ok: res.ok,
        status: res.status,
        latencyMs: Date.now() - started,
        ...(res.ok ? {} : { error: this.redact((await res.text().catch(() => '')).slice(0, 180)) || `HTTP ${res.status}` }),
      }
      this.deliveries.set(target.id, status)
      return status
    } catch (err) {
      const status: OutboundDeliveryStatus = {
        targetId: target.id,
        lastAt: new Date().toISOString(),
        ok: false,
        latencyMs: Date.now() - started,
        error: this.redact(err instanceof Error ? err.message : String(err)).slice(0, 180),
      }
      this.deliveries.set(target.id, status)
      return status
    } finally {
      clearTimeout(timer)
    }
  }

  private recordEvent(kind: string, level: 'info' | 'warn' | 'error', text: string, data?: Record<string, unknown>): void {
    try { this.deps.events.add({ kind, level, text, ...(data ? { data } : {}) }) } catch { /* ignore */ }
  }
}
