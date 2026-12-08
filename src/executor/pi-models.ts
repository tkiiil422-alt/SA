/**
 * Pi configuration for one ticket: one `models.json` provider per enabled AI provider (keyed `sa-<id>`, so it never
 * collides with Pi's built-in catalog), and the launch arguments that pick the ticket's model.
 *
 * Pure functions only; the runtime writes the result. Workers never see a real key: `apiKey` is the ticket token.
 */
import type { ModelRef, Provider } from '../admin/options.ts'
import type { RunnerPermissionMode, ThinkingLevel } from '../shared/api-types.ts'

export interface PiModelEntry {
  id: string
  name: string
  reasoning: boolean
  input: ('text' | 'image')[]
  contextWindow: number
  maxTokens: number
  thinkingLevelMap?: Record<string, string | null>
}

export interface PiProviderConfig {
  baseUrl: string
  api: Provider['api']
  apiKey: string
  models: PiModelEntry[]
}

/** Raised when a requested model is not an enabled, existing model. Mapped to a 400 on field `model`. */
export class InvalidModelError extends Error {
  readonly status = 400
  readonly issues: { path: string; message: string }[]

  constructor(message = '这个模型没有启用或不存在，请重新选择。') {
    super(message)
    this.name = 'InvalidModelError'
    this.issues = [{ path: 'model', message }]
  }
}

/** The Pi provider id used for a superagent provider. */
export const piProviderId = (providerId: string): string => `sa-${providerId}`

/** The `providers` map of a ticket's models.json; disabled providers are omitted. */
export function buildPiModels(providers: readonly Provider[], gatewayUrl: string): Record<string, PiProviderConfig> {
  const out: Record<string, PiProviderConfig> = {}
  for (const provider of providers) {
    if (!provider.enabled) continue
    out[piProviderId(provider.id)] = {
      baseUrl: `${gatewayUrl}/p/${provider.id}`,
      api: provider.api,
      apiKey: '${SA_TICKET_TOKEN}',
      models: provider.models.map(model => ({
        id: model.id,
        name: model.label || model.id,
        reasoning: model.reasoning,
        input: model.vision ? ['text', 'image'] : ['text'],
        contextWindow: model.contextWindow,
        maxTokens: model.maxTokens,
        ...(model.thinkingLevelMap ? { thinkingLevelMap: model.thinkingLevelMap } : {}),
      })),
    }
  }
  return out
}

/** 根据模型的 `thinkingLevelMap` 将统一思考等级映射为 Pi `--thinking` / RPC `set_thinking_level` 参数。 */
export function resolvePiThinkingLevel(
  thinkingLevel?: ThinkingLevel,
  thinkingLevelMap?: Record<string, string | null>,
): string | undefined {
  if (!thinkingLevel) return undefined
  if (thinkingLevel === 'off') return 'off'
  if (thinkingLevelMap && Object.prototype.hasOwnProperty.call(thinkingLevelMap, thinkingLevel)) {
    const mapped = thinkingLevelMap[thinkingLevel]
    if (typeof mapped === 'string' && mapped.trim() !== '') return mapped.trim()
    // 若模型显式将该档位设为 null，则按就近可用档位降级，避免上游报错
    const fallbacks: Record<Exclude<ThinkingLevel, 'off'>, readonly string[]> = {
      minimal: ['off'],
      low: ['off'],
      medium: ['low', 'off'],
      high: ['medium', 'low', 'off'],
      xhigh: ['high', 'medium', 'low', 'off'],
      max: ['xhigh', 'high', 'medium', 'low', 'off'],
    }
    for (const candidate of fallbacks[thinkingLevel]) {
      if (candidate === 'off') return 'off'
      const v = thinkingLevelMap[candidate]
      if (typeof v === 'string' && v.trim() !== '') return v.trim()
    }
    return 'off'
  }
  return thinkingLevel === 'max' ? 'xhigh' : thinkingLevel
}

/**
 * The launcher's argument list: every `--provider X` / `--model X` / `--thinking X` (or `=` form) pair is removed
 * from the base args, then the ticket's provider, model, optional thinking level and permission mode are applied;
 * `--continue` is added on resume, as before.
 */
export function launchArgs(
  baseArgs: readonly string[],
  ref: ModelRef,
  resume: boolean,
  thinkingLevel?: string,
  permissionMode?: RunnerPermissionMode,
): string[] {
  const kept: string[] = []
  const wantApprove = permissionMode === 'bypassPermissions' || permissionMode === 'auto' || permissionMode === 'dontAsk'
  const wantReadOnly = permissionMode === 'plan'
  for (let index = 0; index < baseArgs.length; index += 1) {
    const arg = baseArgs[index]!
    if (arg === '--provider' || arg === '--model' || arg === '--thinking') {
      index += 1
      continue
    }
    if (arg.startsWith('--provider=') || arg.startsWith('--model=') || arg.startsWith('--thinking=')) continue
    // 全自动或最高完全权限模式下用 --approve 替换默认 --no-approve（信任项目本地配置与全部工具）
    if (wantApprove && (arg === '--no-approve' || arg === '-na')) continue
    // 规划只读模式下剔除冲突的 --tools，改由下方统一注入只读工具集合
    if (wantReadOnly && (arg === '--tools' || arg === '-t')) {
      index += 1
      continue
    }
    if (wantReadOnly && arg.startsWith('--tools=')) continue
    kept.push(arg)
  }
  if (wantApprove && !kept.includes('--approve') && !kept.includes('-a')) {
    kept.push('--approve')
  }
  if (wantReadOnly) {
    kept.push('--tools', 'read,grep,find,ls')
  }
  kept.push('--provider', piProviderId(ref.provider), '--model', ref.model)
  if (thinkingLevel && thinkingLevel.trim() !== '') {
    kept.push('--thinking', thinkingLevel.trim())
  }
  if (resume && !kept.includes('--continue')) kept.push('--continue')
  return kept
}
