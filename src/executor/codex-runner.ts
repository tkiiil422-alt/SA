/**
 * OpenAI Codex CLI 适配器（兼容 `codex-cli 0.174.0`）：
 * - 标准与多轮续接模式：`codex exec --json` / `codex exec resume <threadId> --json`；
 * - 交叉代码审查模式：`codex exec review --json`；
 * - 实时解析 JSONL 事件流（`thread.started` / `turn.*` / `item.started|updated|completed`），
 *   实时上报思考过程、命令 stdout 增量、文件变更摘要、精确 Token 用量与会话 ID。
 */
import { spawnSync } from 'node:child_process'
import type { RunnerModelOption, ThinkingLevel } from '../shared/api-types.ts'
import { buildSafeCliEnv, isUnknownCliFlagError, spawnCliProcess, type CliRunnerOptions } from './adapters.ts'
import type { RunnerAdapter, RunnerExecutionInput, RunnerExecutionResult, RunnerStreamEvent, RunnerStreamEventInput } from './runner.ts'

function codexExists(cmd: string): boolean {
  if (cmd.includes('/') || cmd.includes('\\')) return true
  const probe = process.platform === 'win32' ? 'where' : 'which'
  try {
    const res = spawnSync(probe, [cmd], { stdio: 'ignore', windowsHide: true, timeout: 3000, env: buildSafeCliEnv() })
    return res.status === 0
  } catch {
    return false
  }
}

/** 将统一思考等级映射为 Codex CLI `-c model_reasoning_effort=...` 参数值。 */
export function mapCodexReasoningEffort(level?: ThinkingLevel): 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | undefined {
  if (!level) return undefined
  if (level === 'off' || level === 'minimal') return 'minimal'
  if (level === 'low') return 'low'
  if (level === 'medium') return 'medium'
  if (level === 'high') return 'high'
  return 'xhigh'
}

/** 构造 OpenAI Codex CLI 非交互 JSONL 流式参数（exec / resume / review）。 */
export function buildCodexCliArgs(input: RunnerExecutionInput, prompt: string): string[] {
  const effort = mapCodexReasoningEffort(input.thinkingLevel)
  const effortArgs = effort ? ['-c', `model_reasoning_effort=${effort}`] : []
  if (input.reviewMode) {
    return [
      'exec',
      'review',
      '--json',
      '--skip-git-repo-check',
      '-C', input.cwd,
      ...(input.model ? ['-m', input.model] : []),
      ...effortArgs,
      ...(prompt ? [prompt] : []),
    ]
  }
  if (input.resumeSessionId) {
    return [
      'exec',
      'resume',
      input.resumeSessionId,
      '--json',
      '--skip-git-repo-check',
      ...(input.model ? ['-m', input.model] : []),
      ...effortArgs,
      prompt,
    ]
  }
  return [
    'exec',
    '--json',
    '--skip-git-repo-check',
    '-C', input.cwd,
    '--approve-for-me',
    ...(input.model ? ['-m', input.model] : []),
    ...effortArgs,
    prompt,
  ]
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
    return codexExists(this.cmd)
  }

  detail(): string {
    return this.available() ? `已检测到 ${this.cmd} CLI（支持 exec / review / resume）` : `未在 PATH 中检测到 ${this.cmd}`
  }

  capabilities() {
    const recommendedModels: RunnerModelOption[] = [
      { id: 'gpt-5.4', label: 'GPT-5.4', description: '通用编码与系统推理首选', supportsThinking: true, defaultThinking: 'medium' },
      { id: 'gpt-5.3-codex', label: 'GPT-5.3 Codex', description: '代码工程专项优化模型', supportsThinking: true, defaultThinking: 'high' },
      { id: 'o3', label: 'o3（深度推理）', description: '高难度算法与架构推理', supportsThinking: true, defaultThinking: 'high' },
      { id: 'o4-mini', label: 'o4-mini（高性价比）', description: '高速推理与批量改动', supportsThinking: true, defaultThinking: 'medium' },
    ]
    return {
      description: 'OpenAI Codex 宿主机 CLI 执行器（支持 exec / review / resume 与 reasoning effort 调节）',
      supportsThinking: true,
      thinkingLevels: ['minimal', 'low', 'medium', 'high', 'xhigh'] as ThinkingLevel[],
      supportsCustomDir: true,
      recommendedModels,
    }
  }

  async runOnce(input: RunnerExecutionInput): Promise<RunnerExecutionResult> {
    const effort = this.extraArgs.length === 0 ? mapCodexReasoningEffort(input.thinkingLevel) : undefined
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
        text: `[兼容降级] 当前 ${this.cmd} 版本不支持 -c model_reasoning_effort=${effort}，已自动去掉思考参数重试一次。`,
      })
      return this.runAttempt({ ...input, thinkingLevel: undefined })
    }
    return first
  }

  private runAttempt(input: RunnerExecutionInput): Promise<RunnerExecutionResult> {
    const prompt = (input.prompt ?? '').trim()
    const args: string[] = this.extraArgs.length > 0
      ? [...this.extraArgs, prompt]
      : buildCodexCliArgs(input, prompt)

    let threadId: string | undefined = input.resumeSessionId
    let model: string | undefined = input.model
    let finalText = ''
    let costUsd: number | undefined
    let usage: { inputTokens: number; cachedTokens: number; outputTokens: number } | undefined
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
      onStderrLine: line => emit({ type: 'stderr_line', text: line }),
      onStdoutLine: line => {
        let obj: Record<string, unknown>
        try { obj = JSON.parse(line) as Record<string, unknown> } catch { return }
        const type = typeof obj.type === 'string' ? obj.type : ''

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
      finalize: () => ({
        ...(finalText ? { stdout: finalText } : {}),
        ...(costUsd !== undefined ? { costUsd } : {}),
        ...(threadId ? { sessionId: threadId } : {}),
        ...(model ? { model } : {}),
        ...(usage ? { usage } : {}),
      }),
    })
  }
}
