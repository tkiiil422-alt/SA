/**
 * Google Antigravity CLI (`agy`) 执行器适配器。
 *
 * 协议与参数契约：
 * - 非交互流式模式：`agy -p <prompt> --output-format stream-json`（支持 `json` / `text` 自动降级）；
 * - 会话续接：`--conversation <conversation_id>`；
 * - 模型与推理调节：`--model <model>`、`--effort <low|medium|high|xhigh|max>`；
 * - 执行权限档位：`plan`（`--mode plan`）/ `manual`（`--sandbox`）/ `acceptEdits`（`--mode accept-edits`）/
 *   `auto`（`--mode auto`）/ `bypassPermissions`（`--dangerously-skip-permissions` 完全执行所有权限）；
 * - 流式 NDJSON 解析：原生支持 `init` / `step_update` / `result` 事件并兼容 `type` 字段及纯文本回退。
 */
import type { RunnerModelOption, RunnerPermissionMode, ThinkingLevel } from '../shared/api-types.ts'
import {
  buildSafeCliEnv,
  commandExists,
  isUnknownCliFlagError,
  spawnCliProcess,
  summarizeAgentTool,
  type CliRunnerOptions,
} from './adapters.ts'
import { AI_TOOL_COMPAT_PROFILES, LARGE_PROMPT_STDIN_THRESHOLD, probeCliHelpFlags } from './cli-compat.ts'
import type {
  RunnerAdapter,
  RunnerExecutionInput,
  RunnerExecutionResult,
  RunnerStreamEvent,
  RunnerStreamEventInput,
} from './runner.ts'

/** 将统一思考等级映射为 AGY CLI `--effort` 参数值（`off` 省略参数，支持 `xhigh`）。 */
export function mapAgyEffort(level?: ThinkingLevel): 'low' | 'medium' | 'high' | 'xhigh' | 'max' | undefined {
  if (!level || level === 'off') return undefined
  if (level === 'minimal' || level === 'low') return 'low'
  if (level === 'medium') return 'medium'
  if (level === 'high') return 'high'
  if (level === 'xhigh') return 'xhigh'
  return 'max'
}

export interface AgyCliCompatOptions {
  omitEffort?: boolean
  omitMode?: boolean
  omitSandbox?: boolean
  omitAddDir?: boolean
  /** 当目标 AGY 版本不支持 `--mode auto` 时可降级为 `accept-edits`。 */
  modeFallback?: 'accept-edits'
  /** 输出格式兼容降级：默认 `stream-json`，必要时可回退 `json` 或 `text`。 */
  outputFormat?: 'stream-json' | 'json' | 'text'
  /** 超长提示词改走 stdin 管道。 */
  useStdin?: boolean
}

/** 构造 Google Antigravity CLI (`agy`) 非交互流式参数。 */
export function buildAgyCliArgs(
  input: RunnerExecutionInput,
  prompt: string,
  compat: AgyCliCompatOptions = {},
): string[] {
  const effort = compat.omitEffort ? undefined : mapAgyEffort(input.thinkingLevel)
  const perm: RunnerPermissionMode = input.permissionMode ?? 'acceptEdits'
  const outFmt = compat.outputFormat ?? 'stream-json'
  const effectivePrompt = compat.useStdin ? '' : prompt

  let permArgs: string[] = []
  if (perm === 'bypassPermissions') {
    permArgs = ['--dangerously-skip-permissions']
  } else if (perm === 'manual') {
    permArgs = compat.omitSandbox ? [] : ['--sandbox']
  } else if (!compat.omitMode) {
    if (perm === 'plan') permArgs = ['--mode', 'plan']
    else if (perm === 'acceptEdits' || compat.modeFallback === 'accept-edits') permArgs = ['--mode', 'accept-edits']
    else permArgs = ['--mode', 'auto']
  }

  const addDirArgs = compat.omitAddDir ? [] : (input.addDirs ?? []).flatMap(d => ['--add-dir', d])
  const promptArgs = compat.useStdin
    ? []
    : effectivePrompt.startsWith('-')
      ? [`-p=${effectivePrompt}`]
      : ['-p', effectivePrompt]
  return [
    // 实测 agy 1.5.26：传入 `-p <text>` 时会完全忽略 stdin；省略 `-p` 才会从 stdin 完整读取超长提示词；`-` 开头提示词用 `-p=...` 避免被误判为 flag
    ...promptArgs,
    ...(outFmt !== 'text' ? ['--output-format', outFmt] : []),
    ...permArgs,
    ...(input.resumeSessionId ? ['--conversation', input.resumeSessionId] : []),
    ...(input.model ? ['--model', input.model] : []),
    ...(effort ? ['--effort', effort] : []),
    ...addDirArgs,
  ]
}

const FILE_MODIFY_TOOL_RE = /^(?:edit|multiedit|write|write_file|edit_file|write_to_file|replace_file_content|multi_replace_file_content|sed_file|notebook_edit)$/i

export class AgyRunner implements RunnerAdapter {
  readonly id = 'agy'
  readonly name = 'Antigravity CLI (AGY)'
  readonly kind = 'agent' as const
  private readonly cmd: string
  private readonly extraArgs: string[]

  constructor(opts: CliRunnerOptions = {}) {
    this.cmd = opts.command ?? 'agy'
    this.extraArgs = opts.extraArgs ?? []
  }

  available(): boolean {
    return this.cmd.includes('/') || this.cmd.includes('\\') || commandExists(this.cmd)
  }

  detail(): string {
    return this.available()
      ? `已检测到 ${this.cmd} CLI（支持 stream-json / --conversation / --effort / 全权限模式）`
      : `未在 PATH 中检测到 ${this.cmd}（可在「AI 工具」页一键安装）`
  }

  capabilities() {
    const recommendedModels: RunnerModelOption[] = [
      { id: 'gemini-3.6-flash-medium', label: 'Gemini 3.6 Flash (Medium)', description: '高性价比快速编码与日常任务', supportsThinking: true, defaultThinking: 'medium' },
      { id: 'gemini-3.1-pro-high', label: 'Gemini 3.1 Pro (High)', description: '复杂工程设计与多步推理', supportsThinking: true, defaultThinking: 'high' },
      { id: 'gemini-4-carbon-high', label: 'Gemini 4 Carbon (High)', description: '均衡代码修改与调试', supportsThinking: true, defaultThinking: 'high' },
      { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)', description: '高难度架构与复杂重构', supportsThinking: true, defaultThinking: 'high' },
    ]
    return {
      description: 'Google Antigravity 官方终端代理 CLI（单二进制多模型编排，支持 stream-json、会话续接与全权限模式）',
      supportsThinking: true,
      thinkingLevels: ['off', 'low', 'medium', 'high', 'xhigh', 'max'] as ThinkingLevel[],
      supportsCustomDir: true,
      supportedPermissionModes: ['plan', 'manual', 'acceptEdits', 'auto', 'bypassPermissions'] as RunnerPermissionMode[],
      defaultPermissionMode: 'acceptEdits' as RunnerPermissionMode,
      compat: AI_TOOL_COMPAT_PROFILES.agy,
      recommendedModels,
    }
  }

  private detectInitialCompat(): AgyCliCompatOptions {
    if (this.extraArgs.length > 0) return {}
    const flags = probeCliHelpFlags(this.cmd, [], buildSafeCliEnv())
    if (!flags) return {}
    return {
      omitEffort: !flags.has('--effort'),
      omitMode: !flags.has('--mode'),
      omitSandbox: !flags.has('--sandbox'),
      omitAddDir: !flags.has('--add-dir'),
      outputFormat: flags.has('--output-format') ? 'stream-json' : 'text',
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

    // 第 1 级降级：去掉 --effort，并针对 --mode auto / --add-dir / --sandbox / --output-format 精准兼容
    const combinedErr = `${first.stderr}\n${first.stdout}`
    const perm = input.permissionMode ?? 'acceptEdits'
    const fallbackAutoToAcceptEdits = (perm === 'auto' || perm === 'dontAsk')
      && /--mode|auto/i.test(combinedErr)
      && !baseCompat.modeFallback
    const fallback1: AgyCliCompatOptions = {
      ...baseCompat,
      omitEffort: true,
      ...(fallbackAutoToAcceptEdits
        ? { modeFallback: 'accept-edits' as const }
        : /--mode/i.test(combinedErr)
          ? { omitMode: true }
          : {}),
      ...(/--add-dir/i.test(combinedErr) ? { omitAddDir: true } : {}),
      ...(/--sandbox/i.test(combinedErr) ? { omitSandbox: true } : {}),
      ...(/--output-format|stream-json/i.test(combinedErr) ? { outputFormat: 'json' } : {}),
    }
    input.onEvent?.({
      runnerId: this.id,
      type: 'stderr_line',
      text: `[兼容降级] 当前 ${this.cmd} 版本不支持部分扩展参数，已自动按兼容参数重试。`,
    })
    const second = await this.runAttempt({ ...input, thinkingLevel: undefined }, fallback1)
    if (
      !second.ok
      && !second.cancelled
      && !second.timedOut
      && isUnknownCliFlagError(second.stderr, second.stdout)
    ) {
      // 第 2 级保底降级：仅保留最基础 `-p <prompt>` + 核心权限参数，纯文本输出
      input.onEvent?.({
        runnerId: this.id,
        type: 'stderr_line',
        text: `[兼容降级] 已切换至基础纯文本兼容模式重试 ${this.cmd}。`,
      })
      return this.runAttempt(
        { ...input, thinkingLevel: undefined },
        { omitEffort: true, omitMode: true, omitAddDir: true, omitSandbox: true, outputFormat: 'text' },
      )
    }
    return second
  }

  private runAttempt(input: RunnerExecutionInput, compat: AgyCliCompatOptions): Promise<RunnerExecutionResult> {
    const prompt = (input.prompt ?? '').trim()
    const useStdin = this.extraArgs.length === 0 && prompt.length > LARGE_PROMPT_STDIN_THRESHOLD
    const args: string[] = this.extraArgs.length > 0
      ? [...this.extraArgs, prompt]
      : buildAgyCliArgs(input, prompt, { ...compat, useStdin })

    let conversationId: string | undefined = input.resumeSessionId
    let model: string | undefined = input.model
    let resultText = ''
    let accumulatedDelta = ''
    let resultIsError = false
    let costUsd: number | undefined
    let usage: { inputTokens: number; cachedTokens: number; outputTokens: number } | undefined
    const plainLines: string[] = []
    const startedTools = new Map<string, { tool: string; filePath?: string }>()
    const finishedTools = new Set<string>()
    const emit = (ev: RunnerStreamEventInput): void => {
      input.onEvent?.({ runnerId: this.id, ...ev } as RunnerStreamEvent)
    }
    const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0)

    const emitUsage = (u: Record<string, unknown>, cost?: number): void => {
      const cached = num(u.cache_read_tokens ?? u.cache_read_input_tokens ?? u.cached_input_tokens ?? u.cached_tokens)
      const rawIn = num(u.input_tokens)
      const inputTokens = Math.max(0, rawIn)
      const outputTokens = num(u.output_tokens) + num(u.thinking_tokens)
      usage = { inputTokens, cachedTokens: cached, outputTokens }
      emit({
        type: 'usage',
        usage: { ...usage, ...(cost !== undefined ? { costUsd: cost } : {}) },
        ...(model ? { model } : {}),
      })
    }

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

        const evKind = typeof obj.event === 'string'
          ? obj.event
          : typeof obj.type === 'string'
            ? obj.type
            : ''
        // 实测 agy 1.5.26 的 stream-json 将事件主体嵌套在 `obj.step_update` / `obj.result` 下，同时兼容扁平格式
        const su = obj.step_update && typeof obj.step_update === 'object'
          ? obj.step_update as Record<string, unknown>
          : obj
        const resObj = obj.result && typeof obj.result === 'object'
          ? obj.result as Record<string, unknown>
          : obj

        // 1. 提取会话与模型标识（兼容顶层与嵌套 conversation_id / session_id）
        const cid = typeof obj.conversation_id === 'string' && obj.conversation_id
          ? obj.conversation_id
          : typeof obj.session_id === 'string' && obj.session_id
            ? obj.session_id
            : typeof su.conversation_id === 'string' && su.conversation_id
              ? su.conversation_id
              : typeof resObj.conversation_id === 'string' && resObj.conversation_id
                ? resObj.conversation_id
                : ''
        if (cid && cid !== conversationId) {
          conversationId = cid
          emit({ type: 'session', sessionId: conversationId, ...(model ? { model } : {}) })
        }
        const initObj = obj.init && typeof obj.init === 'object' ? obj.init as Record<string, unknown> : undefined
        const nextModel = typeof obj.model === 'string' && obj.model
          ? obj.model
          : typeof initObj?.model === 'string' && initObj.model
            ? initObj.model
            : typeof su.model === 'string' && su.model
              ? su.model
              : ''
        if (nextModel && nextModel !== model) {
          model = nextModel
          if (conversationId) emit({ type: 'session', sessionId: conversationId, model })
        }

        if (evKind === 'init' || evKind === 'system') {
          return
        }

        if (evKind === 'error') {
          const msg = typeof obj.message === 'string'
            ? obj.message
            : typeof obj.error === 'string'
              ? obj.error
              : JSON.stringify(obj).slice(0, 300)
          emit({ type: 'stderr_line', text: `[agy error] ${msg}` })
          return
        }

        if (evKind === 'step_update') {
          const stepType = typeof su.step_type === 'string' ? su.step_type.toLowerCase() : ''
          const rawState = typeof su.state === 'string'
            ? su.state
            : typeof su.status === 'string'
              ? su.status
              : ''
          const status = rawState.toUpperCase()

          if (stepType === 'user_input') {
            return
          }

          const thoughtDelta = typeof su.thought_delta === 'string'
            ? su.thought_delta
            : typeof su.thinking_delta === 'string'
              ? su.thinking_delta
              : typeof su.reasoning_delta === 'string'
                ? su.reasoning_delta
                : ''
          if (thoughtDelta) {
            emit({ type: 'thought_delta', text: thoughtDelta, ...(model ? { model } : {}) })
          }
          const thoughtBody = typeof su.text === 'string' && su.text.trim()
            ? su.text
            : typeof su.thought === 'string' && su.thought.trim()
              ? su.thought
              : ''
          if ((stepType === 'thinking' || stepType === 'thought' || stepType === 'reasoning') && thoughtBody) {
            emit({ type: 'thought', text: thoughtBody, ...(model ? { model } : {}) })
          }

          const textDelta = typeof su.text_delta === 'string'
            ? su.text_delta
            : typeof su.delta === 'string'
              ? su.delta
              : ''
          if (textDelta) {
            accumulatedDelta += textDelta
            emit({ type: 'text_delta', text: textDelta, ...(model ? { model } : {}) })
          }
          if (stepType === 'agent_response' && typeof su.text === 'string' && su.text.trim() && (status === 'COMPLETED' || status === 'DONE')) {
            resultText = su.text
            emit({ type: 'message', text: su.text, ...(model ? { model } : {}) })
          }
          if (su.usage && typeof su.usage === 'object') {
            emitUsage(su.usage as Record<string, unknown>, costUsd)
          }

          const toolInfo = su.tool_info && typeof su.tool_info === 'object'
            ? su.tool_info as Record<string, unknown>
            : undefined
          const isToolStep = Boolean(toolInfo || stepType === 'tool' || stepType === 'tool_call' || stepType === 'tool_result' || typeof su.tool_name === 'string')
          if (isToolStep) {
            const toolName = typeof toolInfo?.name === 'string'
              ? toolInfo.name
              : typeof su.tool_name === 'string'
                ? su.tool_name
                : typeof su.tool === 'string'
                  ? su.tool
                  : 'tool'
            const callId = typeof toolInfo?.id === 'string' && toolInfo.id
              ? toolInfo.id
              : typeof su.call_id === 'string' && su.call_id
                ? su.call_id
                : typeof su.step_id === 'string' && su.step_id
                  ? su.step_id
                  : typeof su.step_index === 'number'
                    ? `step_${su.step_index}`
                    : `${toolName}_${startedTools.size}`
            const rawArgs = toolInfo?.parameters && typeof toolInfo.parameters === 'object'
              ? toolInfo.parameters as Record<string, unknown>
              : toolInfo?.args && typeof toolInfo.args === 'object'
                ? toolInfo.args as Record<string, unknown>
                : toolInfo?.input && typeof toolInfo.input === 'object'
                  ? toolInfo.input as Record<string, unknown>
                  : su.input && typeof su.input === 'object'
                    ? su.input as Record<string, unknown>
                    : su.args && typeof su.args === 'object'
                      ? su.args as Record<string, unknown>
                      : {}
            const { summary, filePath } = summarizeAgentTool(toolName, rawArgs)
            const prevTool = startedTools.get(callId)
            const resolvedToolName = prevTool?.tool ?? toolName
            const resolvedFilePath = filePath ?? prevTool?.filePath
            if (!prevTool) {
              startedTools.set(callId, { tool: resolvedToolName, ...(resolvedFilePath ? { filePath: resolvedFilePath } : {}) })
              emit({ type: 'tool_start', callId, tool: resolvedToolName, summary, ...(model ? { model } : {}) })
            } else if (filePath && !prevTool.filePath) {
              prevTool.filePath = filePath
            }
            const outText = typeof toolInfo?.output === 'string'
              ? toolInfo.output
              : typeof toolInfo?.result === 'string'
                ? toolInfo.result
                : typeof toolInfo?.error === 'string'
                  ? toolInfo.error
                  : typeof su.output === 'string'
                    ? su.output
                    : typeof su.result === 'string'
                      ? su.result
                      : typeof su.error === 'string'
                        ? su.error
                        : ''
            const isRunning = status === 'ACTIVE' || status === 'RUNNING' || status === 'IN_PROGRESS' || status === 'PENDING' || status === 'STARTED'
            const isFinished = stepType === 'tool_result'
              || status === 'COMPLETED'
              || status === 'DONE'
              || status === 'SUCCESS'
              || status === 'FAILED'
              || status === 'ERROR'
              || (!isRunning && Boolean(outText))
            if (isFinished && !finishedTools.has(callId)) {
              finishedTools.add(callId)
              const failed = status === 'FAILED' || status === 'ERROR' || Boolean(toolInfo?.is_error) || Boolean(toolInfo?.error) || Boolean(su.is_error)
              emit({ type: 'tool_end', callId, tool: resolvedToolName, text: outText, failed })
              if (!failed && FILE_MODIFY_TOOL_RE.test(resolvedToolName) && resolvedFilePath) {
                emit({ type: 'diff', files: [resolvedFilePath], summary: `修改文件：${resolvedFilePath}` })
              }
            } else if (outText && !finishedTools.has(callId)) {
              emit({ type: 'tool_output', callId, tool: resolvedToolName, text: outText })
            }
          }
          return
        }

        if (evKind === 'result' || typeof resObj.response === 'string' || resObj.structured_output !== undefined) {
          const resp = typeof resObj.response === 'string' && resObj.response.trim()
            ? resObj.response
            : typeof obj.result === 'string' && obj.result.trim()
              ? obj.result
              : typeof resObj.text === 'string' && resObj.text.trim()
                ? resObj.text
                : resObj.structured_output !== undefined
                  ? JSON.stringify(resObj.structured_output, null, 2)
                  : ''
          if (resp) {
            resultText = resp
            emit({ type: 'message', text: resp, ...(model ? { model } : {}) })
          }
          const status = typeof resObj.status === 'string' ? resObj.status.toUpperCase() : ''
          if (status === 'ERROR' || status === 'FAILED' || resObj.is_error === true) {
            resultIsError = true
            const errText = typeof resObj.error === 'string' && resObj.error.trim()
              ? resObj.error.trim()
              : resp || `AGY 返回异常状态 ${status || 'ERROR'}`
            emit({ type: 'stderr_line', text: `[agy error] ${errText}` })
          }
          const usageRec = resObj.usage && typeof resObj.usage === 'object' ? resObj.usage as Record<string, unknown> : undefined
          for (const src of [resObj, obj, ...(usageRec ? [usageRec] : [])]) {
            for (const k of ['total_cost_usd', 'cost_usd', 'costUsd']) {
              if (typeof src[k] === 'number' && Number.isFinite(src[k])) {
                costUsd = Number(src[k])
                break
              }
            }
            if (costUsd !== undefined) break
          }
          if (usageRec) {
            emitUsage(usageRec, costUsd)
          }
        }
      },
      finalize: ({ stdout }) => {
        const fallbackStdout = resultText || accumulatedDelta || (plainLines.length > 0 ? plainLines.join('\n') : stdout)
        return {
          ...(resultIsError ? { ok: false } : {}),
          ...(fallbackStdout ? { stdout: fallbackStdout } : {}),
          ...(costUsd !== undefined ? { costUsd } : {}),
          ...(conversationId ? { sessionId: conversationId } : {}),
          ...(model ? { model } : {}),
          ...(usage ? { usage } : {}),
        }
      },
    })
  }
}
