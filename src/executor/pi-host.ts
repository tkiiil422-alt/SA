/**
 * Native Pi and the other host CLIs use the same toolchain. A scoped child environment
 * prevents accidental credential inheritance; it is NOT an OS sandbox. Keep the existing
 * container launcher for untrusted workloads, and do not reinterpret custom wrappers.
 */
import { accessSync, constants, lstatSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join, relative, resolve } from 'node:path'
import type { PiMcpBuildResult } from '../mcp/pi-mcp-config.ts'
import type { TicketProjectView } from '../projects/service.ts'
import { validateCustomDir } from '../shared/path-guard.ts'
import { resolveSpawnCommand } from './cli-compat.ts'
import { buildSharedHostDevEnv } from './dev-env.ts'
import type { PiLaunch } from './pi-executor.ts'

export function resolvePiLauncherMode(command: string): 'host' | 'container' | 'custom' {
  const name = command.trim().split(/[/\\]/).pop() ?? ''
  if (name === 'pi-container.sh') return 'container'
  return /^pi(?:\.(?:exe|cmd|bat))?$/i.test(name) ? 'host' : 'custom'
}

/** Only development settings can override the daemon's shared roots. Never merge its env into a worker. */
export function sharedCliEnvironment(
  launcher: Record<string, string> = {}, base: NodeJS.ProcessEnv = process.env, ensureDirs = true,
) {
  const homeDir = base.HOME || base.USERPROFILE || homedir()
  const baseEnv: NodeJS.ProcessEnv = {}
  for (const key of [
    'SA_DEV_SHARED', 'SA_DEV_MIRRORS', 'SA_CACHE_ROOT', 'SA_TOOLS_ROOT',
    'GOPATH', 'GOBIN', 'RUSTUP_HOME', 'BUN_INSTALL', 'DENO_INSTALL_ROOT', 'GRADLE_USER_HOME',
  ]) {
    const value = launcher[key] ?? base[key]
    if (value) baseEnv[key] = key === 'SA_CACHE_ROOT' || key === 'SA_TOOLS_ROOT' ? resolve(value) : value
  }
  const shared = buildSharedHostDevEnv({ homeDir, baseEnv, ensureDirs })
  const pathKey = Object.keys(base).find(k => k.toUpperCase() === 'PATH') ?? 'PATH'
  const inherited = launcher.PATH ?? launcher.Path ?? base[pathKey] ?? (process.platform === 'win32' ? '' : '/usr/local/bin:/usr/bin:/bin')
  const bins = [
    ...shared.pathDirs,
    ...(process.platform === 'win32' && shared.enabled ? [join(shared.toolsDir, 'npm')] : []),
    ...inherited.split(delimiter).map(s => s.trim().replace(/^"|"$/g, '')),
  ]
  const paths = [...new Set(bins.filter(isAbsolute))]
  return { ...shared, env: { ...shared.env, [pathKey]: paths.join(delimiter) }, pathKey }
}

interface TicketPaths {
  stateDir: string
  workspaceRoot: string
  ticketId: string
}

function checkId(id: string): void {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new Error('无效的工单或项目编号')
}

/** Do not follow a replacement workspace, project, output or config junction on restart. */
function directory(path: string, create = false): string {
  if (create) mkdirSync(path, { recursive: true, mode: 0o700 })
  const stat = lstatSync(path)
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('工作目录无效，拒绝使用链接或非目录路径')
  return realpathSync(path)
}

export function preparePiHostWorkspace({ stateDir, workspaceRoot, ticketId }: TicketPaths): void {
  checkId(ticketId)
  const ws = directory(join(workspaceRoot, ticketId), true)
  directory(join(ws, 'output'), true)
  const configs = directory(join(stateDir, 'pi-config'), true)
  const config = directory(join(configs, ticketId), true)
  // Generate the host contract before prepareWorkspace writes its container default.
  // Never overwrite an edited file or a project's own AGENTS.md.
  try {
    writeFileSync(join(ws, 'AGENTS.md'), [
      '# 宿主机工单',
      '当前目录为工单的实际工作目录，不在容器内。仅操作本工单授权的项目和文件。保留 Git 历史。',
      '交付物、报告及静态页面写入 SA_WORKSPACE_OUTPUT_DIR。附件位于 SA_WORKSPACE 下的 inbox/ 与 uploads/。',
      '工具链和下载缓存按平台配置共享；不要把凭据或项目私有文件放进共享目录。不要读取其他任务的配置。',
      '',
    ].join('\n'), { flag: 'wx', mode: 0o600 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || !lstatSync(join(ws, 'AGENTS.md')).isFile()) throw error
  }
  for (const file of ['models.json', 'mcp.json']) {
    const target = join(config, file)
    try {
      const stat = lstatSync(target)
      if (!stat.isFile() || stat.nlink !== 1) throw new Error('Pi 配置文件不能指向其他文件')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
}

export interface PiHostScope {
  ticketId: string
  cwd: string
  workspace: string
  outputDir: string
  configDir: string
  mode: 'temporary' | 'custom' | 'copy' | 'worktree' | 'direct'
}

/** Re-resolve from durable preferences and project bindings on both launch and acceptance. */
export function resolvePiHostScope(opts: TicketPaths & {
  projectsRoot: string
  project?: Pick<TicketProjectView, 'id' | 'mode'> | undefined
  customDir?: string | null | undefined
}): PiHostScope {
  checkId(opts.ticketId)
  const workspace = directory(join(opts.workspaceRoot, opts.ticketId))
  const outputDir = directory(join(workspace, 'output'))
  const configDir = directory(join(directory(join(opts.stateDir, 'pi-config')), opts.ticketId))
  let cwd = workspace
  let mode: PiHostScope['mode'] = 'temporary'
  if (opts.customDir) {
    if (opts.project) throw new Error('自定义目录和项目不能同时使用')
    const checked = validateCustomDir(opts.customDir, { stateDir: opts.stateDir, workspaceRoot: opts.workspaceRoot })
    if (!checked.ok) throw new Error(checked.message)
    if (relative(resolve(opts.customDir), checked.realPath)) throw new Error('自定义目录指向已变化，请重新授权')
    cwd = checked.realPath
    mode = 'custom'
  } else if (opts.project) {
    checkId(opts.project.id)
    mode = opts.project.mode
    cwd = mode === 'direct'
      ? directory(join(directory(join(opts.projectsRoot, opts.project.id)), 'tree'))
      : directory(join(workspace, 'project'))
  }
  return { workspace, outputDir, configDir, cwd, mode, ticketId: opts.ticketId }
}

// Also reject environment-control variables if a vault grant happens to use the same name.
const CONTROL_PREFIX = /^(?:NODE|SA|PI|SSH|GIT|LD|DYLD|XDG|NPM|BASH|PYTHON|RUBY|PERL|GPG|GNUPG|SUDO|COMPLUS|DOTNET|JAVA|CARGO|RUSTUP|PIP|UV|GO|GEM|GRADLE|COMPOSER|PLAYWRIGHT|COREPACK|YARN|BUN|DENO|PNPM|CLAUDE|CODEX|OPENCODE)_/
const CONTROL_KEYS = new Set([
  'PATH', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'HOMEDRIVE', 'HOMEPATH', 'PATHEXT', 'SYSTEMROOT',
  'WINDIR', 'COMSPEC', 'ENV', 'SHELL', 'TMPDIR', 'TMP', 'TEMP', 'PYTHONPATH', 'PYTHONHOME', 'RUBYOPT',
  'PERL5OPT', 'PSMODULEPATH', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
])

export function piHostGrants(grants: { names: string[]; env: Record<string, string> }) {
  const names = grants.names.filter(name =>
    /^[A-Z][A-Z0-9_]*$/.test(name) && !CONTROL_PREFIX.test(name) && !CONTROL_KEYS.has(name) && Object.hasOwn(grants.env, name),
  )
  const env: Record<string, string> = Object.fromEntries(names.map(name => [name, grants.env[name]!]))
  if (names.length) env.SA_SECRET_NAMES = names.join(',')
  return { names, env }
}

const HOST_SAFE_ENV_KEYS = [
  'SystemRoot', 'WINDIR', 'PATHEXT', 'ComSpec', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'TERM', 'COLORTERM',
  'USER', 'LOGNAME', 'SHELL', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramData', 'SystemDrive',
  'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS',
  'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'REQUESTS_CA_BUNDLE', 'CURL_CA_BUNDLE',
  'CC', 'CXX', 'AR', 'LD', 'AS', 'NM', 'RANLIB', 'STRIP', 'CFLAGS', 'CXXFLAGS', 'CPPFLAGS', 'LDFLAGS',
  'PKG_CONFIG_PATH', 'PKG_CONFIG_LIBDIR', 'C_INCLUDE_PATH', 'CPLUS_INCLUDE_PATH', 'LIBRARY_PATH',
  'CMAKE_PREFIX_PATH', 'CMAKE_TOOLCHAIN_FILE', 'CMAKE_GENERATOR', 'MAKEFLAGS', 'CCACHE_DIR',
  'VCPKG_ROOT', 'VCPKG_DEFAULT_BINARY_CACHE', 'CONAN_HOME',
  'JAVA_HOME', 'JDK_HOME', 'JRE_HOME', 'MAVEN_HOME', 'M2_HOME', 'GRADLE_HOME', 'ANDROID_HOME', 'ANDROID_SDK_ROOT', 'ANDROID_NDK_HOME',
  'DOTNET_ROOT', 'NUGET_PACKAGES', 'CUDA_HOME', 'CUDA_PATH', 'GOROOT', 'CGO_ENABLED', 'RUSTFLAGS', 'RUSTUP_TOOLCHAIN',
  'VIRTUAL_ENV', 'CONDA_PREFIX', 'PYENV_ROOT', 'NVM_DIR', 'FNM_DIR', 'VOLTA_HOME', 'ASDF_DIR', 'MISE_DATA_DIR', 'HOMEBREW_PREFIX',
  'INCLUDE', 'LIB', 'LIBPATH', 'VSINSTALLDIR', 'VCINSTALLDIR', 'VCToolsInstallDir', 'WindowsSdkDir', 'WindowsSDKVersion', 'MSYSTEM', 'MINGW_PREFIX',
] as const

/** The checker gets the same bins, caches, compiler SDK vars and output paths, without gateway tokens or vault grants. */
export function piHostBaseEnv(
  scope: PiHostScope, launcher?: Record<string, string>, base: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const shared = sharedCliEnvironment(launcher, base)
  const env: Record<string, string> = { ...shared.env }
  for (const key of HOST_SAFE_ENV_KEYS) {
    const value = base[key] ?? base[key.toUpperCase()]
    if (value && env[key] === undefined) env[key] = value
  }
  // Keep user-level auth files (including ~/.cargo/credentials.toml) out of the child's default lookup paths.
  if (shared.enabled) env.CARGO_HOME = join(shared.cacheDir, 'cargo')
  const home = directory(join(scope.configDir, 'host-home'), true)
  const temp = directory(join(home, 'tmp'), true)
  return {
    ...env,
    HOME: home, USERPROFILE: home, APPDATA: join(home, 'AppData', 'Roaming'), LOCALAPPDATA: join(home, 'AppData', 'Local'),
    TMPDIR: temp, TMP: temp, TEMP: temp,
    SA_WORKTREE_ID: scope.ticketId, SA_WORKSPACE: scope.workspace,
    SA_WORKSPACE_OUTPUT_DIR: scope.outputDir, SA_ARTIFACTS_DIR: scope.outputDir, SA_OUTPUT_DIR: scope.outputDir,
  }
}

/** Existing buildPiMcpConfig already filters to enabled Pi targets. Never expose other local control endpoints. */
export function guardPiHostMcp(built: PiMcpBuildResult, blockedPorts: readonly number[]): void {
  const blocked = new Set(blockedPorts)
  for (const [name, spec] of Object.entries(built.config.mcpServers)) {
    if (name === 'superagent') continue
    if (typeof spec.url !== 'string') continue
    try {
      const url = new URL(spec.url)
      const local = /^(?:localhost\.?|127\..+|0\.0\.0\.0|\[::(?:1|ffff:7f[\da-f]{2}:[\da-f]+)?\])$/i.test(url.hostname)
      const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80))
      if (/^https?:$/.test(url.protocol) && !url.username && !url.password && (!local || !blocked.has(port))) continue
    } catch { /* omit invalid endpoints without logging URLs or credentials */ }
    delete built.config.mcpServers[name]
    built.warnings.push(`已跳过未获允许的本机控制端口或无效 MCP 地址：${name}`)
  }
}

// Resolve Pi itself from the configured/daemon PATH first. A package added to a shared tools
// directory must not shadow the controller's chosen executable on the next ticket.
function resolvePiExecutable(command: string, args: string[], launcher: Record<string, string> | undefined, env: Record<string, string>) {
  if (/[/\\]/.test(command)) return resolveSpawnCommand(resolve(command), args, env)
  const configured = launcher?.PATH ?? launcher?.Path ?? process.env.PATH ?? ''
  const trusted = configured.split(delimiter).map(s => s.trim().replace(/^"|"$/g, '')).filter(isAbsolute)
  if (process.platform === 'win32') {
    const primary = resolveSpawnCommand(command, args, { PATH: trusted.join(delimiter) })
    if (isAbsolute(primary.command)) return primary
  } else {
    for (const dir of trusted) {
      const target = join(dir, command)
      try { accessSync(target, constants.X_OK); return { command: target, args } } catch { /* try next bin */ }
    }
  }
  return resolveSpawnCommand(command, args, env)
}

export function buildPiHostLaunch(opts: {
  scope: PiHostScope
  command: string
  args: string[]
  launcherEnv?: Record<string, string> | undefined
  grants: { names: string[]; env: Record<string, string> }
  ticketToken: string
  mcpUrl: string
  gatewayUrl: string
  idleTimeoutMs: number
  previewPorts: number[]
  proxyEnv?: Record<string, string> | undefined
}): PiLaunch {
  const { scope } = opts
  const env = piHostBaseEnv(scope, opts.launcherEnv)
  const sharedPrompt = env.SA_SHARED_TOOLS_DIR
    ? `共享开发环境与编译工具已自动接入 PATH（TOOLS=${env.SA_SHARED_TOOLS_DIR}，CACHE=${env.SA_SHARED_CACHE_DIR}，支持 gcc/g++/clang/cmake/rust/go/python/uv/node/pnpm 与所有 AI 工具共用）。`
    : ''
  const prompt = [
    '宿主机原生模式（无容器隔离）：请直接使用本轮真实宿主机路径，不要使用旧的 /workspace、/opt/sa、/cache 路径。',
    `当前工作目录：${scope.cwd}（${scope.mode === 'direct' ? '直接修改项目原件，请谨慎' : scope.mode}）。`,
    `交付物、报告与静态页面必须写入：${scope.outputDir}。附件位于：${scope.workspace} 下的 inbox/ 与 uploads/。`,
    ...(sharedPrompt ? [sharedPrompt] : []),
    '只按当前任务授权操作；共享工具与缓存不存放项目文件、密钥、账号或日志。不要读取平台配置或其他工单。',
  ].join('\n')
  // Pass one append option. Keep the goal, roles and plugin
  // instructions alongside the host contract instead of letting the final option replace them.
  const args: string[] = []
  const prompts: string[] = []
  for (let i = 0; i < opts.args.length; i++) {
    const arg = opts.args[i]!
    if (arg === '--append-system-prompt' && opts.args[i + 1] !== undefined) prompts.push(opts.args[++i]!)
    else args.push(arg)
  }
  args.push('--append-system-prompt', [...prompts, prompt].join('\n\n'))
  const executable = resolvePiExecutable(opts.command, args, opts.launcherEnv, env)
  if (process.platform === 'win32' && (!isAbsolute(executable.command) || /\.(?:bat|cmd)$/i.test(executable.command))) {
    throw new Error('找不到可安全启动的 Pi CLI，请检查 PATH 或 npm 的 pi.cmd 入口')
  }
  return {
    ...executable,
    cwd: scope.cwd,
    inheritEnv: false,
    env: {
      ...piHostGrants(opts.grants).env,
      ...env,
      ...opts.proxyEnv,
      PI_CODING_AGENT_DIR: scope.configDir, SA_TICKET_TOKEN: opts.ticketToken,
      SA_MCP_URL: opts.mcpUrl, SA_GATEWAY_URL: opts.gatewayUrl,
      SA_COLLAB_IDLE_TIMEOUT_MS: String(opts.idleTimeoutMs),
      ...(opts.previewPorts.length ? { SA_PREVIEW_PORTS: opts.previewPorts.join(','), SA_PORT_BASE: String(opts.previewPorts[0]) } : {}),
    },
  }
}
