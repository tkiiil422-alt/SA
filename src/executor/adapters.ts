/**
 * 外部编码代理 CLI 适配器：Claude Code CLI (`claude-code`) 与 OpenCode (`opencode`)。
 *
 * 与 `RegisteredScriptRunner` 和 `PiExecutor` 共用同一套 `RunnerAdapter` 契约：
 * - 统一超时（`timeoutMs`）、取消（`AbortSignal`）、恢复标识（`recoveryId`）、费用解析（`costUsd`）与产物目录扫描；
 * - 支持通过构造参数注入自定义 `command` / `extraArgs` 以便在任何机器上进行可重复的契约测试。
 */
import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { RunnerModelOption, ThinkingLevel } from '../shared/api-types.ts'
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

const UNKNOWN_FLAG_RE = /unknown option|unrecognized arguments|unknown configuration|unexpected argument|unknown flag|unknown argument|invalid option/i

/** 判断外部 CLI 是否因版本过旧而不识别新增的思考参数。 */
export function isUnknownCliFlagError(stderr: string, stdout = ''): boolean {
  return UNKNOWN_FLAG_RE.test(stderr) || UNKNOWN_FLAG_RE.test(stdout)
}

/** 将统一思考等级映射为 Claude Code CLI `--effort` 参数值（`off` 返回 undefined 以省略参数）。 */
export function mapClaudeEffort(level?: ThinkingLevel): 'low' | 'medium' | 'high' | 'max' | undefined {
  if (!level || level === 'off') return undefined
  if (level === 'minimal' || level === 'low') return 'low'
  if (level === 'medium') return 'medium'
  if (level === 'high') return 'high'
  return 'max'
}

const SAFE_ENV_KEYS_UPPER = new Set([
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TERM', 'COLORTERM', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ',
  'TMPDIR', 'TEMP', 'TMP', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME',
  'SYSTEMROOT', 'COMSPEC', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'PATHEXT', 'WINDIR',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
  'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE',
])

/** 构造外部 CLI / MCP 子进程的最小安全环境变量（严格白名单，绝不裸透传宿主敏感凭据）。 */
export function buildSafeCliEnv(
  extraEnv?: Record<string, string>,
  baseEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, val] of Object.entries(baseEnv)) {
    if (typeof val !== 'string') continue
    if (SAFE_ENV_KEYS_UPPER.has(key.toUpperCase())) {
      out[key] = val
    }
  }
  if (process.platform !== 'win32' && out.HOME) {
    const shared = buildSharedHostDevEnv({
      homeDir: out.HOME,
      baseEnv,
      includeMirrors: false,
      includeGlobalInstallPrefixes: false,
      ensureDirs: false,
    })
    const curPath = out.PATH ?? '/usr/local/bin:/usr/bin:/bin'
    const merged: string[] = []
    for (const dir of [...shared.pathDirs, ...curPath.split(':')]) {
      if (dir && !merged.includes(dir)) merged.push(dir)
    }
    out.PATH = merged.join(':')
  }
  if (extraEnv) {
    for (const [key, val] of Object.entries(extraEnv)) {
      if (
        typeof val === 'string' &&
        !/^(?:SA_(?:ADMIN|MCP|CLI|COOKIE|SESSION|AUTH)|LD_PRELOAD|LD_LIBRARY_PATH|NODE_OPTIONS)/i.test(key)
      ) {
        out[key] = val
      }
    }
  }
  return out
}

function commandExists(cmd: string): boolean {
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
  /** 逐行解析 stdout（如 NDJSON/JSONL 流式事件）。 */
  onStdoutLine?: (line: string) => void
  /** 逐行捕获 stderr 输出。 */
  onStderrLine?: (line: string) => void
  /** 可选对最终产出提取结构化摘要、sessionId、model、usage 与费用覆盖。 */
  finalize?: (ctx: { stdout: string; stderr: string; exitCode: number }) => {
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
    let cancelled = false
    let settled = false

    const child = spawn(opts.command, opts.args, {
      cwd: opts.input.cwd,
      detached: process.platform !== 'win32',
      env: buildSafeCliEnv({
        ...(opts.input.proxyEnv ?? {}),
        ...(opts.input.env ?? {}),
        SA_ARTIFACTS_DIR: artifactsDir,
        ...(opts.input.recoveryId ? { SA_RECOVERY_ID: opts.input.recoveryId } : {}),
      }),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    const finish = (exitCode: number): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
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
        ok: exitCode === 0 && !timedOut && !cancelled,
        runnerId: opts.runnerId,
        exitCode,
        stdout: finalStdout,
        stderr,
        durationMs: Date.now() - started,
        costUsd: finalCost,
        artifacts: scanArtifacts(artifactsDir),
        ...(cancelled ? { cancelled: true } : {}),
        ...(timedOut ? { timedOut: true } : {}),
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

    const timeoutMs = Math.max(200, Math.min(3_600_000, opts.input.timeoutMs ?? 300_000))
    const timer = setTimeout(() => {
      timedOut = true
      killChild()
    }, timeoutMs)

    child.stdout?.on('data', chunk => {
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

/** 生成 Claude Code 单个工具调用的可读摘要与潜在编辑文件路径。 */
function summarizeClaudeTool(name: string, inp: Record<string, unknown>): { summary: string; filePath?: string } {
  const filePath = typeof inp.file_path === 'string'
    ? inp.file_path
    : typeof inp.path === 'string'
      ? inp.path
      : typeof inp.target_file === 'string'
        ? inp.target_file
        : undefined
  if (name === 'Grep' || name === 'Glob') {
    const pat = typeof inp.pattern === 'string' ? inp.pattern : ''
    const where = typeof inp.path === 'string' ? ` · ${inp.path}` : ''
    return { summary: `${pat}${where}`.trim() || JSON.stringify(inp).slice(0, 180) }
  }
  if (name === 'WebSearch') {
    return { summary: typeof inp.query === 'string' && inp.query ? inp.query : JSON.stringify(inp).slice(0, 180) }
  }
  if (name === 'WebFetch') {
    return { summary: typeof inp.url === 'string' && inp.url ? inp.url : JSON.stringify(inp).slice(0, 180) }
  }
  if (name === 'Agent' || name === 'Task') {
    const who = typeof inp.subagent_type === 'string' && inp.subagent_type ? `[${inp.subagent_type}] ` : ''
    const desc = typeof inp.description === 'string'
      ? inp.description
      : typeof inp.prompt === 'string'
        ? inp.prompt
        : ''
    return { summary: `${who}${desc}`.trim().slice(0, 180) || name }
  }
  const summary = typeof inp.command === 'string'
    ? inp.command
    : filePath
      ?? (typeof inp.pattern === 'string' ? inp.pattern : undefined)
      ?? (typeof inp.query === 'string' ? inp.query : undefined)
      ?? (typeof inp.url === 'string' ? inp.url : undefined)
      ?? JSON.stringify(inp).slice(0, 180)
  return { summary, ...(filePath ? { filePath } : {}) }
}

/** Claude Code CLI 执行器适配器（支持 `stream-json` 实时思考/工具/费用/会话持久化及 `--resume` 续接）。 */
/** 构造 Claude Code CLI 非交互实时流式参数。 */
export function buildClaudeCliArgs(input: RunnerExecutionInput, prompt: string): string[] {
  const effort = mapClaudeEffort(input.thinkingLevel)
  return [
    '-p',
    prompt,
    '--output-format', 'stream-json',
    '--verbose',
    '--include-partial-messages',
    '--forward-subagent-text',
    '--permission-mode', input.permissionMode ?? 'acceptEdits',
    ...(input.resumeSessionId ? ['--resume', input.resumeSessionId] : []),
    ...(input.forkSession ? ['--fork-session'] : []),
    ...(input.model ? ['--model', input.model] : []),
    ...(effort ? ['--effort', effort] : []),
    ...(input.mcpConfigPath ? ['--mcp-config', input.mcpConfigPath] : []),
    ...(input.appendSystemPrompt ? ['--append-system-prompt', input.appendSystemPrompt] : []),
    ...(typeof input.maxBudgetUsd === 'number' && input.maxBudgetUsd > 0 ? ['--max-budget-usd', String(input.maxBudgetUsd)] : []),
  ]
}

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
    return this.available() ? `已检测到 ${this.cmd} CLI` : `未在 PATH 中检测到 ${this.cmd}`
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
      description: 'Anthropic Claude Code 宿主机 CLI 执行器（支持 stream-json 实时流与 --effort 思考调节）',
      supportsThinking: true,
      thinkingLevels: ['off', 'low', 'medium', 'high', 'max'] as ThinkingLevel[],
      supportsCustomDir: true,
      recommendedModels,
    }
  }

  async runOnce(input: RunnerExecutionInput): Promise<RunnerExecutionResult> {
    const effort = this.extraArgs.length === 0 ? mapClaudeEffort(input.thinkingLevel) : undefined
    const first = await this.runAttempt(input)
    if (
      effort
      && !first.ok
      && !first.cancelled
      && !first.timedOut
      && isUnknownCliFlagError(first.stderr, first.stdout)
    ) {
      input.onEvent?.({
        runnerId: this.id,
        type: 'stderr_line',
        text: `[兼容降级] 当前 ${this.cmd} 版本不支持 --effort ${effort} 参数，已自动去掉思考参数重试一次。`,
      })
      return this.runAttempt({ ...input, thinkingLevel: undefined })
    }
    return first
  }

  private runAttempt(input: RunnerExecutionInput): Promise<RunnerExecutionResult> {
    const prompt = (input.prompt ?? '').trim()
    const args: string[] = this.extraArgs.length > 0
      ? [...this.extraArgs, prompt]
      : buildClaudeCliArgs(input, prompt)

    let sessionId: string | undefined = input.resumeSessionId
    let model: string | undefined = input.model
    let resultText = ''
    let resultCost: number | undefined
    let usage: { inputTokens: number; cachedTokens: number; outputTokens: number } | undefined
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
      onStderrLine: line => emit({ type: 'stderr_line', text: line }),
      onStdoutLine: line => {
        let obj: Record<string, unknown>
        try { obj = JSON.parse(line) as Record<string, unknown> } catch { return }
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
              const { summary, filePath } = summarizeClaudeTool(b.name, inp)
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
      finalize: () => ({
        ...(resultText ? { stdout: resultText } : {}),
        ...(resultCost !== undefined ? { costUsd: resultCost } : {}),
        ...(sessionId ? { sessionId } : {}),
        ...(model ? { model } : {}),
        ...(usage ? { usage } : {}),
      }),
    })
  }
}

/** 构造 OpenCode CLI 非交互 JSONL 流式参数（兼容 `opencode run --format json --thinking`）。 */
export function buildOpenCodeCliArgs(input: RunnerExecutionInput, prompt: string): string[] {
  const autoApprove = input.permissionMode !== 'plan' && input.permissionMode !== 'manual'
  const skipThinking = input.thinkingLevel === 'off'
  const variant = input.thinkingLevel && input.thinkingLevel !== 'off' ? input.thinkingLevel : undefined
  return [
    'run',
    '--format', 'json',
    ...(skipThinking ? [] : ['--thinking']),
    ...(variant ? ['--variant', variant] : []),
    ...(input.resumeSessionId ? ['-s', input.resumeSessionId] : []),
    ...(input.forkSession ? ['--fork'] : []),
    ...(input.model ? ['-m', input.model] : []),
    ...(autoApprove ? ['--auto'] : []),
    prompt,
  ]
}

/** OpenCode CLI 执行器适配器（`opencode run --format json --thinking` 实时 JSONL 事件解析）。 */
export class OpenCodeRunner implements RunnerAdapter {
  readonly id = 'opencode'
  readonly name = 'OpenCode CLI'
  readonly kind = 'agent' as const
  private readonly cmd: string
  private readonly extraArgs: string[]

  constructor(opts: CliRunnerOptions = {}) {
    this.cmd = opts.command ?? 'opencode'
    this.extraArgs = opts.extraArgs ?? []
  }

  available(): boolean {
    return this.cmd.includes('/') || this.cmd.includes('\\') || commandExists(this.cmd)
  }

  detail(): string {
    return this.available() ? `已检测到 ${this.cmd} CLI` : `未在 PATH 中检测到 ${this.cmd}`
  }

  capabilities() {
    return {
      description: 'OpenCode 多模型宿主机 CLI 执行器（支持网关模型与本机已配置模型）',
      supportsThinking: true,
      thinkingLevels: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as ThinkingLevel[],
      supportsCustomDir: true,
      recommendedModels: [] as RunnerModelOption[],
    }
  }

  async runOnce(input: RunnerExecutionInput): Promise<RunnerExecutionResult> {
    const hasVariant = this.extraArgs.length === 0 && Boolean(input.thinkingLevel && input.thinkingLevel !== 'off')
    const first = await this.runAttempt(input)
    if (
      hasVariant
      && !first.ok
      && !first.cancelled
      && !first.timedOut
      && isUnknownCliFlagError(first.stderr, first.stdout)
    ) {
      input.onEvent?.({
        runnerId: this.id,
        type: 'stderr_line',
        text: `[兼容降级] 当前 ${this.cmd} 版本不支持 --variant/--thinking 参数，已自动去掉思考参数重试一次。`,
      })
      return this.runAttempt({ ...input, thinkingLevel: 'off' })
    }
    return first
  }

  private runAttempt(input: RunnerExecutionInput): Promise<RunnerExecutionResult> {
    const prompt = (input.prompt ?? '').trim()
    const args = this.extraArgs.length > 0
      ? [...this.extraArgs, prompt]
      : buildOpenCodeCliArgs(input, prompt)

    let sessionId: string | undefined = input.resumeSessionId
    let model: string | undefined = input.model
    let resultText = ''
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
          const { summary, filePath } = summarizeClaudeTool(toolName, toolInput)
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
