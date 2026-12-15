// Debian, Node >=22.19. No browser launch, HTTP, DNS, login, unit/config writes, or raw diagnostics.
import { execFileSync } from 'node:child_process'
import { accessSync, constants, existsSync, readFileSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { isAbsolute } from 'node:path'
import { ANY_PUBLIC_HTTPS, allowedSites, isSiteSubset, parseUpstreamProxy } from '../src/browser/network.ts'

const keys = ['SA_BROWSER_ORIGINS', 'SA_BROWSER_FORM_ORIGINS', 'SA_BROWSER_EXECUTABLE',
  'SA_BROWSER_HEADLESS', 'SA_BROWSER_REMOTE', 'SA_BROWSER_ALLOW_HTTP', 'SA_BROWSER_PROXY',
  'SA_DEV_AUTO_AUTH', 'DISPLAY', 'WAYLAND_DISPLAY']
const root = new URL('../', import.meta.url)

// /proc exposes a NUL-separated block, not a key lookup. Decode only allowlisted values,
// never decode credentials, and clear the original bytes even if parsing is interrupted.
export function selectEnv(bytes) {
  const env = Object.create(null)
  try {
    for (let start = 0; start < bytes.length;) {
      const end = bytes.indexOf(0, start)
      const entry = bytes.subarray(start, end < 0 ? bytes.length : end)
      const eq = entry.indexOf(61)
      if (eq > 0 && eq < 64) {
        const key = entry.toString('utf8', 0, eq)
        if (keys.includes(key)) env[key] = entry.toString('utf8', eq + 1)
      }
      if (end < 0) break
      start = end + 1
    }
    return env
  } finally { bytes.fill(0) }
}

function mainPid(scope) {
  return execFileSync('/usr/bin/systemctl', [scope, '--no-pager', 'show', 'superagent.service', '-p', 'MainPID', '--value'], {
    env: { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR, LC_ALL: 'C' }, encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'], timeout: 4000, maxBuffer: 128,
  }).trim()
}
const host = { pid: mainPid, stat: statSync, read: readFileSync, uid: process.getuid?.(), platform: process.platform }
export function unitEnv(scope, sys = host) {
  if (!['--user', '--system'].includes(scope) || sys.platform !== 'linux' || !sys.uid) throw new Error()
  const pid = sys.pid(scope)
  if (!/^[1-9]\d{0,8}$/.test(pid)) throw new Error()
  const proc = '/proc/' + pid
  function sameFile(a, b) {
    const x = sys.stat(a, { bigint: true }), y = sys.stat(b, { bigint: true })
    return x.dev === y.dev && x.ino === y.ino
  }
  if (sys.stat(proc).uid !== sys.uid || !sameFile(proc + '/cwd', root)
      || !sameFile(proc + '/exe', process.execPath)) throw new Error()
  const env = selectEnv(sys.read(proc + '/environ'))
  if (sys.pid(scope) !== pid) throw new Error()
  return env
}

function driverInstalled() {
  try { createRequire(import.meta.url).resolve('playwright-core'); return true } catch { return false }
}
function executable(file) {
  try { accessSync(file, constants.X_OK); return statSync(file).isFile() } catch { return false }
}

export function check(env, { driver = driverInstalled(), exists = existsSync, canRun = executable } = {}) {
  const lines = []
  let code = 0
  const fail = reason => { code = 1; lines.push('FAIL ' + reason) }
  if (driver) lines.push('OK playwright-core 可解析')
  else fail('缺少 playwright-core，请核对发布目录及锁文件依赖。')
  const path = env.SA_BROWSER_EXECUTABLE || ['/usr/bin/google-chrome', '/usr/bin/chromium'].find(p => exists(p))
  if (!path) fail('未找到系统浏览器；未检查 Playwright 私有缓存。请显式指定 SA_BROWSER_EXECUTABLE。')
  else if (!isAbsolute(path) || !canRun(path)) fail('浏览器路径不是可执行的绝对文件路径，请检查 SA_BROWSER_EXECUTABLE。')
  else lines.push('OK 浏览器候选文件可执行（' + (env.SA_BROWSER_EXECUTABLE ? '显式指定' : '系统候选') + '，未验证其身份或版本）')
  if (env.SA_DEV_AUTO_AUTH === '1') fail('请关闭 SA_DEV_AUTO_AUTH 后再部署；本检查不读取管理密码。')
  const allowHttp = env.SA_BROWSER_ALLOW_HTTP === '1'
  const sites = allowedSites(env.SA_BROWSER_ORIGINS ?? '', { allowHttp })
  if (!sites.size) fail(env.SA_BROWSER_ORIGINS ? 'SA_BROWSER_ORIGINS 含无效来源，整组失效。' : '缺少 SA_BROWSER_ORIGINS。')
  else if (sites.has(ANY_PUBLIC_HTTPS)) lines.push('OK SA_BROWSER_ORIGINS 已启用全公网放行模式（' + (allowHttp ? 'HTTP + HTTPS' : '仅 HTTPS') + '，仍拦截内网与保留地址）')
  else lines.push('OK SA_BROWSER_ORIGINS 格式有效，去重后 ' + sites.size + ' 项')
  if (env.SA_BROWSER_FORM_ORIGINS) {
    const forms = allowedSites(env.SA_BROWSER_FORM_ORIGINS, { allowHttp })
    if (!forms.size || !isSiteSubset(forms, sites)) fail('SA_BROWSER_FORM_ORIGINS 无效或不在主列表内，表单草稿不可用。')
    else lines.push('OK 表单来源是主列表的子集')
  }
  if (env.SA_BROWSER_PROXY) {
    if (/^(?:off|none|direct|false|0)$/i.test(env.SA_BROWSER_PROXY.trim())) lines.push('INFO SA_BROWSER_PROXY 已显式设为直连')
    else if (parseUpstreamProxy(env.SA_BROWSER_PROXY)) lines.push('OK SA_BROWSER_PROXY 格式有效（上游 HTTP 代理已配置）')
    else fail('SA_BROWSER_PROXY 格式无效，请填写 http://host:port 或留空自动跟随主机代理。')
  }
  const remote = env.SA_BROWSER_REMOTE === '1', headless = env.SA_BROWSER_HEADLESS === '1'
  lines.push('INFO SA_BROWSER_REMOTE ' + (remote ? '开' : '关') + ' / SA_BROWSER_HEADLESS ' + (headless ? '开' : '关'))
  if (headless && !remote) fail('无头模式必须同时设置 SA_BROWSER_REMOTE=1，否则整个插件不可用。')
  if (!headless && !env.DISPLAY && !env.WAYLAND_DISPLAY) fail('未发现图形会话变量。无桌面服务需要 SA_BROWSER_HEADLESS=1 且 SA_BROWSER_REMOTE=1。')
  if (remote) lines.push('待人工验证：控制台同源 HTTPS、保留 Host 和 Origin、本人登录接管。')
  lines.push('仅检查启动前提，未验证插件状态、浏览器启动与沙箱、网络或网站登录。')
  return { code, lines }
}

export function diagnose(args, sys = host) {
  const [scope] = args
  if (args.length !== 1 || !['--user', '--system', '--shell'].includes(scope)) {
    return { code: 2, lines: ['用法：node deploy/browser-doctor.mjs --user | --system | --shell（仅当前终端）'] }
  }
  try {
    const env = scope === '--shell' ? process.env : unitEnv(scope, sys)
    const result = check(env)
    result.lines.unshift(scope === '--shell' ? '仅当前终端环境，不代表运行中的服务。' : 'superagent.service 启动环境 ' + scope)
    return result
  } catch {
    return { code: 2, lines: ['无法核对服务。请检查服务范围和运行状态、非 root 同用户、同一工作目录与 Node 可执行文件，以及 /proc 读取权限。未改用终端配置。'] }
  }
}

if (import.meta.main) {
  const result = diagnose(process.argv.slice(2))
  console.log(result.lines.join('\n'))
  process.exitCode = result.code
}
