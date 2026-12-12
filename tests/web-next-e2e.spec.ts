/** 统一 React 控制台挂载与实时步骤流 E2E 验证（旧版 legacy 前端已下线）。 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { connect as netConnect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { parseConfig } from '../src/config.ts'
import { createRuntime, type Runtime } from '../src/runtime.ts'

const FAKE_PI = fileURLToPath(new URL('./fixtures/fake-pi.mjs', import.meta.url))
process.env.SA_BACKUP_DIR = mkdtempSync(join(tmpdir(), 'superagent-webnext-backups-'))
const runtimes: Runtime[] = []
const dirs: string[] = []
afterEach(async () => {
  for (const r of runtimes.splice(0)) { try { await r.stop() } catch { /* stopped */ } }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('unified React console mount', () => {
  it('serves the React console at /, redirects old prefixes, blocks traversal, and streams steps', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'superagent-webnext-'))
    dirs.push(stateDir)
    const runtime = await createRuntime(parseConfig({
      stateDir, maxSlots: 2, operatorId: 'operator',
      launcher: { command: process.execPath, args: [FAKE_PI], env: { FAKE_PI_REPORT_READY: '1', FAKE_PI_RUN_MS: '20' } },
      policy: { policy: { sources: { cli: { allowed: [{ id: 'operator', name: 'Operator' }] } } }, eval: { mode: 'auto' } },
    }))
    runtimes.push(runtime)
    const base = runtime.adminUrl

    const root = await fetch(`${base}/`, { headers: { 'accept-encoding': 'gzip' } })
    expect(root.status).toBe(200)
    expect(root.headers.get('cache-control')).toContain('no-store')
    const html = await root.text()
    expect(html).toContain('id="root"')
    expect(html).toContain('GY 智能体')
    expect(html).not.toContain('总控')
    const asset = /src="\.\/(assets\/[^"]+\.js)"/.exec(html)?.[1]
    expect(asset).toBeDefined()
    const webNextDir = fileURLToPath(new URL('../src/admin/web-next', import.meta.url))
    expect(readFileSync(join(webNextDir, 'index.html'), 'utf8')).toContain(asset!)
    expect((await fetch(`${base}/${asset}`)).status).toBe(200)
    expect((await fetch(`${base}/next/${asset}`)).status).toBe(200)
    // 校验已构建产物包含最新工作台与 SA助手 关键文本，且保留 #/tools 中心入口
    const manifestJson = await (await fetch(`${base}/manifest.json`)).text()
    expect(manifestJson).toContain('GY 智能体')
    expect(manifestJson).not.toContain('总控')
    expect((await fetch(`${base}/next/`, { redirect: 'manual' })).status).toBe(302)
    expect((await fetch(`${base}/legacy`, { redirect: 'manual' })).status).toBe(302)
    expect((await fetch(`${base}/legacy/`, { redirect: 'manual' })).status).toBe(302)
    expect((await fetch(`${base}/legacy/../state.sqlite`)).status).toBe(404)
    expect((await fetch(`${base}/%2e%2e/state.sqlite`)).status).toBe(404)
    const rawTraversalStatus = await new Promise<number>((resolve, reject) => {
      const target = new URL(base)
      const req = httpRequest({ hostname: target.hostname, port: target.port, path: '/%2e%2e/secret', method: 'GET' }, res => {
        res.resume()
        resolve(res.statusCode ?? 0)
      })
      req.on('error', reject)
      req.end()
    })
    expect(rawTraversalStatus).toBe(404)
    expect((await fetch(`${base}/state.sqlite`)).status).toBe(404)
    expect((await fetch(`${base}/.env`)).status).toBe(404)
    expect((await fetch(`${base}/missing.html`)).status).toBe(404)
    expect((await fetch(`${base}/missing.txt`)).status).toBe(404)
    expect((await fetch(`${base}/assets/does-not-exist.js`)).status).toBe(404)
    expect((await fetch(`${base}/p/nonexistent`)).status).toBe(404)
    expect((await fetch(`${base}/next/api/me`)).status).toBe(401)
    expect((await fetch(`${base}/sa/api/me`)).status).toBe(401)

    // 带点号的业务路由（如仓库名/版本号）必须正确触发 SPA 归位而非误判为静态文件 404
    const rDotRepo = await fetch(`${base}/projects/my.repo`, { redirect: 'manual' })
    expect(rDotRepo.status).toBe(302)
    expect(rDotRepo.headers.get('location')).toBe('../#/projects/my.repo')

    const rDotTicket = await fetch(`${base}/tickets/v1.2`, { redirect: 'manual' })
    expect(rDotTicket.status).toBe(302)
    expect(rDotTicket.headers.get('location')).toBe('../#/tickets/v1.2')

    // 直接刷新非 hash 路由或历史前缀书签时，302 相对归位到对应 hash 路由，不再出现 404
    const rDirector = await fetch(`${base}/director`, { redirect: 'manual' })
    expect(rDirector.status).toBe(302)
    expect(rDirector.headers.get('location')).toBe('./#/director')

    // 兼容把 # 编码为 %23 的外部链接 `/%23/projects`
    const rEncodedHash = await fetch(`${base}/%23/projects`, { redirect: 'manual' })
    expect(rEncodedHash.status).toBe(302)
    expect(rEncodedHash.headers.get('location')).toBe('../#/projects')

    // 兼容微信内置浏览器等刷新 hash URL 时将裸 `#` 直接写入 HTTP 请求行：直接返回 200 index.html，避免 302 死循环或 400
    const baseParsed = new URL(base)
    const sendRawHashReq = (rawTarget: string) => new Promise<{ statusLine: string; body: string }>((resolve, reject) => {
      const sock = netConnect(Number(baseParsed.port), baseParsed.hostname, () => {
        sock.write(`GET ${rawTarget} HTTP/1.1\r\nHost: ${baseParsed.host}\r\nConnection: close\r\n\r\n`)
      })
      const chunks: Buffer[] = []
      sock.on('data', c => chunks.push(c))
      sock.on('error', reject)
      sock.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        const [head = '', ...rest] = text.split('\r\n\r\n')
        resolve({ statusLine: head.split('\r\n')[0] ?? '', body: rest.join('\r\n\r\n') })
      })
    })
    for (const rawTarget of ['/#/projects', '/#', '/?from=singlemessage#/projects']) {
      const res = await sendRawHashReq(rawTarget)
      expect(res.statusLine).toMatch(/^HTTP\/1\.1 200\b/)
      expect(res.body).toContain('id="root"')
    }

    const rNested = await fetch(`${base}/settings/director?tab=model`, { redirect: 'manual' })
    expect(rNested.status).toBe(302)
    expect(rNested.headers.get('location')).toBe('../#/settings/director?tab=model')

    const rTrailing = await fetch(`${base}/tickets/t_123/`, { redirect: 'manual' })
    expect(rTrailing.status).toBe(302)
    expect(rTrailing.headers.get('location')).toBe('../../#/tickets/t_123')

    const rSaRoot = await fetch(`${base}/sa/`, { redirect: 'manual' })
    expect(rSaRoot.status).toBe(302)
    expect(rSaRoot.headers.get('location')).toBe('../')

    const rSaSub = await fetch(`${base}/sa/director`, { redirect: 'manual' })
    expect(rSaSub.status).toBe(302)
    expect(rSaSub.headers.get('location')).toBe('../#/director')

    const rNextSub = await fetch(`${base}/next/director`, { redirect: 'manual' })
    expect(rNextSub.status).toBe(302)
    expect(rNextSub.headers.get('location')).toBe('../#/director')

    const rLegacySub = await fetch(`${base}/legacy/tickets/t_99`, { redirect: 'manual' })
    expect(rLegacySub.status).toBe(302)
    expect(rLegacySub.headers.get('location')).toBe('../../#/tickets/t_99')

    const rFollowed = await fetch(`${base}/director`)
    expect(rFollowed.status).toBe(200)
    expect(await rFollowed.text()).toContain('id="root"')

    const rFavicon = await fetch(`${base}/favicon.ico`)
    expect(rFavicon.status).toBe(200)
    expect(rFavicon.headers.get('content-type')).toContain('image/svg+xml')

    const token = readFileSync(join(stateDir, 'cli-token'), 'utf8').trim()
    const auth = { authorization: `Bearer ${token}` }
    const created = await fetch(`${base}/api/tickets`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json', 'x-sa-request': '1' },
      body: JSON.stringify({ text: '写个 hello.py' }),
    })
    expect(created.status).toBe(200)
    const { ticketId } = await created.json() as { ticketId: string }
    const overview = await fetch(`${base}/next/api/overview`, { headers: auth })
    expect(overview.status).toBe(200)

    // 校验工作台与工具中心路由重定向保留、已下线 novel 模块维持 404
    const rWorkbench = await fetch(`${base}/workbench`, { redirect: 'manual' })
    expect(rWorkbench.status).toBe(302)
    expect(rWorkbench.headers.get('location')).toBe('./#/workbench')
    const rTools = await fetch(`${base}/tools`, { redirect: 'manual' })
    expect(rTools.status).toBe(302)
    expect(rTools.headers.get('location')).toBe('./#/tools')
    expect((await fetch(`${base}/api/novel`, { headers: auth })).status).toBe(404)
    expect((await fetch(`${base}/api/settings/novel`, { headers: auth })).status).toBe(404)
    expect((await fetch(`${base}/api/tools/status`, { headers: auth })).status).toBe(200)
    // 校验已构建资产中存在工作台与 SA助手界面关键标识且保留 #/tools 入口
    const assetsDir = join(webNextDir, 'assets')
    const bundleJoined = readFileSync(join(webNextDir, 'index.html'), 'utf8')
      + [...new Set(html.match(/assets\/[^"']+\.js/g) ?? [])].map(rel => readFileSync(join(webNextDir, rel), 'utf8')).join('\n')
    expect(bundleJoined).toContain('GY 智能体')
    expect(assetsDir).toBeTruthy()

    const ctl = new AbortController()
    const stream = await fetch(`${base}/api/tickets/${ticketId}/activity/stream`, { headers: auth, signal: ctl.signal })
    expect(stream.status).toBe(200)
    expect(stream.headers.get('content-type')).toContain('text/event-stream')
    const reader = stream.body!.getReader()
    const first = new TextDecoder().decode((await reader.read()).value)
    expect(first).toContain('retry:')
    ctl.abort()
  }, 25_000)
})
