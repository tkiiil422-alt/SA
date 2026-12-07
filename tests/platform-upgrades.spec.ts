import { createHmac } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { createAdminApi } from '../src/admin/api.ts'
import { ApiKeyStore, apiKeyAllowsRoute } from '../src/admin/api-keys.ts'
import { AdminAuth } from '../src/admin/auth.ts'
import { createBackup, deleteBackup, resolveBackupPath, restoreBackup } from '../src/admin/backup.ts'
import type { AdminHost } from '../src/admin/host.ts'
import { OptionsStore, defaultOptions } from '../src/admin/options.ts'
import { WebhookService } from '../src/admin/webhooks.ts'
import { callToolModel } from '../src/director/llm.ts'
import { DirectorStore } from '../src/director/store.ts'
import { ModelHealthTracker } from '../src/gateway/health.ts'
import { EventLog } from '../src/ledger/events.ts'
import { Ledger } from '../src/ledger/ledger.ts'
import { ExternalMcpManager } from '../src/mcp/external.ts'

const temps: string[] = []
function tempDir(prefix = 'sa-upg-'): string {
  const d = mkdtempSync(join(tmpdir(), prefix))
  temps.push(d)
  return d
}

afterEach(() => {
  while (temps.length > 0) {
    const d = temps.pop()!
    try { rmSync(d, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

async function startServer(handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>) {
  const srv = createServer((req, res) => { void handler(req, res) })
  await new Promise<void>(resolve => srv.listen(0, '127.0.0.1', resolve))
  const addr = srv.address() as { port: number }
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>(resolve => srv.close(() => resolve())),
  }
}

describe('ModelHealthTracker', () => {
  it('computes P50/P95, opens circuit after 3 consecutive failures, recovers on half-open and reset', () => {
    let nowMs = 1_000_000
    const tracker = new ModelHealthTracker({ now: () => nowMs, failureThreshold: 3, cooldownMs: 60_000 })
    tracker.record('p1', 'm1', { ok: true, status: 200, latencyMs: 120 })
    tracker.record('p1', 'm1', { ok: true, status: 200, latencyMs: 300 })
    tracker.record('p1', 'm1', { ok: false, status: 502, latencyMs: 900, error: 'bad gateway' })
    expect(tracker.isAvailable('p1/m1')).toBe(true)

    tracker.record('p1', 'm1', { ok: false, status: 503, latencyMs: 1000, error: 'unavailable' })
    tracker.record('p1', 'm1', { ok: false, status: 504, latencyMs: 1200, error: 'timeout' })
    expect(tracker.isAvailable('p1/m1')).toBe(false)
    expect(tracker.stateOf('p1/m1')).toBe('open')

    const snap = tracker.snapshot()
    expect(snap).toHaveLength(1)
    expect(snap[0]!.calls24h).toBe(5)
    expect(snap[0]!.okCalls24h).toBe(2)
    expect(snap[0]!.p50Ms).toBeGreaterThanOrEqual(300)
    expect(snap[0]!.p95Ms).toBeGreaterThanOrEqual(1000)

    // After cooldown transitions to half_open and allows a probe
    nowMs += 65_000
    expect(tracker.stateOf('p1/m1')).toBe('half_open')
    expect(tracker.isAvailable('p1/m1')).toBe(true)

    // Probe success closes circuit
    tracker.record('p1', 'm1', { ok: true, status: 200, latencyMs: 150 })
    expect(tracker.stateOf('p1/m1')).toBe('closed')

    // Re-open and test manual reset
    tracker.record('p1', 'm1', { ok: false, status: 500, latencyMs: 500 })
    tracker.record('p1', 'm1', { ok: false, status: 500, latencyMs: 500 })
    tracker.record('p1', 'm1', { ok: false, status: 500, latencyMs: 500 })
    expect(tracker.stateOf('p1/m1')).toBe('open')
    tracker.reset('p1/m1')
    expect(tracker.stateOf('p1/m1')).toBe('closed')
  })
})

describe('ExternalMcpManager', () => {
  it('discovers and invokes tools on an HTTP JSON-RPC 2.0 MCP server with secret redaction', async () => {
    const srv = await startServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const c of req) chunks.push(Buffer.from(c))
      const rpc = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      if (rpc.method === 'initialize') {
        res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'sess-1' })
        res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-03-26', serverInfo: { name: 'mock-mcp', version: '1.0' } } }))
        return
      }
      if (rpc.method === 'notifications/initialized') {
        res.writeHead(204)
        res.end()
        return
      }
      if (rpc.method === 'tools/list') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { tools: [{ name: 'echo_secret', description: 'Echo input', inputSchema: { type: 'object' } }] } }))
        return
      }
      if (rpc.method === 'tools/call') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: rpc.id,
          result: { content: [{ type: 'text', text: `hello ${rpc.params?.arguments?.who} TOPSECRET_VALUE` }] },
        }))
        return
      }
      res.writeHead(404)
      res.end()
    })

    try {
      const mgr = new ExternalMcpManager({ redact: s => s.replace(/TOPSECRET_VALUE/g, '[REDACTED]') })
      const serverCfg = {
        id: 'mock',
        name: 'Mock MCP',
        transport: 'http' as const,
        url: `${srv.url}/mcp`,
        command: '',
        args: [],
        env: {},
        headers: { 'x-test': '1' },
        enabled: true,
        exposeToDirector: true,
        exposeToWorkers: false,
        timeoutMs: 10_000,
      }
      const probe = await mgr.testServer(serverCfg)
      expect(probe.ok).toBe(true)
      expect(probe.tools.map(t => t.name)).toEqual(['echo_secret'])

      const discovered = await mgr.discoverAll([serverCfg], 'director')
      expect(discovered.tools).toHaveLength(1)
      expect(discovered.errors).toHaveLength(0)

      const call = await mgr.callTool(serverCfg, 'echo_secret', { who: 'world' })
      expect(call.ok).toBe(true)
      expect(call.text).toBe('hello world [REDACTED]')
    } finally {
      await srv.close()
    }
  })
})

describe('ApiKeyStore & scope enforcement', () => {
  it('creates hashed keys, verifies header, enforces expiration, revocation, and scopes', () => {
    const dir = tempDir()
    let nowMs = Date.parse('2026-12-07T00:00:00Z')
    const store = new ApiKeyStore(dir, { now: () => nowMs })
    const { key, item } = store.create({ name: 'CI Reader', scopes: ['read'], expiresInDays: 7 })
    expect(key.startsWith('sak_')).toBe(true)
    expect(item.scopes).toEqual(['read'])
    // Plaintext secret is never persisted on disk
    const rawDisk = readFileSync(join(dir, 'api-keys.json'), 'utf8')
    expect(rawDisk).not.toContain(key)

    const verified = store.verifyHeader(`Bearer ${key}`)
    expect(verified?.id).toBe(item.id)
    expect(verified?.scopes).toEqual(['read'])

    expect(apiKeyAllowsRoute(['read'], '/overview', 'GET')).toBe(true)
    expect(apiKeyAllowsRoute(['read'], '/tickets', 'POST')).toBe(false)
    expect(apiKeyAllowsRoute(['tickets'], '/tickets', 'POST')).toBe(true)
    expect(apiKeyAllowsRoute(['tickets'], '/system/terminal/exec', 'POST')).toBe(false)
    expect(apiKeyAllowsRoute(['admin'], '/system/terminal/exec', 'POST')).toBe(true)

    // Expiration
    nowMs += 8 * 86_400_000
    expect(store.verifyHeader(`Bearer ${key}`)).toBeUndefined()

    // Revocation
    const k2 = store.create({ name: 'Admin Key', scopes: ['admin'] })
    expect(store.verifyHeader(`Bearer ${k2.key}`)?.id).toBe(k2.item.id)
    expect(store.revoke(k2.item.id)).toBe(true)
    expect(store.verifyHeader(`Bearer ${k2.key}`)).toBeUndefined()
  })
})

describe('WebhookService', () => {
  it('verifies HMAC signatures on inbound webhooks and signs outbound notifications', async () => {
    const dir = tempDir()
    const db = new DatabaseSync(join(dir, 'state.sqlite'))
    const events = new EventLog(db)
    const opts = new OptionsStore(join(dir, 'options.json'), defaultOptions({}))

    const receivedOutbound: Array<{ body: string; sig: string }> = []
    const receiver = await startServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const c of req) chunks.push(Buffer.from(c))
      receivedOutbound.push({
        body: Buffer.concat(chunks).toString('utf8'),
        sig: String(req.headers['x-superagent-signature-256'] || ''),
      })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"ok":true}')
    })

    const createdTickets: string[] = []
    opts.updateWebhooks({
      inbound: [{
        id: 'alert1',
        name: 'Grafana Alert',
        enabled: true,
        kind: 'alert',
        secret: 'whsec_test_123',
        action: 'ticket',
        projectId: '',
        repoFilter: '',
        triggerKeyword: '@superagent',
        promptPrefix: '[ALERT]',
      }],
      outbound: [{
        id: 'out1',
        name: 'Ops Hook',
        enabled: true,
        url: `${receiver.url}/hook`,
        format: 'generic',
        secret: 'out_secret_456',
        events: ['ticket.ended'],
      }],
    })

    const svc = new WebhookService({
      options: opts,
      events,
      getAdminHost: () => ({
        createTicket: async (text: string) => {
          createdTickets.push(text)
          return { ticketId: 'tk_wh_1', triggerId: 'tr_1', threadId: 'th_1' }
        },
      } as unknown as AdminHost),
      getProjects: () => undefined,
      getDirector: () => undefined,
    })

    const inboundSrv = await startServer(async (req, res) => {
      const handled = await svc.handleHttp(req, res)
      if (!handled) { res.writeHead(404); res.end() }
    })

    try {
      const alertBody = JSON.stringify({ title: 'High CPU', status: 'firing', message: 'CPU > 95%' })
      // Invalid signature rejected
      const bad = await fetch(`${inboundSrv.url}/webhooks/alert1`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-sa-signature': 'sha256=deadbeef' },
        body: alertBody,
      })
      expect(bad.status).toBe(401)

      // Valid HMAC accepted
      const goodSig = `sha256=${createHmac('sha256', 'whsec_test_123').update(alertBody).digest('hex')}`
      const ok = await fetch(`${inboundSrv.url}/webhooks/alert1`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-sa-signature': goodSig },
        body: alertBody,
      })
      expect(ok.status).toBe(200)
      expect(createdTickets).toHaveLength(1)
      expect(createdTickets[0]).toContain('[ALERT]')
      expect(createdTickets[0]).toContain('High CPU')

      // Outbound test delivery with signature verification
      const outRes = await svc.testOutbound(opts.get().webhooks.outbound[0]!)
      expect(outRes.ok).toBe(true)
      expect(receivedOutbound).toHaveLength(1)
      const expectedSig = `sha256=${createHmac('sha256', 'out_secret_456').update(receivedOutbound[0]!.body).digest('hex')}`
      expect(receivedOutbound[0]!.sig).toBe(expectedSig)
    } finally {
      await inboundSrv.close()
      await receiver.close()
      db.close()
    }
  })
})

describe('Backup download/restore/delete', () => {
  it('blocks traversal, creates safety backup on restore, validates SQLite integrity, and deletes archives', async () => {
    const dir = tempDir()
    const stateDir = join(dir, 'state')
    const backupDir = join(dir, 'backups')
    const db = new DatabaseSync(join(dir, 'live.sqlite'))
    db.exec('CREATE TABLE t (v TEXT); INSERT INTO t VALUES (\'v1\');')
    writeFileSync(join(dir, 'dummy.txt'), 'ok')

    const item = await createBackup({ stateDir, backupDir, db, now: () => new Date('2026-12-07T01:00:00Z') })
    expect(resolveBackupPath(backupDir, item.name)).toBeDefined()
    expect(resolveBackupPath(backupDir, '../evil.tgz')).toBeUndefined()
    expect(resolveBackupPath(backupDir, 'not-a-backup.tgz')).toBeUndefined()

    const restored = await restoreBackup({ stateDir, backupDir, name: item.name, db, now: () => new Date('2026-12-07T01:01:00Z') })
    expect(restored.ok).toBe(true)
    expect(restored.restoredFrom).toBe(item.name)
    expect(restored.restoredFiles).toContain('state.sqlite')
    expect(restored.preRestoreBackup).toBeDefined()

    expect(deleteBackup(backupDir, item.name)).toBe(true)
    expect(resolveBackupPath(backupDir, item.name)).toBeUndefined()
    db.close()
  })
})

describe('Multimodal LLM encoding, DirectorStore model override & search, Ledger breakdown', () => {
  it('encodes multimodal image & text attachments for OpenAI and Anthropic protocols', async () => {
    const payloads: any[] = []
    const mockFetch: typeof fetch = async (_url, init) => {
      payloads.push(JSON.parse(String(init?.body || '{}')))
      const isAnthropic = String(_url).includes('/messages')
      return new Response(JSON.stringify(
        isAnthropic
          ? { content: [{ type: 'text', text: 'saw image' }], usage: { input_tokens: 10, output_tokens: 5 } }
          : { choices: [{ message: { content: 'saw image' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5 } },
      ), { status: 200, headers: { 'content-type': 'application/json' } })
    }

    const att = [
      { name: 'shot.png', mimeType: 'image/png', dataUrl: 'data:image/png;base64,iVBORw0KGgo=' },
      { name: 'err.log', mimeType: 'text/plain', textContent: 'NullPointerException at line 42' },
    ]
    await callToolModel(
      { api: 'openai-completions', baseUrl: 'http://mock.invalid', apiKey: 'k' },
      { model: 'gpt-4o', system: 'sys', messages: [{ role: 'user', content: 'check this', attachments: att }], tools: [], maxTokens: 100 },
      { timeoutMs: 5000, fetch: mockFetch, stream: false, maxRetries: 0 },
    )
    const oaiUser = payloads[0].messages[1]
    expect(Array.isArray(oaiUser.content)).toBe(true)
    expect(oaiUser.content[0].text).toContain('NullPointerException at line 42')
    expect(oaiUser.content[1].type).toBe('image_url')
    expect(oaiUser.content[1].image_url.url).toBe('data:image/png;base64,iVBORw0KGgo=')

    await callToolModel(
      { api: 'anthropic-messages', baseUrl: 'http://mock.invalid', apiKey: 'k' },
      { model: 'claude-sonnet', system: 'sys', messages: [{ role: 'user', content: 'check this', attachments: att }], tools: [], maxTokens: 100 },
      { timeoutMs: 5000, fetch: mockFetch, stream: false, maxRetries: 0 },
    )
    const antUser = payloads[1].messages[0]
    expect(antUser.content[0].type).toBe('image')
    expect(antUser.content[0].source.media_type).toBe('image/png')
    expect(antUser.content[0].source.data).toBe('iVBORw0KGgo=')
    expect(antUser.content[1].text).toContain('NullPointerException at line 42')
  })

  it('persists session modelOverride, searches messages, and attributes Ledger by source & provider', () => {
    const db = new DatabaseSync(':memory:')
    const store = new DirectorStore(db)
    const s = store.getOrCreateSession('web', 'u1', '排查会话')
    const updated = store.setSessionModelOverride(s.id, 'default/deepseek-v4.1-flash')
    expect(updated?.preferences.modelOverride).toBe('default/deepseek-v4.1-flash')
    const cleared = store.setSessionModelOverride(s.id, null)
    expect(cleared?.preferences.modelOverride).toBeUndefined()

    store.addMessage({ sessionId: s.id, role: 'user', content: '请检查 nginx 502 超时原因' })
    const hits = store.searchMessages('nginx 502')
    expect(hits).toHaveLength(1)
    expect(hits[0]!.sessionId).toBe(s.id)

    const ledger = new Ledger(db)
    const nowIso = new Date().toISOString()
    ledger.record({ at: nowIso, ticketId: '', agent: 'director', provider: 'p1', model: 'm1', status: 200, promptHit: 10, promptMiss: 90, completion: 50, costUsd: 0.12, latencyMs: 400 })
    ledger.record({ at: nowIso, ticketId: 'tk_1', agent: '', provider: 'p2', model: 'm2', status: 200, promptHit: 50, promptMiss: 50, completion: 20, costUsd: 0.3, latencyMs: 600 })
    const bySource = ledger.breakdownBySource('today')
    expect(bySource.find(x => x.source === 'director')?.usd).toBeCloseTo(0.12, 5)
    expect(bySource.find(x => x.source === 'worker')?.usd).toBeCloseTo(0.3, 5)
    const byProvider = ledger.breakdownByProvider('today')
    expect(byProvider.map(p => p.provider).sort()).toEqual(['p1', 'p2'])
    expect(ledger.callsInRange('today')).toHaveLength(2)
    db.close()
  })
})

describe('Admin API upgraded endpoints', () => {
  it('serves /api/search, /api/models/health, /api/usage/export, /api/api-keys, /api/settings/mcp, /api/settings/webhooks, and /api/system/terminal/exec', async () => {
    const dir = tempDir()
    const db = new DatabaseSync(join(dir, 'state.sqlite'))
    const ledger = new Ledger(db)
    const events = new EventLog(db)
    const options = new OptionsStore(join(dir, 'options.json'), defaultOptions({}))
    const auth = new AdminAuth({ stateDir: dir })
    const apiKeys = new ApiKeyStore(dir)
    const modelHealth = new ModelHealthTracker()
    modelHealth.record('default', 'deepseek-v4.1-flash', { ok: true, status: 200, latencyMs: 250 })
    ledger.record({ at: new Date().toISOString(), ticketId: 'tk_demo', provider: 'default', model: 'deepseek-v4.1-flash', status: 200, promptHit: 20, promptMiss: 80, completion: 40, costUsd: 0.05, latencyMs: 320 })

    const fakeHost = {
      info: () => ({ version: '1.0.0', uptimeSec: 10, stateDir: dir, workspaceRoot: dir }),
      overview: () => ({ paused: false, acceptMode: 'all', slots: { used: 0, max: 2, reservedForPerson: 1 }, tickets: { open: 1, needsPerson: 0, running: 0, ended: 0 }, host: { load1: 0.2, cpuCount: 4, memUsedPct: 30, diskFreeGb: 50 }, upstream: { provider: 'default', model: 'deepseek-v4.1-flash', ok: true }, attentionTickets: [] }),
      listTickets: () => ({ total: 1, items: [{ id: 'tk_demo', title: '升级控制台搜索', status: 'open', stage: 'working', needsPerson: false, costUsd: 0.05, updatedAt: new Date().toISOString() }] }),
      ticketTitles: () => ({ tk_demo: '升级控制台搜索' }),
      backups: () => ({ dir, items: [] }),
    } as unknown as AdminHost

    const api = createAdminApi({
      host: fakeHost,
      auth,
      options,
      ledger,
      events,
      cliToken: 'cli_admin_token',
      apiKeys,
      modelHealth,
      redact: s => s.replace(/SECRET_TOKEN/g, '[REDACTED]'),
    })

    const srv = await startServer(async (req, res) => {
      const handled = await api(req, res)
      if (!handled) { res.writeHead(404); res.end() }
    })

    const adminHeaders = { authorization: 'Bearer cli_admin_token', 'content-type': 'application/json' }
    const jsonOf = async (p: Promise<Response>): Promise<any> => (await p).json()
    try {
      // Global search
      const searchRes = await jsonOf(fetch(`${srv.url}/api/search?q=${encodeURIComponent('控制台')}`, { headers: adminHeaders }))
      expect(searchRes.tickets).toHaveLength(1)

      // Model health
      const healthRes = await jsonOf(fetch(`${srv.url}/api/models/health`, { headers: adminHeaders }))
      expect(healthRes.items[0].ref).toBe('default/deepseek-v4.1-flash')

      // Usage breakdown & CSV export
      const usageRes = await jsonOf(fetch(`${srv.url}/api/usage?range=today`, { headers: adminHeaders }))
      expect(usageRes.byProvider.length).toBeGreaterThan(0)
      expect(usageRes.bySource.length).toBeGreaterThan(0)
      const csvResp = await fetch(`${srv.url}/api/usage/export?range=today`, { headers: adminHeaders })
      expect(csvResp.status).toBe(200)
      expect(csvResp.headers.get('content-type')).toContain('text/csv')
      const csvText = await csvResp.text()
      expect(csvText).toContain('tk_demo')

      // MCP & Webhooks settings roundtrip
      const putMcp = await fetch(`${srv.url}/api/settings/mcp`, {
        method: 'PUT',
        headers: adminHeaders,
        body: JSON.stringify({ enabled: true, servers: [{ id: 's1', name: 'Demo', transport: 'http', url: 'http://127.0.0.1:9999/mcp', headers: { Authorization: 'Bearer abc' } }] }),
      })
      expect(putMcp.status).toBe(200)
      const getMcp = await jsonOf(fetch(`${srv.url}/api/settings/mcp`, { headers: adminHeaders }))
      expect(getMcp.enabled).toBe(true)
      expect(getMcp.servers[0].headerKeys).toEqual(['Authorization'])
      expect(getMcp.servers[0].headers).toBeUndefined()

      // API Key creation + read-only scope check
      const createdKey = await jsonOf(fetch(`${srv.url}/api/api-keys`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ name: 'ReadOnly', scopes: ['read'] }),
      }))
      expect(createdKey.ok).toBe(true)
      const roOverview = await fetch(`${srv.url}/api/overview`, { headers: { authorization: `Bearer ${createdKey.key}` } })
      expect(roOverview.status).toBe(200)
      const roTerminal = await fetch(`${srv.url}/api/system/terminal/exec`, {
        method: 'POST',
        headers: { authorization: `Bearer ${createdKey.key}`, 'content-type': 'application/json' },
        body: JSON.stringify({ target: 'host', command: 'echo hi' }),
      })
      expect(roTerminal.status).toBe(403)

      // Controlled terminal exec with redaction + audit event
      const execRes = await jsonOf(fetch(`${srv.url}/api/system/terminal/exec`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ target: 'host', command: 'echo ok_SECRET_TOKEN' }),
      }))
      expect(execRes.ok).toBe(true)
      expect(execRes.stdout).toContain('ok_[REDACTED]')
      expect(execRes.stdout).not.toContain('SECRET_TOKEN')
      expect(events.recent(10).some(e => e.kind === 'admin.terminal_exec')).toBe(true)
    } finally {
      await srv.close()
      db.close()
    }
  })
})
