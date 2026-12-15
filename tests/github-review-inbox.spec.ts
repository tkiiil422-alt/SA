import { createHmac } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createAdminApi } from '../src/admin/api.ts'
import { AdminAuth } from '../src/admin/auth.ts'
import type { AdminHost } from '../src/admin/host.ts'
import { defaultOptions, InboundWebhookRuleSchema, OptionsStore } from '../src/admin/options.ts'
import { WebhookService } from '../src/admin/webhooks.ts'
import { EventLog } from '../src/ledger/events.ts'
import { Ledger } from '../src/ledger/ledger.ts'
import { PluginRegistry } from '../src/plugins/registry.ts'
import { createSchedulerPlugin } from '../src/scheduler/plugin.ts'
import { SchedulerService } from '../src/scheduler/service.ts'
import { SchedulerStore } from '../src/scheduler/store.ts'

const secret = 'github-review-test-hmac-secret'
const repo = 'sample/weekly'
const rule = { id: 'new_issue', name: '收件', kind: 'github', action: 'review_issue', repoFilter: repo, secret }
const issue = { action: 'opened', repository: { full_name: repo }, issue: {
  number: 12, title: 'PRIVATE_TITLE', body: '@superagent PRIVATE_BODY', html_url: 'https://example.invalid/PRIVATE_URL',
} }
const label = (n: number) => 'aba35112-70da-4e2d-a055-' + String(n).padStart(12, '0')
const path = '/webhooks/new_issue/review'

describe('signed GitHub review-only events', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sa-inbox-'))
  const db = new DatabaseSync(join(dir, 'test.sqlite'))
  const options = new OptionsStore(join(dir, 'options.json'), defaultOptions({}))
  const events = new EventLog(db)
  const observed = vi.fn()
  const touched = vi.fn(() => undefined)
  const fetchFn = vi.fn(async () => new Response(''))
  const hooks = new WebhookService({ options, events, getAdminHost: touched, getDirector: touched, getProjects: touched, fetch: fetchFn })
  const server = createServer()
  let url = ''
  beforeAll(async () => {
    vi.stubEnv('SA_DEV_AUTO_AUTH', '0')
    const auth = new AdminAuth({ stateDir: dir, env: { SA_ADMIN_PASSWORD: 'review-inbox-test' } })
    auth.init()
    const scheduler = new SchedulerService({ store: new SchedulerStore(db), events, isPaused: () => false, dispatchTicket: async () => { throw new Error('unexpected dispatch') } })
    const plugins = new PluginRegistry()
    plugins.register(createSchedulerPlugin(scheduler))
    const api = createAdminApi({ host: {} as AdminHost, auth, events, ledger: new Ledger(db), options, plugins,
      cliToken: 'inbox-test-token', webhooks: hooks })
    server.on('request', async (req, res) => {
      if (!(await hooks.handleHttp(req, res)) && !(await api(req, res))) { res.statusCode = 404; res.end() }
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    url = 'http://127.0.0.1:' + (server.address() as { port: number }).port
    options.updateWebhooks({ inbound: [rule, { ...rule, id: 'new_pr', action: 'review_pr' },
      { ...rule, id: 'off', enabled: false }, { ...rule, id: 'old', action: 'director', enabled: false }],
      outbound: [{ id: 'all', name: 'Wildcard', events: ['*'], url: 'https://example.invalid' }] })
    events.onAdd(ev => { observed(ev); hooks.dispatchEvent(ev.kind, 'test', ev.text) })
  })
  afterAll(async () => {
    vi.unstubAllEnvs()
    await new Promise<void>(resolve => server.close(() => resolve()))
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const deliver = (body: unknown = issue, delivery = label(1), event = 'issues', endpoint = path, valid = true) => {
    const text = JSON.stringify(body)
    const sig = createHmac('sha256', secret).update(valid ? text : 'unrelated').digest('hex')
    return fetch(url + endpoint, { method: 'POST', body: text, headers: {
      'x-hub-signature-256': 'sha256=' + sig, 'x-github-event': event, 'x-github-delivery': delivery,
      authorization: 'Bearer ' + secret, 'content-type': 'application/json',
    } })
  }
  const inbox = () => fetch(url + '/api/schedules/event-inbox', { headers: { authorization: 'Bearer inbox-test-token' } })

  it('requires an explicit rule with a precise repository and HMAC; refuses other routes and unauthenticated reads', async () => {
    for (const patch of [{ repoFilter: '' }, { repoFilter: 'sample/*' }, { secret: '' }, { kind: 'generic' }]) {
      expect(InboundWebhookRuleSchema.safeParse({ ...rule, ...patch }).success).toBe(false)
    }
    expect(() => options.updateWebhooks({ inbound: [rule, { ...rule, action: 'ticket' }] })).toThrow()
    expect((await deliver(issue, label(4), 'issues', path, false)).status).toBe(401)
    expect((await deliver(issue, '', 'issues')).status).toBe(400)
    for (const endpoint of ['/webhooks/new_issue', '/webhooks/off/review', '/webhooks/old/review', '/github/events']) {
      expect((await deliver(issue, label(4), 'issues', endpoint)).status).toBe(404)
    }
    expect((await fetch(url + '/api/schedules/event-inbox')).status).toBe(401)
    expect((await fetch(url + '/api/schedules/event-inbox', {
      method: 'DELETE', headers: { authorization: 'Bearer inbox-test-token' },
    })).status).toBe(405)
    expect(await (await inbox()).json()).toMatchObject({ items: [] })
    expect(observed).not.toHaveBeenCalled()
  })

  it('retains legacy ping regardless of rule order; stale review URLs never invoke replacement actions', async () => {
    const original = options.get().webhooks.inbound
    const legacy = { ...rule, id: 'legacy', action: 'director' }
    try {
      for (const inbound of [[rule, legacy], [legacy, rule]]) {
        options.updateWebhooks({ inbound })
        expect(await (await deliver({}, label(9), 'ping', '/github/events')).json()).toMatchObject({ pong: true, ruleId: 'legacy' })
        expect(await (await deliver({}, label(10), 'ping')).json()).toMatchObject({ status: 'skipped' })
      }
      options.updateWebhooks({ inbound: [{ ...rule, action: 'ticket' }] })
      expect((await deliver()).status).toBe(404)
      expect(touched).not.toHaveBeenCalled()
      expect(observed).not.toHaveBeenCalled()
    } finally { options.updateWebhooks({ inbound: original }) }
  })

  it('ignores unexpected actions, mismatched repository, push and malformed facts without touching other services', async () => {
    for (const [data, event] of [[issue, 'push'], [issue, 'pull_request'], [{ ...issue, action: 'closed' }, 'issues'],
      [{ ...issue, repository: {} }, 'issues'], [{ ...issue, repository: { full_name: 'sample/other' } }, 'issues'],
      [{ ...issue, issue: { number: -1 } }, 'issues']] as const) {
      expect(await (await deliver(data, label(6), event)).json()).toMatchObject({ status: 'skipped' })
    }
    expect(await (await inbox()).json()).toMatchObject({ items: [] })
    expect(touched).not.toHaveBeenCalled()
    expect(observed).not.toHaveBeenCalled()
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('deduplicates redelivery and changed unsigned delivery IDs, retaining only minimal facts across reconstruction', async () => {
    const results = await Promise.all([deliver(), deliver()].map(async request => (await (await request).json() as { status: string }).status))
    expect(results.sort()).toEqual(['accepted', 'duplicate'])
    expect(await (await deliver(issue, label(2))).json()).toMatchObject({ status: 'duplicate' })
    const pr = { action: 'opened', repository: { full_name: 'SAMPLE/weekly' }, pull_request: { number: 73, title: 'PRIVATE_PR' } }
    expect(await (await deliver(pr, label(3), 'pull_request', '/webhooks/new_pr/review')).json()).toMatchObject({ status: 'accepted' })
    const data = await (await inbox()).json() as { items: Array<Record<string, unknown>> }
    expect(data.items).toMatchObject([{ repo, kind: 'pull_request', number: 73, duplicates: 0 }, { repo, kind: 'issues', number: 12, duplicates: 2 }])
    expect(new EventLog(db).reviewInbox.list()).toEqual(data.items)
    const raw = JSON.stringify(db.prepare('SELECT * FROM github_review_inbox').all()) + JSON.stringify(data)
    for (const value of ['PRIVATE_', label(1), secret, '@superagent']) expect(raw).not.toContain(value)
    expect(observed).not.toHaveBeenCalled()
    expect(touched).not.toHaveBeenCalled()
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('retains only the latest 500 accepted events and presents the latest 50', () => {
    const local = new DatabaseSync(':memory:')
    try {
      const journal = new EventLog(local).reviewInbox
      const push = (n: number) => journal.receive({ ruleId: 'bounded', repo, kind: 'issues', number: n }, label(n))
      for (let n = 1; n <= 501; n++) push(n)
      expect(push(2)).toBe('duplicate')
      expect(journal.list().map(row => row.number)).toEqual(Array.from({ length: 50 }, (_, index) => 501 - index))
      expect(journal.list(500).length).toBe(500)
      expect(journal.list(1).map(row => row.number)).toEqual([501])
      expect(local.prepare('SELECT count(*) AS n, min(number) AS oldest FROM github_review_inbox').get())
        .toMatchObject({ n: 500, oldest: 2 })
      expect(push(1)).toBe('accepted')
    } finally { local.close() }
  })

  it('persists read state on the exact verified receipt only, never replaying its side effects', async () => {
    const target = { ...issue, issue: { number: 92 } }
    expect(await (await deliver(target, label(92))).json()).toMatchObject({ status: 'accepted' })
    const endpoint = url + '/api/schedules/event-inbox'
    const headers = { authorization: 'Bearer inbox-test-token' }
    const read = async (limit: number) =>
      (await (await fetch(endpoint + '?limit=' + limit, { headers })).json() as { items: Array<Record<string, unknown>> }).items
    const entry = (await read(1))[0]!
    expect(entry).toMatchObject({ repo, number: 92, readAt: null })
    const { id, ruleId, kind, number, receivedAt } = entry
    const body = { id, ruleId, repo, kind, number, receivedAt, read: true }
    const mark = (patch: Record<string, unknown> = {}, auth = true) => fetch(endpoint + '/read', {
      method: 'PUT', headers: { 'content-type': 'application/json', 'x-sa-request': '1', ...(auth ? headers : {}) },
      body: JSON.stringify({ ...body, ...patch }),
    })
    expect((await mark({}, false)).status).toBe(401)
    expect((await fetch(endpoint + '/read', { headers })).status).toBe(405)
    for (const patch of [{ id: -1 }, { number: 0 }, { read: 'no' }, { body: 'PRIVATE_DATA' }]) {
      expect((await mark(patch)).status).toBe(400)
    }
    for (const patch of [{ repo: 'sample/other' }, { id: 999 }, { ruleId: 'another' },
      { kind: 'pull_request' }, { number: 91 }, { receivedAt: '2026-02-03T00:00:00.000Z' }]) {
      expect((await mark(patch)).status).toBe(404)
    }
    expect((await read(1))[0]?.readAt).toBeNull()
    expect((await mark()).status).toBe(200)
    const seen = (await read(1))[0]?.readAt
    expect(typeof seen).toBe('string')
    expect((await mark()).status).toBe(200)
    expect(await (await deliver(target, label(93))).json()).toMatchObject({ status: 'duplicate' })
    expect(new EventLog(db).reviewInbox.list()[0]).toMatchObject({ id, readAt: seen, duplicates: 1 })
    expect((await mark({ read: false })).status).toBe(200)
    expect((await read(1))[0]?.readAt).toBeNull()
    expect(observed).not.toHaveBeenCalled()
    expect(touched).not.toHaveBeenCalled()
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('upgrades pre-read-state inboxes in place without losing receipts or deduplication', () => {
    const local = new DatabaseSync(':memory:')
    try {
      const target = { ruleId: 'legacy', repo, kind: 'issues' as const, number: 91 }
      const before = new EventLog(local).reviewInbox
      before.receive(target, label(91))
      local.exec('ALTER TABLE github_review_inbox DROP COLUMN read_at')
      const after = new EventLog(local).reviewInbox
      expect(after.receive(target, label(91))).toBe('duplicate')
      expect(after.list()).toMatchObject([{ ...target, readAt: null, duplicates: 1 }])
    } finally { local.close() }
  })
})
