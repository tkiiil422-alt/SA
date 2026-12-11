/**
 * SA助手默认优先打开对话（defaultSessionId）后端契约与删除自清理测试。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { createAdminApi } from '../src/admin/api.ts'
import { AdminAuth } from '../src/admin/auth.ts'
import { OptionsStore, defaultOptions } from '../src/admin/options.ts'
import type { AdminHost } from '../src/admin/host.ts'
import { DirectorService } from '../src/director/service.ts'
import { DirectorStore } from '../src/director/store.ts'
import { EventLog } from '../src/ledger/events.ts'
import { Ledger } from '../src/ledger/ledger.ts'

const dirs: string[] = []
const servers: Server[] = []

afterEach(async () => {
  for (const s of servers.splice(0)) {
    await new Promise<void>(resolve => s.close(() => resolve()))
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

async function bootHarness() {
  const root = mkdtempSync(join(tmpdir(), 'sa-dir-default-'))
  dirs.push(root)
  const db = new DatabaseSync(':memory:')
  const ledger = new Ledger(db)
  const events = new EventLog(db)
  const store = new DirectorStore(db)
  const options = new OptionsStore(join(root, 'options.json'), defaultOptions({}))
  const auth = new AdminAuth({ stateDir: root, env: { SA_ADMIN_PASSWORD: 'test-password-1234' } })
  auth.init()

  const host = {
    info: () => ({ version: '0.1.0', uptimeSec: 1, stateDir: root }),
    overview: () => ({
      paused: false,
      acceptMode: 'auto',
      slots: { used: 0, max: 4, reservedForPerson: 1 },
      tickets: { open: 0, running: 0, needsPerson: 0, endedToday: 0 },
      attentionTickets: [],
      host: { load1: 0.1, cpuCount: 4, memUsedPct: 30, diskFreeGb: 50 },
      upstream: { ok: true, model: 'test', provider: 'p1' },
    }),
    listTickets: () => ({ total: 0, items: [] }),
    getPolicy: () => ({ acceptMode: 'auto' }),
  } as unknown as AdminHost

  const director = new DirectorService({
    store,
    options,
    ledger,
    events,
    host,
    redact: s => s,
  })

  const cliToken = 'test-cli-token-secret'
  const api = createAdminApi({ host, auth, options, ledger, events, director, cliToken })
  const server = createServer((req, res) => {
    void api(req, res).then(handled => {
      if (!handled) {
        res.writeHead(404)
        res.end('not found')
      }
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  servers.push(server)
  const addr = server.address()
  const port = typeof addr === 'object' && addr ? addr.port : 0
  const baseUrl = `http://127.0.0.1:${port}`
  const headers = {
    authorization: `Bearer ${cliToken}`,
    'content-type': 'application/json',
  }
  return { baseUrl, headers, store, options }
}

describe('SA助手默认优先打开对话设置（backend API + 删除自清理）', () => {
  it('支持设置/查询/清除默认打开会话，拒绝不存在的会话，并在删除该会话时自动恢复自动模式', async () => {
    const { baseUrl, headers, store } = await bootHarness()
    const s1 = store.getOrCreateSession('web', 'u1', '网页主对话')
    const s2 = store.getOrCreateSession('feishu', 'ou_2', '飞书值守对话')

    // 1. 初始 defaultSessionId 为 null
    const list0 = await fetch(`${baseUrl}/api/director/sessions`, { headers }).then(r => r.json()) as any
    expect(list0.defaultSessionId).toBeNull()

    // 2. 设置不存在的会话返回 404
    const badRes = await fetch(`${baseUrl}/api/director/default-session`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ sessionId: 'non-existent-id' }),
    })
    expect(badRes.status).toBe(404)

    // 3. 将飞书对话设为默认打开
    const setRes = await fetch(`${baseUrl}/api/director/default-session`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ sessionId: s2.id }),
    })
    expect(setRes.status).toBe(200)
    const setJson = await setRes.json() as any
    expect(setJson.defaultSessionId).toBe(s2.id)

    // 4. GET /api/director/sessions 与 GET /api/settings/director 均持久化反映该默认会话
    const list1 = await fetch(`${baseUrl}/api/director/sessions`, { headers }).then(r => r.json()) as any
    expect(list1.defaultSessionId).toBe(s2.id)
    const cfg1 = await fetch(`${baseUrl}/api/settings/director`, { headers }).then(r => r.json()) as any
    expect(cfg1.defaultSessionId).toBe(s2.id)

    // 5. 删除默认会话后自动清回 null
    const delRes = await fetch(`${baseUrl}/api/director/sessions/${encodeURIComponent(s2.id)}`, {
      method: 'DELETE',
      headers,
    })
    expect(delRes.status).toBe(200)
    const list2 = await fetch(`${baseUrl}/api/director/sessions`, { headers }).then(r => r.json()) as any
    expect(list2.defaultSessionId).toBeNull()

    // 6. 设 s1 为默认后通过批量删除自动清回 null
    await fetch(`${baseUrl}/api/director/default-session`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ sessionId: s1.id }),
    })
    const batchRes = await fetch(`${baseUrl}/api/director/sessions/batch-delete`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ ids: [s1.id] }),
    })
    expect(batchRes.status).toBe(200)
    const list3 = await fetch(`${baseUrl}/api/director/sessions`, { headers }).then(r => r.json()) as any
    expect(list3.defaultSessionId).toBeNull()
  })
})
