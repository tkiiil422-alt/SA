/**
 * 多 AI 命令行工具版本管理中心（`AiToolVersionService`）。
 *
 * 统一管理宿主机上所有受控编程/执行引擎 CLI（Claude Code、Codex、Pi CLI、OpenCode）：
 * - 受控白名单包与命令（绝不接受用户任意包名或命令行注入，安装强制 `shell: false` 或受控 node/npm 参数）；
 * - 严格构造最小工具环境 `buildToolEnv()`：自动将 `~/.local/bin`、`~/.npm-global/bin`、`/usr/local/bin` 置于 `PATH` 最前，
 *   兼容 `systemd --user` 运行环境；保留代理配置，同时彻底剔除 `SA_*` 与各类 API 密钥/Token 凭据；
 * - 并行探测各工具本机安装路径、实际版本号、本机登录配置目录存在性（只查存在性，绝不读凭据）及 npm 最新稳定版列表；
 * - 支持一键安装、升级与切换历史版本（支持国内源 `npmmirror` 并自动回退官方 `registry.npmjs.org`），并发互斥保护全局 `node_modules`。
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import { buildSharedHostDevEnv } from './dev-env.ts'
import type {
  AiToolId,
  AiToolJobView,
  AiToolReleaseView,
  AiToolStatusView,
  AiToolsStatusResponse,
} from '../shared/api-types.ts'
import { AI_TOOL_COMPAT_PROFILES, clearCliHelpCache, resolveSpawnCommand } from './cli-compat.ts'
import { compareVersions, isPiVersion, parsePiVersion, type RunResult, type Runner } from './pi-versions.ts'

export interface AiToolCatalogEntry {
  id: AiToolId
  name: string
  runnerId: string
  description: string
  color: string
  bin: string
  pkg: string
  /** 安装来源：`npm` 表示全局 npm 包，`binary` 表示官方独立二进制安装脚本/自更新。 */
  installKind: 'npm' | 'binary'
  installHint?: string
  configDirs: readonly string[]
  configHint: string
}

export const AI_TOOL_CATALOG: readonly AiToolCatalogEntry[] = [
  {
    id: 'claude-code',
    name: 'Claude Code CLI',
    runnerId: 'claude-code',
    description: 'Anthropic 官方命令行编程代理，擅长复杂重构、跨文件架构与终端执行。',
    color: '#E08B5B',
    bin: 'claude',
    pkg: '@anthropic-ai/claude-code',
    installKind: 'npm',
    configDirs: ['.claude'],
    configHint: '请在宿主机运行一次 `claude` 完成认证登录（凭据存放在 ~/.claude）',
  },
  {
    id: 'codex',
    name: 'OpenAI Codex CLI',
    runnerId: 'codex',
    description: 'OpenAI 官方命令行编程工具，擅长快速定点修复、代码审查与单测补全。',
    color: '#34C782',
    bin: 'codex',
    pkg: '@openai/codex',
    installKind: 'npm',
    configDirs: ['.codex'],
    configHint: '请在宿主机运行一次 `codex` 完成登录认证（配置存放在 ~/.codex）',
  },
  {
    id: 'pi-cli',
    name: 'Pi 命令行主体',
    runnerId: 'pi',
    description: 'SuperAgent 默认引擎在宿主机全局安装的 Pi Agent CLI 本体（与容器镜像并行管理）。',
    color: '#6B9EFF',
    bin: 'pi',
    pkg: '@earendil-works/pi-coding-agent',
    installKind: 'npm',
    configDirs: ['.pi'],
    configHint: '可通过控制台模型路由或宿主机 ~/.pi 进行本机调试',
  },
  {
    id: 'opencode',
    name: 'OpenCode CLI',
    runnerId: 'opencode',
    description: '开源多模型终端编程助手（支持非交互式 run 调度与全权限模式）。',
    color: '#A78BFA',
    bin: 'opencode',
    pkg: 'opencode-ai',
    installKind: 'npm',
    configDirs: ['.config/opencode'],
    configHint: '首次运行 `opencode` 或配置 ~/.config/opencode 后即可接单',
  },
  {
    id: 'agy',
    name: 'Antigravity CLI (AGY)',
    runnerId: 'agy',
    description: 'Google Antigravity 官方独立二进制终端代理，支持多模型编排、stream-json 实时流与会话续接。',
    color: '#38BDF8',
    bin: 'agy',
    pkg: 'antigravity-cli',
    installKind: 'binary',
    installHint: '官方独立 Go 二进制，支持一键脚本安装与 `agy update` 原地自更新',
    configDirs: ['.gemini/antigravity-cli', '.gemini/antigravity', '.antigravity'],
    configHint: '请在宿主机运行一次 `agy` 完成 Google 账号登录认证（凭据存放在 ~/.gemini/antigravity-cli）',
  },
] as const

const TOOL_BY_ID = new Map<AiToolId, AiToolCatalogEntry>(AI_TOOL_CATALOG.map(entry => [entry.id, entry]))

const REGISTRY_TTL_MS = 10 * 60_000
const LOCAL_PROBE_TTL_MS = 60_000
const PROBE_TIMEOUT_MS = 15_000
const INSTALL_TIMEOUT_MS = 15 * 60_000
const RELEASES_SHOWN = 12
const LOG_LINES = 300
const DEFAULT_FALLBACK_REGISTRIES = ['https://registry.npmmirror.com']
const SECRET_ENV_RE = /(?:^SA_|API_KEY$|_SECRET$|_TOKEN$|_PASSWORD$|PRIVATE_KEY)/i
const KEEP_PREFIX_RE = /^(?:npm_config_)/i
const KEEP_EXACT = new Set([
  'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'SHELL', 'TERM',
  'TMPDIR', 'TEMP', 'TMP', 'PATH', 'NODE_OPTIONS',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
  'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
  // Windows 基础环境变量
  'SystemRoot', 'ComSpec', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'PATHEXT',
])

const describe = (error: unknown): string => error instanceof Error ? error.message : String(error)
const lastLines = (out: string, n = 3): string => out.trim().split(/\r?\n/).slice(-n).join(' ').slice(0, 300)

export class AiToolVersionError extends Error {
  constructor(message: string, readonly status = 400) { super(message) }
}

export function isAiToolId(value: unknown): value is AiToolId {
  return typeof value === 'string' && TOOL_BY_ID.has(value as AiToolId)
}

/** 构造隔离且兼容 `systemd --user` 与共享工具链的宿主机工具执行环境，绝不泄露控制面与上游密钥。 */
export function buildToolEnv(homeDir = homedir(), baseEnv: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(baseEnv)) {
    if (typeof v !== 'string') continue
    if (SECRET_ENV_RE.test(k)) continue
    if (KEEP_EXACT.has(k) || KEEP_PREFIX_RE.test(k)) out[k] = v
  }
  out.HOME = homeDir
  out.NO_COLOR = '1'
  const shared = buildSharedHostDevEnv({
    homeDir,
    baseEnv,
    includeGlobalInstallPrefixes: false,
    ensureDirs: false,
  })
  const curParts = (out.PATH ?? (process.platform === 'win32' ? '' : '/usr/local/bin:/usr/bin:/bin'))
    .split(delimiter)
    .filter(Boolean)
  const merged: string[] = []
  for (const d of [...shared.pathDirs, join(homeDir, '.npm-global', 'bin'), '/usr/local/bin', ...curParts]) {
    if (d && !merged.includes(d)) merged.push(d)
  }
  out.PATH = merged.join(delimiter)
  return out
}

function defaultResolveBin(bin: string, env: Record<string, string>): string | undefined {
  const dirs = (env.PATH ?? '').split(delimiter).filter(Boolean)
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : ['']
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = join(dir, `${bin}${ext}`)
      try {
        if (existsSync(candidate)) return candidate
      } catch { /* ignore */ }
    }
  }
  return undefined
}

function createScopedRunner(getEnv: () => Record<string, string>): Runner {
  return (file, args, { timeoutMs, onLine }) => new Promise(resolveRun => {
    let out = ''
    let pending = ''
    let settled = false
    const finish = (result: RunResult): void => {
      if (!settled) { settled = true; resolveRun(result) }
    }
    const env = getEnv()
    // Windows 下将 npm/pnpm/yarn `.cmd`/`.bat` shim 安全解包为 node <entry.js>，确保 shell:false 稳定拉起
    const resolved = resolveSpawnCommand(file, args, env)
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(resolved.command, resolved.args, { env, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      finish({ code: 127, out: describe(error) })
      return
    }
    const timer = setTimeout(() => { try { child.kill('SIGKILL') } catch { /* ignore */ } }, timeoutMs)
    timer.unref?.()
    const feed = (chunk: Buffer): void => {
      const text = chunk.toString('utf8')
      if (out.length < 2_000_000) out += text
      if (!onLine) return
      pending += text
      const lines = pending.split(/\r?\n/)
      pending = lines.pop() ?? ''
      for (const line of lines) if (line.trim()) onLine(line)
    }
    child.stdout?.on('data', feed)
    child.stderr?.on('data', feed)
    child.on('error', err => { clearTimeout(timer); finish({ code: 127, out: `${out}${err.message}` }) })
    child.on('close', code => {
      clearTimeout(timer)
      if (onLine && pending.trim()) onLine(pending)
      finish({ code: code ?? 1, out })
    })
  })
}

interface RegistryCache {
  latest?: string
  latestPublishedAt?: string
  releases: AiToolReleaseView[]
  all: Set<string>
  checkedAt: string
  at: number
  error?: string
}

interface LocalProbeResult {
  binPath?: string
  installed: boolean
  version?: string
  versionError?: string
}

export interface AiToolVersionDeps {
  homeDir?: string
  run?: Runner
  fetch?: typeof fetch
  resolveBin?: (bin: string) => string | undefined
  pathExists?: (path: string) => boolean
  getExtraEnv?: () => Record<string, string>
  now?: () => Date
  registry?: string
  fallbackRegistries?: string[]
  note?: (level: 'info' | 'warn' | 'error', text: string, data?: Record<string, unknown>) => void
}

export class AiToolVersionService {
  private readonly homeDir: string
  private readonly baseEnv: Record<string, string>
  private readonly run: Runner
  private readonly fetcher: typeof fetch
  private readonly resolveBinFn: (bin: string) => string | undefined
  private readonly pathExists: (path: string) => boolean
  private readonly now: () => Date
  private readonly registryUrl: string
  private readonly fallbackRegistries: string[]
  private readonly registries = new Map<AiToolId, RegistryCache>()
  private readonly localCache = new Map<AiToolId, { at: number; data: LocalProbeResult }>()
  private readonly jobByTool = new Map<AiToolId, AiToolJobView>()
  private cachedNpmPrefix: string | undefined

  constructor(private readonly deps: AiToolVersionDeps = {}) {
    this.homeDir = deps.homeDir ?? homedir()
    this.baseEnv = buildToolEnv(this.homeDir)
    const effectiveEnv = (): Record<string, string> => {
      const extra = deps.getExtraEnv?.()
      if (!extra) return this.baseEnv
      const merged = { ...this.baseEnv }
      for (const [k, v] of Object.entries(extra)) {
        if (typeof v === 'string' && /^(?:https?|all|no)_proxy$/i.test(k)) merged[k] = v
      }
      return merged
    }
    this.run = deps.run ?? createScopedRunner(effectiveEnv)
    this.fetcher = deps.fetch ?? fetch
    this.resolveBinFn = deps.resolveBin ?? (bin => defaultResolveBin(bin, this.baseEnv))
    this.pathExists = deps.pathExists ?? existsSync
    this.now = deps.now ?? (() => new Date())
    this.registryUrl = (deps.registry ?? 'https://registry.npmjs.org').replace(/\/+$/, '')
    this.fallbackRegistries = (deps.fallbackRegistries ?? (deps.fetch ? [] : DEFAULT_FALLBACK_REGISTRIES))
      .map(url => url.replace(/\/+$/, ''))
      .filter(url => url && url !== this.registryUrl)
  }

  private isConfigured(entry: AiToolCatalogEntry): boolean {
    return entry.configDirs.some(rel => {
      try { return this.pathExists(join(this.homeDir, rel)) } catch { return false }
    })
  }

  private async probeNpmPrefix(): Promise<string | undefined> {
    if (this.cachedNpmPrefix) return this.cachedNpmPrefix
    const npmBin = this.resolveBinFn('npm') ?? 'npm'
    const r = await this.run(npmBin, ['prefix', '-g'], { timeoutMs: PROBE_TIMEOUT_MS })
    if (r.code === 0) {
      const val = r.out.trim().split(/\r?\n/).at(-1)?.trim()
      if (val) {
        this.cachedNpmPrefix = val
        return val
      }
    }
    return undefined
  }

  private async probeToolVersion(entry: AiToolCatalogEntry, force = false): Promise<LocalProbeResult> {
    const cached = this.localCache.get(entry.id)
    if (cached && !force && Date.now() - cached.at < LOCAL_PROBE_TTL_MS) {
      return cached.data
    }
    const binPath = this.resolveBinFn(entry.bin)
    if (!binPath) {
      const res: LocalProbeResult = { installed: false }
      this.localCache.set(entry.id, { at: Date.now(), data: res })
      return res
    }
    const r = await this.run(binPath, ['--version'], { timeoutMs: PROBE_TIMEOUT_MS })
    const version = parsePiVersion(r.out)
    const res: LocalProbeResult = (r.code !== 0 || !version)
      ? {
          binPath,
          installed: true,
          versionError: `检测版本失败：${lastLines(r.out) || `退出码 ${r.code}`}`,
        }
      : { binPath, installed: true, version }
    this.localCache.set(entry.id, { at: Date.now(), data: res })
    return res
  }

  private async registryInfo(entry: AiToolCatalogEntry, force: boolean): Promise<RegistryCache> {
    const cached = this.registries.get(entry.id)
    if (cached && !force && Date.now() - cached.at < REGISTRY_TTL_MS) return cached
    const checkedAt = this.now().toISOString()
    // 官方独立二进制工具（如 AGY）不托管在 npm registry，直接返回干净缓存避免无效 404 报错
    if (entry.installKind === 'binary') {
      const next: RegistryCache = {
        releases: [],
        all: new Set<string>(),
        checkedAt,
        at: Date.now(),
      }
      this.registries.set(entry.id, next)
      return next
    }
    const targets = [this.registryUrl, ...this.fallbackRegistries]
    let lastErr: unknown
    for (const reg of targets) {
      try {
        const res = await this.fetcher(`${reg}/${entry.pkg.replace('/', '%2f')}`, {
          headers: { accept: 'application/json' },
          signal: AbortSignal.timeout(20_000),
        })
        if (!res.ok) throw new Error(`npm 返回 ${res.status}`)
        const doc = await res.json() as {
          'dist-tags'?: Record<string, string>
          versions?: Record<string, unknown>
          time?: Record<string, string>
        }
        const all = new Set(Object.keys(doc.versions ?? {}).filter(isPiVersion))
        const time = doc.time ?? {}
        const latest = doc['dist-tags']?.latest
        const releases: AiToolReleaseView[] = [...all]
          .filter(v => !v.includes('-'))
          .sort((a, b) => compareVersions(b, a))
          .slice(0, RELEASES_SHOWN)
          .map(version => ({ version, ...(time[version] ? { publishedAt: time[version] } : {}) }))
        const next: RegistryCache = {
          ...(latest ? { latest } : {}),
          ...(latest && time[latest] ? { latestPublishedAt: time[latest] } : {}),
          releases,
          all,
          checkedAt,
          at: Date.now(),
        }
        this.registries.set(entry.id, next)
        return next
      } catch (err) {
        lastErr = err
      }
    }
    const stale: RegistryCache = {
      ...(cached ?? { releases: [], all: new Set<string>() }),
      checkedAt,
      at: Date.now(),
      error: `查不到 npm 上的版本：${describe(lastErr)}`,
    }
    this.registries.set(entry.id, stale)
    return stale
  }

  /** 并行探测全部 4 大 AI CLI 工具本机状态与可用更新清单。 */
  async status(force = false, targetToolId?: AiToolId): Promise<AiToolsStatusResponse> {
    const checkedAt = this.now().toISOString()
    const [npmPrefix, tools] = await Promise.all([
      this.probeNpmPrefix(),
      Promise.all(AI_TOOL_CATALOG.map(async (entry): Promise<AiToolStatusView> => {
        const forceThis = force && (!targetToolId || targetToolId === entry.id)
        const [local, reg] = await Promise.all([
          this.probeToolVersion(entry, forceThis),
          this.registryInfo(entry, forceThis),
        ])
        const upgrade = local.version && reg.latest && compareVersions(reg.latest, local.version) > 0
          ? reg.latest
          : undefined
        const job = this.jobByTool.get(entry.id)
        return {
          id: entry.id,
          name: entry.name,
          runnerId: entry.runnerId,
          description: entry.description,
          color: entry.color,
          bin: entry.bin,
          ...(local.binPath ? { binPath: local.binPath } : {}),
          pkg: entry.pkg,
          installKind: entry.installKind,
          ...(entry.installHint ? { installHint: entry.installHint } : {}),
          installed: local.installed,
          ...(local.version ? { version: local.version } : {}),
          ...(local.versionError ? { versionError: local.versionError } : {}),
          configured: this.isConfigured(entry),
          configHint: entry.configHint,
          ...(reg.latest ? { latest: reg.latest } : {}),
          ...(reg.latestPublishedAt ? { latestPublishedAt: reg.latestPublishedAt } : {}),
          ...(upgrade ? { upgrade } : {}),
          releases: reg.releases,
          ...(reg.error ? { registryError: reg.error } : {}),
          checkedAt: reg.checkedAt,
          ...(job ? { job: { ...job, log: [...job.log] } } : {}),
          ...(AI_TOOL_COMPAT_PROFILES[entry.runnerId] ? { compat: AI_TOOL_COMPAT_PROFILES[entry.runnerId] } : {}),
        }
      })),
    ])
    return {
      ...(npmPrefix ? { npmPrefix } : {}),
      checkedAt,
      tools,
    }
  }

  /** 强制联网刷新单个或全部 AI CLI 工具的 npm 最新版本信息。 */
  check(toolId?: AiToolId): Promise<AiToolsStatusResponse> {
    return this.status(true, toolId)
  }

  /** 返回当前记录的各工具最近一次安装/升级任务（含日志拷贝）。 */
  jobs(): AiToolJobView[] {
    return [...this.jobByTool.values()].map(j => ({ ...j, log: [...j.log] }))
  }

  /** 启动后台异步安装/升级/切换指定版本的任务（同一时间禁止并发写入全局 npm）。 */
  async startInstall(
    toolIdRaw: string,
    opts: { version?: string; mirrors?: boolean } = {},
  ): Promise<AiToolJobView> {
    if (!isAiToolId(toolIdRaw)) {
      throw new AiToolVersionError(`不支持的工具标识：${toolIdRaw}`)
    }
    const entry = TOOL_BY_ID.get(toolIdRaw)!
    for (const existing of this.jobByTool.values()) {
      if (existing.state === 'running') {
        throw new AiToolVersionError(`当前正在安装/升级 ${existing.toolId}（${existing.targetVersion}），请等待完成后再试。`, 409)
      }
    }

    const rawVer = (opts.version ?? 'latest').trim() || 'latest'
    if (entry.installKind === 'binary') {
      if (rawVer !== 'latest') {
        throw new AiToolVersionError(`${entry.name} 为官方独立二进制发行，请使用 latest 进行安装或更新。`)
      }
    } else {
      if (rawVer !== 'latest' && !isPiVersion(rawVer)) {
        throw new AiToolVersionError('版本号格式不对，请填写如 1.8.0 或使用 latest。')
      }
      if (rawVer !== 'latest') {
        const reg = await this.registryInfo(entry, false)
        if (reg.all.size > 0 && !reg.all.has(rawVer)) {
          throw new AiToolVersionError(`npm 上未找到 ${entry.pkg}@${rawVer}。`)
        }
      }
    }

    const mirrors = opts.mirrors !== false
    const job: AiToolJobView = {
      toolId: entry.id,
      pkg: entry.pkg,
      targetVersion: rawVer,
      mirrors,
      state: 'running',
      startedAt: this.now().toISOString(),
      log: [],
    }
    this.jobByTool.set(entry.id, job)
    this.deps.note?.('info', `开始安装/升级 ${entry.name}（${entry.pkg}@${rawVer}）`, {
      toolId: entry.id,
      pkg: entry.pkg,
      targetVersion: rawVer,
      mirrors,
    })
    void this.executeInstall(entry, job)
    return { ...job, log: [...job.log] }
  }

  private async executeInstall(entry: AiToolCatalogEntry, job: AiToolJobView): Promise<void> {
    const push = (line: string): void => {
      job.log.push(line.slice(0, 500))
      if (job.log.length > LOG_LINES) job.log.splice(0, job.log.length - LOG_LINES)
    }
    const fail = (error: string): void => {
      job.state = 'failed'
      job.error = error
      job.endedAt = this.now().toISOString()
      push(`× ${error}`)
      this.deps.note?.('error', `${entry.name} 安装/升级失败：${error}`, {
        toolId: entry.id,
        targetVersion: job.targetVersion,
      })
    }

    try {
      if (entry.installKind === 'binary') {
        let installedOk = false
        let lastCode = 1
        let lastOut = ''
        const existingBin = this.resolveBinFn(entry.bin)
        if (existingBin) {
          push(`$ ${entry.bin} update（检测到已安装，优先执行官方原地升级）`)
          const upd = await this.run(existingBin, ['update'], { timeoutMs: INSTALL_TIMEOUT_MS, onLine: push })
          lastCode = upd.code
          lastOut = upd.out
          if (upd.code === 0) {
            installedOk = true
          } else {
            push(`! ${entry.bin} update 返回退出码 ${upd.code}，自动回退官方安装脚本重新安装…`)
          }
        }
        if (!installedOk) {
          if (process.platform === 'win32') {
            const psCmd = 'irm https://antigravity.google/cli/install.ps1 | iex'
            push(`$ powershell -NoProfile -Command "${psCmd}"`)
            const res = await this.run('powershell', ['-NoProfile', '-Command', psCmd], { timeoutMs: INSTALL_TIMEOUT_MS, onLine: push })
            lastCode = res.code
            lastOut = res.out
            installedOk = res.code === 0
          } else {
            const shCmd = 'curl -fsSL https://antigravity.google/cli/install.sh | bash'
            push(`$ bash -lc "${shCmd}"`)
            const res = await this.run('bash', ['-lc', shCmd], { timeoutMs: INSTALL_TIMEOUT_MS, onLine: push })
            lastCode = res.code
            lastOut = res.out
            installedOk = res.code === 0
          }
        }
        if (!installedOk) {
          fail(`${entry.name} 安装/更新失败（退出码 ${lastCode}）：${lastLines(lastOut)}`)
          return
        }
      } else {
        const npmBin = this.resolveBinFn('npm') ?? 'npm'
        const spec = `${entry.pkg}@${job.targetVersion}`
        const registries = job.mirrors
          ? [...this.fallbackRegistries, this.registryUrl]
          : [this.registryUrl]

        let installedOk = false
        let lastCode = 1
        let lastOut = ''

        for (let i = 0; i < registries.length; i++) {
          const reg = registries[i]!
          const args = [
            'install', '-g',
            `--registry=${reg}`,
            '--fetch-retries=5',
            '--fetch-retry-mintimeout=2000',
            '--fetch-retry-maxtimeout=15000',
            spec,
          ]
          push(`$ npm ${args.join(' ')}`)
          const res = await this.run(npmBin, args, { timeoutMs: INSTALL_TIMEOUT_MS, onLine: push })
          lastCode = res.code
          lastOut = res.out
          if (res.code === 0) {
            installedOk = true
            break
          }
          if (i < registries.length - 1) {
            push(`! 镜像源 ${reg} 安装失败（退出码 ${res.code}），自动回退下一源重试…`)
          }
        }

        if (!installedOk) {
          fail(`npm install 失败（退出码 ${lastCode}）：${lastLines(lastOut)}`)
          return
        }
      }

      push(`$ ${entry.bin} --version（安装后自检）`)
      this.localCache.delete(entry.id)
      clearCliHelpCache()
      const verify = await this.probeToolVersion(entry, true)
      if (!verify.installed || !verify.version) {
        fail(verify.versionError || `未能在 PATH 中运行 ${entry.bin}（请检查全局 bin 目录）`)
        return
      }

      job.installedVersion = verify.version
      job.state = 'done'
      job.endedAt = this.now().toISOString()
      push(`✓ ${entry.name} 已就绪，当前版本：${verify.version}（${verify.binPath}）`)
      this.deps.note?.('info', `${entry.name} 已升级/切换至 ${verify.version}`, {
        toolId: entry.id,
        installedVersion: verify.version,
        binPath: verify.binPath,
      })
    } catch (error) {
      fail(describe(error))
    }
  }
}
