import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { chromium, type Page } from 'playwright-core'
import { describe, expect, it } from 'vitest'
import { createAdminApi } from '../src/admin/api.ts'
import { AdminAuth } from '../src/admin/auth.ts'
import type { AdminHost } from '../src/admin/host.ts'
import { defaultOptions, OptionsStore } from '../src/admin/options.ts'
import { createAdminServer } from '../src/admin/server.ts'
import { ConversationFiles, FileLimit, maxFile } from '../src/browser/conversation-files.ts'
import { BrowserDownloads } from '../src/browser/downloads.ts'
import { createBrowserPlugin } from '../src/browser/plugin.ts'
import { EventLog } from '../src/ledger/events.ts'
import { Ledger } from '../src/ledger/ledger.ts'
import { PluginRegistry } from '../src/plugins/registry.ts'

const origin = 'https://documents.example.invalid'
const other = 'https://other.example.invalid'
const bytes = Buffer.from('私有内容 ‘Ghosyn’ only in the file.\n')
const name = '月报.txt'

describe('浏览器会话成果', () => {
  it('候选必须是同源普通文件；排除额外参数、危险名称、凭据、动作链接、跨域与重复项', () => {
    const store = new BrowserDownloads('')
    try {
      const candidates = store.index('run', new URL(origin + '/private?key=hidden'), [
        origin + '/my/' + name, origin + '/my/' + name, other + '/second.pdf', origin + '/CON.txt',
        origin + '/weekly.pdf?token=hidden', origin + '/weekly.pdf?p=login', origin + '/weekly.pdf#page', origin + '/setup.exe',
        origin + '/app.html', origin + '/image.svg', origin + '/secret/token.txt',
        origin + '/remove/report.pdf', origin + '/x.exe.txt', origin + '/pay/weekly.txt', origin + '/evil%2fok.pdf',
        origin + '/report%0a.txt', origin + '/file%3aads.txt', 'https://name@documents.example.invalid/good.txt',
      ].map(href => ({ href, label: '报告' })), new Set([origin, other]))
      expect(candidates).toEqual([{ ref: expect.any(String), name, origin }])
      expect(store.choices('different')).toEqual([])
      store.invalidate('run')
      expect(store.choices('run')).toEqual([])
    } finally { store.close() }
  })

  it('有界存储：拒绝伪装、超限与跨会话读取；重启后仍有效，到期后清除', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ghosyn-file-store-'))
    let now = Date.now()
    let files = new ConversationFiles(dir, () => now)
    try {
      const add = (file: string, data: Buffer, type = 'text/plain') => files.add('a', file, origin, type, data)
      for (const [file, text, mime] of [
        ['fake.pdf', 'not a PDF', 'application/pdf'], ['fake.txt', '<!doctype html>', 'text/plain'],
        ['fake.txt', 'MZbinary', 'text/plain'], ['fake.csv', 'x,=1+1', 'text/csv'],
        ['bad.txt', 'body', 'text/html'], ['bad.json', 'broken', 'application/json'],
        ['../bad.txt', 'hi', 'text/plain'],
      ] as const) expect(() => add(file, Buffer.from(text), mime)).toThrow()
      expect(() => add('huge.txt', Buffer.alloc(maxFile + 1, 65))).toThrow()
      const file = add(name, bytes)
      expect(files.read('b', file.id)).toBeUndefined()
      expect(files.list('b')).toEqual([])
      expect(file.sha256).toBe(createHash('sha256').update(bytes).digest('hex'))
      for (let n = 1; n < 12; n++) add(name, bytes)
      expect(() => add(name, bytes)).toThrow(FileLimit)
      files.close()
      files = new ConversationFiles(dir, () => now)
      expect(Buffer.from(files.read('a', file.id)!.body)).toEqual(bytes)
      now += 24 * 3600000
      expect(files.read('a', file.id)).toBeUndefined()
      expect(files.list('a')).toEqual([])
    } finally { files.close(); rmSync(dir, { recursive: true, force: true }) }
  })
})

// Real headless browser and cookie-authenticated local HTTP. All website requests are fulfilled in-memory.
it.runIf(process.env.SA_BROWSER_FIXTURE === '1')('真实 Chromium：显式同源下载、取消、隔离、超限、跨站拒绝，停浏览器后领取', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ghosyn-browser-files-'))
  const db = new DatabaseSync(':memory:')
  const auth = new AdminAuth({ stateDir: dir, env: { SA_ADMIN_PASSWORD: 'files-test-only' } })
  auth.init()
  const login = auth.login('127.0.0.1', 'files-test-only')
  if (!login.ok) throw new Error('login failed')
  const pending = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const requests: string[] = []
  let authorized = true
  let current!: Page
  const plugin = createBrowserPlugin({
    stateDir: dir, origins: origin + ',' + other, paused: () => false, redact: text => text,
    session: id => authorized && ['private', 'another'].includes(id) ? { channel: 'web', userId: id } : undefined,
    launch: async (profile, options) => {
      expect(options?.acceptDownloads).toBe(false)
      const context = await chromium.launchPersistentContext(profile, { ...options, headless: true })
      current = context.pages()[0]!
      await context.route('**/*', async route => {
        const request = route.request()
        const u = new URL(request.url())
        requests.push(u.origin + u.pathname)
        if (u.origin !== origin || request.method() !== 'GET') return route.abort()
        if (u.pathname === '/') {
          await route.fulfill({ contentType: 'text/html; charset=utf-8', body:
            '<script>window.fetch=()=>{throw new Error("page world must not be used")}</script>' +
            '<a href="/export/月报.txt" download="evil.exe">月报</a>' +
            '<a href="/hidden.txt" hidden>不可见</a><a href="/private.txt?auth=hidden">参数链接</a>' +
            '<a href="/redirect.txt">跳转</a><a href="/large.txt">超限</a><a href="/slow.txt">慢</a>' +
            '<a href="/app.txt">错误类型</a><a href="/moved.txt">失效链接</a><a href="/later.txt">移除对话</a>' +
            '<a href="' + other + '/other.txt">跨站</a>' })
          return
        }
        if (u.pathname === '/later.txt') authorized = false
        if (u.pathname === '/slow.txt') { pending.resolve(); await release.promise }
        if (u.pathname === '/redirect.txt') return route.fulfill({ status: 302, headers: { location: other + '/private.txt' } })
        if (u.pathname === '/large.txt') return route.fulfill({ contentType: 'text/plain', body: Buffer.alloc(maxFile + 1, 65) })
        if (u.pathname === '/app.txt') return route.fulfill({ contentType: 'text/html', body: '<p>not a file</p>' })
        if (!(await request.allHeaders()).cookie?.includes('demo=synthetic')) return route.fulfill({ status: 401 })
        await route.fulfill({ contentType: 'text/plain; charset=utf-8', body: bytes,
          headers: { 'content-disposition': 'attachment; filename="unsafe.exe"' } }).catch(() => {})
      })
      return context
    },
  })
  const plugins = new PluginRegistry().register(plugin)
  const api = createAdminApi({
    host: {} as AdminHost, auth, ledger: new Ledger(db), events: new EventLog(db), plugins,
    cliToken: 'files-cli', options: new OptionsStore(join(dir, 'options.json'), defaultOptions({})),
  })
  const server = createAdminServer({ api, staticHandler: () => false, port: 0 })
  try {
    const { port } = await server.listen()
    const host = 'http://127.0.0.1:' + port
    const root = host + '/api/browser/'
    const headers = { 'x-sa-request': '1', 'content-type': 'application/json', cookie: 'sa_session=' + login.token, origin: host }
    const post = (data: object, path = 'files') => fetch(root + path, {
      method: 'POST', headers, body: JSON.stringify({ sessionId: 'private', ...data }),
    })
    const files = root + 'files?sessionId=private'
    expect((await fetch(files)).status).toBe(401)
    expect((await fetch(files, { headers: { authorization: 'Bearer files-cli' } })).status).toBe(403)
    expect((await fetch(files, { method: 'POST', headers: { cookie: headers.cookie } })).status).toBe(403)
    expect((await fetch(files, { method: 'POST', headers: { ...headers, origin: other }, body: '{}' })).status).toBe(403)
    const opened = await post({ action: 'open', url: origin }, 'control')
    const { runId } = await opened.json() as { runId: string }
    expect(runId).toBeTruthy()
    await current.evaluate("document.cookie='demo=synthetic;Secure;Path=/'")
    const scan = await post({ runId, action: 'scan' })
    const metadata = await scan.json() as { items: unknown[]; choices: Array<{ name: string; ref: string }> }
    expect(metadata.items).toEqual([])
    expect(metadata.choices.map(x => x.name)).toEqual([name, 'redirect.txt', 'large.txt', 'slow.txt', 'app.txt', 'moved.txt', 'later.txt'])
    expect(JSON.stringify(metadata)).not.toMatch(/hidden|evil|synthetic|月报\.txt\?/)
    expect(requests.filter(url => url.endsWith('.txt'))).toEqual([])
    const ref = (file: string) => metadata.choices.find(x => x.name === file)!.ref
    const save = (file: string, patch = {}) => post({ runId, action: 'save', ref: ref(file), ...patch })
    expect((await save(name, { sessionId: 'another' })).status).toBe(409)
    expect((await save(name, { runId: '00000000-0000-4000-8000-000000000001' })).status).toBe(409)
    expect((await save(name, { url: other + '/b.txt' })).status).toBe(409)
    await current.evaluate("Array.from(document.links).find(a=>a.href.endsWith('/moved.txt')).remove()")
    for (const file of ['moved.txt', 'app.txt', 'redirect.txt', 'large.txt']) expect((await save(file)).status).toBe(409)
    expect(requests).not.toContain(other + '/private.txt')
    expect(requests).not.toContain(origin + '/moved.txt')
    expect((await save('later.txt')).status).toBe(409)
    expect(authorized).toBe(false)
    authorized = true
    const slow = save('slow.txt')
    await pending.promise
    const cancel = await post({ runId, ref: ref('slow.txt'), action: 'cancel' })
    release.resolve()
    expect(cancel.status).toBe(200)
    expect((await slow).status).toBe(409)
    const saved = await save(name)
    const result = await saved.json() as { items: Array<{ id: string }> }
    expect(result.items).toEqual([expect.objectContaining({ name, origin, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') })])
    expect(JSON.stringify(result)).not.toMatch(/私有内容|unsafe|synthetic|\\export\\|\/export\//)
    expect((await save(name)).status).toBe(409)
    expect((await post({ action: 'stop', runId }, 'control')).status).toBe(200)
    const id = result.items[0]!.id
    expect((await fetch(root + 'files?sessionId=another&id=' + id, { headers })).status).toBe(404)
    expect((await fetch(files + '&id=../../other', { headers })).status).toBe(404)
    const receipt = await fetch(files + '&id=' + id, { headers })
    expect(receipt.status).toBe(200)
    expect(receipt.headers.get('content-type')).toBe('application/octet-stream')
    expect(receipt.headers.get('content-disposition')).toContain("attachment; filename=\"file.txt\"; filename*=UTF-8''" + encodeURIComponent(name))
    expect(receipt.headers.get('x-content-type-options')).toBe('nosniff')
    expect(Buffer.from(await receipt.arrayBuffer())).toEqual(bytes)
  } finally {
    release.resolve()
    await plugin.stop?.()
    await server.close()
    db.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  }
}, 60000)
