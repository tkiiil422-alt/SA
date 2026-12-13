import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { EventLog } from '../src/ledger/events.ts'
import { SystemIssueInputError } from '../src/ledger/system-issues.ts'
import { apiKeyAllowsRoute } from '../src/admin/api-keys.ts'

describe('系统问题总结', () => {
  const dbs: DatabaseSync[] = []
  function setup() {
    const db = new DatabaseSync(':memory:')
    dbs.push(db)
    let tick = 0
    const log = new EventLog(db, { keep: 1, now: () => new Date(++tick * 1000) })
    return { db, log, issues: log.issues }
  }
  afterEach(() => { for (const db of dbs.splice(0)) db.close() })

  it('merges repeated explicit reports, preserves timestamps and reopens only on a new occurrence', () => {
    const { db, log, issues } = setup()
    const first = issues.report('  手机上   API 超时 ')
    expect(first).toMatchObject({ description: '手机上 API 超时', source: 'user', count: 1, resolved: false })
    expect(issues.setResolved(first.id, true)).toMatchObject({ resolved: true, count: 1, lastAt: first.lastAt })
    const again = issues.report('手机上 api 超时')
    expect(again).toMatchObject({ id: first.id, firstAt: first.firstAt, count: 2, resolved: false })
    expect(again.lastAt > first.lastAt).toBe(true)
    expect(issues.setResolved(first.id, true, 1)).toBeUndefined()
    expect(log.count()).toBe(0)
    expect(new EventLog(db).issues.list()).toEqual([again])
  })

  it('counts trusted structured events once, without ticket data, raw logs, chat or model guesses', () => {
    const { db, log, issues } = setup()
    const text = 'private text'
    const data = { error: 'private extra' }
    for (const kind of ['director.message', 'director.auto_heal_start', 'director.upstream_truncation_detected',
      'assignment.ended', 'plugin.failed', 'toString', 'system.launcher', 'ticket.stalled.queue_stalled']) {
      log.add({ kind, level: 'warn', text, data })
    }
    log.add({ kind: 'system.backup', level: 'info', text, data })
    log.add({ kind: 'ticket.stalled', level: 'warn', text, data: { reason: 'queue_stalled' } })
    log.add({ kind: 'ticket.stalled', level: 'warn', text, data: { reason: 'private extra', diagnosticOnly: true } })
    expect(issues.count()).toBe(0)
    for (let n = 0; n < 2; n++) log.add({ kind: 'director.model_failed', level: 'warn', ticketId: 'private-id', text, data })
    log.add({ kind: 'ticket.stalled', level: 'warn', text, data: { reason: 'queue_stalled', diagnosticOnly: true, fingerprint: 'private-id' } })
    expect(issues.list()).toMatchObject([
      { kind: 'ticket.stalled.queue_stalled', source: 'system', count: 1 },
      { kind: 'director.model_failed', source: 'system', count: 2 },
    ])
    expect(JSON.stringify(db.prepare('SELECT * FROM system_issues').all())).not.toContain('private')
    for (let n = 0; n < 200; n++) log.add({ kind: 'other', text: 'ok' })
    expect(log.count()).toBeLessThan(20)
    expect(new EventLog(db).issues.count()).toBe(2)
  })

  it('keeps separate provenance and pages open and resolved issues', () => {
    const { log, issues } = setup()
    const user = issues.report('系统状态备份失败')
    log.add({ kind: 'system.backup', level: 'warn', text: 'failed' })
    issues.setResolved(user.id, true)
    expect(issues.count(false)).toBe(1)
    expect(issues.count(true)).toBe(1)
    expect(issues.list({ limit: 1, offset: 1 })).toEqual(issues.list({ resolved: true }))
    expect(issues.list({ resolved: false })).toMatchObject([{ source: 'system', count: 1 }])
    expect(issues.list({ resolved: true })).toMatchObject([{ source: 'user', count: 1 }])
  })

  it('rejects credentials, multiline logs, transcripts and oversized descriptions without echoes', () => {
    const { issues } = setup()
    for (const input of [' ', '行一\n行二', 'a'.repeat(241), '用户：发给我', '[ERROR] private', 'Bearer sensitive',
      'token=sensitive', 'API_KEY: sensitive', 'sk-private123', 'https://example.test/?key=private']) {
      expect(() => issues.report(input)).toThrow(SystemIssueInputError)
    }
    expect(issues.count()).toBe(0)
  })

  it('retains the audit API scope boundary', () => {
    expect(apiKeyAllowsRoute(['read'], '/events/issues', 'GET')).toBe(true)
    expect(apiKeyAllowsRoute(['read'], '/events/issues', 'POST')).toBe(false)
    expect(apiKeyAllowsRoute(['tickets'], '/events/issues/1', 'PUT')).toBe(false)
    expect(apiKeyAllowsRoute(['admin'], '/events/issues/1', 'PUT')).toBe(true)
  })
})
