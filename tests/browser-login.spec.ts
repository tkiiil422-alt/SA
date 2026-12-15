import { execFileSync } from 'node:child_process'
import { createHash, createPublicKey, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:https'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { chromium, type Page } from 'playwright-core'
import { describe, expect, it, vi } from 'vitest'
import { createAdminApi } from '../src/admin/api.ts'
import { AdminAuth } from '../src/admin/auth.ts'
import type { AdminHost } from '../src/admin/host.ts'
import { defaultOptions, OptionsStore } from '../src/admin/options.ts'
import { createAdminServer } from '../src/admin/server.ts'
import { loginPair, LoginStore } from '../src/browser/login-store.ts'
import { createBrowserPlugin } from '../src/browser/plugin.ts'
import { EventLog } from '../src/ledger/events.ts'
import { Ledger } from '../src/ledger/ledger.ts'
import { PluginRegistry } from '../src/plugins/registry.ts'

const origin = 'https://portal.example.invalid'
const other = 'https://other.example.invalid'
const synthetic = () => ({ username: 'example-' + randomUUID(), password: 'fake!' + randomUUID() })

describe('独立网页登录存储', () => {
  it('仅保存后建库；不共享凭据或通用密钥；加密、隔离、重启、替换、拒绝篡改与精确忘记', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ghosyn-login-storage-'))
    const folder = join(dir, 'browser-logins-v1')
    let store = new LoginStore(dir)
    const pair = synthetic()
    try {
      expect(store.version(origin)).toBe('')
      expect(existsSync(folder)).toBe(false)
      store.save(origin, pair, '')
      const first = store.version(origin)
      expect(first).toBeTruthy()
      expect(store.version(other)).toBe('')
      const name = readdirSync(folder).find(x => x !== 'vault.key')!
      const encrypted = readFileSync(join(folder, name))
      for (const text of [origin, pair.username, pair.password]) expect(encrypted.includes(text)).toBe(false)
      expect(existsSync(join(dir, 'vault.json'))).toBe(false)
      expect(existsSync(join(dir, 'vault.key'))).toBe(false)
      store.close()
      store = new LoginStore(dir)
      let matches = false
      await store.submit(origin, first, async item => { matches = item.password === pair.password && item.username === pair.username })
      expect(matches).toBe(true)
      const second = synthetic()
      store.save(origin, second, first)
      expect(() => store.forget(origin, first)).toThrow()
      store.save(other, pair, '')
      const version = store.version(other)
      store.forget(origin, store.version(origin))
      expect(store.version(origin)).toBe('')
      expect(store.version(other)).toBe(version)
      const otherName = readdirSync(folder).find(x => x !== 'vault.key')!
      writeFileSync(join(folder, otherName), encrypted)
      const send = vi.fn()
      await expect(store.submit(other, store.version(other), send)).rejects.toThrow()
      expect(send).not.toHaveBeenCalled()
      for (const password of ['123456', '1234-5678-1234-5678', 'a'.repeat(513), 'line\nbreak']) {
        expect(loginPair.safeParse({ username: 'fake', password }).success).toBe(false)
      }
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }) }
  }, 30000)
})

// Offline only. A fresh ephemeral test key and certificate, no trust-store changes. Chromium resolves
// both reserved .invalid names to this loopback listener and all other hosts to NOTFOUND.
it.runIf(process.env.SA_BROWSER_FIXTURE === '1')('隔离 HTTPS + Chrome：人工确认、同源单次登录、MFA 留在人工、禁止跨站 307', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ghosyn-login-fixture-'))
  const db = new DatabaseSync(':memory:')
  const key = join(dir, 'fixture.key')
  const cert = join(dir, 'fixture.crt')
  const openssl = process.platform === 'win32'
    ? resolve(dirname(execFileSync('where.exe', ['git.exe'], { encoding: 'utf8', windowsHide: true }).trim().split(/\r?\n/)[0]!), '../usr/bin/openssl.exe')
    : 'openssl'
  execFileSync(openssl, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=portal.example.invalid',
    '-addext', 'subjectAltName=DNS:portal.example.invalid,DNS:other.example.invalid', '-keyout', key, '-out', cert],
  { stdio: 'ignore', windowsHide: true })
  const spki = createHash('sha256').update(createPublicKey(readFileSync(cert)).export({ type: 'spki', format: 'der' })).digest('base64')
  const pair = synthetic()
  const seen: string[] = []
  let valid = false
  let redirect = 0
  const html = '<form method="post" action="/auth/login"><input name="username" autocomplete="username">' +
    '<input type="password" name="password" autocomplete="current-password"><button type="submit">登录</button></form>'
  const fixture = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, async (req, res) => {
    if (req.method === 'POST') {
      seen.push(req.headers.host + String(req.url))
      let raw = ''
      for await (const c of req) raw += c.toString()
      const body = new URLSearchParams(raw)
      valid = body.get('username') === pair.username && body.get('password') === pair.password
      if (redirect === 302) { res.writeHead(302, { location: '/mfa' }).end(); return }
      if (redirect === 307) { res.writeHead(307, { location: other + '/forbidden' }).end(); return }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end('<h1>身份验证</h1><input autocomplete="one-time-code">')
      return
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(req.url === '/mfa'
      ? '<input autocomplete="one-time-code">' : html)
  })
  await new Promise<void>(resolve => fixture.listen(0, '127.0.0.1', resolve))
  const port = (fixture.address() as { port: number }).port
  const auth = new AdminAuth({ stateDir: dir, env: { SA_ADMIN_PASSWORD: 'local-login-test' } })
  auth.init()
  const loginCookie = () => {
    const result = auth.login('127.0.0.1', 'local-login-test')
    if (!result.ok) throw new Error('test login failed')
    return 'sa_session=' + result.token
  }
  let current!: Page
  const plugin = createBrowserPlugin({
    stateDir: dir, origins: origin + ',' + other, paused: () => false, redact: text => text,
    session: id => ['private', 'another'].includes(id) ? { channel: 'web', userId: id } : undefined,
    launch: async (profile, options) => {
      const context = await chromium.launchPersistentContext(profile, {
        ...options, headless: true, proxy: undefined, args: [...(options?.args || []), '--no-proxy-server',
          '--ignore-certificate-errors-spki-list=' + spki, '--host-resolver-rules=MAP portal.example.invalid 127.0.0.1:' +
          port + ', MAP other.example.invalid 127.0.0.1:' + port + ', MAP * ~NOTFOUND'],
      })
      current = context.pages()[0]!
      return context
    },
  })
  const plugins = new PluginRegistry().register(plugin)
  const events = new EventLog(db)
  const watched = vi.fn()
  events.onAdd(watched)
  const api = createAdminApi({
    host: {} as AdminHost, auth, ledger: new Ledger(db), events, plugins, cliToken: 'login-fixture-cli',
    options: new OptionsStore(join(dir, 'options.json'), defaultOptions({})),
  })
  const server = createAdminServer({ api, staticHandler: () => false, port: 0 })
  try {
    const host = 'http://127.0.0.1:' + (await server.listen()).port
    const url = host + '/api/browser/'
    const headers = { 'x-sa-request': '1', 'content-type': 'application/json', cookie: loginCookie(), origin: host }
    let runId: string | undefined
    type Reply = { runId?: string; token?: string; canSave?: boolean; canSubmit?: boolean; saved?: boolean; state?: string; origin?: string }
    const post = async (data: object, path = 'login', overrides: Record<string, string> = {}) => {
      const result = await fetch(url + path, {
        method: 'POST', headers: { ...headers, ...overrides },
        body: JSON.stringify({ sessionId: 'private', ...(path === 'login' ? { runId } : {}), ...data }),
      })
      const raw = await result.text()
      for (const value of [pair.username, pair.password]) expect(raw.includes(value)).toBe(false)
      return { status: result.status, body: JSON.parse(raw) as Reply }
    }
    const open = async (href: string) => {
      const r = await post({ action: 'open', url: href + '/login' }, 'control')
      expect(r.body.state).toBe('human')
      runId = r.body.runId
    }
    const status = async () => (await post({ action: 'status' })).body
    expect((await fetch(url + 'login')).status).toBe(401)
    expect((await fetch(url + 'login', { headers })).status).toBe(405)
    expect((await post({}, 'login', { origin: other })).status).toBe(403)
    expect((await post({}, 'login', { authorization: 'Bearer login-fixture-cli' })).status).toBe(403)
    expect((await post({}, 'login', { 'x-sa-request': '' })).status).toBe(403)
    await open(origin)
    const initial = await status()
    expect(initial).toMatchObject({ canSave: true, canSubmit: true, origin, saved: false })
    expect(existsSync(join(dir, 'browser-logins-v1'))).toBe(false)
    const save = { ...pair, token: initial.token, action: 'save' }
    expect((await post({ ...save, origin: other })).status).toBe(409)
    expect((await post({ ...save, sessionId: 'another' })).status).toBe(409)
    expect((await post(save, 'login', { cookie: loginCookie() })).status).toBe(409)
    await current.evaluate("document.querySelector('form').action='https://other.example.invalid/login'")
    expect((await post(save)).status).toBe(409)
    expect((await status()).canSubmit).toBe(false)
    for (const extra of ['<iframe></iframe>', '<input type=password>', '<input autocomplete="one-time-code">', '<input autocomplete="cc-number">']) {
      await current.setContent(html + extra)
      expect((await status()).canSave).toBe(false)
    }
    for (const ambiguous of [html.replace('method="post"', 'method="get"'),
      html.replace('/auth/login', '/delete'), html.replace('<button', '<input type="hidden" name="amount"><button')]) {
      await current.setContent(ambiguous)
      expect((await status()).canSubmit).toBe(false)
    }
    await current.setContent(html)
    const fresh = await status()
    const saved = await post({ ...save, token: fresh.token })
    expect(saved.body.saved).toBe(true)
    expect((await post({ ...save, token: fresh.token })).status).toBe(409)
    expect(seen).toEqual([])
    const approve = { action: 'login', token: saved.body.token }
    const submitted = await post(approve)
    expect(submitted.body).toMatchObject({ submitted: true, human: true, saved: true })
    expect(valid).toBe(true)
    expect(seen).toEqual(['portal.example.invalid/auth/login'])
    expect((await post(approve)).status).toBe(409)
    expect((await post({ action: 'resume', runId }, 'control')).body.state).toBe('human')
    await post({ action: 'stop', runId }, 'control')
    const remaining: string[] = []
    for (const path of readdirSync(dir, { recursive: true, encoding: 'utf8' })) {
      const file = join(dir, path)
      const st = lstatSync(file, { throwIfNoEntry: false })
      if (!st?.isFile() || st.isSymbolicLink() || st.size > 16 * 1024 * 1024) continue
      const data = readFileSync(file)
      if ([pair.username, pair.password, encodeURIComponent(pair.password)].some(v =>
        data.includes(v) || data.includes(Buffer.from(v, 'utf16le')))) remaining.push(path)
    }
    expect(remaining).toEqual([])
    await open(other)
    expect((await status()).saved).toBe(false)
    await post({ action: 'stop', runId }, 'control')
    await open(origin)
    const existing = await status()
    expect(existing.saved).toBe(true)
    const forgot = await post({ action: 'forget', token: existing.token })
    expect(forgot.body.saved).toBe(false)
    redirect = 302
    expect((await post({ action: 'save_login', token: forgot.body.token, ...pair })).status).toBe(200)
    expect(current.url()).toBe(origin + '/mfa')
    await post({ action: 'stop', runId }, 'control')
    await open(origin)
    redirect = 307
    expect((await post({ action: 'login', token: (await status()).token })).status).toBe(409)
    expect(seen).toEqual(Array(3).fill('portal.example.invalid/auth/login'))
    expect(watched).not.toHaveBeenCalled()
    expect(Object.keys(plugin.directorQueries ?? {}).some(k => /login|password|secret/.test(k))).toBe(false)
  } finally {
    await plugin.stop?.()
    await current?.context().close().catch(() => {})
    await server.close()
    fixture.closeAllConnections()
    await new Promise<void>(resolve => fixture.close(() => resolve()))
    db.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 })
  }
}, 60000)
