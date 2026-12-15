/** Launched only by tests/isolated-preflight.mjs. No external URL, account or profile inputs. */
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { build } from '../../web/node_modules/vite/dist/node/index.js'
import { parseConfig } from '../../src/config.ts'
import { createRuntime } from '../../src/runtime.ts'

const temp = dirname(tmpdir())
assert.ok(process.env.GHOSYN_STAGE === temp && basename(temp).startsWith('ghosyn-preflight-'))
assert.equal(process.env.SA_WORKSPACE_ROOT, join(temp, 'workspaces'))
const browserEnv = { ...process.env }
if (process.platform === 'win32') browserEnv.USERPROFILE = process.env.GHOSYN_BROWSER_USERPROFILE
delete process.env.GHOSYN_BROWSER_USERPROFILE
const password = randomBytes(24).toString('hex')
process.env.SA_ADMIN_PASSWORD = password
let runtime, browser, phase = 'build'
const check = label => { phase = label; console.log('STAGE ' + phase) }
try {
  const result = await build({ logLevel: 'silent', envFile: false, build: { write: false } })
  const assets = new Map(result.output.map(f => [f.fileName, f]))
  assert.ok(assets.has('index.html'))
  check('vite_in_memory=' + assets.size)
  runtime = await createRuntime(parseConfig({
    stateDir: join(temp, 'console-state'), adminPort: 0, operatorId: 'fixture', maxSlots: 2,
    launcher: { command: process.execPath, args: [fileURLToPath(new URL('./fake-pi.mjs', import.meta.url))],
      env: { FAKE_PI_REPORT_READY: '1', FAKE_PI_RUN_MS: '35' } },
    policy: { policy: { sources: { cli: { allowed: [{ id: 'fixture', name: 'Fixture' }] } } }, eval: { mode: 'auto' } },
  }))
  const origin = runtime.adminUrl
  assert.equal(new URL(origin).hostname, '127.0.0.1')
  browser = await chromium.launch({ channel: 'chrome', headless: true, chromiumSandbox: true, env: browserEnv })
  const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1366, height: 810 } })
  const errors = []
  // Only the ephemeral daemon serves APIs. Serve the current Vite build, never stale deployment assets.
  await context.route('**/*', async route => {
    const u = new URL(route.request().url())
    if (u.origin !== origin) return route.abort()
    if (u.pathname.startsWith('/api/')) return route.continue()
    const name = u.pathname.slice(1) || 'index.html'
    const f = assets.get(name)
    if (!f) return route.fulfill({ status: 404, body: '' })
    const type = name.endsWith('.js') ? 'application/javascript' : name.endsWith('.css') ? 'text/css' :
      name.endsWith('.html') ? 'text/html' : 'application/octet-stream'
    await route.fulfill({ contentType: type + '; charset=utf-8', body: f.code ?? f.source })
  })
  const p = await context.newPage()
  p.setDefaultTimeout(12_000)
  p.on('pageerror', () => errors.push('page'))
  const get = async path => {
    const res = await context.request.get(origin + '/api/' + path, { maxRedirects: 0 })
    assert.equal(res.status(), 200)
    return res.json()
  }
  await p.goto(origin + '/#/new')
  await p.getByPlaceholder('管理口令').fill(password)
  await p.locator('form.login__card').getByRole('button', { name: '登录', exact: true }).click()
  await p.getByPlaceholder(/想让它做什么/).fill('预发核对：只检查模拟工作区标记')
  check('real_login_and_new_task')
  await p.locator('details.goalbox summary').click()
  await p.locator('.goalfields textarea').first().fill('工作区中存在 done.txt')
  await p.locator('.goalfields textarea').nth(1).fill('node -e "process.exit(require(\'fs\').existsSync(\'done.txt\') ? 0 : 7)"')
  await p.locator('.goalfields select').selectOption('commands')
  await p.getByLabel('最多几轮').fill('3')
  const sent = p.waitForResponse(r => r.url() === origin + '/api/tickets' && r.request().method() === 'POST')
  await p.getByRole('button', { name: '发送', exact: true }).click()
  const reply = await sent
  assert.equal(reply.status(), 200)
  const { ticketId } = await reply.json()
  assert.match(ticketId, /^[a-zA-Z0-9_-]+$/)
  check('dispatched')
  const path = 'tickets/' + ticketId
  await p.locator('.goalcard').getByText('停下等你').waitFor({ timeout: 35_000 })
  const paused = await get(path)
  assert.equal(paused.status, 'open')
  assert.equal(paused.goal.status, 'paused')
  check('pause_last=' + paused.goal.last.kind + ' configured=' + paused.goal.commands.length + ' checked=' + paused.goal.last.commands.length)
  // The final row can be a nudge, not a command. Require an actual, nonempty
  // command trail from this goal and check every completed result before continuing.
  const attempts = paused.goal.checks.flatMap(c => c.commands)
  assert.ok(attempts.length > 0)
  assert.ok(attempts.every(c => c.code === 7 && c.command.includes('done.txt')))
  assert.notEqual(paused.receipt.status, 'verified')
  check('ready_blocked_exit=7 rounds=' + paused.goal.rounds)
  const workspace = join(process.env.SA_WORKSPACE_ROOT, ticketId)
  mkdirSync(workspace, { recursive: true })
  writeFileSync(join(workspace, 'done.txt'), 'fixture-ok', { flag: 'wx' })
  await p.locator('.compose textarea').fill('继续')
  await p.locator('.compose button.primary').click()
  await p.locator('.goalcard').getByText('已达成').waitFor({ timeout: 35_000 })
  await p.getByRole('tab', { name: '结果与回执' }).click()
  const done = await get(path)
  assert.equal(done.goal.last.commands[0].code, 0)
  assert.equal(done.status, 'ended')
  assert.equal(done.outcome, 'completed')
  check('fixed_exit=0 receipt=' + done.receipt.status + ' pending=' + done.receipt.pendingItems.length)
  // No verifier ever bound to c1 in this fixture. A green goal command MUST NOT
  // clear that independent condition or unlock skill authoring.
  assert.equal(done.receipt.status, 'pending')
  assert.ok(done.receipt.criteria.some(c => c.id === 'c1' && c.required && c.status === 'pending'))
  await p.getByRole('region', { name: '验收下一步' }).waitFor()
  assert.equal(await p.getByRole('button', { name: '起草复用技能' }).count(), 0)
  check('draft_locked_pending_criteria')
  let extraReplies = 0
  p.on('request', req => {
    if (req.url() === origin + '/api/' + path + '/reply' && req.method() === 'POST') extraReplies++
  })
  for (const width of [1366, 390]) {
    await p.setViewportSize({ width, height: 844 })
    await p.getByRole('link', { name: '在工作台查看直播' }).click()
    const chip = p.getByRole('link', { name: '查看交付回执：待验收' })
    await chip.waitFor()
    assert.equal(await chip.getAttribute('href'), '#/tickets/' + ticketId)
    await chip.click()
    const hint = p.getByRole('region', { name: '验收下一步' })
    await hint.getByText(/退出码.*0/).waitFor()
    const prepare = hint.getByRole('button', { name: '起草补验请求' })
    const input = p.locator('.compose textarea')
    assert.equal(await input.inputValue(), '')
    await prepare.click()
    assert.match(await input.inputValue(), /c1/)
    assert.doesNotMatch(await input.inputValue(), /done\.txt|process\.exit/)
    const send = p.getByRole('button', { name: '重新打开并发送' })
    assert.ok(await send.isVisible())
    for (const item of [hint, input, send]) {
      const box = await item.boundingBox()
      assert.ok(box && box.x >= 0 && box.x + box.width <= width + 1)
    }
    assert.equal((await get(path)).status, 'ended')
    assert.equal(extraReplies, 0)
    check('receipt_next_draft_no_send_width=' + width)
  }
  await p.setViewportSize({ width: 390, height: 844 })
  await p.goto(origin + '/#/hub?tab=mcp')
  await p.getByText(/尚未接入 MCP 服务/).waitFor()
  await p.goto(origin + '/#/schedules')
  await p.getByText(/还没有配置任何主动定时/).first().waitFor()
  assert.equal(errors.length, 0)
  check('mobile_hub_schedules_ok')
} catch (error) {
  const line = error?.stack?.match(/isolated-workbench\.mjs:(\d+)/)?.[1] ?? 'unknown'
  console.log('STAGE FAIL after=' + phase + ' line=' + line)
  process.exitCode = 1
} finally {
  await browser?.close()
  await runtime?.stop()
}
