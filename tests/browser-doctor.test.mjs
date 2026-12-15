import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { check, diagnose, selectEnv, unitEnv } from '../deploy/browser-doctor.mjs'

const env = {
  SA_BROWSER_ORIGINS: 'https://first.invalid,https://second.invalid,https://first.invalid/',
  SA_BROWSER_HEADLESS: '1', SA_BROWSER_REMOTE: '1', SA_BROWSER_EXECUTABLE: '/opt/private-name/chrome',
}
const fs = { driver: true, exists: () => false, canRun: () => true }
function fixture(overrides = {}) {
  return {
    uid: 1030, platform: 'linux', pid: () => '555',
    stat: () => ({ dev: 7n, ino: 42n, uid: 1030 }),
    read: () => Buffer.from('SA_BROWSER_ORIGINS=https://first.invalid\0SA_BROWSER_HEADLESS=1\0SA_BROWSER_REMOTE=1\0'),
    ...overrides,
  }
}

test('missing browser, allowlist and graphical session are reported together', () => {
  const result = check({}, fs)
  assert.equal(result.code, 1)
  assert.equal(result.lines.filter(x => x.startsWith('FAIL')).length, 3)
  for (const name of ['SA_BROWSER_EXECUTABLE', 'SA_BROWSER_ORIGINS', 'SA_BROWSER_HEADLESS', 'SA_BROWSER_REMOTE']) {
    assert.match(result.lines.join(' '), new RegExp(name))
  }
})

test('Linux candidates match application precedence and an explicit bad path cannot fall back', () => {
  const system = { ...fs, exists: () => true, canRun: f => f === '/usr/bin/google-chrome' }
  assert.equal(check({ ...env, SA_BROWSER_EXECUTABLE: '' }, system).code, 0)
  assert.equal(check(env, system).code, 1)
  assert.equal(check({ ...env, SA_BROWSER_EXECUTABLE: 'chrome' }, fs).code, 1)
  assert.equal(check(env, { ...fs, driver: false }).code, 1)
})

test('strict actual allowlist, optional form subset, auto auth and headless gate', () => {
  const ok = check({ ...env, SA_BROWSER_FORM_ORIGINS: 'https://second.invalid' }, fs)
  assert.equal(ok.code, 0)
  assert.match(ok.lines.join(' '), /2 项/)
  for (const patch of [
    { SA_BROWSER_ORIGINS: env.SA_BROWSER_ORIGINS + ',https://first.invalid/path' },
    { SA_BROWSER_ORIGINS: 'https://first.invalid?token=private-value' },
    { SA_BROWSER_ORIGINS: 'https://192.168.1.1' }, { SA_BROWSER_ORIGINS: 'https://*.invalid' },
    { SA_BROWSER_FORM_ORIGINS: 'https://extra.invalid' },
    { SA_DEV_AUTO_AUTH: '1' }, { SA_BROWSER_REMOTE: 'true' }, { SA_BROWSER_HEADLESS: '0' },
  ]) {
    const result = check({ ...env, ...patch }, fs)
    assert.equal(result.code, 1)
    assert.doesNotMatch(result.lines.join(' '), /private-|\.invalid/)
  }
  assert.equal(check({ ...env, SA_BROWSER_HEADLESS: '0', SA_BROWSER_REMOTE: '0', DISPLAY: ':0' }, fs).code, 0)
})

test('only allowlisted environment values survive, including no trailing NUL; scratch buffer cleared', () => {
  const data = Buffer.from('API_KEY=private-value\0SA_ADMIN_PASSWORD=secret\0SA_BROWSER_REMOTE=1\0OTHER=SA_DEV_AUTO_AUTH=1\0SA_BROWSER_HEADLESS=1')
  assert.deepEqual({ ...selectEnv(data) }, { SA_BROWSER_REMOTE: '1', SA_BROWSER_HEADLESS: '1' })
  assert.ok(data.every(b => !b))
  assert.equal(unitEnv('--user', fixture()).SA_BROWSER_REMOTE, '1')
  assert.equal(unitEnv('--system', fixture()).SA_BROWSER_HEADLESS, '1')
})

test('never read another process on scope / identity mismatch; reject a restart or denied access without raw errors', () => {
  let reads = 0
  for (const override of [
    { uid: 0 }, { uid: 1031 }, { pid: () => '0' }, { pid: () => '../other' }, { platform: 'win32' },
    { stat: p => ({ dev: 3n, uid: 1030, ino: String(p).endsWith('cwd') ? 45n : 42n }) },
    { stat: p => ({ dev: 3n, uid: 1030, ino: String(p).endsWith('/exe') ? 45n : 42n }) },
  ]) {
    assert.equal(diagnose(['--user'], fixture({ ...override, read: () => { reads++; return Buffer.from('') } })).code, 2)
  }
  assert.equal(reads, 0)
  let pid = 555
  assert.equal(diagnose(['--system'], fixture({ pid: () => String(pid++) })).code, 2)
  const result = diagnose(['--user'], fixture({ read: () => { throw Error('private-detail') } }))
  assert.equal(result.code, 2)
  assert.doesNotMatch(result.lines.join(' '), /private-/)
})

test('real CLI smoke: shell mode checks a stand-in executable only, reports status and redacts all inputs', () => {
  const script = fileURLToPath(new URL('../deploy/browser-doctor.mjs', import.meta.url))
  function run(args, extra = {}) {
    const result = spawnSync(process.execPath, [script, ...args], {
      env: { ...env, SA_BROWSER_EXECUTABLE: process.execPath, API_KEY: 'private-value',
        ...(process.platform === 'win32' && { SystemRoot: process.env.SystemRoot }), ...extra },
      encoding: 'utf8', timeout: 10000,
    })
    assert.ifError(result.error)
    assert.equal(result.stderr, '')
    assert.doesNotMatch(result.stdout, /first\.invalid|second\.invalid|private-/)
    assert.ok(!result.stdout.includes(process.execPath))
    return result
  }
  const shell = run(['--shell'])
  assert.equal(shell.status, 0)
  assert.match(shell.stdout, /不代表运行中的服务/)
  assert.equal(run(['--shell'], { SA_BROWSER_ORIGINS: 'https://first.invalid/wrong' }).status, 1)
  assert.equal(run(['--user', 'private-argument']).status, 2)
})

test('wildcard public origins, HTTP allowance and upstream proxy validation', () => {
  const wildcard = check({
    ...env,
    SA_BROWSER_ORIGINS: '*',
    SA_BROWSER_ALLOW_HTTP: '1',
    SA_BROWSER_FORM_ORIGINS: '*',
    SA_BROWSER_PROXY: 'http://127.0.0.1:7890',
  }, fs)
  assert.equal(wildcard.code, 0)
  assert.match(wildcard.lines.join('\n'), /全公网放行模式（HTTP \+ HTTPS/)
  assert.match(wildcard.lines.join('\n'), /上游 HTTP 代理已配置/)
  assert.doesNotMatch(wildcard.lines.join('\n'), /7890/)

  const badProxy = check({ ...env, SA_BROWSER_ORIGINS: '*', SA_BROWSER_PROXY: 'socks5://bad' }, fs)
  assert.equal(badProxy.code, 1)
})
