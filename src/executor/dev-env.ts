/**
 * The development environment of worker containers (the console's 开发环境 page).
 *
 * Workers run in `localhost/superagent-pi:<tag>`, which is built on top of `localhost/superagent-dev:<tag>`
 * (`deploy/Containerfile.dev`: Python, Node, compilers, database clients, ssh, patch). A worker cannot install system
 * packages (read-only root, not root), so extra Debian packages and optional parts (browser, database servers, Go, Java)
 * are added here: build the dev image, self-test it offline in a read-only container, rebuild the Pi image on top of it
 * with the Pi version in use, check the Pi extensions load, then switch new tickets to it (`apply`). Running tickets
 * keep their container; switching back to the previous image is the rollback.
 *
 * What a build used is kept as labels on the image (`io.superagent.dev.*`, `io.superagent.base`), so the page can show
 * the current packages, repack an existing dev image with a newer Pi version in ~20s without re-downloading gigabytes
 * of toolchains, and the Pi version page can automatically inherit the current dev base when upgrading Pi.
 */
import { execFileSync } from 'node:child_process'
import { accessSync, constants, existsSync, lstatSync, mkdirSync, readdirSync, rmSync, statSync, symlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import { defaultRunner, parsePiVersion, PI_REPO, type Runner } from './pi-versions.ts'

export const DEV_REPO = 'localhost/superagent-dev'
export const DEV_FEATURES = ['browser', 'dbserver', 'go', 'java'] as const
export type DevFeature = (typeof DEV_FEATURES)[number]
const PACKAGE_RE = /^[a-z0-9][a-z0-9+.-]{0,63}$/
const DEV_TAG_RE = /^[0-9A-Za-z][0-9A-Za-z._-]{0,127}$/
const MAX_PACKAGES = 60
const LOG_LINES = 600
const BUILD_TIMEOUT_MS = 60 * 60_000
const PROBE_TIMEOUT_MS = 120_000
const LIST_TIMEOUT_MS = 15_000

export interface DevBuildInput { packages?: unknown; features?: unknown; mirrors?: unknown }
export interface DevJobView {
  tag: string
  devImage: string
  piImage: string
  piVersion?: string
  packages: string[]
  features: DevFeature[]
  mirrors: boolean
  /** `repack` reuses an existing local dev image and only layers the current Pi version on top. */
  mode?: 'build' | 'repack'
  state: 'running' | 'done' | 'failed'
  startedAt: string
  endedAt?: string
  log: string[]
  error?: string
}
export interface DevImageView {
  image: string
  tag: string
  id: string
  createdAt: string
  size: string
  packages: string[]
  features: string[]
}
export const SHARED_CACHE_BUCKETS = [
  { id: 'npm', label: 'npm 缓存', desc: 'Node.js npm 包下载缓存' },
  { id: 'pnpm-store', label: 'pnpm 存储', desc: 'pnpm 内容寻址全局包仓库' },
  { id: 'yarn', label: 'Yarn 缓存', desc: 'Yarn 离线包缓存' },
  { id: 'bun', label: 'Bun 缓存', desc: 'Bun 安装包缓存' },
  { id: 'deno', label: 'Deno 缓存', desc: 'Deno 依赖与编译缓存' },
  { id: 'pip', label: 'pip 缓存', desc: 'Python wheel 与源码包缓存' },
  { id: 'uv', label: 'uv 缓存', desc: 'uv 极速 Python 依赖缓存' },
  { id: 'go-mod', label: 'Go 模块缓存', desc: 'GOMODCACHE 下载模块缓存' },
  { id: 'go-build', label: 'Go 编译缓存', desc: 'GOCACHE 增量编译缓存' },
  { id: 'cargo', label: 'Cargo 缓存', desc: 'Rust crates 与索引缓存' },
  { id: 'ccache', label: 'C/C++ 编译器缓存', desc: 'ccache 跨任务编译对象缓存' },
  { id: 'gradle', label: 'Gradle 缓存', desc: 'Gradle 依赖与构建缓存' },
  { id: 'maven', label: 'Maven 缓存', desc: 'Maven 本地仓库缓存' },
  { id: 'huggingface', label: 'HF 模型缓存', desc: 'HuggingFace 模型与数据集缓存' },
  { id: 'playwright', label: 'Playwright 缓存', desc: '浏览器二进制缓存' },
] as const

export type SharedCacheBucketId = (typeof SHARED_CACHE_BUCKETS)[number]['id']

export interface SharedCacheBucketView {
  id: SharedCacheBucketId
  label: string
  desc: string
  bytes: number
  files: number
  exists: boolean
}

export interface SharedBrowserView {
  available: boolean
  browsersPath: string
  chromiumPath?: string
  playwrightCliPath?: string
  playwrightModuleDir?: string
  containerHasBrowser?: boolean
}

interface HostBrowserSyncOptions {
  force?: boolean
  sourceImage?: string
  hostOnly?: boolean
}

export interface HostBrowserSyncResult {
  ok: true
  source: 'cached' | 'container' | 'npx'
  browser: SharedBrowserView
  shared: SharedEnvView
}

export interface SharedEnvView {
  enabled: boolean
  mirrorsEnabled: boolean
  cacheDir: string
  toolsDir: string
  totalCacheBytes: number
  totalToolsBytes: number
  buckets: SharedCacheBucketView[]
  tools: string[]
  sdks?: string[]
  venvs?: string[]
  browser?: SharedBrowserView
}

export interface HostToolStatusView {
  name: string
  label: string
  category: 'ssh' | 'vcs' | 'search' | 'runtime' | 'compiler' | 'container'
  available: boolean
  path?: string
}

export interface HostToolchainView {
  sshDirExists: boolean
  sshConfigExists: boolean
  sshDirSecure: boolean
  gitGithubProxy?: string
  tools: HostToolStatusView[]
}

export interface DevStatusView {
  /** The image new tickets start with. */
  image: string
  /** The dev image it was built on, and what that build added; absent for an image built without one. */
  base?: string
  packages: string[]
  features: string[]
  devImages: DevImageView[]
  /** Suggested local dev image to reuse when the active Pi image has no dev base (e.g. after a bare Pi upgrade). */
  recommendedDev?: DevImageView
  imagesError?: string
  available: { features: readonly DevFeature[] }
  shared?: SharedEnvView
  hostTools?: HostToolchainView
  job?: DevJobView
}

export class DevEnvError extends Error {
  constructor(message: string, readonly status = 400) { super(message) }
}

export interface DevEnvDeps {
  getImage(): string
  setImage(image: string): void
  devContainerfile: string
  piContainerfile: string
  context: string
  /** Pi extensions a new image must load (collab.ts, web.ts). */
  extensions: string[]
  run?: Runner
  now?: () => Date
  note?: (level: 'info' | 'warn' | 'error', text: string, data?: Record<string, unknown>) => void
  /** Effective settings from the daemon's launcher, when overridden. */
  sharedEnabled?: boolean
  mirrorsEnabled?: boolean
  /** Override host shared cache directory (default: SA_CACHE_ROOT or ~/superagent-cache). */
  cacheDir?: string
  /** Override host shared global tools directory (default: SA_TOOLS_ROOT or ~/superagent-tools). */
  toolsDir?: string
}

/** Offline self-test of a dev image, in a container shaped like a worker's (read-only root, tmpfs HOME, keep-id). */
export function selfTestScript(features: readonly string[]): string {
  const lines = [
    'set -e',
    'cd /tmp',
    `printf '#include <stdio.h>\\nint main(void){puts("gcc ok");return 0;}\\n' > a.c && gcc a.c -o a && ./a`,
    'python3 -m venv v && v/bin/pip --version >/dev/null && echo "python venv ok"',
    'UV_PYTHON_DOWNLOADS=never uv venv -q uvv && echo "uv ok"',
    `node -e 'console.log("node ok")'`,
    'pnpm --version >/dev/null && echo "pnpm ok"',
    'tsx --version >/dev/null && echo "tsx ok"',
    'touch "$HOME/.probe" && echo "home writable"',
    'for c in curl wget jq zip unzip make patch sqlite3 psql mysql redis-cli ssh ssh-agent ssh-keygen scp rsync git rg; do command -v "$c" >/dev/null || { echo "missing $c"; exit 1; }; done',
    'echo "tools ok"',
  ]
  if (features.includes('go')) lines.push('go version')
  if (features.includes('java')) lines.push('javac -version 2>&1 && mvn -v >/dev/null && echo "maven ok"')
  if (features.includes('browser')) lines.push('ls /opt/playwright | grep -q chromium && echo "chromium ok"')
  if (features.includes('dbserver')) lines.push('ls /usr/lib/postgresql/*/bin/postgres >/dev/null && command -v redis-server >/dev/null && echo "db servers ok"')
  lines.push('echo SELFTEST_PASSED')
  return lines.join('\n')
}

/** Checks and normalizes what the page asked for. */
export function parseBuildInput(input: DevBuildInput): { packages: string[]; features: DevFeature[]; mirrors: boolean } {
  const rawPackages = input.packages === undefined ? [] : input.packages
  if (!Array.isArray(rawPackages)) throw new DevEnvError('packages 要是包名列表。')
  const packages = [...new Set(rawPackages.map(item => String(item).trim().toLowerCase()).filter(Boolean))]
  if (packages.length > MAX_PACKAGES) throw new DevEnvError(`额外系统包最多 ${MAX_PACKAGES} 个。`)
  const bad = packages.filter(name => !PACKAGE_RE.test(name))
  if (bad.length > 0) throw new DevEnvError(`这些不是合法的 Debian 包名：${bad.join('、')}`)
  const rawFeatures = input.features === undefined ? [] : input.features
  if (!Array.isArray(rawFeatures)) throw new DevEnvError('features 要是列表。')
  const features = [...new Set(rawFeatures.map(String))]
  const unknown = features.filter(item => !(DEV_FEATURES as readonly string[]).includes(item))
  if (unknown.length > 0) throw new DevEnvError(`没有这些可选项：${unknown.join('、')}`)
  return { packages: packages.sort(), features: features as DevFeature[], mirrors: input.mirrors !== false }
}

const describe = (error: unknown): string => error instanceof Error ? error.message : String(error)
const lastLines = (out: string, n = 3): string => out.trim().split(/\r?\n/).slice(-n).join(' ').slice(0, 300)
const words = (value: unknown): string[] => typeof value === 'string' ? value.split(/\s+/).filter(Boolean) : []

/** Pick the best local dev image to recommend (prefer non-probe images that carry features/packages, then newest). */
export function pickRecommendedDev(devImages: readonly DevImageView[]): DevImageView | undefined {
  const nonProbe = devImages.filter(i => i.tag !== 'probe')
  const candidates = nonProbe.length > 0 ? nonProbe : [...devImages]
  const rich = candidates.find(i => i.features.length > 0 || i.packages.length > 0)
  return rich ?? candidates[0]
}

const VALID_BUCKET_SET = new Set<string>(SHARED_CACHE_BUCKETS.map(b => b.id))

function dirStats(root: string, maxEntries = 8_000): { bytes: number; files: number; exists: boolean } {
  if (!existsSync(root)) return { bytes: 0, files: 0, exists: false }
  let bytes = 0
  let files = 0
  let visited = 0
  const stack = [root]
  while (stack.length > 0 && visited < maxEntries) {
    const dir = stack.pop()!
    let entries: string[]
    try { entries = readdirSync(dir) } catch { continue }
    for (const name of entries) {
      if (++visited > maxEntries) break
      const full = join(dir, name)
      try {
        const st = lstatSync(full)
        if (st.isSymbolicLink()) continue
        if (st.isDirectory()) stack.push(full)
        else if (st.isFile()) { bytes += st.size; files += 1 }
      } catch { /* ignore unreadable entries */ }
    }
  }
  return { bytes, files, exists: true }
}

function parseRevNumber(name: string): number {
  const m = /-(\d+)$/.exec(name)
  return m ? Number(m[1]) : 0
}

/** 探测共享环境（`~/superagent-cache/playwright` 与 `~/superagent-tools`）中的 Chromium 浏览器与 Playwright CLI。 */
export function detectSharedBrowser(
  cacheDir: string,
  toolsDir: string,
  pathExists: (p: string) => boolean = existsSync,
): SharedBrowserView {
  const browsersPath = join(cacheDir, 'playwright')
  let chromiumPath: string | undefined

  if (pathExists(browsersPath)) {
    let entries: string[] = []
    try { entries = readdirSync(browsersPath) } catch { entries = [] }
    const fullDirs = entries
      .filter(n => /^chromium-\d+/i.test(n))
      .sort((a, b) => parseRevNumber(b) - parseRevNumber(a))
    const headlessDirs = entries
      .filter(n => /^chromium_headless_shell-\d+/i.test(n))
      .sort((a, b) => parseRevNumber(b) - parseRevNumber(a))

    const relCandidates = [
      ['chrome-linux64', 'chrome'],
      ['chrome-linux', 'chrome'],
      ['chrome-headless-shell-linux64', 'chrome-headless-shell'],
      ['chrome-linux', 'headless_shell'],
      ['chrome-win64', 'chrome.exe'],
      ['chrome-win', 'chrome.exe'],
    ]
    for (const dirName of [...fullDirs, ...headlessDirs]) {
      for (const rel of relCandidates) {
        const candidate = join(browsersPath, dirName, ...rel)
        try {
          if (!pathExists(candidate)) continue
          if (pathExists === existsSync && !statSync(candidate).isFile()) continue
          chromiumPath = candidate
          break
        } catch { /* ignore */ }
      }
      if (chromiumPath) break
    }
  }

  const cliCandidates = process.platform === 'win32'
    ? [join(toolsDir, 'npm', 'bin', 'playwright.cmd'), join(toolsDir, 'bin', 'playwright')]
    : [join(toolsDir, 'npm', 'bin', 'playwright'), join(toolsDir, 'bin', 'playwright')]
  let playwrightCliPath: string | undefined
  for (const c of cliCandidates) {
    try {
      if (pathExists(c)) {
        playwrightCliPath = c
        break
      }
    } catch { /* ignore */ }
  }

  const moduleCandidate = join(toolsDir, 'npm', 'lib', 'node_modules', 'playwright')
  let playwrightModuleDir: string | undefined
  try {
    if (pathExists(moduleCandidate)) playwrightModuleDir = moduleCandidate
  } catch { /* ignore */ }

  return {
    available: Boolean(chromiumPath),
    browsersPath,
    ...(chromiumPath ? { chromiumPath } : {}),
    ...(playwrightCliPath ? { playwrightCliPath } : {}),
    ...(playwrightModuleDir ? { playwrightModuleDir } : {}),
  }
}

function listImmediateSubdirs(rootDir: string, pathExists: (p: string) => boolean = existsSync): string[] {
  if (!pathExists(rootDir)) return []
  try {
    return readdirSync(rootDir)
      .filter(name => {
        if (!name || name.startsWith('.')) return false
        try {
          return statSync(join(rootDir, name)).isDirectory()
        } catch {
          return false
        }
      })
      .sort()
  } catch {
    return []
  }
}

/** Pure inspection of shared worker cache & global tools directories on the host. */
export function inspectSharedEnv(cacheDir: string, toolsDir: string): SharedEnvView {
  const buckets: SharedCacheBucketView[] = SHARED_CACHE_BUCKETS.map(b => {
    const st = dirStats(join(cacheDir, b.id), 4_000)
    return { id: b.id, label: b.label, desc: b.desc, bytes: st.bytes, files: st.files, exists: st.exists }
  })
  const totalCacheBytes = buckets.reduce((acc, b) => acc + b.bytes, 0)
  const toolsStat = dirStats(toolsDir, 6_000)

  const sdks = listImmediateSubdirs(join(toolsDir, 'sdks'))
  const venvs = listImmediateSubdirs(join(toolsDir, 'venvs'))

  const binDirs = [
    join(toolsDir, 'bin'),
    join(toolsDir, 'npm', 'bin'),
    join(toolsDir, 'pnpm'),
    join(toolsDir, 'go', 'bin'),
    join(toolsDir, 'pyuser', 'bin'),
    join(toolsDir, 'cargo', 'bin'),
    join(toolsDir, 'bun', 'bin'),
    join(toolsDir, 'deno', 'bin'),
    join(toolsDir, 'gem', 'bin'),
    join(toolsDir, 'composer', 'vendor', 'bin'),
    ...sdks.map(name => join(toolsDir, 'sdks', name, 'bin')),
  ]
  const toolNames = new Set<string>()
  for (const d of binDirs) {
    if (!existsSync(d)) continue
    try {
      for (const entry of readdirSync(d)) {
        if (!entry.startsWith('.') && toolNames.size < 80) toolNames.add(entry)
      }
    } catch { /* ignore */ }
  }
  const browser = detectSharedBrowser(cacheDir, toolsDir)

  return {
    enabled: process.env.SA_DEV_SHARED !== '0',
    mirrorsEnabled: process.env.SA_DEV_MIRRORS !== '0',
    cacheDir,
    toolsDir,
    totalCacheBytes,
    totalToolsBytes: toolsStat.bytes,
    buckets,
    tools: [...toolNames].sort(),
    sdks,
    venvs,
    browser,
  }
}

export interface SharedHostDevEnvOptions {
  homeDir?: string
  baseEnv?: NodeJS.ProcessEnv
  cacheDir?: string
  toolsDir?: string
  includeMirrors?: boolean
  includeGlobalInstallPrefixes?: boolean
  ensureDirs?: boolean
  pathExists?: (p: string) => boolean
}

export interface SharedHostDevEnvResult {
  enabled: boolean
  mirrorsEnabled: boolean
  cacheDir: string
  toolsDir: string
  pathDirs: string[]
  env: Record<string, string>
}

const SHARED_CACHE_ENV_KEYS: ReadonlyArray<[string, string]> = [
  ['PIP_CACHE_DIR', 'pip'],
  ['UV_CACHE_DIR', 'uv'],
  ['npm_config_cache', 'npm'],
  ['npm_config_store_dir', 'pnpm-store'],
  ['PNPM_STORE_DIR', 'pnpm-store'],
  ['YARN_CACHE_FOLDER', 'yarn'],
  ['BUN_INSTALL_CACHE_DIR', 'bun'],
  ['DENO_DIR', 'deno'],
  ['GOMODCACHE', 'go-mod'],
  ['GOCACHE', 'go-build'],
  ['CCACHE_DIR', 'ccache'],
  ['HF_HOME', 'huggingface'],
  ['PLAYWRIGHT_BROWSERS_PATH', 'playwright'],
]

/** 判断宿主机目录或可执行目录是否已存在非空安装（避免共享目录覆盖已有工具链）。 */
function pickHostOrShared(candidates: readonly string[], fallback: string, exists: (p: string) => boolean): string {
  for (const cand of candidates) {
    if (!cand) continue
    try {
      if (exists(cand)) return cand
    } catch { /* ignore */ }
  }
  return fallback
}

/**
 * 构造所有 AI 工具（Pi / Claude Code / Codex / OpenCode / AGY）与验收/终端共用的宿主机开发与编译环境：
 * 统一复用 `~/superagent-cache` 缓存、`~/superagent-tools` 全局工具/SDK、宿主机已有编译工具链与国内镜像源。
 */
export function buildSharedHostDevEnv(opts?: SharedHostDevEnvOptions): SharedHostDevEnvResult {
  const baseEnv = opts?.baseEnv ?? process.env
  const exists = opts?.pathExists ?? existsSync
  const homeDir = opts?.homeDir ?? baseEnv.HOME ?? baseEnv.USERPROFILE ?? homedir()
  const enabled = (baseEnv.SA_DEV_SHARED ?? '1') !== '0'
  const mirrorsEnabled = opts?.includeMirrors ?? ((baseEnv.SA_DEV_MIRRORS ?? '1') !== '0')
  const cacheDir = opts?.cacheDir ?? baseEnv.SA_CACHE_ROOT ?? join(homeDir, 'superagent-cache')
  const toolsDir = opts?.toolsDir ?? baseEnv.SA_TOOLS_ROOT ?? join(homeDir, 'superagent-tools')

  const rawPathDirs: string[] = [join(homeDir, '.local', 'bin')]
  if (enabled) {
    rawPathDirs.push(
      join(toolsDir, 'bin'),
      join(toolsDir, 'npm', 'bin'),
      ...(process.platform === 'win32' ? [join(toolsDir, 'npm')] : []),
      join(toolsDir, 'pnpm'),
      join(toolsDir, 'go', 'bin'),
      join(toolsDir, 'pyuser', 'bin'),
      join(toolsDir, 'cargo', 'bin'),
      join(toolsDir, 'bun', 'bin'),
      join(toolsDir, 'deno', 'bin'),
      join(toolsDir, 'gem', 'bin'),
      join(toolsDir, 'composer', 'vendor', 'bin'),
      join(cacheDir, 'cargo', 'bin'),
    )
    const sdksRoot = join(toolsDir, 'sdks')
    for (const name of listImmediateSubdirs(sdksRoot, exists)) {
      const sdkBin = join(sdksRoot, name, 'bin')
      try {
        if (exists(sdkBin)) rawPathDirs.push(sdkBin)
      } catch { /* ignore */ }
    }
  }

  const hostToolchainDirs = [
    join(homeDir, '.npm-global', 'bin'),
    join(homeDir, '.cargo', 'bin'),
    join(homeDir, 'go', 'bin'),
    join(homeDir, '.bun', 'bin'),
    join(homeDir, '.deno', 'bin'),
    join(homeDir, 'bin'),
    ...(process.platform !== 'win32' ? ['/usr/local/go/bin'] : []),
  ]
  for (const dir of hostToolchainDirs) {
    try {
      if (exists(dir)) rawPathDirs.push(dir)
    } catch { /* ignore unreadable path */ }
  }

  const pathDirs: string[] = []
  for (const dir of rawPathDirs) {
    if (dir && !pathDirs.includes(dir)) pathDirs.push(dir)
  }

  const env: Record<string, string> = {}
  if (enabled) {
    for (const [key, bucket] of SHARED_CACHE_ENV_KEYS) {
      env[key] = join(cacheDir, bucket)
    }
    const customCargo = baseEnv.CARGO_HOME?.trim()
    env.CARGO_HOME = customCargo || (pickHostOrShared([join(homeDir, '.cargo', 'bin')], join(cacheDir, 'cargo'), exists)
      === join(homeDir, '.cargo', 'bin')
      ? join(homeDir, '.cargo')
      : join(cacheDir, 'cargo'))
    env.SA_SHARED_CACHE_DIR = cacheDir
    env.SA_SHARED_TOOLS_DIR = toolsDir
    env.SA_SHARED_BIN_DIR = join(toolsDir, 'bin')
    env.SA_SHARED_SDK_DIR = join(toolsDir, 'sdks')
    env.SA_SHARED_VENVS_DIR = join(toolsDir, 'venvs')

    const browser = detectSharedBrowser(cacheDir, toolsDir, exists)
    if (browser.chromiumPath) {
      env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH = browser.chromiumPath
      env.CHROME_PATH = browser.chromiumPath
      env.CHROMIUM_PATH = browser.chromiumPath
      env.PUPPETEER_EXECUTABLE_PATH = browser.chromiumPath
      env.PUPPETEER_SKIP_DOWNLOAD = 'true'
    }

    if (opts?.includeGlobalInstallPrefixes !== false) {
      env.UV_PYTHON_INSTALL_DIR = join(toolsDir, 'python')
      env.UV_TOOL_DIR = join(toolsDir, 'uv-tools')
      env.UV_TOOL_BIN_DIR = join(toolsDir, 'bin')
      env.npm_config_prefix = join(toolsDir, 'npm')
      env.PNPM_HOME = join(toolsDir, 'pnpm')
      env.GOPATH = baseEnv.GOPATH?.trim() || (pickHostOrShared([join(homeDir, 'go', 'bin')], join(toolsDir, 'go'), exists)
        === join(homeDir, 'go', 'bin')
        ? join(homeDir, 'go')
        : join(toolsDir, 'go'))
      env.GOBIN = baseEnv.GOBIN?.trim() || join(env.GOPATH, 'bin')
      env.PYTHONUSERBASE = join(toolsDir, 'pyuser')
      env.PIPX_HOME = join(toolsDir, 'pipx')
      env.PIPX_BIN_DIR = join(toolsDir, 'bin')
      env.CARGO_INSTALL_ROOT = join(toolsDir, 'cargo')
      env.RUSTUP_HOME = baseEnv.RUSTUP_HOME?.trim()
        || (exists(join(homeDir, '.rustup', 'toolchains')) ? join(homeDir, '.rustup') : join(toolsDir, 'rustup'))
      env.BUN_INSTALL = baseEnv.BUN_INSTALL?.trim()
        || (exists(join(homeDir, '.bun', 'bin')) ? join(homeDir, '.bun') : join(toolsDir, 'bun'))
      env.DENO_INSTALL_ROOT = baseEnv.DENO_INSTALL_ROOT?.trim()
        || (exists(join(homeDir, '.deno', 'bin')) ? join(homeDir, '.deno') : join(toolsDir, 'deno'))
      env.YARN_GLOBAL_FOLDER = join(toolsDir, 'yarn')
      env.COREPACK_HOME = join(toolsDir, 'corepack')
      env.GRADLE_USER_HOME = baseEnv.GRADLE_USER_HOME?.trim()
        || (exists(join(homeDir, '.gradle', 'wrapper')) ? join(homeDir, '.gradle') : join(cacheDir, 'gradle'))
      env.GEM_HOME = join(toolsDir, 'gem')
      env.GEM_PATH = join(toolsDir, 'gem')
      env.COMPOSER_HOME = join(toolsDir, 'composer')
      const sharedNodeModules = join(toolsDir, 'npm', 'lib', 'node_modules')
      env.NODE_PATH = baseEnv.NODE_PATH
        ? `${sharedNodeModules}${delimiter}${baseEnv.NODE_PATH}`
        : sharedNodeModules
    }
  }

  if (mirrorsEnabled) {
    env.PIP_INDEX_URL = 'https://mirrors.aliyun.com/pypi/simple/'
    env.UV_DEFAULT_INDEX = 'https://mirrors.aliyun.com/pypi/simple/'
    env.npm_config_registry = 'https://registry.npmmirror.com'
    env.GOPROXY = 'https://goproxy.cn,direct'
    env.HF_ENDPOINT = 'https://hf-mirror.com'
  }

  if (opts?.ensureDirs === true && enabled) {
    const dirsToEnsure = [
      ...SHARED_CACHE_BUCKETS.map(b => join(cacheDir, b.id)),
      join(cacheDir, 'deno'),
      join(cacheDir, 'gradle'),
      join(toolsDir, 'bin'),
      join(toolsDir, 'npm', 'bin'),
      join(toolsDir, 'pnpm'),
      join(toolsDir, 'go', 'bin'),
      join(toolsDir, 'python'),
      join(toolsDir, 'uv-tools'),
      join(toolsDir, 'pyuser', 'bin'),
      join(toolsDir, 'pipx'),
      join(toolsDir, 'cargo', 'bin'),
      join(toolsDir, 'rustup'),
      join(toolsDir, 'bun', 'bin'),
      join(toolsDir, 'deno', 'bin'),
      join(toolsDir, 'yarn'),
      join(toolsDir, 'corepack'),
      join(toolsDir, 'gem', 'bin'),
      join(toolsDir, 'composer', 'vendor', 'bin'),
      join(toolsDir, 'sdks'),
      join(toolsDir, 'venvs'),
    ]
    for (const dir of dirsToEnsure) {
      try {
        mkdirSync(dir, { recursive: true })
      } catch { /* best effort */ }
    }
  }

  return {
    enabled,
    mirrorsEnabled,
    cacheDir,
    toolsDir,
    pathDirs,
    env,
  }
}

/** Safely cleans one allowlisted shared cache bucket (or 'all' cache buckets). Never touches shared global tools. */
export function cleanSharedCache(cacheDir: string, bucket: string): { cleaned: string[]; freedBytes: number } {
  const targets: string[] = bucket === 'all'
    ? SHARED_CACHE_BUCKETS.map(b => b.id)
    : (VALID_BUCKET_SET.has(bucket) ? [bucket] : [])
  if (targets.length === 0) {
    throw new DevEnvError(`不允许清理缓存桶「${bucket}」，仅支持：all 或 ${SHARED_CACHE_BUCKETS.map(b => b.id).join('、')}。`, 400)
  }
  let freedBytes = 0
  const cleaned: string[] = []
  for (const id of targets) {
    const dir = join(cacheDir, id)
    const before = dirStats(dir, 6_000)
    if (before.exists) {
      rmSync(dir, { recursive: true, force: true })
      mkdirSync(dir, { recursive: true })
      freedBytes += before.bytes
      cleaned.push(id)
    }
  }
  return { cleaned, freedBytes }
}

const HOST_TOOL_SPECS: Array<{ name: string; label: string; category: HostToolStatusView['category'] }> = [
  { name: 'gcc', label: 'GCC C 编译器', category: 'compiler' },
  { name: 'g++', label: 'G++ C++ 编译器', category: 'compiler' },
  { name: 'clang', label: 'Clang/LLVM 编译器', category: 'compiler' },
  { name: 'make', label: 'GNU Make', category: 'compiler' },
  { name: 'cmake', label: 'CMake 构建工具', category: 'compiler' },
  { name: 'ninja', label: 'Ninja 构建工具', category: 'compiler' },
  { name: 'pkg-config', label: 'pkg-config 库定位', category: 'compiler' },
  { name: 'rustc', label: 'Rust 编译器', category: 'compiler' },
  { name: 'cargo', label: 'Cargo (Rust)', category: 'compiler' },
  { name: 'go', label: 'Go 工具链', category: 'compiler' },
  { name: 'java', label: 'Java 运行时', category: 'compiler' },
  { name: 'javac', label: 'JDK 编译器', category: 'compiler' },
  { name: 'mvn', label: 'Maven 构建工具', category: 'compiler' },
  { name: 'gradle', label: 'Gradle 构建工具', category: 'compiler' },
  { name: 'dotnet', label: '.NET SDK', category: 'compiler' },
  { name: 'ssh', label: 'OpenSSH 客户端', category: 'ssh' },
  { name: 'ssh-keygen', label: 'SSH 密钥工具', category: 'ssh' },
  { name: 'ssh-keyscan', label: '主机指纹扫描', category: 'ssh' },
  { name: 'scp', label: 'SCP 传输', category: 'ssh' },
  { name: 'rsync', label: 'Rsync 增量同步', category: 'ssh' },
  { name: 'git', label: 'Git 版本控制', category: 'vcs' },
  { name: 'gh', label: 'GitHub CLI', category: 'vcs' },
  { name: 'rg', label: 'Ripgrep 搜索', category: 'search' },
  { name: 'fd', label: 'Fd 文件查找', category: 'search' },
  { name: 'jq', label: 'JQ JSON 处理', category: 'search' },
  { name: 'python3', label: 'Python 3', category: 'runtime' },
  { name: 'uv', label: 'uv (Python 包管理)', category: 'runtime' },
  { name: 'node', label: 'Node.js', category: 'runtime' },
  { name: 'pnpm', label: 'pnpm', category: 'runtime' },
  { name: 'bun', label: 'Bun', category: 'runtime' },
  { name: 'deno', label: 'Deno', category: 'runtime' },
  { name: 'curl', label: 'cURL', category: 'runtime' },
  { name: 'wget', label: 'Wget', category: 'runtime' },
  { name: 'sqlite3', label: 'SQLite3', category: 'runtime' },
  { name: 'tmux', label: 'tmux', category: 'runtime' },
  { name: 'chromium', label: 'Chromium 测试浏览器', category: 'runtime' },
  { name: 'playwright', label: 'Playwright CLI', category: 'runtime' },
  { name: 'podman', label: 'Podman 容器引擎', category: 'container' },
]

function resolveExecutable(cmd: string, extraDirs: readonly string[]): string | undefined {
  const pathDirs = (process.env.PATH ?? '').split(delimiter).filter(Boolean)
  const searchDirs = [...new Set([...extraDirs, ...pathDirs])]
  const exts = process.platform === 'win32' ? ['', '.exe', '.cmd'] : ['']
  for (const dir of searchDirs) {
    for (const ext of exts) {
      const candidate = join(dir, `${cmd}${ext}`)
      try {
        const st = statSync(candidate)
        if (!st.isFile()) continue
        if (process.platform !== 'win32') accessSync(candidate, constants.X_OK)
        return candidate
      } catch { /* not executable */ }
    }
  }
  return undefined
}

/** 只读巡检宿主机 SSH 配置、GitHub 代理设置与常见开发运维工具就绪状态（绝不读取任何私钥正文）。 */
export function inspectHostToolchain(homeDir = homedir(), toolsDir = join(homeDir, 'superagent-tools')): HostToolchainView {
  const sshDir = join(homeDir, '.ssh')
  const sshDirExists = existsSync(sshDir)
  const sshConfigExists = existsSync(join(sshDir, 'config'))
  let sshDirSecure = false
  if (sshDirExists) {
    if (process.platform === 'win32') {
      sshDirSecure = true
    } else {
      try {
        sshDirSecure = (statSync(sshDir).mode & 0o077) === 0
      } catch {
        sshDirSecure = false
      }
    }
  }
  let gitGithubProxy: string | undefined
  try {
    const out = execFileSync('git', ['config', '--global', '--get', 'http.https://github.com.proxy'], {
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).toString('utf8').trim()
    if (out) gitGithubProxy = out
  } catch { /* 未设置代理时退出码为 1 */ }

  const extraDirs = [
    join(homeDir, '.local', 'bin'),
    join(toolsDir, 'bin'),
    join(toolsDir, 'npm', 'bin'),
    ...(process.platform === 'win32' ? [join(toolsDir, 'npm')] : []),
    join(toolsDir, 'pnpm'),
    join(toolsDir, 'go', 'bin'),
    join(toolsDir, 'pyuser', 'bin'),
    join(toolsDir, 'cargo', 'bin'),
    join(toolsDir, 'bun', 'bin'),
    join(toolsDir, 'deno', 'bin'),
    join(homeDir, '.cargo', 'bin'),
    join(homeDir, 'go', 'bin'),
    ...(process.platform !== 'win32' ? ['/usr/local/go/bin'] : []),
    '/usr/local/bin',
  ]
  const tools = HOST_TOOL_SPECS.map(spec => {
    const found = resolveExecutable(spec.name, extraDirs)
    return {
      name: spec.name,
      label: spec.label,
      category: spec.category,
      available: Boolean(found),
      ...(found ? { path: found } : {}),
    }
  })

  return {
    sshDirExists,
    sshConfigExists,
    sshDirSecure,
    ...(gitGithubProxy ? { gitGithubProxy } : {}),
    tools,
  }
}

export class DevEnvService {
  private readonly run: Runner
  private readonly now: () => Date
  private readonly labelCache = new Map<string, Record<string, string>>()
  private job: DevJobView | undefined
  private browserSyncing: Promise<HostBrowserSyncResult> | undefined

  constructor(private readonly deps: DevEnvDeps) {
    this.run = deps.run ?? defaultRunner
    this.now = deps.now ?? (() => new Date())
  }

  /** Labels of a local image; empty when it cannot be read. Cached by image id when supplied. */
  async labels(image: string, id?: string): Promise<Record<string, string>> {
    if (id && this.labelCache.has(id)) return this.labelCache.get(id)!
    const r = await this.run('podman', ['image', 'inspect', '--format', '{{json .Labels}}', image], { timeoutMs: LIST_TIMEOUT_MS })
    if (r.code !== 0) return {}
    try {
      const parsed = JSON.parse(r.out.trim().split(/\r?\n/).at(-1) ?? '{}') as Record<string, unknown> | null
      const clean = Object.fromEntries(Object.entries(parsed ?? {}).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
      if (id) this.labelCache.set(id, clean)
      return clean
    } catch {
      return {}
    }
  }

  /** Local `superagent-dev` images with their packages & features labels, newest first. */
  async listDevImages(): Promise<{ items: DevImageView[]; error?: string }> {
    const list = await this.run(
      'podman',
      ['images', '--filter', `reference=${DEV_REPO}`, '--format', '{{.Repository}}:{{.Tag}}\t{{.ID}}\t{{.CreatedAt}}\t{{.Size}}'],
      { timeoutMs: LIST_TIMEOUT_MS },
    )
    if (list.code !== 0) {
      return { items: [], error: `读不到本机镜像：${lastLines(list.out) || `podman 退出码 ${list.code}`}` }
    }
    const raw = list.out.split(/\r?\n/)
      .map(line => line.split('\t'))
      .filter(p => p.length >= 4 && p[0]!.startsWith(`${DEV_REPO}:`) && !p[0]!.endsWith(':<none>'))
      .map(([img = '', id = '', createdAt = '', size = '']) => ({
        image: img,
        tag: img.slice(DEV_REPO.length + 1),
        id,
        createdAt: createdAt.replace(/ \+0000 UTC$/, 'Z').replace(' ', 'T').replace(' ', ''),
        size,
      }))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    const labelList = await Promise.all(raw.map(item => this.labels(item.image, item.id)))
    const items: DevImageView[] = raw.map((item, idx) => ({
      ...item,
      packages: words(labelList[idx]?.['io.superagent.dev.packages']),
      features: words(labelList[idx]?.['io.superagent.dev.features']),
    }))
    return { items }
  }

  /** The dev image the current worker image was built on (verified present locally), for Pi version rebuilds. */
  async currentBase(): Promise<string | undefined> {
    const base = (await this.labels(this.deps.getImage()))['io.superagent.base']
    if (!base || !base.startsWith(`${DEV_REPO}:`)) return undefined
    const exists = await this.run('podman', ['image', 'exists', base], { timeoutMs: LIST_TIMEOUT_MS })
    return exists.code === 0 ? base : undefined
  }

  private resolveCacheDir(): string {
    return this.deps.cacheDir ?? process.env.SA_CACHE_ROOT ?? join(homedir(), 'superagent-cache')
  }

  private resolveToolsDir(): string {
    return this.deps.toolsDir ?? process.env.SA_TOOLS_ROOT ?? join(homedir(), 'superagent-tools')
  }

  /** Effective launcher setting, without scanning the cache for CLI status polls. */
  get sharingEnabled(): boolean {
    return this.deps.sharedEnabled ?? (process.env.SA_DEV_SHARED !== '0')
  }

  private sharedStatus(): SharedEnvView {
    const shared = inspectSharedEnv(this.resolveCacheDir(), this.resolveToolsDir())
    shared.enabled = this.sharingEnabled
    shared.mirrorsEnabled = this.deps.mirrorsEnabled ?? shared.mirrorsEnabled
    return shared
  }

  /** The host-only view never resolves an image or calls the container runner. */
  hostStatus(): { shared: SharedEnvView; hostTools: HostToolchainView } {
    return { shared: this.sharedStatus(), hostTools: inspectHostToolchain(homedir(), this.resolveToolsDir()) }
  }

  async status(): Promise<DevStatusView> {
    const image = this.deps.getImage()
    const [labels, devList] = await Promise.all([this.labels(image), this.listDevImages()])
    const base = labels['io.superagent.base']
    const hasBase = Boolean(base && base.startsWith(`${DEV_REPO}:`))
    const recommendedDev = !hasBase ? pickRecommendedDev(devList.items) : undefined
    const { shared, hostTools } = this.hostStatus()
    const activeFeatures = words(labels['io.superagent.dev.features'])
    const containerHasBrowser = activeFeatures.includes('browser') || devList.items.some(i => i.features.includes('browser'))
    if (shared.browser) {
      shared.browser.containerHasBrowser = containerHasBrowser
    }
    return {
      image,
      ...(hasBase ? { base } : {}),
      packages: words(labels['io.superagent.dev.packages']),
      features: activeFeatures,
      devImages: devList.items,
      ...(recommendedDev ? { recommendedDev } : {}),
      ...(devList.error ? { imagesError: devList.error } : {}),
      available: { features: DEV_FEATURES },
      shared,
      hostTools,
      ...(this.job ? { job: { ...this.job, log: [...this.job.log] } } : {}),
    }
  }

  /**
   * 同步/安装宿主机共享测试浏览器（Chromium + Playwright CLI）到 `~/superagent-cache/playwright` 与 `~/superagent-tools`，
   * 优先从本地含 `browser` 特性的容器镜像免下载导出 /opt/playwright，未命中时再走 npm/playwright 安装。
   */
  async syncHostBrowser(opts?: HostBrowserSyncOptions): Promise<HostBrowserSyncResult> {
    if (this.browserSyncing) return this.browserSyncing
    const task = this.syncHostBrowserInner(opts).finally(() => {
      if (this.browserSyncing === task) this.browserSyncing = undefined
    })
    this.browserSyncing = task
    return task
  }

  private async syncHostBrowserInner(opts?: HostBrowserSyncOptions): Promise<HostBrowserSyncResult> {
    const cacheDir = this.resolveCacheDir()
    const toolsDir = this.resolveToolsDir()
    const playwrightDir = join(cacheDir, 'playwright')
    const binDir = join(toolsDir, 'bin')
    const npmPrefix = join(toolsDir, 'npm')
    const npmBinDir = join(npmPrefix, 'bin')
    mkdirSync(playwrightDir, { recursive: true })
    mkdirSync(binDir, { recursive: true })
    mkdirSync(npmBinDir, { recursive: true })

    let browser = detectSharedBrowser(cacheDir, toolsDir)
    let source: HostBrowserSyncResult['source'] = 'cached'
    const registry = (this.deps.mirrorsEnabled ?? (process.env.SA_DEV_MIRRORS !== '0')) ? 'https://registry.npmmirror.com' : ''

    if (!browser.available || opts?.force) {
      let exported = false
      let candidateImage = opts?.hostOnly ? undefined : opts?.sourceImage?.trim()
      if (!opts?.hostOnly && !candidateImage) {
        const current = this.deps.getImage()
        const curLabels = await this.labels(current)
        if (words(curLabels['io.superagent.dev.features']).includes('browser')) {
          candidateImage = current
        } else {
          const devImages = await this.listDevImages()
          candidateImage = devImages.items.find(i => i.features.includes('browser'))?.image
        }
      }

      if (candidateImage) {
        const res = await this.run('sh', [
          '-c',
          'podman run --rm --network=none --pull=never --entrypoint sh "$1" -c "test -d /opt/playwright && ls -A /opt/playwright >/dev/null 2>&1 && tar -C /opt/playwright -cf - ." | tar -C "$2" -xf -',
          'sa-sync-browser',
          candidateImage,
          playwrightDir,
        ], { timeoutMs: 10 * 60_000 })
        if (res.code === 0) {
          browser = detectSharedBrowser(cacheDir, toolsDir)
          if (browser.available) {
            exported = true
            source = 'container'
          }
        }
      }

      if (!exported) {
        const installCmd = registry
          ? 'PLAYWRIGHT_BROWSERS_PATH="$1" npm_config_registry="$2" npx -y playwright install chromium'
          : 'PLAYWRIGHT_BROWSERS_PATH="$1" npx -y playwright install chromium'
        const installArgs = registry
          ? ['-c', installCmd, 'sa-install-browser', playwrightDir, registry]
          : ['-c', installCmd, 'sa-install-browser', playwrightDir]
        const res = await this.run('sh', installArgs, { timeoutMs: 15 * 60_000 })
        if (res.code !== 0) {
          throw new DevEnvError(`宿主机同步/安装测试浏览器失败：${lastLines(res.out) || `退出码 ${res.code}`}`, 502)
        }
        browser = detectSharedBrowser(cacheDir, toolsDir)
        source = 'npx'
      }
    }

    if (process.platform !== 'win32' && browser.chromiumPath) {
      for (const linkName of ['chromium', 'chromium-browser']) {
        const linkPath = join(binDir, linkName)
        try {
          rmSync(linkPath, { force: true })
          symlinkSync(browser.chromiumPath, linkPath)
        } catch { /* best effort */ }
      }
    }

    if (!browser.playwrightCliPath || opts?.force) {
      const cliCmd = registry
        ? 'PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm_config_registry="$2" npm install -g --prefix "$1" playwright'
        : 'PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm install -g --prefix "$1" playwright'
      const cliArgs = registry
        ? ['-c', cliCmd, 'sa-install-pw-cli', npmPrefix, registry]
        : ['-c', cliCmd, 'sa-install-pw-cli', npmPrefix]
      await this.run('sh', cliArgs, { timeoutMs: 5 * 60_000 })
      browser = detectSharedBrowser(cacheDir, toolsDir)
    }

    const shared = this.sharedStatus()
    this.deps.note?.('info', `共享测试浏览器同步就绪（来源：${source}）`, {
      source,
      available: browser.available,
      ...(browser.chromiumPath ? { chromiumPath: browser.chromiumPath } : {}),
    })
    return { ok: true, source, browser, shared }
  }

  cleanSharedCache(bucket: string): { ok: true; cleaned: string[]; freedBytes: number; shared: SharedEnvView } {
    const cacheDir = this.resolveCacheDir()
    const result = cleanSharedCache(cacheDir, bucket)
    this.deps.note?.('info', `清理共享缓存（${bucket}），释放 ${Math.round(result.freedBytes / 1024)} KB`, {
      bucket,
      cleaned: result.cleaned.join(','),
      freedBytes: result.freedBytes,
    })
    return { ok: true, ...result, shared: this.sharedStatus() }
  }

  /** Starts a full dev+Pi build in the background; one at a time. */
  async startBuild(input: DevBuildInput): Promise<DevJobView> {
    const spec = parseBuildInput(input)
    if (this.job?.state === 'running') throw new DevEnvError('正在构建开发环境，等它结束再试。', 409)
    const at = this.now()
    const pad = (n: number): string => String(n).padStart(2, '0')
    const tag = `${at.getFullYear()}${pad(at.getMonth() + 1)}${pad(at.getDate())}-${pad(at.getHours())}${pad(at.getMinutes())}${pad(at.getSeconds())}`
    const job: DevJobView = {
      tag, devImage: `${DEV_REPO}:${tag}`, piImage: '', ...spec, mode: 'build', state: 'running', startedAt: at.toISOString(), log: [],
    }
    this.job = job
    this.deps.note?.('info', '开始构建开发环境', { tag, packages: spec.packages.join(' '), features: spec.features.join(' ') })
    void this.build(job, false)
    return { ...job, log: [...job.log] }
  }

  /**
   * Reuses an existing local `superagent-dev:<tag>` image and layers the active Pi version on top,
   * restoring all preinstalled toolchains & features in seconds without re-downloading them.
   */
  async startRepack(devImage: string, opts: { mirrors?: boolean } = {}): Promise<DevJobView> {
    const trimmed = devImage.trim()
    const tag = trimmed.startsWith(`${DEV_REPO}:`) ? trimmed.slice(DEV_REPO.length + 1) : ''
    if (!DEV_TAG_RE.test(tag)) throw new DevEnvError(`只能基于 ${DEV_REPO}:<标签> 的开发镜像重新封装。`)
    if (this.job?.state === 'running') throw new DevEnvError('正在构建开发环境，等它结束再试。', 409)
    const exists = await this.run('podman', ['image', 'exists', trimmed], { timeoutMs: LIST_TIMEOUT_MS })
    if (exists.code !== 0) throw new DevEnvError(`本机没有开发镜像 ${trimmed}。`, 404)
    const labels = await this.labels(trimmed)
    const packages = words(labels['io.superagent.dev.packages'])
    const features = words(labels['io.superagent.dev.features']).filter((f): f is DevFeature => (DEV_FEATURES as readonly string[]).includes(f))
    const job: DevJobView = {
      tag,
      devImage: trimmed,
      piImage: '',
      packages,
      features,
      mirrors: opts.mirrors !== false,
      mode: 'repack',
      state: 'running',
      startedAt: this.now().toISOString(),
      log: [],
    }
    this.job = job
    this.deps.note?.('info', `基于已有开发镜像 ${trimmed} 重新封装当前 Pi 版本`, { tag, devImage: trimmed })
    void this.build(job, true)
    return { ...job, log: [...job.log] }
  }

  private async build(job: DevJobView, reuseDevImage: boolean): Promise<void> {
    const push = (line: string): void => {
      job.log.push(line.slice(0, 500))
      if (job.log.length > LOG_LINES) job.log.splice(0, job.log.length - LOG_LINES)
    }
    const fail = (error: string): void => {
      job.state = 'failed'
      job.error = error
      job.endedAt = this.now().toISOString()
      push(`× ${error}`)
      this.deps.note?.('error', `开发环境构建失败：${error}`, { tag: job.tag })
    }
    try {
      // The Pi version the new worker image must carry: the one in use now.
      push('$ pi --version（当前镜像）')
      const current = this.deps.getImage()
      const v = await this.run('podman', ['run', '--rm', '--network=none', '--pull=never', current, 'pi', '--version'], { timeoutMs: PROBE_TIMEOUT_MS })
      const piVersion = v.code === 0 ? parsePiVersion(v.out) : undefined
      if (!piVersion) { fail(`读不出当前镜像 ${current} 里的 Pi 版本：${lastLines(v.out) || `退出码 ${v.code}`}`); return }
      job.piVersion = piVersion
      job.piImage = `${PI_REPO}:${piVersion}-dev${job.tag}`
      if (job.piImage === current) {
        fail(`目标镜像 ${job.piImage} 正在使用，无需重复封装（或请先切换到其他镜像再重建）。`)
        return
      }
      push(`✓ 当前 Pi 版本 ${piVersion}`)

      const devMirrorArgs = job.mirrors ? [] : ['--build-arg', 'APT_MIRROR=', '--build-arg', 'PIP_INDEX=', '--build-arg', 'NPM_REGISTRY=']
      const piMirrorArgs = job.mirrors ? [] : ['--build-arg', 'APT_MIRROR=', '--build-arg', 'NPM_REGISTRY=']

      if (reuseDevImage) {
        push(`✓ 复用本机已有开发镜像 ${job.devImage}（跳过系统包重下）`)
      } else {
        push(`$ podman build -f Containerfile.dev -t ${job.devImage}`)
        const dev = await this.run('podman', [
          'build', '--build-arg', `EXTRA_PACKAGES=${job.packages.join(' ')}`, '--build-arg', `FEATURES=${job.features.join(' ')}`, ...devMirrorArgs,
          '-f', this.deps.devContainerfile, '-t', job.devImage, this.deps.context,
        ], { timeoutMs: BUILD_TIMEOUT_MS, onLine: push })
        if (dev.code !== 0) { fail(`开发镜像构建失败（podman build 退出码 ${dev.code}）`); return }
      }

      push('$ 自检（只读容器、断网、和执行者一样的挂载方式）')
      const test = await this.run('podman', [
        'run', '--rm', '--network=none', '--pull=never', '--userns=keep-id', '--read-only',
        '--tmpfs', '/tmp:rw,size=512m', '--tmpfs', '/home/node:rw,size=128m,U', '--user', 'node',
        job.devImage, 'sh', '-c', selfTestScript(job.features),
      ], { timeoutMs: PROBE_TIMEOUT_MS, onLine: push })
      if (test.code !== 0 || !test.out.includes('SELFTEST_PASSED')) { fail(`自检没通过：${lastLines(test.out) || `退出码 ${test.code}`}`); return }
      push('✓ 自检通过')

      push(`$ podman build -f Containerfile.pi --build-arg BASE_IMAGE=${job.devImage} --build-arg PI_VERSION=${piVersion} -t ${job.piImage}`)
      const pi = await this.run('podman', [
        'build', '--build-arg', `BASE_IMAGE=${job.devImage}`, '--build-arg', `PI_VERSION=${piVersion}`, ...piMirrorArgs,
        '-f', this.deps.piContainerfile, '-t', job.piImage, this.deps.context,
      ], { timeoutMs: BUILD_TIMEOUT_MS, onLine: push })
      if (pi.code !== 0) { fail(`执行者镜像构建失败（podman build 退出码 ${pi.code}）`); return }
      const got = await this.run('podman', ['run', '--rm', '--network=none', '--pull=never', job.piImage, 'pi', '--version'], { timeoutMs: PROBE_TIMEOUT_MS })
      if (parsePiVersion(got.out) !== piVersion) { fail(`新镜像里的 Pi 版本不对：${lastLines(got.out)}`); return }
      push(`✓ 执行者镜像能启动，Pi ${piVersion}`)

      for (const extension of this.deps.extensions) {
        const name = extension.split(/[\\/]/).at(-1) ?? 'ext.ts'
        push(`$ 加载扩展 ${name}`)
        const ext = await this.run('podman', [
          'run', '--rm', '--network=none', '--pull=never', '--userns=keep-id', '-v', `${extension}:/ext/${name}:ro`,
          '-e', 'SA_COLLAB_CHECK=1', '-e', 'SA_WEB_CHECK=1', '-e', 'PI_OFFLINE=1', '-e', 'PI_CODING_AGENT_DIR=/tmp/pc',
          job.piImage, 'pi', '--no-session', '-e', `/ext/${name}`, '--list-models',
        ], { timeoutMs: PROBE_TIMEOUT_MS })
        if (ext.code !== 0 || /Failed to load extension/i.test(ext.out)) { fail(`新镜像加载不了扩展 ${name}：${lastLines(ext.out) || `退出码 ${ext.code}`}`); return }
        push(`✓ ${name} 能加载`)
      }
      job.state = 'done'
      job.endedAt = this.now().toISOString()
      push(`完成。点“应用”后新任务改用 ${job.piImage}。`)
      this.deps.note?.('info', `开发环境构建完成：${job.piImage}`, { image: job.piImage, mode: job.mode })
      if (job.features.includes('browser')) {
        void this.syncHostBrowser({ sourceImage: job.devImage }).catch(() => undefined)
      }
    } catch (error) {
      fail(describe(error))
    }
  }

  /** Makes a worker image built on a dev image the one new tickets start with. */
  async apply(image: string): Promise<{ image: string; previous: string }> {
    if (!image.startsWith(`${PI_REPO}:`)) throw new DevEnvError(`只能切换到 ${PI_REPO} 的镜像。`)
    if (this.job?.state === 'running' && this.job.piImage === image) throw new DevEnvError('这个镜像还在构建。', 409)
    const exists = await this.run('podman', ['image', 'exists', image], { timeoutMs: LIST_TIMEOUT_MS })
    if (exists.code !== 0) throw new DevEnvError(`本机没有镜像 ${image}。`, 404)
    const previous = this.deps.getImage()
    if (previous !== image) {
      this.deps.setImage(image)
      this.deps.note?.('info', `新任务改用 ${image}（之前是 ${previous}）`, { image, previous })
    }
    const labels = await this.labels(image)
    if (words(labels['io.superagent.dev.features']).includes('browser')) {
      void this.syncHostBrowser({ sourceImage: image }).catch(() => undefined)
    }
    return { image, previous }
  }

  /** Deletes an unused local `superagent-dev` image. */
  async removeDevImage(image: string): Promise<{ ok: true }> {
    const trimmed = image.trim()
    const tag = trimmed.startsWith(`${DEV_REPO}:`) ? trimmed.slice(DEV_REPO.length + 1) : ''
    if (!DEV_TAG_RE.test(tag)) throw new DevEnvError(`只能删除 ${DEV_REPO}:<标签> 的开发镜像。`)
    if (this.job?.state === 'running' && this.job.devImage === trimmed) throw new DevEnvError('这个开发镜像正在构建，不能删除。', 409)
    const currentBase = await this.currentBase()
    if (currentBase && currentBase === trimmed) throw new DevEnvError('当前执行者镜像正基于这个开发镜像运行，不能删除。')
    const r = await this.run('podman', ['rmi', trimmed], { timeoutMs: 60_000 })
    if (r.code !== 0) throw new DevEnvError(`删除失败：${lastLines(r.out) || `退出码 ${r.code}`}`, 502)
    this.deps.note?.('info', `删除了开发镜像 ${trimmed}`, { image: trimmed })
    return { ok: true }
  }
}
