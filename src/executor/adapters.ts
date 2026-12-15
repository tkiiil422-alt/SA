/**
 * 外部编码代理 CLI 适配器：Claude Code CLI (`claude-code`) 与 OpenCode (`opencode`)。
 *
 * 与 `CodexRunner`、`AgyRunner`、`RegisteredScriptRunner` 和 `PiExecutor` 共用同一套 `RunnerAdapter` 契约：
 * - 长耗时友好超时机制：默认取消 300 秒硬顶（总时长默认不限），改用随 stdout/stderr 输出自动续期的静默看门狗，
 *   同时兼容显式 `timeoutMs`、取消（`AbortSignal`）、恢复标识（`recoveryId`）、费用解析（`costUsd`）与产物目录扫描；
 * - 统一执行权限映射（含最高级 `bypassPermissions` 完全执行所有权限）；
 * - 主动 `--help` 参数探测 + 未知参数渐进式降级重试，全面兼容新旧 CLI 版本与超长提示词 stdin 通道。
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import type { RunnerModelOption, RunnerPermissionMode, ThinkingLevel, ToolProviderMode } from '../shared/api-types.ts'
import {
  AI_TOOL_COMPAT_PROFILES,
  LARGE_PROMPT_STDIN_THRESHOLD,
  formatDurationZh,
  isCliFlagCompatError,
  probeCliHelpFlags,
  resolveSpawnCommand,
} from './cli-compat.ts'
import { buildSharedHostDevEnv } from './dev-env.ts'
import {
  scanArtifacts,
  type RunnerAdapter,
  type RunnerExecutionInput,
  type RunnerExecutionResult,
  type RunnerStreamEvent,
  type RunnerStreamEventInput,
} from './runner.ts'

export interface CliRunnerOptions {
  command?: string
  extraArgs?: string[]
}

/** 默认静默看门狗时长（120 分钟）：只要子进程持续输出日志或事件就会自动续期，绝不误杀几十上百分钟长任务。 */
export const DEFAULT_CLI_IDLE_TIMEOUT_MS = 120 * 60_000
/** 显式指定总超时时的上限（24 小时）。 */
const MAX_EXPLICIT_TIMEOUT_MS = 24 * 3_600_000

/** 判断外部 CLI 是否因版本差异而不识别某个可选参数。 */
export function isUnknownCliFlagError(stderr: string, stdout = ''): boolean {
  return isCliFlagCompatError(stderr, stdout)
}

/** 将统一思考等级映射为 Claude Code CLI `--effort` 参数值（`off` 返回 undefined，支持 `xhigh`）。 */
export function mapClaudeEffort(level?: ThinkingLevel): 'low' | 'medium' | 'high' | 'xhigh' | 'max' | undefined {
  if (!level || level === 'off') return undefined
  if (level === 'minimal' || level === 'low') return 'low'
  if (level === 'medium') return 'medium'
  if (level === 'high') return 'high'
  if (level === 'xhigh') return 'xhigh'
  return 'max'
}

const SAFE_ENV_KEYS_UPPER = new Set([
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TERM', 'COLORTERM', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ',
  'TMPDIR', 'TEMP', 'TMP', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME',
  'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'OPENCODE_CONFIG_DIR', 'AGY_HOME',
  'SYSTEMROOT', 'COMSPEC', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'PATHEXT', 'WINDIR',
  'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMDATA', 'SYSTEMDRIVE', 'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
  'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'REQUESTS_CA_BUNDLE', 'CURL_CA_BUNDLE',
  // 所有 AI 工具共享的 C/C++、Rust、Go、JVM、Android、.NET、CUDA 与版本管理器编译环境变量
  'CC', 'CXX', 'AR', 'LD', 'AS', 'NM', 'RANLIB', 'STRIP', 'CFLAGS', 'CXXFLAGS', 'CPPFLAGS', 'LDFLAGS',
  'PKG_CONFIG_PATH', 'PKG_CONFIG_LIBDIR', 'C_INCLUDE_PATH', 'CPLUS_INCLUDE_PATH', 'LIBRARY_PATH',
  'CMAKE_PREFIX_PATH', 'CMAKE_TOOLCHAIN_FILE', 'CMAKE_GENERATOR', 'MAKEFLAGS', 'CCACHE_DIR',
  'VCPKG_ROOT', 'VCPKG_DEFAULT_BINARY_CACHE', 'CONAN_HOME',
  'JAVA_HOME', 'JDK_HOME', 'JRE_HOME', 'MAVEN_HOME', 'M2_HOME', 'GRADLE_HOME', 'GRADLE_USER_HOME',
  'ANDROID_HOME', 'ANDROID_SDK_ROOT', 'ANDROID_NDK_HOME', 'DOTNET_ROOT', 'NUGET_PACKAGES',
  'CUDA_HOME', 'CUDA_PATH', 'GOROOT', 'GOPATH', 'GOBIN', 'CGO_ENABLED', 'RUSTFLAGS', 'RUSTUP_HOME', 'CARGO_HOME', 'RUSTUP_TOOLCHAIN',
  'VIRTUAL_ENV', 'CONDA_PREFIX', 'PYENV_ROOT', 'NVM_DIR', 'FNM_DIR', 'VOLTA_HOME', 'ASDF_DIR', 'MISE_DATA_DIR', 'HOMEBREW_PREFIX',
  'INCLUDE', 'LIB', 'LIBPATH', 'VSINSTALLDIR', 'VCINSTALLDIR', 'VCTOOLSINSTALLDIR', 'WINDOWSSDKDIR', 'WINDOWSSDKVERSION', 'MSYSTEM', 'MINGW_PREFIX',
])

/** 平台网关 / 覆写模型服务的环境变量名集合（在 `official` 官方账号登录模式下必须显式剥离）。 */
export const GATEWAY_OVERRIDE_ENV_KEYS = new Set([
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_API_KEY',
  'OPENAI_BASE_URL',
  'OPENAI_API_BASE',
  'OPENAI_API_KEY',
  'GEMINI_API_BASE_URL',
  'GOOGLE_GEMINI_BASE_URL',
  'GEMINI_API_KEY',
])

/** 剥离平台网关覆盖变量，防止官方账号登录模式受三方环境变量污染。 */
export function stripGatewayEnv(env?: Record<string, string>): Record<string, string> {
  if (!env) return {}
  const out: Record<string, string> = {}
  for (const [key, val] of Object.entries(env)) {
    if (GATEWAY_OVERRIDE_ENV_KEYS.has(key.toUpperCase())) continue
    out[key] = val
  }
  return out
}

/** 构造外部 CLI / MCP 子进程的最小安全环境变量（严格白名单，绝不裸透传宿主敏感凭据；Windows/Linux 统一合并共享编译工具 PATH）。 */
export function buildSafeCliEnv(
  extraEnv?: Record<string, string>,
  baseEnv: NodeJS.ProcessEnv = process.env,
  opts?: { providerMode?: ToolProviderMode },
): Record<string, string> {
  const isOfficial = opts?.providerMode === 'official'
  const out: Record<string, string> = {}
  for (const [key, val] of Object.entries(baseEnv)) {
    if (typeof val !== 'string') continue
    const upper = key.toUpperCase()
    if (isOfficial && GATEWAY_OVERRIDE_ENV_KEYS.has(upper)) continue
    if (SAFE_ENV_KEYS_UPPER.has(upper)) {
      out[key] = val
    }
  }
  const effectiveHome = out.HOME ?? out.USERPROFILE
  const pathKey = Object.keys(out).find(k => k.toUpperCase() === 'PATH') ?? 'PATH'
  if (effectiveHome) {
    const shared = buildSharedHostDevEnv({
      homeDir: effectiveHome,
      baseEnv,
      includeMirrors: false,
      includeGlobalInstallPrefixes: false,
      ensureDirs: false,
    })
    for (const [key, val] of Object.entries(shared.env)) {
      if (out[key] === undefined) out[key] = val
    }
    const curParts = (out[pathKey] ?? (process.platform === 'win32' ? '' : '/usr/local/bin:/usr/bin:/bin'))
      .split(delimiter)
      .filter(Boolean)
    const merged: string[] = []
    const seen = new Set<string>()
    for (const dir of [...shared.pathDirs, ...curParts]) {
      if (!dir) continue
      const norm = process.platform === 'win32' ? dir.toLowerCase() : dir
      if (seen.has(norm)) continue
      seen.add(norm)
      merged.push(dir)
    }
    out[pathKey] = merged.join(delimiter)
  }
  if (extraEnv) {
    for (const [key, val] of Object.entries(extraEnv)) {
      if (isOfficial && GATEWAY_OVERRIDE_ENV_KEYS.has(key.toUpperCase())) continue
      if (
        typeof val === 'string' &&
        !/^(?:SA_(?:ADMIN|MCP|CLI|COOKIE|SESSION|AUTH)|LD_PRELOAD|LD_LIBRARY_PATH|NODE_OPTIONS)/i.test(key)
      ) {
        // Windows 防止 extraEnv 中的 PATH 与 baseEnv 中的 Path 产生大小写双键冲突
        if (key.toUpperCase() === 'PATH' && key !== pathKey) {
          delete out[pathKey]
        }
        out[key] = val
      }
    }
  }
  return out
}

export function commandExists(cmd: string): boolean {
  const probe = process.platform === 'win32' ? 'where' : 'which'
  try {
    const res = spawnSync(probe, [cmd], {
      stdio: 'ignore',
      windowsHide: true,
      timeout: 3000,
      env: buildSafeCliEnv(),
    })
    return res.status === 0
  } catch {
    return false
  }
}

/** 从 CLI 的 JSON 或文本输出中提取已上报费用（USD）。 */
function parseCostUsd(stdout: string): number {
  const trimmed = stdout.trim()
  if (!trimmed) return 0
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>
    for (const k of ['total_cost_usd', 'cost_usd', 'costUsd']) {
      if (typeof parsed[k] === 'number' && Number.isFinite(parsed[k])) return Number(parsed[k])
    }
  } catch {
    // 尝试逐行 JSONL
    for (const line of trimmed.split(/\r?\n/).reverse()) {
      try {
        const obj = JSON.parse(line) as Record<string, unknown>
        for (const k of ['total_cost_usd', 'cost_usd', 'costUsd']) {
          if (typeof obj[k] === 'number' && Number.isFinite(obj[k])) return Number(obj[k])
        }
      } catch { /* ignore */ }
    }
  }
  return 0
}

export interface SpawnCliContractOptions {
  runnerId: string
  command: string
  args: string[]
  input: RunnerExecutionInput
  /** 可选通过 stdin 传入超长提示词，写入后自动关闭 EOF，避免触发操作系统命令行长度上限。 */
  stdin?: string
  /** 可选附加到子进程环境的受控变量（如 OpenCode 权限变量）。 */
  extraEnv?: Record<string, string>
  /** 逐行解析 stdout（如 NDJSON/JSONL 流式事件）。 */
  onStdoutLine?: (line: string) => void
  /** 逐行捕获 stderr 输出。 */
  onStderrLine?: (line: string) => void
  /** 可选对最终产出提取结构化摘要、sessionId、model、usage、成功覆写与费用覆盖。 */
  finalize?: (ctx: { stdout: string; stderr: string; exitCode: number }) => {
    ok?: boolean
    stdout?: string
    costUsd?: number
    sessionId?: string
    model?: string
    usage?: { inputTokens: number; cachedTokens: number; outputTokens: number }
    data?: Record<string, unknown>
  } | undefined
}

export function spawnCliProcess(opts: SpawnCliContractOptions): Promise<RunnerExecutionResult> {
  const started = Date.now()
  const artifactsDir = opts.input.artifactsDir ?? join(opts.input.cwd, 'output', opts.runnerId, opts.input.id)
  mkdirSync(artifactsDir, { recursive: true })

  if (opts.input.signal?.aborted) {
    return Promise.resolve({
      ok: false,
      runnerId: opts.runnerId,
      exitCode: 130,
      stdout: '',
      stderr: '执行器在启动前已被取消',
      durationMs: Date.now() - started,
      costUsd: 0,
      artifacts: [],
      cancelled: true,
      ...(opts.input.recoveryId ? { recoveryId: opts.input.recoveryId } : {}),
    })
  }

  return new Promise(resolve => {
    let stdout = ''
    let stderr = ''
    let lineBuf = ''
    let stderrLineBuf = ''
    let timedOut = false
    let timeoutReason: 'wall' | 'idle' | undefined
    let cancelled = false
    let settled = false

    const childEnv = buildSafeCliEnv({
      ...(opts.input.proxyEnv ?? {}),
      ...(opts.input.env ?? {}),
      ...(opts.extraEnv ?? {}),
      SA_ARTIFACTS_DIR: artifactsDir,
      SA_WORKSPACE_OUTPUT_DIR: opts.input.env?.SA_WORKSPACE_OUTPUT_DIR ?? artifactsDir,
      ...(opts.input.recoveryId ? { SA_RECOVERY_ID: opts.input.recoveryId } : {}),
    })
    const resolvedSpawn = resolveSpawnCommand(opts.command, opts.args, childEnv)
    const hasStdin = opts.stdin !== undefined
    const child = spawn(resolvedSpawn.command, resolvedSpawn.args, {
      cwd: opts.input.cwd,
      detached: process.platform !== 'win32',
      env: childEnv,
      windowsHide: true,
      stdio: [hasStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    })

    if (hasStdin && child.stdin) {
      child.stdin.on('error', () => { /* 忽略子进程提前退出引发的 EPIPE */ })
      try {
        child.stdin.end(opts.stdin, 'utf8')
      } catch { /* ignore */ }
    }

    let wallTimer: ReturnType<typeof setTimeout> | undefined
    let idleTimer: ReturnType<typeof setTimeout> | undefined
    const clearTimers = (): void => {
      if (wallTimer) { clearTimeout(wallTimer); wallTimer = undefined }
      if (idleTimer) { clearTimeout(idleTimer); idleTimer = undefined }
    }

    const finish = (exitCode: number): void => {
      if (settled) return
      settled = true
      clearTimers()
      opts.input.signal?.removeEventListener('abort', onAbort)
      if (lineBuf.trim() && opts.onStdoutLine) {
        try { opts.onStdoutLine(lineBuf.trim()) } catch { /* ignore parse error */ }
      }
      if (stderrLineBuf.trim() && opts.onStderrLine) {
        try { opts.onStderrLine(stderrLineBuf.trim()) } catch { /* ignore callback error */ }
      }
      const fin = opts.finalize?.({ stdout, stderr, exitCode })
      const finalStdout = fin?.stdout ?? stdout
      const finalCost = fin?.costUsd ?? parseCostUsd(stdout)
      resolve({
        ok: exitCode === 0 && !timedOut && !cancelled && fin?.ok !== false,
        runnerId: opts.runnerId,
        exitCode,
        stdout: finalStdout,
        stderr,
        durationMs: Date.now() - started,
        costUsd: finalCost,
        artifacts: scanArtifacts(artifactsDir),
        ...(cancelled ? { cancelled: true } : {}),
        ...(timedOut ? { timedOut: true, ...(timeoutReason ? { timeoutReason } : {}) } : {}),
        ...(opts.input.recoveryId ? { recoveryId: opts.input.recoveryId } : {}),
        ...(fin?.sessionId ? { sessionId: fin.sessionId } : {}),
        ...(fin?.model ? { model: fin.model } : {}),
        ...(fin?.usage ? { usage: fin.usage } : {}),
        ...(fin?.data ? { data: fin.data } : {}),
      })
    }

    const killChild = (): void => {
      if (child.pid !== undefined && process.platform !== 'win32') {
        try {
          process.kill(-child.pid, 'SIGTERM')
        } catch {
          try { child.kill('SIGTERM') } catch { /* ignore */ }
        }
        setTimeout(() => {
          if (child.pid !== undefined) {
            try {
              process.kill(-child.pid, 'SIGKILL')
            } catch {
              try { child.kill('SIGKILL') } catch { /* ignore */ }
            }
          }
        }, 1500).unref?.()
        return
      }
      try { child.kill('SIGTERM') } catch { /* ignore */ }
      setTimeout(() => { try { child.kill('SIGKILL') } catch { /* ignore */ } }, 1500).unref?.()
    }

    const onAbort = (): void => {
      cancelled = true
      killChild()
    }
    opts.input.signal?.addEventListener('abort', onAbort, { once: true })

    // 1. 总耗时上限：默认 0（不限总时长），仅当显式传入 > 0 时启用（适配几十上百分钟长任务）
    const rawWall = opts.input.timeoutMs
    const wallTimeoutMs = rawWall !== undefined && rawWall > 0
      ? Math.max(200, Math.min(MAX_EXPLICIT_TIMEOUT_MS, rawWall))
      : 0
    if (wallTimeoutMs > 0) {
      wallTimer = setTimeout(() => {
        timedOut = true
        timeoutReason = 'wall'
        const note = `[超时终止] 触及总执行时长上限（${formatDurationZh(wallTimeoutMs)}），已终止子进程。`
        stderr += (stderr && !stderr.endsWith('\n') ? '\n' : '') + note + '\n'
        try { opts.onStderrLine?.(note) } catch { /* ignore */ }
        killChild()
      }, wallTimeoutMs)
    }

    // 2. 静默看门狗：只要 stdout/stderr 有任何输出就立即续期；0 表示彻底关闭
    const rawIdle = opts.input.idleTimeoutMs
    const idleTimeoutMs = rawIdle === 0
      ? 0
      : rawIdle !== undefined && rawIdle > 0
        ? Math.max(200, Math.min(MAX_EXPLICIT_TIMEOUT_MS, rawIdle))
        : (wallTimeoutMs > 0 ? 0 : DEFAULT_CLI_IDLE_TIMEOUT_MS)

    const resetIdleTimer = (): void => {
      if (idleTimeoutMs <= 0 || settled) return
      if (idleTimer) clearTimeout(idleTimer)
      idleTimer = setTimeout(() => {
        timedOut = true
        timeoutReason = 'idle'
        const note = `[超时终止] 连续 ${formatDurationZh(idleTimeoutMs)} 无任何输出（静默超时，总运行 ${formatDurationZh(Date.now() - started)}），已终止子进程。`
        stderr += (stderr && !stderr.endsWith('\n') ? '\n' : '') + note + '\n'
        try { opts.onStderrLine?.(note) } catch { /* ignore */ }
        killChild()
      }, idleTimeoutMs)
    }
    resetIdleTimer()

    child.stdout?.on('data', chunk => {
      resetIdleTimer()
      const piece = String(chunk)
      if (stdout.length < 2 * 1024 * 1024) stdout += piece
      if (opts.onStdoutLine) {
        lineBuf += piece
        let idx = lineBuf.indexOf('\n')
        while (idx !== -1) {
          const line = lineBuf.slice(0, idx).trim()
          lineBuf = lineBuf.slice(idx + 1)
          idx = lineBuf.indexOf('\n')
          if (line) {
            try { opts.onStdoutLine(line) } catch { /* ignore */ }
          }
        }
      }
    })
    child.stderr?.on('data', chunk => {
      resetIdleTimer()
      const piece = String(chunk)
      if (stderr.length < 1024 * 1024) stderr += piece
      if (opts.onStderrLine) {
        stderrLineBuf += piece
        let idx = stderrLineBuf.indexOf('\n')
        while (idx !== -1) {
          const line = stderrLineBuf.slice(0, idx).trim()
          stderrLineBuf = stderrLineBuf.slice(idx + 1)
          idx = stderrLineBuf.indexOf('\n')
          if (line) {
            try { opts.onStderrLine(line) } catch { /* ignore */ }
          }
        }
      }
    })
    child.on('error', err => {
      stderr += err.message
      finish(127)
    })
    child.on('close', code => {
      finish(timedOut ? 124 : cancelled ? 130 : (code ?? 1))
    })
  })
}

/** 生成外部代理单个工具调用的可读摘要与潜在编辑文件路径（兼容 Claude / OpenCode / AGY 工具参数命名）。 */
export function summarizeAgentTool(name: string, inp: Record<string, unknown>): { summary: string; filePath?: string } {
  const filePath = typeof inp.file_path === 'string'
    ? inp.file_path
    : typeof inp.path === 'string'
      ? inp.path
      : typeof inp.Path === 'string'
        ? inp.Path
        : typeof inp.target_file === 'string'
          ? inp.target_file
          : typeof inp.TargetFile === 'string'
            ? inp.TargetFile
            : typeof inp.AbsolutePath === 'string'
              ? inp.AbsolutePath
              : undefined
  if (/^(?:Grep|Glob|grep_search|find_by_name)$/i.test(name)) {
    const pat = typeof inp.pattern === 'string' ? inp.pattern : typeof inp.Query === 'string' ? inp.Query : ''
    const where = typeof inp.path === 'string' ? ` · ${inp.path}` : typeof inp.SearchPath === 'string' ? ` · ${inp.SearchPath}` : ''
    return { summary: `${pat}${where}`.trim() || JSON.stringify(inp).slice(0, 180) }
  }
  if (/^(?:WebSearch|search_web)$/i.test(name)) {
    return { summary: typeof inp.query === 'string' && inp.query ? inp.query : JSON.stringify(inp).slice(0, 180) }
  }
  if (/^(?:WebFetch|read_url_content)$/i.test(name)) {
    const u = typeof inp.url === 'string' ? inp.url : typeof inp.Url === 'string' ? inp.Url : ''
    return { summary: u || JSON.stringify(inp).slice(0, 180) }
  }
  if (/^(?:Agent|Task|subagent)$/i.test(name)) {
    const who = typeof inp.subagent_type === 'string' && inp.subagent_type ? `[${inp.subagent_type}] ` : ''
    const desc = typeof inp.description === 'string'
      ? inp.description
      : typeof inp.prompt === 'string'
        ? inp.prompt
        : ''
    return { summary: `${who}${desc}`.trim().slice(0, 180) || name }
  }
  const cmdStr = typeof inp.command === 'string'
    ? inp.command
    : typeof inp.CommandLine === 'string'
      ? inp.CommandLine
      : undefined
  const summary = cmdStr
    ?? filePath
    ?? (typeof inp.pattern === 'string' ? inp.pattern : undefined)
    ?? (typeof inp.query === 'string' ? inp.query : undefined)
    ?? (typeof inp.url === 'string' ? inp.url : undefined)
    ?? JSON.stringify(inp).slice(0, 180)
  return { summary, ...(filePath ? { filePath } : {}) }
}

export interface ClaudeCliCompatOptions {
  /** 是否省略 `--effort`。 */
  omitEffort?: boolean
  /** 是否省略 `--forward-subagent-text`。 */
  omitForwardSubagent?: boolean
  /** 是否省略 `--include-partial-messages`。 */
  omitPartialMessages?: boolean
  /** 是否省略 `--permission-prompts none`。 */
  omitPermissionPrompts?: boolean
  /** 若旧版 CLI 不支持 `--mcp-config`，降级重试时省略。 */
  omitMcpConfig?: boolean
  /** 若 `bypassPermissions` 不被旧版 `--permission-mode` 支持，仅传 `--dangerously-skip-permissions`。 */
  bypassFlagOnly?: boolean
  /** 若旧版 Claude CLI 不支持 `--permission-mode manual`，自动降级为 `default`。 */
  manualFallbackDefault?: boolean
  /** 超长提示词改走 stdin 时不写入位置参数。 */
  useStdin?: boolean
}

/** 构造 Claude Code CLI 非交互实时流式参数（支持完整权限档位、防 `-` 前缀误解析与旧版参数兼容）。 */
export function buildClaudeCliArgs(
  input: RunnerExecutionInput,
  prompt: string,
  compat: ClaudeCliCompatOptions = {},
): string[] {
  const effort = compat.omitEffort ? undefined : mapClaudeEffort(input.thinkingLevel)
  const perm: RunnerPermissionMode = input.permissionMode ?? 'acceptEdits'
  const permArgs: string[] = perm === 'bypassPermissions'
    ? (compat.bypassFlagOnly
        ? ['--dangerously-skip-permissions']
        : ['--dangerously-skip-permissions', '--permission-mode', 'bypassPermissions'])
    : perm === 'manual'
      ? [
          '--permission-mode',
          compat.manualFallbackDefault ? 'default' : 'manual',
          ...(compat.omitPermissionPrompts ? [] : ['--permission-prompts', 'none']),
        ]
      : ['--permission-mode', perm]

  const args: string[] = [
    '-p',
    '--output-format', 'stream-json',
    '--verbose',
    ...(compat.omitPartialMessages ? [] : ['--include-partial-messages']),
    ...(compat.omitForwardSubagent ? [] : ['--forward-subagent-text']),
    ...permArgs,
    ...(input.resumeSessionId ? ['--resume', input.resumeSessionId] : []),
    ...(input.forkSession && input.resumeSessionId ? ['--fork-session'] : []),
    ...(input.model ? ['--model', input.model] : []),
    ...(effort ? ['--effort', effort] : []),
    ...(!compat.omitMcpConfig && input.mcpConfigPath ? ['--mcp-config', input.mcpConfigPath] : []),
    ...(input.appendSystemPrompt ? ['--append-system-prompt', input.appendSystemPrompt] : []),
    ...(typeof input.maxBudgetUsd === 'number' && input.maxBudgetUsd > 0 ? ['--max-budget-usd', String(input.maxBudgetUsd)] : []),
    ...(input.addDirs && input.addDirs.length > 0 ? ['--add-dir', ...input.addDirs] : []),
  ]
  if (!compat.useStdin && prompt) {
    args.push('--', prompt)
  }
  return args
}

/** Claude Code CLI 执行器适配器（支持 `stream-json` 实时思考/工具/费用/会话持久化、`--resume` 续接与全权限选择）。 */
export class ClaudeCodeRunner implements RunnerAdapter {
  readonly id = 'claude-code'
  readonly name = 'Claude Code CLI'
  readonly kind = 'agent' as const
  private readonly cmd: string
  private readonly extraArgs: string[]

  constructor(opts: CliRunnerOptions = {}) {
    this.cmd = opts.command ?? 'claude'
    this.extraArgs = opts.extraArgs ?? []
  }

  available(): boolean {
    return this.cmd.includes('/') || this.cmd.includes('\\') || commandExists(this.cmd)
  }

  detail(): string {
    return this.available() ? `已检测到 ${this.cmd} CLI（支持 stream-json / resume / fork / 全权限模式）` : `未在 PATH 中检测到 ${this.cmd}`
  }

  capabilities() {
    const recommendedModels: RunnerModelOption[] = [
      { id: 'sonnet', label: 'Sonnet（默认均衡）', alias: 'sonnet', description: '日常开发与代码修改首选', supportsThinking: true, defaultThinking: 'medium' },
      { id: 'opus', label: 'Opus（深度推理）', alias: 'opus', description: '复杂架构设计与疑难排障', supportsThinking: true, defaultThinking: 'high' },
      { id: 'haiku', label: 'Haiku（极速轻量）', alias: 'haiku', description: '快速检索与简单修改', supportsThinking: false },
      { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6', supportsThinking: true, defaultThinking: 'medium' },
      { id: 'claude-opus-4-6', label: 'Claude Opus 4.6', supportsThinking: true, defaultThinking: 'high' },
    ]
    return {
      description: 'Anthropic Claude Code 宿主机 CLI 执行器（支持 stream-json 实时流、--effort 思考调节与全权限选择）',
      supportsThinking: true,
      thinkingLevels: ['off', 'low', 'medium', 'high', 'xhigh', 'max'] as ThinkingLevel[],
      supportsCustomDir: true,
      supportedPermissionModes: ['plan', 'manual', 'acceptEdits', 'auto', 'dontAsk', 'bypassPermissions'] as RunnerPermissionMode[],
      defaultPermissionMode: 'acceptEdits' as RunnerPermissionMode,
      compat: AI_TOOL_COMPAT_PROFILES['claude-code'],
      recommendedModels,
    }
  }

  private detectInitialCompat(): ClaudeCliCompatOptions {
    if (this.extraArgs.length > 0) return {}
    const flags = probeCliHelpFlags(this.cmd, [], buildSafeCliEnv())
    if (!flags) return {}
    return {
      omitEffort: !flags.has('--effort'),
      omitForwardSubagent: !flags.has('--forward-subagent-text'),
      omitPartialMessages: !flags.has('--include-partial-messages'),
      omitPermissionPrompts: !flags.has('--permission-prompts'),
      omitMcpConfig: !flags.has('--mcp-config'),
    }
  }

  async runOnce(input: RunnerExecutionInput): Promise<RunnerExecutionResult> {
    const baseCompat = this.detectInitialCompat()
    const first = await this.runAttempt(input, baseCompat)
    if (
      this.extraArgs.length > 0
      || first.ok
      || first.cancelled
      || first.timedOut
      || !isUnknownCliFlagError(first.stderr, first.stdout)
    ) {
      return first
    }

    // 渐进式兼容降级：先去掉可选思考与流式扩展参数，若仍报权限或 mcp 参数不识别再降级重试
    const fallbackCompat: ClaudeCliCompatOptions = {
      ...baseCompat,
      omitEffort: true,
      omitForwardSubagent: true,
      omitPartialMessages: true,
      omitPermissionPrompts: true,
      ...(first.stderr.toLowerCase().includes('mcp') || first.stdout.toLowerCase().includes('mcp')
        ? { omitMcpConfig: true }
        : {}),
      ...(input.permissionMode === 'bypassPermissions' ? { bypassFlagOnly: true } : {}),
      ...(input.permissionMode === 'manual' ? { manualFallbackDefault: true } : {}),
    }
    input.onEvent?.({
      runnerId: this.id,
      type: 'stderr_line',
      text: `[兼容降级] 当前 ${this.cmd} 版本不识别部分可选扩展参数，已自动按兼容参数集重试一次。`,
    })
    return this.runAttempt({ ...input, thinkingLevel: undefined }, fallbackCompat)
  }

  private runAttempt(input: RunnerExecutionInput, compat: ClaudeCliCompatOptions): Promise<RunnerExecutionResult> {
    const prompt = (input.prompt ?? '').trim()
    const useStdin = this.extraArgs.length === 0 && prompt.length > LARGE_PROMPT_STDIN_THRESHOLD
    const args: string[] = this.extraArgs.length > 0
      ? [...this.extraArgs, prompt]
      : buildClaudeCliArgs(input, prompt, { ...compat, useStdin })

    let sessionId: string | undefined = input.resumeSessionId
    let model: string | undefined = input.model
    let resultText = ''
    let resultIsError = false
    let resultCost: number | undefined
    let usage: { inputTokens: number; cachedTokens: number; outputTokens: number } | undefined
    const plainLines: string[] = []
    const toolNames = new Map<string, string>()
    const toolFiles = new Map<string, string>()
    const emit = (ev: RunnerStreamEventInput): void => {
      input.onEvent?.({ runnerId: this.id, ...ev } as RunnerStreamEvent)
    }
    const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0)

    return spawnCliProcess({
      runnerId: this.id,
      command: this.cmd,
      args,
      input,
      ...(useStdin ? { stdin: prompt } : {}),
      onStderrLine: line => emit({ type: 'stderr_line', text: line }),
      onStdoutLine: line => {
        let obj: Record<string, unknown>
        try {
          obj = JSON.parse(line) as Record<string, unknown>
        } catch {
          plainLines.push(line)
          return
        }
        const type = typeof obj.type === 'string' ? obj.type : ''
        if (typeof obj.session_id === 'string' && obj.session_id && obj.session_id !== sessionId) {
          sessionId = obj.session_id
          emit({ type: 'session', sessionId, ...(model ? { model } : {}) })
        }
        if (type === 'system' && typeof obj.model === 'string' && obj.model) {
          model = obj.model
          if (sessionId) emit({ type: 'session', sessionId, model })
        }
        if (type === 'stream_event' && obj.event && typeof obj.event === 'object') {
          const inner = obj.event as Record<string, unknown>
          if (inner.type === 'content_block_delta' && inner.delta && typeof inner.delta === 'object') {
            const d = inner.delta as Record<string, unknown>
            if (d.type === 'thinking_delta' && typeof d.thinking === 'string' && d.thinking) {
              emit({ type: 'thought_delta', text: d.thinking, ...(model ? { model } : {}) })
            } else if (d.type === 'text_delta' && typeof d.text === 'string' && d.text) {
              emit({ type: 'text_delta', text: d.text, ...(model ? { model } : {}) })
            }
          }
          return
        }
        if (type === 'assistant' && obj.message && typeof obj.message === 'object') {
          const msg = obj.message as Record<string, unknown>
          if (typeof msg.model === 'string' && msg.model) model = msg.model
          const blocks = Array.isArray(msg.content) ? msg.content as Record<string, unknown>[] : []
          for (const b of blocks) {
            if (!b || typeof b !== 'object') continue
            if (b.type === 'thinking' && typeof b.thinking === 'string' && b.thinking.trim()) {
              emit({ type: 'thought', text: b.thinking, ...(model ? { model } : {}) })
            } else if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
              resultText = b.text
              emit({ type: 'message', text: b.text, ...(model ? { model } : {}) })
            } else if (b.type === 'tool_use' && typeof b.name === 'string') {
              const callId = typeof b.id === 'string' ? b.id : ''
              const inp = b.input && typeof b.input === 'object' ? b.input as Record<string, unknown> : {}
              const { summary, filePath } = summarizeAgentTool(b.name, inp)
              if (callId) {
                toolNames.set(callId, b.name)
                if (filePath) toolFiles.set(callId, filePath)
              }
              emit({ type: 'tool_start', callId, tool: b.name, summary, ...(model ? { model } : {}) })
            }
          }
          return
        }
        if (type === 'user' && obj.message && typeof obj.message === 'object') {
          const msg = obj.message as Record<string, unknown>
          const blocks = Array.isArray(msg.content) ? msg.content as Record<string, unknown>[] : []
          for (const b of blocks) {
            if (!b || typeof b !== 'object' || b.type !== 'tool_result') continue
            const callId = typeof b.tool_use_id === 'string' ? b.tool_use_id : ''
            const failed = b.is_error === true
            const raw = b.content
            const text = typeof raw === 'string'
              ? raw
              : Array.isArray(raw)
                ? raw.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object' && x.type === 'text' && typeof x.text === 'string')).map(x => String(x.text)).join('\n')
                : ''
            const resolvedTool = (callId ? toolNames.get(callId) : undefined) ?? 'tool'
            emit({ type: 'tool_end', callId, tool: resolvedTool, text, failed })
            if (!failed && /^(?:Edit|MultiEdit|Write)$/i.test(resolvedTool)) {
              const modifiedFile = callId ? toolFiles.get(callId) : undefined
              if (modifiedFile) {
                emit({ type: 'diff', files: [modifiedFile], summary: `修改文件：${modifiedFile}` })
              }
            }
          }
          return
        }
        if (type === 'result') {
          if (typeof obj.result === 'string' && obj.result.trim()) resultText = obj.result
          if (obj.is_error === true) {
            resultIsError = true
            if (typeof obj.result === 'string' && obj.result.trim()) {
              emit({ type: 'stderr_line', text: obj.result.trim() })
            }
          }
          if (typeof obj.total_cost_usd === 'number' && Number.isFinite(obj.total_cost_usd)) resultCost = obj.total_cost_usd
          if (obj.usage && typeof obj.usage === 'object') {
            const u = obj.usage as Record<string, unknown>
            const cached = num(u.cache_read_input_tokens)
            const inputTokens = num(u.input_tokens) + num(u.cache_creation_input_tokens)
            const outputTokens = num(u.output_tokens)
            usage = { inputTokens, cachedTokens: cached, outputTokens }
            emit({ type: 'usage', usage: { ...usage, ...(resultCost !== undefined ? { costUsd: resultCost } : {}) }, ...(model ? { model } : {}) })
          }
        }
      },
      finalize: ({ stdout }) => {
        const fallbackStdout = resultText || (plainLines.length > 0 ? plainLines.join('\n') : stdout)
        return {
          ...(resultIsError ? { ok: false } : {}),
          ...(fallbackStdout ? { stdout: fallbackStdout } : {}),
          ...(resultCost !== undefined ? { costUsd: resultCost } : {}),
          ...(sessionId ? { sessionId } : {}),
          ...(model ? { model } : {}),
          ...(usage ? { usage } : {}),
        }
      },
    })
  }
}

export interface OpenCodeCliCompatOptions {
  omitThinking?: boolean
  omitVariant?: boolean
  omitAuto?: boolean
}

/** 构造 OpenCode CLI 非交互 JSONL 流式参数（兼容 `opencode run --format json --thinking` 与全权限模式）。 */
export function buildOpenCodeCliArgs(
  input: RunnerExecutionInput,
  prompt: string,
  compat: OpenCodeCliCompatOptions = {},
): string[] {
  const autoApprove = !compat.omitAuto && input.permissionMode !== 'plan' && input.permissionMode !== 'manual'
  const skipThinking = compat.omitThinking || input.thinkingLevel === 'off'
  const variant = !compat.omitVariant && input.thinkingLevel && input.thinkingLevel !== 'off' ? input.thinkingLevel : undefined
  const args: string[] = [
    'run',
    '--format', 'json',
    ...(skipThinking ? [] : ['--thinking']),
    ...(variant ? ['--variant', variant] : []),
    ...(input.resumeSessionId ? ['-s', input.resumeSessionId] : []),
    ...(input.forkSession && input.resumeSessionId ? ['--fork'] : []),
    ...(input.model ? ['-m', input.model] : []),
    ...(autoApprove ? ['--auto'] : []),
  ]
  if (prompt) {
    if (prompt.startsWith('-')) args.push('--', prompt)
    else args.push(prompt)
  }
  return args
}

/** 构造 OpenCode 权限控制环境变量（最高级 `bypassPermissions` 下放开全部工具权限，`plan` 模式显式只读）。 */
export function buildOpenCodePermissionEnv(permissionMode?: RunnerPermissionMode): Record<string, string> | undefined {
  if (permissionMode === 'bypassPermissions') {
    return { OPENCODE_PERMISSION: '{"*":"allow"}' }
  }
  if (permissionMode === 'plan') {
    return { OPENCODE_PERMISSION: '{"edit":"deny","write":"deny","bash":"deny"}' }
  }
  return undefined
}

/** 安全剥离 JSONC 行注释（`//`）、块注释（`/* ... * /`）以及对象/数组尾逗号，跳过字符串字面量以免损坏 URL。 */
export function stripJsoncComments(raw: string): string {
  let noComments = ''
  let inString = false
  let escaped = false
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!
    const next = raw[i + 1]
    if (inString) {
      noComments += ch
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      noComments += ch
      continue
    }
    if (ch === '/' && next === '/') {
      i += 2
      while (i < raw.length && raw[i] !== '\n') i += 1
      if (i < raw.length) noComments += raw[i]
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) i += 1
      i += 1
      continue
    }
    noComments += ch
  }

  let out = ''
  inString = false
  escaped = false
  for (let i = 0; i < noComments.length; i += 1) {
    const ch = noComments[i]!
    if (inString) {
      out += ch
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      out += ch
      continue
    }
    if (ch === ',') {
      let j = i + 1
      while (j < noComments.length && /\s/.test(noComments[j]!)) j += 1
      if (noComments[j] === '}' || noComments[j] === ']') continue
    }
    out += ch
  }
  return out
}

export interface DiscoverOpenCodeModelsOptions {
  command?: string
  homeDir?: string
  configDir?: string
  dataDir?: string
  runCliProbe?: boolean
  ttlMs?: number
  probeRunner?: (cmd: string) => string | undefined
}

interface OpenCodeModelsCacheEntry {
  sig: string
  at: number
  models: RunnerModelOption[]
}

const openCodeModelsCache = new Map<string, OpenCodeModelsCacheEntry>()
const OPENCODE_MODEL_ID_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._:/-]+$/
const isFreeOpenCodeModel = (id: string): boolean => /(?:^|[-_/:])free$/i.test(id)

export function clearOpenCodeModelsCache(): void {
  openCodeModelsCache.clear()
}

function fileStatSignature(filePath: string): string {
  try {
    const st = statSync(filePath)
    return `${st.mtimeMs}:${st.size}`
  } catch {
    return 'none'
  }
}

function defaultOpenCodeProbe(cmd: string): string | undefined {
  try {
    const res = spawnSync(cmd, ['models'], {
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
      env: buildSafeCliEnv(),
    })
    if (res.status === 0 && typeof res.stdout === 'string' && res.stdout.trim()) {
      return res.stdout
    }
  } catch {
    // ignore missing or timing-out CLI binary
  }
  return undefined
}

/**
 * 动态发现本机 OpenCode 可用模型（合并 `~/.config/opencode/opencode.jsonc` / `opencode.json` 与 `opencode models` 输出）：
 * 默认模型置顶 -> small_model -> 本机所有免费模型（*-free） -> 配置文件自定义 provider 模型 -> 其他已认证 CLI 模型。
 */
export function discoverOpenCodeModels(opts: DiscoverOpenCodeModelsOptions = {}): RunnerModelOption[] {
  const cmd = opts.command ?? 'opencode'
  const home = opts.homeDir ?? process.env.HOME ?? process.env.USERPROFILE ?? homedir()
  const configDir = opts.configDir
    ?? process.env.OPENCODE_CONFIG_DIR
    ?? join(process.env.XDG_CONFIG_HOME || join(home, '.config'), 'opencode')
  const dataDir = opts.dataDir
    ?? join(process.env.XDG_DATA_HOME || join(home, '.local', 'share'), 'opencode')

  const jsoncPath = join(configDir, 'opencode.jsonc')
  const jsonPath = join(configDir, 'opencode.json')
  const authPath = join(dataDir, 'auth.json')
  const sig = `${fileStatSignature(jsoncPath)}|${fileStatSignature(jsonPath)}|${fileStatSignature(authPath)}`
  const ttlMs = opts.ttlMs ?? 60_000
  const cacheKey = `${cmd}::${configDir}::${dataDir}`
  const now = Date.now()
  if (!opts.probeRunner) {
    const hit = openCodeModelsCache.get(cacheKey)
    if (hit && hit.sig === sig && now - hit.at < ttlMs) {
      return hit.models
    }
  }

  let defaultModelId = ''
  let smallModelId = ''
  const customModels = new Map<string, { id: string; providerId: string; name?: string; supportsThinking: boolean }>()

  for (const cfgFile of [jsoncPath, jsonPath]) {
    if (!existsSync(cfgFile)) continue
    try {
      const raw = readFileSync(cfgFile, 'utf8')
      const parsed = JSON.parse(stripJsoncComments(raw)) as Record<string, unknown>
      if (!defaultModelId && typeof parsed.model === 'string' && OPENCODE_MODEL_ID_RE.test(parsed.model.trim())) {
        defaultModelId = parsed.model.trim()
      }
      if (!smallModelId && typeof parsed.small_model === 'string' && OPENCODE_MODEL_ID_RE.test(parsed.small_model.trim())) {
        smallModelId = parsed.small_model.trim()
      }
      if (parsed.provider && typeof parsed.provider === 'object' && !Array.isArray(parsed.provider)) {
        for (const [providerId, rawProv] of Object.entries(parsed.provider as Record<string, unknown>)) {
          if (!rawProv || typeof rawProv !== 'object' || Array.isArray(rawProv)) continue
          const modelsObj = (rawProv as Record<string, unknown>).models
          if (!modelsObj || typeof modelsObj !== 'object' || Array.isArray(modelsObj)) continue
          for (const [modelKey, rawModel] of Object.entries(modelsObj as Record<string, unknown>)) {
            const fullId = modelKey.includes('/') ? modelKey.trim() : `${providerId.trim()}/${modelKey.trim()}`
            if (!OPENCODE_MODEL_ID_RE.test(fullId)) continue
            const modelCfg = rawModel && typeof rawModel === 'object' && !Array.isArray(rawModel)
              ? rawModel as Record<string, unknown>
              : {}
            const name = typeof modelCfg.name === 'string' && modelCfg.name.trim() ? modelCfg.name.trim() : undefined
            const supportsThinking = modelCfg.reasoning === false
              ? Boolean(modelCfg.variants && typeof modelCfg.variants === 'object' && Object.keys(modelCfg.variants as object).length > 0)
              : true
            if (!customModels.has(fullId)) {
              customModels.set(fullId, { id: fullId, providerId: providerId.trim(), ...(name ? { name } : {}), supportsThinking })
            }
          }
        }
      }
    } catch {
      // ignore invalid config JSON
    }
  }

  const cliModels: string[] = []
  const shouldProbe = opts.probeRunner !== undefined
    || (opts.runCliProbe !== false && process.env.SA_SKIP_OPENCODE_MODEL_PROBE !== '1')
  if (shouldProbe) {
    const stdout = opts.probeRunner ? opts.probeRunner(cmd) : defaultOpenCodeProbe(cmd)
    if (stdout) {
      for (const line of stdout.split(/\r?\n/)) {
        const candidate = line.trim()
        if (OPENCODE_MODEL_ID_RE.test(candidate) && !cliModels.includes(candidate)) {
          cliModels.push(candidate)
        }
      }
    }
  }

  const seen = new Set<string>()
  const out: RunnerModelOption[] = []
  const shortNameOf = (id: string): string => {
    const slash = id.indexOf('/')
    return slash >= 0 ? id.slice(slash + 1) : id
  }
  const providerOf = (id: string): string => {
    const slash = id.indexOf('/')
    return slash > 0 ? id.slice(0, slash) : 'opencode'
  }
  const pushOption = (opt: RunnerModelOption) => {
    if (!opt.id || seen.has(opt.id)) return
    seen.add(opt.id)
    out.push(opt)
  }

  if (defaultModelId) {
    const free = isFreeOpenCodeModel(defaultModelId)
    const customMeta = customModels.get(defaultModelId)
    pushOption({
      id: defaultModelId,
      label: `${shortNameOf(defaultModelId)}（OpenCode 默认${free ? ' · 免费' : ''}）`,
      description: free ? 'opencode.jsonc 默认模型（OpenCode 本机免费额度）' : 'opencode.jsonc 配置的默认模型',
      supportsThinking: customMeta?.supportsThinking ?? true,
    })
  }

  if (smallModelId && !seen.has(smallModelId)) {
    const free = isFreeOpenCodeModel(smallModelId)
    const customMeta = customModels.get(smallModelId)
    pushOption({
      id: smallModelId,
      label: `${shortNameOf(smallModelId)}（OpenCode 轻量${free ? ' · 免费' : ''}）`,
      description: free ? 'opencode.jsonc small_model（免费轻量模型）' : 'opencode.jsonc small_model',
      supportsThinking: customMeta?.supportsThinking ?? true,
    })
  }

  const allKnownIds = [...new Set([...cliModels, ...customModels.keys()])]
  const freeModels = allKnownIds
    .filter(id => !seen.has(id) && isFreeOpenCodeModel(id))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  for (const id of freeModels) {
    const prov = providerOf(id)
    const customMeta = customModels.get(id)
    pushOption({
      id,
      label: `${shortNameOf(id)}（${prov === 'opencode' ? 'OpenCode 免费' : `${prov} · 免费`}）`,
      description: 'OpenCode 本机可用免费模型',
      supportsThinking: customMeta?.supportsThinking ?? true,
    })
  }

  for (const meta of customModels.values()) {
    if (seen.has(meta.id)) continue
    pushOption({
      id: meta.id,
      label: `${meta.name || shortNameOf(meta.id)}（opencode.jsonc · ${meta.providerId}）`,
      description: `来自本机 OpenCode 配置 (${meta.providerId})`,
      supportsThinking: meta.supportsThinking,
    })
  }

  for (const id of cliModels) {
    if (seen.has(id)) continue
    const prov = providerOf(id)
    pushOption({
      id,
      label: `${shortNameOf(id)}（${prov}）`,
      description: `OpenCode 本机可用模型 (${prov})`,
      supportsThinking: true,
    })
  }

  if (!opts.probeRunner) {
    openCodeModelsCache.set(cacheKey, { sig, at: now, models: out })
  }
  return out
}

/** OpenCode CLI 执行器适配器（`opencode run --format json --thinking` 实时 JSONL 事件解析与全权限兼容）。 */
export interface OpenCodeRunnerOptions extends CliRunnerOptions {
  discoverModels?: () => RunnerModelOption[]
}

export class OpenCodeRunner implements RunnerAdapter {
  readonly id = 'opencode'
  readonly name = 'OpenCode CLI'
  readonly kind = 'agent' as const
  private readonly cmd: string
  private readonly extraArgs: string[]
  private readonly customDiscoverModels?: () => RunnerModelOption[]

  constructor(opts: OpenCodeRunnerOptions = {}) {
    this.cmd = opts.command ?? 'opencode'
    this.extraArgs = opts.extraArgs ?? []
    this.customDiscoverModels = opts.discoverModels
  }

  available(): boolean {
    return this.cmd.includes('/') || this.cmd.includes('\\') || commandExists(this.cmd)
  }

  detail(): string {
    return this.available() ? `已检测到 ${this.cmd} CLI（支持 run --format json / 全权限模式）` : `未在 PATH 中检测到 ${this.cmd}`
  }

  capabilities() {
    const recommendedModels = this.customDiscoverModels
      ? this.customDiscoverModels()
      : (this.extraArgs.length === 0
          ? discoverOpenCodeModels({ command: this.cmd, runCliProbe: this.available() })
          : [])
    return {
      description: 'OpenCode 多模型宿主机 CLI 执行器（支持网关与本机已配置模型、思考调节与全权限选择）',
      supportsThinking: true,
      thinkingLevels: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as ThinkingLevel[],
      supportsCustomDir: true,
      supportedPermissionModes: ['plan', 'manual', 'acceptEdits', 'auto', 'dontAsk', 'bypassPermissions'] as RunnerPermissionMode[],
      defaultPermissionMode: 'acceptEdits' as RunnerPermissionMode,
      compat: AI_TOOL_COMPAT_PROFILES.opencode,
      recommendedModels,
    }
  }

  private detectInitialCompat(): OpenCodeCliCompatOptions {
    if (this.extraArgs.length > 0) return {}
    const flags = probeCliHelpFlags(this.cmd, ['run'], buildSafeCliEnv())
    if (!flags) return {}
    return {
      omitThinking: !flags.has('--thinking'),
      omitVariant: !flags.has('--variant'),
      omitAuto: !flags.has('--auto'),
    }
  }

  async runOnce(input: RunnerExecutionInput): Promise<RunnerExecutionResult> {
    const baseCompat = this.detectInitialCompat()
    const first = await this.runAttempt(input, baseCompat)
    if (
      this.extraArgs.length > 0
      || first.ok
      || first.cancelled
      || first.timedOut
      || !isUnknownCliFlagError(first.stderr, first.stdout)
    ) {
      return first
    }

    const fallbackCompat: OpenCodeCliCompatOptions = {
      omitThinking: true,
      omitVariant: true,
      omitAuto: true,
    }
    input.onEvent?.({
      runnerId: this.id,
      type: 'stderr_line',
      text: `[兼容降级] 当前 ${this.cmd} 版本不支持 --variant/--thinking/--auto 中部分参数，已自动按基础兼容参数重试一次。`,
    })
    return this.runAttempt({ ...input, thinkingLevel: 'off' }, fallbackCompat)
  }

  private runAttempt(input: RunnerExecutionInput, compat: OpenCodeCliCompatOptions): Promise<RunnerExecutionResult> {
    const prompt = (input.prompt ?? '').trim()
    const args = this.extraArgs.length > 0
      ? [...this.extraArgs, prompt]
      : buildOpenCodeCliArgs(input, prompt, compat)
    const permEnv = buildOpenCodePermissionEnv(input.permissionMode)

    let sessionId: string | undefined = input.resumeSessionId
    let model: string | undefined = input.model
    let resultText = ''
    let resultIsError = false
    let costUsd: number | undefined
    let usage: { inputTokens: number; cachedTokens: number; outputTokens: number } | undefined
    const plainLines: string[] = []
    const startedTools = new Set<string>()
    const finishedTools = new Set<string>()
    const emit = (ev: RunnerStreamEventInput): void => {
      input.onEvent?.({ runnerId: this.id, ...ev } as RunnerStreamEvent)
    }
    const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0)

    return spawnCliProcess({
      runnerId: this.id,
      command: this.cmd,
      args,
      input,
      ...(permEnv ? { extraEnv: permEnv } : {}),
      onStderrLine: line => emit({ type: 'stderr_line', text: line }),
      onStdoutLine: line => {
        let obj: Record<string, unknown>
        try {
          obj = JSON.parse(line) as Record<string, unknown>
        } catch {
          plainLines.push(line)
          return
        }
        const part = obj.part && typeof obj.part === 'object' ? obj.part as Record<string, unknown> : undefined
        const evType = typeof obj.type === 'string' ? obj.type : ''
        const partType = typeof part?.type === 'string' ? part.type : ''

        if (evType === 'error') {
          resultIsError = true
          const errObj = obj.error && typeof obj.error === 'object' ? obj.error as Record<string, unknown> : undefined
          const errMsg = typeof errObj?.message === 'string'
            ? errObj.message
            : typeof obj.message === 'string'
              ? obj.message
              : JSON.stringify(obj.error ?? obj).slice(0, 300)
          emit({ type: 'stderr_line', text: `[opencode error] ${errMsg}` })
          return
        }

        const nextSid = typeof obj.sessionID === 'string'
          ? obj.sessionID
          : typeof obj.session_id === 'string'
            ? obj.session_id
            : typeof part?.sessionID === 'string'
              ? part.sessionID
              : ''
        if (nextSid && nextSid !== sessionId) {
          sessionId = nextSid
          emit({ type: 'session', sessionId, ...(model ? { model } : {}) })
        }

        const nextModel = typeof obj.model === 'string'
          ? obj.model
          : typeof part?.model === 'string'
            ? part.model
            : typeof part?.modelID === 'string'
              ? (typeof part?.providerID === 'string' ? `${part.providerID}/${part.modelID}` : part.modelID)
              : ''
        if (nextModel && nextModel !== model) {
          model = nextModel
        }

        const kind = partType || evType
        if (kind === 'reasoning' || kind === 'thinking') {
          const delta = typeof obj.delta === 'string' ? obj.delta : typeof part?.delta === 'string' ? part.delta : ''
          const full = typeof part?.text === 'string' ? part.text : typeof obj.text === 'string' ? obj.text : ''
          if (delta) emit({ type: 'thought_delta', text: delta, ...(model ? { model } : {}) })
          if (full.trim()) emit({ type: 'thought', text: full, ...(model ? { model } : {}) })
          return
        }

        if (kind === 'text') {
          const delta = typeof obj.delta === 'string' ? obj.delta : typeof part?.delta === 'string' ? part.delta : ''
          const full = typeof part?.text === 'string' ? part.text : typeof obj.text === 'string' ? obj.text : ''
          if (delta) {
            resultText += delta
            emit({ type: 'text_delta', text: delta, ...(model ? { model } : {}) })
          }
          if (full.trim()) {
            resultText = full
            emit({ type: 'message', text: full, ...(model ? { model } : {}) })
          }
          return
        }

        if (evType === 'tool_use' || kind === 'tool') {
          const toolName = typeof part?.tool === 'string'
            ? part.tool
            : typeof obj.tool === 'string'
              ? obj.tool
              : 'tool'
          const callId = typeof part?.callID === 'string'
            ? part.callID
            : typeof part?.id === 'string'
              ? part.id
              : typeof obj.callID === 'string'
                ? obj.callID
                : `${toolName}_${startedTools.size}`
          const st = part?.state && typeof part.state === 'object' ? part.state as Record<string, unknown> : {}
          const status = typeof st.status === 'string' ? st.status : typeof obj.status === 'string' ? obj.status : 'completed'
          const toolInput = st.input && typeof st.input === 'object'
            ? st.input as Record<string, unknown>
            : part?.input && typeof part.input === 'object'
              ? part.input as Record<string, unknown>
              : {}
          const { summary, filePath } = summarizeAgentTool(toolName, toolInput)
          if (!startedTools.has(callId)) {
            startedTools.add(callId)
            emit({ type: 'tool_start', callId, tool: toolName, summary, ...(model ? { model } : {}) })
          }
          if ((status === 'completed' || status === 'error' || status === 'failed') && !finishedTools.has(callId)) {
            finishedTools.add(callId)
            const failed = status === 'error' || status === 'failed'
            const outText = typeof st.output === 'string'
              ? st.output
              : typeof st.error === 'string'
                ? st.error
                : typeof part?.output === 'string'
                  ? part.output
                  : ''
            emit({ type: 'tool_end', callId, tool: toolName, text: outText, failed })
            if (!failed && /^(?:edit|multiedit|write)$/i.test(toolName) && filePath) {
              emit({ type: 'diff', files: [filePath], summary: `修改文件：${filePath}` })
            }
          }
          return
        }

        if (evType === 'step_finish' || typeof part?.cost === 'number' || typeof obj.total_cost_usd === 'number' || part?.tokens || obj.usage) {
          if (typeof obj.total_cost_usd === 'number' && Number.isFinite(obj.total_cost_usd)) {
            costUsd = obj.total_cost_usd
          } else if (typeof part?.cost === 'number' && Number.isFinite(part.cost)) {
            costUsd = (costUsd ?? 0) + part.cost
          }
          const tk = part?.tokens && typeof part.tokens === 'object'
            ? part.tokens as Record<string, unknown>
            : obj.usage && typeof obj.usage === 'object'
              ? obj.usage as Record<string, unknown>
              : undefined
          if (tk) {
            const cache = tk.cache && typeof tk.cache === 'object' ? tk.cache as Record<string, unknown> : undefined
            const cached = cache ? num(cache.read) : num(tk.cached_input_tokens ?? tk.cache_read_input_tokens)
            const inputTokens = num(tk.input ?? tk.input_tokens)
            const outputTokens = num(tk.output ?? tk.output_tokens) + num(tk.reasoning)
            usage = { inputTokens, cachedTokens: cached, outputTokens }
            emit({ type: 'usage', usage: { ...usage, ...(costUsd !== undefined ? { costUsd } : {}) }, ...(model ? { model } : {}) })
          }
        }
      },
      finalize: ({ stdout }) => {
        const fallbackStdout = resultText || (plainLines.length > 0 ? plainLines.join('\n') : stdout)
        return {
          ...(resultIsError && !resultText ? { ok: false } : {}),
          ...(fallbackStdout ? { stdout: fallbackStdout } : {}),
          ...(costUsd !== undefined ? { costUsd } : {}),
          ...(sessionId ? { sessionId } : {}),
          ...(model ? { model } : {}),
          ...(usage ? { usage } : {}),
        }
      },
    })
  }
}
