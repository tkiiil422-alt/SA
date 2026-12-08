/**
 * OpenAI Codex CLI 适配器（全面兼容 `codex-cli 0.174+` 与历史版本）：
 * - 标准、续接、分叉与审查模式：`codex exec --json` / `codex exec resume` / `codex exec fork` / `codex exec review`；
 * - 严格按实测 CLI 契约传参（修复 `exec review` / `exec resume` 不接受 `-C` 的崩溃问题）；
 * - 完整支持执行权限档位（`plan` 只读沙箱 / `manual` 工作区沙箱 / `acceptEdits`/`auto` 自动审批 / `bypassPermissions` 完全放开权限与沙箱）；
 * - 主动 `--help` 参数探测 + 未知参数渐进式降级重试 + 超长提示词 stdin `-` 通道；
 * - 实时解析 JSONL 事件流（`thread.started` / `turn.*` / `item.started|updated|completed` / `error`）。
 */
import type { RunnerModelOption, RunnerPermissionMode, ThinkingLevel } from '../shared/api-types.ts'
import { buildSafeCliEnv, commandExists, isUnknownCliFlagError, spawnCliProcess, type CliRunnerOptions } from './adapters.ts'
import { AI_TOOL_COMPAT_PROFILES, LARGE_PROMPT_STDIN_THRESHOLD, probeCliHelpFlags } from './cli-compat.ts'
import type { RunnerAdapter, RunnerExecutionInput, RunnerExecutionResult, RunnerStreamEvent, RunnerStreamEventInput } from './runner.ts'

/** 将统一思考等级映射为 Codex CLI `-c model_reasoning_effort=...` 参数值。 */
export function mapCodexReasoningEffort(level?: ThinkingLevel): 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | undefined {
  if (!level) return undefined
  if (level === 'off' || level === 'minimal') return 'minimal'
  if (level === 'low') return 'low'
  if (level === 'medium') return 'medium'
  if (level === 'high') return 'high'
  return 'xhigh'
}

export interface CodexCliCompatOptions {
  /** 自动审批参数兼容风格：`approve-for-me`（0.174+ 默认）/ `full-auto`（旧版）/ `sandbox`（通用保底）。 */
  autoMode?: 'approve-for-me' | 'full-auto' | 'sandbox'
  /** 是否省略 `-c model_reasoning_effort=...`。 */
  omitEffort?: boolean
  /** 是否省略 `--add-dir`（兼容不支持该参数的旧版 Codex）。 */
  omitAddDir?: boolean
  /** 超长提示词改走 stdin（传 `-` 占位符）。 */
  useStdin?: boolean
}

function appendCodexPrompt(args: string[], prompt: string, useStdin: boolean): void {
  if (useStdin) {
    args.push('-')
    return
  }
  if (!prompt) return
  if (prompt.startsWith('-')) {
    args.push('--', prompt)
  } else {
    args.push(prompt)
  }
}

/** 构造 OpenAI Codex CLI 非交互 JSONL 流式参数（exec / resume / fork / review + 权限档位）。 */
export function buildCodexCliArgs(
  input: RunnerExecutionInput,
  prompt: string,
  compat: CodexCliCompatOptions = {},
): string[] {
  const effort = compat.omitEffort ? undefined : mapCodexReasoningEffort(input.thinkingLevel)
  const effortArgs = effort ? ['-c', `model_reasoning_effort=${effort}`] : []
  const perm: RunnerPermissionMode = input.permissionMode ?? 'acceptEdits'
  const isBypass = perm === 'bypassPermissions'
  const isPlan = perm === 'plan'
  const subReadOnlyArgs = isPlan ? ['-c', 'sandbox_mode="read-only"'] : []
  const useStdin = Boolean(compat.useStdin && prompt)

  if (input.reviewMode) {
    // 实测 codex-cli 0.174.0 的 `exec review` 不接受 `-C` 参数，工作目录由 spawn cwd 生效
    const args: string[] = [
      'exec',
      'review',
      '--json',
      '--skip-git-repo-check',
      ...(isBypass ? ['--dangerously-bypass-approvals-and-sandbox'] : []),
      ...subReadOnlyArgs,
      ...(input.model ? ['-m', input.model] : []),
      ...effortArgs,
    ]
    appendCodexPrompt(args, prompt, useStdin)
    return args
  }

  if (input.resumeSessionId) {
    const sub = input.forkSession ? 'fork' : 'resume'
    // 实测 `exec resume` / `exec fork` 不接受 `-C` 与 `--approve-for-me`，支持 `--dangerously-bypass-approvals-and-sandbox` 与 `-c sandbox_mode="read-only"`
    const args: string[] = [
      'exec',
      sub,
      input.resumeSessionId,
      '--json',
      '--skip-git-repo-check',
      ...(isBypass ? ['--dangerously-bypass-approvals-and-sandbox'] : []),
      ...subReadOnlyArgs,
      ...(input.model ? ['-m', input.model] : []),
      ...effortArgs,
    ]
    appendCodexPrompt(args, prompt, useStdin)
    return args
  }

  let permArgs: string[]
  if (isBypass) {
    permArgs = ['--dangerously-bypass-approvals-and-sandbox']
  } else if (perm === 'plan') {
    permArgs = ['-s', 'read-only']
  } else if (perm === 'manual') {
    permArgs = ['-s', 'workspace-write']
  } else if (compat.autoMode === 'full-auto') {
    permArgs = ['--full-auto']
  } else if (compat.autoMode === 'sandbox') {
    permArgs = ['-s', 'workspace-write']
  } else {
    permArgs = ['--approve-for-me']
  }

  const addDirArgs = compat.omitAddDir ? [] : (input.addDirs ?? []).flatMap(d => ['--add-dir', d])
  const args: string[] = [
    'exec',
    '--json',
    '--skip-git-repo-check',
    '-C', input.cwd,
    ...permArgs,
    ...addDirArgs,
    ...(input.model ? ['-m', input.model] : []),
    ...effortArgs,
  ]
  appendCodexPrompt(args, prompt, useStdin)
  return args
}

export class CodexRunner implements RunnerAdapter {
  readonly id = 'codex'
  readonly name = 'Codex CLI'
  readonly kind = 'agent' as const
  private readonly cmd: string
  private readonly extraArgs: string[]

  constructor(opts: CliRunnerOptions = {}) {
    this.cmd = opts.command ?? 'codex'
    this.extraArgs = opts.extraArgs ?? []
  }

  available(): boolean {
    return this.cmd.includes('/') || this.cmd.includes('\\') || commandExists(this.cmd)
  }

  detail(): string {
    return this.available() ? `已检测到 ${this.cmd} CLI（支持 exec / review / resume / fork 与全权限模式）` : `未在 PATH 中检测到 ${this.cmd}`
  }

  capabilities() {
    const recommendedModels: RunnerModelOption[] = [
      { id: 'gpt-5.4', label: 'GPT-5.4', description: '通用编码与系统推理首选', supportsThinking: true, defaultThinking: 'medium' },
      { id: 'gpt-5.3-codex', label: 'GPT-5.3 Codex', description: '代码工程专项优化模型', supportsThinking: true, defaultThinking: 'high' },
      { id: 'o3', label: 'o3（深度推理）', description: '高难度算法与架构推理', supportsThinking: true, defaultThinking: 'high' },
      { id: 'o4-mini', label: 'o4-mini（高性价比）', description: '高速推理与批量改动', supportsThinking: true, defaultThinking: 'medium' },
    ]
    return {
      description: 'OpenAI Codex 宿主机 CLI 执行器（支持 exec / review / resume / fork、reasoning effort 与全权限模式）',
      supportsThinking: true,
      thinkingLevels: ['minimal', 'low', 'medium', 'high', 'xhigh'] as ThinkingLevel[],
      supportsCustomDir: true,
      supportedPermissionModes: ['plan', 'manual', 'acceptEdits', 'auto', 'bypassPermissions'] as RunnerPermissionMode[],
      defaultPermissionMode: 'acceptEdits' as RunnerPermissionMode,
      compat: AI_TOOL_COMPAT_PROFILES.codex,
      recommendedModels,
    }
  }

  private detectInitialCompat(): CodexCliCompatOptions {
    if (this.extraArgs.length > 0) return {}
    const flags = probeCliHelpFlags(this.cmd, ['exec'], buildSafeCliEnv())
    if (!flags) return {}
    const omitAddDir = !flags.has('--add-dir')
    if (flags.has('--approve-for-me')) return { autoMode: 'approve-for-me', omitAddDir }
    if (flags.has('--full-auto')) return { autoMode: 'full-auto', omitAddDir }
    return { autoMode: 'sandbox', omitAddDir }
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

    // 针对未知参数按顺序降级：先去掉 reasoning_effort 与不识别的自动审批参数，必要时退回 workspace-write 沙箱
    const perm = input.permissionMode ?? 'acceptEdits'
    const fallbackAutoMode: CodexCliCompatOptions['autoMode'] =
      baseCompat.autoMode === 'approve-for-me' || !baseCompat.autoMode
        ? (/--approve-for-me/i.test(first.stderr) ? 'full-auto' : 'sandbox')
        : 'sandbox'
    const fallbackCompat: CodexCliCompatOptions = {
      ...baseCompat,
      omitEffort: true,
      ...(/--add-dir/i.test(`${first.stderr}\n${first.stdout}`) ? { omitAddDir: true } : {}),
      ...(perm !== 'bypassPermissions' && perm !== 'plan' && perm !== 'manual' ? { autoMode: fallbackAutoMode } : {}),
    }
    input.onEvent?.({
      runnerId: this.id,
      type: 'stderr_line',
      text: `[兼容降级] 当前 ${this.cmd} 版本不支持部分扩展参数，已自动按兼容参数重试一次。`,
    })
    const second = await this.runAttempt({ ...input, thinkingLevel: undefined }, fallbackCompat)
    if (
      !second.ok
      && !second.cancelled
      && !second.timedOut
      && fallbackAutoMode === 'full-auto'
      && isUnknownCliFlagError(second.stderr, second.stdout)
    ) {
      input.onEvent?.({
        runnerId: this.id,
        type: 'stderr_line',
        text: `[兼容降级] 当前 ${this.cmd} 版本不支持 --full-auto，已回退至 -s workspace-write 重试。`,
      })
      return this.runAttempt({ ...input, thinkingLevel: undefined }, { ...fallbackCompat, autoMode: 'sandbox' })
    }
    return second
  }

  private runAttempt(input: RunnerExecutionInput, compat: CodexCliCompatOptions): Promise<RunnerExecutionResult> {
    const prompt = (input.prompt ?? '').trim()
    const useStdin = this.extraArgs.length === 0 && prompt.length > LARGE_PROMPT_STDIN_THRESHOLD
    const args: string[] = this.extraArgs.length > 0
      ? [...this.extraArgs, prompt]
      : buildCodexCliArgs(input, prompt, { ...compat, useStdin })

    let threadId: string | undefined = input.resumeSessionId
    let model: string | undefined = input.model
    let finalText = ''
    let turnFailed = false
    let costUsd: number | undefined
    let usage: { inputTokens: number; cachedTokens: number; outputTokens: number } | undefined
    const plainLines: string[] = []
    const seenOutputLen = new Map<string, number>()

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

        if (type === 'error' || type === 'turn.failed') {
          if (type === 'turn.failed') turnFailed = true
          const errObj = obj.error && typeof obj.error === 'object' ? obj.error as Record<string, unknown> : undefined
          const msg = typeof obj.message === 'string'
            ? obj.message
            : typeof errObj?.message === 'string'
              ? errObj.message
              : JSON.stringify(obj).slice(0, 300)
          emit({ type: 'stderr_line', text: `[codex error] ${msg}` })
          return
        }

        if (type === 'thread.started' && typeof obj.thread_id === 'string' && obj.thread_id) {
          threadId = obj.thread_id
          emit({ type: 'session', sessionId: threadId, ...(model ? { model } : {}) })
          return
        }

        if (type === 'turn.completed') {
          if (typeof obj.total_cost_usd === 'number' && Number.isFinite(obj.total_cost_usd)) {
            costUsd = obj.total_cost_usd
          }
          if (obj.usage && typeof obj.usage === 'object') {
            const u = obj.usage as Record<string, unknown>
            const cached = num(u.cached_input_tokens)
            const totalIn = num(u.input_tokens)
            const uncached = Math.max(totalIn - cached, 0)
            const out = num(u.output_tokens)
            usage = { inputTokens: uncached, cachedTokens: cached, outputTokens: out }
            emit({ type: 'usage', usage: { ...usage, ...(costUsd !== undefined ? { costUsd } : {}) }, ...(model ? { model } : {}) })
          }
          return
        }

        if (type === 'item.started' || type === 'item.updated' || type === 'item.completed') {
          const item = obj.item && typeof obj.item === 'object' ? obj.item as Record<string, unknown> : undefined
          if (!item) return
          const itemType = typeof item.type === 'string' ? item.type : ''
          const callId = typeof item.id === 'string' ? item.id : undefined

          if (itemType === 'reasoning') {
            const text = typeof item.text === 'string' ? item.text : ''
            if (!text.trim()) return
            if (type === 'item.completed') {
              emit({ type: 'thought', text, ...(model ? { model } : {}) })
            } else if (callId) {
              const prev = seenOutputLen.get(`r:${callId}`) ?? 0
              const delta = text.slice(prev)
              seenOutputLen.set(`r:${callId}`, text.length)
              if (delta) emit({ type: 'thought_delta', text: delta, ...(model ? { model } : {}) })
            }
            return
          }

          if (itemType === 'agent_message') {
            const text = typeof item.text === 'string' ? item.text : ''
            if (!text.trim()) return
            if (type === 'item.completed') {
              finalText = text
              emit({ type: 'message', text, ...(model ? { model } : {}) })
            } else if (callId) {
              const prev = seenOutputLen.get(`m:${callId}`) ?? 0
              const delta = text.slice(prev)
              seenOutputLen.set(`m:${callId}`, text.length)
              if (delta) emit({ type: 'text_delta', text: delta, ...(model ? { model } : {}) })
            }
            return
          }

          if (itemType === 'command_execution') {
            const command = typeof item.command === 'string' ? item.command : 'shell'
            const out = typeof item.aggregated_output === 'string' ? item.aggregated_output : ''
            const exitCode = typeof item.exit_code === 'number' ? item.exit_code : undefined
            if (type === 'item.started') {
              emit({ type: 'tool_start', ...(callId ? { callId } : {}), tool: 'bash', summary: command, ...(model ? { model } : {}) })
            } else if (type === 'item.updated') {
              if (callId && out) {
                const prev = seenOutputLen.get(`c:${callId}`) ?? 0
                const delta = out.slice(prev)
                seenOutputLen.set(`c:${callId}`, out.length)
                if (delta) emit({ type: 'tool_output', callId, tool: 'bash', text: delta })
              }
            } else if (type === 'item.completed') {
              emit({
                type: 'tool_end',
                ...(callId ? { callId } : {}),
                tool: 'bash',
                text: out,
                failed: item.status === 'failed' || (exitCode !== undefined && exitCode !== 0),
              })
            }
            return
          }

          if (itemType === 'file_change' && type === 'item.completed') {
            const changes = Array.isArray(item.changes) ? item.changes as Record<string, unknown>[] : []
            const files = changes.map(c => String(c.path ?? '')).filter(Boolean)
            emit({
              type: 'diff',
              files,
              summary: files.length > 0 ? `修改 ${files.length} 个文件：${files.slice(0, 4).join('、')}` : '工作区文件已更新',
            })
            return
          }

          if (itemType === 'mcp_tool_call') {
            const toolName = typeof item.tool === 'string' ? item.tool : (typeof item.server === 'string' ? `mcp:${item.server}` : 'mcp')
            if (type === 'item.started') {
              emit({ type: 'tool_start', ...(callId ? { callId } : {}), tool: toolName, summary: typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments ?? {}).slice(0, 180) })
            } else if (type === 'item.completed') {
              emit({
                type: 'tool_end',
                ...(callId ? { callId } : {}),
                tool: toolName,
                text: typeof item.result === 'string' ? item.result : JSON.stringify(item.result ?? item.error ?? ''),
                failed: item.status === 'failed' || Boolean(item.error),
              })
            }
          }
        }
      },
      finalize: ({ stdout }) => {
        const fallbackStdout = finalText || (plainLines.length > 0 ? plainLines.join('\n') : stdout)
        return {
          ...(turnFailed ? { ok: false } : {}),
          ...(fallbackStdout ? { stdout: fallbackStdout } : {}),
          ...(costUsd !== undefined ? { costUsd } : {}),
          ...(threadId ? { sessionId: threadId } : {}),
          ...(model ? { model } : {}),
          ...(usage ? { usage } : {}),
        }
      },
    })
  }
}
