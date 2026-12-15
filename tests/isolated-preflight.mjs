/**
 * Run from the checkout with: node tests/isolated-preflight.mjs
 * Builds in memory; never targets a supplied address, profile or state directory.
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const web = join(root, 'web')
const backendTests = [
  'goal-e2e', 'goal-evidence-version', 'ticket-skill-draft',
  'director-runner-intent', 'director-dispatch-approval', 'mcp-connection-status',
  'github-review-inbox', 'project-run-records', 'projects-deliverables',
  'director-login-handoff', 'admin-auth', 'admin-api', 'approval-events', 'events',
].map(name => 'tests/' + name + '.spec.ts')
for (const dir of [root, web]) {
  for (const mode of ['', '.test', '.production']) {
    for (const suffix of ['', '.local']) {
      if (existsSync(join(dir, '.env' + mode + suffix))) {
        throw new Error('检测到可能被构建工具自动读取的环境文件。请使用不带实际配置的隔离源码副本。')
      }
    }
  }
}
const stage = mkdtempSync(join(tmpdir(), 'ghosyn-preflight-'))
const make = name => {
  const dir = join(stage, name)
  mkdirSync(dir)
  return dir
}
const env = { CI: '1', NO_COLOR: '1', SA_BROWSER_FIXTURE: '1', SA_DEV_SHARED: '0', SA_DEV_AUTO_AUTH: '0' }
for (const key of ['SystemRoot', 'ComSpec', 'WINDIR', 'PATHEXT', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramData']) {
  if (process.env[key]) env[key] = process.env[key]
}
const sha = data => createHash('sha256').update(data).digest('hex')
function revision() {
  const git = args => {
    const run = spawnSync('git', args, { cwd: root, env, encoding: 'utf8', windowsHide: true })
    if (run.status !== 0) throw new Error('无法获取 git 元数据')
    return run.stdout
  }
  const head = git(['rev-parse', 'HEAD']).trim()
  const scope = ['src', 'tests', 'web/src', 'web/tests', 'package.json', 'pnpm-lock.yaml',
    'deploy/browser-doctor.mjs', 'web/scripts/stage-web.mjs',
    'web/package.json', 'web/pnpm-lock.yaml', 'web/vite.config.ts', 'tsconfig.json', 'web/tsconfig.json', 'vitest.config.ts']
  const names = new Set((git(['diff', '--name-only', '--no-renames', '-z', 'HEAD', '--', ...scope])
    + git(['ls-files', '--others', '--exclude-standard', '-z', '--', ...scope])).split('\0'))
  const files = [...names].filter(f => /\.(?:ts|tsx|css|json|yaml|mjs)$/.test(f) && !f.startsWith('src/admin/web-next/')).sort()
  const rows = files.map(f => (existsSync(join(root, f)) ? sha(readFileSync(join(root, f))) : '-') + '  ' + f)
  return head + ' / ' + files.length + ' changed source files / ' + sha([head, ...rows, ''].join('\n'))
}

function run(name, cwd, args) {
  const proc = spawnSync(process.execPath, args, { cwd, env, encoding: 'utf8', windowsHide: true, maxBuffer: 12 * 1024 * 1024 })
  const log = ((proc.stdout ?? '') + '\n' + (proc.stderr ?? '')).replace(/\x1b\[[0-9;]*m/g, '')
  // Never forward daemon logs, task data, login material, or fixture request bodies.
  const summary = log.split(/\r?\n/).filter(line =>
    /^\s*(?:Tests|Test Files|Duration)\s+[\d.]/.test(line)
      || /^\s*FAIL\s+tests\/[\w./-]+/.test(line)
      || /^# (tests|pass|fail|skipped) \d+$/.test(line)
      || /^STAGE [a-z0-9_ .=:/-]+$/i.test(line))
  console.log(name + ' exit=' + (proc.status ?? 'error'))
  for (const line of summary) console.log(line.trim().split(' > ')[0])
  if (proc.status !== 0) process.exitCode = 1
}

try {
  env.GHOSYN_STAGE = stage
  env.USERPROFILE = env.HOME = make('home')
  env.LOCALAPPDATA = make('local')
  env.APPDATA = make('roaming')
  env.TEMP = env.TMP = env.TMPDIR = make('tmp')
  env.SA_WORKSPACE_ROOT = make('workspaces')
  env.SA_PROJECTS_ROOT = make('projects')
  env.SA_BACKUP_DIR = make('backup')
  env.SA_CACHE_ROOT = make('cache')
  env.SA_TOOLS_ROOT = make('tools')
  env.GIT_CONFIG_NOSYSTEM = '1'
  env.GIT_TERMINAL_PROMPT = '0'
  const path = [dirname(process.execPath)]
  if (process.platform === 'win32') {
    path.push(join(env.SystemRoot, 'System32'), env.SystemRoot)
    const gitDir = (process.env.PATH ?? '').split(delimiter).find(p => p && existsSync(join(p, 'git.exe')))
    if (gitDir) path.push(gitDir)
  } else path.push('/usr/bin', '/bin', '/usr/local/bin')
  env.PATH = path.join(delimiter)
  const before = revision()
  console.log('source start: ' + before)
  const files = ['node_modules/vitest/vitest.mjs', 'run', '--reporter=dot', '--maxWorkers=2']
  run('offline', root, ['--test', 'tests/browser-doctor.test.mjs', 'tests/stage-web-bundle.test.mjs'])
  run('runtime', root, [...files, ...backendTests])
  // Windows Chromium fails to start if USERPROFILE is rewritten. Keep that OS
  // path for browser startup only. Browser storage still uses a fresh temporary profile.
  if (process.platform === 'win32') env.USERPROFILE = process.env.USERPROFILE
  const browserTests = ['tests/personal-browser.spec.ts', 'tests/browser-downloads.spec.ts', 'tests/browser-remote.spec.ts']
  browserTests.push('tests/browser-login.spec.ts')
  if (existsSync(join(root, 'tests/browser-forms.spec.ts'))) browserTests.push('tests/browser-forms.spec.ts')
  run('browser', root, [...files, '--no-file-parallelism', ...browserTests])
  env.USERPROFILE = env.HOME
  run('web', web, [...files, '--minWorkers=1'])
  run('backend-types', root, ['node_modules/typescript/bin/tsc', '--noEmit'])
  run('web-types', web, ['node_modules/typescript/bin/tsc', '--noEmit'])
  if (process.platform === 'win32') env.GHOSYN_BROWSER_USERPROFILE = process.env.USERPROFILE
  run('console', web, ['--experimental-transform-types', '../tests/fixtures/isolated-workbench.mjs'])
  const after = revision()
  console.log('source end: ' + after)
  if (before !== after) {
    console.log('Source changed during verification. Repeat before release.')
    process.exitCode = 1
  }
} finally {
  rmSync(stage, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 })
}
