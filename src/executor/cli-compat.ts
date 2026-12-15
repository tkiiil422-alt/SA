/**
 * AI 工具统一兼容层（`cli-compat.ts`）。
 *
 * 汇总并统一处理各外部 AI CLI 引擎（Claude Code、Codex、OpenCode、AGY、Pi）的：
 * - 执行权限档位校验与跨工具参数映射说明（含最高级 `bypassPermissions` 完全执行所有权限）；
 * - 实时 `--help` 参数探测（5 分钟缓存，避免对旧版 CLI 传递不识别的新参数）；
 * - 跨框架未知参数报错识别（Commander / Clap / Yargs / Go flag / Cobra），驱动渐进式降级重试；
 * - 超长提示词自动切换 stdin 通道（规避 Windows 32KB / Linux MAX_ARG_STRLEN 命令行上限）；
 * - Windows 平台 `.cmd` npm shim 安全解包（直调 Node 执行，保持 `shell: false` 杜绝命令注入）。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import type { RunnerCompatInfo, RunnerPermissionMode } from '../shared/api-types.ts'

/** 超过此字符数的提示词在支持的 CLI 上自动改走 stdin，避免触及操作系统 argv 上限。 */
export const LARGE_PROMPT_STDIN_THRESHOLD = 16_000

/** 所有合法的统一执行权限档位。 */
export const VALID_PERMISSION_MODES: readonly RunnerPermissionMode[] = [
  'plan',
  'manual',
  'acceptEdits',
  'auto',
  'bypassPermissions',
  'dontAsk',
] as const

const PERMISSION_MODE_SET: ReadonlySet<string> = new Set(VALID_PERMISSION_MODES)

/** 校验并归一化执行权限档位。 */
export function normalizePermissionMode(raw: unknown): RunnerPermissionMode | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  return PERMISSION_MODE_SET.has(trimmed) ? (trimmed as RunnerPermissionMode) : undefined
}

const CLI_FLAG_COMPAT_ERR_RE = new RegExp(
  [
    'unknown option',
    'unrecognized arguments?',
    'unrecognized\\s+--[a-z0-9-]+\\s+value',
    'unknown configuration',
    'unexpected argument',
    'unknown flag',
    'unknown shorthand flag',
    'unknown argument',
    'invalid option',
    'flags? provided but not defined',
    'invalid (?:value|argument) .* for (?:flag )?[\'"`]?--?[a-z0-9-]+',
    'possible values:.*--permission-mode',
  ].join('|'),
  'i',
)

/** 判断外部 CLI 失败是否因版本差异导致某可选参数/取值不被识别。 */
export function isCliFlagCompatError(stderr: string, stdout = ''): boolean {
  return CLI_FLAG_COMPAT_ERR_RE.test(stderr) || CLI_FLAG_COMPAT_ERR_RE.test(stdout)
}

/** 格式化毫秒耗时为易读的简体中文时长文本。 */
export function formatDurationZh(ms: number): string {
  const sec = Math.max(0, Math.round(ms / 1000))
  if (sec < 60) return `${sec} 秒`
  const min = Math.floor(sec / 60)
  const remSec = sec % 60
  if (min < 60) return remSec > 0 ? `${min} 分 ${remSec} 秒` : `${min} 分钟`
  const hour = Math.floor(min / 60)
  const remMin = min % 60
  return remMin > 0 ? `${hour} 小时 ${remMin} 分` : `${hour} 小时`
}

const HELP_CACHE_TTL_MS = 5 * 60_000
const helpFlagCache = new Map<string, { at: number; flags: Set<string> }>()

/** 清除 `--help` 参数探测缓存（供单测与工具升级后刷新使用）。 */
export function clearCliHelpCache(): void {
  helpFlagCache.clear()
}

/** 从 `--help` 输出文本中提取全部 `--xxx` 长选项名集合。 */
export function extractHelpFlags(helpText: string): Set<string> {
  const flags = new Set<string>()
  const matches = helpText.matchAll(/--[a-z][a-z0-9-]*/gi)
  for (const m of matches) {
    if (m[0]) flags.add(m[0].toLowerCase())
  }
  return flags
}

/**
 * 探测外部 CLI 实际支持的 `--flag` 清单（带 5 分钟内存缓存）。
 * - 若传入的 `command` 是 Node 解释器本身（如单测 mock）则跳过探测直接返回 `undefined`；
 * - 探测失败或超时返回 `undefined`，调用方平滑回退到默认参数 + 报错降级重试机制。
 */
export function probeCliHelpFlags(
  command: string,
  subArgs: readonly string[],
  env?: Record<string, string>,
): Set<string> | undefined {
  const base = basename(command).toLowerCase()
  if (base === 'node' || base === 'node.exe' || base === 'tsx' || base === 'tsx.cmd') {
    return undefined
  }
  const cacheKey = `${command}\0${subArgs.join('\0')}`
  const cached = helpFlagCache.get(cacheKey)
  if (cached && Date.now() - cached.at < HELP_CACHE_TTL_MS) {
    return cached.flags
  }
  try {
    const resolved = resolveSpawnCommand(command, [...subArgs, '--help'], env)
    const res = spawnSync(resolved.command, resolved.args, {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 3_000,
      maxBuffer: 512 * 1024,
      ...(env ? { env } : {}),
    })
    const combined = `${res.stdout ?? ''}\n${res.stderr ?? ''}`
    if (!combined.trim() || (res.status !== 0 && !/--[a-z]/i.test(combined))) {
      return undefined
    }
    const flags = extractHelpFlags(combined)
    if (flags.size === 0) return undefined
    helpFlagCache.set(cacheKey, { at: Date.now(), flags })
    return flags
  } catch {
    return undefined
  }
}

/** 在 Windows PATH 中定位裸命令名对应的真实 `.exe`/`.cmd`/`.bat` 路径。 */
function findWindowsCommandOnPath(command: string, env?: Record<string, string>): string | undefined {
  if (command.includes('/') || command.includes('\\')) {
    return existsSync(command) ? command : undefined
  }
  const sourceEnv = env ?? process.env
  const pathKey = Object.keys(sourceEnv).find(k => k.toUpperCase() === 'PATH')
  const rawPath = pathKey ? sourceEnv[pathKey] : undefined
  if (!rawPath) return undefined
  const hasExt = /\.[a-z0-9]+$/i.test(command)
  const exts = hasExt ? [''] : ['.exe', '.cmd', '.bat', '']
  for (const dir of rawPath.split(';').map(s => s.trim().replace(/^"|"$/g, '')).filter(Boolean)) {
    for (const ext of exts) {
      const candidate = join(dir, `${command}${ext}`)
      try {
        if (existsSync(candidate)) return candidate
      } catch { /* ignore */ }
    }
  }
  return undefined
}

/**
 * Windows 平台下解析 PATH 裸命令并将 npm/pnpm/yarn 生成的 `.cmd`/`.bat` shim 安全解包为 `node <entry.js>`，
 * 确保在 `shell: false` 模式下稳定启动且彻底杜绝命令注入。
 */
export function resolveSpawnCommand(
  command: string,
  args: string[],
  env?: Record<string, string>,
): { command: string; args: string[] } {
  if (process.platform !== 'win32') return { command, args }
  const resolvedPath = findWindowsCommandOnPath(command, env) ?? command
  if (!/\.(?:cmd|bat)$/i.test(resolvedPath) || !existsSync(resolvedPath)) {
    return { command: resolvedPath, args }
  }
  try {
    const text = readFileSync(resolvedPath, 'utf8')
    // 兼容 npm (`%dp0%\...`)、pnpm/yarn (`%~dp0\...` 或正斜杠) 等常见 JS shim 写法
    const match = /"?%~?dp0%?[/\\]([^"\r\n]+?\.(?:js|mjs|cjs))"?/i.exec(text)
    if (match?.[1]) {
      const targetJs = resolve(dirname(resolvedPath), match[1])
      if (existsSync(targetJs)) {
        return { command: process.execPath, args: [targetJs, ...args] }
      }
    }
    // 兼容 npm.cmd / npx.cmd 直调对应 cli 脚本
    const baseLower = basename(resolvedPath).toLowerCase()
    if (baseLower === 'npm.cmd' || baseLower === 'npx.cmd') {
      const cliName = baseLower === 'npm.cmd' ? 'npm-cli.js' : 'npx-cli.js'
      for (const rootDir of [dirname(resolvedPath), dirname(process.execPath)]) {
        const npmCli = join(rootDir, 'node_modules', 'npm', 'bin', cliName)
        if (existsSync(npmCli)) {
          return { command: process.execPath, args: [npmCli, ...args] }
        }
      }
    }
  } catch {
    // 读取失败时回退原路径
  }
  return { command: resolvedPath, args }
}

/** 各 AI 工具标准兼容能力画像（用于 `/api/runners`、`/api/tools/status` 与工作台参数提示）。 */
export const AI_TOOL_COMPAT_PROFILES: Record<string, RunnerCompatInfo> = {
  'claude-code': {
    binary: 'claude',
    invocation: 'claude -p --output-format stream-json --verbose',
    outputProtocol: 'stream-json',
    thinkingParam: '--effort <low|medium|high|xhigh|max>',
    permissionMapping: {
      plan: '--permission-mode plan',
      manual: '--permission-mode manual --permission-prompts none',
      acceptEdits: '--permission-mode acceptEdits',
      auto: '--permission-mode auto',
      bypassPermissions: '--dangerously-skip-permissions --permission-mode bypassPermissions',
      dontAsk: '--permission-mode dontAsk',
    },
    supportsResume: true,
    supportsFork: true,
    supportsReview: false,
    supportsSystemPrompt: 'flag',
    supportsStdinPrompt: true,
  },
  codex: {
    binary: 'codex',
    invocation: 'codex exec --json --skip-git-repo-check',
    outputProtocol: 'jsonl',
    thinkingParam: '-c model_reasoning_effort=<minimal|low|medium|high|xhigh>',
    permissionMapping: {
      plan: '-s read-only（resume/fork/review 自动注入 -c sandbox_mode="read-only"）',
      manual: '-s workspace-write',
      acceptEdits: '--approve-for-me（旧版自动降级 --full-auto / -s workspace-write）',
      auto: '--approve-for-me',
      bypassPermissions: '--dangerously-bypass-approvals-and-sandbox',
      dontAsk: '--approve-for-me',
    },
    supportsResume: true,
    supportsFork: true,
    supportsReview: true,
    supportsSystemPrompt: 'prepend',
    supportsStdinPrompt: true,
  },
  opencode: {
    binary: 'opencode',
    invocation: 'opencode run --format json',
    outputProtocol: 'jsonl',
    thinkingParam: '--thinking --variant <level>',
    permissionMapping: {
      plan: 'OPENCODE_PERMISSION={"edit":"deny","write":"deny","bash":"deny"}',
      manual: '默认受限策略（不传 --auto）',
      acceptEdits: '--auto',
      auto: '--auto',
      bypassPermissions: '--auto + OPENCODE_PERMISSION={"*":"allow"}',
      dontAsk: '--auto',
    },
    supportsResume: true,
    supportsFork: true,
    supportsReview: false,
    supportsSystemPrompt: 'prepend',
    supportsStdinPrompt: false,
  },
  agy: {
    binary: 'agy',
    invocation: 'agy -p <prompt> --output-format stream-json',
    outputProtocol: 'stream-json',
    thinkingParam: '--effort <low|medium|high|xhigh|max>',
    permissionMapping: {
      plan: '--mode plan',
      manual: '--sandbox',
      acceptEdits: '--mode accept-edits',
      auto: '--mode auto',
      bypassPermissions: '--dangerously-skip-permissions',
      dontAsk: '--mode auto',
    },
    supportsResume: true,
    supportsFork: false,
    supportsReview: false,
    supportsSystemPrompt: 'prepend',
    supportsStdinPrompt: true,
  },
  pi: {
    binary: 'pi',
    invocation: 'pi --mode rpc',
    outputProtocol: 'rpc',
    thinkingParam: '--thinking <off|minimal|low|medium|high|xhigh|max>',
    permissionMapping: {
      plan: '--tools read,grep,find,ls（只读工具集）',
      manual: '--no-approve（默认工作区隔离）',
      acceptEdits: '--no-approve（默认工作区读写与命令）',
      auto: '--approve（信任项目配置与完整工具）',
      bypassPermissions: '--approve（宿主机全权限模式，共享全局工具链）',
      dontAsk: '--approve',
    },
    supportsResume: true,
    supportsFork: true,
    supportsReview: false,
    supportsSystemPrompt: 'flag',
    supportsStdinPrompt: true,
  },
  script: {
    binary: 'node',
    invocation: '已登记零 Token 确定性脚本（Zod 结构化参数）',
    outputProtocol: 'script',
    permissionMapping: {
      acceptEdits: '仅限工作区与产物目录受控读写',
    },
    supportsResume: false,
    supportsFork: false,
    supportsReview: false,
    supportsSystemPrompt: 'none',
    supportsStdinPrompt: false,
  },
}
