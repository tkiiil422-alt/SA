/**
 * 多 AI 工具版本管理、跨工具 MCP/SKILL 统一同步与模型服务商策略中心（`#/tools` & 兼容老书签 `#/pi`）。
 *
 * 统一管理：
 * - 页签 1（AI 命令行工具）：
 *   1. 宿主机全局 AI CLI 引擎（Claude Code / OpenAI Codex / Pi CLI / OpenCode / AGY）版本检测、认证状态、
 *      一键安装/升级/版本回退切换、实时日志与 CLI 兼容参数档案；
 *   2. 跨工具同步矩阵（MCP & SKILL）：参考 Magpie Library + 分发模式，针对 5 个工具逐个勾选并无损同步原生配置；
 *   3. 本地代理转发可行性实测与生效策略：一键探测 5 个工具 MITM 本地代理与 BaseURL 网关回退能力；
 *   4. 模型服务商双模式配置（官方账号登录 vs 系统三方服务商，与「设置 → 模型与健康」双向同步）；
 * - 页签 2（Pi 容器镜像）：Podman 隔离工作区 Pi 容器镜像重构、切换与清理。
 */
import { useEffect, useMemo, useState } from 'react'
import { post, put } from './api'
import { ago, usePoll } from './hooks'
import { piLauncherLabel } from './pi-launcher'
import { Empty, Loading, Tabs, confirmAction, toast, useAction } from './ui'
import './styles/tools-sync.css'
import type {
  AiToolStatusView,
  AiToolsStatusResponse,
  SyncToolId,
  ToolAssignmentUpdateRequest,
  ToolProviderBinding,
  ToolProviderMode,
  ToolProviderPolicyConfig,
  ToolProxyCapability,
  ToolProxyProbeResponse,
  ToolProxyPreferredStrategy,
  ToolSyncExecuteResponse,
  ToolSyncPreviewResponse,
  ToolSyncStateResponse,
  ToolSyncTargetSummary,
} from '../../src/shared/api-types.ts'

const FEATURE_WORD: Record<string, string> = {
  browser: '浏览器测试',
  dbserver: '测试用数据库',
  go: 'Go',
  java: 'Java',
}

export interface ToolProviderOption {
  id: string
  name: string
  api: 'openai-completions' | 'openai-responses' | 'anthropic-messages' | string
  enabled: boolean
  models?: Array<{ id: string; label?: string }>
}

interface SyncToolMeta {
  id: SyncToolId
  label: string
  shortLabel: string
  compatibleApis: readonly string[]
}

const SYNC_TOOLS: readonly SyncToolMeta[] = [
  {
    id: 'pi',
    label: 'Pi Agent CLI',
    shortLabel: 'Pi CLI',
    compatibleApis: ['openai-completions', 'anthropic-messages', 'openai-responses'],
  },
  {
    id: 'claude-code',
    label: 'Claude Code CLI',
    shortLabel: 'Claude Code',
    compatibleApis: ['anthropic-messages'],
  },
  {
    id: 'codex',
    label: 'OpenAI Codex CLI',
    shortLabel: 'Codex',
    compatibleApis: ['openai-responses', 'openai-completions'],
  },
  {
    id: 'opencode',
    label: 'OpenCode CLI',
    shortLabel: 'OpenCode',
    compatibleApis: ['openai-completions', 'anthropic-messages', 'openai-responses'],
  },
  {
    id: 'agy',
    label: 'Antigravity CLI (AGY)',
    shortLabel: 'AGY',
    compatibleApis: ['openai-completions', 'anthropic-messages', 'openai-responses'],
  },
]

const SYNC_TOOL_META_BY_ID: Record<SyncToolId, SyncToolMeta> = {
  pi: SYNC_TOOLS[0]!,
  'claude-code': SYNC_TOOLS[1]!,
  codex: SYNC_TOOLS[2]!,
  opencode: SYNC_TOOLS[3]!,
  agy: SYNC_TOOLS[4]!,
}

const PROVIDER_POLICY_UPDATED_EVENT = 'ghosyn-provider-policy-updated'

function toSyncToolId(raw: string): SyncToolId | undefined {
  if (raw === 'pi-cli' || raw === 'pi') return 'pi'
  if (raw === 'claude-code' || raw === 'codex' || raw === 'opencode' || raw === 'agy') return raw
  return undefined
}

function sameToolSet(a: readonly SyncToolId[] = [], b: readonly SyncToolId[] = []): boolean {
  if (a.length !== b.length) return false
  const sb = new Set(b)
  return a.every(x => sb.has(x))
}

function describeStrategyLabel(strategy?: ToolProxyPreferredStrategy): { text: string; tone: 'run' | 'warn' | 'done' | '' } {
  if (strategy === 'local_mitm_proxy') return { text: '本地代理转发（local_mitm_proxy）', tone: 'run' }
  if (strategy === 'native_config_override') return { text: '原生配置覆写（native_config_override）', tone: 'warn' }
  if (strategy === 'env_baseurl_gateway') return { text: '环境变量/网关回退（env_baseurl_gateway）', tone: 'warn' }
  return { text: '环境变量/网关回退（待实测）', tone: '' }
}

function describeDevBrief(base?: string, features?: string[], packages?: string[]): string {
  if (!base) return '精简基础镜像（未含开发环境）'
  const tag = base.split(':').at(-1) || base
  const parts: string[] = []
  if (features?.length) parts.push(features.map(f => FEATURE_WORD[f] || f).join('、'))
  if (packages?.length) parts.push(`+${packages.length} 系统包`)
  return parts.length ? `开发底座 ${tag}（${parts.join('；')}）` : `开发底座 ${tag}（标准开发工具链）`
}

interface ToolPolicyRowDraft {
  choice: 'inherit' | ToolProviderMode
  providerId: string
  model: string
  overrides: Array<{ from: string; to: string }>
}

interface ProviderPolicyDraft {
  defaultMode: ToolProviderMode
  defaultProviderId: string
  defaultModel: string
  tools: Record<SyncToolId, ToolPolicyRowDraft>
}

function buildPolicyDraft(policy?: ToolProviderPolicyConfig): ProviderPolicyDraft {
  const defaultMode: ToolProviderMode = policy?.defaultMode === 'third_party' ? 'third_party' : 'official'
  const tools = {} as Record<SyncToolId, ToolPolicyRowDraft>
  for (const meta of SYNC_TOOLS) {
    const b = policy?.tools?.[meta.id]
    tools[meta.id] = {
      choice: b ? b.mode : 'inherit',
      providerId: b?.providerId || '',
      model: b?.model || '',
      overrides: b?.modelOverride
        ? Object.entries(b.modelOverride).map(([from, to]) => ({ from, to }))
        : [],
    }
  }
  return {
    defaultMode,
    defaultProviderId: policy?.defaultProviderId || '',
    defaultModel: policy?.defaultModel || '',
    tools,
  }
}

export interface ToolProviderPolicyPanelProps {
  /** 可选：外部传入的服务商列表（如设置页实时编辑中的服务商列表） */
  providers?: ToolProviderOption[]
  /** 可选：外部传入的本地代理实测能力结论 */
  proxyCapabilities?: Partial<Record<SyncToolId, ToolProxyCapability>>
  /** 可选：各 CLI 工具的本机登录检测状态 */
  toolStatuses?: Partial<Record<SyncToolId, { installed: boolean; configured: boolean; configHint: string }>>
  /** 策略保存成功后的通知回调 */
  onSaved?: (res: {
    policy: ToolProviderPolicyConfig
    proxyCapabilities: Partial<Record<SyncToolId, ToolProxyCapability>>
  }) => void
}

/**
 * AI 工具模型服务商双模式策略面板（在「设置 → 模型与健康」与「AI 工具中心」共同复用并保持实时同步）。
 */
export function ToolProviderPolicyPanel({
  providers: propProviders,
  proxyCapabilities: propCapabilities,
  toolStatuses,
  onSaved,
}: ToolProviderPolicyPanelProps) {
  const policyPoll = usePoll<{
    policy?: ToolProviderPolicyConfig
    proxyCapabilities?: Partial<Record<SyncToolId, ToolProxyCapability>>
  }>('api/tools/provider-policy', 60_000)
  const modelsPoll = usePoll<{ providers?: ToolProviderOption[] }>(propProviders ? null : 'api/settings/models', 60_000)

  const [draft, setDraft] = useState<ProviderPolicyDraft>(() => buildPolicyDraft())
  const [dirty, setDirty] = useState(false)
  const [saveErr, setSaveErr] = useState('')
  const { busy, run } = useAction()

  const allProviders = propProviders ?? modelsPoll.d?.providers ?? []
  const enabledProviders = useMemo(() => allProviders.filter(p => p.enabled), [allProviders])
  const mergedCapabilities = useMemo(
    () => ({ ...(policyPoll.d?.proxyCapabilities ?? {}), ...(propCapabilities ?? {}) }),
    [policyPoll.d?.proxyCapabilities, propCapabilities],
  )

  useEffect(() => {
    if (policyPoll.d?.policy && !dirty) {
      setDraft(buildPolicyDraft(policyPoll.d.policy))
    }
  }, [policyPoll.d?.policy, dirty])

  useEffect(() => {
    const onExternalUpdate = () => {
      if (!dirty) void policyPoll.reload()
    }
    window.addEventListener(PROVIDER_POLICY_UPDATED_EVENT, onExternalUpdate)
    return () => window.removeEventListener(PROVIDER_POLICY_UPDATED_EVENT, onExternalUpdate)
  }, [dirty, policyPoll])

  const updateDraft = (updater: (prev: ProviderPolicyDraft) => ProviderPolicyDraft) => {
    setDraft(prev => updater(prev))
    setDirty(true)
    setSaveErr('')
  }

  const setDefaultMode = (mode: ToolProviderMode) => {
    updateDraft(prev => {
      let nextPid = prev.defaultProviderId
      let nextModel = prev.defaultModel
      if (mode === 'third_party' && !nextPid && enabledProviders.length > 0) {
        nextPid = enabledProviders[0]!.id
        nextModel = enabledProviders[0]!.models?.[0]?.id || ''
      }
      return {
        ...prev,
        defaultMode: mode,
        defaultProviderId: nextPid,
        defaultModel: nextModel,
      }
    })
  }

  const updateToolRow = (toolId: SyncToolId, patch: Partial<ToolPolicyRowDraft>) => {
    updateDraft(prev => ({
      ...prev,
      tools: {
        ...prev.tools,
        [toolId]: { ...prev.tools[toolId], ...patch },
      },
    }))
  }

  const savePolicy = async () => {
    setSaveErr('')
    const toolsPayload: Record<string, ToolProviderBinding> = {}
    for (const meta of SYNC_TOOLS) {
      const row = draft.tools[meta.id]
      if (!row || row.choice === 'inherit') continue
      if (row.choice === 'official') {
        toolsPayload[meta.id] = { mode: 'official' }
        continue
      }
      const providerId = row.providerId.trim() || draft.defaultProviderId.trim()
      const modelOverride: Record<string, string> = {}
      for (const pair of row.overrides) {
        const from = pair.from.trim()
        const to = pair.to.trim()
        if ((from && !to) || (!from && to)) {
          setSaveErr(`${meta.label} 的模型映射中存在未填写完整的行，请补全或删除。`)
          return
        }
        if (from && to) modelOverride[from] = to
      }
      toolsPayload[meta.id] = {
        mode: 'third_party',
        ...(providerId ? { providerId } : {}),
        ...(row.model.trim() ? { model: row.model.trim() } : {}),
        ...(Object.keys(modelOverride).length > 0 ? { modelOverride } : {}),
      }
    }

    const payload: ToolProviderPolicyConfig = {
      defaultMode: draft.defaultMode,
      ...(draft.defaultMode === 'third_party' && draft.defaultProviderId.trim()
        ? { defaultProviderId: draft.defaultProviderId.trim() }
        : {}),
      ...(draft.defaultMode === 'third_party' && draft.defaultModel.trim()
        ? { defaultModel: draft.defaultModel.trim() }
        : {}),
      tools: toolsPayload,
    }

    await run(async () => {
      try {
        const res = await put<{
          ok: boolean
          policy: ToolProviderPolicyConfig
          proxyCapabilities: Partial<Record<SyncToolId, ToolProxyCapability>>
        }>('api/tools/provider-policy', payload)
        if (res?.policy) {
          setDraft(buildPolicyDraft(res.policy))
        }
        setDirty(false)
        window.dispatchEvent(new CustomEvent(PROVIDER_POLICY_UPDATED_EVENT))
        onSaved?.(res)
        void policyPoll.reload()
      } catch (err: any) {
        const msg = err?.message || String(err)
        setSaveErr(msg)
        throw err
      }
    }, '已保存 AI 工具服务商双模式策略')
  }

  const defaultProvider = allProviders.find(p => p.id === draft.defaultProviderId)

  return (
    <section className="card ts-card" aria-label="AI 工具模型服务商双模式配置">
      <div className="ts-card__head">
        <div className="ts-card__title">
          <h2>AI 工具模型服务商双模式策略</h2>
          <p className="ts-card__sub">
            为 5 个外部 AI 工具统一或分别指定鉴权与模型通道；独立保存至服务商策略文件，即时生效于后续派发任务。
          </p>
        </div>
        {policyPoll.d?.policy?.updatedAt && (
          <span className="pill">策略更新于 {ago(policyPoll.d.policy.updatedAt) || '刚刚'}</span>
        )}
      </div>

      {policyPoll.err && !policyPoll.d && (
        <div className="ts-notice is-warn">
          读取工具服务商策略接口失败（{policyPoll.err}），当前按默认「官方账号登录」展示，保存前请确认服务端已挂载同步路由。
        </div>
      )}

      <div>
        <div className="field" style={{ marginTop: 0 }}>
          <span>全局默认接入模式</span>
          <small className="hint">未单独覆盖的 AI 工具将默认采用以下模式</small>
        </div>
        <div className="ts-modeseg" role="radiogroup" aria-label="全局默认模型服务商模式">
          <button
            type="button"
            role="radio"
            aria-checked={draft.defaultMode === 'official'}
            className="ts-modebtn"
            onClick={() => setDefaultMode('official')}
          >
            <span className="ts-modebtn__title">
              <span>官方账号登录</span>
              {draft.defaultMode === 'official' && <span className="pill" data-tone="done">当前默认</span>}
            </span>
            <span className="ts-modebtn__desc">
              直接使用各 CLI 工具原生的官方账号 / OAuth 授权与官方额度，平台不注入或覆写其官方地址与密钥。
            </span>
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={draft.defaultMode === 'third_party'}
            className="ts-modebtn"
            onClick={() => setDefaultMode('third_party')}
          >
            <span className="ts-modebtn__title">
              <span>系统三方服务商</span>
              {draft.defaultMode === 'third_party' && <span className="pill" data-tone="run">当前默认</span>}
            </span>
            <span className="ts-modebtn__desc">
              统一使用系统内已配置的第三方兼容模型服务商与密钥，优先通过受控本地代理转发（不可行时自动回退为环境变量 / 原生配置覆写）。
            </span>
          </button>
        </div>
      </div>

      {draft.defaultMode === 'third_party' && (
        <div className="cols">
          <label className="field" style={{ margin: 0 }}>
            <span>全局默认三方服务商</span>
            <small className="hint">供未单独绑定服务商的兼容工具继承</small>
            <select
              aria-label="全局默认三方服务商"
              value={draft.defaultProviderId}
              onChange={e => {
                const pid = e.target.value
                const p = allProviders.find(item => item.id === pid)
                updateDraft(prev => ({
                  ...prev,
                  defaultProviderId: pid,
                  defaultModel: p?.models?.[0]?.id || '',
                }))
              }}
            >
              <option value="">请选择已启用的三方服务商…</option>
              {enabledProviders.map(p => (
                <option key={p.id} value={p.id}>
                  {p.name || p.id}（{p.api}）
                </option>
              ))}
              {draft.defaultProviderId && !enabledProviders.some(p => p.id === draft.defaultProviderId) && (
                <option value={draft.defaultProviderId}>{draft.defaultProviderId}（未启用或未找到）</option>
              )}
            </select>
          </label>
          <label className="field" style={{ margin: 0 }}>
            <span>全局默认模型（可选）</span>
            <small className="hint">需属于所选服务商的模型列表</small>
            <select
              aria-label="全局默认模型"
              value={draft.defaultModel}
              onChange={e => updateDraft(prev => ({ ...prev, defaultModel: e.target.value }))}
            >
              <option value="">不固定（由各工具/工单决定）</option>
              {(defaultProvider?.models || []).filter(m => m.id).map(m => (
                <option key={m.id} value={m.id}>
                  {m.label ? `${m.label}（${m.id}）` : m.id}
                </option>
              ))}
              {draft.defaultModel && !(defaultProvider?.models || []).some(m => m.id === draft.defaultModel) && (
                <option value={draft.defaultModel}>{draft.defaultModel}</option>
              )}
            </select>
          </label>
        </div>
      )}

      <div>
        <div className="field" style={{ marginBottom: 8 }}>
          <span>分工具精细化配置（覆盖全局默认）</span>
          <small className="hint">
            支持按工具单独切换「官方账号登录」或「系统三方服务商」、指定兼容协议的服务商及模型名覆写映射
          </small>
        </div>
        <div className="ts-policy-tools">
          {SYNC_TOOLS.map(meta => {
            const row = draft.tools[meta.id]
            const effectiveMode: ToolProviderMode = row.choice === 'inherit' ? draft.defaultMode : row.choice
            const effectiveProviderId = effectiveMode === 'third_party'
              ? (row.choice === 'third_party' ? row.providerId : draft.defaultProviderId)
              : ''
            const selectedProvider = allProviders.find(p => p.id === row.providerId)
            const effectiveProvider = allProviders.find(p => p.id === effectiveProviderId)
            const isCompat = !effectiveProvider || meta.compatibleApis.includes(effectiveProvider.api)
            const cap = mergedCapabilities[meta.id]
            const strategy = describeStrategyLabel(cap?.preferredStrategy)
            const status = toolStatuses?.[meta.id]

            return (
              <div key={meta.id} className="ts-policy-card">
                <div className="ts-policy-card__head">
                  <div>
                    <b>{meta.label}</b>{' '}
                    <code className="mono meta" style={{ display: 'inline' }}>{meta.id}</code>
                  </div>
                  {status && (
                    <span className="pill" data-tone={status.configured ? 'done' : undefined} title={status.configHint}>
                      {status.configured ? '官方登录已就绪' : '未检出官方配置'}
                    </span>
                  )}
                </div>

                <label className="field" style={{ margin: 0 }}>
                  <span>接入模式</span>
                  <select
                    aria-label={`${meta.label} 接入模式`}
                    value={row.choice}
                    onChange={e => {
                      const nextChoice = e.target.value as 'inherit' | ToolProviderMode
                      if (nextChoice === 'third_party') {
                        const compatProvider = enabledProviders.find(p => meta.compatibleApis.includes(p.api))
                        const fallbackPid = row.providerId
                          || (defaultProvider && meta.compatibleApis.includes(defaultProvider.api) ? defaultProvider.id : compatProvider?.id || '')
                        updateToolRow(meta.id, { choice: 'third_party', providerId: fallbackPid })
                      } else {
                        updateToolRow(meta.id, { choice: nextChoice })
                      }
                    }}
                  >
                    <option value="inherit">
                      跟随全局（{draft.defaultMode === 'official' ? '官方账号登录' : '系统三方服务商'}）
                    </option>
                    <option value="official">官方账号登录</option>
                    <option value="third_party">系统三方服务商</option>
                  </select>
                </label>

                {row.choice === 'third_party' && (
                  <>
                    <label className="field" style={{ margin: 0 }}>
                      <span>绑定三方服务商（兼容：{meta.compatibleApis.join(' / ')}）</span>
                      <select
                        aria-label={`${meta.label} 三方服务商`}
                        value={row.providerId}
                        onChange={e => {
                          const pid = e.target.value
                          const p = allProviders.find(item => item.id === pid)
                          updateToolRow(meta.id, {
                            providerId: pid,
                            model: p?.models?.[0]?.id || '',
                          })
                        }}
                      >
                        <option value="">
                          {draft.defaultProviderId
                            ? `跟随全局默认（${defaultProvider?.name || draft.defaultProviderId}）`
                            : '请选择兼容三方服务商…'}
                        </option>
                        {enabledProviders.map(p => {
                          const compat = meta.compatibleApis.includes(p.api)
                          return (
                            <option key={p.id} value={p.id} disabled={!compat}>
                              {p.name || p.id}（{p.api}{compat ? '' : ' · 协议不兼容'}）
                            </option>
                          )
                        })}
                        {row.providerId && !enabledProviders.some(p => p.id === row.providerId) && (
                          <option value={row.providerId}>{row.providerId}（未启用或不存在）</option>
                        )}
                      </select>
                    </label>

                    <label className="field" style={{ margin: 0 }}>
                      <span>默认模型（可选）</span>
                      <select
                        aria-label={`${meta.label} 默认模型`}
                        value={row.model}
                        onChange={e => updateToolRow(meta.id, { model: e.target.value })}
                      >
                        <option value="">跟随服务商/全局默认</option>
                        {((selectedProvider ?? effectiveProvider)?.models || []).filter(m => m.id).map(m => (
                          <option key={m.id} value={m.id}>
                            {m.label ? `${m.label}（${m.id}）` : m.id}
                          </option>
                        ))}
                        {row.model && !((selectedProvider ?? effectiveProvider)?.models || []).some(m => m.id === row.model) && (
                          <option value={row.model}>{row.model}</option>
                        )}
                      </select>
                    </label>

                    <div className="ts-overrides">
                      <div className="fx fx-between">
                        <span className="meta">模型名覆写映射（modelOverride，可选）</span>
                        <button
                          type="button"
                          className="ts-mini-btn"
                          onClick={() => updateToolRow(meta.id, {
                            overrides: [...row.overrides, { from: '', to: '' }],
                          })}
                        >
                          ＋ 添加映射
                        </button>
                      </div>
                      {row.overrides.map((pair, idx) => (
                        <div key={idx} className="ts-override-row">
                          <input
                            className="mono"
                            aria-label={`${meta.label} 原模型名 ${idx + 1}`}
                            placeholder="官方模型名（如 claude-sonnet-4-5）"
                            value={pair.from}
                            onChange={e => {
                              const next = row.overrides.map((x, j) => (j === idx ? { ...x, from: e.target.value } : x))
                              updateToolRow(meta.id, { overrides: next })
                            }}
                          />
                          <span className="meta">→</span>
                          <input
                            className="mono"
                            aria-label={`${meta.label} 目标模型名 ${idx + 1}`}
                            placeholder="三方模型 ID"
                            value={pair.to}
                            onChange={e => {
                              const next = row.overrides.map((x, j) => (j === idx ? { ...x, to: e.target.value } : x))
                              updateToolRow(meta.id, { overrides: next })
                            }}
                          />
                          <button
                            type="button"
                            className="ghost small danger"
                            aria-label={`删除 ${meta.label} 映射 ${idx + 1}`}
                            onClick={() => {
                              updateToolRow(meta.id, { overrides: row.overrides.filter((_, j) => j !== idx) })
                            }}
                          >
                            ✕
                          </button>
                        </div>
                      ))}
                    </div>
                  </>
                )}

                {row.choice === 'inherit' && draft.defaultMode === 'third_party' && effectiveProvider && !isCompat && (
                  <div className="ts-notice is-warn">
                    <span>
                      全局服务商「{effectiveProvider.name}」协议（{effectiveProvider.api}）与 {meta.id} 不兼容（需 {meta.compatibleApis.join(' / ')}）。
                    </span>
                    <button
                      type="button"
                      className="ts-mini-btn"
                      onClick={() => {
                        const compat = enabledProviders.find(p => meta.compatibleApis.includes(p.api))
                        updateToolRow(meta.id, { choice: 'third_party', providerId: compat?.id || '' })
                      }}
                    >
                      单独指定兼容服务商
                    </button>
                  </div>
                )}

                <div className="ts-policy-card__strategy">
                  <div className="fx fx-between fx-wrap">
                    <b>实际生效方式</b>
                    {effectiveMode === 'official' ? (
                      <span className="pill" data-tone="done">官方账号直连</span>
                    ) : (
                      <span className="pill" data-tone={strategy.tone || 'warn'}>
                        {cap?.preferredStrategy === 'local_mitm_proxy'
                          ? '本地代理转发'
                          : cap?.preferredStrategy === 'native_config_override'
                            ? '原生配置覆写回退'
                            : '环境变量/网关回退'}
                      </span>
                    )}
                  </div>
                  <span>
                    {effectiveMode === 'official'
                      ? `平台将剥离网关环境变量，直接使用本机官方账号/OAuth 授权${meta.id === 'pi' ? '（容器沙箱任务默认仍走私有网关隔离）' : ''}。`
                      : cap?.preferredStrategy === 'local_mitm_proxy'
                        ? `将通过受控本地 MITM 代理转发官方域名请求至「${effectiveProvider?.name || effectiveProviderId || '未选择服务商'}」。`
                        : `将通过受控环境变量 / 网关配置指向「${effectiveProvider?.name || effectiveProviderId || '未选择服务商'}」${cap ? `（${strategy.text}）` : '（尚未运行本地代理实测）'}。`}
                  </span>
                </div>
              </div>
            )
          })}
        </div>
      </div>

      {saveErr && <p className="formerr" role="alert">{saveErr}</p>}

      <div className="ts-actions">
        <button type="button" className="primary" disabled={busy} onClick={() => void savePolicy()}>
          {busy ? '保存中…' : '保存服务商策略'}
        </button>
        {dirty && (
          <button
            type="button"
            className="btn"
            disabled={busy}
            onClick={() => {
              setDraft(buildPolicyDraft(policyPoll.d?.policy))
              setDirty(false)
              setSaveErr('')
            }}
          >
            撤销更改
          </button>
        )}
        {dirty && <span className="meta">有未保存的策略更改</span>}
      </div>
    </section>
  )
}

export function AiToolsPage({ initialTab = 'cli' }: { initialTab?: 'cli' | 'pi-container' }) {
  // The old #/pi bookmark remains usable without polling Podman on the CLI page.
  const [readBackup, setReadBackup] = useState(false)
  const backup = initialTab === 'pi-container' && readBackup
  const s = usePoll<AiToolsStatusResponse>(backup ? 'api/tools/status?includePiContainer=1' : 'api/tools/status', 4000)
  const syncPoll = usePoll<ToolSyncStateResponse>('api/tools/sync/state', 15_000)
  const modelsPoll = usePoll<{ providers?: ToolProviderOption[] }>('api/settings/models', 60_000)
  const { busy, run } = useAction()
  const [tab, setTab] = useState<'cli' | 'pi-container'>(initialTab)
  useEffect(() => {
    setTab(initialTab)
    setReadBackup(false)
  }, [initialTab])

  // CLI 多工具安装控制状态
  const [cliMirrors, setCliMirrors] = useState(true)
  const [pickedVersions, setPickedVersions] = useState<Record<string, string>>({})

  // Pi 容器镜像构建状态（保留全部 Podman 容器构建与开发底座继承能力）
  const [piPick, setPiPick] = useState('')
  const [baseImage, setBaseImage] = useState('')
  const [baseSeeded, setBaseSeeded] = useState(false)
  const [piMirrors, setPiMirrors] = useState(true)

  // R3 跨工具 MCP & SKILL 勾选草稿与预览/同步结果状态
  const [mcpDraft, setMcpDraft] = useState<Record<string, SyncToolId[]>>({})
  const [skillDraft, setSkillDraft] = useState<Record<string, SyncToolId[]>>({})
  const [assignmentsDirty, setAssignmentsDirty] = useState(false)
  const [previewData, setPreviewData] = useState<ToolSyncPreviewResponse | null>(null)
  const [previewOnlyChanged, setPreviewOnlyChanged] = useState(true)
  const [syncResult, setSyncResult] = useState<ToolSyncExecuteResponse | null>(null)

  // R3 本地代理可行性探测状态
  const [probeBusy, setProbeBusy] = useState(false)
  const [probeResult, setProbeResult] = useState<ToolProxyProbeResponse | null>(null)
  const [probeError, setProbeError] = useState('')

  const d = s.d
  const tools = d?.tools ?? []
  const hostPi = d?.piLauncherMode === 'host'
  const activeTab = hostPi ? (backup ? 'pi-container' : 'cli') : tab
  const pi = (hostPi && !backup ? undefined : d?.piContainer) as any
  const job = pi?.job
  const piBuilding = job?.state === 'running'
  const piTarget = piPick || pi?.upgrade || pi?.latest || ''
  const devImages: any[] = pi?.devImages || []

  const anyCliRunning = tools.some(t => t.job?.state === 'running')
  const installedCount = tools.filter(t => t.installed).length
  const upgradableCount = tools.filter(t => Boolean(t.upgrade)).length

  const syncState = syncPoll.d
  const syncTargets = syncState?.tools ?? []
  const syncMcps = syncState?.mcps ?? []
  const syncSkills = syncState?.skills ?? []

  const targetByToolId = useMemo(() => {
    const map: Partial<Record<SyncToolId, ToolSyncTargetSummary>> = {}
    for (const item of syncTargets) {
      map[item.toolId] = item
    }
    return map
  }, [syncTargets])

  const toolStatusBySyncId = useMemo(() => {
    const map: Partial<Record<SyncToolId, { installed: boolean; configured: boolean; configHint: string }>> = {}
    for (const t of tools) {
      const sid = toSyncToolId(t.id)
      if (sid) {
        map[sid] = {
          installed: t.installed,
          configured: t.configured,
          configHint: t.configHint,
        }
      }
    }
    return map
  }, [tools])

  const proxyCapabilities = useMemo(
    () => ({ ...(syncState?.proxyCapabilities ?? {}), ...(probeResult?.capabilities ?? {}) }),
    [syncState?.proxyCapabilities, probeResult?.capabilities],
  )

  useEffect(() => {
    if (pi && !baseSeeded) {
      setBaseImage(pi.base || pi.recommendedBase || '')
      setBaseSeeded(true)
    }
  }, [pi, baseSeeded])

  useEffect(() => {
    if (!syncState || assignmentsDirty) return
    const nextMcps: Record<string, SyncToolId[]> = {}
    for (const m of syncState.mcps ?? []) {
      nextMcps[m.id] = [...(m.tools ?? [])]
    }
    const nextSkills: Record<string, SyncToolId[]> = {}
    for (const sk of syncState.skills ?? []) {
      nextSkills[sk.id] = [...(sk.enabledTools ?? [])]
    }
    setMcpDraft(nextMcps)
    setSkillDraft(nextSkills)
  }, [syncState, assignmentsDirty])

  const checkAll = () => run(async () => {
    await post('api/tools/check', { includePiContainer: !hostPi })
    await s.reload()
  }, hostPi ? '已检查宿主机 AI 工具更新' : '已向 npm 查询全部 AI 工具与容器最新版本')

  const installTool = async (t: AiToolStatusView, chosenVer: string) => {
    const isBinary = t.installKind === 'binary'
    const verWord = isBinary ? '官方最新版' : (chosenVer === 'latest' ? (t.latest ? `最新 (${t.latest})` : 'latest') : chosenVer)
    const actWord = !t.installed ? '安装' : isBinary ? '更新' : (t.upgrade && chosenVer === (t.upgrade || 'latest') ? '升级' : '安装/切换')
    const detailText = isBinary
      ? `确定在宿主机${actWord} ${t.name}（${t.installed ? '执行 agy update 自更新，失败时回退官方安装脚本' : (t.installHint || '通过官方独立二进制安装脚本安装')}）？正在运行中的任务不会中断。`
      : `确定在宿主机全局${actWord} ${t.name}（${t.pkg}@${chosenVer} → ${verWord}）？${cliMirrors ? '优先走国内镜像源并在失败时自动回退官方 npm。' : '直接使用官方 npm 源。'}正在运行中的任务不会中断。`
    const ok = await confirmAction(
      detailText,
      { title: `${actWord} ${t.name}`, okLabel: `开始${actWord}` },
    )
    if (!ok) return
    await run(async () => {
      await post('api/tools/install', { toolId: t.id, version: isBinary ? 'latest' : chosenVer, mirrors: cliMirrors })
      await s.reload()
    }, `已启动后台${actWord} ${t.name}`)
  }

  const toggleMcpTool = (mcpId: string, toolId: SyncToolId) => {
    setMcpDraft(prev => {
      const cur = prev[mcpId] ?? []
      const next = cur.includes(toolId) ? cur.filter(x => x !== toolId) : [...cur, toolId]
      return { ...prev, [mcpId]: next }
    })
    setAssignmentsDirty(true)
  }

  const toggleSkillTool = (skillId: string, toolId: SyncToolId) => {
    setSkillDraft(prev => {
      const cur = prev[skillId] ?? []
      const next = cur.includes(toolId) ? cur.filter(x => x !== toolId) : [...cur, toolId]
      return { ...prev, [skillId]: next }
    })
    setAssignmentsDirty(true)
  }

  const toggleAllForColumn = (toolId: SyncToolId, selectAll: boolean) => {
    setMcpDraft(prev => {
      const next = { ...prev }
      for (const m of syncMcps) {
        const cur = next[m.id] ?? []
        next[m.id] = selectAll
          ? (cur.includes(toolId) ? cur : [...cur, toolId])
          : cur.filter(x => x !== toolId)
      }
      return next
    })
    setSkillDraft(prev => {
      const next = { ...prev }
      for (const sk of syncSkills) {
        const cur = next[sk.id] ?? []
        next[sk.id] = selectAll
          ? (cur.includes(toolId) ? cur : [...cur, toolId])
          : cur.filter(x => x !== toolId)
      }
      return next
    })
    setAssignmentsDirty(true)
  }

  const buildAssignmentBody = (): ToolAssignmentUpdateRequest => ({
    mcps: syncMcps.map(m => ({ id: m.id, tools: mcpDraft[m.id] ?? m.tools ?? [] })),
    skills: syncSkills.map(sk => ({ id: sk.id, enabledTools: skillDraft[sk.id] ?? sk.enabledTools ?? [] })),
  })

  const saveAssignments = () => run(async () => {
    await put<ToolSyncStateResponse>('api/tools/assignments', buildAssignmentBody())
    setAssignmentsDirty(false)
    await syncPoll.reload()
  }, '已保存跨工具 MCP / SKILL 应用勾选')

  const previewSync = () => run(async () => {
    if (assignmentsDirty) {
      await put<ToolSyncStateResponse>('api/tools/assignments', buildAssignmentBody())
      setAssignmentsDirty(false)
    }
    const preview = await post<ToolSyncPreviewResponse>('api/tools/sync/preview', {})
    setPreviewData(preview)
    await syncPoll.reload()
  }, '已生成跨工具配置变更预览（保留原注释与手写条目）')

  const applySync = () => run(async () => {
    if (assignmentsDirty) {
      await put<ToolSyncStateResponse>('api/tools/assignments', buildAssignmentBody())
      setAssignmentsDirty(false)
    }
    const res = await post<ToolSyncExecuteResponse>('api/tools/sync', {})
    setSyncResult(res)
    setPreviewData(null)
    await syncPoll.reload()
    if (!res.ok) {
      toast('部分工具同步异常，请查看结果明细', true)
    }
  })

  const runProxyProbe = async () => {
    if (probeBusy) return
    setProbeBusy(true)
    setProbeError('')
    try {
      const res = await post<ToolProxyProbeResponse>('api/tools/proxy-probe', {})
      setProbeResult(res)
      await syncPoll.reload()
      window.dispatchEvent(new CustomEvent(PROVIDER_POLICY_UPDATED_EVENT))
      toast(`已完成 ${res.results?.length ?? SYNC_TOOLS.length} 个 AI 工具的本地代理可行性实测`)
    } catch (err: any) {
      const msg = err?.message || String(err)
      setProbeError(msg)
      toast(`本地代理实测失败：${msg}`, true)
    } finally {
      setProbeBusy(false)
    }
  }

  const expectedTag = (v: string, base: string) => {
    const devTag = base && base.startsWith('localhost/superagent-dev:') ? base.slice('localhost/superagent-dev:'.length) : ''
    return devTag ? `${v}-dev${devTag}` : v
  }
  const expectedImage = (v: string, base: string) => `${(pi?.image || 'localhost/superagent-pi:1.6.0').split(':')[0]}:${expectedTag(v, base)}`
  const hasExactImage = (v: string, base: string) => (pi?.images || []).some((i: any) => i.tag === expectedTag(v, base))

  const checkPiOnly = () => run(async () => {
    await post('api/pi/check', {})
    await s.reload()
  }, '已检查 Pi 容器镜像更新')

  const buildPi = async (v: string, chosenBase = baseImage) => {
    const baseTip = chosenBase
      ? `将继承开发底座 ${chosenBase.split(':').at(-1)}（保留 ssh、patch 及已装开发组件），约 20–60 秒完成`
      : '不继承开发底座（仅含精简基础镜像）'
    if (!await confirmAction(`构建 Pi ${v} 镜像？${baseTip}，期间不影响正在跑的任务。`, { title: `构建 Pi ${v}`, okLabel: '开始构建' })) return
    await run(async () => {
      await post('api/pi/build', { version: v, baseImage: chosenBase, mirrors: piMirrors })
      await s.reload()
    }, '开始构建 Pi 容器镜像')
  }

  const applyPi = async (image: string, version?: string) => {
    if (!await confirmAction(hostPi ? `将 ${image} 设为备用镜像？这不会改变当前宿主机运行模式。` : `让容器任务改用 ${image}${version ? `（Pi ${version}）` : ''}？正在跑的任务不受影响，回退时切回原镜像即可。`, { title: '切换 Pi 容器镜像', okLabel: '确认切换' })) return
    await run(async () => {
      const r = await post('api/pi/apply', { image })
      toast(hostPi ? '已更新备用镜像，Pi 仍在宿主机运行' : `新容器任务改用 Pi ${r.version}`)
      await s.reload()
    })
  }

  const removePi = async (image: string) => {
    if (!await confirmAction(`删除容器镜像 ${image}？`, { title: '删除镜像', danger: true, okLabel: '删除' })) return
    await run(async () => {
      await post('api/pi/remove', { image })
      await s.reload()
    }, '已删除镜像')
  }

  const currentImgObj = (pi?.images || []).find((i: any) => i.current)
  const visiblePreviewItems = useMemo(() => {
    const items = previewData?.items ?? []
    return previewOnlyChanged ? items.filter(i => i.action !== 'unchanged') : items
  }, [previewData, previewOnlyChanged])

  return (
    <div className="aitools-page">
      <header className="phead">
        <div>
          <h1>AI 工具版本管理</h1>
          <p className="phead__sub">
            统一管理 Claude Code、Codex、Pi CLI、OpenCode、AGY 的版本安装、跨工具 MCP/SKILL 同步、本地代理实测与服务商双模式策略
            {d?.npmPrefix ? <> · 全局目录 <code className="mono">{d.npmPrefix}</code></> : null}
          </p>
        </div>
        <div className="actions">
          <button type="button" className="btn" disabled={!d || busy || anyCliRunning} onClick={checkAll}>
            检查全部更新
          </button>
        </div>
      </header>

      <Loading d={d} err={s.err} />
      {backup && !d && s.err && <button type="button" onClick={() => setReadBackup(false)}>返回宿主机工具</button>}

      {d && (
        <>
          <div className="kpi-strip aitools-kpis" aria-label="工具版本概览">
            <div className="kpi-cell">
              <span>已安装 CLI</span>
              <b>{installedCount}<small className="kpi-den"> / {tools.length}</small></b>
              <small>宿主机直跑引擎</small>
            </div>
            <div className={upgradableCount > 0 ? 'kpi-cell is-warn' : 'kpi-cell'}>
              <span>可升级工具</span>
              <b>{upgradableCount}</b>
              <small>{upgradableCount > 0 ? '已有新版本发布' : '当前均保持最新'}</small>
            </div>
            <div className="kpi-cell">
              <span>跨工具 Library</span>
              <b>{syncMcps.length}<small className="kpi-den"> MCP / {syncSkills.length} SKILL</small></b>
              <small>{syncState?.lastSyncedAt ? `上次同步 ${ago(syncState.lastSyncedAt)}` : '支持 5 工具逐项分发'}</small>
            </div>
            <div className="kpi-cell">
              <span>Pi 运行环境</span>
              <b style={{ fontSize: '1rem' }}>{piLauncherLabel(d.piLauncherMode, d.piSharedEnabled)}</b>
              <small>{hostPi ? <a href="#/devenv">开发环境与共享缓存 →</a>
                : pi?.version ? `镜像 v${pi.version}${pi.upgrade ? ` · 可升级至 ${pi.upgrade}` : ''}` : '镜像版本未确认'}</small>
            </div>
          </div>

          {hostPi && initialTab === 'pi-container' && (
            <div className="headrow">
              <p className="meta">Pi 正在宿主机运行。管理备用镜像不会切换启动方式。</p>
              <button type="button" onClick={() => setReadBackup(!backup)}>
                {backup ? '返回宿主机工具' : '手动读取备用镜像'}
              </button>
            </div>
          )}
          {!hostPi && <Tabs
            value={tab}
            onChange={v => setTab(v as 'cli' | 'pi-container')}
            items={[
              ['cli', 'AI 命令行工具'],
              ['pi-container', 'Pi 容器镜像（Podman）'],
            ]}
          />}

          {activeTab === 'cli' && (
            <section className="aitools-sec" aria-label="AI 命令行工具版本">
              <div className="aitools-toolbar">
                <label className="check" style={{ margin: 0 }}>
                  <input
                    type="checkbox"
                    checked={cliMirrors}
                    disabled={anyCliRunning}
                    onChange={e => setCliMirrors(e.target.checked)}
                  />
                  <span>
                    <b>安装与升级时优先使用国内 npm 镜像源（npmmirror）</b>
                    <small className="hint">如国内源同步延迟或失败将自动回退官方 registry.npmjs.org</small>
                  </span>
                </label>
              </div>

              <div className="aitools-grid">
                {tools.map(t => {
                  const isBinary = t.installKind === 'binary'
                  const chosen = isBinary ? 'latest' : (pickedVersions[t.id] ?? t.upgrade ?? t.latest ?? 'latest')
                  const jobRunning = t.job?.state === 'running'
                  const tone = jobRunning ? 'run' : t.upgrade ? 'warn' : t.installed ? 'done' : ''
                  const badgeText = jobRunning
                    ? '安装中…'
                    : !t.installed
                      ? '未安装'
                      : isBinary
                        ? '已安装（独立二进制）'
                        : t.upgrade
                          ? `可升级 ${t.upgrade}`
                          : '已是最新'
                  const actionLabel = jobRunning
                    ? '执行中…'
                    : !t.installed
                      ? '一键安装'
                      : isBinary
                        ? '一键更新（agy update）'
                        : t.upgrade && chosen === t.upgrade
                          ? `一键升级 ${t.upgrade}`
                          : chosen === 'latest' && t.upgrade
                            ? `一键升级 ${t.upgrade}`
                            : '安装 / 切换版本'

                  return (
                    <article key={t.id} className="card aitool-card">
                      <div className="aitool-card__head">
                        <div className="aitool-card__brand">
                          <i className="aitool-dot" style={{ background: t.color }} aria-hidden="true" />
                          <b>{t.name}</b>
                          <code className="mono meta">{t.bin}</code>
                        </div>
                        <span className="pill" data-tone={tone || undefined}>{badgeText}</span>
                      </div>

                      <p className="meta aitool-card__desc">{hostPi && t.id === 'pi-cli' ? '在宿主机直接运行，使用本机安装的 Pi 命令行工具。' : t.description}</p>

                      <dl className="kvs aitool-card__kvs">
                        <dt>当前版本</dt>
                        <dd>
                          {t.version
                            ? <b className="mono">{t.version}</b>
                            : t.installed
                              ? <span className="warn">{t.versionError || '版本解析异常'}</span>
                              : <span className="meta">尚未安装</span>}
                        </dd>
                        <dt>{isBinary ? '分发方式' : 'npm 最新'}</dt>
                        <dd>
                          {isBinary
                            ? <span className="meta">{t.installHint || '官方独立二进制，支持内置自更新'}</span>
                            : t.latest
                              ? <><span className="mono">{t.latest}</span>{t.latestPublishedAt ? <span className="meta"> · {ago(t.latestPublishedAt)}</span> : null}</>
                              : <span className="meta">—</span>}
                        </dd>
                        <dt>{isBinary ? '命令路径' : '包名与路径'}</dt>
                        <dd>
                          <span className="mono aitool-card__path" title={t.binPath || t.pkg}>{t.binPath || t.pkg}</span>
                        </dd>
                        <dt>本地认证</dt>
                        <dd>
                          {t.configured
                            ? <span className="pill" data-tone="done">已检测本地配置</span>
                            : <span className="meta" title={t.configHint}>未初始化（{t.configHint}）</span>}
                        </dd>
                      </dl>

                      {t.compat && (
                        <div className="aitool-compat">
                          <code className="mono aitool-compat__cmd">{t.compat.invocation}</code>
                          <span className="aitool-compat__meta">
                            协议：{t.compat.outputProtocol}
                            {t.compat.thinkingParam ? ` · 思考：${t.compat.thinkingParam}` : ''}
                            {t.compat.supportsResume ? ' · 支持续接' : ''}
                            {t.compat.supportsFork ? ' · 支持分叉' : ''}
                            {t.compat.supportsStdinPrompt ? ' · 超长提示走 stdin' : ''}
                          </span>
                          {t.compat.permissionMapping?.bypassPermissions && (
                            <span className="aitool-compat__meta mono">
                              完全权限：{t.compat.permissionMapping.bypassPermissions}
                            </span>
                          )}
                        </div>
                      )}

                      {t.registryError && <p className="warn" style={{ margin: '4px 0 0' }}>{t.registryError}</p>}

                      <div className="aitool-card__ctrl">
                        {isBinary ? (
                          <div className="aitool-binary-tag mono" title={t.installHint}>
                            {t.installed ? 'agy update / 官方脚本' : '官方二进制脚本安装'}
                          </div>
                        ) : (
                          <select
                            aria-label={`${t.name} 目标版本`}
                            value={chosen}
                            disabled={busy || anyCliRunning}
                            onChange={e => setPickedVersions(prev => ({ ...prev, [t.id]: e.target.value }))}
                          >
                            <option value="latest">latest{t.latest ? `（最新 ${t.latest}）` : ''}</option>
                            {t.releases.map(r => (
                              <option key={r.version} value={r.version}>
                                {r.version}
                                {r.version === t.version ? '（当前）' : ''}
                                {r.version === t.latest ? '（最新）' : ''}
                              </option>
                            ))}
                          </select>
                        )}
                        <button
                          type="button"
                          className={t.upgrade || !t.installed ? 'primary' : 'btn'}
                          disabled={busy || anyCliRunning}
                          onClick={() => void installTool(t, chosen)}
                        >
                          {actionLabel}
                        </button>
                      </div>

                      {t.job && (
                        <div className="aitool-job">
                          <div className="fx fx-between" style={{ marginBottom: 4 }}>
                            <span className="meta">
                              任务 <code className="mono">{t.pkg}@{t.job.targetVersion}</code>：
                              {t.job.state === 'running'
                                ? `执行中（开始于 ${ago(t.job.startedAt)}）`
                                : t.job.state === 'done'
                                  ? `完成 ${ago(t.job.endedAt)}${t.job.installedVersion ? ` · 当前 ${t.job.installedVersion}` : ''}`
                                  : <span className="warn">失败：{t.job.error}</span>}
                            </span>
                          </div>
                          <pre className="aitool-log">{t.job.log.slice(-24).join('\n') || (isBinary ? '准备执行安装/更新脚本…' : '准备执行 npm install…')}</pre>
                        </div>
                      )}
                    </article>
                  )
                })}
              </div>

              <div className="ts-stack">
                {/* 1. 跨工具同步矩阵（MCP & SKILL） */}
                <section className="card ts-card" aria-label="跨工具同步矩阵（MCP & SKILL）">
                  <div className="ts-card__head">
                    <div className="ts-card__title">
                      <h2>跨工具同步矩阵（MCP &amp; SKILL）</h2>
                      <p className="ts-card__sub">
                        参考 Magpie 统一 Library + 分发模式：将平台内已接入的 MCP 服务器与 SKILL 技能库按需勾选分发到 5 个 AI 工具原生配置中。
                      </p>
                    </div>
                    <div className="ts-actions">
                      <button
                        type="button"
                        className="btn"
                        disabled={busy || !assignmentsDirty}
                        onClick={() => void saveAssignments()}
                      >
                        保存勾选
                      </button>
                      <button
                        type="button"
                        className="btn"
                        disabled={busy}
                        onClick={() => void previewSync()}
                      >
                        预览配置变更
                      </button>
                      <button
                        type="button"
                        className="primary"
                        disabled={busy}
                        onClick={() => void applySync()}
                      >
                        立即同步到各工具
                      </button>
                    </div>
                  </div>

                  <div className="ts-notice">
                    <span>
                      受管条目安全承诺：仅增删改由 Ghosyn 勾选并记录在受管清单中的 MCP / SKILL；写入前自动生成{' '}
                      <code className="mono">.ghosyn.bak</code> 备份，保留原有 JSONC/TOML 注释与用户手写配置，且始终保护 Pi 内置{' '}
                      <code className="mono">superagent</code> 服务。
                    </span>
                    {assignmentsDirty && <span className="pill" data-tone="human">有未保存勾选</span>}
                  </div>

                  {syncPoll.err && !syncPoll.d ? (
                    <div className="ts-notice is-warn">
                      无法获取跨工具同步状态（{syncPoll.err}），请确认服务端跨工具同步路由已启用。
                    </div>
                  ) : (
                    <div className="ts-matrix-wrap">
                      <table className="ts-matrix">
                        <thead>
                          <tr>
                            <th>
                              <div>MCP 服务 / SKILL 条目</div>
                              <small className="hint" style={{ margin: '3px 0 0' }}>
                                管理源：<a href="#/settings/mcp">外部 MCP 设置</a> · <a href="#/memory">技能库</a>
                              </small>
                            </th>
                            {SYNC_TOOLS.map(meta => {
                              const target = targetByToolId[meta.id]
                              const status = toolStatusBySyncId[meta.id]
                              return (
                                <th key={meta.id}>
                                  <div className="ts-toolcol">
                                    <span className="ts-toolcol__name">{meta.shortLabel}</span>
                                    <code className="mono ts-toolcol__id">{meta.id}</code>
                                    <div className="ts-toolcol__badges">
                                      {target && (
                                        <span
                                          className="pill"
                                          data-tone={target.pathDetected ? 'done' : undefined}
                                          title={`MCP: ${target.mcpPath}\nSKILL: ${target.skillsDir}`}
                                        >
                                          {target.pathDetected ? `已探测 ${target.mcpFormat.toUpperCase()}` : `待创建 ${target.mcpFormat.toUpperCase()}`}
                                        </span>
                                      )}
                                      {status && (
                                        <span
                                          className="pill"
                                          data-tone={status.configured ? 'done' : undefined}
                                          title={status.configHint}
                                        >
                                          {status.configured ? '官方登录就绪' : '未检出官方配置'}
                                        </span>
                                      )}
                                      {target?.warning && (
                                        <span className="pill" data-tone="bad" title={target.warning}>路径告警</span>
                                      )}
                                    </div>
                                    <div className="ts-toolcol__ops">
                                      <button
                                        type="button"
                                        className="ts-mini-btn"
                                        aria-label={`${meta.id} 全选`}
                                        onClick={() => toggleAllForColumn(meta.id, true)}
                                      >
                                        全选
                                      </button>
                                      <button
                                        type="button"
                                        className="ts-mini-btn"
                                        aria-label={`${meta.id} 清空`}
                                        onClick={() => toggleAllForColumn(meta.id, false)}
                                      >
                                        清空
                                      </button>
                                    </div>
                                  </div>
                                </th>
                              )
                            })}
                          </tr>
                        </thead>
                        <tbody>
                          <tr className="ts-group-row">
                            <td colSpan={6}>MCP 服务器（{syncMcps.length} 项）</td>
                          </tr>
                          {syncMcps.length === 0 ? (
                            <tr>
                              <td colSpan={6}>
                                <span className="meta">
                                  暂无外部 MCP 服务，请先在 <a href="#/settings/mcp">设置 → 外部 MCP</a> 添加。
                                </span>
                              </td>
                            </tr>
                          ) : (
                            syncMcps.map(mcp => {
                              const checkedTools = mcpDraft[mcp.id] ?? mcp.tools ?? []
                              return (
                                <tr key={`mcp-${mcp.id}`}>
                                  <td>
                                    <div className="ts-itemcell">
                                      <div className="ts-itemcell__top">
                                        <b>{mcp.name || mcp.id}</b>
                                        <code className="mono meta" style={{ display: 'inline' }}>{mcp.id}</code>
                                        <span className="tag">{mcp.transport}</span>
                                        {!mcp.enabled && <span className="tag" data-tone="human">已停用（不同步）</span>}
                                      </div>
                                    </div>
                                  </td>
                                  {SYNC_TOOLS.map(meta => {
                                    const checked = checkedTools.includes(meta.id)
                                    const managed = Boolean(targetByToolId[meta.id]?.managedMcpIds.includes(mcp.id))
                                    const unsaved = checked !== (mcp.tools ?? []).includes(meta.id)
                                    return (
                                      <td key={meta.id} className="ts-checkcell">
                                        <label className="ts-checkwrap">
                                          <input
                                            type="checkbox"
                                            aria-label={`MCP ${mcp.name || mcp.id} 应用到 ${meta.id}`}
                                            checked={checked}
                                            onChange={() => toggleMcpTool(mcp.id, meta.id)}
                                          />
                                          {unsaved ? (
                                            <span className="ts-syncstate is-pending">待保存</span>
                                          ) : managed ? (
                                            <span className="ts-syncstate is-managed">已受管</span>
                                          ) : null}
                                        </label>
                                      </td>
                                    )
                                  })}
                                </tr>
                              )
                            })
                          )}

                          <tr className="ts-group-row">
                            <td colSpan={6}>SKILL 技能库（{syncSkills.length} 项）</td>
                          </tr>
                          {syncSkills.length === 0 ? (
                            <tr>
                              <td colSpan={6}>
                                <span className="meta">
                                  暂无 SKILL 技能，请先在 <a href="#/memory">记忆与自进化 → 技能库</a> 创建或启用。
                                </span>
                              </td>
                            </tr>
                          ) : (
                            syncSkills.map(skill => {
                              const checkedTools = skillDraft[skill.id] ?? skill.enabledTools ?? []
                              return (
                                <tr key={`skill-${skill.id}`}>
                                  <td>
                                    <div className="ts-itemcell">
                                      <div className="ts-itemcell__top">
                                        <b>{skill.name}</b>
                                        <code className="mono meta" style={{ display: 'inline' }}>{skill.slug}</code>
                                        <span className="tag">{skill.scope}</span>
                                        {!skill.enabled && <span className="tag" data-tone="human">已停用（不同步）</span>}
                                      </div>
                                      {skill.description && (
                                        <span className="ts-itemcell__desc">{skill.description}</span>
                                      )}
                                    </div>
                                  </td>
                                  {SYNC_TOOLS.map(meta => {
                                    const checked = checkedTools.includes(meta.id)
                                    const managed = Boolean(targetByToolId[meta.id]?.managedSkillSlugs.includes(skill.slug))
                                    const unsaved = checked !== (skill.enabledTools ?? []).includes(meta.id)
                                    return (
                                      <td key={meta.id} className="ts-checkcell">
                                        <label className="ts-checkwrap">
                                          <input
                                            type="checkbox"
                                            aria-label={`SKILL ${skill.name} 应用到 ${meta.id}`}
                                            checked={checked}
                                            onChange={() => toggleSkillTool(skill.id, meta.id)}
                                          />
                                          {unsaved ? (
                                            <span className="ts-syncstate is-pending">待保存</span>
                                          ) : managed ? (
                                            <span className="ts-syncstate is-managed">已受管</span>
                                          ) : null}
                                        </label>
                                      </td>
                                    )
                                  })}
                                </tr>
                              )
                            })
                          )}
                        </tbody>
                      </table>
                    </div>
                  )}

                  {syncTargets.length > 0 && (
                    <div className="ts-cap-grid" aria-label="原生配置文件路径探测摘要">
                      {syncTargets.map(target => (
                        <div key={target.toolId} className="ts-cap-card">
                          <div className="ts-cap-card__head">
                            <b>{SYNC_TOOL_META_BY_ID[target.toolId]?.shortLabel || target.toolId}</b>
                            <span className="pill" data-tone={target.pathDetected ? 'done' : undefined}>
                              {target.pathDetected ? '配置路径已探测' : '目录待首次同步创建'}
                            </span>
                          </div>
                          <div className="ts-cap-card__meta">
                            <span>MCP：<code className="mono">{target.mcpPath}</code></span>
                            <span>SKILL：<code className="mono">{target.skillsDir}</code></span>
                          </div>
                          <div className="ts-cap-card__meta">
                            <span>已受管 MCP：{target.managedMcpIds.length} 项</span>
                            <span>已受管 SKILL：{target.managedSkillSlugs.length} 项</span>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}

                  {previewData && (
                    <div className="ts-preview-box" aria-label="配置变更 Diff 预览">
                      <div className="fx fx-between fx-wrap">
                        <div>
                          <b>配置变更预览（保留原注释与非受管条目）</b>
                          <span className="meta">
                            共检查 {previewData.items.length} 项，其中 {previewData.items.filter(i => i.action !== 'unchanged').length} 项将产生文件变更
                          </span>
                        </div>
                        <div className="ts-actions">
                          <label className="check" style={{ margin: 0, padding: 0, minHeight: 28 }}>
                            <input
                              type="checkbox"
                              checked={previewOnlyChanged}
                              onChange={e => setPreviewOnlyChanged(e.target.checked)}
                            />
                            <span>仅看有变更项</span>
                          </label>
                          <button type="button" className="ghost small" onClick={() => setPreviewData(null)}>收起预览</button>
                        </div>
                      </div>

                      {previewData.warnings.length > 0 && (
                        <div className="ts-notice is-warn">
                          {previewData.warnings.join('；')}
                        </div>
                      )}

                      {visiblePreviewItems.length === 0 ? (
                        <p className="meta" style={{ margin: 0 }}>所有勾选配置与各工具当前原生文件已完全一致，无待写入变更。</p>
                      ) : (
                        visiblePreviewItems.map((item, idx) => (
                          <div key={`${item.toolId}-${item.kind}-${item.targetPath}-${idx}`} className="ts-preview-item">
                            <div className="ts-preview-item__head">
                              <div className="fx fx-wrap">
                                <span className="tag">{item.toolId}</span>
                                <span className="tag">{item.kind === 'mcp' ? 'MCP 配置' : 'SKILL 文件'}</span>
                                <span
                                  className="pill"
                                  data-tone={
                                    item.action === 'error'
                                      ? 'bad'
                                      : item.action === 'delete'
                                        ? 'human'
                                        : item.action === 'unchanged'
                                          ? undefined
                                          : 'done'
                                  }
                                >
                                  {item.action === 'create'
                                    ? '新建'
                                    : item.action === 'update'
                                      ? '更新'
                                      : item.action === 'delete'
                                        ? '清理受管'
                                        : item.action === 'error'
                                          ? '语法报错'
                                          : '无变更'}
                                </span>
                                <code className="mono meta" style={{ display: 'inline' }}>{item.targetPath}</code>
                              </div>
                              <div className="fx fx-wrap">
                                {item.added.length > 0 && <span className="meta">写入：{item.added.join('、')}</span>}
                                {item.removed.length > 0 && <span className="warn meta">移除受管：{item.removed.join('、')}</span>}
                              </div>
                            </div>
                            {item.error && <p className="warn" style={{ margin: 0 }}>{item.error}</p>}
                            {item.diff && <pre className="ts-diff">{item.diff}</pre>}
                          </div>
                        ))
                      )}
                    </div>
                  )}

                  {syncResult && (
                    <div
                      className={`ts-result-box ${syncResult.ok ? '' : 'ts-notice is-warn'}`}
                      aria-label="跨工具同步结果明细"
                    >
                      <div className="fx fx-between fx-wrap">
                        <div>
                          <b>{syncResult.ok ? '跨工具同步已完成' : '跨工具同步部分失败'}</b>
                          <span className="meta">
                            同步时间：{syncResult.syncedAt} · 已保护非受管手写配置，覆盖旧文件前均已生成 <code className="mono">.ghosyn.bak</code> 备份
                          </span>
                        </div>
                        <button type="button" className="ghost small" onClick={() => setSyncResult(null)}>关闭提示</button>
                      </div>
                      <div className="ts-cap-grid">
                        {syncResult.results.map(r => (
                          <div key={r.toolId} className="ts-cap-card">
                            <div className="ts-cap-card__head">
                              <b>{r.toolId}</b>
                              <span className="pill" data-tone={r.ok ? 'done' : 'bad'}>
                                {r.ok ? '同步成功' : '同步失败'}
                              </span>
                            </div>
                            <div className="ts-cap-card__meta">
                              <span>MCP：{r.mcpUpdated ? '已更新配置' : '无变更'}</span>
                              <span>写入 SKILL：{r.skillsWritten.length ? r.skillsWritten.join('、') : '0'}</span>
                              <span>清理受管 SKILL：{r.skillsRemoved.length ? r.skillsRemoved.join('、') : '0'}</span>
                            </div>
                            {r.backupPaths.length > 0 && (
                              <div className="ts-cap-card__meta">
                                <span>备份路径：<code className="mono">{r.backupPaths.join('，')}</code></span>
                              </div>
                            )}
                            {r.error && <p className="warn" style={{ margin: 0 }}>{r.error}</p>}
                            {r.warnings.length > 0 && !r.error && (
                              <p className="meta" style={{ margin: 0 }}>{r.warnings.join('；')}</p>
                            )}
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </section>

                {/* 2. 本地代理转发可行性实测与生效策略 */}
                <section className="card ts-card" aria-label="本地代理转发可行性实测与生效策略">
                  <div className="ts-card__head">
                    <div className="ts-card__title">
                      <h2>本地代理转发可行性实测与生效策略</h2>
                      <p className="ts-card__sub">
                        实测各 AI CLI 是否支持通过本地受控 TLS MITM 代理拦截官方 API 域名并转发至三方服务商；不可行时自动回退为环境变量 / 原生网关配置覆写。
                      </p>
                    </div>
                    <div className="ts-actions">
                      <button
                        type="button"
                        className="primary"
                        disabled={probeBusy}
                        onClick={() => void runProxyProbe()}
                      >
                        {probeBusy ? '实测探测中…' : '运行本地代理转发测试'}
                      </button>
                    </div>
                  </div>

                  {probeError && (
                    <div className="ts-notice is-err" role="alert">
                      本地代理可行性探测失败：{probeError}
                    </div>
                  )}

                  <div className="ts-cap-grid">
                    {SYNC_TOOLS.map(meta => {
                      const cap = proxyCapabilities[meta.id]
                      const st = describeStrategyLabel(cap?.preferredStrategy)
                      return (
                        <article key={meta.id} className="ts-cap-card">
                          <div className="ts-cap-card__head">
                            <div>
                              <b>{meta.shortLabel}</b>{' '}
                              <code className="mono meta" style={{ display: 'inline' }}>{meta.id}</code>
                            </div>
                            <span className="pill" data-tone={st.tone || undefined}>
                              {cap ? st.text : '尚未实测'}
                            </span>
                          </div>
                          <div className="ts-cap-card__meta">
                            <span>MITM 本地代理：{cap ? (cap.mitmSupported ? '支持' : '不支持') : '待测'}</span>
                            <span>BaseURL 回退：{cap ? (cap.baseUrlEnvSupported ? '支持' : '不支持') : '待测'}</span>
                          </div>
                          <p className="ts-cap-card__reason">
                            {cap?.reason || '点击右上角「运行本地代理转发测试」，在受控隔离环境下实测该工具的 TLS CA 信任与网关回退能力。'}
                          </p>
                          <div className="ts-cap-card__meta">
                            <span>
                              测试时间：{cap?.testedAt ? `${ago(cap.testedAt)}（${cap.testedAt}）` : '未测试'}
                            </span>
                          </div>
                        </article>
                      )
                    })}
                  </div>

                  {probeResult && (
                    <div className="ts-probe-details" aria-label="本次代理转发实测明细">
                      <div className="fx fx-between fx-wrap">
                        <b>本次实测明细（测试时间：{probeResult.testedAt}）</b>
                        <span className="pill" data-tone={probeResult.ok ? 'done' : 'human'}>
                          {probeResult.ok ? '全部工具探测完成' : '存在需回退/未安装工具'}
                        </span>
                      </div>
                      {probeResult.results.map(res => (
                        <div key={res.toolId} className="ts-probe-row">
                          <div>
                            <b>{res.toolId}</b>
                            <div className="meta">
                              {res.installed ? `已安装${res.binPath ? `（${res.binPath}）` : ''}` : '未安装（使用通道模拟探测）'}
                            </div>
                          </div>
                          <div className="ts-probe-chan">
                            <b>通道 A：本地 MITM 代理（{res.mitmChannel.ok ? '通过' : '未通过'}）</b>
                            <span>
                              拦截转发：{res.mitmChannel.intercepted ? '已拦截官方域名' : '未触发拦截'} · 耗时 {res.mitmChannel.latencyMs}ms
                              {res.mitmChannel.upstreamModel ? ` · 模型 ${res.mitmChannel.upstreamModel}` : ''}
                            </span>
                            {res.mitmChannel.error && <span className="warn">{res.mitmChannel.error}</span>}
                          </div>
                          <div className="ts-probe-chan">
                            <b>通道 B：BaseURL 网关回退（{res.baseUrlChannel.ok ? '通过' : '未通过'}）</b>
                            <span>
                              网关可达：{res.baseUrlChannel.gatewayReached ? '直达本地网关' : '未达网关'} · 耗时 {res.baseUrlChannel.latencyMs}ms
                            </span>
                            {res.baseUrlChannel.error && <span className="warn">{res.baseUrlChannel.error}</span>}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </section>

                {/* 3. 模型服务商双模式策略配置（与设置页联动共用） */}
                <ToolProviderPolicyPanel
                  providers={modelsPoll.d?.providers}
                  proxyCapabilities={proxyCapabilities}
                  toolStatuses={toolStatusBySyncId}
                  onSaved={() => { void syncPoll.reload() }}
                />
              </div>
            </section>
          )}

          {activeTab === 'pi-container' && (
            <section className="aitools-sec" aria-label="Pi 容器镜像管理">
              {!pi ? (
                <Empty>当前环境未启用 Podman Pi 容器镜像管理（主机直跑 CLI 仍可正常使用）。</Empty>
              ) : (
                <>
                  <p className="meta" style={{ marginTop: 4 }}>
                    隔离容器沙箱任务运行在装有 Pi 的 Podman 镜像里；构建新版时会自动继承当前开发环境底座，保留 ssh、patch、Python/uv 与系统工具链。
                  </p>

                  <div className="card">
                    <div className="headrow">
                      <h2>{hostPi ? '备用容器镜像' : '当前容器镜像'}</h2>
                      <button type="button" disabled={busy} onClick={checkPiOnly}>刷新容器检查</button>
                    </div>
                    <dl className="kvs">
                      <dt>Pi 版本</dt>
                      <dd>{pi.version ? <b className="mono">{pi.version}</b> : <span className="warn">{pi.versionError || '未知'}</span>}</dd>
                      <dt>{hostPi ? '已选镜像' : '在用镜像'}</dt>
                      <dd className="mono aitool-card__path">{pi.image}</dd>
                      <dt>开发底座</dt>
                      <dd>
                        {pi.base
                          ? <span className="mono">{describeDevBrief(pi.base, currentImgObj?.features, currentImgObj?.packages)}</span>
                          : <span className="warn">未基于开发环境构建（缺少完整开发工具链）</span>}
                      </dd>
                      <dt>npm 最新</dt>
                      <dd>{pi.latest || '—'}{pi.latestPublishedAt ? `，发布于 ${ago(pi.latestPublishedAt)}` : ''}</dd>
                      <dt>上次检查</dt>
                      <dd>{ago(pi.checkedAt) || '—'}</dd>
                    </dl>
                    {pi.registryError && <p className="warn">{pi.registryError}</p>}
                    {pi.imagesError && <p className="warn">{pi.imagesError}</p>}
                  </div>

                  {!pi.base && pi.recommendedBase && !piBuilding && (
                    <div className="alert" data-lv="warn">
                      已选容器镜像缺少开发环境底座，本机保留了开发镜像 <b className="mono">{pi.recommendedBase.split(':').at(-1)}</b>。
                      下方已自动选中该底座，点「构建」约 20 秒即可恢复完整开发环境（或前往 <a href="#/devenv"><b>共享开发环境 →</b></a>）。
                    </div>
                  )}

                  {pi.upgrade && !piBuilding && (
                    <a
                      className="alert"
                      data-lv="info"
                      href="#/tools"
                      onClick={e => {
                        e.preventDefault()
                        const b = pi.base || pi.recommendedBase || ''
                        if (hasExactImage(pi.upgrade, b)) void applyPi(expectedImage(pi.upgrade, b), pi.upgrade)
                        else void buildPi(pi.upgrade, b)
                      }}
                    >
                      有新版本 Pi {pi.upgrade}（所选镜像 {pi.version}）。
                      {hasExactImage(pi.upgrade, pi.base || pi.recommendedBase || '')
                        ? '对应开发环境镜像已构建好，点此选择镜像。'
                        : '点此保留开发环境并构建新镜像。'}
                    </a>
                  )}

                  <div className="card">
                    <h2>构建新 Pi 容器镜像</h2>
                    <p className="meta">按选中 Pi 版本与开发底座构建隔离容器镜像，完成会自动验证 <span className="mono">pi --version</span> 与全部内置扩展。</p>
                    <div className="cols">
                      <label className="field">
                        <span>Pi 版本</span>
                        <select value={piTarget} onChange={e => setPiPick(e.target.value)} disabled={piBuilding}>
                          {(pi.releases || []).map((r: any) => (
                            <option key={r.version} value={r.version}>
                              {r.version}{r.version === pi.latest ? '（最新）' : ''}{r.version === pi.version ? '（在用）' : ''}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label className="field">
                        <span>开发环境底座（推荐继承，避免丢失 ssh 与开发包）</span>
                        <select value={baseImage} onChange={e => setBaseImage(e.target.value)} disabled={piBuilding}>
                          {devImages.map((dev: any) => (
                            <option key={dev.image} value={dev.image}>
                              {dev.tag}（{dev.size}{dev.features?.length ? ` · ${dev.features.map((f: string) => FEATURE_WORD[f] || f).join('/')}` : ''}{dev.packages?.length ? ` · +${dev.packages.length}包` : ''}{dev.image === pi.base ? ' · 在用' : ''}）
                            </option>
                          ))}
                          <option value="">不继承开发底座（精简基础镜像，仅含基础 CLI/SSH）</option>
                        </select>
                      </label>
                    </div>
                    <label className="check">
                      <input type="checkbox" checked={piMirrors} disabled={piBuilding} onChange={e => setPiMirrors(e.target.checked)} />
                      <span>
                        <b>构建时优先用国内镜像源（npmmirror / 阿里云）</b>
                        <small className="hint">遇网络断连或镜像延迟会自动重试并回退官方 npm 源</small>
                      </span>
                    </label>
                    <div className="actions">
                      <button
                        type="button"
                        className="primary"
                        disabled={busy || piBuilding || !piTarget || expectedImage(piTarget, baseImage) === pi.image}
                        onClick={() => void buildPi(piTarget, baseImage)}
                      >
                        {piBuilding ? '构建中…' : `构建 ${piTarget ? expectedTag(piTarget, baseImage) : ''}`}
                      </button>
                    </div>
                    {job && (
                      <div className="aitool-job">
                        <p className="meta">
                          Pi {job.version}（<span className="mono">{job.image}</span>）：
                          {job.state === 'running'
                            ? `构建中，已开始 ${ago(job.startedAt)}`
                            : job.state === 'done'
                              ? `构建完成 ${ago(job.endedAt)}`
                              : <span className="warn">失败：{job.error}</span>}
                        </p>
                        <pre className="aitool-log">{job.log.slice(-40).join('\n') || '…'}</pre>
                        {job.state === 'done' && job.image !== pi.image && (
                          <button type="button" className="primary" style={{ marginTop: 8 }} disabled={busy} onClick={() => void applyPi(job.image, job.version)}>
                            {hostPi ? '备用镜像设为' : '让新容器任务改用'} {job.image.split(':').at(-1)}
                          </button>
                        )}
                      </div>
                    )}
                  </div>

                  <h2>本机 Pi 容器镜像</h2>
                  {(pi.images || []).map((i: any) => (
                    <div className="row row--split" key={i.image}>
                      <div className="aitool-imginfo">
                        <div>
                          <b className="mono">{i.tag}</b>
                          {i.current && <span className="pill" data-tone="done" style={{ marginLeft: 8 }}>{hostPi ? '已选备用' : '当前在用'}</span>}
                        </div>
                        <div className="meta">
                          Pi {i.version || '未知'} · {describeDevBrief(i.base, i.features, i.packages)} · {i.size} · {ago(i.createdAt)}
                        </div>
                      </div>
                      {!i.current && (
                        <div className="actions">
                          <button type="button" disabled={busy || piBuilding} onClick={() => void applyPi(i.image, i.version)}>{hostPi ? '设为备用镜像' : '切换到这个'}</button>
                          <button type="button" className="ghost danger" disabled={busy} onClick={() => void removePi(i.image)}>删除</button>
                        </div>
                      )}
                    </div>
                  ))}
                  {!(pi.images || []).length && <Empty>本机没有 superagent-pi 镜像。</Empty>}
                </>
              )}
            </section>
          )}
        </>
      )}
    </div>
  )
}
