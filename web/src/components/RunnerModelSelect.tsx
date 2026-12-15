/**
 * 执行器感知的模型选择器组件（统一用于发任务 / GY 智能体上下文 / 工单换模 / 能力中心派单）：
 * - 按选中执行器自动展示原生/本机可用模型（如 OpenCode 本机默认与免费模型、Claude / Codex / AGY 推荐模型）；
 * - 同时列出控制台已启用网关模型（g1/* 等）；
 * - 对非 Pi 执行器额外支持「自定义模型 ID…」手填与一键恢复预设。
 */
import { useEffect, useMemo, useState } from 'react'
import type { ConsoleModelOption, RunnerDescriptor } from '../../../src/shared/api-types.ts'
import { engineMeta } from '../engine-meta'
import { Icon } from '../icons'
import '../styles/boost-features.css'

export interface RunnerModelSelectProps {
  runnerId: string
  runners: readonly RunnerDescriptor[]
  gatewayModels: readonly ConsoleModelOption[]
  defaultGatewayModel?: string
  value: string
  onChange: (next: string) => void
  disabled?: boolean
  defaultLabel?: string
  ariaLabel?: string
  compact?: boolean
  className?: string
}

export function RunnerModelSelect({
  runnerId,
  runners,
  gatewayModels,
  defaultGatewayModel,
  value,
  onChange,
  disabled = false,
  defaultLabel,
  ariaLabel = '选择模型',
  compact = false,
  className,
}: RunnerModelSelectProps) {
  const isScript = runnerId === 'script'
  const isPi = runnerId === 'pi'
  const selectedRunner = runners.find(r => r.id === runnerId)
  const recommended = selectedRunner?.recommendedModels ?? []
  const runnerShort = runnerId ? engineMeta(runnerId).short : '引擎'

  const presetIds = useMemo(() => {
    const set = new Set<string>()
    for (const r of recommended) set.add(r.id)
    for (const g of gatewayModels) set.add(g.ref)
    return set
  }, [recommended, gatewayModels])

  const [customMode, setCustomMode] = useState(false)
  const isCustomVal = Boolean(value && !isPi && !isScript && !presetIds.has(value))
  const showCustomInput = !isPi && !isScript && (customMode || isCustomVal)

  useEffect(() => {
    if (!value) setCustomMode(false)
  }, [runnerId, value])

  if (isScript) {
    return (
      <div className={`sa-modelsel${compact ? ' is-compact' : ''}${className ? ` ${className}` : ''}`}>
        <select aria-label={ariaLabel} value="" disabled>
          <option value="">{defaultLabel || '脚本执行器不使用模型'}</option>
        </select>
      </div>
    )
  }

  const fallbackDefault = isPi
    ? `默认模型${defaultGatewayModel ? `（${defaultGatewayModel}）` : ''}`
    : (runnerId ? `${runnerShort} 默认模型` : '默认（跟随全局或引擎配置）')

  return (
    <div className={`sa-modelsel${compact ? ' is-compact' : ''}${className ? ` ${className}` : ''}`}>
      <select
        aria-label={ariaLabel}
        disabled={disabled}
        value={showCustomInput ? '__custom__' : value}
        onChange={e => {
          const v = e.target.value
          if (v === '__custom__') {
            setCustomMode(true)
            return
          }
          setCustomMode(false)
          onChange(v)
        }}
      >
        <option value="">{defaultLabel || fallbackDefault}</option>
        {!isPi && recommended.length > 0 && (
          <optgroup label={`${runnerShort} 本机/原生模型`}>
            {recommended.map(m => (
              <option key={m.id} value={m.id}>
                {m.label}{m.alias && m.alias !== m.id ? ` (${m.alias})` : ''}
              </option>
            ))}
          </optgroup>
        )}
        {gatewayModels.length > 0 && (
          <optgroup label="已配置网关模型">
            {gatewayModels.map(m => (
              <option key={m.ref} value={m.ref}>
                {m.label || m.ref}{m.providerName ? `（${m.providerName}）` : ''}{m.supportsThinking ? ' · 可调思考' : ''}
              </option>
            ))}
          </optgroup>
        )}
        {!isPi && <option value="__custom__">自定义模型 ID…</option>}
      </select>
      {showCustomInput && !disabled && (
        <div className="sa-modelsel__custom">
          <input
            type="text"
            className="mono"
            aria-label="自定义模型 ID"
            value={value}
            onChange={e => onChange(e.target.value)}
            placeholder={runnerId === 'opencode' ? '例如 opencode/deepseek-v4.1-flash-free' : '例如 sonnet / opus / gpt-5.4'}
          />
          <button
            type="button"
            className="sa-modelsel__clear"
            title="恢复预设选择"
            aria-label="清除自定义模型"
            onClick={() => { setCustomMode(false); onChange('') }}
          >
            <Icon name="x" size={12} />
          </button>
        </div>
      )}
    </div>
  )
}
