import { DatabaseSync } from 'node:sqlite'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { apiKeyAllowsRoute } from '../src/admin/api-keys.ts'
import { handleTicketsAndAuditRoutes } from '../src/admin/routes/tickets.ts'
import type { AdminRouteDeps } from '../src/admin/routes/types.ts'
import { EventLog } from '../src/ledger/events.ts'

describe('事件流 → 审批记录', () => {
  const dbs: DatabaseSync[] = []
  function setup() {
    const db = new DatabaseSync(':memory:')
    dbs.push(db)
    const events = new EventLog(db)
    const add = (kind: string, data: Record<string, unknown> = {}) => {
      events.add({
        kind: 'director.' + kind, text: 'private confirmation summary', ticketId: 'private-id',
        data: { toolName: 'dispatch_ticket', actionId: 'AB23', sessionId: 'private-session', args: { name: 'private' }, ...data },
      })
    }
    return { db, events, add }
  }
  afterEach(() => { for (const db of dbs.splice(0)) db.close() })

  it('separates request history, authorization and effective execution; tolerates incomplete events', () => {
    const { events, add } = setup()
    add('confirm_requested')
    add('confirm_rejected')
    add('confirm_invalidated')
    add('confirm_approved', { ok: true })
    add('confirm_approved', { ok: false })
    add('confirm_approved', { ok: false, partialFailure: true })
    add('confirm_approved', { ok: 'true' })
    add('confirm_approved', { ok: 1 })
    add('confirm_approved')
    const { items } = events.approvals()
    expect(items.map(item => item.approval.status)).toEqual([
      'unknown', 'unknown', 'unknown', 'partial', 'failed', 'succeeded', 'invalidated', 'rejected', 'requested',
    ])
    expect(items.at(-1)?.approval).toEqual({ status: 'requested', tool: 'dispatch_ticket', reference: 'AB23' })
    expect(items.at(-1)?.text).toContain('当时尚未执行')
    expect(JSON.stringify(items)).not.toContain('private')
  })

  it('whitelists rules, operations and reference codes, without echoing plugin text or malformed metadata', () => {
    const { db, events, add } = setup()
    const rules = ['READ_ONLY_TURN', 'STALE_APPROVAL_VERSION_CHANGED', 'MISSING_PRECONDITION_EVIDENCE', 'DUPLICATE_FAILED_ATTEMPT']
    for (const code of rules) add('precheck_blocked', { code })
    add('precheck_blocked', { code: 'constructor', toolName: 'toString' })
    add('confirm_requested', { actionId: 'AB23 private', toolName: 'privatePlugin' })
    db.prepare('UPDATE events SET data = ? WHERE id = ?').run('private malformed', 1)
    const { items } = events.approvals()
    expect(items.map(item => item.approval.rule)).toEqual([undefined, undefined, ...rules.slice(1).reverse(), undefined])
    expect(items[0]?.approval).toEqual({ status: 'requested' })
    expect(items[1]?.approval).toEqual({ status: 'blocked' })
    expect(items.at(-1)?.approval).toEqual({ status: 'blocked' })
    expect(items[2]?.text).toContain('相同操作已失败')
    expect(JSON.stringify(items)).not.toContain('private')
    expect(JSON.stringify(items)).not.toContain('AB23')
    add('precheck_blocked', { code: 'READ_ONLY_TURN' })
    expect(events.approvals().items[0]?.text).toContain('本轮只读')
  })

  it('routes read-only metadata through the real event handler, filtering before limit and paging by exclusive id', async () => {
    const { events, add } = setup()
    add('confirm_requested')
    add('confirm_approved', { ok: false })
    for (let n = 0; n < 120; n++) add('confirm_unrecognized')
    expect(events.list()[0]?.kind).toBe('director.confirm_unrecognized')
    const route = '/events/approvals'
    const run = async (query: string, method = 'GET') => {
      const url = new URL(route + query, 'http://localhost')
      let status = 0
      let headers: Record<string, string> = {}
      let text = ''
      const res = {
        writeHead(code: number, h: Record<string, string>) { status = code; headers = h },
        end(payload: string) { text = payload },
      } as unknown as ServerResponse
      const handled = await handleTicketsAndAuditRoutes({ events } as AdminRouteDeps,
        { route, url, res, method, req: {} as IncomingMessage })
      return { handled, status, headers, text }
    }
    const first = await run('?limit=1')
    expect(first).toMatchObject({ handled: true, status: 200, headers: { 'cache-control': 'no-store' } })
    expect(first.text).not.toContain('private')
    expect(JSON.parse(first.text)).toMatchObject({ items: [{ id: 2, approval: { status: 'failed' } }], nextBefore: 2 })
    add('precheck_blocked')
    const page = JSON.parse((await run('?limit=1&before=2')).text)
    expect(page.items.map((item: { id: number }) => item.id)).toEqual([1])
    expect(page.nextBefore).toBeUndefined()
    expect((await run('', 'POST')).handled).toBe(false)
    expect(apiKeyAllowsRoute(['read'], route, 'GET')).toBe(true)
    expect(apiKeyAllowsRoute(['read'], route, 'POST')).toBe(false)
    expect(events.count()).toBe(123)
  })
})
